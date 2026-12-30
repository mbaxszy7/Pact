import { randomUUID } from 'node:crypto'

import type { AgentPromptEnvelope, ExpectedBackgroundHandoff } from '@pact/agent-runtime'
import type {
  CollaborationActionInput,
  CollaborationTask,
  ComposerCommandPrefix,
  ConversationPatch,
  RpcResult,
} from '@pact/contracts'
import type { ConversationRepository } from '@pact/persistence'

import {
  advanceAutomaticCollaboration,
  BUILTIN_ADVISOR_ROLE_ID,
  collaborationActionPrompt,
  collaborationInputGate,
  CollaborationTransitionError,
  DEFAULT_COLLABORATION_LIMITS,
  deriveCollaborationDecision,
  isCollaborationOpenMode,
  isConcurrentReadDelegation,
  LEAD_ROLE_ID,
  parseComposerCommandPrefix,
  crossSessionReadOnlyEscalation,
  activeQueuedStopTarget,
  canAutoDispatchWhenQueueDisabled,
  hasAnyWritableParticipant,
  hasValidDispatchAfterStop,
  nativeContextBusyMessageKey,
  resolveActiveRoles,
  resolveAdvisorRole,
  resolveRoleById,
  resolveRoleBySlug,
} from '@pact/contracts'
import { RunOperationConflictError } from '@pact/persistence'

import type { ConversationImages } from '../conversation-images'
import type { ConversationRuntimeCore } from '../conversation-runtime-core'
import type { SendOptions } from '../conversation-types'

import {
  MAX_AGENT_OPERATIONS,
  resolveSessionLeadAndAdvisor,
  supersededWriteExplainsAnchor,
} from '../conversation-types'
import { SessionDeliveryLoop } from './session-delivery-loop'
import { WorktreePromotionCutoverCoordinator } from './worktree-promotion-cutover-coordinator'

export async function loadCollaborationBasis(
  conversations: ConversationRepository,
  images: ConversationImages | undefined,
  task: CollaborationTask,
  currentMessageId: string,
  signal: AbortSignal,
): Promise<AgentPromptEnvelope['collaborationBasis']> {
  const read = async (id: string | undefined) => {
    if (!id || id === currentMessageId) return undefined
    const source = await conversations.readCollaborationSource(task.sessionId, id, signal)
    const resolvedImages = (source.images ?? []).map((image) => {
      if (!images) throw new Error('Task images are unavailable.')
      return images.resolve(task.sessionId, image)
    })
    return {
      id,
      content: source.content,
      inputBatchRef: conversations.inputBatchForMessage(task.sessionId, id) ?? undefined,
      comments: source.comments.map(({ id: commentId, body, anchor }) => ({
        id: commentId,
        body,
        anchor,
      })),
      ...(resolvedImages.length ? { images: resolvedImages } : {}),
      ...(source.terminalAttachments?.length
        ? { terminalAttachments: source.terminalAttachments }
        : {}),
      ...(source.conversationAttachments?.length
        ? { conversationAttachments: source.conversationAttachments }
        : {}),
    }
  }
  const original = await read(task.taskMessageId)
  const latest =
    task.latestUserMessageId !== task.taskMessageId
      ? await read(task.latestUserMessageId)
      : undefined
  return { ...(original ? { original } : {}), ...(latest ? { latest } : {}) }
}

function deriveCollaborationNotification(
  conversations: ConversationRepository,
  task: CollaborationTask,
): ConversationPatch['collaborationNotification'] {
  if (task.ending) return undefined
  const currentRun = conversations.findRun(task.runId)
  const runSettled =
    currentRun?.status === 'completed' &&
    currentRun.steerSummary?.settled !== false &&
    currentRun.nativeEffectsState !== 'pending' &&
    currentRun.nativeEffectsState !== 'unknown'
  if (
    runSettled &&
    !task.inputProcessing?.pending &&
    ((task.inputProcessing?.settled?.runId === task.runId &&
      Boolean(task.inputProcessing.settled.unchanged)) ||
      (task.authorization?.runId === task.runId &&
        task.authorization.replyIntentBasis?.kind === 'ask_only' &&
        Boolean(task.authorization.replyIntentBasis.askCheckpoint)))
  ) {
    return {
      taskId: task.id,
      revision: task.revision,
      runId: task.runId,
      state: 'complete',
      agentId: currentRun.agentId,
    }
  }
  const decision = deriveCollaborationDecision(task)
  type Notification = NonNullable<ConversationPatch['collaborationNotification']>
  let state: Notification['state'] | undefined
  if (task.status === 'complete') state = currentRun && !runSettled ? 'working' : 'complete'
  else if (task.status === 'failed') {
    if (task.pauseReason !== 'stopped') state = 'failure'
  } else if (decision.inputGate === 'incomplete') state = 'failure'
  else if (decision.inputGate === 'needs_reply') state = 'needs_user'
  else if (decision.inputGate === 'processing' || decision.inputGate === 'queued') state = 'working'
  else if (task.status === 'running') state = 'working'
  else if (task.status === 'questions' || task.status === 'ready') state = 'needs_user'
  else if (!isCollaborationOpenMode(task) && task.automation === 'paused') {
    if (task.pauseReason === 'user_message') state = 'working'
    else if (task.pauseReason !== 'stopped')
      state = task.pauseReason === 'failure' ? 'failure' : 'needs_user'
  } else if (decision.nextStage) state = 'auto_continue'
  else
    state =
      isCollaborationOpenMode(task) && decision.availableActions.length === 0
        ? runSettled
          ? 'complete'
          : 'working'
        : 'needs_user'
  return state
    ? {
        taskId: task.id,
        revision: task.revision,
        runId: task.runId,
        state,
        agentId: task.actor,
      }
    : undefined
}

/**
 * Autonomous deep coordinator owning collaboration workflow actions, routed continuations,
 * and the coalesced continuation scheduler directly against `ConversationRuntimeCore`.
 */
export class CollaborationAndHandoffCoordinator {
  private readonly deliveryLoop: SessionDeliveryLoop
  private readonly cutover: WorktreePromotionCutoverCoordinator

  constructor(private readonly core: ConversationRuntimeCore) {
    this.cutover = new WorktreePromotionCutoverCoordinator(core)
    this.deliveryLoop = new SessionDeliveryLoop(
      async (sessionId) => {
        await this.dispatchSessionStep(sessionId)
      },
      () => this.core.disposed,
    )
  }

  private async dispatchSessionStep(sessionId: string): Promise<void> {
    if (await this.cutover.step(sessionId)) return
    const pendingInput = this.core.conversations.receivedCollaborationInput(sessionId)
    if (pendingInput?.queueState === 'queued') {
      try {
        await this.dispatchReceivedInput(sessionId)
      } catch {
        if (this.core.disposed) return
        const current = this.core.conversations.receivedCollaborationInput(sessionId)
        if (
          current &&
          current.id === pendingInput.id &&
          current.queueState === 'queued' &&
          current.queueRevision === pendingInput.queueRevision
        ) {
          this.core.publish(
            this.core.conversations.pauseConversationQueue(
              sessionId,
              'Automatic delivery could not be prepared. Resume when ready.',
            ),
          )
        }
      }
      return
    }
    const task = this.core.conversations.collaboration(sessionId)
    if (task?.automation === 'active') {
      try {
        await this.dispatchWorkflowContinuation(sessionId)
      } catch (error) {
        if (this.core.disposed) return
        const current = this.core.conversations.collaboration(sessionId)
        if (!current || current.automation !== 'active') return
        this.core.publish(
          this.core.conversations.setCollaborationState({
            ...current,
            revision: current.revision + 1,
            automation: 'paused',
            pauseReason: 'failure',
            notice: (error instanceof Error
              ? error.message
              : 'Collaboration could not continue.'
            ).slice(0, 512),
          }),
        )
      }
    }
  }

  collaborationNotification(
    task: CollaborationTask,
  ): ConversationPatch['collaborationNotification'] {
    return deriveCollaborationNotification(this.core.conversations, task)
  }

  actOnCollaboration(input: CollaborationActionInput): Promise<RpcResult<ConversationPatch>> {
    if (this.core.disposed) return Promise.resolve(this.core.shuttingDown())
    if (this.core.gate.nativeQuitSealed()) return Promise.resolve(this.core.quitPrepared())
    if (this.core.conversations.archives.blocksSession(input.sessionId)) {
      return Promise.resolve(this.core.archiveBusy())
    }
    const request = JSON.stringify({
      taskId: input.taskId,
      revision: input.revision,
      action: input.action,
      clientMessageId: input.clientMessageId,
      ...(input.selectedFindingIds ? { selectedFindingIds: input.selectedFindingIds } : {}),
      ...(input.note !== undefined ? { note: input.note } : {}),
      ...(input.commentIds ? { commentIds: input.commentIds } : {}),
      ...(input.expectedCommentsRevision !== undefined
        ? { expectedCommentsRevision: input.expectedCommentsRevision }
        : {}),
      ...(input.freezeDrafts !== undefined ? { freezeDrafts: input.freezeDrafts } : {}),
    })
    const existing = this.core.collaborationActions.get(input.sessionId)
    if (existing) {
      return existing.request === request
        ? existing.task
        : Promise.resolve({
            ok: false,
            error: { code: 'CONFLICT', message: 'A collaboration action is already starting.' },
          })
    }
    const entry = {
      request,
      task: this.actOnCollaborationAdmitted(input).finally(() => {
        if (this.core.collaborationActions.get(input.sessionId) === entry) {
          this.core.collaborationActions.delete(input.sessionId)
          if (!this.core.disposed) this.schedulePendingRoutedContinuations()
        }
      }),
    }
    this.core.collaborationActions.set(input.sessionId, entry)
    return entry.task
  }

  abortPreparedWorkflow(sessionId: string): void {
    for (const preparing of this.core.preparingSends.values()) {
      if (
        preparing.input.sessionId === sessionId &&
        (preparing.options.collaboration || preparing.options.receivedInputId)
      ) {
        preparing.controller.abort()
      }
    }
  }

  async startWorkflowTurn(
    task: CollaborationTask,
    next: CollaborationTask,
    clientMessageId: string = randomUUID(),
    collaborationActionReceiptId?: string,
    action?: CollaborationActionInput['action'],
    selectedFindingIds?: readonly string[],
    fixAttachments?: {
      note?: string
      commentIds?: readonly string[]
      expectedCommentsRevision?: number
      freezeDrafts?: boolean
    },
    retryRoleOrigin?: {
      readonly roleId: string
      readonly turnWriteAccess?: 'read_only' | 'write' | undefined
    },
  ): Promise<RpcResult<ConversationPatch>> {
    const attachComments =
      action === 'fix' &&
      fixAttachments?.freezeDrafts !== false &&
      (fixAttachments?.freezeDrafts === true || (fixAttachments?.commentIds?.length ?? 0) > 0)
    const options: SendOptions = {
      preserveDraftComments: !attachComments,
      collaboration: next,
      expectedCollaborationRevision: task.revision,
      collaborationActionReceiptId,
      ...(action === 'retry' && retryRoleOrigin
        ? {
            retryOriginalRoleId: retryRoleOrigin.roleId,
            ...(retryRoleOrigin.turnWriteAccess
              ? { retryOriginalTurnWriteAccess: retryRoleOrigin.turnWriteAccess }
              : {}),
          }
        : {}),
    }
    const drafts = this.core.conversations.readPage({
      scope: 'drafts',
      sessionId: task.sessionId,
    })
    if (drafts.scope !== 'drafts') {
      return this.core.sendFailure(new Error('Comment drafts are unavailable.'))
    }
    const baseContent = collaborationActionPrompt(next, action, selectedFindingIds)
    const trimmedNote = action === 'fix' ? fixAttachments?.note?.trim() : ''
    const content = trimmedNote ? `${baseContent}\n\n${trimmedNote}` : baseContent
    return await this.core.sendAndSteer.enqueueSend(
      {
        sessionId: task.sessionId,
        clientMessageId,
        content,
        route: { type: 'agent', agentId: next.actor },
        expectedCommentsRevision:
          attachComments && fixAttachments?.expectedCommentsRevision !== undefined
            ? fixAttachments.expectedCommentsRevision
            : drafts.commentsRevision,
        commentIds: attachComments ? [...(fixAttachments?.commentIds ?? [])] : [],
        freezeDrafts: attachComments,
      },
      options,
    )
  }

  private async actOnCollaborationAdmitted(
    input: CollaborationActionInput,
  ): Promise<RpcResult<ConversationPatch>> {
    if (this.core.disposed) return this.core.shuttingDown()
    if (this.core.gate.nativeQuitSealed()) return this.core.quitPrepared()
    if (this.core.conversations.archives.blocksSession(input.sessionId)) {
      return this.core.archiveBusy()
    }
    await this.core.awaitSettlingExecution(input.sessionId)
    if (this.core.disposed) return this.core.shuttingDown()
    if (this.core.gate.nativeQuitSealed()) return this.core.quitPrepared()
    if (this.core.conversations.archives.blocksSession(input.sessionId)) {
      return this.core.archiveBusy()
    }
    if (
      !this.core.gate.activeBackgroundOwner(input.sessionId) &&
      !this.core.executor.isSessionFinalizingWorkspaceChanges(input.sessionId) &&
      this.core.executor.hasFailedWorkspaceFinalization(input.sessionId)
    ) {
      try {
        await this.core.executor.retryFailedWorkspaceFinalizations(input.sessionId)
      } catch {
        return this.core.sendFailure(
          new RunOperationConflictError(
            'Previous workspace changes or read-only audit could not be recorded. Try again when the workspace is ready.',
          ),
        )
      }
      if (this.core.disposed) return this.core.shuttingDown()
      if (this.core.gate.nativeQuitSealed()) return this.core.quitPrepared()
      if (this.core.conversations.archives.blocksSession(input.sessionId)) {
        return this.core.archiveBusy()
      }
    }
    try {
      const context = this.core.sessions.find(input.sessionId)
      const task = this.core.conversations.collaboration(input.sessionId)
      const prior = this.core.conversations.collaborationActionReceipt(input)
      if (prior?.boundRunId) {
        return { ok: true, value: this.core.conversations.runPatch(prior.boundRunId) }
      }
      if (prior && prior.state !== 'available') {
        return { ok: true, value: this.core.conversations.metadataPatch(input.sessionId) }
      }
      if (
        !context ||
        !task ||
        task.id !== input.taskId ||
        (!prior && task.revision !== input.revision)
      ) {
        throw new RunOperationConflictError('This collaboration action is no longer current.')
      }
      if (task.status === 'complete') {
        throw new RunOperationConflictError('This collaboration is already complete.')
      }
      if (this.core.conversations.receivedCollaborationInput(input.sessionId)) {
        throw new RunOperationConflictError(
          'Your queued message will be answered before collaboration continues.',
        )
      }
      const planRecoveryState = this.core.conversations.workflowPlanRecoveryState(task.runId)
      if (input.action === 'recover_plan') {
        if (
          !planRecoveryState?.recoveryRequired ||
          !planRecoveryState.canRecoverNow ||
          task.automation !== 'paused'
        ) {
          throw new RunOperationConflictError('There is no paused native plan source to restore.')
        }
        const settled = this.core.conversations.reconcileCompletedCollaboration(task.runId)
        if (settled) this.core.publish(settled)
        if (!this.core.conversations.workflowPlanSettled(task.runId)) {
          const checked = await this.core.recovery.checkNativeBinding(
            input.sessionId,
            planRecoveryState.actor,
            task.runId,
          )
          if (!checked.ok) return checked
        }
        const recovered = this.core.conversations.collaboration(input.sessionId)
        if (
          !recovered ||
          recovered.id !== task.id ||
          recovered.runId !== task.runId ||
          recovered.inputSequence !== task.inputSequence ||
          !this.core.conversations.workflowPlanSettled(task.runId) ||
          this.core.conversations.needsWorkflowPlanRecovery(task.runId)
        ) {
          throw new RunOperationConflictError(
            'The saved native plan could not be restored to this task. Its source is preserved; no Agent task was started.',
          )
        }
        if (
          recovered.stage === 'reply' &&
          (collaborationInputGate(recovered) ||
            recovered.inputProcessing?.settled?.runId !== recovered.runId ||
            recovered.inputProcessing.settled.inputSequence !== recovered.inputSequence)
        ) {
          throw new RunOperationConflictError(
            'The plan was restored, but your reply still needs confirmation. Check its response or recovery notice before continuing.',
          )
        }
        return { ok: true, value: this.core.conversations.metadataPatch(input.sessionId) }
      }
      if (planRecoveryState?.canRecoverNow) {
        throw new RunOperationConflictError(
          'Restore the saved native plan before continuing collaboration.',
        )
      }
      if (this.core.conversations.nativeRecoveryBlocksInput(input.sessionId, 'interactive_send')) {
        return this.core.nativeRecoveryRequired()
      }
      const prepared = this.core.conversations.prepareCollaborationAction(
        input,
        DEFAULT_COLLABORATION_LIMITS,
      )
      if (prepared.receipt.boundRunId) {
        return { ok: true, value: this.core.conversations.runPatch(prepared.receipt.boundRunId) }
      }
      if (!prepared.task || !prepared.next) {
        throw new RunOperationConflictError('The original action preparation is unavailable.')
      }
      try {
        return await this.startWorkflowTurn(
          prepared.task,
          prepared.next,
          input.clientMessageId,
          prepared.receipt.id,
          input.action,
          prepared.selectedFindingIds,
          input.action === 'fix' &&
            (input.note !== undefined ||
              input.commentIds !== undefined ||
              input.freezeDrafts !== undefined)
            ? {
                ...(input.note !== undefined ? { note: input.note } : {}),
                ...(input.commentIds !== undefined ? { commentIds: input.commentIds } : {}),
                ...(input.expectedCommentsRevision !== undefined
                  ? { expectedCommentsRevision: input.expectedCommentsRevision }
                  : {}),
                ...(input.freezeDrafts !== undefined ? { freezeDrafts: input.freezeDrafts } : {}),
              }
            : undefined,
          prepared.retryRoleOrigin,
        )
      } finally {
        this.core.conversations.cancelPreparedCollaborationAction(prepared.receipt.id)
      }
    } catch (error) {
      return this.core.sendFailure(error)
    }
  }

  canDispatchWorkflowContinuation(sessionId: string): boolean {
    return (
      !this.core.disposed &&
      !this.core.gate.nativeQuitSealed() &&
      !this.core.gate.hasSessionOperation(sessionId, { includeBackground: true }) &&
      this.core.gate.operationCount() < MAX_AGENT_OPERATIONS &&
      !this.core.conversations.receivedCollaborationInput(sessionId) &&
      !this.core.conversations.nativeRecoveryBlocksInput(sessionId, 'interactive_send') &&
      !this.core.conversations.hasPendingRoutedContinuation(sessionId) &&
      this.core.interactions.pendingNativeInteractions(sessionId).length === 0
    )
  }

  async dispatchWorkflowContinuation(sessionId: string): Promise<void> {
    if (!this.canDispatchWorkflowContinuation(sessionId)) return
    let task = this.core.conversations.collaboration(sessionId)
    const session = this.core.sessions.find(sessionId)
    if (
      !task ||
      !session ||
      session.status === 'archived' ||
      task.automation !== 'active' ||
      task.status !== 'waiting'
    ) {
      return
    }
    if (isCollaborationOpenMode(task)) return
    if (task.awaitingDelegationId) return
    const decision = deriveCollaborationDecision(task)
    if (decision.inputGate || !decision.nextStage) return
    let activeReviewerAgentId: CollaborationTask['reviewer'] | undefined
    if (decision.nextStage === 'plan_review') {
      const reviewerRoleId = task.reviewerRoleId ?? BUILTIN_ADVISOR_ROLE_ID
      const reviewerRole = resolveRoleById(
        resolveActiveRoles(session.settings.roles),
        reviewerRoleId,
      )
      if (!reviewerRole || reviewerRole.capability !== 'read_only') {
        const advisorRole = resolveAdvisorRole(session.settings.roles)
        if (!advisorRole) return
        const reboundTask: CollaborationTask = {
          ...task,
          revision: task.revision + 1,
          reviewer: advisorRole.agentId,
          reviewerRoleId: BUILTIN_ADVISOR_ROLE_ID,
          reviewerRoleSlug: advisorRole.slug,
          reviewerRoleDisplayName: advisorRole.displayName,
          reviewerRebindRequired: undefined,
          review: task.review?.stage === 'plan_review' ? undefined : task.review,
          reviewControlCoverage:
            task.review?.stage === 'plan_review' ? undefined : task.reviewControlCoverage,
        }
        this.core.publish(this.core.conversations.setCollaborationState(reboundTask))
        task = reboundTask
        activeReviewerAgentId = advisorRole.agentId
      } else if (reviewerRole.agentId !== task.reviewer) {
        activeReviewerAgentId = reviewerRole.agentId
      }
    }
    let next: CollaborationTask
    try {
      next = advanceAutomaticCollaboration(task, DEFAULT_COLLABORATION_LIMITS)
      if (activeReviewerAgentId && next.stage === 'plan_review') {
        next = { ...next, reviewer: activeReviewerAgentId, actor: activeReviewerAgentId }
      }
    } catch (error) {
      const current = this.core.conversations.collaboration(sessionId)
      if (current?.id !== task.id || current.revision !== task.revision) return
      const limitReached =
        error instanceof CollaborationTransitionError && error.reason.kind === 'limit'
      const notice = error instanceof Error ? error.message : 'Collaboration could not continue.'
      this.core.publish(
        this.core.conversations.setCollaborationState({
          ...task,
          revision: task.revision + 1,
          automation: 'paused',
          pauseReason: limitReached ? 'limit' : 'failure',
          notice: notice.slice(0, 512),
        }),
      )
      return
    }
    const sourceRun = this.core.conversations.findRun(task.runId)
    const nextTurnWriteAccess =
      next.stage === 'plan' || next.stage === 'plan_review' ? 'read_only' : 'write'
    const nextTargetRoleId =
      next.stage === 'plan_review' ? (next.reviewerRoleId ?? BUILTIN_ADVISOR_ROLE_ID) : LEAD_ROLE_ID
    const workflowDependencyUnconfirmed =
      (sourceRun &&
        sourceRun.controlDisposition !== 'abandoned' &&
        sourceRun.nativeEffectsState === 'unknown') ||
      (nextTurnWriteAccess === 'write' &&
        this.core.gate.hasUnknownBackgroundForAutomaticWrite(sessionId, nextTargetRoleId))
    if (workflowDependencyUnconfirmed) {
      const current = this.core.conversations.collaboration(sessionId)
      if (current?.id !== task.id || current.revision !== task.revision) return
      this.core.publish(
        this.core.conversations.setCollaborationState({
          ...task,
          revision: task.revision + 1,
          automation: 'paused',
          pauseReason: 'failure',
          notice:
            'Background work could not be confirmed before continuing this workflow. Resume when ready.',
        }),
      )
      return
    }
    const result = await this.startWorkflowTurn(task, next)
    if (!result.ok) {
      const current = this.core.conversations.collaboration(sessionId)
      if (current?.id !== task.id || current.revision !== task.revision) return
      this.core.publish(
        this.core.conversations.setCollaborationState({
          ...current,
          revision: current.revision + 1,
          automation: 'paused',
          pauseReason: 'failure',
          notice: result.error.message.slice(0, 512),
        }),
      )
    }
  }

  private readonly announcedCrossSessionWaits = new Map<string, string>()

  private publishQueuedCrossSessionWait(sessionId: string): void {
    const waiting = this.core.conversations.receivedCollaborationInput(sessionId)
    if (waiting?.queueState !== 'queued') {
      this.announcedCrossSessionWaits.delete(sessionId)
      return
    }
    const waitKey = `${waiting.id}:${waiting.queueRevision}`
    if (this.announcedCrossSessionWaits.get(sessionId) === waitKey) return
    try {
      const meta: unknown = JSON.parse(waiting.metadataJson)
      if (meta && typeof meta === 'object' && Reflect.get(meta, 'originCrossSession')) {
        this.announcedCrossSessionWaits.delete(sessionId)
        while (this.announcedCrossSessionWaits.size >= 256) {
          const oldest = this.announcedCrossSessionWaits.keys().next().value
          if (oldest === undefined) break
          this.announcedCrossSessionWaits.delete(oldest)
        }
        this.announcedCrossSessionWaits.set(sessionId, waitKey)
        this.core.publish(this.core.conversations.metadataPatch(sessionId))
      }
    } catch {
      /* ignore malformed metadata during best-effort wait projection */
    }
  }

  async dispatchReceivedInput(sessionId: string): Promise<void> {
    if (this.core.recovery.reconcilePendingStopRevocation(sessionId)) return
    if (
      this.core.disposed ||
      this.core.gate.nativeQuitSealed() ||
      this.core.routingOpenInputs.has(sessionId) ||
      this.core.executor.isSessionFinalizingWorkspaceChanges(sessionId) ||
      this.core.conversations.nativeRecoveryBlocksInput(sessionId, 'interactive_send', {
        liveReaderIds: this.core.gate.liveReaderIds(sessionId),
      })
    ) {
      this.publishQueuedCrossSessionWait(sessionId)
      return
    }
    if (this.core.executor.hasFailedWorkspaceFinalization(sessionId)) {
      const pendingQueue = this.core.conversations.queueState(sessionId)
      const pendingInput = this.core.conversations.readReceivedInput(sessionId)
      if (pendingQueue.input?.state === 'queued' && pendingInput?.manuallyResumed) {
        try {
          await this.core.executor.retryFailedWorkspaceFinalizations(sessionId)
        } catch {
          return
        }
        if (
          this.core.disposed ||
          this.core.gate.nativeQuitSealed() ||
          this.core.executor.hasFailedWorkspaceFinalization(sessionId)
        ) {
          return
        }
      } else {
        if (pendingQueue.input?.state === 'queued') {
          this.core.publish(
            this.core.conversations.pauseConversationQueue(
              sessionId,
              'Workspace changes or read-only audit could not be recorded. Resume when ready.',
              undefined,
              'conversation.queue.paused_execution_incomplete',
            ),
          )
        }
        return
      }
    }
    if (this.core.gate.hasSessionOperation(sessionId, { allowDelegatedReaders: true })) {
      this.publishQueuedCrossSessionWait(sessionId)
      return
    }
    this.core.recovery.preemptSilentNativeChecksForCapacity()
    if (this.core.gate.operationCount() >= MAX_AGENT_OPERATIONS) {
      this.publishQueuedCrossSessionWait(sessionId)
      return
    }
    const queue = this.core.conversations.queueState(sessionId)
    if (queue.input?.state !== 'queued') return
    const input = this.core.conversations.readReceivedInput(sessionId)
    const savedTask = this.core.conversations.collaboration(sessionId)
    const task = savedTask?.status === 'complete' ? undefined : savedTask
    const session = this.core.sessions.find(sessionId)
    const isCrossSessionInput = Boolean(input?.metadata.originCrossSession)
    const dispatchAfterStopValid = hasValidDispatchAfterStop(
      input?.metadata,
      input?.inputId,
      input?.digest,
    )
    const allowBackgroundDispatch = canAutoDispatchWhenQueueDisabled(
      input?.metadata,
      input?.inputId,
      input?.digest,
    )
    if (
      !input ||
      (!queue.enabled &&
        (Boolean(input.metadata.disabledByQueueToggle) ||
          (!input.taskId && !isCrossSessionInput && !allowBackgroundDispatch))) ||
      input.state !== 'accepted' ||
      !session ||
      session.status === 'archived'
    ) {
      return
    }
    const dispatchAfterStop = input.metadata.dispatchAfterStop
    if (dispatchAfterStop && !dispatchAfterStopValid) {
      this.core.recovery.safeRevokeCompoundStop(
        sessionId,
        dispatchAfterStop.runId,
        'The queued message changed before stopping. Resume when ready, or edit or remove the queued message.',
      )
      return
    }
    const effectiveStopTarget = activeQueuedStopTarget(input.metadata, input.inputId, input.digest)
    const targetRoleId = input.metadata.targetRoleId ?? LEAD_ROLE_ID
    const allowDelegatedReaders =
      targetRoleId === LEAD_ROLE_ID &&
      !input.taskId &&
      !session.parentSessionId &&
      !isCrossSessionInput &&
      !input.metadata.workflowCommand &&
      !input.metadata.originSideChat &&
      !input.metadata.replyToDecision
    const prefix: ComposerCommandPrefix = isCrossSessionInput
      ? { skills: [], argumentsStart: 0 }
      : parseComposerCommandPrefix(input.content, input.metadata.skills)
    const backgroundBusy = this.core.gate.hasSessionOperation(sessionId, {
      includeBackground: true,
      allowDelegatedReaders,
    })
    const liveLead =
      backgroundBusy &&
      allowDelegatedReaders &&
      session.settings.lead.agentId === 'claude' &&
      input.actor === 'claude' &&
      !effectiveStopTarget &&
      !input.metadata.writeLeaseWait &&
      !input.metadata.allowFinalizationWait &&
      !input.metadata.replaceTask &&
      !input.metadata.parallelTargets?.length &&
      input.metadata.route?.type !== 'all' &&
      !prefix.error &&
      !prefix.pact &&
      !prefix.btw &&
      !prefix.roleSlug &&
      this.core.gate.pendingClaudeLeadBackground(sessionId)
    if (backgroundBusy && (!liveLead || liveLead.id !== input.anchorRunId)) {
      this.publishQueuedCrossSessionWait(sessionId)
      return
    }
    // Keep the Stop epoch live through both the async launch check and enqueueSend preparation.
    const watch = liveLead ? this.core.beginStopEpochWatch(sessionId) : undefined
    using stopWatch = watch && { epoch: watch.epoch, [Symbol.dispose]: watch.release }
    let liveHandoffTarget: ExpectedBackgroundHandoff | undefined
    if (liveLead && stopWatch) {
      const allowSuccessor =
        queue.enabled ||
        canAutoDispatchWhenQueueDisabled(input.metadata, input.inputId, input.digest, {
          postTerminalSuccessor: true,
        })
      liveHandoffTarget = await this.core.gate.resolveImmediateLiveBackgroundHandoffFresh({
        sessionId,
        originalRun: liveLead,
        allowSuccessor,
        targetAgentId: session.settings.lead.agentId,
        targetRoleId: LEAD_ROLE_ID,
        allowSupersedeUnstartedWrite: false,
        hasWorkflowTask: Boolean(task),
        hasPactCommand: Boolean(prefix.pact),
        isParallelFanout: false,
        isCleanBrief: Boolean(input.metadata.independentReview || input.metadata.resumeFromRunId),
        isAskOnly: input.metadata.replyIntentBasis?.kind === 'ask_only',
        isReplyToDecision: Boolean(input.metadata.replyToDecision),
        observedStop: Boolean(effectiveStopTarget),
      })
      if (
        !liveHandoffTarget ||
        this.core.disposed ||
        this.core.gate.nativeQuitSealed() ||
        this.core.stopEpoch(sessionId) !== stopWatch.epoch
      )
        return
      const latestSession = this.core.sessions.find(sessionId)
      const latestTask = this.core.conversations.collaboration(sessionId)
      const latestQueue = this.core.conversations.queueState(sessionId)
      const latest = this.core.conversations.receivedCollaborationInput(sessionId)
      if (
        !latestSession ||
        latestSession.status === 'archived' ||
        latestSession.settingsRevision !== session.settingsRevision ||
        this.core.executor.isSessionFinalizingWorkspaceChanges(sessionId) ||
        this.core.executor.hasFailedWorkspaceFinalization(sessionId) ||
        latestQueue.enabled !== queue.enabled ||
        latestQueue.revision !== queue.revision ||
        latestQueue.input?.state !== 'queued' ||
        latestQueue.input.id !== input.id ||
        latest?.state !== 'accepted' ||
        latest.id !== input.id ||
        latest.actor !== input.actor ||
        latest.taskId !== input.taskId ||
        latest.queueRevision !== input.queueRevision ||
        latest.inputId !== input.inputId ||
        latest.digest !== input.digest ||
        latest.anchorRunId !== liveHandoffTarget.runId ||
        latest.metadataJson !== input.metadataJson ||
        (latestTask && latestTask.status !== 'complete')
      )
        return
      const admission = this.core.gate.resolveSendAdmission(sessionId, {
        allowDelegatedReaders,
        expectedBackgroundHandoff: liveHandoffTarget,
        allowSuccessor,
      })
      if (admission.kind !== 'handoff' && admission.kind !== 'immediate') return
    }
    const anchorRunForGate =
      isCrossSessionInput && input.anchorRunId === input.id
        ? undefined
        : this.core.conversations.findRun(input.anchorRunId)
    const stopTargetDispatchState =
      effectiveStopTarget && anchorRunForGate
        ? this.core.gate.classifyQueuedStopTargetForDispatch(
            sessionId,
            anchorRunForGate,
            effectiveStopTarget,
            Boolean(input.taskId),
          )
        : effectiveStopTarget
          ? ('mismatch' as const)
          : undefined
    if (stopTargetDispatchState === 'mismatch') {
      if (dispatchAfterStop) {
        this.core.recovery.safeRevokeCompoundStop(
          sessionId,
          dispatchAfterStop.runId,
          'The background task changed before stopping. Resume when ready, or edit or remove the queued message.',
        )
      } else {
        this.core.publish(
          this.core.conversations.pauseConversationQueue(
            sessionId,
            'The background task changed before stopping. Resume when ready, or edit or remove the queued message.',
            undefined,
            'conversation.queue.paused_background_unconfirmed',
          ),
        )
      }
      return
    }
    if (stopTargetDispatchState === 'unknown') {
      if (dispatchAfterStop) {
        this.core.recovery.safeRevokeCompoundStop(
          sessionId,
          dispatchAfterStop.runId,
          'Stop was not confirmed. Resume when ready, or edit or remove the queued message.',
        )
      } else {
        this.core.publish(
          this.core.conversations.pauseConversationQueue(
            sessionId,
            'Stop was not confirmed. Resume when ready, or edit or remove the queued message.',
            undefined,
            'conversation.queue.paused_background_unconfirmed',
          ),
        )
      }
      return
    }
    if (stopTargetDispatchState === 'pending') {
      return
    }
    const stopTargetSettled = stopTargetDispatchState === 'settled'
    const targetBinding = this.core.conversations
      .nativeContexts(sessionId)
      .find((ctx) => (ctx.roleId ?? LEAD_ROLE_ID) === targetRoleId)
    const targetUnconfirmed =
      this.core.gate.hasUnknownBackgroundForAutomaticWrite(
        sessionId,
        targetRoleId,
        liveHandoffTarget,
      ) ||
      anchorRunForGate?.nativeEffectsState === 'unknown' ||
      Boolean(
        targetBinding &&
        targetBinding.continuationState === 'recovery_required' &&
        !this.core.gate.isBindingContinuationBlockingSend(targetBinding),
      ) ||
      Boolean(
        input.taskId &&
        this.core.conversations.nativeRecoveryBlocksInput(sessionId, 'interactive_send'),
      )
    const allowFinalizationWait = Boolean(input.metadata.allowFinalizationWait)
    if (
      (!input.manuallyResumed || liveHandoffTarget) &&
      !stopTargetSettled &&
      !allowFinalizationWait &&
      targetUnconfirmed
    ) {
      this.core.publish(
        this.core.conversations.pauseConversationQueue(
          sessionId,
          'Background work could not be confirmed. Resume when ready, or edit or remove this message.',
          undefined,
          'conversation.queue.paused_background_unconfirmed',
        ),
      )
      return
    }
    const expectedInTaskReview = Boolean(input.metadata.inTaskReview)
    const actualInTaskReview = Boolean(
      input.taskId && task && this.core.conversations.isInTaskReviewCommand(task, prefix.pact),
    )
    if (
      prefix.error ||
      prefix.btw ||
      (session.parentSessionId && prefix.pact) ||
      expectedInTaskReview !== actualInTaskReview ||
      (Boolean(prefix.pact) && !expectedInTaskReview) !== input.metadata.workflowCommand ||
      (prefix.pact && input.taskId && !expectedInTaskReview)
    ) {
      this.core.publish(
        this.core.conversations.pauseConversationQueue(
          sessionId,
          prefix.error ??
            (prefix.btw
              ? '/btw opens a side chat instead of sending a regular message.'
              : session.parentSessionId && prefix.pact
                ? 'Side chats cannot run /plan or /review commands.'
                : 'The queued message no longer matches its frozen task. Edit it before sending.'),
        ),
      )
      return
    }
    if (
      isCrossSessionInput &&
      !input.manuallyResumed &&
      (input.metadata.originCrossSession?.sourcePermissionMode ||
        input.metadata.originCrossSession?.sourceReadOnly)
    ) {
      if (
        crossSessionReadOnlyEscalation({
          sourceReadOnly: input.metadata.originCrossSession.sourceReadOnly === true,
          targetReadOnly: !hasAnyWritableParticipant(session.settings, {
            isSideChat: Boolean(session.parentSessionId),
          }),
        })
      ) {
        this.core.publish(
          this.core.conversations.pauseConversationQueue(
            sessionId,
            'Received from a lower-permission session. Resume in this session when ready.',
            'cross_session_permission',
          ),
        )
        return
      }
    }
    if (isCrossSessionInput && task && task.status !== 'complete' && !task.ending) {
      // Never allow cross-session inputs to bypass an unfinished /plan or /review workflow lockout
      // by launching a free write-capable Lead turn before the workflow completes or is cancelled.
      if (task.status === 'running') return
      this.core.publish(
        this.core.conversations.pauseConversationQueue(
          sessionId,
          'This session has an active planning or review workflow. Finish or cancel it before resuming this cross-session message.',
        ),
      )
      return
    }
    const leaseWait = input.metadata.writeLeaseWait
    const selfAnchored = (isCrossSessionInput || !!leaseWait) && input.anchorRunId === input.id
    if (!selfAnchored) {
      const anchor = this.core.conversations.findRun(input.anchorRunId)
      if (!anchor || (input.taskId && input.taskId !== task?.id)) {
        this.core.publish(
          this.core.conversations.pauseConversationQueue(
            sessionId,
            'The queued message needs its original execution to be checked.',
          ),
        )
        return
      }
      if (['starting', 'running', 'recovering'].includes(anchor.status)) return
      let liveCompletedAnchor =
        anchor.id === liveHandoffTarget?.runId &&
        anchor.status === 'completed' &&
        anchor.nativeOutcome === 'completed' &&
        anchor.dispatchPhase === 'ended' &&
        anchor.nativeEffectsState === 'pending'
      let effectiveAnchor = anchor
      if (
        !input.manuallyResumed &&
        !input.taskId &&
        anchor.status === 'completed' &&
        anchor.nativeOutcome === 'completed' &&
        !this.core.conversations.hasCompleteResponse(anchor.id) &&
        !this.core.conversations.hasCompleteBackgroundReport(anchor.id)
      ) {
        // G3b-6: Follow delegation chain (parentRunId -> resumeLeadRunId) across the full batch
        // when Lead delegated without preamble text so M2 waits for every batch sibling before
        // checking the final Lead response instead of falsely pausing on member [0].
        let cursorRunId = anchor.id
        for (let hop = 0; hop < 32; hop += 1) {
          let parentDelegations = this.core.conversations.listDelegationsForParentRun(cursorRunId)
          if (liveCompletedAnchor && hop === 0) {
            parentDelegations = parentDelegations.filter((row) => {
              if (
                row.capability !== 'read_only' ||
                row.resumeLeadRunId ||
                row.clarification?.status === 'pending_lead' ||
                row.clarification?.status === 'pending_user'
              )
                return true
              const full = this.core.conversations.getRoleDelegation(row.id)
              return (
                !full?.nativeCallId.startsWith('claude:wake:') || !isConcurrentReadDelegation(full)
              )
            })
          }
          if (parentDelegations.length === 0) break
          if (
            parentDelegations.some(
              (delegation) =>
                delegation.status === 'queued_on_turn' ||
                delegation.status === 'awaiting_approval' ||
                delegation.status === 'approved' ||
                delegation.status === 'running' ||
                delegation.clarification?.status === 'pending_lead' ||
                delegation.clarification?.status === 'pending_user',
            )
          ) {
            return
          }
          const resumeLeadRunId = parentDelegations.find(
            (delegation) => delegation.resumeLeadRunId != null,
          )?.resumeLeadRunId
          if (!resumeLeadRunId) {
            if (
              parentDelegations.some(
                (delegation) =>
                  delegation.status === 'completed' ||
                  delegation.status === 'declined' ||
                  delegation.status === 'failed',
              )
            ) {
              return
            }
            break
          }
          const nextLead = this.core.conversations.findRun(resumeLeadRunId)
          if (!nextLead) break
          if (['starting', 'running', 'recovering'].includes(nextLead.status)) return
          liveCompletedAnchor = false
          effectiveAnchor = nextLead
          cursorRunId = nextLead.id
        }
      }
      if (
        !input.manuallyResumed &&
        !stopTargetSettled &&
        !allowFinalizationWait &&
        !input.taskId &&
        !liveCompletedAnchor &&
        (effectiveAnchor.status !== 'completed' ||
          effectiveAnchor.nativeOutcome !== 'completed' ||
          (!this.core.conversations.hasCompleteResponse(effectiveAnchor.id) &&
            !this.core.conversations.hasCompleteBackgroundReport(effectiveAnchor.id) &&
            !supersededWriteExplainsAnchor(
              this.core.conversations,
              effectiveAnchor,
              input.metadata.supersededWriteDelegationIds ?? [],
            )))
      ) {
        this.core.publish(
          this.core.conversations.pauseConversationQueue(
            sessionId,
            'The execution did not complete normally. Resume the queued message when ready.',
            undefined,
            'conversation.queue.paused_execution_incomplete',
          ),
        )
        return
      }
      if (
        !allowFinalizationWait &&
        ((effectiveAnchor.dispatchPhase !== 'ended' &&
          !(
            (input.manuallyResumed &&
              ['not_sent', 'rejected'].includes(effectiveAnchor.dispatchPhase ?? 'not_sent')) ||
            (input.taskId && this.core.conversations.workflowInputWasNotSent(effectiveAnchor))
          )) ||
          (effectiveAnchor.nativeEffectsState !== 'settled' &&
            effectiveAnchor.nativeEffectsState !== 'not_dispatched' &&
            !liveCompletedAnchor))
      ) {
        return
      }
    }
    if (input.taskId && task?.status === 'running') return
    const intent = input.metadata.replyIntentBasis
    const askOnly = intent?.kind === 'ask_only'
    if (
      askOnly &&
      (!task ||
        task.id !== input.taskId ||
        task.revision !== intent.taskRevision + 1 ||
        task.inputSequence !== intent.priorInputSequence)
    ) {
      this.core.publish(
        this.core.conversations.pauseConversationQueue(
          sessionId,
          'The task checkpoint changed. Return your question to the composer.',
        ),
      )
      return
    }
    if (input.metadata.workflowCommand) {
      const reference = input.metadata.replaceTask
      if (
        (task && (!reference || reference.taskId !== task.id)) ||
        (!task && reference && savedTask?.id !== reference.taskId)
      ) {
        this.core.publish(
          this.core.conversations.pauseConversationQueue(
            sessionId,
            'This command no longer matches the current task. Edit it to confirm the current task, or remove it.',
          ),
        )
        return
      }
    }
    let activeTask = task
    let targetActor = input.actor
    let next: CollaborationTask | undefined
    const requestedRoute = input.metadata.route ?? prefix.route
    const activeRoles = resolveActiveRoles(session.settings.roles)
    const replyDecisionRun = input.metadata.replyToDecision
      ? this.core.conversations.findRun(input.metadata.replyToDecision.runId)
      : undefined
    const effectiveFrozenRoleCapability =
      replyDecisionRun?.roleCapability ?? input.metadata.targetRoleCapability
    const frozenTargetRoleId = input.metadata.targetRoleId
    const frozenRole =
      frozenTargetRoleId && frozenTargetRoleId !== LEAD_ROLE_ID
        ? resolveRoleById(activeRoles, frozenTargetRoleId)
        : undefined
    if (
      leaseWait &&
      (!frozenRole ||
        frozenRole.definitionRevision !== leaseWait.definitionRevision ||
        frozenRole.agentId !== input.actor ||
        frozenRole.capability !== 'write' ||
        this.core.writes.checkoutId(sessionId) !== leaseWait.checkoutId)
    ) {
      this.core.publish(
        this.core.conversations.pauseConversationQueue(
          sessionId,
          'The queued writer or checkout changed. Edit or remove the queued message.',
        ),
      )
      return
    }
    if (frozenTargetRoleId && frozenTargetRoleId !== LEAD_ROLE_ID) {
      if (!frozenRole) {
        this.core.publish(
          this.core.conversations.pauseConversationQueue(
            sessionId,
            'The target role for this queued message is no longer active in this Session. Edit or remove the queued message.',
          ),
        )
        return
      }
      if (prefix.roleSlug && prefix.pact !== 'plan' && frozenRole.slug !== prefix.roleSlug) {
        this.core.publish(
          this.core.conversations.pauseConversationQueue(
            sessionId,
            `@${prefix.roleSlug} now refers to a different role than when this message was queued. Edit or remove the queued message.`,
          ),
        )
        return
      }
      if (effectiveFrozenRoleCapability === 'read_only' && frozenRole.capability === 'write') {
        this.core.publish(
          this.core.conversations.pauseConversationQueue(
            sessionId,
            `@${frozenRole.slug} was upgraded to file-editing after this message was queued. Edit or re-send to confirm.`,
          ),
        )
        return
      }
    } else if (
      frozenTargetRoleId === LEAD_ROLE_ID &&
      effectiveFrozenRoleCapability === 'read_only' &&
      (session.settings.lead.capability ?? 'write') === 'write'
    ) {
      this.core.publish(
        this.core.conversations.pauseConversationQueue(
          sessionId,
          'Lead was upgraded to file-editing after this message was queued. Edit or re-send to confirm.',
        ),
      )
      return
    }
    if (prefix.pact === 'plan' && input.metadata.planReviewerRoleId) {
      const frozenPlanReviewer = resolveRoleById(activeRoles, input.metadata.planReviewerRoleId)
      if (
        !frozenPlanReviewer ||
        (prefix.roleSlug && frozenPlanReviewer.slug !== prefix.roleSlug) ||
        frozenPlanReviewer.capability !== 'read_only'
      ) {
        this.core.publish(
          this.core.conversations.pauseConversationQueue(
            sessionId,
            'The selected plan reviewer changed or was retired after this /plan was queued. Edit or remove the queued message.',
          ),
        )
        return
      }
    }
    const explicitRole =
      frozenRole && prefix.pact !== 'plan'
        ? frozenRole
        : prefix.pact === 'plan' && input.metadata.planReviewerRoleId
          ? resolveRoleById(activeRoles, input.metadata.planReviewerRoleId)
          : prefix.roleSlug
            ? resolveRoleBySlug(activeRoles, prefix.roleSlug)
            : undefined
    if (prefix.roleSlug && !explicitRole) {
      this.core.publish(
        this.core.conversations.pauseConversationQueue(
          sessionId,
          `@${prefix.roleSlug} is no longer an active role in this Session. Edit the queued message before sending.`,
        ),
      )
      return
    }
    if (prefix.pact === 'plan' && explicitRole && explicitRole.capability !== 'read_only') {
      this.core.publish(
        this.core.conversations.pauseConversationQueue(
          sessionId,
          `Plan reviewer @${explicitRole.slug} must be a read-only role. Edit the queued message before sending.`,
        ),
      )
      return
    }
    if (expectedInTaskReview && input.taskId && activeTask) {
      const reviewRole = explicitRole ?? resolveAdvisorRole(activeRoles)
      const explicitReviewer =
        reviewRole?.agentId ??
        (requestedRoute?.type === 'agent' ? requestedRoute.agentId : undefined)
      next = this.core.conversations.workflowInTaskReview(activeTask, explicitReviewer, reviewRole)
      next.latestUserMessageId = input.id
      targetActor = next.actor
    } else if (input.taskId && activeTask) {
      if (explicitRole && prefix.pact !== 'plan') targetActor = explicitRole.agentId
      next = this.core.conversations.workflowReply(activeTask, targetActor, askOnly)
      if (askOnly && next.stage !== 'reply') {
        this.core.publish(
          this.core.conversations.pauseConversationQueue(
            sessionId,
            'Ask-only questions require a read-only reply stage.',
          ),
        )
        return
      }
      if (!askOnly) next.latestUserMessageId = input.id
    } else if (explicitRole && prefix.pact !== 'plan') {
      targetActor = explicitRole.agentId
    } else if (frozenTargetRoleId === LEAD_ROLE_ID) {
      targetActor = session.settings.lead.agentId
    }
    if (
      !next &&
      !prefix.pact &&
      !isCrossSessionInput &&
      !input.metadata.originSideChat &&
      frozenRole?.capability === 'write'
    ) {
      if (
        !leaseWait &&
        !this.core.conversations.writes.pinQueuedWriter(
          sessionId,
          input.id,
          input.queueRevision,
          this.core.writes.checkoutId(sessionId),
          frozenRole.definitionRevision,
        )
      )
        return
      if (this.core.writes.directBlocked(sessionId)) return
    }
    const resolvedQueuedRoleId =
      prefix.pact === 'plan'
        ? LEAD_ROLE_ID
        : frozenRole
          ? frozenRole.id
          : explicitRole
            ? explicitRole.id
            : frozenTargetRoleId
    // Keep a writable Inbox delivery queued only when its target cannot write.
    if (
      isCrossSessionInput &&
      resolvedQueuedRoleId === LEAD_ROLE_ID &&
      (session.settings.lead.capability ?? 'write') === 'write' &&
      (!input.metadata.originCrossSession?.sourceReadOnly || input.manuallyResumed) &&
      this.core.writes.directBlocked(sessionId)
    ) {
      this.publishQueuedCrossSessionWait(sessionId)
      return
    }
    this.announcedCrossSessionWaits.delete(sessionId)
    const currentDrafts = this.core.conversations.readPage({ scope: 'drafts', sessionId })
    if (currentDrafts.scope !== 'drafts') return
    const queuedSession = this.core.sessions.find(sessionId)
    const queuedLeadAndAdvisor = queuedSession
      ? resolveSessionLeadAndAdvisor(queuedSession.settings)
      : undefined
    const initialQueueRevision = this.core.conversations.queueState(sessionId).revision
    const result = await this.core.sendAndSteer.enqueueSend(
      {
        sessionId,
        clientMessageId: input.id,
        content: input.content,
        ...(input.metadata.replyToDecision
          ? { replyToDecision: input.metadata.replyToDecision }
          : {}),
        ...(input.metadata.replaceTask ? { replaceTask: input.metadata.replaceTask } : {}),
        route:
          input.metadata.route?.type === 'all'
            ? { type: 'all' }
            : { type: 'agent', agentId: targetActor },
        ...(input.metadata.independentReview ? { independentReview: true as const } : {}),
        ...(input.metadata.resumeFromRunId
          ? { resumeFromRunId: input.metadata.resumeFromRunId }
          : {}),
        ...(input.metadata.skills.length ? { skills: input.metadata.skills } : {}),
        expectedCommentsRevision: currentDrafts.commentsRevision,
        commentIds: [],
        ...(input.metadata.batchId ? { batchId: input.metadata.batchId } : {}),
        freezeDrafts: false,
        ...(input.metadata.imageIds.length ? { imageIds: input.metadata.imageIds } : {}),
        ...(input.metadata.terminalAttachments?.length
          ? {
              terminalAttachments: input.metadata.terminalAttachments.map((snapshot) => ({
                terminalId: snapshot.terminalId,
                title: snapshot.title,
                cwd: snapshot.cwd,
                ...(snapshot.worktreeBranch !== undefined
                  ? { worktreeBranch: snapshot.worktreeBranch }
                  : {}),
                ...(snapshot.command !== undefined ? { command: snapshot.command } : {}),
                state: snapshot.state,
                exitCode: snapshot.exitCode,
                capturedText: snapshot.excerpt,
                capturedTruncated: snapshot.truncated,
                capturedAt: snapshot.capturedAt,
              })),
            }
          : {}),
        ...(input.metadata.conversationAttachments?.length
          ? {
              conversationAttachments: input.metadata.conversationAttachments.map((snapshot) => ({
                sessionId: snapshot.sessionId,
              })),
            }
          : {}),
      },
      {
        ...(next
          ? { collaboration: next, expectedCollaborationRevision: activeTask!.revision }
          : {}),
        queuedRoute:
          input.metadata.route?.type === 'all'
            ? 'firstAgentId' in input.metadata.route && 'secondAgentId' in input.metadata.route
              ? input.metadata.route
              : {
                  type: 'all',
                  firstAgentId: targetActor,
                  secondAgentId:
                    queuedLeadAndAdvisor && queuedLeadAndAdvisor[0] === targetActor
                      ? queuedLeadAndAdvisor[1]
                      : (queuedLeadAndAdvisor?.[0] ?? targetActor),
                }
            : { type: 'agent', agentId: targetActor },
        ...(resolvedQueuedRoleId ? { queuedRoleId: resolvedQueuedRoleId } : {}),
        ...(effectiveFrozenRoleCapability
          ? { queuedRoleCapability: effectiveFrozenRoleCapability }
          : {}),
        ...(prefix.pact === 'plan' && input.metadata.planReviewerRoleId
          ? { queuedPlanReviewerRoleId: input.metadata.planReviewerRoleId }
          : {}),
        ...(input.metadata.parallelTargets?.length
          ? { queuedParallelTargets: input.metadata.parallelTargets }
          : {}),
        preserveDraftComments: true,
        receivedInputId: input.id,
        frozenUniversal: input.universalSkillInvocation ?? null,
        allowDelegatedReaders,
        expectedBackgroundHandoff: liveHandoffTarget,
        expectedSettingsRevision: session.settingsRevision,
        baselineStopEpoch: stopWatch?.epoch,
        expectedReceivedQueueRevision: input.queueRevision,
        expectedReceivedBodyInputId: input.inputId,
        receivedComments: input.comments,
        ...(input.metadata.originSideChat ? { originSideChat: input.metadata.originSideChat } : {}),
        ...(input.metadata.originCrossSession
          ? { originCrossSession: input.metadata.originCrossSession }
          : {}),
        ...(input.metadata.terminalAttachments?.length
          ? { resolvedTerminalAttachments: input.metadata.terminalAttachments }
          : {}),
        ...(input.metadata.conversationAttachments?.length
          ? { resolvedConversationAttachments: input.metadata.conversationAttachments }
          : {}),
      },
    )
    if (
      !result.ok &&
      this.core.conversations.receivedCollaborationInput(sessionId)?.id === input.id
    ) {
      const latestQueue = this.core.conversations.queueState(sessionId)
      const latestQueued = this.core.conversations.readReceivedInput(sessionId)
      const latestStillAllowedWhenDisabled = canAutoDispatchWhenQueueDisabled(
        latestQueued?.metadata,
        latestQueued?.inputId,
        latestQueued?.digest,
      )
      const queueEligibilityChanged =
        latestQueue.revision !== initialQueueRevision ||
        latestQueue.input?.state !== 'queued' ||
        !latestQueued ||
        latestQueued.id !== input.id ||
        latestQueued.inputId !== input.inputId ||
        latestQueued.digest !== input.digest ||
        latestQueued.queueRevision !== input.queueRevision ||
        (!latestQueue.enabled &&
          !latestQueued.taskId &&
          !latestQueued.metadata.originCrossSession &&
          !latestStillAllowedWhenDisabled)
      const transientWaitFailure =
        result.error.code === 'AGENT_CAPACITY' ||
        result.error.messageKey === nativeContextBusyMessageKey
      if (transientWaitFailure) {
        this.publishQueuedCrossSessionWait(sessionId)
      } else if (queueEligibilityChanged) {
        // Queue settings, state, or coalesced input changed during async prep:
        // preserve the newer intent and re-evaluate eligibility instead of pausing.
        this.schedulePendingRoutedContinuations()
      } else {
        const isPrivilegePause =
          result.error.message ===
          'Received from a lower-permission session. Resume in this session when ready.'
        this.core.publish(
          this.core.conversations.pauseConversationQueue(
            sessionId,
            result.error.message,
            isPrivilegePause ? 'cross_session_permission' : undefined,
          ),
        )
      }
    }
  }

  private queueScanDone = false
  private workflowScanDone = false

  wakeSession(sessionId: string): void {
    if (this.core.disposed) return
    void this.deliveryLoop.wake(sessionId)
  }

  schedulePendingRoutedContinuations(sessionId?: string, continueWorkflowScan = false): void {
    if (this.core.disposed) return
    if (
      sessionId &&
      this.core.conversations.receivedCollaborationInput(sessionId)?.queueState === 'queued'
    )
      this.wakeSession(sessionId)
    if (!continueWorkflowScan) {
      this.queueScanDone = false
      this.workflowScanDone = false
      if (this.core.workflowCandidateCursor) {
        this.core.workflowCandidateRescan = true
      }
      if (this.core.queueCandidateCursor) {
        this.core.queueCandidateRescan = true
      }
    }
    // A queued immediate already sees all changes. Only a scan in progress can
    // have passed the affected item and require another wake.
    if (this.core.pendingContinuationScheduled) {
      if (this.core.pendingContinuationImmediate) return
      this.core.pendingContinuationWakeAgain = true
      return
    }
    this.core.pendingContinuationScheduled = true
    this.core.pendingContinuationImmediate = setImmediate(() => {
      this.core.pendingContinuationImmediate = undefined
      void this.resumePendingRoutedContinuations()
        .catch(() => undefined)
        .finally(() => {
          this.core.pendingContinuationScheduled = false
          if (this.core.pendingContinuationWakeAgain) {
            this.core.pendingContinuationWakeAgain = false
            this.schedulePendingRoutedContinuations(
              undefined,
              Boolean(
                this.core.workflowCandidateCursor ||
                this.core.queueCandidateCursor ||
                this.queueScanDone ||
                this.workflowScanDone,
              ),
            )
          }
        })
    })
  }

  private async resumePendingRoutedContinuations(): Promise<void> {
    this.core.delegations?.reconcilePendingSessions()
    for (const id of this.core.conversations.worktreePromotions.listActiveSessionIds())
      this.wakeSession(id)
    if (!this.queueScanDone) {
      if (!this.core.queueCandidateCursor) this.core.queueCandidateRescan = false
      const queuePageSize = 16
      const queuedCandidates = this.core.conversations.pendingCollaborationInputs(
        this.core.queueCandidateCursor,
        queuePageSize,
      )
      for (const pending of queuedCandidates) {
        void this.deliveryLoop.wake(pending.sessionId)
      }
      if (
        queuedCandidates.length === queuePageSize &&
        this.core.gate.operationCount() < MAX_AGENT_OPERATIONS &&
        !this.core.disposed
      ) {
        const lastQueued = queuedCandidates.at(-1)!
        this.core.queueCandidateCursor = {
          createdAt: lastQueued.createdAt,
          id: lastQueued.id,
        }
        this.core.pendingContinuationWakeAgain = true
      } else {
        this.core.queueCandidateCursor = undefined
        if (this.core.queueCandidateRescan) {
          this.core.queueCandidateRescan = false
          this.core.pendingContinuationWakeAgain = true
        } else {
          this.queueScanDone = true
        }
      }
    }
    if (!this.workflowScanDone) {
      if (!this.core.workflowCandidateCursor) this.core.workflowCandidateRescan = false
      const workflowCandidates = this.core.conversations.pendingWorkflowTasks(
        this.core.workflowCandidateCursor,
      )
      for (const pending of workflowCandidates) {
        void this.deliveryLoop.wake(pending.sessionId)
      }
      if (
        workflowCandidates.length === 5 &&
        this.core.gate.operationCount() < MAX_AGENT_OPERATIONS &&
        !this.core.disposed
      ) {
        const last = workflowCandidates.at(-1)!
        this.core.workflowCandidateCursor = { updatedAt: last.updatedAt, id: last.id }
        this.core.pendingContinuationWakeAgain = true
      } else {
        this.core.workflowCandidateCursor = undefined
        if (this.core.workflowCandidateRescan) {
          this.core.workflowCandidateRescan = false
          this.core.pendingContinuationWakeAgain = true
        } else {
          this.workflowScanDone = true
        }
      }
    }
  }
}
