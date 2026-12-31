import { randomUUID } from 'node:crypto'

import type {
  ComposerCommandPrefix,
  ConversationPatch,
  ConversationQueueActionInput,
  PersistedSkillInvocation,
  RpcResult,
} from '@pact/contracts'

import {
  crossSessionReadOnlyEscalation,
  crossSessionTargetExceedsSourcePrivilege,
  isActiveRunEffectivelyReadOnly,
  LEAD_ROLE_ID,
  parseComposerCommandPrefix,
} from '@pact/contracts'
import { RunOperationConflictError } from '@pact/persistence'

import type { ConversationRuntimeCore } from '../conversation-runtime-core'
import type { ActiveExecution } from '../conversation-types'

import {
  collaborationReadOnly,
  collaborationReviewOrInputCommand,
  isSessionEffectivelyReadOnly,
} from '../collaboration-prompt'
import { SessionControlToolBroker } from '../session-control-tools'

export interface CrossSessionSteerRequest {
  readonly sessionId: string
  readonly inputId: string
  readonly expectedQueueRevision: number
  readonly autoFallbackToQueue?: boolean | undefined
}

export interface CrossSessionSteerResult {
  readonly outcome: 'steered' | 'refused' | 'unknown' | 'conflict'
}

export function canLiveSteerSession(core: ConversationRuntimeCore, sessionId: string): boolean {
  if (core.disposed || core.gate.nativeQuitSealed()) return false
  if (core.conversations.archives.blocksSession(sessionId)) return false
  const execution = core.activeExecutions.getActiveLead(sessionId)
  if (!execution || execution.steering || execution.abortController.signal.aborted) return false
  if (!execution.promptEnvelope || !execution.adapter?.steer) return false
  const run = core.conversations.findRun(execution.run.id)
  if (!run || run.status !== 'running' || run.dispatchPhase !== 'accepted') return false
  if ((run.roleId ?? LEAD_ROLE_ID) !== LEAD_ROLE_ID || run.delegationId) return false
  if (!run.nativeSessionId || !run.nativeTurnId) return false
  const session = core.sessions.find(sessionId)
  if (!session || run.agentId !== session.settings.lead.agentId) return false
  return core.nativeObservations.has(run.id)
}

export async function steerCrossSessionQueuedTarget(
  core: ConversationRuntimeCore,
  params: CrossSessionSteerRequest,
  refreshExecutionInputScope: (execution: ActiveExecution) => void,
): Promise<CrossSessionSteerResult> {
  const operationId = randomUUID()
  const result = await steerQueuedConversationMessage(
    core,
    {
      sessionId: params.sessionId,
      inputId: params.inputId,
      operationId,
      expectedRevision: params.expectedQueueRevision,
    },
    refreshExecutionInputScope,
    { autoFallbackToQueue: params.autoFallbackToQueue === true },
  )
  const remaining = core.conversations.receivedCollaborationInput(params.sessionId)
  if (!remaining || remaining.id !== params.inputId) {
    return { outcome: result.ok ? 'steered' : 'conflict' }
  }
  if (remaining.queueState === 'unknown') {
    return { outcome: 'unknown' }
  }
  // Claude async stdin steering records `possibly_sent` (queueState: 'dispatching') before
  // returning `{ status: 'submitted' }` and settles consumption on the CLI user echo.
  if (result.ok && remaining.queueState === 'dispatching') {
    return { outcome: 'steered' }
  }
  return { outcome: result.ok ? 'refused' : 'conflict' }
}

export async function steerQueuedConversationMessage(
  core: ConversationRuntimeCore,
  input: ConversationQueueActionInput,
  refreshExecutionInputScope: (execution: ActiveExecution) => void,
  options?: { readonly autoFallbackToQueue?: boolean | undefined },
): Promise<RpcResult<ConversationPatch>> {
  const autoFallbackToQueue = options?.autoFallbackToQueue === true
  if (core.disposed) return core.shuttingDown()
  if (core.gate.nativeQuitSealed()) return core.quitPrepared()
  if (core.conversations.archives.blocksSession(input.sessionId)) return core.archiveBusy()
  const execution = core.activeExecutions.foregroundForSession(input.sessionId)
  if (execution?.steering)
    return execution.steering.operationId === input.operationId
      ? execution.steering.task
      : {
          ok: false,
          error: { code: 'CONFLICT', message: 'A steering request is already being checked.' },
        }
  try {
    const receipt = core.conversations.queuedSteerReceipt(input)
    if (receipt) return { ok: true, value: receipt }
  } catch (error) {
    return core.sendFailure(error)
  }
  const run = execution && core.conversations.findRun(execution.run.id)
  const owner = run && core.nativeObservations.get(run.id)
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
    !core.disposed &&
    core.activeExecutions.getByRunId(execution.run.id) === execution &&
    core.nativeObservations.get(run.id) === owner &&
    core.conversations.ownsNativeControl(run.id) &&
    !signal.aborted
  const work = Promise.resolve().then(async (): Promise<RpcResult<ConversationPatch>> => {
    let prepared = false
    const delivery = {
      phase: 'prepared' as 'prepared' | 'possibly_sent' | 'accepted' | 'rejected',
    }
    let invocation: PersistedSkillInvocation | undefined
    let revokeNewlyAuthorizedCutoffs: (() => void) | undefined
    try {
      const queued = core.conversations.readReceivedInput(sessionId)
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
        (queued.metadata.targetRoleCapability === 'read_only' && run.turnWriteAccess === 'write') ||
        queued.metadata.route?.type === 'all' ||
        queued.actor !== run.agentId
      )
        throw new RunOperationConflictError(
          'This message must stay queued for its selected task and recipient.',
        )
      if (
        isCrossSession &&
        !queued.manuallyResumed &&
        (queued.metadata.originCrossSession?.sourcePermissionMode ||
          queued.metadata.originCrossSession?.sourceReadOnly)
      ) {
        const targetSession = core.sessions.find(sessionId)
        const sourceMode = queued.metadata.originCrossSession.sourcePermissionMode ?? 'ask'
        const sourceReadOnly = queued.metadata.originCrossSession.sourceReadOnly === true
        const targetSessionReadOnly = targetSession
          ? isSessionEffectivelyReadOnly(targetSession)
          : false
        const readOnlyEscalation = crossSessionReadOnlyEscalation({
          sourceReadOnly,
          targetReadOnly: targetSessionReadOnly,
        })
        const activeRunExceeds = crossSessionTargetExceedsSourcePrivilege({
          sameDomain: queued.metadata.originCrossSession.kind === 'side_chat',
          sourceMode,
          sourceReadOnly,
          targetMode: run.permissionMode ?? targetSession?.settings.lead.permissionMode ?? 'ask',
          targetReadOnly: isActiveRunEffectivelyReadOnly({
            turnWriteAccess: run.turnWriteAccess,
            roleId: run.roleId,
            delegationId: run.delegationId,
            collaborationStage: run.collaboration?.stage,
            sessionReadOnly: targetSessionReadOnly,
          }),
        })
        if (readOnlyEscalation || activeRunExceeds) {
          if (readOnlyEscalation) {
            core.publish(
              core.conversations.pauseConversationQueue(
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
        : await core.skills.prepareSkillInvocation(
            { sessionId, content: queued.content, skills: queued.metadata.skills },
            [run.agentId],
            signal,
            {
              frozenUniversal: queued.universalSkillInvocation ?? null,
              rejectNativeSkillAgents:
                run.agentId === 'claude' &&
                (execution.strictFrozenReadOnly ||
                  collaborationReadOnly(
                    execution.promptEnvelope?.collaboration,
                    execution.promptEnvelope?.collaborationAuthorization,
                  ))
                  ? new Set(['claude'])
                  : undefined,
            },
          )
      if (execution.steering?.operationId === input.operationId)
        execution.steering.invocation = invocation
      if (!current())
        throw new RunOperationConflictError('The target execution ended before steering.')
      const attempt = core.conversations.prepareQueuedSteer(
        input,
        {
          runId: run.id,
          bindingGeneration: run.bindingGeneration ?? 1,
          nativeTurnId: run.nativeTurnId!,
          ...(run.executorId ? { executorId: run.executorId } : {}),
        },
        invocation,
      )
      if (!attempt.created) return { ok: true, value: core.conversations.metadataPatch(sessionId) }
      prepared = true
      const images = core.conversations.resolveMessageImages(sessionId, queued.metadata.imageIds)
      const envelope = core.contextBroker.buildPromptEnvelope({
        sessionId,
        message: { id: queued.id, content: queued.content },
        preparedSkills: invocation,
        comments: [],
        handoff: undefined,
        pendingImages: images,
        imageOwner: undefined,
      })
      if (queued.metadata.originCrossSession) {
        envelope.originCrossSession = queued.metadata.originCrossSession
      }
      const steerSession = core.sessions.find(sessionId)
      const steerIsSideChat = Boolean(steerSession?.parentSessionId)
      if (queued.metadata.terminalAttachments?.length) {
        envelope.terminalAttachments = queued.metadata.terminalAttachments
        envelope.sessionWorktreeBranch = steerSession?.worktree?.branchName ?? null
      }
      if (run.contextMode) {
        envelope.contextMode = run.contextMode
      }
      if (queued.metadata.conversationAttachments?.length) {
        envelope.conversationAttachments = queued.metadata.conversationAttachments
      }
      if (queued.inputBatchRef)
        envelope.inputBatchRef = {
          id: queued.inputBatchRef.id,
          revision: queued.inputBatchRef.commentsRevision,
          memberCount: queued.inputBatchRef.memberCount,
        }
      core.contextBroker.inlineCurrentComments(envelope, {
        sessionId,
        runId: run.id,
        batchId: envelope.inputBatchRef?.id,
      })
      envelope.sourceGrant = { runId: run.id, grant: owner.generation }
      envelope.targetAgentId = run.agentId
      envelope.collaboration = core.conversations.collaboration(sessionId, run.id, false)
      envelope.collaborationAuthorization = core.conversations.collaborationTurnAuthorization(
        run.id,
      )
      envelope.requiredInputScopeRef =
        envelope.collaborationAuthorization?.sourceManifestRef ?? undefined
      if (envelope.conversationAttachments?.length) {
        const readAuthorized = SessionControlToolBroker.isReadAuthorized({
          sessionId,
          runId: run.id,
          roleId: run.roleId ?? LEAD_ROLE_ID,
          subagentDepth: run.delegationId ? 1 : 0,
          isSideChat: steerIsSideChat,
          delegationId: run.delegationId,
          hasReviewTool: collaborationReviewOrInputCommand(
            envelope.collaboration,
            envelope.collaborationAuthorization,
          ),
          contextMode: run.contextMode,
          isTurnActive: () => true,
        })
        envelope.allowCrossSessionRead = readAuthorized && execution.allowCrossSessionRead !== false
      }
      const { steerCutoffs, steerInjectedCutoffs } = core.contextBroker.attachSteerCutoffSupplement(
        {
          sessionId,
          userMessageId: queued.id,
          queuedCutoffId:
            queued.metadata.originCrossSession?.kind === 'side_chat'
              ? queued.metadata.originCrossSession.cutoffId
              : undefined,
          isSideChat: steerIsSideChat,
          run,
          envelope,
        },
      )
      const newlyAuthorizedCutoffs = steerCutoffs.length
        ? (core.nativeObservations.get(run.id)?.sourceReader?.authorizeCutoffs(steerCutoffs) ?? [])
        : []
      revokeNewlyAuthorizedCutoffs = () => {
        if (newlyAuthorizedCutoffs.length) {
          core.nativeObservations.get(run.id)?.sourceReader?.revokeCutoffs(newlyAuthorizedCutoffs)
        }
      }
      let steerCutoffsMarked = false
      const markSteerCutoffs = (): void => {
        if (
          run.rolePersistence === 'ephemeral_cold' ||
          steerCutoffsMarked ||
          !steerInjectedCutoffs.length
        )
          return
        const marked = core.conversations.markCutoffsDelivered(
          run.sessionId,
          run.agentId,
          run.bindingGeneration ?? 1,
          steerInjectedCutoffs,
          run.roleId,
        )
        if (marked.length > 0) steerCutoffsMarked = true
      }
      refreshExecutionInputScope(execution)
      core.publish(core.conversations.metadataPatch(sessionId))
      const accepted = (): void => {
        if (!core.disposed && core.nativeObservations.get(run.id) === owner)
          core.executor.flushRunOutput(run)
        markSteerCutoffs()
        core.resetBreakerOnUserInput(sessionId)
        core.publish(core.conversations.markQueuedSteerAccepted(input.operationId, invocation))
        refreshExecutionInputScope(execution)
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
              next === 'possibly_sent' ? !current() : core.nativeObservations.get(run.id) !== owner
            )
              throw new RunOperationConflictError(
                'The steering observation changed before its receipt.',
              )
            if (next === 'possibly_sent')
              core.publish(core.conversations.markQueuedSteerPossiblySent(input.operationId))
            else if (next === 'accepted') accepted()
            else {
              revokeNewlyAuthorizedCutoffs?.()
              core.publish(
                core.conversations.markQueuedSteerRefused(
                  input.operationId,
                  'The native execution refused this steering request.',
                  true,
                  autoFallbackToQueue && delivery.phase === 'prepared',
                ),
              )
            }
            delivery.phase = next
            refreshExecutionInputScope(execution)
          },
          recordConsumption: (id) => {
            if (id !== queued.id || core.nativeObservations.get(run.id) !== owner) return
            if (!core.disposed && core.nativeObservations.get(run.id) === owner)
              core.executor.flushRunOutput(run)
            markSteerCutoffs()
            core.publish(
              core.conversations.markQueuedSteerConsumed(input.operationId, id, invocation),
            )
            refreshExecutionInputScope(execution)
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
        core.publish(
          core.conversations.markQueuedSteerRefused(
            input.operationId,
            result.reason,
            result.status === 'rejected',
            autoFallbackToQueue && delivery.phase === 'prepared',
          ),
        )
      }
      refreshExecutionInputScope(execution)
      return { ok: true, value: core.conversations.metadataPatch(sessionId) }
    } catch (error) {
      if (prepared) {
        // The original observer can persist incorporation before this RPC
        // loses its ACK. That stronger fact must not be downgraded or retried.
        const consumed = core.conversations.queuedSteerReceipt(input, run.id)
        if (consumed) {
          refreshExecutionInputScope(execution)
          return { ok: true, value: consumed }
        }
        if (delivery.phase === 'prepared') {
          revokeNewlyAuthorizedCutoffs?.()
          core.publish(
            core.conversations.markQueuedSteerRefused(
              input.operationId,
              'Steering could not be prepared. Your message remains queued.',
              false,
              autoFallbackToQueue,
            ),
          )
        } else if (delivery.phase !== 'rejected' && delivery.phase !== 'accepted')
          core.publish(
            core.conversations.markQueuedSteerUnknown(
              input.operationId,
              'Native steering delivery could not be confirmed. It will not be sent again automatically.',
            ),
          )
        refreshExecutionInputScope(execution)
      }
      return core.sendFailure(error)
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
    core.collaboration.schedulePendingRoutedContinuations()
  }
}
