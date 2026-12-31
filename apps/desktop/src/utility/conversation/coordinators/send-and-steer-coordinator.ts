import { randomUUID } from 'node:crypto'

import type {
  AgentRun,
  AnchoredComment,
  ComposerCommandPrefix,
  ConversationMessageRoute,
  ConversationPatch,
  ConversationQueueActionInput,
  ConversationQueueEnabledInput,
  ConversationQueueReturnInput,
  ConversationSendInput,
  FanoutDispatchFailure,
  RpcResult,
  RuntimeAgentId,
  SessionRole,
} from '@pact/contracts'

import {
  nativeContextBusyMessageKey,
  nativeInvocationPart,
  agentDisplayName,
  buildLeadCompactRosterPrompt,
  BUILTIN_ADVISOR_ROLE_ID,
  COLLABORATION_PROTOCOL,
  collaborationActor,
  collaborationAskActor,
  collaborationInitialStage,
  collaborationInputProcessing,
  collaborationTaskSchema,
  deriveRolePersistence,
  isCollaborationOpenMode,
  isPlanReviewReplyTurn,
  LEAD_ROLE_ID,
  pactCommandRouteAllowed,
  parseComposerCommandPrefix,
  RETIRED_ALL_MENTION_ERROR,
  resolveActiveRoles,
  resolveAdvisorRole,
  resolveConfiguredAgents,
  resolveRoleById,
  resolveRoleBySlug,
} from '@pact/contracts'
import {
  RunOperationConflictError,
  type BeginRunInput,
  type BeginRunResult,
} from '@pact/persistence'

import type { SendAdmission } from '../conversation-admission-gate'
import type { ConversationRuntimeCore } from '../conversation-runtime-core'
import type {
  ActiveExecution,
  AdapterSlotReservation,
  DirectFanoutOwner,
  ConsumedClaudeDelivery,
  PreparedSession,
  PreparingSend,
  ResolvedSessionRoleConfig,
  SendOptions,
} from '../conversation-types'

import { buildAgentDisabledError } from '../../runtime-preparation/readiness-cache-store'
import { assertAgySendCapacity, executionCapacityFailure } from '../adapter-capacity'
import {
  CLAUDE_FROZEN_SKILL_MESSAGE,
  collaborationReadOnly,
  hasClaudeNativeSkill,
} from '../collaboration-prompt'
import { patchReply } from '../conversation-patch-budget'
import { persistentRoleSuffix } from '../conversation-types'
import {
  classifyWaitAnchorRun,
  failUnstartedRunBestEffort,
  resolveConcurrentSendOwner,
  resolvePendingOrCommittedResend,
  retryFailedFinalizationsBeforeSend,
  sleepWithAbortSignal,
  resolveComposerRoleOrThrow,
  resolveDirectFanoutRolesOrThrow,
  resolveDirectSendContextAndResumeOrThrow,
  resolveIsolatedPreSendSlotPrefix,
  resolveParallelReadOnlyRolesOrThrow,
  resolveResendFreshDirectInputOrThrow,
  resolveSessionLeadAndAdvisor,
  resolveSessionRoleConfig,
  validateDirectReadOnlySendContextOrThrow,
  writeChunkedConversationInput,
} from '../conversation-types'
import {
  noteLocalTelemetryDirectFanoutLaunchDone,
  noteLocalTelemetryDirectFanoutPreExecFailure,
} from '../local-telemetry-tracker'
import { partitionSkillTokens } from '../pact-skills/admission'
import { loadCollaborationBasis } from './collaboration-and-handoff-coordinator'
import { resolveConversationAttachments } from './conversation-attachment-resolver'
import { failConsumedSuccessor, submitClaudeSuccessor } from './post-terminal-successor-runner'
import {
  canLiveSteerSession as canLiveSteerSessionImpl,
  steerCrossSessionQueuedTarget as steerCrossSessionQueuedTargetImpl,
  steerQueuedConversationMessage as steerQueuedConversationMessageImpl,
  type CrossSessionSteerRequest,
  type CrossSessionSteerResult,
} from './queued-steer-runner'
import { preflightRoleSendPrompt } from './role-delegation-prompt'
import { nativeSkillNames } from './skills-coordinator'
import { resolveTerminalAttachments } from './terminal-attachment-resolver'
type QueueAdmission = Extract<SendAdmission, { kind: 'queue' }>
type SendPreparationResult =
  | RpcResult<ConversationPatch>
  | { kind: 'queue_required'; admission: QueueAdmission }
export class SendAndSteerCoordinator {
  private readonly activeDirectFanouts = new Map<string, Set<DirectFanoutOwner>>()
  private readonly abortedDirectFanouts = new Map<string, Set<string>>()
  constructor(private readonly core: ConversationRuntimeCore) {}
  activeDirectFanoutCount(): number {
    return [...this.activeDirectFanouts.values()].reduce((sum, owners) => sum + owners.size, 0)
  }
  hasDirectFanout(sessionId: string): boolean {
    return (this.activeDirectFanouts.get(sessionId)?.size ?? 0) > 0
  }
  pendingDirectFanoutBatchIds(sessionId: string): ReadonlySet<string> {
    const owners = this.activeDirectFanouts.get(sessionId)
    if (!owners || owners.size === 0) return new Set()
    const batchIds = new Set<string>()
    for (const owner of owners) {
      if (owner.pendingUnlaunchedCount > 0) batchIds.add(owner.batchId)
    }
    return batchIds
  }
  abortedDirectFanoutBatchIds(sessionId: string): ReadonlySet<string> {
    return this.abortedDirectFanouts.get(sessionId) ?? new Set()
  }
  clearDirectFanoutHistory(sessionId?: string): void {
    if (sessionId === undefined) this.abortedDirectFanouts.clear()
    else this.abortedDirectFanouts.delete(sessionId)
  }
  private markDirectFanoutAborted(sessionId: string, batchId: string): void {
    const existing = this.abortedDirectFanouts.get(sessionId) ?? new Set<string>()
    existing.delete(batchId)
    existing.add(batchId)
    while (existing.size > 8) {
      const oldest = existing.values().next().value
      if (oldest === undefined) break
      existing.delete(oldest)
    }
    this.abortedDirectFanouts.delete(sessionId)
    this.abortedDirectFanouts.set(sessionId, existing)
    while (this.abortedDirectFanouts.size > 64) {
      const oldestSession = this.abortedDirectFanouts.keys().next().value
      if (oldestSession === undefined) break
      this.abortedDirectFanouts.delete(oldestSession)
    }
  }
  directFanoutSnapshots(): ReadonlyArray<DirectFanoutOwner> {
    return Array.from(this.activeDirectFanouts.values(), (owners) => Array.from(owners)).flat()
  }
  cancelDirectFanout(sessionId?: string): void {
    for (const [id, owners] of this.activeDirectFanouts) {
      if (sessionId && sessionId !== id) continue
      for (const owner of owners) {
        this.markDirectFanoutAborted(owner.sessionId, owner.batchId)
        owner.controller.abort()
      }
    }
  }
  async sendWithOptions(
    rawInput: ConversationSendInput,
    ownerKey?: string,
  ): Promise<RpcResult<ConversationPatch>> {
    let releaseImages: (() => void) | undefined
    const leaveUser = this.core.triage.enterUser(rawInput.sessionId)
    const stopWatch = this.core.beginStopEpochWatch(rawInput.sessionId)
    const baselineStopEpoch = stopWatch.epoch
    try {
      this.core.sessionWorktrees?.assertSessionWorkspaceAdmissibleSync(rawInput.sessionId, true)
      const replayedResend = resolvePendingOrCommittedResend(
        this.core.preparingSends,
        this.core.conversations,
        (patch) => this.core.publish(patch),
        rawInput,
      )
      if (replayedResend) return await replayedResend
      const resolvedResend = rawInput.resendFreshFromRunId
        ? resolveResendFreshDirectInputOrThrow(this.core.conversations, rawInput)
        : undefined
      const input = resolvedResend?.input ?? rawInput
      const savedTask = this.core.conversations.collaboration(input.sessionId)
      const task = savedTask?.status === 'complete' ? undefined : savedTask
      const preparing = this.core.preparingSends.has(input.clientMessageId)
      const initialActiveRun = this.core.activeExecutions.foregroundForSession(input.sessionId)?.run
      const initialBackgroundOwner = this.core.gate.activeBackgroundOwner(input.sessionId, {
        includeEndingForeground: true,
      })
      const initialFinalizingWorkspaceRun = this.core.gate.initialFinalizer(input.sessionId)
      const initialWaitAnchorRunId = initialActiveRun?.id ?? initialBackgroundOwner?.run.id
      const initialStopObserved =
        Boolean(initialBackgroundOwner?.stopping) ||
        this.core.gate.hasForegroundStop(input.sessionId)
      let waitingForWork =
        task?.status === 'running' ||
        this.core.gate.hasSessionOperation(input.sessionId) ||
        this.core.gate.backgroundBlocksForeground(initialBackgroundOwner?.run) ||
        Boolean(initialFinalizingWorkspaceRun)
      const received = resolvedResend
        ? undefined
        : this.core.conversations.receivedInputReceipt(
            input.sessionId,
            input.clientMessageId,
            input,
            waitingForWork,
          )
      if (received) {
        return { ok: true, value: received }
      }
      const content = input.inputId
        ? this.core.conversations
            .resolveConversationInput(
              input.sessionId,
              input.clientMessageId,
              input.inputId,
              ownerKey ?? '',
            )
            .trim()
        : input.content
      const submitted = this.core.conversations.submittedRunReceipt({
        ...input,
        content,
        ...(resolvedResend
          ? {
              terminalAttachmentSnapshots: resolvedResend.terminalAttachments,
              conversationAttachmentSnapshots: resolvedResend.conversationAttachments,
              resendFreshFromRunId: resolvedResend.resendFreshFromRunId,
            }
          : {}),
      })
      if (submitted) {
        return patchReply(this.core.publish(submitted.patch))
      }
      if (resolvedResend && (task || waitingForWork || preparing))
        throw new RunOperationConflictError(
          'Wait for the active turn to finish before resending in a fresh thread.',
        )
      this.core.conversations.assertDecisionInput({ ...input, content })
      if (this.core.conversations.receivedCollaborationInput(input.sessionId))
        throw new RunOperationConflictError(
          'One message is already queued. Your draft was preserved.',
        )
      if (this.core.gate.nativeQuitSealed()) return this.core.quitPrepared()
      if (
        !initialBackgroundOwner &&
        !initialFinalizingWorkspaceRun &&
        this.core.executor.hasFailedWorkspaceFinalization(input.sessionId)
      ) {
        const retried = await retryFailedFinalizationsBeforeSend(this.core, input.sessionId)
        if (retried.blocked) return retried.blocked
        waitingForWork = retried.waitingForWork
      }
      const blocked = this.core.gate.sendBlock(
        input.sessionId,
        initialBackgroundOwner ? 'live_background_queue' : 'interactive_send',
      )
      if (blocked) return this.core.gate.rejectSend(input.sessionId, blocked)
      this.core.recovery.cancelSilentNativeChecks(input.sessionId)
      const sup = this.core.gate.resolveSendSupersessionState(
        input,
        content,
        waitingForWork,
        Boolean(task || initialBackgroundOwner || initialFinalizingWorkspaceRun),
        resolvedResend?.resendFreshFromRunId,
      )
      waitingForWork = sup.waitingForWork
      if (
        !initialActiveRun &&
        !this.core.writes.canCoordinate(input.sessionId) &&
        !initialBackgroundOwner &&
        !initialFinalizingWorkspaceRun &&
        this.core.gate.hasBlockingBackgroundWork(input.sessionId)
      )
        return this.core.gate.rejectSend(input.sessionId, {
          kind: 'queue',
          reason: 'live_background',
        })
      if (input.imageIds?.length) {
        if (!this.core.images) throw new Error('Image input is unavailable.')
        this.core.conversations.resolveMessageImages(input.sessionId, input.imageIds, ownerKey)
        releaseImages = this.core.images.hold(input.imageIds)
      }
      const prefix = parseComposerCommandPrefix(content, input.skills)
      const targetSession = this.core.sessions.find(input.sessionId)
      if (prefix.error) {
        // Mixed Pact/Skill commands fail parsing before normal Skill preparation.
        if (prefix.pact && targetSession && !targetSession.parentSessionId) {
          const [lead, advisor] = resolveSessionLeadAndAdvisor(targetSession.settings)
          const actor =
            prefix.pact === 'plan'
              ? lead
              : prefix.roleSlug
                ? resolveRoleBySlug(targetSession.settings.roles, prefix.roleSlug)?.agentId
                : advisor
          const selected = new Set(input.skills?.map((skill) => skill.start))
          if (
            actor === 'claude' &&
            (input.skills?.some((skill) => 'agentId' in skill && skill.agentId === 'claude') ||
              prefix.skills.some((token) => !selected.has(token.start)))
          )
            throw new RunOperationConflictError(
              `Send /${prefix.pact} separately. ${CLAUDE_FROZEN_SKILL_MESSAGE}`,
            )
        }
        throw new RunOperationConflictError(prefix.error)
      }
      if (input.route?.type === 'all')
        throw new RunOperationConflictError(RETIRED_ALL_MENTION_ERROR)
      if (prefix.btw)
        throw new RunOperationConflictError(
          '/btw opens a side chat instead of sending a regular message.',
        )
      if (targetSession?.parentSessionId && prefix.pact)
        throw new RunOperationConflictError('Side chats cannot run /plan or /review commands.')
      if (targetSession?.parentSessionId && input.conversationAttachments?.length)
        throw new RunOperationConflictError(
          'Referenced conversations are only supported in Main Sessions.',
        )
      if (
        input.askOnly &&
        (!task ||
          preparing ||
          waitingForWork ||
          this.core.interactions.pendingNativeInteractions(input.sessionId).length ||
          prefix.route ||
          prefix.roleSlug ||
          prefix.pact ||
          input.route)
      )
        throw new RunOperationConflictError('Ask only needs a settled task and an idle Agent.')
      if (prefix.pact && !pactCommandRouteAllowed(input.route, prefix.route))
        throw new RunOperationConflictError(
          'The explicit Agent recipients conflict. Your draft was preserved.',
        )
      const inTaskReview = this.core.conversations.isInTaskReviewCommand(task, prefix.pact)
      let explicitRole: SessionRole | undefined
      let parallelReadOnlyRoles: SessionRole[] = []
      if (targetSession && targetSession.status !== 'archived') {
        parallelReadOnlyRoles = resolveParallelReadOnlyRolesOrThrow(targetSession.settings, prefix)
        if (parallelReadOnlyRoles.length >= 2) {
          if (targetSession.parentSessionId || task || prefix.pact || input.replyToDecision) {
            throw new RunOperationConflictError(
              'Parallel @ mentions are only available for regular messages in a main Session. Your draft was preserved.',
            )
          }
          explicitRole = parallelReadOnlyRoles[0]
        } else {
          explicitRole = resolveComposerRoleOrThrow(targetSession.settings, prefix)
        }
        const allowedAgents = new Set<RuntimeAgentId>(
          task && (!prefix.pact || inTaskReview)
            ? [task.owner, task.reviewer, ...(explicitRole ? [explicitRole.agentId] : [])]
            : resolveConfiguredAgents(targetSession.settings),
        )
        const explicitRoute = input.route ?? prefix.route
        if (explicitRoute?.type === 'agent' && !allowedAgents.has(explicitRoute.agentId)) {
          throw new RunOperationConflictError(
            `${agentDisplayName(explicitRoute.agentId)} is not configured in this Session. Your draft was preserved.`,
          )
        }
        for (const selection of input.skills ?? []) {
          if ('agentId' in selection && !allowedAgents.has(selection.agentId)) {
            throw new RunOperationConflictError(
              `/${selection.name} belongs to ${agentDisplayName(selection.agentId)}, which is not configured in this Session. Your draft was preserved.`,
            )
          }
        }
      }
      this.core.conversations.assertTaskReplacement(input, Boolean(prefix.pact) && !inTaskReview)
      validateDirectReadOnlySendContextOrThrow({
        independentReview: input.independentReview,
        resumeFromRunId: input.resumeFromRunId,
        isSideChat: Boolean(targetSession?.parentSessionId),
        hasCollaboration: Boolean(task),
        hasPactCommand: Boolean(prefix.pact),
        isAskOnly: Boolean(input.askOnly),
        isReplyToDecision: Boolean(input.replyToDecision),
        isParallelFanout: parallelReadOnlyRoles.length >= 2,
        targetRoleId: explicitRole?.id ?? LEAD_ROLE_ID,
        targetRoleCapability: explicitRole?.capability ?? 'write',
      })
      const route = input.route ?? prefix.route
      const directAgent =
        explicitRole?.agentId ?? (route?.type === 'agent' ? route.agentId : undefined)
      const directWriter =
        task || prefix.pact
          ? undefined
          : this.core.writes.directWriter(targetSession, directAgent, explicitRole?.id)
      const resolvedTerminalAttachments = resolvedResend?.terminalAttachments.length
        ? resolvedResend.terminalAttachments
        : input.terminalAttachments?.length
          ? await resolveTerminalAttachments(
              this.core,
              input.sessionId,
              input.terminalAttachments,
              {
                returnedInputOperationId: input.returnedInputOperationId,
                queueReturnOperationId: input.queueReturnOperationId,
              },
            )
          : undefined
      const resolvedConversationAttachments = resolvedResend?.conversationAttachments.length
        ? resolvedResend.conversationAttachments
        : input.conversationAttachments?.length
          ? resolveConversationAttachments(
              this.core,
              input.sessionId,
              input.conversationAttachments,
              {
                returnedInputOperationId: input.returnedInputOperationId,
                queueReturnOperationId: input.queueReturnOperationId,
              },
            )
          : undefined
      const currentBackgroundOwner = this.core.gate.activeBackgroundOwner(input.sessionId, {
        includeEndingForeground: true,
      })
      const initialAnchorAfterAttach = initialWaitAnchorRunId
        ? this.core.conversations.findRun(initialWaitAnchorRunId)
        : undefined
      const observedNormalStopAfterAttach =
        initialStopObserved ||
        Boolean(currentBackgroundOwner?.stopping) ||
        this.core.stopEpoch(input.sessionId) !== baselineStopEpoch
      const initialAnchorStateAfterAttach = classifyWaitAnchorRun(
        this.core.conversations,
        initialAnchorAfterAttach,
      )
      const immediateAgentId = directAgent ?? targetSession?.settings.lead.agentId
      const liveHandoffTarget =
        currentBackgroundOwner && !initialFinalizingWorkspaceRun && immediateAgentId
          ? await this.core.gate.resolveImmediateLiveBackgroundHandoffFresh({
              sessionId: input.sessionId,
              originalRun: initialBackgroundOwner?.run ?? currentBackgroundOwner.run,
              targetAgentId: immediateAgentId,
              targetRoleId:
                explicitRole?.id ??
                (immediateAgentId === targetSession?.settings.lead.agentId
                  ? LEAD_ROLE_ID
                  : undefined),
              allowSupersedeUnstartedWrite: sup.supersedesUnstartedWrite,
              hasWorkflowTask: Boolean(task),
              hasPactCommand: Boolean(prefix.pact),
              isParallelFanout: parallelReadOnlyRoles.length >= 2,
              isCleanBrief: input.independentReview === true || Boolean(input.resumeFromRunId),
              isAskOnly: Boolean(input.askOnly),
              isReplyToDecision: Boolean(input.replyToDecision),
              observedStop: observedNormalStopAfterAttach,
            })
          : undefined
      const allowDelegatedReaders = Boolean(
        !task &&
        targetSession &&
        !targetSession.parentSessionId &&
        !prefix.pact &&
        !explicitRole &&
        !parallelReadOnlyRoles.length &&
        immediateAgentId === targetSession.settings.lead.agentId &&
        !input.replyToDecision &&
        !input.askOnly &&
        !resolvedResend,
      )
      const cleanup =
        allowDelegatedReaders &&
        !preparing &&
        targetSession?.status !== 'archived' &&
        !prefix.route &&
        (!input.route || input.route.type === 'primary') &&
        this.core.triage.yieldUnsent(input, content)
      if (cleanup) await cleanup
      const admission = this.core.gate.resolveSendAdmission(input.sessionId, {
        directWriter: !!directWriter,
        allowDelegatedReaders,
        expectedBackgroundHandoff: liveHandoffTarget,
        supersedesUnstartedWrite: sup.supersedesUnstartedWrite,
        initial: {
          workflowRunning: task?.status === 'running',
          liveBackground: Boolean(currentBackgroundOwner),
          observedStop:
            observedNormalStopAfterAttach ||
            this.core.stopEpoch(input.sessionId) !== baselineStopEpoch,
          anchorRunId: initialWaitAnchorRunId,
          anchorUnsettled:
            !cleanup &&
            initialAnchorStateAfterAttach !== 'completed' &&
            !(
              allowDelegatedReaders &&
              (initialActiveRun?.delegationId || this.core.writes.canCoordinate(input.sessionId))
            ),
        },
      })
      if (admission.kind === 'blocked') return this.core.gate.rejectSend(input.sessionId, admission)
      const enqueueOptions: SendOptions = {
        frozenUniversal: resolvedResend?.frozenUniversal,
        writerTarget: directWriter,
        allowDelegatedReaders,
        ...(ownerKey ? { imageOwnerKey: ownerKey } : {}),
        ...(targetSession ? { expectedSettingsRevision: targetSession.settingsRevision } : {}),
        ...(resolvedTerminalAttachments?.length ? { resolvedTerminalAttachments } : {}),
        ...(resolvedConversationAttachments?.length ? { resolvedConversationAttachments } : {}),
        ...(resolvedResend
          ? {
              resendFreshFromRunId: resolvedResend.resendFreshFromRunId,
              resendSourceMessageId: resolvedResend.resendSourceMessageId,
            }
          : {}),
        expectedBackgroundHandoff: liveHandoffTarget,
        baselineStopEpoch,
      }
      const receiveQueuedInput = async (
        currentWaitingForWork: boolean,
        ownPreparingEntry?: PreparingSend,
        leaseWait = admission.kind === 'queue' && admission.reason === 'write_lease',
      ): Promise<RpcResult<ConversationPatch>> => {
        if (task && (!prefix.pact || inTaskReview) && (input.route ?? prefix.route)?.type === 'all')
          throw new RunOperationConflictError(
            '@all is unavailable while a Pact task is unfinished. Choose one Agent.',
          )
        const session = this.core.sessions.find(input.sessionId)
        if (!session || session.status === 'archived')
          throw new RunOperationConflictError('The Session is unavailable.')
        const queuedExplicitRole = resolveComposerRoleOrThrow(session.settings, prefix)
        const queuedParallelRoles =
          !task && !prefix.pact && prefix.roleSlugs && prefix.roleSlugs.length >= 2
            ? resolveParallelReadOnlyRolesOrThrow(session.settings, prefix)
            : []
        const [leadAgentId, advisorAgentId] = resolveSessionLeadAndAdvisor(session.settings)
        const requestedRoute = input.route ?? prefix.route
        const queuedActiveRoles = resolveActiveRoles(session.settings.roles)
        const queuedAdvisorRole = resolveAdvisorRole(queuedActiveRoles)
        let actor =
          queuedExplicitRole && prefix.pact !== 'plan'
            ? queuedExplicitRole.agentId
            : requestedRoute?.type === 'agent'
              ? requestedRoute.agentId
              : input.askOnly && task
                ? collaborationAskActor(task)
                : inTaskReview && task
                  ? (queuedAdvisorRole?.agentId ?? collaborationActor(task, 'code_review'))
                  : task && !prefix.pact
                    ? this.core.conversations.collaborationReplyActor(task, input.replyToDecision)
                    : leadAgentId
        if (inTaskReview && task) {
          const expectedReviewActor =
            queuedExplicitRole?.agentId ??
            queuedAdvisorRole?.agentId ??
            collaborationActor(task, 'code_review')
          actor = expectedReviewActor
          if (
            requestedRoute?.type === 'all' ||
            (requestedRoute?.type === 'agent' && requestedRoute.agentId !== actor)
          ) {
            throw new RunOperationConflictError(
              `This Pact review stage belongs to ${actor}. Remove the conflicting Agent recipient; your draft is preserved.`,
            )
          }
        }
        const queuedWorkflowAgents: RuntimeAgentId[] = []
        if (prefix.pact && !inTaskReview) {
          const explicitAgent =
            requestedRoute?.type === 'agent' ? requestedRoute.agentId : undefined
          const owner =
            prefix.pact === 'plan'
              ? leadAgentId
              : prefix.pact === 'review'
                ? leadAgentId
                : (explicitAgent ?? leadAgentId)
          const reviewer =
            prefix.pact === 'review'
              ? (queuedExplicitRole?.agentId ?? queuedAdvisorRole?.agentId ?? advisorAgentId)
              : prefix.pact === 'plan'
                ? (queuedExplicitRole?.agentId ?? queuedAdvisorRole?.agentId ?? advisorAgentId)
                : owner === leadAgentId
                  ? advisorAgentId
                  : leadAgentId
          queuedWorkflowAgents.push(owner, reviewer)
          actor = collaborationActor(
            {
              kind: prefix.pact,
              owner,
              reviewer,
            },
            prefix.pact === 'plan' ? 'plan' : 'code_review',
          )
          if (
            requestedRoute?.type === 'all' ||
            (requestedRoute?.type === 'agent' && requestedRoute.agentId !== actor)
          )
            throw new RunOperationConflictError(
              `This Pact ${prefix.pact} stage belongs to ${actor}. Remove the conflicting Agent recipient; your draft is preserved.`,
            )
        }
        if (this.core.sessionWorktrees) {
          await this.core.sessionWorktrees.assertSessionWorkspacePresent(input.sessionId)
        }
        const frozenUniversal =
          enqueueOptions.frozenUniversal === undefined &&
          (prefix.skills.length || input.skills?.length)
            ? await this.core.skills.freezeUniversal({ ...input, content })
            : enqueueOptions.frozenUniversal
        // Reject before the queue consumes the draft. Open Mode replies can still edit.
        if (
          actor === 'claude' &&
          (prefix.skills.length || input.skills?.length) &&
          (prefix.pact || input.askOnly || (task && !isCollaborationOpenMode(task))) &&
          nativeSkillNames(partitionSkillTokens({ ...input, content }), frozenUniversal, actor)
            .length
        )
          throw new RunOperationConflictError(CLAUDE_FROZEN_SKILL_MESSAGE)
        if (this.core.disposed) return this.core.shuttingDown()
        if (this.core.gate.nativeQuitSealed()) return this.core.quitPrepared()
        if (this.core.conversations.archives.blocksSession(input.sessionId))
          return this.core.archiveBusy()
        const queuedRequiredAgents = new Set<RuntimeAgentId>([actor, ...queuedWorkflowAgents])
        for (const parallelRole of queuedParallelRoles) {
          queuedRequiredAgents.add(parallelRole.agentId)
        }
        if (requestedRoute?.type === 'all') {
          queuedRequiredAgents.add(leadAgentId)
          queuedRequiredAgents.add(advisorAgentId)
        }
        const disabledQueuedAgent = this.core.runtimePreparation.findDisabledAgent?.([
          ...queuedRequiredAgents,
        ])
        if (disabledQueuedAgent) {
          return { ok: false, error: buildAgentDisabledError(disabledQueuedAgent) }
        }
        const liveBackgroundOwner = this.core.gate.activeBackgroundOwner(input.sessionId, {
          includeEndingForeground: true,
        })
        const latestInitialAnchor = initialWaitAnchorRunId
          ? this.core.conversations.findRun(initialWaitAnchorRunId)
          : undefined
        const observedNormalStop =
          observedNormalStopAfterAttach ||
          Boolean(liveBackgroundOwner?.stopping) ||
          this.core.stopEpoch(input.sessionId) !== baselineStopEpoch
        const latestInitialAnchorState = classifyWaitAnchorRun(
          this.core.conversations,
          latestInitialAnchor,
        )
        const initialAnchorAbnormal =
          initialAnchorStateAfterAttach === 'abnormal' || latestInitialAnchorState === 'abnormal'
        const bodyOwner = ownerKey ?? 'pact-received-input'
        const retainedId =
          input.inputId ??
          writeChunkedConversationInput(
            this.core.conversations,
            input.sessionId,
            input.clientMessageId,
            content,
            bodyOwner,
          )
        const anchor = leaseWait
          ? undefined
          : this.core.gate.queueAnchor(
              input.sessionId,
              liveBackgroundOwner?.run ??
                currentBackgroundOwner?.run ??
                initialBackgroundOwner?.run ??
                latestInitialAnchor ??
                initialFinalizingWorkspaceRun,
              task?.runId,
              allowDelegatedReaders && !observedNormalStop && !queuedExplicitRole,
            )
        if (!anchor && !leaseWait)
          throw new RunOperationConflictError(
            'Wait for the current execution to start before queuing a message.',
          )
        const { id: queuedTargetRoleId, slug: queuedTargetRoleSlug } = this.core.gate.queuedTarget({
          input,
          task,
          actor,
          leadAgentId,
          roles: queuedActiveRoles,
          explicit: queuedExplicitRole,
          advisor: queuedAdvisorRole,
          plan: prefix.pact === 'plan',
          review: prefix.pact === 'review' || inTaskReview,
        })
        const queuedForBackground = Boolean(
          liveBackgroundOwner ||
          currentBackgroundOwner ||
          initialBackgroundOwner ||
          initialFinalizingWorkspaceRun ||
          this.core.executor.isSessionFinalizingWorkspaceChanges(input.sessionId),
        )
        const pauseForStop = observedNormalStop
        const pauseForAbnormal = !pauseForStop && initialAnchorAbnormal
        const pauseForUnknown =
          pauseForAbnormal && latestInitialAnchor?.nativeEffectsState === 'unknown'
        const allowFinalizationWait =
          !initialActiveRun &&
          !initialBackgroundOwner &&
          !liveBackgroundOwner &&
          !currentBackgroundOwner &&
          !task &&
          !observedNormalStop &&
          !initialAnchorAbnormal &&
          Boolean(initialFinalizingWorkspaceRun) &&
          !this.core.activeExecutions.hasAnyExecution(input.sessionId)
        const concurrentOwner = resolveConcurrentSendOwner(
          this.core.preparingSends,
          this.core.conversations,
          (committedPatch) => this.core.publish(committedPatch),
          { ...input, content },
          enqueueOptions,
          ownPreparingEntry,
        )
        if (concurrentOwner) return await concurrentOwner
        const patch = this.core.conversations.receiveQueuedInput(
          { ...input, content },
          retainedId,
          actor,
          bodyOwner,
          anchor?.id,
          currentWaitingForWork,
          {
            universalSkillInvocation: frozenUniversal ?? undefined,
            writeLeaseWait: this.core.writes.verifyDirectWriter(
              directWriter,
              queuedTargetRoleId,
              actor,
            ),
            ...(leaseWait || queuedForBackground || pauseForStop || pauseForAbnormal
              ? { allowBackgroundWait: true }
              : {}),
            ...(allowFinalizationWait ? { allowFinalizationWait: true } : {}),
            ...(pauseForStop
              ? {
                  initialQueueState: 'paused' as const,
                  initialQueueReason:
                    'Background task is stopping. Resume when ready, or edit or remove this message.',
                  initialQueueReasonKey: 'conversation.queue.paused_background_stopped',
                }
              : pauseForAbnormal
                ? {
                    initialQueueState: 'paused' as const,
                    initialQueueReason: pauseForUnknown
                      ? 'Background work could not be confirmed. Resume when ready, or edit or remove this message.'
                      : 'The previous execution did not complete normally. Resume when ready, or edit or remove this message.',
                    initialQueueReasonKey: pauseForUnknown
                      ? 'conversation.queue.paused_background_unconfirmed'
                      : 'conversation.queue.paused_execution_incomplete',
                  }
                : {}),
            ...(queuedTargetRoleId ? { targetRoleId: queuedTargetRoleId } : {}),
            ...(queuedTargetRoleSlug ? { targetRoleSlug: queuedTargetRoleSlug } : {}),
            ...(resolvedTerminalAttachments?.length
              ? { terminalAttachments: resolvedTerminalAttachments }
              : {}),
            ...(resolvedConversationAttachments?.length
              ? { conversationAttachments: resolvedConversationAttachments }
              : {}),
          },
        )
        const published = this.core.publish(patch)
        if (task) {
          this.core.collaboration.abortPreparedWorkflow(input.sessionId)
          for (const pending of this.core.permissions.values())
            if (
              pending.sessionId === input.sessionId &&
              pending.details?.kind === 'questions' &&
              pending.valid()
            )
              pending.settle({ action: 'cancel' })
        }
        this.core.collaboration.schedulePendingRoutedContinuations()
        return patchReply(published)
      }
      const existingOwner = resolveConcurrentSendOwner(
        this.core.preparingSends,
        this.core.conversations,
        (patch) => this.core.publish(patch),
        { ...input, content },
        enqueueOptions,
      )
      if (existingOwner) return await existingOwner
      if (task || admission.kind === 'queue')
        return await receiveQueuedInput(admission.kind === 'queue')
      const { inputId } = input
      return await this.enqueueSend({ ...input, content }, enqueueOptions, (ownEntry, leaseWait) =>
        receiveQueuedInput(true, ownEntry, leaseWait),
      ).then((result) => {
        if (result.ok && inputId && !result.value.queuedInputIds?.includes(input.clientMessageId))
          this.core.conversations.consumeConversationInput(input.sessionId, inputId, ownerKey!)
        return result
      })
    } catch (error) {
      return this.core.sendFailure(error)
    } finally {
      leaveUser()
      stopWatch.release()
      releaseImages?.()
    }
  }
  private mutateQueue(
    sessionId: string,
    mutation: () => ConversationPatch,
    allowUnresolved = false,
  ): RpcResult<ConversationPatch> {
    if (this.core.disposed) return this.core.shuttingDown()
    if (this.core.gate.nativeQuitSealed()) return this.core.quitPrepared()
    if (this.core.conversations.archives.blocksSession(sessionId, allowUnresolved))
      return this.core.archiveBusy()
    try {
      const patch = mutation()
      const published = this.core.publish(patch)
      this.core.collaboration.schedulePendingRoutedContinuations(sessionId)
      return patchReply(published)
    } catch (error) {
      return this.core.sendFailure(error)
    }
  }
  setConversationQueueEnabled(input: ConversationQueueEnabledInput): RpcResult<ConversationPatch> {
    return this.mutateQueue(input.sessionId, () =>
      this.core.conversations.setConversationQueueEnabled(input),
    )
  }
  resumeConversationQueue(input: ConversationQueueActionInput): RpcResult<ConversationPatch> {
    const { sessionId } = input
    const owner = this.core.gate.pendingClaudeLeadBackground(sessionId)
    const queued = owner && this.core.conversations.receivedCollaborationInput(sessionId)
    // Resume unlocks the slot only. SQLite still verifies any Stop dependency before mutation.
    const allowPendingBackgroundAnchorRunId =
      owner &&
      queued?.id === input.inputId &&
      (queued.anchorRunId === owner.id || queued.anchorRunId === queued.id)
        ? owner.id
        : undefined
    if (
      this.core.conversations.nativeRecoveryBlocksInput(
        sessionId,
        allowPendingBackgroundAnchorRunId ? 'live_background_queue' : 'interactive_send',
      )
    )
      return this.core.nativeRecoveryRequired()
    return this.mutateQueue(sessionId, () =>
      this.core.conversations.resumeConversationQueue(input, { allowPendingBackgroundAnchorRunId }),
    )
  }
  removeQueuedConversationMessage(
    input: ConversationQueueActionInput,
  ): RpcResult<ConversationPatch> {
    try {
      const queue = this.core.conversations.queueState(input.sessionId)
      const row = queue.input
      const target =
        row?.id === input.inputId &&
        row.state === 'unknown' &&
        queue.revision === input.expectedRevision &&
        row.delivery?.canRemove
          ? row.delivery.runId
          : undefined
      if (
        target &&
        (this.core.activeExecutions.getByRunId(target) ||
          this.core.activeExecutions.getActiveLead(input.sessionId) ||
          [...this.core.nativeChecks.keys()].some((key) => key.startsWith(`${input.sessionId}:`)) ||
          this.core.nativeObservations.has(target) ||
          [...this.core.adapters.values()].some(
            (entry) =>
              entry.sessionId === input.sessionId &&
              (entry.adapter.hasActiveBackgroundWork?.(target) ||
                (entry.agentId === 'claude' && entry.adapter.hasActiveBackgroundWork?.())),
          ))
      ) {
        return {
          ok: false,
          error: {
            code: 'CONFLICT',
            message: 'Wait for the original delivery to finish before removing this message.',
            messageKey: nativeContextBusyMessageKey,
          },
        }
      }
      return this.mutateQueue(
        input.sessionId,
        () => this.core.conversations.removeQueuedConversationMessage(input),
        Boolean(target),
      )
    } catch (error) {
      return this.core.sendFailure(error)
    }
  }
  returnQueuedConversationMessage(
    input: ConversationQueueReturnInput,
  ): RpcResult<ConversationPatch> {
    return this.mutateQueue(input.sessionId, () =>
      this.core.conversations.returnQueuedConversationMessage(input),
    )
  }
  refreshExecutionInputScope(execution: ActiveExecution): void {
    if (
      this.core.activeExecutions.getByRunId(execution.run.id) !== execution ||
      !this.core.conversations.ownsNativeControl(execution.run.id)
    )
      return
    const envelope = execution.promptEnvelope
    if (!envelope) return
    const authorization = this.core.conversations.collaborationTurnAuthorization(execution.run.id)
    execution.promptEnvelope = {
      ...envelope,
      collaborationAuthorization: authorization,
      requiredInputScopeRef: authorization?.sourceManifestRef ?? undefined,
    }
  }
  steerCrossSessionQueuedTarget(
    params: CrossSessionSteerRequest,
  ): Promise<CrossSessionSteerResult> {
    return steerCrossSessionQueuedTargetImpl(this.core, params, (execution) =>
      this.refreshExecutionInputScope(execution),
    )
  }
  canLiveSteerSession(sessionId: string): boolean {
    return canLiveSteerSessionImpl(this.core, sessionId)
  }
  steerQueuedConversationMessage(
    input: ConversationQueueActionInput,
  ): Promise<RpcResult<ConversationPatch>> {
    return steerQueuedConversationMessageImpl(this.core, input, (execution) =>
      this.refreshExecutionInputScope(execution),
    )
  }
  enqueueSend(
    input: ConversationSendInput,
    options: SendOptions,
    onQueueRequired?: (
      ownEntry?: PreparingSend,
      leaseWait?: boolean,
    ) => Promise<RpcResult<ConversationPatch>>,
  ): Promise<RpcResult<ConversationPatch>> {
    if (this.core.disposed) return Promise.resolve(this.core.shuttingDown())
    if (this.core.gate.nativeQuitSealed()) return Promise.resolve(this.core.quitPrepared())
    const admission = this.core.gate.resolveEnqueueSendAdmission(input, options)
    if (admission.kind === 'blocked')
      return Promise.resolve(this.core.gate.rejectSend(input.sessionId, admission))
    this.core.recovery.cancelSilentNativeChecks(input.sessionId)
    if (this.core.gate.hasBusyNativeContext(input.sessionId, options.allowDelegatedReaders))
      return Promise.resolve(this.core.nativeBusy())
    try {
      const existingOwner = resolveConcurrentSendOwner(
        this.core.preparingSends,
        this.core.conversations,
        (patch) => this.core.publish(patch),
        input,
        options,
      )
      if (existingOwner) return existingOwner
    } catch (error) {
      return Promise.resolve(this.core.sendFailure(error))
    }
    let entry: PreparingSend | undefined
    const queueOrReject = (decision: QueueAdmission) =>
      options.receivedInputId
        ? Promise.resolve({
            ok: true as const,
            value: this.core.conversations.metadataPatch(input.sessionId),
          })
        : onQueueRequired && this.core.gate.canFallbackQueue(options, decision)
          ? onQueueRequired(entry, decision.reason === 'write_lease')
          : Promise.resolve(this.core.gate.rejectSend(input.sessionId, decision))
    if (admission.kind === 'queue') return queueOrReject(admission)
    this.core.recovery.preemptSilentNativeChecksForCapacity()
    if (this.core.gate.availableSlots('foreground', input.sessionId) < 1)
      return Promise.resolve(executionCapacityFailure(this.core))

    const controller = new AbortController()
    // The shared task includes fallback so duplicate sends join a single queue receipt.
    const task = Promise.resolve().then(async () => {
      const result = await this.sendWithInputRouting(input, controller, options)
      return 'kind' in result ? queueOrReject(result.admission) : result
    })
    entry = { input, options, controller, task }
    this.core.preparingSends.set(input.clientMessageId, entry)
    if (options.receivedInputId && !this.core.disposed) {
      try {
        this.core.publish(this.core.conversations.metadataPatch(input.sessionId))
      } catch {
        /* best-effort live dispatching projection */
      }
    }
    if (!this.core.writes.checkoutWriterActive(input.sessionId))
      this.core.workspaceChanges?.cancelUndoForNativeSession(input.sessionId)
    const release = (): void => {
      try {
        if (this.core.preparingSends.get(input.clientMessageId) === entry)
          this.core.preparingSends.delete(input.clientMessageId)
        if (!this.core.disposed)
          this.core.publish(this.core.conversations.metadataPatch(input.sessionId))
      } catch {
        /* isolate metadata refresh failure from slot release */
      }
      this.core.recovery.scheduleDrainPendingSilentChecks()
      this.core.collaboration.schedulePendingRoutedContinuations()
    }
    void task.then(release, release)
    return task
  }

  private async sendWithInputRouting(
    input: ConversationSendInput,
    controller: AbortController,
    options: SendOptions,
  ): Promise<SendPreparationResult> {
    try {
      const environmentStarted = Date.now()
      await this.core.runtimePreparation.prepareEnvironment(controller.signal)
      const environmentElapsed = Date.now() - environmentStarted
      if (this.core.disposed || controller.signal.aborted || this.core.gate.nativeQuitSealed())
        throw new RunOperationConflictError(
          'This preparation ended without sending. Your draft is preserved.',
        )
      options.preparationDeadlineAt ??=
        Date.now() + this.core.sessionPreparationTimeoutMs(input.sessionId) - environmentElapsed
      return await this.sendAdmitted(input, controller, options)
    } catch (error) {
      return this.core.sendFailure(error)
    }
  }

  private async sendAdmitted(
    input: ConversationSendInput,
    controller: AbortController,
    options: SendOptions,
  ): Promise<SendPreparationResult> {
    const cancelled = Promise.withResolvers<RpcResult<PreparedSession>>()
    const timedOut = {
      ok: false,
      error: { code: 'TIMEOUT', message: 'Agent preparation took too long. Try again.' },
    } as const
    const onAbort = (): void => cancelled.resolve(timedOut)
    controller.signal.addEventListener('abort', onAbort, { once: true })
    if (controller.signal.aborted) onAbort()
    const isCrossSession = Boolean(options.originCrossSession)
    const prePrefix: ComposerCommandPrefix = isCrossSession
      ? { skills: [], argumentsStart: 0 }
      : parseComposerCommandPrefix(input.content, input.skills)
    if (prePrefix.error) {
      return this.core.sendFailure(new RunOperationConflictError(prePrefix.error))
    }
    const preSession = this.core.sessions.find(input.sessionId)
    const extraRequiredAgents: RuntimeAgentId[] = []
    const explicitRoute = input.route ?? prePrefix.route
    if (options.collaboration) {
      extraRequiredAgents.push(options.collaboration.actor)
    } else if (options.queuedParallelTargets && options.queuedParallelTargets.length >= 2) {
      for (const target of options.queuedParallelTargets) {
        extraRequiredAgents.push(target.agentId)
      }
    } else if (options.queuedRoute && 'agentId' in options.queuedRoute) {
      extraRequiredAgents.push(options.queuedRoute.agentId)
      if (prePrefix.roleSlugs && prePrefix.roleSlugs.length >= 2 && preSession) {
        const preActiveRoles = resolveActiveRoles(preSession.settings.roles)
        for (const slug of prePrefix.roleSlugs) {
          const targetRole = resolveRoleBySlug(preActiveRoles, slug)
          if (targetRole) extraRequiredAgents.push(targetRole.agentId)
        }
      }
    } else if (prePrefix.roleSlugs && prePrefix.roleSlugs.length >= 2 && preSession) {
      const preActiveRoles = resolveActiveRoles(preSession.settings.roles)
      for (const slug of prePrefix.roleSlugs) {
        const targetRole = resolveRoleBySlug(preActiveRoles, slug)
        if (targetRole) extraRequiredAgents.push(targetRole.agentId)
      }
    } else if (prePrefix.pact === 'plan' && preSession) {
      const preActiveRoles = resolveActiveRoles(preSession.settings.roles)
      const explicitReviewer = prePrefix.roleSlug
        ? resolveRoleBySlug(preActiveRoles, prePrefix.roleSlug)
        : undefined
      const planReviewerAgent =
        explicitReviewer?.agentId ??
        resolveAdvisorRole(preActiveRoles)?.agentId ??
        resolveSessionLeadAndAdvisor(preSession.settings)[1]
      const disabledPlanAgent = this.core.runtimePreparation.findDisabledAgent?.([
        preSession.settings.lead.agentId,
        planReviewerAgent,
      ])
      if (disabledPlanAgent) {
        return { ok: false, error: buildAgentDisabledError(disabledPlanAgent) }
      }
    } else if (prePrefix.roleSlug && preSession) {
      const targetRole = resolveRoleBySlug(
        resolveActiveRoles(preSession.settings.roles),
        prePrefix.roleSlug,
      )
      if (targetRole) {
        extraRequiredAgents.push(targetRole.agentId)
      }
    } else if (explicitRoute?.type === 'agent') {
      extraRequiredAgents.push(explicitRoute.agentId)
    } else if (prePrefix.pact === 'review' && preSession) {
      const preActiveRoles = resolveActiveRoles(preSession.settings.roles)
      extraRequiredAgents.push(
        resolveAdvisorRole(preActiveRoles)?.agentId ??
          resolveSessionLeadAndAdvisor(preSession.settings)[1],
      )
    } else if (input.returnedInputOperationId) {
      try {
        const returnedRoute = this.core.conversations.returnedInputRoute(
          input.sessionId,
          input.returnedInputOperationId,
        )
        if (returnedRoute.type === 'agent') {
          extraRequiredAgents.push(returnedRoute.agentId)
        }
      } catch {
        // Surface the canonical returnedInputRoute error after session preparation.
      }
    }
    options.preparationDeadlineAt ??=
      Date.now() + this.core.sessionPreparationTimeoutMs(input.sessionId, extraRequiredAgents)
    const timeout = setTimeout(
      () => controller.abort(),
      Math.max(0, options.preparationDeadlineAt - Date.now()),
    )
    let ticket: ReturnType<ConversationRuntimeCore['writes']['reserveSend']>
    let firstFanoutSlot: AdapterSlotReservation | undefined
    try {
      const context = await Promise.race([
        this.core.prepareSession(
          input.sessionId,
          controller.signal,
          extraRequiredAgents,
          options.allowDelegatedReaders,
        ),
        cancelled.promise,
      ])
      if (this.core.disposed) return this.core.shuttingDown()
      if (controller.signal.aborted) return timedOut
      if (!context.ok) return context
      const commandPrefix: ComposerCommandPrefix = isCrossSession
        ? { skills: [], argumentsStart: 0 }
        : parseComposerCommandPrefix(input.content, input.skills)
      if (commandPrefix.error) throw new RunOperationConflictError(commandPrefix.error)
      if (commandPrefix.btw)
        throw new RunOperationConflictError(
          '/btw opens a side chat instead of sending a regular message.',
        )
      if (context.value.session.parentSessionId && commandPrefix.pact)
        throw new RunOperationConflictError('Side chats cannot run /plan or /review commands.')
      if (
        commandPrefix.pact &&
        this.core.conversations.receivedCollaborationInput(input.sessionId)?.id !==
          options.receivedInputId &&
        this.core.conversations.receivedCollaborationInput(input.sessionId)
      )
        throw new RunOperationConflictError(
          'Handle or cancel the received input before starting a new Pact task.',
        )
      if (commandPrefix.pact && !pactCommandRouteAllowed(input.route, commandPrefix.route))
        throw new RunOperationConflictError(
          'The explicit Agent recipients conflict. Your draft was preserved.',
        )
      const requestedRoute = input.route ?? commandPrefix.route
      const [primaryAgentId, secondaryAgentId] = resolveSessionLeadAndAdvisor(
        context.value.session.settings,
      )
      const activeRoles = resolveActiveRoles(context.value.session.settings.roles)
      const advisorRole = resolveAdvisorRole(activeRoles)
      const explicitRole = isCrossSession
        ? undefined
        : resolveComposerRoleOrThrow(context.value.session.settings, commandPrefix)
      const configuredAgents = new Set<RuntimeAgentId>(
        resolveConfiguredAgents(context.value.session.settings),
      )
      let route: ConversationMessageRoute =
        explicitRole && commandPrefix.pact !== 'plan'
          ? { type: 'agent', agentId: explicitRole.agentId }
          : (options.queuedRoute ??
            (requestedRoute?.type === 'agent'
              ? { type: 'agent', agentId: requestedRoute.agentId }
              : requestedRoute?.type === 'all'
                ? {
                    type: 'all',
                    firstAgentId: primaryAgentId,
                    secondAgentId: secondaryAgentId,
                  }
                : {
                    type: 'primary',
                    agentId:
                      options.collaboration && !commandPrefix.pact
                        ? this.core.conversations.collaborationReplyActor(options.collaboration)
                        : primaryAgentId,
                  }))
      if (input.returnedInputOperationId) {
        const original = this.core.conversations.returnedInputRoute(
          input.sessionId,
          input.returnedInputOperationId,
        )
        if (!input.route && !explicitRole) route = original
      }
      if (route.type === 'all') {
        throw new RunOperationConflictError(RETIRED_ALL_MENTION_ERROR)
      }
      const entryAgent = options.receivedInputId
        ? route.agentId
        : requestedRoute?.type === 'agent'
          ? requestedRoute.agentId
          : undefined
      let planReviewerRole: SessionRole | undefined
      if (commandPrefix.pact === 'plan') {
        if (options.queuedPlanReviewerRoleId) {
          planReviewerRole = resolveRoleById(activeRoles, options.queuedPlanReviewerRoleId)
          if (
            !planReviewerRole ||
            planReviewerRole.capability !== 'read_only' ||
            (commandPrefix.roleSlug && planReviewerRole.slug !== commandPrefix.roleSlug)
          ) {
            throw new RunOperationConflictError(
              'The selected plan reviewer changed or was retired after this /plan was queued. Edit or remove the queued message.',
            )
          }
        } else {
          planReviewerRole = explicitRole ?? advisorRole
        }
      }
      const reviewTargetRole =
        commandPrefix.pact === 'review' ? (explicitRole ?? advisorRole) : undefined
      const entryOwner =
        commandPrefix.pact === 'plan'
          ? primaryAgentId
          : commandPrefix.pact === 'review'
            ? primaryAgentId
            : (entryAgent ?? primaryAgentId)
      const entryReviewer =
        commandPrefix.pact === 'plan'
          ? (planReviewerRole?.agentId ?? secondaryAgentId)
          : commandPrefix.pact === 'review'
            ? (reviewTargetRole?.agentId ?? secondaryAgentId)
            : secondaryAgentId
      if (!options.collaboration && commandPrefix.pact) {
        const stage = collaborationInitialStage(commandPrefix.pact)
        const entryActor = collaborationActor(
          {
            kind: commandPrefix.pact,
            owner: entryOwner,
            reviewer: entryReviewer,
          },
          stage,
        )
        if (
          requestedRoute?.type === 'all' ||
          (requestedRoute?.type === 'agent' && requestedRoute.agentId !== entryActor) ||
          (route.type === 'agent' && !explicitRole && route.agentId !== entryActor)
        )
          throw new RunOperationConflictError(
            `This Pact ${commandPrefix.pact} stage belongs to ${entryActor}. Remove the conflicting Agent recipient; your draft is preserved.`,
          )
        route = { ...route, agentId: entryActor }
      }
      const targets: [RuntimeAgentId] = [route.agentId]
      const allowedTargetAgents = new Set<RuntimeAgentId>(
        options.collaboration
          ? [
              options.collaboration.owner,
              options.collaboration.reviewer,
              ...(isCollaborationOpenMode(options.collaboration)
                ? [options.collaboration.actor]
                : []),
              ...(explicitRole ? [explicitRole.agentId] : []),
            ]
          : configuredAgents,
      )
      for (const target of targets) {
        if (!allowedTargetAgents.has(target)) {
          throw new RunOperationConflictError(
            `${agentDisplayName(target)} is not configured in this Session. Your draft was preserved.`,
          )
        }
      }
      const agentId = targets[0]
      const isReviewFollowUp = Boolean(
        options.collaboration &&
        options.collaboration.kind === 'review' &&
        !options.collaboration.lastCodeActor &&
        (options.collaboration.stage === 'collaborate' || options.collaboration.stage === 'reply'),
      )
      const isReviewStage = Boolean(
        (!options.collaboration && commandPrefix.pact === 'review') ||
        (options.collaboration &&
          (options.collaboration.stage === 'plan_review' ||
            options.collaboration.stage === 'code_review' ||
            (isReviewFollowUp &&
              (!explicitRole ||
                explicitRole.id ===
                  (options.collaboration.reviewerRoleId ?? BUILTIN_ADVISOR_ROLE_ID))))),
      )
      const isOpenFixOrImplement = Boolean(
        options.collaboration &&
        !isReviewFollowUp &&
        !options.retryOriginalRoleId &&
        (options.collaboration.stage === 'implement' ||
          options.collaboration.stage === 'repair' ||
          (options.collaboration.stage === 'collaborate' && agentId === primaryAgentId)),
      )
      const replyDecisionRunId =
        input.replyToDecision?.runId ??
        (options.collaboration?.stage === 'reply'
          ? collaborationInputProcessing(options.collaboration).decision?.runId
          : undefined)
      const replyDecisionRun = replyDecisionRunId
        ? this.core.conversations.findRun(replyDecisionRunId)
        : undefined
      const resolvedRoleId = isCrossSession
        ? LEAD_ROLE_ID
        : replyDecisionRun?.roleId && replyDecisionRun.agentId === agentId
          ? replyDecisionRun.roleId
          : options.retryOriginalRoleId
            ? options.retryOriginalRoleId
            : options.queuedRoleId
              ? options.queuedRoleId
              : commandPrefix.pact === 'review'
                ? (explicitRole?.id ??
                  options.collaboration?.reviewerRoleId ??
                  reviewTargetRole?.id ??
                  BUILTIN_ADVISOR_ROLE_ID)
                : !options.collaboration && commandPrefix.pact === 'plan'
                  ? LEAD_ROLE_ID
                  : explicitRole && commandPrefix.pact !== 'plan'
                    ? explicitRole.id
                    : isReviewStage
                      ? (options.collaboration?.reviewerRoleId ?? BUILTIN_ADVISOR_ROLE_ID)
                      : isOpenFixOrImplement
                        ? LEAD_ROLE_ID
                        : options.collaboration?.stage === 'reply' &&
                            options.collaboration.reviewerRoleId &&
                            options.collaboration.reviewer === agentId &&
                            options.collaboration.owner !== agentId
                          ? options.collaboration.reviewerRoleId
                          : agentId === primaryAgentId
                            ? LEAD_ROLE_ID
                            : undefined
      const roleConfig = resolveSessionRoleConfig(
        context.value.session.settings,
        agentId,
        resolvedRoleId,
      )
      const isPlanReviewReply = (targetRoleId: string): boolean =>
        isPlanReviewReplyTurn({
          targetRoleId,
          collaboration: options.collaboration,
          replyDecisionStage: replyDecisionRun?.collaboration?.stage,
        })
      const accessFor = (capability: string) =>
        capability === 'read_only' ||
        isReviewStage ||
        replyDecisionRun?.turnWriteAccess === 'read_only' ||
        options.retryOriginalTurnWriteAccess === 'read_only' ||
        commandPrefix.pact === 'plan' ||
        options.collaboration?.stage === 'plan' ||
        options.collaboration?.stage === 'reply'
          ? 'read_only'
          : 'write'
      const requestedAccess = accessFor(roleConfig.roleCapability)
      const ordinaryLead = roleConfig.roleId === LEAD_ROLE_ID && !options.collaboration
      const mainLeadHandoff =
        ordinaryLead &&
        !context.value.session.parentSessionId &&
        Boolean(options.expectedBackgroundHandoff)
      // Inbox capacity can change during preparation. Keep the received item
      // queued on a lost reservation, just like a direct specialist write.
      if (
        requestedAccess === 'write' &&
        ((roleConfig.roleId !== LEAD_ROLE_ID && !options.collaboration) ||
          (isCrossSession && !mainLeadHandoff))
      ) {
        const claim = this.core.writes.reserve(input.sessionId)
        if (claim.kind !== 'acquired')
          return { kind: 'queue_required', admission: { kind: 'queue', reason: 'write_lease' } }
        ticket = claim.ticket
      } else if (!mainLeadHandoff) {
        ticket = this.core.writes.reserveSend(input.sessionId, requestedAccess, ordinaryLead)
      }
      let turnWriteAccess: 'read_only' | 'write' = ticket ? 'write' : 'read_only'
      const rolePersistence = deriveRolePersistence(
        roleConfig.roleId,
        roleConfig.roleCapability,
        turnWriteAccess,
        {
          collaborationStage: options.collaboration?.stage,
          planReviewReply: isPlanReviewReply(roleConfig.roleId),
        },
      )
      const skillInvocation = isCrossSession
        ? undefined
        : await this.core.skills.prepareSkillInvocation(input, targets, controller.signal, {
            frozenUniversal: options.frozenUniversal,
            rejectNativeSkillAgents:
              agentId === 'claude' &&
              (commandPrefix.pact || input.askOnly || collaborationReadOnly(options.collaboration))
                ? new Set(['claude'])
                : undefined,
          })
      if (rolePersistence === 'persistent') {
        const binding = this.core.conversations.nativeContext(
          input.sessionId,
          agentId,
          roleConfig.roleId,
        )
        if (this.core.gate.isBindingContinuationBlockingSend(binding))
          return this.core.nativeRecoveryRequired()
      }
      const isPreDirectFanout = Boolean(
        !isCrossSession &&
        !options.collaboration &&
        !context.value.session.parentSessionId &&
        ((options.queuedParallelTargets && options.queuedParallelTargets.length >= 2) ||
          (commandPrefix.roleSlugs && commandPrefix.roleSlugs.length >= 2)),
      )
      const directFanoutBatchId = isPreDirectFanout ? randomUUID() : undefined
      const isolatedPreSendSlotPrefix = resolveIsolatedPreSendSlotPrefix({
        isPreDirectFanout,
        agentId,
        roleId: roleConfig.roleId,
        roleCapability: roleConfig.roleCapability,
        turnWriteAccess,
        rolePersistence,
      })
      const preparing = this.core.preparingSends.get(input.clientMessageId)
      const reserveInitialSlot = (target: RuntimeAgentId) =>
        this.core.tryReserveAdapterSlot(
          `${input.sessionId}:${target}:${isolatedPreSendSlotPrefix}:${input.clientMessageId}`,
          {
            agyExecutable: target === 'agy' ? context.value.executablePaths.agy : undefined,
            rejectProviderBusy: true,
            admissionClass: 'foreground',
            allowFanoutRebind: true,
          },
        )
      if (isolatedPreSendSlotPrefix) {
        this.core.recovery.preemptSilentNativeChecksForCapacity()
        firstFanoutSlot = reserveInitialSlot(agentId)
        if (!firstFanoutSlot) return this.core.capacityFailure('adapter')
      }
      const adapter = isolatedPreSendSlotPrefix
        ? undefined
        : await this.core.adapterFor(
            input.sessionId,
            agentId,
            context.value.executablePaths[agentId],
            controller.signal,
            context.value.projectDirectory,
            (acquired) => {
              if (preparing?.controller === controller) {
                preparing.protectedAgentId = agentId
                preparing.adapter = acquired
              }
            },
            persistentRoleSuffix(roleConfig.roleId),
          )
      const nativeContext =
        rolePersistence === 'persistent'
          ? this.core.conversations.nativeContext(input.sessionId, agentId, roleConfig.roleId)
          : undefined
      const { handoffContextMode, omitFoldedImages } =
        await resolveDirectSendContextAndResumeOrThrow({
          conversations: this.core.conversations,
          adapters: this.core.adapters,
          sessionId: input.sessionId,
          agentId,
          signal: controller.signal,
          independentReview: input.independentReview,
          resumeFromRunId: input.resumeFromRunId,
          receivedInputId: options.receivedInputId,
          isSideChat: Boolean(context.value.session.parentSessionId),
          isCrossSession,
          hasCollaboration: Boolean(options.collaboration),
          hasPactCommand: Boolean(commandPrefix.pact),
          isAskOnly: Boolean(input.askOnly),
          isReplyToDecision: Boolean(input.replyToDecision),
          isParallelFanout: isPreDirectFanout,
          roleId: roleConfig.roleId,
          roleSlug: roleConfig.roleSlug,
          roleCapability: roleConfig.roleCapability,
        })
      const preSendActivityThroughSequence = isPreDirectFanout
        ? this.core.conversations.latestActivitySequence(input.sessionId)
        : undefined
      const handoff = await this.core
        .collectHandoff(
          input.sessionId,
          agentId,
          controller.signal,
          undefined,
          undefined,
          Boolean(options.collaboration || commandPrefix.pact),
          roleConfig.roleId,
          rolePersistence,
          handoffContextMode,
          preSendActivityThroughSequence,
          undefined,
          omitFoldedImages,
        )
        .catch((error: unknown) => {
          if (directFanoutBatchId && !controller.signal.aborted)
            this.core.contextBroker.reportFanoutFailure(
              { sessionId: input.sessionId, agentId, fanoutBatchId: directFanoutBatchId },
              1,
              'history',
              error,
            )
          throw error
        })
      if (this.core.disposed) return this.core.shuttingDown()
      if (controller.signal.aborted) return timedOut
      const drafts: AnchoredComment[] = []
      const effectiveTerminalAttachments = options.resolvedTerminalAttachments?.length
        ? options.resolvedTerminalAttachments
        : input.terminalAttachments?.length
          ? await resolveTerminalAttachments(
              this.core,
              input.sessionId,
              input.terminalAttachments,
              {
                returnedInputOperationId: input.returnedInputOperationId,
                queueReturnOperationId: input.queueReturnOperationId,
              },
            )
          : undefined
      const effectiveConversationAttachments = options.resolvedConversationAttachments?.length
        ? options.resolvedConversationAttachments
        : input.conversationAttachments?.length
          ? resolveConversationAttachments(
              this.core,
              input.sessionId,
              input.conversationAttachments,
              {
                returnedInputOperationId: input.returnedInputOperationId,
                queueReturnOperationId: input.queueReturnOperationId,
              },
            )
          : undefined
      let prompt = this.core.contextBroker.buildPromptEnvelope({
        preparedSkills: skillInvocation,
        sessionId: input.sessionId,
        message: { id: input.clientMessageId, content: input.content },
        comments: drafts,
        handoff,
        pendingImages: this.core.conversations.resolveMessageImages(
          input.sessionId,
          input.imageIds ?? [],
          options.imageOwnerKey,
        ),
        imageOwner: options.imageOwnerKey,
      })
      if (options.originCrossSession) {
        prompt.originCrossSession = options.originCrossSession
      }
      if (effectiveTerminalAttachments?.length) {
        prompt.terminalAttachments = effectiveTerminalAttachments
        prompt.sessionWorktreeBranch = context.value.session.worktree?.branchName ?? null
      }
      if (effectiveConversationAttachments?.length) {
        prompt.conversationAttachments = effectiveConversationAttachments
      }
      let collaboration = options.collaboration
      if (!collaboration && commandPrefix.pact) {
        const kind = commandPrefix.pact
        const task =
          input.content.slice(commandPrefix.argumentsStart).trim() ||
          'Use the explicit conversation context if it establishes the task. Otherwise ask at most three material questions before proceeding. No implementation scope is authorized until clarified.'
        const owner = entryOwner
        const frozenReviewerRole = kind === 'plan' ? planReviewerRole : reviewTargetRole
        collaboration = collaborationTaskSchema.parse({
          protocol: COLLABORATION_PROTOCOL,
          id: randomUUID(),
          sessionId: input.sessionId,
          kind,
          revision: 0,
          owner,
          reviewer: entryReviewer,
          ...(frozenReviewerRole
            ? {
                reviewerRoleId: frozenReviewerRole.id,
                reviewerRoleSlug: frozenReviewerRole.slug,
                reviewerRoleDisplayName: frozenReviewerRole.displayName,
              }
            : {}),
          task,
          taskMessageId: input.clientMessageId,
          stage: kind === 'plan' ? 'plan' : 'code_review',
          actor: agentId,
          status: 'running',
          automation: 'active',
          openMode: kind !== 'plan',
          ...(kind === 'plan' ? { planAuthor: agentId } : {}),
          runId: input.clientMessageId,
          inputSequence: 0,
          handledInputSequence: 0,
          planVersion: 0,
          discussionRounds: 0,
          reviewCycles: kind === 'review' ? 1 : 0,
          repairAttempts: 0,
        })
      }
      const syncLeadCompactRosterPrompt = (
        roles: readonly SessionRole[],
        config: ResolvedSessionRoleConfig,
      ) => {
        const eligible =
          config.roleId === LEAD_ROLE_ID &&
          !context.value.session.parentSessionId &&
          !input.askOnly &&
          !isReviewStage &&
          !(turnWriteAccess === 'read_only' && collaboration?.stage === 'reply')
        const compactRoster = eligible
          ? buildLeadCompactRosterPrompt(roles, {
              leadReadOnly: config.roleCapability === 'read_only',
              readOnlyOnly: collaboration?.stage === 'plan',
            })
          : undefined
        if (compactRoster) prompt.compactRoster = compactRoster
        else delete prompt.compactRoster
      }
      syncLeadCompactRosterPrompt(activeRoles, roleConfig)
      if (collaboration) {
        prompt.collaboration = this.core.conversations.collaborationPromptState(collaboration)
        prompt.collaborationBasis = await loadCollaborationBasis(
          this.core.conversations,
          this.core.images,
          prompt.collaboration,
          prompt.message.id,
          controller.signal,
        )
      }
      if (skillInvocation) prompt.targetAgentId = agentId
      const validatePrompt = (config: ResolvedSessionRoleConfig) =>
        preflightRoleSendPrompt({
          contextBroker: this.core.contextBroker,
          adapter,
          prompt,
          agentId,
          config,
          clientMessageId: input.clientMessageId,
          sessionId: input.sessionId,
          projectDirectory: context.value.projectDirectory,
          nativeSessionId:
            nativeContext?.state !== 'missing' ? nativeContext?.nativeSessionId : undefined,
          skipBudgetCheck: Boolean(directFanoutBatchId),
          skipAdapterPreflight: Boolean(collaboration),
        })
      validatePrompt(roleConfig)
      if (this.core.disposed) return this.core.shuttingDown()
      if (controller.signal.aborted) return timedOut
      let effectiveSettingsRevision = context.value.session.settingsRevision
      let effectiveSessionSettings = context.value.session.settings
      let effectiveRoleConfig = roleConfig
      if (
        !options.sourceMessageId &&
        !options.receivedInputId &&
        !options.collaborationActionReceiptId
      ) {
        const latestSession = this.core.sessions.find(input.sessionId)
        const latestAllowedAgents = latestSession
          ? new Set<RuntimeAgentId>(
              options.collaboration
                ? [options.collaboration.owner, options.collaboration.reviewer]
                : resolveConfiguredAgents(latestSession.settings),
            )
          : undefined
        if (
          !latestSession ||
          latestSession.status === 'archived' ||
          latestSession.settingsRevision !== context.value.session.settingsRevision ||
          (options.expectedSettingsRevision !== undefined &&
            latestSession.settingsRevision !== options.expectedSettingsRevision) ||
          !latestAllowedAgents ||
          targets.some((target) => !latestAllowedAgents.has(target))
        ) {
          await this.core.reconcileSessionSettingsChanged(input.sessionId).catch(() => undefined)
          throw new RunOperationConflictError(
            'Session settings changed while preparing your message. Your draft was preserved.',
          )
        }
      } else if (options.receivedInputId) {
        let reconciledRevision = context.value.session.settingsRevision
        let liveSession = this.core.sessions.find(input.sessionId)
        for (let attempt = 0; attempt < 2; attempt += 1) {
          if (!liveSession || liveSession.status === 'archived') break
          if (liveSession.settingsRevision === reconciledRevision) break
          reconciledRevision = liveSession.settingsRevision
          // oxlint-disable-next-line no-await-in-loop -- Only a fresh read after reconciliation can reveal another save.
          await this.core.reconcileSessionSettingsChanged(input.sessionId).catch(() => undefined)
          if (this.core.disposed) return this.core.shuttingDown()
          if (controller.signal.aborted) return timedOut
          liveSession = this.core.sessions.find(input.sessionId)
        }
        if (!liveSession || liveSession.status === 'archived') {
          throw new RunOperationConflictError('Session is unavailable.')
        }
        if (
          options.expectedBackgroundHandoff &&
          options.expectedSettingsRevision !== undefined &&
          liveSession.settingsRevision !== options.expectedSettingsRevision
        ) {
          return { kind: 'queue_required', admission: { kind: 'queue', reason: 'live_background' } }
        }
        if (liveSession.settingsRevision !== reconciledRevision) {
          throw new RunOperationConflictError(
            'Session settings changed repeatedly while preparing this queued message. Resume or edit it to retry.',
          )
        }
        const liveActiveRoles = resolveActiveRoles(liveSession.settings.roles)
        const liveExplicitRole = isCrossSession
          ? undefined
          : resolveComposerRoleOrThrow(liveSession.settings, commandPrefix)
        const liveAllowedAgents = new Set<RuntimeAgentId>(
          options.collaboration
            ? [
                options.collaboration.owner,
                options.collaboration.reviewer,
                ...(isCollaborationOpenMode(options.collaboration)
                  ? [options.collaboration.actor]
                  : []),
                ...(liveExplicitRole ? [liveExplicitRole.agentId] : []),
              ]
            : resolveConfiguredAgents(liveSession.settings),
        )
        const retiredTarget = targets.find((target) => !liveAllowedAgents.has(target))
        if (retiredTarget) {
          throw new RunOperationConflictError(
            `${agentDisplayName(retiredTarget)} is no longer configured in this Session.`,
          )
        }
        if (roleConfig.roleId === LEAD_ROLE_ID) {
          if (liveSession.settings.lead.agentId !== agentId) {
            throw new RunOperationConflictError(
              'Lead Agent changed while preparing this queued message. Resume or edit it to retry.',
            )
          }
          if (commandPrefix.pact === 'plan' && options.queuedPlanReviewerRoleId) {
            const livePlanReviewer = resolveRoleById(
              liveActiveRoles,
              options.queuedPlanReviewerRoleId,
            )
            if (
              !livePlanReviewer ||
              livePlanReviewer.capability !== 'read_only' ||
              livePlanReviewer.agentId !== entryReviewer ||
              (commandPrefix.roleSlug && livePlanReviewer.slug !== commandPrefix.roleSlug)
            ) {
              throw new RunOperationConflictError(
                'The selected plan reviewer changed or was retired while preparing this queued /plan. Resume or edit it to retry.',
              )
            }
          }
        } else {
          const liveRole = resolveRoleById(liveActiveRoles, roleConfig.roleId)
          const effectiveQueuedCapability =
            replyDecisionRun?.roleCapability ?? options.queuedRoleCapability
          if (
            !liveRole ||
            liveRole.agentId !== agentId ||
            liveRole.capability !== roleConfig.roleCapability ||
            (effectiveQueuedCapability === 'read_only' && liveRole.capability === 'write') ||
            (commandPrefix.roleSlug &&
              commandPrefix.pact !== 'plan' &&
              liveRole.slug !== commandPrefix.roleSlug)
          ) {
            throw new RunOperationConflictError(
              'Target role configuration changed while preparing this queued message. Resume or edit it to retry.',
            )
          }
        }
        effectiveSettingsRevision = liveSession.settingsRevision
        effectiveSessionSettings = liveSession.settings
        effectiveRoleConfig = resolveSessionRoleConfig(
          liveSession.settings,
          agentId,
          roleConfig.roleId,
        )
        const liveTurnWriteAccess = accessFor(effectiveRoleConfig.roleCapability)
        if (
          liveTurnWriteAccess !== requestedAccess ||
          effectiveRoleConfig.roleCapability !== roleConfig.roleCapability
        ) {
          throw new RunOperationConflictError(
            'Target role permissions changed while preparing this queued message. Resume or edit it to retry.',
          )
        }
        if (liveSession.settingsRevision !== context.value.session.settingsRevision) {
          syncLeadCompactRosterPrompt(liveActiveRoles, effectiveRoleConfig)
          validatePrompt(effectiveRoleConfig)
        }
      }
      const directFanoutRoles = resolveDirectFanoutRolesOrThrow({
        isCrossSession,
        hasCollaboration: Boolean(collaboration),
        isSideChat: Boolean(context.value.session.parentSessionId),
        settings: effectiveSessionSettings,
        commandPrefix,
        queuedParallelTargets: options.queuedParallelTargets,
      })
      const pendingTargets = directFanoutBatchId
        ? this.core.contextBroker.prepareDirectFanout(
            directFanoutBatchId,
            directFanoutRoles,
            prompt,
            handoff,
          )
        : []
      const primary = pendingTargets.shift()
      if (primary) {
        if (primary.role.agentId !== agentId) {
          firstFanoutSlot?.release()
          firstFanoutSlot = reserveInitialSlot(primary.role.agentId)
          if (!firstFanoutSlot) return this.core.capacityFailure('adapter')
        }
        prompt = primary.prompt
        effectiveRoleConfig = resolveSessionRoleConfig(
          effectiveSessionSettings,
          primary.role.agentId,
          primary.role.id,
        )
      }
      const admission = this.core.gate.resolveSendAdmission(input.sessionId, {
        allowDelegatedReaders: options.allowDelegatedReaders && !options.collaboration,
        expectedBackgroundHandoff: options.expectedBackgroundHandoff,
        allowSuccessor: !!options.receivedInputId,
        observedStop:
          options.baselineStopEpoch !== undefined &&
          this.core.stopEpoch(input.sessionId) !== options.baselineStopEpoch,
        prepared: {
          sessionId: input.sessionId,
          targetAgentId: agentId,
          targetRoleId: roleConfig.roleId,
          cwd: context.value.projectDirectory,
          controller,
          adapter,
        },
      })
      if (admission.kind === 'blocked') return this.core.gate.rejectSend(input.sessionId, admission)
      if (admission.kind === 'queue') return { kind: 'queue_required', admission }
      let inheritedWrite
      if (options.expectedBackgroundHandoff && !ticket && requestedAccess === 'write') {
        const access =
          admission.kind === 'handoff' &&
          mainLeadHandoff &&
          agentId === 'claude' &&
          adapter?.backgroundWriteCapable
            ? this.core.writes.leadHandoffAccess(
                input.sessionId,
                admission.target,
                context.value.projectDirectory,
              )
            : undefined
        if (access?.kind === 'deferred')
          return { kind: 'queue_required', admission: { kind: 'queue', reason: 'live_background' } }
        if (access?.kind === 'inherit_write') inheritedWrite = access
        if (admission.kind === 'immediate' || access?.kind === 'acquire_write')
          ticket = this.core.writes.reserveSend(input.sessionId, requestedAccess, true)
        if (ticket || inheritedWrite) turnWriteAccess = 'write'
      }
      // Handoff access is final only after the write reservation above.
      if (
        admission.kind === 'handoff' &&
        agentId === 'claude' &&
        hasClaudeNativeSkill(nativeInvocationPart(skillInvocation)) &&
        (admission.successorTurn?.requireBlockingReadOnlyHook ||
          (roleConfig.roleId === LEAD_ROLE_ID &&
            roleConfig.roleCapability === 'write' &&
            turnWriteAccess === 'read_only'))
      )
        throw new RunOperationConflictError(CLAUDE_FROZEN_SKILL_MESSAGE)
      if (this.core.gate.hasBusyNativeContext(input.sessionId, options.allowDelegatedReaders))
        return this.core.nativeBusy()
      if (rolePersistence === 'persistent') {
        const binding = this.core.conversations.nativeContext(
          input.sessionId,
          agentId,
          roleConfig.roleId,
        )
        if (this.core.gate.isBindingContinuationBlockingSend(binding))
          return this.core.nativeRecoveryRequired()
        if (
          binding?.bindingGeneration !== nativeContext?.bindingGeneration ||
          binding?.nativeSessionId !== nativeContext?.nativeSessionId
        )
          throw new RunOperationConflictError(
            'The native binding changed during message preparation.',
          )
      }
      if (agentId === 'agy')
        assertAgySendCapacity(
          this.core,
          context.value.executablePaths.agy,
          adapter,
          firstFanoutSlot,
          controller.signal,
        )
      this.core.writes.verifyDirectWriter(options.writerTarget, roleConfig.roleId, agentId)
      const begin: BeginRunInput = {
        includeReadyResults: options.allowDelegatedReaders,
        assertReadyResultsFit: (run, batch, superseded, reports) => {
          prompt.inputBatchRef = batch
          if (superseded?.length) prompt.supersededDelegations = superseded
          this.core.triage.attach(run, prompt, reports)
          validatePrompt(effectiveRoleConfig)
        },
        assertSupersededDelegationsFit: (supersededDelegations, inputBatchRef) =>
          this.core.contextBroker.assertPromptFitsBudget(
            { ...prompt, supersededDelegations, inputBatchRef },
            agentId,
            effectiveRoleConfig.instructions.trim() || undefined,
          ),
        receivedInputId: options.receivedInputId,
        receivedCheckoutId: options.receivedInputId ? ticket?.verifyCheckout() : undefined,
        ...(options.expectedReceivedQueueRevision !== undefined
          ? { expectedReceivedQueueRevision: options.expectedReceivedQueueRevision }
          : {}),
        ...(options.expectedReceivedBodyInputId !== undefined
          ? { expectedReceivedBodyInputId: options.expectedReceivedBodyInputId }
          : {}),
        ...(collaboration ? { collaboration } : {}),
        expectedCollaborationRevision: options.expectedCollaborationRevision,
        collaborationActionReceiptId: options.collaborationActionReceiptId,
        ...(skillInvocation ? { skillInvocation } : {}),
        sessionId: input.sessionId,
        clientMessageId: input.clientMessageId,
        content: input.content,
        ...(input.replyToDecision ? { replyToDecision: input.replyToDecision } : {}),
        ...(input.replaceTask ? { replaceTask: input.replaceTask } : {}),
        ...(input.imageIds?.length ? { imageIds: input.imageIds } : {}),
        ...(options.imageOwnerKey ? { imageOwnerKey: options.imageOwnerKey } : {}),
        ...(effectiveTerminalAttachments?.length
          ? { terminalAttachmentSnapshots: effectiveTerminalAttachments }
          : {}),
        ...(effectiveConversationAttachments?.length
          ? { conversationAttachmentSnapshots: effectiveConversationAttachments }
          : {}),
        ...(input.skills ? { skills: input.skills } : {}),
        ...(input.returnedInputOperationId
          ? { returnedInputOperationId: input.returnedInputOperationId }
          : {}),
        ...(input.queueReturnOperationId
          ? { queueReturnOperationId: input.queueReturnOperationId }
          : {}),
        observedQueueReturnOperationId: input.observedQueueReturnOperationId,
        ...(input.leadHandoffRunId ? { leadHandoffRunId: input.leadHandoffRunId } : {}),
        ...(options.resendFreshFromRunId
          ? { resendFreshFromRunId: options.resendFreshFromRunId }
          : {}),
        ...(options.resendSourceMessageId
          ? { resendSourceMessageId: options.resendSourceMessageId }
          : {}),
        expectedCommentsRevision: input.expectedCommentsRevision,
        commentIds: input.commentIds,
        freezeDrafts: input.freezeDrafts ?? !options.preserveDraftComments,
        ...(input.batchId ? { batchId: input.batchId } : {}),
        agentId: primary?.role.agentId ?? agentId,
        roleId: effectiveRoleConfig.roleId,
        roleSlug: effectiveRoleConfig.roleSlug,
        roleDisplayName: effectiveRoleConfig.roleDisplayName,
        roleCapability: effectiveRoleConfig.roleCapability,
        rolePersistence,
        turnWriteAccess,
        independentReview: input.independentReview,
        ...(input.resumeFromRunId ? { resumeFromRunId: input.resumeFromRunId } : {}),
        ...(directFanoutBatchId ? { fanoutBatchId: directFanoutBatchId } : {}),
        settingsRevision: effectiveSettingsRevision,
        model: effectiveRoleConfig.model,
        effort: effectiveRoleConfig.effort,
        route,
        ...(options.sourceMessageId ? { sourceMessageId: options.sourceMessageId } : {}),
        ...(options.preserveDraftComments ? { preserveDraftComments: true } : {}),
        ...(options.originCrossSession ? { originCrossSession: options.originCrossSession } : {}),
        handoffSourceRefs: handoff.sourceRefs,
        ...(context.value.session.titleSource === 'placeholder' && input.content.trim()
          ? {
              suggestedTitle: this.core.localTitle(
                input.content,
                context.value.session.parentSessionId ? 'New side chat' : 'New session',
              ),
            }
          : {}),
      }
      const successor = admission.kind === 'handoff' ? admission.successorTurn : undefined
      let started: BeginRunResult
      let consumedDelivery: ConsumedClaudeDelivery | undefined
      if (successor) {
        if (!adapter || !options.receivedInputId)
          throw new RunOperationConflictError('Claude successor requires a queued input.')
        clearTimeout(timeout)
        begin.includeReadyResults = false
        const consumed = await submitClaudeSuccessor(
          this.core,
          begin,
          prompt,
          successor,
          adapter,
          controller.signal,
          inheritedWrite,
          ticket?.bind,
        )
        started = consumed.started
        consumedDelivery = consumed.delivery
        // Native encoding froze the envelope. Execution updates only its top-level fields.
        prompt = { ...prompt }
      } else started = this.core.conversations.beginRun(begin)
      let published: ConversationPatch | undefined
      let firstFailure: unknown
      let handoffFirstSlot: AdapterSlotReservation | undefined
      let frozenSettingsForExecution = effectiveSessionSettings
      const fanoutController =
        started.created && directFanoutBatchId ? new AbortController() : undefined
      let fanoutOwner: DirectFanoutOwner | undefined
      const removeFanoutOwner = (): void => {
        if (!fanoutOwner) return
        fanoutOwner.pendingUnlaunchedCount = 0
        const currentSet = this.activeDirectFanouts.get(input.sessionId)
        currentSet?.delete(fanoutOwner)
        if (currentSet && currentSet.size === 0) this.activeDirectFanouts.delete(input.sessionId)
      }
      if (started.created && directFanoutBatchId && fanoutController) {
        const sessionOwners =
          this.activeDirectFanouts.get(input.sessionId) ?? new Set<DirectFanoutOwner>()
        this.activeDirectFanouts.set(input.sessionId, sessionOwners)
        fanoutOwner = {
          sessionId: input.sessionId,
          batchId: directFanoutBatchId,
          controller: fanoutController,
          pendingUnlaunchedCount: pendingTargets.length,
          completion: Promise.resolve(),
        }
        sessionOwners.add(fanoutOwner)
      }
      try {
        if (started.created && !context.value.session.parentSessionId) {
          this.core.liveProjection.publishSessionPromptCatalogRefresh(input.sessionId)
        }
        if (started.supersededDelegations && effectiveRoleConfig.roleId === LEAD_ROLE_ID)
          prompt.supersededDelegations = started.supersededDelegations
        prompt.inputBatchRef = this.core.conversations.inputBatchForRun(started.run.id) ?? undefined
        if (collaboration) {
          prompt.collaborationAuthorization =
            this.core.conversations.collaborationTurnAuthorization(started.run.id) ?? undefined
          prompt.collaboration = this.core.conversations.collaborationPromptState(
            this.core.conversations.collaboration(input.sessionId, started.run.id, false)!,
          )
          prompt.requiredInputScopeRef = prompt.collaborationAuthorization?.sourceManifestRef
        }
        let premarkedPreparing = false
        try {
          if (started.created) {
            this.core.resetBreakerOnUserInput(input.sessionId)
            this.core.liveProjection.setRunPreparing(
              input.sessionId,
              started.run.id,
              true,
              'dispatch',
              { publish: false },
            )
            premarkedPreparing = true
          }
          published = this.core.publish(started.patch)
          if (started.created) {
            this.core.interactions.cancelTitleEnrichment(input.sessionId)
            frozenSettingsForExecution =
              this.core.sessions.findSettingsRevision(
                input.sessionId,
                started.run.settingsRevision,
              ) ?? effectiveSessionSettings
            if (!successor) ticket?.bind(started.run)
            if (preparing?.controller === controller) preparing.transferredToRun = true
            handoffFirstSlot = firstFanoutSlot
            firstFanoutSlot = undefined
            void this.core.executor.execute(
              started.run,
              prompt,
              context.value.projectDirectory,
              frozenSettingsForExecution,
              context.value.executablePaths,
              handoffFirstSlot,
              adapter,
              admission.kind === 'handoff' ? admission.target : undefined,
              inheritedWrite,
              consumedDelivery,
            )
            premarkedPreparing = false
            handoffFirstSlot = undefined
          }
        } catch (execError) {
          if (premarkedPreparing) {
            this.core.liveProjection.clearRunPreparing(input.sessionId, started.run.id, {
              publish: false,
            })
            premarkedPreparing = false
          }
          throw execError
        }
      } catch (execError) {
        handoffFirstSlot?.release()
        if (consumedDelivery && adapter) {
          failConsumedSuccessor(this.core, adapter, started.run.id)
          throw execError
        }
        try {
          if (started.created) {
            failUnstartedRunBestEffort(
              this.core,
              started.run.id,
              execError,
              'Execution failed to start.',
              'run_start_failed',
            )
            if (primary)
              this.core.contextBroker.reportFanoutFailure(
                started.run,
                primary.targetOrdinal,
                'execute',
                execError,
              )
            noteLocalTelemetryDirectFanoutPreExecFailure(
              () => this.core.conversations.findRun(started.run.id),
              started.run,
              !pendingTargets.length,
            )
          }
          if (!started.created || !pendingTargets.length) {
            removeFanoutOwner()
            throw execError
          }
          firstFailure = execError
          firstFanoutSlot?.release()
          firstFanoutSlot = undefined
        } catch (cleanupError) {
          removeFanoutOwner()
          throw cleanupError
        }
      }
      if (started.created && directFanoutBatchId && fanoutOwner && fanoutController) {
        // The committed batch now owns cancellation and capacity, including a failed primary.
        if (preparing?.controller === controller)
          this.core.preparingSends.delete(input.clientMessageId)
        const admittedSibling = Promise.withResolvers<void>()
        const isFanoutStopped = (): boolean =>
          fanoutController.signal.aborted || this.core.disposed || this.core.gate.nativeQuitSealed()
        let launched = !firstFailure
        const activeOwner = fanoutOwner
        activeOwner.completion = (async () => {
          let exitedWithUncreatedTargets = false
          const sleepBounded = (): Promise<void> =>
            sleepWithAbortSignal(250, fanoutController.signal)
          const waitForCapacity = async (
            siblingRole: SessionRole,
          ): Promise<AdapterSlotReservation | undefined> => {
            for (;;) {
              if (isFanoutStopped()) return undefined
              this.core.recovery.preemptSilentNativeChecksForCapacity()
              const available = this.core.gate.availableSlots('foreground', input.sessionId)
              const sessionActive = this.core.activeExecutions.forSession(input.sessionId).length
              const canAdmit = sessionActive === 0 ? available >= 1 : available >= 2
              if (
                canAdmit &&
                !this.core.conversations.nativeRecoveryBlocksInput(
                  input.sessionId,
                  'delegated_read_only',
                  { ignoreFanoutBatchId: directFanoutBatchId },
                )
              ) {
                const siblingSlot = this.core.tryReserveAdapterSlot(
                  `${input.sessionId}:${siblingRole.agentId}:fanout-prep:${directFanoutBatchId}:${siblingRole.id}`,
                  {
                    agyExecutable:
                      siblingRole.agentId === 'agy' ? context.value.executablePaths.agy : undefined,
                    admissionClass: 'foreground',
                    allowFanoutRebind: true,
                  },
                )
                if (siblingSlot) {
                  this.core.directFanoutPreps.add(input.sessionId)
                  return siblingSlot
                }
              }
              // oxlint-disable-next-line no-await-in-loop -- Bounded sleep until capacity frees or fan-out aborts.
              await sleepBounded()
            }
          }
          try {
            while (pendingTargets.length && !isFanoutStopped()) {
              const { role, prompt: siblingPrompt, targetOrdinal } = pendingTargets[0]!
              let slot: AdapterSlotReservation | undefined
              let admitted = false
              let run: AgentRun | undefined
              let stage: FanoutDispatchFailure['stage'] = 'capacity'
              try {
                // oxlint-disable-next-line no-await-in-loop -- Preserve admission order and the foreground reserve.
                slot = await waitForCapacity(role)
                if (!slot) {
                  exitedWithUncreatedTargets = true
                  break
                }
                admitted = true
                if (isFanoutStopped()) {
                  exitedWithUncreatedTargets = true
                  break
                }
                stage = 'create_run'
                const sibling = this.core.conversations.beginDirectFanoutSiblingRun({
                  sessionId: input.sessionId,
                  userMessageId: started.run.userMessageId,
                  fanoutBatchId: directFanoutBatchId,
                  roleId: role.id,
                  roleSlug: role.slug,
                  roleDisplayName: role.displayName,
                  expectedRoleRevision: role.definitionRevision,
                  agentId: role.agentId,
                  model: role.model,
                  effort: role.effort,
                  speed: role.speed ?? 'native',
                  settingsRevision: started.run.settingsRevision,
                  independentReview: input.independentReview,
                  handoffSourceRefs: handoff.sourceRefs,
                })
                run = sibling.run
                activeOwner.pendingUnlaunchedCount = Math.max(
                  0,
                  activeOwner.pendingUnlaunchedCount - 1,
                )
                stage = 'publish'
                let premarkedSiblingPreparing = false
                this.core.liveProjection.setRunPreparing(
                  input.sessionId,
                  run.id,
                  true,
                  'dispatch',
                  {
                    publish: false,
                  },
                )
                premarkedSiblingPreparing = true
                try {
                  this.core.publish(sibling.patch)
                  stage = 'sandbox'
                  if (this.core.gate.failReadOnlyRunIfBatchSandboxBlocked(run)) {
                    this.core.liveProjection.clearRunPreparing(input.sessionId, run.id, {
                      publish: false,
                    })
                    premarkedSiblingPreparing = false
                    this.core.contextBroker.reportFanoutFailure(run, targetOrdinal, stage)
                    noteLocalTelemetryDirectFanoutPreExecFailure(
                      () => this.core.conversations.findRun(sibling.run.id),
                      run,
                    )
                  } else {
                    stage = 'execute'
                    this.core.directFanoutPreps.delete(input.sessionId)
                    void this.core.executor.execute(
                      run,
                      siblingPrompt,
                      context.value.projectDirectory,
                      frozenSettingsForExecution,
                      context.value.executablePaths,
                      slot,
                    )
                    premarkedSiblingPreparing = false
                    slot = undefined
                    launched = true
                    admittedSibling.resolve()
                  }
                } catch (siblingExecError) {
                  if (premarkedSiblingPreparing) {
                    this.core.liveProjection.clearRunPreparing(input.sessionId, run.id, {
                      publish: false,
                    })
                    premarkedSiblingPreparing = false
                  }
                  throw siblingExecError
                }
              } catch (error) {
                if (!run) {
                  activeOwner.pendingUnlaunchedCount = Math.max(
                    0,
                    activeOwner.pendingUnlaunchedCount - 1,
                  )
                  exitedWithUncreatedTargets = true
                }
                this.core.contextBroker.reportFanoutFailure(
                  run ?? {
                    sessionId: input.sessionId,
                    agentId: role.agentId,
                    fanoutBatchId: directFanoutBatchId,
                  },
                  targetOrdinal,
                  stage,
                  error,
                )
                if (run) {
                  const failed = run
                  failUnstartedRunBestEffort(
                    this.core,
                    failed.id,
                    error,
                    'Parallel specialist execution failed to start.',
                    'direct_fanout_start_failed',
                  )
                  noteLocalTelemetryDirectFanoutPreExecFailure(
                    () => this.core.conversations.findRun(failed.id),
                    failed,
                  )
                }
              } finally {
                if (admitted) this.core.directFanoutPreps.delete(input.sessionId)
                slot?.release()
              }
              pendingTargets.shift()
            }
            if (pendingTargets.length > 0) exitedWithUncreatedTargets = true
          } finally {
            pendingTargets.length = 0
            if (fanoutController.signal.aborted) {
              this.markDirectFanoutAborted(input.sessionId, directFanoutBatchId)
            }
            removeFanoutOwner()
            if (
              exitedWithUncreatedTargets &&
              !fanoutController.signal.aborted &&
              !this.core.disposed &&
              !this.core.gate.nativeQuitSealed()
            ) {
              try {
                this.core.publish(
                  this.core.conversations.metadataPatch(input.sessionId, {
                    fanoutBatchId: directFanoutBatchId,
                  }),
                )
              } catch {
                // Best-effort settlement notification refresh after pre-create fan-out exit.
              }
            }
            if (!this.core.disposed) this.core.collaboration.schedulePendingRoutedContinuations()
            if (!this.core.disposed && !this.core.gate.nativeQuitSealed())
              noteLocalTelemetryDirectFanoutLaunchDone(input.sessionId, directFanoutBatchId)
          }
        })()
        if (firstFailure) {
          // Return the durable receipt once a sibling launches or admission is still queued.
          const finished = await Promise.race([
            activeOwner.completion.then(() => true),
            admittedSibling.promise,
            sleepWithAbortSignal(250, fanoutController.signal),
          ])
          if (!launched && (finished || isFanoutStopped())) throw firstFailure
          return {
            ok: true,
            value: this.core.conversations.metadataPatch(input.sessionId, {
              fanoutBatchId: directFanoutBatchId,
            }),
          }
        }
      }
      firstFanoutSlot?.release()
      firstFanoutSlot = undefined
      return patchReply(published)
    } catch (error) {
      if (error instanceof RunOperationConflictError) {
        await this.core.reconcileSessionSettingsChanged(input.sessionId).catch(() => undefined)
      }
      return this.core.sendFailure(error)
    } finally {
      ticket?.release()
      firstFanoutSlot?.release()
      clearTimeout(timeout)
      controller.signal.removeEventListener('abort', onAbort)
    }
  }
}
