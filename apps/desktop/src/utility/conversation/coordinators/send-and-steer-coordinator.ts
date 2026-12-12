import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

import type { AgentPromptEnvelope } from '@pact/agent-runtime'
import type {
  AgentRun,
  AnchoredComment,
  CollaborationTask,
  ComposerCommandPrefix,
  ConversationMessageRoute,
  ConversationPatch,
  ConversationQueueActionInput,
  ConversationQueueEnabledInput,
  ConversationQueueReturnInput,
  ConversationSendInput,
  ConversationSnapshot,
  FrozenSkillInvocation,
  OriginSideChat,
  RpcResult,
  RuntimeAgentId,
  SessionRole,
  SessionSettings,
  TerminalAttachmentDraft,
  TerminalAttachmentSnapshot,
} from '@pact/contracts'
import type { ConversationImage } from '@pact/contracts/images'

import {
  AGENTS,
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
  LEAD_ROLE_ID,
  MAX_TERMINAL_ATTACHMENT_TAIL_BYTES,
  MAX_TERMINAL_ATTACHMENTS_JSON_BYTES,
  pactCommandRouteAllowed,
  parseComposerCommandPrefix,
  crossSessionTargetExceedsSourcePrivilege,
  RETIRED_ALL_MENTION_ERROR,
  resolveActiveRoles,
  resolveAdvisorRole,
  resolveConfiguredAgents,
  resolveRoleById,
  resolveRoleBySlug,
  terminalAttachmentSnapshotsSchema,
} from '@pact/contracts'
import { RunOperationConflictError } from '@pact/persistence'

import type { ConversationRuntimeCore } from '../conversation-runtime-core'
import type {
  ActiveExecution,
  PreparedSession,
  PreparingSend,
  SendOptions,
} from '../conversation-types'
import type { CollectedHandoff } from '../cross-agent-context-broker'

import {
  BACKGROUND_INPUT_REASON,
  MAX_AGENT_OPERATIONS,
  resolveSessionLeadAndAdvisor,
  resolveSessionRoleConfig,
  sliceTerminalTailUtf8,
  stripTerminalAnsiAndControl,
} from '../conversation-types'
import { loadCollaborationBasis } from './collaboration-and-handoff-coordinator'

function fitTerminalSnapshotsJsonBudget(
  snapshots: TerminalAttachmentSnapshot[],
): TerminalAttachmentSnapshot[] {
  if (Buffer.byteLength(JSON.stringify(snapshots), 'utf8') <= MAX_TERMINAL_ATTACHMENTS_JSON_BYTES) {
    return terminalAttachmentSnapshotsSchema.parse(snapshots)
  }
  // Shrink excerpts proportionally when heavy JSON escaping inflates serialized payload over 36 KiB.
  const adjusted = snapshots.map((item) => ({ ...item }))
  for (let pass = 0; pass < 8; pass += 1) {
    const currentBytes = Buffer.byteLength(JSON.stringify(adjusted), 'utf8')
    if (currentBytes <= MAX_TERMINAL_ATTACHMENTS_JSON_BYTES) break
    const overage = currentBytes - MAX_TERMINAL_ATTACHMENTS_JSON_BYTES + 256
    const totalExcerptBytes = adjusted.reduce(
      (sum, item) => sum + Buffer.byteLength(item.excerpt, 'utf8'),
      0,
    )
    if (totalExcerptBytes <= 0) break
    for (const item of adjusted) {
      const itemBytes = Buffer.byteLength(item.excerpt, 'utf8')
      if (itemBytes <= 0) continue
      const trim = Math.max(64, Math.ceil((overage * itemBytes) / totalExcerptBytes))
      const sliced = sliceTerminalTailUtf8(item.excerpt, Math.max(0, itemBytes - trim))
      item.excerpt = sliced.text
      if (sliced.clamped) item.truncated = true
    }
  }
  return terminalAttachmentSnapshotsSchema.parse(adjusted)
}

function resolveParallelReadOnlyRolesOrThrow(
  settings: SessionSettings,
  prefix: ReturnType<typeof parseComposerCommandPrefix>,
): SessionRole[] {
  const slugs = prefix.roleSlugs
  if (!slugs || slugs.length < 2) return []
  const activeRoles = resolveActiveRoles(settings.roles)
  const resolved: SessionRole[] = []
  for (const slug of slugs) {
    const role = resolveRoleBySlug(activeRoles, slug)
    if (!role) {
      const retiredRole = settings.roles.find((r) => r.slug === slug && Boolean(r.retiredAt))
      throw new RunOperationConflictError(
        retiredRole
          ? `@${slug} has been retired in this Session. Choose active read-only @roles; your draft was preserved.`
          : `No active role named @${slug} is configured in this Session. Your draft was preserved.`,
      )
    }
    if (role.capability !== 'read_only') {
      throw new RunOperationConflictError(
        `Parallel @ mentions support read-only roles only (@${role.slug} can edit files). Your draft was preserved.`,
      )
    }
    resolved.push(role)
  }
  return resolved
}

function resolveComposerRoleOrThrow(
  settings: SessionSettings,
  prefix: ReturnType<typeof parseComposerCommandPrefix>,
): SessionRole | undefined {
  if (!prefix.roleSlug) return undefined
  const activeRoles = resolveActiveRoles(settings.roles)
  const explicitRole = resolveRoleBySlug(activeRoles, prefix.roleSlug)
  if (!explicitRole) {
    const retiredRole = settings.roles.find(
      (role) => role.slug === prefix.roleSlug && Boolean(role.retiredAt),
    )
    throw new RunOperationConflictError(
      retiredRole
        ? `@${prefix.roleSlug} has been retired in this Session. Choose an active @role; your draft was preserved.`
        : `No active role named @${prefix.roleSlug} is configured in this Session. Your draft was preserved.`,
    )
  }
  if (prefix.pact === 'plan' && explicitRole.capability !== 'read_only') {
    throw new RunOperationConflictError(
      `Plan reviewer @${explicitRole.slug} must be a read-only role. Choose @advisor or another read-only role; your draft was preserved.`,
    )
  }
  return explicitRole
}

export class SendAndSteerCoordinator {
  private readonly activeDirectFanouts = new Map<string, Set<AbortController>>()

  constructor(private readonly core: ConversationRuntimeCore) {}

  activeDirectFanoutCount(): number {
    let count = 0
    for (const controllers of this.activeDirectFanouts.values()) {
      count += controllers.size
    }
    return count
  }

  hasDirectFanout(sessionId: string): boolean {
    const controllers = this.activeDirectFanouts.get(sessionId)
    return Boolean(controllers && controllers.size > 0)
  }

  cancelDirectFanout(sessionId?: string): void {
    if (sessionId !== undefined) {
      const controllers = this.activeDirectFanouts.get(sessionId)
      if (!controllers) return
      this.activeDirectFanouts.delete(sessionId)
      for (const controller of controllers) controller.abort()
      return
    }
    for (const controllers of this.activeDirectFanouts.values()) {
      for (const controller of controllers) controller.abort()
    }
    this.activeDirectFanouts.clear()
  }

  async send(
    input: ConversationSendInput,
    ownerKey?: string,
  ): Promise<RpcResult<ConversationPatch>> {
    return await this.sendWithOptions(input, ownerKey)
  }

  async sendWithOptions(
    input: ConversationSendInput,
    ownerKey?: string,
    syncOptions?: {
      originSideChat?: OriginSideChat | undefined
      syncMainOperationId?: string | undefined
    },
  ): Promise<RpcResult<ConversationPatch>> {
    let releaseImages: (() => void) | undefined
    try {
      this.core.sessionWorktrees?.assertSessionWorkspaceAdmissibleSync(input.sessionId)
      const savedTask = this.core.conversations.collaboration(input.sessionId)
      const task = savedTask?.status === 'complete' ? undefined : savedTask
      const preparing = this.core.preparingSends.has(input.clientMessageId)
      const waitingForWork =
        task?.status === 'running' || this.core.gate.hasSessionOperation(input.sessionId)
      const received = this.core.conversations.receivedInputReceipt(
        input.sessionId,
        input.clientMessageId,
        input,
        waitingForWork,
      )
      if (received) {
        if (input.userInformation)
          throw new RunOperationConflictError(
            'A queued message cannot acquire a user declaration. Your draft was kept.',
          )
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
      const submitted = this.core.conversations.submittedRunReceipt({ ...input, content })
      if (submitted) {
        this.core.publish(submitted.patch)
        return { ok: true, value: submitted.patch }
      }
      if (
        input.userInformation &&
        !preparing &&
        (task ||
          waitingForWork ||
          input.returnedInputOperationId ||
          input.queueReturnOperationId ||
          input.replyToDecision ||
          input.skills?.length ||
          input.imageIds?.length ||
          input.terminalAttachments?.length ||
          input.route?.type === 'all')
      )
        throw new RunOperationConflictError(
          'Reserved information supports a new ordinary message only. Remove it before queueing, steering, replying to a workflow, using Skills, images or @all. Your draft was kept.',
        )
      this.core.conversations.assertDecisionInput({ ...input, content })
      if (this.core.conversations.receivedCollaborationInput(input.sessionId))
        throw new RunOperationConflictError(
          'One message is already queued. Your draft was preserved.',
        )
      if (this.core.gate.nativeQuitSealed()) return this.core.quitPrepared()
      if (this.core.conversations.archives.blocksSession(input.sessionId))
        return this.core.archiveBusy()
      if (this.core.conversations.nativeRecoveryBlocksInput(input.sessionId))
        return this.core.nativeRecoveryRequired()
      if (this.core.gate.hasBlockingBackgroundWork(input.sessionId))
        throw new RunOperationConflictError(BACKGROUND_INPUT_REASON)

      if (input.imageIds?.length) {
        if (!this.core.images) throw new Error('Image input is unavailable.')
        this.core.conversations.resolveMessageImages(input.sessionId, input.imageIds, ownerKey)
        releaseImages = this.core.images.hold(input.imageIds)
      }
      const prefix = parseComposerCommandPrefix(content, input.skills)
      if (prefix.error) throw new RunOperationConflictError(prefix.error)
      if (input.route?.type === 'all')
        throw new RunOperationConflictError(RETIRED_ALL_MENTION_ERROR)
      if (prefix.btw)
        throw new RunOperationConflictError(
          '/btw opens a side chat instead of sending a regular message.',
        )
      const targetSession = this.core.sessions.find(input.sessionId)
      if (targetSession?.parentSessionId && prefix.pact)
        throw new RunOperationConflictError('Side chats cannot run /plan or /review commands.')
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
      if (input.userInformation && (prefix.pact || prefix.skills.length || prefix.error))
        throw new RunOperationConflictError(
          'Remove reserved information before sending a command. Your draft was kept.',
        )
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
          if (!allowedAgents.has(selection.agentId)) {
            throw new RunOperationConflictError(
              `/${selection.name} belongs to ${agentDisplayName(selection.agentId)}, which is not configured in this Session. Your draft was preserved.`,
            )
          }
        }
      }
      this.core.conversations.assertTaskReplacement(input, Boolean(prefix.pact) && !inTaskReview)
      if (input.contextMode === 'clean_brief') {
        const cleanBriefAllowed =
          !targetSession?.parentSessionId &&
          !task &&
          !prefix.pact &&
          !input.askOnly &&
          !input.replyToDecision &&
          Boolean(explicitRole && explicitRole.capability === 'read_only')
        if (!cleanBriefAllowed) {
          throw new RunOperationConflictError(
            'Clean context mode is only available for direct messages to read-only roles. Your draft was preserved.',
          )
        }
      }
      if (!prefix.pact && task?.kind === 'build') {
        throw new RunOperationConflictError(
          '/build has been retired; historical /build tasks are read-only. Start a new /plan or /review to replace it.',
        )
      }
      const resolvedTerminalAttachments = input.terminalAttachments?.length
        ? await this.resolveTerminalAttachments(input.sessionId, input.terminalAttachments, {
            returnedInputOperationId: input.returnedInputOperationId,
            queueReturnOperationId: input.queueReturnOperationId,
          })
        : undefined
      if (!preparing && (task || waitingForWork)) {
        if (task && (!prefix.pact || inTaskReview) && (input.route ?? prefix.route)?.type === 'all')
          throw new RunOperationConflictError(
            '@all is unavailable while a Pact task is unfinished. Choose one Agent.',
          )
        const session = this.core.sessions.find(input.sessionId)
        if (!session || session.status === 'archived')
          throw new RunOperationConflictError('The Session is unavailable.')
        const queuedExplicitRole = resolveComposerRoleOrThrow(session.settings, prefix)
        if (!task && !prefix.pact && prefix.roleSlugs && prefix.roleSlugs.length >= 2) {
          resolveParallelReadOnlyRolesOrThrow(session.settings, prefix)
        }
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
                ? (queuedExplicitRole?.agentId ?? advisorAgentId)
                : owner === leadAgentId
                  ? advisorAgentId
                  : leadAgentId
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
        const bodyOwner = ownerKey ?? 'pact-received-input'
        let retainedId = input.inputId
        if (!retainedId) {
          const initial = this.core.conversations.writeConversationInput(
            { type: 'begin', sessionId: input.sessionId, clientMessageId: input.clientMessageId },
            bodyOwner,
          )
          retainedId = initial.inputId
          let offset = initial.offset
          while (offset < content.length) {
            let end = Math.min(content.length, offset + 8192)
            if (
              end < content.length &&
              content.charCodeAt(end - 1) >= 0xd800 &&
              content.charCodeAt(end - 1) <= 0xdbff
            )
              end--
            this.core.conversations.writeConversationInput(
              {
                type: 'append',
                sessionId: input.sessionId,
                inputId: retainedId,
                offset,
                text: content.slice(offset, end),
              },
              bodyOwner,
            )
            offset = end
          }
          this.core.conversations.writeConversationInput(
            { type: 'seal', sessionId: input.sessionId, inputId: retainedId },
            bodyOwner,
          )
        }
        const anchor =
          this.core.activeExecutions.get(input.sessionId)?.run ??
          (task ? this.core.conversations.findRun(task.runId) : undefined) ??
          AGENTS.map((agentId) => this.core.conversations.latestAgentRun(input.sessionId, agentId))
            .filter((run): run is AgentRun => Boolean(run))
            .toSorted((left, right) => right.createdAt.localeCompare(left.createdAt))[0]
        if (!anchor)
          throw new RunOperationConflictError(
            'Wait for the current execution to start before queuing a message.',
          )
        if (syncOptions?.originSideChat) {
          const gateFailure = this.core.sideChats.checkSideChatSyncGateFailure(
            syncOptions.originSideChat.sideChatId,
            input.sessionId,
          )
          if (gateFailure) return gateFailure
        }
        const queuedReplyDecisionRun = input.replyToDecision
          ? this.core.conversations.findRun(input.replyToDecision.runId)
          : undefined
        const queuedLastCodeRoleId =
          task?.codeRunId && task.lastCodeActor === actor
            ? this.core.conversations.findRun(task.codeRunId)?.roleId
            : undefined
        const queuedLastCodeRole =
          queuedLastCodeRoleId && queuedLastCodeRoleId !== LEAD_ROLE_ID
            ? queuedActiveRoles.find(
                (role) => role.id === queuedLastCodeRoleId && role.agentId === actor,
              )
            : undefined
        const queuedTargetRoleId =
          queuedReplyDecisionRun?.roleId ??
          (prefix.pact === 'plan'
            ? LEAD_ROLE_ID
            : queuedExplicitRole
              ? queuedExplicitRole.id
              : prefix.pact === 'review' || inTaskReview
                ? (queuedAdvisorRole?.id ?? BUILTIN_ADVISOR_ROLE_ID)
                : task?.kind === 'review' && !task.lastCodeActor
                  ? (task.reviewerRoleId ?? BUILTIN_ADVISOR_ROLE_ID)
                  : actor === leadAgentId
                    ? LEAD_ROLE_ID
                    : queuedLastCodeRole
                      ? queuedLastCodeRole.id
                      : (
                          queuedActiveRoles.find(
                            (role) => role.id === BUILTIN_ADVISOR_ROLE_ID && role.agentId === actor,
                          ) ?? queuedActiveRoles.find((role) => role.agentId === actor)
                        )?.id)
        const queuedTargetRoleSlug =
          queuedTargetRoleId === LEAD_ROLE_ID
            ? LEAD_ROLE_ID
            : queuedExplicitRole && queuedExplicitRole.id === queuedTargetRoleId
              ? queuedExplicitRole.slug
              : queuedActiveRoles.find((role) => role.id === queuedTargetRoleId)?.slug
        const patch = this.core.conversations.receiveQueuedInput(
          { ...input, content },
          retainedId,
          actor,
          bodyOwner,
          anchor.id,
          waitingForWork,
          {
            ...(syncOptions?.originSideChat ? { originSideChat: syncOptions.originSideChat } : {}),
            ...(syncOptions?.syncMainOperationId
              ? { syncMainOperationId: syncOptions.syncMainOperationId }
              : {}),
            ...(queuedTargetRoleId ? { targetRoleId: queuedTargetRoleId } : {}),
            ...(queuedTargetRoleSlug ? { targetRoleSlug: queuedTargetRoleSlug } : {}),
            ...(resolvedTerminalAttachments?.length
              ? { terminalAttachments: resolvedTerminalAttachments }
              : {}),
          },
        )
        this.core.publish(patch)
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
        return { ok: true, value: patch }
      }
      const { inputId } = input
      return await this.enqueueSend(
        { ...input, content },
        {
          ...(ownerKey ? { imageOwnerKey: ownerKey } : {}),
          ...(targetSession ? { expectedSettingsRevision: targetSession.settingsRevision } : {}),
          ...(syncOptions?.originSideChat ? { originSideChat: syncOptions.originSideChat } : {}),
          ...(syncOptions?.syncMainOperationId
            ? { syncMainOperationId: syncOptions.syncMainOperationId }
            : {}),
          ...(resolvedTerminalAttachments?.length ? { resolvedTerminalAttachments } : {}),
        },
      ).then((result) => {
        if (result.ok && inputId)
          this.core.conversations.consumeConversationInput(input.sessionId, inputId, ownerKey!)
        return result
      })
    } catch (error) {
      return this.core.sendFailure(error)
    } finally {
      releaseImages?.()
    }
  }

  private mutateQueue(
    sessionId: string,
    mutation: () => ConversationPatch,
  ): RpcResult<ConversationPatch> {
    if (this.core.disposed) return this.core.shuttingDown()
    if (this.core.gate.nativeQuitSealed()) return this.core.quitPrepared()
    if (this.core.conversations.archives.blocksSession(sessionId)) return this.core.archiveBusy()
    try {
      const patch = mutation()
      this.core.publish(patch)
      this.core.collaboration.schedulePendingRoutedContinuations()
      return { ok: true, value: patch }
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
    if (this.core.conversations.nativeRecoveryBlocksInput(input.sessionId))
      return this.core.nativeRecoveryRequired()
    return this.mutateQueue(input.sessionId, () =>
      this.core.conversations.resumeConversationQueue(input),
    )
  }

  removeQueuedConversationMessage(
    input: ConversationQueueActionInput,
  ): RpcResult<ConversationPatch> {
    return this.mutateQueue(input.sessionId, () =>
      this.core.conversations.removeQueuedConversationMessage(input),
    )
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
      this.core.activeExecutions.get(execution.run.sessionId) !== execution ||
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

  async steerCrossSessionQueuedTarget(params: {
    readonly sessionId: string
    readonly inputId: string
    readonly expectedQueueRevision: number
  }): Promise<{ readonly outcome: 'steered' | 'refused' | 'unknown' | 'conflict' }> {
    const operationId = randomUUID()
    const result = await this.steerQueuedConversationMessage({
      sessionId: params.sessionId,
      inputId: params.inputId,
      operationId,
      expectedRevision: params.expectedQueueRevision,
    })
    const remaining = this.core.conversations.receivedCollaborationInput(params.sessionId)
    if (!remaining || remaining.id !== params.inputId) {
      return { outcome: result.ok ? 'steered' : 'conflict' }
    }
    if (remaining.queueState === 'unknown') {
      return { outcome: 'unknown' }
    }
    return { outcome: result.ok ? 'refused' : 'conflict' }
  }

  canLiveSteerSession(sessionId: string): boolean {
    if (this.core.disposed || this.core.gate.nativeQuitSealed()) return false
    if (this.core.conversations.archives.blocksSession(sessionId)) return false
    const execution = this.core.activeExecutions.get(sessionId)
    if (!execution || execution.steering || execution.abortController.signal.aborted) return false
    if (!execution.promptEnvelope || !execution.adapter?.steer) return false
    const run = this.core.conversations.findRun(execution.run.id)
    if (!run || run.status !== 'running' || run.dispatchPhase !== 'accepted') return false
    if ((run.roleId ?? LEAD_ROLE_ID) !== LEAD_ROLE_ID || run.delegationId) return false
    if (!run.nativeSessionId || !run.nativeTurnId) return false
    const session = this.core.sessions.find(sessionId)
    if (!session || run.agentId !== session.settings.lead.agentId) return false
    return this.core.nativeObservations.has(run.id)
  }

  async steerQueuedConversationMessage(
    input: ConversationQueueActionInput,
  ): Promise<RpcResult<ConversationPatch>> {
    if (this.core.disposed) return this.core.shuttingDown()
    if (this.core.gate.nativeQuitSealed()) return this.core.quitPrepared()
    if (this.core.conversations.archives.blocksSession(input.sessionId))
      return this.core.archiveBusy()
    const execution = this.core.activeExecutions.get(input.sessionId)
    if (execution?.steering)
      return execution.steering.operationId === input.operationId
        ? execution.steering.task
        : {
            ok: false,
            error: { code: 'CONFLICT', message: 'A steering request is already being checked.' },
          }
    try {
      const receipt = this.core.conversations.queuedSteerReceipt(input)
      if (receipt) return { ok: true, value: receipt }
    } catch (error) {
      return this.core.sendFailure(error)
    }
    const run = execution && this.core.conversations.findRun(execution.run.id)
    const owner = run && this.core.nativeObservations.get(run.id)
    const adapter = execution?.adapter
    if (run && ((run.roleId ?? LEAD_ROLE_ID) !== LEAD_ROLE_ID || run.delegationId))
      return {
        ok: false,
        error: {
          code: 'CONFLICT',
          message:
            'Steering is only available while the Lead Agent is running. Your message remains queued.',
        },
      }
    if (
      !execution ||
      !run?.nativeSessionId ||
      !run.nativeTurnId ||
      !owner ||
      !adapter?.steer ||
      execution.abortController.signal.aborted ||
      !execution.promptEnvelope
    )
      return {
        ok: false,
        error: {
          code: 'CONFLICT',
          message:
            'The current execution cannot accept native steering. Your message remains queued.',
        },
      }
    const sessionId = input.sessionId
    const signal = execution.abortController.signal
    const current = (): boolean =>
      !this.core.disposed &&
      this.core.activeExecutions.get(sessionId) === execution &&
      this.core.nativeObservations.get(run.id) === owner &&
      this.core.conversations.ownsNativeControl(run.id) &&
      !signal.aborted
    const work = Promise.resolve().then(async (): Promise<RpcResult<ConversationPatch>> => {
      let prepared = false
      const delivery = {
        phase: 'prepared' as 'prepared' | 'possibly_sent' | 'accepted' | 'rejected',
      }
      let invocation: FrozenSkillInvocation | undefined
      let revokeNewlyAuthorizedCutoffs: (() => void) | undefined
      try {
        const queued = this.core.conversations.readReceivedInput(sessionId)
        if (!queued || queued.id !== input.inputId)
          throw new RunOperationConflictError('This queued message is no longer current.')
        const isCrossSession = Boolean(queued.metadata.originCrossSession)
        const prefix: ComposerCommandPrefix = isCrossSession
          ? { skills: [], argumentsStart: 0 }
          : parseComposerCommandPrefix(queued.content, queued.metadata.skills)
        if (
          prefix.pact ||
          prefix.roleSlug ||
          (queued.metadata.targetRoleId ?? LEAD_ROLE_ID) !== LEAD_ROLE_ID ||
          (queued.metadata.targetRoleCapability === 'read_only' &&
            run.turnWriteAccess === 'write') ||
          queued.metadata.route?.type === 'all' ||
          queued.actor !== run.agentId
        )
          throw new RunOperationConflictError(
            'This message must stay queued for its selected task and recipient.',
          )
        if (
          isCrossSession &&
          !queued.manuallyResumed &&
          queued.metadata.originCrossSession?.sourcePermissionMode
        ) {
          const targetSession = this.core.sessions.find(sessionId)
          const sourceMode = queued.metadata.originCrossSession.sourcePermissionMode
          const sourceReadOnly = queued.metadata.originCrossSession.sourceReadOnly === true
          const targetSettingsExceeds = crossSessionTargetExceedsSourcePrivilege({
            sourceMode,
            sourceReadOnly,
            targetMode: targetSession?.settings.lead.permissionMode ?? 'ask',
            targetReadOnly: targetSession?.settings.lead.capability === 'read_only',
          })
          const activeRunExceeds = crossSessionTargetExceedsSourcePrivilege({
            sourceMode,
            sourceReadOnly,
            targetMode: run.permissionMode ?? targetSession?.settings.lead.permissionMode ?? 'ask',
            targetReadOnly: run.turnWriteAccess === 'read_only',
          })
          if (targetSettingsExceeds || activeRunExceeds) {
            if (targetSettingsExceeds) {
              this.core.publish(
                this.core.conversations.pauseConversationQueue(
                  sessionId,
                  'Received from a lower-permission session. Resume in this session when ready.',
                  'cross_session_permission',
                ),
              )
            }
            throw new RunOperationConflictError(
              'Received from a lower-permission session. Resume in this session when ready.',
            )
          }
        }
        invocation = isCrossSession
          ? undefined
          : await this.core.skills.prepareSkillInvocation(
              { sessionId, content: queued.content, skills: queued.metadata.skills },
              [run.agentId],
              signal,
            )
        if (execution.steering?.operationId === input.operationId)
          execution.steering.invocation = invocation
        if (!current())
          throw new RunOperationConflictError('The target execution ended before steering.')
        const attempt = this.core.conversations.prepareQueuedSteer(
          input,
          {
            runId: run.id,
            bindingGeneration: run.bindingGeneration ?? 1,
            nativeTurnId: run.nativeTurnId!,
            ...(run.executorId ? { executorId: run.executorId } : {}),
          },
          invocation,
        )
        if (!attempt.created)
          return { ok: true, value: this.core.conversations.metadataPatch(sessionId) }
        prepared = true
        const images = this.core.conversations.resolveMessageImages(
          sessionId,
          queued.metadata.imageIds,
        )
        const envelope = this.promptEnvelope(
          sessionId,
          { id: queued.id, content: queued.content },
          [],
          undefined,
          images,
        )
        if (queued.metadata.originCrossSession) {
          envelope.originCrossSession = queued.metadata.originCrossSession
        }
        if (queued.metadata.terminalAttachments?.length) {
          envelope.terminalAttachments = queued.metadata.terminalAttachments
          envelope.sessionWorktreeBranch =
            this.core.sessions.find(sessionId)?.worktree?.branchName ?? null
        }
        if (queued.inputBatchRef)
          envelope.inputBatchRef = {
            id: queued.inputBatchRef.id,
            revision: queued.inputBatchRef.commentsRevision,
            memberCount: queued.inputBatchRef.memberCount,
          }
        this.core.contextBroker.inlineCurrentComments(envelope, {
          sessionId,
          runId: run.id,
          batchId: envelope.inputBatchRef?.id,
        })
        envelope.sourceGrant = { runId: run.id, grant: owner.generation }
        envelope.targetAgentId = run.agentId
        envelope.skillInvocation = invocation
        envelope.collaboration = this.core.conversations.collaboration(sessionId, run.id, false)
        envelope.collaborationAuthorization =
          this.core.conversations.collaborationTurnAuthorization(run.id)
        envelope.requiredInputScopeRef =
          envelope.collaborationAuthorization?.sourceManifestRef ?? undefined
        const queuedCutoffId = queued.metadata.originSideChat?.cutoffId
        const steerCutoffs = [
          ...new Set([
            ...this.authorizedCutoffsForEnvelope(
              { sessionId, userMessageId: queued.id },
              envelope,
              Boolean(this.core.sessions.find(sessionId)?.parentSessionId),
            ),
            ...(queuedCutoffId &&
            this.core.conversations.buildCutoffInlineTail(queuedCutoffId, 256).maxMessageSequence >=
              0
              ? [queuedCutoffId]
              : []),
          ]),
        ]
        const steerIsEphemeralCold = run.rolePersistence === 'ephemeral_cold'
        const steerInjectedCutoffs = steerCutoffs.length
          ? this.attachCutoffSupplement(
              run.sessionId,
              run.agentId,
              run.bindingGeneration ?? 1,
              envelope,
              steerCutoffs,
              { roleId: run.roleId, ephemeralCold: steerIsEphemeralCold },
            )
          : []
        const newlyAuthorizedCutoffs = steerCutoffs.length
          ? (this.core.nativeObservations
              .get(run.id)
              ?.sourceReader?.authorizeCutoffs(steerCutoffs) ?? [])
          : []
        revokeNewlyAuthorizedCutoffs = () => {
          if (newlyAuthorizedCutoffs.length) {
            this.core.nativeObservations
              .get(run.id)
              ?.sourceReader?.revokeCutoffs(newlyAuthorizedCutoffs)
          }
        }
        let steerCutoffsMarked = false
        const markSteerCutoffs = (): void => {
          if (steerIsEphemeralCold || steerCutoffsMarked || !steerInjectedCutoffs.length) return
          const marked = this.core.conversations.markCutoffsDelivered(
            run.sessionId,
            run.agentId,
            run.bindingGeneration ?? 1,
            steerInjectedCutoffs,
            run.roleId,
          )
          if (marked.length > 0) steerCutoffsMarked = true
        }
        this.refreshExecutionInputScope(execution)
        this.core.publish(this.core.conversations.metadataPatch(sessionId))
        const accepted = (): void => {
          if (!this.core.disposed && this.core.nativeObservations.get(run.id) === owner)
            this.core.executor.flushRunOutput(run)
          markSteerCutoffs()
          this.core.resetBreakerOnUserInput(sessionId)
          this.core.publish(
            this.core.conversations.markQueuedSteerAccepted(input.operationId, invocation),
          )
          this.refreshExecutionInputScope(execution)
        }
        const result = await adapter.steer!(
          {
            runId: run.id,
            inputId: queued.id,
            nativeSessionId: run.nativeSessionId!,
            nativeTurnId: run.nativeTurnId!,
            bindingGeneration: run.bindingGeneration ?? 1,
            nativeGeneration: owner.generation,
            promptEnvelope: envelope,
            recordDispatch: (next) => {
              if (
                next === 'possibly_sent'
                  ? !current()
                  : this.core.nativeObservations.get(run.id) !== owner
              )
                throw new RunOperationConflictError(
                  'The steering observation changed before its receipt.',
                )
              if (next === 'possibly_sent')
                this.core.publish(
                  this.core.conversations.markQueuedSteerPossiblySent(input.operationId),
                )
              else if (next === 'accepted') accepted()
              else {
                revokeNewlyAuthorizedCutoffs?.()
                this.core.publish(
                  this.core.conversations.markQueuedSteerRefused(
                    input.operationId,
                    'The native execution refused this steering request.',
                    true,
                  ),
                )
              }
              delivery.phase = next
              this.refreshExecutionInputScope(execution)
            },
            recordConsumption: (id) => {
              if (id !== queued.id || this.core.nativeObservations.get(run.id) !== owner) return
              if (!this.core.disposed && this.core.nativeObservations.get(run.id) === owner)
                this.core.executor.flushRunOutput(run)
              markSteerCutoffs()
              this.core.publish(
                this.core.conversations.markQueuedSteerConsumed(input.operationId, id, invocation),
              )
              this.refreshExecutionInputScope(execution)
            },
          },
          signal,
        )
        if (result.status === 'accepted' && delivery.phase !== 'accepted') accepted()
        else if (
          (result.status === 'unsupported' || result.status === 'rejected') &&
          delivery.phase !== 'rejected'
        ) {
          revokeNewlyAuthorizedCutoffs?.()
          this.core.publish(
            this.core.conversations.markQueuedSteerRefused(
              input.operationId,
              result.reason,
              result.status === 'rejected',
            ),
          )
        }
        this.refreshExecutionInputScope(execution)
        return { ok: true, value: this.core.conversations.metadataPatch(sessionId) }
      } catch (error) {
        if (prepared) {
          // The original observer can persist incorporation before this RPC
          // loses its ACK. That stronger fact must not be downgraded or retried.
          const consumed = this.core.conversations.queuedSteerReceipt(input, run.id)
          if (consumed) {
            this.refreshExecutionInputScope(execution)
            return { ok: true, value: consumed }
          }
          if (delivery.phase === 'prepared') {
            revokeNewlyAuthorizedCutoffs?.()
            this.core.publish(
              this.core.conversations.markQueuedSteerRefused(
                input.operationId,
                'Steering could not be prepared. Your message remains queued.',
              ),
            )
          } else if (delivery.phase !== 'rejected' && delivery.phase !== 'accepted')
            this.core.publish(
              this.core.conversations.markQueuedSteerUnknown(
                input.operationId,
                'Native steering delivery could not be confirmed. It will not be sent again automatically.',
              ),
            )
          this.refreshExecutionInputScope(execution)
        }
        return this.core.sendFailure(error)
      }
    })
    const entry: NonNullable<ActiveExecution['steering']> = {
      operationId: input.operationId,
      inputId: input.inputId,
      task: work,
    }
    execution.steering = entry
    try {
      return await work
    } finally {
      if (execution.steering === entry) execution.steering = undefined
      this.core.collaboration.schedulePendingRoutedContinuations()
    }
  }

  /** A Steer boundary freezes only output committed before its accepted User. */

  enqueueSend(
    input: ConversationSendInput,
    options: SendOptions,
  ): Promise<RpcResult<ConversationPatch>> {
    if (this.core.disposed) return Promise.resolve(this.core.shuttingDown())
    if (this.core.gate.nativeQuitSealed()) return Promise.resolve(this.core.quitPrepared())
    if (this.core.conversations.archives.blocksSession(input.sessionId))
      return Promise.resolve(this.core.archiveBusy())
    if (this.core.conversations.nativeRecoveryBlocksInput(input.sessionId))
      return Promise.resolve(this.core.nativeRecoveryRequired())
    if (
      this.core.conversations
        .nativeContexts(input.sessionId)
        .some(
          (context) =>
            context.continuationState === 'responding' ||
            context.continuationState === 'waiting_user',
        )
    )
      return Promise.resolve(this.core.capacityFailure())
    const preparing = this.core.preparingSends.get(input.clientMessageId)
    if (preparing) {
      const prior = preparing.input
      const identical =
        prior.sessionId === input.sessionId &&
        prior.content === input.content &&
        JSON.stringify(prior.imageIds ?? []) === JSON.stringify(input.imageIds ?? []) &&
        JSON.stringify(prior.skills ?? []) === JSON.stringify(input.skills ?? []) &&
        isDeepStrictEqual(prior.terminalAttachments ?? [], input.terminalAttachments ?? []) &&
        JSON.stringify(prior.route) === JSON.stringify(input.route) &&
        prior.inputId === input.inputId &&
        prior.routeIntent === input.routeIntent &&
        prior.composerRevision === input.composerRevision &&
        JSON.stringify(prior.userInformation) === JSON.stringify(input.userInformation) &&
        JSON.stringify(prior.replyToDecision) === JSON.stringify(input.replyToDecision) &&
        (prior.batchId ?? prior.clientMessageId) === (input.batchId ?? input.clientMessageId) &&
        (prior.freezeDrafts ?? !preparing.options.preserveDraftComments) ===
          (input.freezeDrafts ?? !options.preserveDraftComments) &&
        prior.returnedInputOperationId === input.returnedInputOperationId &&
        prior.queueReturnOperationId === input.queueReturnOperationId &&
        (prior.contextMode ?? null) === (input.contextMode ?? null) &&
        isDeepStrictEqual(prior.replaceTask, input.replaceTask) &&
        prior.commentIds.length === input.commentIds.length &&
        prior.commentIds.every((id, index) => id === input.commentIds[index])
      return identical
        ? preparing.task
        : Promise.resolve({
            ok: false,
            error: { code: 'CONFLICT', message: 'This message ID already has different content.' },
          })
    }
    try {
      const existing = this.core.conversations.submittedRunReceipt(input)
      if (existing) {
        this.core.publish(existing.patch)
        return Promise.resolve({ ok: true, value: existing.patch })
      }
    } catch (error) {
      return Promise.resolve(this.core.sendFailure(error))
    }
    if (this.core.gate.hasBlockingBackgroundWork(input.sessionId))
      return Promise.resolve(
        this.core.sendFailure(new RunOperationConflictError(BACKGROUND_INPUT_REASON)),
      )
    if (this.core.gate.hasSessionOperation(input.sessionId)) {
      return Promise.resolve({
        ok: false,
        error: {
          code: 'CONFLICT',
          message: this.core.gate.hasSessionOperation(input.sessionId, false)
            ? 'This Session already has an active operation.'
            : 'Native work from the previous task has not finished or could not be confirmed. Your draft was not sent.',
        },
      })
    }
    if (this.core.gate.operationCount() >= MAX_AGENT_OPERATIONS)
      return Promise.resolve(this.core.capacityFailure())

    const controller = new AbortController()
    const task = Promise.resolve().then(() => this.sendWithInputRouting(input, controller, options))
    const entry: PreparingSend = { input, options, controller, task }
    this.core.preparingSends.set(input.clientMessageId, entry)
    this.core.workspaceChanges?.cancelUndoForNativeSession(input.sessionId)
    const release = (): void => {
      if (this.core.preparingSends.get(input.clientMessageId) === entry)
        this.core.preparingSends.delete(input.clientMessageId)
      if (!this.core.disposed)
        this.core.publish(this.core.conversations.metadataPatch(input.sessionId))
      this.core.collaboration.schedulePendingRoutedContinuations()
    }
    void task.then(release, release)
    return task
  }

  async awaitSettlingExecution(sessionId: string, runId?: string): Promise<void> {
    const activeExecution = this.core.activeExecutions.get(sessionId)
    if (!activeExecution?.completion) return
    if (runId && activeExecution.run.id !== runId) return
    const activeRun = this.core.conversations.findRun(activeExecution.run.id)
    if (!activeRun || ['starting', 'running', 'recovering'].includes(activeRun.status)) return
    await activeExecution.completion.catch(() => undefined)
  }

  /**
   * Awaits any settling (post-terminal-status) executions, draining non-background native
   * observations, and in-flight workspace-change finalizations sharing the same physical checkout
   * (including Side chats inheriting the parent worktree or main repo) without blocking on
   * actively running turns, detached background tasks, or independent worktrees.
   */
  async awaitSettlingCheckoutExecutions(sessionId: string): Promise<void> {
    const SETTLING_OBSERVATION_DRAIN_TIMEOUT_MS = 2_000
    const resolveCheckoutKey = (id: string): string | undefined => {
      const session = this.core.sessions.find(id)
      if (!session) return undefined
      const worktreeId =
        session.worktree?.id ??
        (session.parentSessionId
          ? this.core.sessions.find(session.parentSessionId)?.worktree?.id
          : undefined)
      return worktreeId ? `wt:${worktreeId}` : `proj:${session.projectId}`
    }
    const targetKey = resolveCheckoutKey(sessionId)
    const matchesCheckout = (otherSessionId: string): boolean =>
      otherSessionId === sessionId ||
      (targetKey !== undefined && resolveCheckoutKey(otherSessionId) === targetKey)
    const raceWithTimeout = async (promise: Promise<void>): Promise<void> => {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          promise.catch(() => undefined),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, SETTLING_OBSERVATION_DRAIN_TIMEOUT_MS)
          }),
        ])
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
    }
    const waitedExecutionKeys = new Set<string>()
    const waitedObservationRunIds = new Set<string>()
    for (let pass = 0; pass < 3; pass += 1) {
      if (this.core.disposed) return
      const pending: Array<Promise<void>> = []
      for (const [otherSessionId, execution] of this.core.activeExecutions) {
        if (!matchesCheckout(otherSessionId)) continue
        const otherRun = this.core.conversations.findRun(execution.run.id)
        if (!otherRun || ['starting', 'running', 'recovering'].includes(otherRun.status)) continue
        const waitKey = `${otherSessionId}:${execution.run.id}`
        if (waitedExecutionKeys.has(waitKey)) continue
        const barrier =
          execution.currentRunSettled?.runId === execution.run.id
            ? execution.currentRunSettled.promise
            : execution.completion
        if (!barrier) continue
        waitedExecutionKeys.add(waitKey)
        pending.push(
          barrier.then(
            () => undefined,
            () => undefined,
          ),
        )
      }
      for (const [runId, owner] of this.core.nativeObservations) {
        if (waitedObservationRunIds.has(runId) || !matchesCheckout(owner.sessionId)) continue
        const savedRun = this.core.conversations.findRun(runId)
        if (!savedRun || ['starting', 'running', 'recovering'].includes(savedRun.status)) continue
        const executorId = savedRun.executorId ?? owner.adapter.executorId
        if (executorId && owner.adapter.backgroundWork?.(runId, executorId)) continue
        if (
          savedRun.nativeEffectsState === 'unknown' &&
          owner.adapter.hasActiveBackgroundWork?.(runId)
        ) {
          continue
        }
        waitedObservationRunIds.add(runId)
        pending.push(raceWithTimeout(owner.released))
      }
      pending.push(...this.core.executor.finalizingPromisesForCheckout(matchesCheckout))
      const finishingPromise = this.core.workspaceChanges?.awaitFinishingForSession(sessionId)
      if (pending.length === 0 && !finishingPromise) break
      // oxlint-disable-next-line no-await-in-loop -- Bounded 3-pass fixed-point drain catches finalizations launched by release().
      const [, waitedFinishing] = await Promise.all([
        pending.length > 0 ? Promise.all(pending) : Promise.resolve(),
        finishingPromise ? finishingPromise.catch(() => false) : Promise.resolve(false),
      ])
      if (pending.length === 0 && !waitedFinishing) break
    }
  }

  private async sendWithInputRouting(
    input: ConversationSendInput,
    controller: AbortController,
    options: SendOptions,
  ): Promise<RpcResult<ConversationPatch>> {
    try {
      const environmentStarted = Date.now()
      await this.core.runtimePreparation.prepareEnvironment(controller.signal)
      const environmentElapsed = Date.now() - environmentStarted
      if (this.core.disposed || controller.signal.aborted || this.core.gate.nativeQuitSealed())
        throw new RunOperationConflictError(
          'This preparation ended without sending. Your draft is preserved.',
        )
      // PATH preparation shares the existing native-preparation budget.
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
  ): Promise<RpcResult<ConversationPatch>> {
    const cancelled = Promise.withResolvers<RpcResult<PreparedSession>>()
    const onAbort = (): void => {
      cancelled.resolve({
        ok: false,
        error: { code: 'TIMEOUT', message: 'Agent preparation took too long. Try again.' },
      })
    }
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
    } else if (prePrefix.roleSlug && preSession) {
      const targetRole = resolveRoleBySlug(
        resolveActiveRoles(preSession.settings.roles),
        prePrefix.roleSlug,
      )
      if (targetRole && prePrefix.pact !== 'plan') {
        extraRequiredAgents.push(targetRole.agentId)
      }
    } else if (explicitRoute?.type === 'agent') {
      extraRequiredAgents.push(explicitRoute.agentId)
    } else if (prePrefix.pact === 'review' && preSession) {
      extraRequiredAgents.push(resolveSessionLeadAndAdvisor(preSession.settings)[1])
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
    try {
      const context = await Promise.race([
        this.core.prepareSession(input.sessionId, controller.signal, extraRequiredAgents),
        cancelled.promise,
      ])
      if (this.core.disposed) return this.core.shuttingDown()
      if (controller.signal.aborted)
        return {
          ok: false,
          error: { code: 'TIMEOUT', message: 'Agent preparation took too long. Try again.' },
        }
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
      const isLegacyPendingWriteRetry = Boolean(
        options.collaboration &&
        !options.collaboration.openMode &&
        options.collaboration.pendingWork &&
        (options.collaboration.stage === 'implement' || options.collaboration.stage === 'repair') &&
        options.collaboration.pendingWork.stage === options.collaboration.stage,
      )
      const legacyPendingOrigRun =
        isLegacyPendingWriteRetry && options.collaboration?.pendingWork
          ? this.core.conversations.findRun(options.collaboration.pendingWork.runId)
          : undefined
      if (
        isLegacyPendingWriteRetry &&
        (!legacyPendingOrigRun || legacyPendingOrigRun.agentId !== agentId)
      ) {
        throw new RunOperationConflictError(
          'The original interrupted write execution could not be verified for this Retry.',
        )
      }
      const legacyPendingRoleId = legacyPendingOrigRun
        ? (legacyPendingOrigRun.roleId === LEAD_ROLE_ID ||
            legacyPendingOrigRun.roleId === BUILTIN_ADVISOR_ROLE_ID) &&
          primaryAgentId !== agentId
          ? `legacy:${agentId}`
          : (legacyPendingOrigRun.roleId ??
            (primaryAgentId === agentId ? LEAD_ROLE_ID : `legacy:${agentId}`))
        : undefined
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
        !isLegacyPendingWriteRetry &&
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
        : (legacyPendingRoleId ??
          (replyDecisionRun?.roleId && replyDecisionRun.agentId === agentId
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
                              : undefined))
      const baseRoleConfig = resolveSessionRoleConfig(
        context.value.session.settings,
        agentId,
        resolvedRoleId,
        isLegacyPendingWriteRetry ? { allowLegacyFallback: true } : undefined,
      )
      const isLegacySecondaryWriteContinuation = Boolean(
        isLegacyPendingWriteRetry &&
        legacyPendingOrigRun &&
        legacyPendingOrigRun.agentId === agentId &&
        legacyPendingOrigRun.turnWriteAccess === 'write' &&
        baseRoleConfig.roleId.startsWith('legacy:') &&
        options.collaboration?.actor === agentId,
      )
      const roleConfig = isLegacySecondaryWriteContinuation
        ? { ...baseRoleConfig, roleCapability: 'write' as const }
        : baseRoleConfig
      const isPlanReviewReply = (targetRoleId: string): boolean =>
        Boolean(
          options.collaboration &&
          options.collaboration.kind === 'plan' &&
          options.collaboration.stage === 'reply' &&
          targetRoleId === (options.collaboration.reviewerRoleId ?? BUILTIN_ADVISOR_ROLE_ID) &&
          replyDecisionRun?.collaboration?.stage !== 'code_review' &&
          (replyDecisionRun?.collaboration?.stage === 'plan_review' ||
            options.collaboration.review?.stage === 'plan_review' ||
            !options.collaboration.codeRunId),
        )
      // /review @<writable_role>, code_review, and delegated read-only consultations stay
      // ephemeral_cold; plan_review (and plan-phase replies to the reviewer) resume persistently
      // while remaining strictly turnWriteAccess='read_only'.
      const turnWriteAccess =
        roleConfig.roleCapability === 'read_only' ||
        isReviewStage ||
        replyDecisionRun?.turnWriteAccess === 'read_only' ||
        options.retryOriginalTurnWriteAccess === 'read_only' ||
        commandPrefix.pact === 'plan' ||
        options.collaboration?.stage === 'plan' ||
        options.collaboration?.stage === 'reply'
          ? 'read_only'
          : 'write'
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
        : await this.core.skills.prepareSkillInvocation(input, targets, controller.signal)
      // A saved, evidence-backed ready binding does not need a new startup probe.
      if (rolePersistence === 'persistent') {
        const binding = this.core.conversations.nativeContext(
          input.sessionId,
          agentId,
          roleConfig.roleId,
        )
        if (binding && binding.continuationState !== 'ready')
          return this.core.nativeRecoveryRequired()
      }
      const isPreDirectFanout = Boolean(
        !isCrossSession &&
        !options.collaboration &&
        !context.value.session.parentSessionId &&
        ((options.queuedParallelTargets && options.queuedParallelTargets.length >= 2) ||
          (commandPrefix.roleSlugs && commandPrefix.roleSlugs.length >= 2)),
      )
      const preparing = this.core.preparingSends.get(input.clientMessageId)
      if (preparing?.controller === controller) preparing.protectedAgentId = agentId
      const adapter = isPreDirectFanout
        ? undefined
        : await this.core.adapterFor(
            input.sessionId,
            agentId,
            context.value.executablePaths[agentId],
            controller.signal,
            context.value.projectDirectory,
          )
      const nativeContext =
        rolePersistence === 'persistent'
          ? this.core.conversations.nativeContext(input.sessionId, agentId, roleConfig.roleId)
          : undefined
      const effectiveContextMode =
        input.contextMode === 'clean_brief' ? ('clean_brief' as const) : input.contextMode
      if (effectiveContextMode === 'clean_brief') {
        const cleanBriefEligible =
          !context.value.session.parentSessionId &&
          !isCrossSession &&
          !options.collaboration &&
          !commandPrefix.pact &&
          !input.askOnly &&
          !input.replyToDecision &&
          roleConfig.roleId !== LEAD_ROLE_ID &&
          roleConfig.roleCapability === 'read_only'
        if (!cleanBriefEligible) {
          throw new RunOperationConflictError(
            'Clean context mode is only available for direct messages to read-only roles. Your draft was preserved.',
          )
        }
      }
      const handoff = await this.core.collectHandoff(
        input.sessionId,
        agentId,
        controller.signal,
        undefined,
        undefined,
        Boolean(options.collaboration || commandPrefix.pact),
        roleConfig.roleId,
        rolePersistence,
        effectiveContextMode,
      )
      if (this.core.disposed) return this.core.shuttingDown()
      if (controller.signal.aborted)
        return {
          ok: false,
          error: { code: 'TIMEOUT', message: 'Agent preparation took too long. Try again.' },
        }
      // The Repository freezes every draft member atomically at the expected revision.
      // The prompt carries only the resulting Batch reference; no mounted-page IDs limit delivery.
      const drafts: AnchoredComment[] = []
      const effectiveTerminalAttachments = options.resolvedTerminalAttachments?.length
        ? options.resolvedTerminalAttachments
        : input.terminalAttachments?.length
          ? await this.resolveTerminalAttachments(input.sessionId, input.terminalAttachments, {
              returnedInputOperationId: input.returnedInputOperationId,
              queueReturnOperationId: input.queueReturnOperationId,
            })
          : undefined
      const prompt = this.promptEnvelope(
        input.sessionId,
        { id: input.clientMessageId, content: input.content },
        drafts,
        handoff,
        this.core.conversations.resolveMessageImages(
          input.sessionId,
          input.imageIds ?? [],
          options.imageOwnerKey,
        ),
        options.imageOwnerKey,
      )
      if (options.originCrossSession) {
        prompt.originCrossSession = options.originCrossSession
      }
      if (effectiveTerminalAttachments?.length) {
        prompt.terminalAttachments = effectiveTerminalAttachments
        prompt.sessionWorktreeBranch = context.value.session.worktree?.branchName ?? null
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
      // Guardrail #1: inject zero-truncation <= MAX_COMPACT_ROSTER_BYTES (6 KiB) compact roster + rules into Lead turns (non-askOnly, never Side Chats).
      if (
        roleConfig.roleId === LEAD_ROLE_ID &&
        !context.value.session.parentSessionId &&
        !input.askOnly &&
        !isReviewStage &&
        !(turnWriteAccess === 'read_only' && collaboration?.stage === 'reply')
      ) {
        const isPlanningStage = collaboration?.stage === 'plan'
        const compactRoster = buildLeadCompactRosterPrompt(activeRoles, {
          leadReadOnly: roleConfig.roleCapability === 'read_only',
          readOnlyOnly: isPlanningStage,
        })
        if (compactRoster) prompt.compactRoster = compactRoster
      }
      if (collaboration) {
        prompt.collaboration = this.core.conversations.collaborationPromptState(collaboration)
        prompt.collaborationBasis = await this.collaborationBasis(
          prompt.collaboration,
          prompt.message.id,
          controller.signal,
        )
      }
      if (skillInvocation) {
        prompt.skillInvocation = skillInvocation
        prompt.targetAgentId = agentId
      }
      this.core.contextBroker.assertPromptFitsBudget(prompt, agentId)
      if (!collaboration)
        adapter?.preflightPrompt?.({
          runId: input.clientMessageId,
          sessionId: input.sessionId,
          ...(nativeContext?.nativeSessionId
            ? { nativeSessionId: nativeContext.nativeSessionId }
            : {}),
          peerAssistanceAllowed: false,
          cwd: context.value.projectDirectory,
          promptEnvelope: prompt,
          model: roleConfig.model,
          effort: roleConfig.effort,
        })
      if (this.core.disposed) return this.core.shuttingDown()
      if (controller.signal.aborted)
        return {
          ok: false,
          error: { code: 'TIMEOUT', message: 'Agent preparation took too long. Try again.' },
        }
      if (this.core.conversations.nativeRecoveryBlocksInput(input.sessionId))
        return this.core.nativeRecoveryRequired()
      if (
        this.core.conversations
          .nativeContexts(input.sessionId)
          .some(
            (binding) =>
              binding.continuationState === 'responding' ||
              binding.continuationState === 'waiting_user',
          )
      )
        return this.core.capacityFailure()
      if (rolePersistence === 'persistent') {
        const binding = this.core.conversations.nativeContext(
          input.sessionId,
          agentId,
          roleConfig.roleId,
        )
        if (binding && binding.continuationState !== 'ready')
          return this.core.nativeRecoveryRequired()
        if (
          binding?.bindingGeneration !== nativeContext?.bindingGeneration ||
          binding?.nativeSessionId !== nativeContext?.nativeSessionId
        )
          throw new RunOperationConflictError(
            'The native binding changed during message preparation.',
          )
      }
      if (this.core.gate.hasBlockingBackgroundWork(input.sessionId))
        throw new RunOperationConflictError(BACKGROUND_INPUT_REASON)
      if (options.originSideChat) {
        const gateFailure = this.core.sideChats.checkSideChatSyncGateFailure(
          options.originSideChat.sideChatId,
          input.sessionId,
        )
        if (gateFailure) return gateFailure
      }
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
        const liveSession = this.core.sessions.find(input.sessionId)
        if (!liveSession || liveSession.status === 'archived') {
          throw new RunOperationConflictError('Session is unavailable.')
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
          await this.core.reconcileSessionSettingsChanged(input.sessionId).catch(() => undefined)
          throw new RunOperationConflictError(
            `${agentDisplayName(retiredTarget)} is no longer configured in this Session.`,
          )
        }
        if (roleConfig.roleId === LEAD_ROLE_ID) {
          if (liveSession.settings.lead.agentId !== agentId) {
            await this.core.reconcileSessionSettingsChanged(input.sessionId).catch(() => undefined)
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
              await this.core
                .reconcileSessionSettingsChanged(input.sessionId)
                .catch(() => undefined)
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
            await this.core.reconcileSessionSettingsChanged(input.sessionId).catch(() => undefined)
            throw new RunOperationConflictError(
              'Target role configuration changed while preparing this queued message. Resume or edit it to retry.',
            )
          }
        }
        if (liveSession.settingsRevision !== context.value.session.settingsRevision) {
          await this.core.reconcileSessionSettingsChanged(input.sessionId).catch(() => undefined)
        }
        effectiveSettingsRevision = liveSession.settingsRevision
        effectiveSessionSettings = liveSession.settings
        effectiveRoleConfig = resolveSessionRoleConfig(
          liveSession.settings,
          agentId,
          roleConfig.roleId,
        )
        const liveTurnWriteAccess =
          effectiveRoleConfig.roleCapability === 'read_only' ||
          isReviewStage ||
          replyDecisionRun?.turnWriteAccess === 'read_only' ||
          options.retryOriginalTurnWriteAccess === 'read_only' ||
          commandPrefix.pact === 'plan' ||
          options.collaboration?.stage === 'plan' ||
          options.collaboration?.stage === 'reply'
            ? 'read_only'
            : 'write'
        const liveRolePersistence = deriveRolePersistence(
          effectiveRoleConfig.roleId,
          effectiveRoleConfig.roleCapability,
          liveTurnWriteAccess,
          {
            collaborationStage: options.collaboration?.stage,
            planReviewReply: isPlanReviewReply(effectiveRoleConfig.roleId),
          },
        )
        if (liveTurnWriteAccess !== turnWriteAccess || liveRolePersistence !== rolePersistence) {
          throw new RunOperationConflictError(
            'Target role permissions changed while preparing this queued message. Resume or edit it to retry.',
          )
        }
      }
      const directFanoutRoles =
        !isCrossSession &&
        !collaboration &&
        !context.value.session.parentSessionId &&
        options.queuedParallelTargets &&
        options.queuedParallelTargets.length >= 2
          ? (() => {
              const liveActiveRoles = resolveActiveRoles(effectiveSessionSettings.roles)
              const resolved: SessionRole[] = []
              for (const frozen of options.queuedParallelTargets) {
                const liveRole = liveActiveRoles.find((r) => r.id === frozen.roleId)
                if (
                  !liveRole ||
                  liveRole.capability !== 'read_only' ||
                  liveRole.agentId !== frozen.agentId
                ) {
                  throw new RunOperationConflictError(
                    `Target role @${frozen.roleSlug} changed or was retired while queued. Resume or edit it to retry.`,
                  )
                }
                resolved.push(liveRole)
              }
              return resolved
            })()
          : !isCrossSession &&
              !collaboration &&
              !context.value.session.parentSessionId &&
              commandPrefix.roleSlugs &&
              commandPrefix.roleSlugs.length >= 2
            ? resolveParallelReadOnlyRolesOrThrow(effectiveSessionSettings, commandPrefix)
            : []
      const directFanoutBatchId = directFanoutRoles.length >= 2 ? randomUUID() : undefined
      const started = this.core.conversations.beginRun({
        ...(options.receivedInputId ? { receivedInputId: options.receivedInputId } : {}),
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
        ...(input.userInformation ? { userInformation: input.userInformation } : {}),
        ...(input.replyToDecision ? { replyToDecision: input.replyToDecision } : {}),
        ...(input.replaceTask ? { replaceTask: input.replaceTask } : {}),
        ...(input.imageIds?.length ? { imageIds: input.imageIds } : {}),
        ...(options.imageOwnerKey ? { imageOwnerKey: options.imageOwnerKey } : {}),
        ...(effectiveTerminalAttachments?.length
          ? { terminalAttachmentSnapshots: effectiveTerminalAttachments }
          : {}),
        ...(input.skills ? { skills: input.skills } : {}),
        ...(input.returnedInputOperationId
          ? { returnedInputOperationId: input.returnedInputOperationId }
          : {}),
        ...(input.queueReturnOperationId
          ? { queueReturnOperationId: input.queueReturnOperationId }
          : {}),
        ...(input.leadHandoffRunId ? { leadHandoffRunId: input.leadHandoffRunId } : {}),
        expectedCommentsRevision: input.expectedCommentsRevision,
        commentIds: input.commentIds,
        freezeDrafts: input.freezeDrafts ?? !options.preserveDraftComments,
        ...(input.batchId ? { batchId: input.batchId } : {}),
        agentId,
        roleId: effectiveRoleConfig.roleId,
        roleSlug: effectiveRoleConfig.roleSlug,
        roleDisplayName: effectiveRoleConfig.roleDisplayName,
        roleCapability: effectiveRoleConfig.roleCapability,
        rolePersistence,
        turnWriteAccess,
        ...(effectiveContextMode ? { contextMode: effectiveContextMode } : {}),
        ...(directFanoutBatchId ? { fanoutBatchId: directFanoutBatchId } : {}),
        settingsRevision: effectiveSettingsRevision,
        model: effectiveRoleConfig.model,
        effort: effectiveRoleConfig.effort,
        route,
        ...(options.sourceMessageId ? { sourceMessageId: options.sourceMessageId } : {}),
        ...(options.preserveDraftComments ? { preserveDraftComments: true } : {}),
        ...(options.originSideChat ? { originSideChat: options.originSideChat } : {}),
        ...(options.originCrossSession ? { originCrossSession: options.originCrossSession } : {}),
        ...(options.syncMainOperationId
          ? { syncMainOperationId: options.syncMainOperationId }
          : {}),
        handoffSourceRefs: handoff.sourceRefs,
        ...(context.value.session.titleSource === 'placeholder' && input.content.trim()
          ? {
              suggestedTitle: this.core.localTitle(
                input.content,
                context.value.session.parentSessionId ? 'New side chat' : 'New session',
              ),
            }
          : {}),
      })
      prompt.inputBatchRef = this.core.conversations.inputBatchForRun(started.run.id) ?? undefined
      if (collaboration) {
        prompt.collaborationAuthorization =
          this.core.conversations.collaborationTurnAuthorization(started.run.id) ?? undefined
        prompt.collaboration = this.core.conversations.collaborationPromptState(
          this.core.conversations.collaboration(input.sessionId, started.run.id, false)!,
        )
        prompt.requiredInputScopeRef = prompt.collaborationAuthorization?.sourceManifestRef
      }
      if (started.created) {
        this.core.resetBreakerOnUserInput(input.sessionId)
      }
      this.core.publish(started.patch)
      if (started.created) {
        this.core.interactions.cancelTitleEnrichment(input.sessionId)
        const frozenSettingsForExecution =
          this.core.sessions.findSettingsRevision(input.sessionId, started.run.settingsRevision) ??
          effectiveSessionSettings
        const firstExecution = this.core.executor.execute(
          started.run,
          prompt,
          context.value.projectDirectory,
          frozenSettingsForExecution,
          context.value.executablePaths,
        )
        if (directFanoutBatchId && directFanoutRoles.length >= 2) {
          const siblingRoles = directFanoutRoles.slice(1)
          const fanoutController = new AbortController()
          let sessionControllers = this.activeDirectFanouts.get(input.sessionId)
          if (!sessionControllers) {
            sessionControllers = new Set()
            this.activeDirectFanouts.set(input.sessionId, sessionControllers)
          }
          sessionControllers.add(fanoutController)
          const launchSibling = async (
            siblingRole: SessionRole,
          ): Promise<{ readonly completion: Promise<void> } | undefined> => {
            if (
              fanoutController.signal.aborted ||
              this.core.disposed ||
              this.core.gate.nativeQuitSealed() ||
              this.core.conversations.nativeRecoveryBlocksInput(input.sessionId)
            ) {
              return undefined
            }
            const sibHandoff = await this.core.collectHandoff(
              input.sessionId,
              siblingRole.agentId,
              fanoutController.signal,
              undefined,
              undefined,
              false,
              siblingRole.id,
              'ephemeral_cold',
              effectiveContextMode,
            )
            if (
              fanoutController.signal.aborted ||
              this.core.disposed ||
              this.core.gate.nativeQuitSealed() ||
              this.core.conversations.nativeRecoveryBlocksInput(input.sessionId)
            ) {
              return undefined
            }
            const sibPrompt = this.promptEnvelope(
              input.sessionId,
              { id: started.run.userMessageId, content: input.content },
              drafts,
              sibHandoff,
              this.core.conversations.resolveMessageImages(
                input.sessionId,
                input.imageIds ?? [],
                options.imageOwnerKey,
              ),
              options.imageOwnerKey,
            )
            sibPrompt.targetAgentId = siblingRole.agentId
            sibPrompt.inputBatchRef = prompt.inputBatchRef
            if (prompt.terminalAttachments?.length) {
              sibPrompt.terminalAttachments = prompt.terminalAttachments
            }
            if (prompt.sessionWorktreeBranch !== undefined) {
              sibPrompt.sessionWorktreeBranch = prompt.sessionWorktreeBranch
            }
            const sibStarted = this.core.conversations.beginDirectFanoutSiblingRun({
              sessionId: input.sessionId,
              userMessageId: started.run.userMessageId,
              fanoutBatchId: directFanoutBatchId,
              roleId: siblingRole.id,
              roleSlug: siblingRole.slug,
              roleDisplayName: siblingRole.displayName,
              agentId: siblingRole.agentId,
              model: siblingRole.model,
              effort: siblingRole.effort,
              speed: siblingRole.speed ?? 'native',
              settingsRevision: started.run.settingsRevision,
              contextMode: effectiveContextMode,
              handoffSourceRefs: sibHandoff.sourceRefs,
            })
            this.core.publish(sibStarted.patch)
            try {
              return {
                completion: this.core.executor.execute(
                  sibStarted.run,
                  sibPrompt,
                  context.value.projectDirectory,
                  frozenSettingsForExecution,
                  context.value.executablePaths,
                ),
              }
            } catch (execError) {
              const message =
                execError instanceof Error
                  ? execError.message.slice(0, 240)
                  : 'Parallel specialist execution failed to start.'
              this.core.publish(
                this.core.conversations.failRun(sibStarted.run.id, 'protocol_error', message, true),
              )
              return undefined
            }
          }
          void (async () => {
            const inFlight = new Set<Promise<void>>()
            const trackExecution = (exec: Promise<void>): void => {
              const tracked = exec
                .catch(() => undefined)
                .finally(() => {
                  inFlight.delete(tracked)
                })
              inFlight.add(tracked)
            }
            trackExecution(firstExecution)
            const waitForCapacity = async (): Promise<boolean> => {
              for (;;) {
                if (
                  fanoutController.signal.aborted ||
                  this.core.disposed ||
                  this.core.gate.nativeQuitSealed()
                ) {
                  return false
                }
                const available = Math.max(
                  0,
                  MAX_AGENT_OPERATIONS - this.core.gate.operationCount(),
                )
                const sessionActive = this.core.activeExecutions.forSession(input.sessionId).length
                const canAdmit = sessionActive === 0 ? available >= 1 : available >= 2
                if (canAdmit || inFlight.size === 0) return true
                // oxlint-disable-next-line no-await-in-loop -- Bounded sleep until capacity frees or fan-out aborts.
                await new Promise<void>((resolve) => {
                  const onFanoutAbort = () => {
                    clearTimeout(timer)
                    resolve()
                  }
                  const timer = setTimeout(() => {
                    fanoutController.signal.removeEventListener('abort', onFanoutAbort)
                    resolve()
                  }, 250)
                  timer.unref?.()
                  fanoutController.signal.addEventListener('abort', onFanoutAbort, { once: true })
                })
              }
            }
            const drainSibling = async (index: number): Promise<void> => {
              if (index >= siblingRoles.length) return
              const ready = await waitForCapacity()
              if (!ready) return
              const launched = await launchSibling(siblingRoles[index]!).catch(() => undefined)
              if (launched) {
                trackExecution(launched.completion)
              }
              await drainSibling(index + 1)
            }
            try {
              await drainSibling(0)
            } finally {
              const currentSet = this.activeDirectFanouts.get(input.sessionId)
              currentSet?.delete(fanoutController)
              if (currentSet && currentSet.size === 0) {
                this.activeDirectFanouts.delete(input.sessionId)
              }
            }
          })()
        }
      }
      return { ok: true, value: started.patch }
    } catch (error) {
      if (error instanceof RunOperationConflictError) {
        await this.core.reconcileSessionSettingsChanged(input.sessionId).catch(() => undefined)
      }
      return this.core.sendFailure(error)
    } finally {
      clearTimeout(timeout)
      controller.signal.removeEventListener('abort', onAbort)
      const entry = this.core.preparingSends.get(input.clientMessageId)
      if (entry?.controller === controller) this.core.preparingSends.delete(input.clientMessageId)
    }
  }

  private async resolveTerminalAttachments(
    sessionId: string,
    drafts: ReadonlyArray<TerminalAttachmentDraft>,
    returnContext?: {
      returnedInputOperationId?: string | undefined
      queueReturnOperationId?: string | undefined
    },
  ): Promise<TerminalAttachmentSnapshot[]> {
    const session = this.core.sessions.find(sessionId)
    if (!session || session.status === 'archived') {
      throw new RunOperationConflictError('The Session is unavailable.')
    }
    const project = this.core.projects.find(session.projectId)
    const defaultCwd = session.worktree?.canonicalPath ?? project?.directoryPath ?? '/'
    const verifiedReturnedByTerminalId = new Map<string, TerminalAttachmentSnapshot>()
    if (returnContext?.returnedInputOperationId || returnContext?.queueReturnOperationId) {
      const verified = this.core.conversations.verifiedReturnedTerminalAttachments(
        sessionId,
        returnContext,
      )
      for (const snapshot of verified) {
        if (!verifiedReturnedByTerminalId.has(snapshot.terminalId)) {
          verifiedReturnedByTerminalId.set(snapshot.terminalId, snapshot)
        }
      }
    }
    const snapshots: TerminalAttachmentSnapshot[] = []
    const nowIso = new Date().toISOString()

    for (const draft of drafts) {
      const live = this.core.terminalCoordinator?.findTerminalSummary?.(draft.terminalId)
      const ownership =
        this.core.terminalCoordinator?.findTerminalOwnership?.(draft.terminalId) ??
        (live
          ? {
              terminalId: live.id,
              projectId: live.projectId,
              title: live.title,
              ...(live.defaultTitleIndex ? { defaultTitleIndex: live.defaultTitleIndex } : {}),
              cwd: live.cwd,
              ...(live.worktreeBranch !== undefined ? { worktreeBranch: live.worktreeBranch } : {}),
            }
          : undefined)
      if (ownership && ownership.projectId !== session.projectId) {
        throw new RunOperationConflictError(
          'Attached terminal does not belong to the active project. Remove it and try again.',
        )
      }
      const canReadLive = Boolean(
        live &&
        this.core.terminalCoordinator?.readPlainTailForContext &&
        (draft.inputEpoch === undefined || live.inputEpoch === draft.inputEpoch),
      )

      let liveTail: { text: string; truncated: boolean; exitCode: number | null } | undefined
      let resolvedLive = live
      if (canReadLive && live) {
        // oxlint-disable-next-line no-await-in-loop -- Bounded at <= 3 attached terminals per message.
        const readResult = await this.core.terminalCoordinator!.readPlainTailForContext!(
          draft.terminalId,
          MAX_TERMINAL_ATTACHMENT_TAIL_BYTES,
        )
        const postLive = this.core.terminalCoordinator?.findTerminalSummary?.(draft.terminalId)
        if (postLive && postLive.projectId !== session.projectId) {
          throw new RunOperationConflictError(
            'Attached terminal does not belong to the active project. Remove it and try again.',
          )
        }
        const epochStillMatches =
          draft.inputEpoch === undefined ||
          (postLive !== undefined && postLive.inputEpoch === draft.inputEpoch)
        if (readResult.ok && epochStillMatches) {
          liveTail = readResult.value
          resolvedLive = postLive ?? live
        }
      }

      if (liveTail && resolvedLive) {
        const sanitized = stripTerminalAnsiAndControl(liveTail.text)
        const sliced = sliceTerminalTailUtf8(sanitized, MAX_TERMINAL_ATTACHMENT_TAIL_BYTES)
        const resolvedFg = resolvedLive.foregroundCommand?.trim()
        const resolvedLast = resolvedLive.lastCommand?.trim()
        const liveCommand =
          resolvedLast && resolvedFg && resolvedLast !== resolvedFg && resolvedLast.includes(' ')
            ? resolvedLast
            : resolvedFg || resolvedLast || undefined
        snapshots.push({
          terminalId: resolvedLive.id,
          title: resolvedLive.title,
          ...(resolvedLive.defaultTitleIndex
            ? { defaultTitleIndex: resolvedLive.defaultTitleIndex }
            : {}),
          cwd: resolvedLive.cwd,
          ...(resolvedLive.worktreeBranch !== undefined
            ? { worktreeBranch: resolvedLive.worktreeBranch }
            : {}),
          ...(liveCommand
            ? { command: liveCommand }
            : draft.command
              ? { command: draft.command }
              : {}),
          state: resolvedLive.state,
          exitCode: liveTail.exitCode ?? resolvedLive.exitCode ?? null,
          truncated: liveTail.truncated || sliced.clamped,
          capturedAt: nowIso,
          excerpt: sliced.text,
        })
        continue
      }

      const verifiedSnapshot = verifiedReturnedByTerminalId.get(draft.terminalId)
      if (!ownership && verifiedSnapshot) {
        snapshots.push({ ...verifiedSnapshot })
        continue
      }

      if (!ownership) {
        throw new RunOperationConflictError(
          `Terminal "${draft.title}" does not belong to this project or is no longer verifiable. Remove the attachment and try again.`,
        )
      }

      if (draft.capturedText !== undefined) {
        const sanitized = stripTerminalAnsiAndControl(draft.capturedText)
        const sliced = sliceTerminalTailUtf8(sanitized, MAX_TERMINAL_ATTACHMENT_TAIL_BYTES)
        const authoritativeCwd = resolvedLive?.cwd ?? ownership.cwd ?? defaultCwd
        const authoritativeWorktreeBranch = resolvedLive
          ? resolvedLive.worktreeBranch
          : ownership.worktreeBranch
        const authoritativeDefaultTitleIndex =
          resolvedLive?.defaultTitleIndex ?? ownership.defaultTitleIndex
        snapshots.push({
          terminalId: draft.terminalId,
          title: resolvedLive?.title ?? ownership.title,
          ...(authoritativeDefaultTitleIndex
            ? { defaultTitleIndex: authoritativeDefaultTitleIndex }
            : {}),
          cwd: authoritativeCwd,
          ...(authoritativeWorktreeBranch !== undefined
            ? { worktreeBranch: authoritativeWorktreeBranch }
            : {}),
          ...(draft.command !== undefined ? { command: draft.command } : {}),
          state: draft.state ?? resolvedLive?.state ?? 'exited',
          exitCode: draft.exitCode ?? null,
          truncated: Boolean(draft.capturedTruncated) || sliced.clamped,
          capturedAt: draft.capturedAt ?? nowIso,
          excerpt: sliced.text,
        })
        continue
      }

      throw new RunOperationConflictError(
        `Terminal "${draft.title}" is no longer available and has no captured output snapshot. Remove the attachment and try again.`,
      )
    }

    return fitTerminalSnapshotsJsonBudget(snapshots)
  }

  promptEnvelope(
    sessionId: string,
    message: Pick<ConversationSnapshot['messages'][number], 'id' | 'content'>,
    comments: AnchoredComment[],
    handoff?: CollectedHandoff,
    pendingImages?: ConversationImage[],
    imageOwner?: string,
  ): AgentPromptEnvelope {
    return this.core.contextBroker.buildPromptEnvelope({
      sessionId,
      message,
      comments,
      handoff,
      pendingImages,
      imageOwner,
    })
  }

  collaborationBasis(
    task: CollaborationTask,
    currentMessageId: string,
    signal: AbortSignal,
  ): Promise<AgentPromptEnvelope['collaborationBasis']> {
    return loadCollaborationBasis(
      this.core.conversations,
      this.core.images,
      task,
      currentMessageId,
      signal,
    )
  }

  authorizedCutoffsForEnvelope(
    run: Pick<AgentRun, 'sessionId' | 'userMessageId'> & { id?: string | undefined },
    envelope: AgentPromptEnvelope,
    isSideChat: boolean,
  ): string[] {
    return this.core.contextBroker.authorizedCutoffsForEnvelope(run, envelope, isSideChat)
  }

  attachCutoffSupplement(
    sessionId: string,
    agentId: RuntimeAgentId,
    bindingGeneration: number,
    envelope: AgentPromptEnvelope,
    authorizedCutoffIds: readonly string[],
    options?: { roleId?: string | undefined; ephemeralCold?: boolean | undefined },
  ): string[] {
    return this.core.contextBroker.attachCutoffSupplement(
      sessionId,
      agentId,
      bindingGeneration,
      envelope,
      authorizedCutoffIds,
      options,
    )
  }
}
