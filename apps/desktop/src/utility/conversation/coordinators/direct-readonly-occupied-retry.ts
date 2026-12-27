import { createHash } from 'node:crypto'

import type { AgentAdapter, AgentPromptEnvelope, AgentRunInput } from '@pact/agent-runtime'
import type { AgentRun, SessionSettings } from '@pact/contracts'

import {
  isLeadSessionControlWriteStageAllowed,
  isConfirmedUnstartedRunFields,
  LEAD_ROLE_ID,
  resolveRoleExecutionPolicy,
} from '@pact/contracts'

import type { ConversationRuntimeCore } from '../conversation-runtime-core'
import type { ActiveExecution, NativeObservation } from '../conversation-types'

import { recordDiagnostic } from '../../../diagnostics/utility-log'
import { classifyAgentError, NativeThreadOccupiedError } from '../agent-execution-error'
import { isLeadSessionControlReadOnlySource } from '../collaboration-prompt'
import { recordResumeRejection } from '../conversation-types'
import { FrozenSourceReader } from '../frozen-source-reader'
import { categorizeSuggestedPaths } from './role-delegation-prompt'

export function createRunDelegationPortHelpers(params: {
  readonly core: ConversationRuntimeCore
  readonly run: AgentRun
  readonly roles: SessionSettings['roles']
  readonly cwd: string
  readonly strictFrozenReadOnly: boolean
  readonly forbidWriteRolesForLead: boolean
}) {
  const { core, run, roles, cwd, strictFrozenReadOnly, forbidWriteRolesForLead } = params
  const attachDroppedSuggestedPaths = <
    T extends {
      readonly ok: boolean
      readonly resumeFailure?: import('@pact/contracts').ResumeFailure | undefined
    },
  >(
    result: T,
    suggestedPaths?: readonly string[],
  ): T => {
    if (!result.ok && 'code' in result && result.code === 'duplicate_brief_conflict')
      core.delegations.recordBriefConflictRejection(run)
    if (!result.ok && result.resumeFailure)
      recordResumeRejection(run, 'delegated', result.resumeFailure)
    if (!result.ok || !suggestedPaths?.length) return result
    const droppedPaths = categorizeSuggestedPaths(cwd, suggestedPaths, {
      allowTmpdir: !strictFrozenReadOnly,
    }).droppedPaths
    return droppedPaths.length > 0 ? { ...result, droppedPaths } : result
  }
  const toDelegationPayload = (
    req: Omit<import('@pact/agent-runtime').AgentDelegationEnqueueInput, 'nativeCallId'>,
  ) => ({
    ...req,
    deliveryMode: req.deliveryMode ?? 'with_batch',
    sessionId: run.sessionId,
    parentRunId: run.id,
    rootUserMessageId: run.userMessageId,
    expectedRole: roles.find((role) => !role.retiredAt && role.slug === req.roleSlug) ?? null,
    forbidWriteRoles: forbidWriteRolesForLead,
  })
  return { attachDroppedSuggestedPaths, toDelegationPayload }
}

export function buildRunSessionControlPort(params: {
  readonly remoteRestricted?: boolean | undefined
  readonly skillTurn?: import('../pact-skills/skill-mcp').PactSkillTurn | undefined
  readonly core: ConversationRuntimeCore
  readonly run: AgentRun
  readonly effectiveRoleId: string
  readonly effectiveSubagentDepth: number
  readonly effectiveRoleCapability: 'read_only' | 'write'
  readonly effectiveTurnWriteAccess: 'read_only' | 'write'
  readonly isSideChat: boolean
  readonly strictFrozenReadOnly: boolean
  readonly hasReviewOrInputCmd: boolean
  readonly maxSearchSequence: number | undefined
  readonly collaborationStage: string | undefined
  readonly collaborationOpenMode: boolean | undefined
  readonly replyIntentKind: string | undefined
  readonly roles: SessionSettings['roles']
  readonly signal: AbortSignal
  readonly isTurnActive: () => boolean
}) {
  const { core, run, effectiveRoleId, effectiveSubagentDepth, isSideChat } = params
  const canSwitchWorktree =
    effectiveRoleId === LEAD_ROLE_ID &&
    !isSideChat &&
    effectiveSubagentDepth === 0 &&
    !run.delegationId &&
    !params.hasReviewOrInputCmd &&
    !params.strictFrozenReadOnly &&
    !params.collaborationStage &&
    !params.replyIntentKind &&
    params.effectiveTurnWriteAccess === 'write' &&
    params.effectiveRoleCapability === 'write' &&
    !run.fanoutBatchId &&
    (run.runPurpose ?? 'ordinary') === 'ordinary' &&
    Boolean(core.sessionWorktrees) &&
    !core.conversations.worktreePromotions.isContinuationUserMessage(
      run.sessionId,
      run.userMessageId,
    ) &&
    core.conversations.readRunTriggerOriginHopDepth(run.id) === 0
  return core.sessionControlTools.createPortForRun({
    remoteRestricted: params.remoteRestricted,
    skillTurn: params.skillTurn,
    sameSessionThroughSequence: params.maxSearchSequence,
    sessionId: run.sessionId,
    runId: run.id,
    roleId: effectiveRoleId,
    subagentDepth: effectiveSubagentDepth,
    isSideChat,
    delegationId: run.delegationId,
    hasReviewTool: params.hasReviewOrInputCmd,
    canEnterWorktree: canSwitchWorktree,
    canExitWorktree: canSwitchWorktree,
    canOrganize:
      effectiveRoleId === LEAD_ROLE_ID &&
      !isSideChat &&
      effectiveSubagentDepth === 0 &&
      !run.delegationId,
    canCreateOrMessage:
      effectiveRoleId === LEAD_ROLE_ID &&
      !isSideChat &&
      effectiveSubagentDepth === 0 &&
      !run.delegationId &&
      isLeadSessionControlWriteStageAllowed({
        stage: params.collaborationStage,
        openMode: params.collaborationOpenMode,
        replyIntentKind: params.replyIntentKind,
        isReviewCommand: params.hasReviewOrInputCmd,
      }),
    sourcePermissionMode: run.permissionMode,
    sourceReadOnly:
      isLeadSessionControlReadOnlySource({
        effectiveTurnWriteAccess: params.effectiveTurnWriteAccess,
        effectiveRoleCapability: params.effectiveRoleCapability,
        effectiveRoleId,
        effectiveSubagentDepth,
        isSideChat,
        strictFrozenReadOnly: params.strictFrozenReadOnly,
        roles: params.roles,
      }) || core.conversations.readRunTriggerOriginReadOnly(run.id),
    contextMode: run.contextMode,
    runSignal: params.signal,
    isTurnActive: params.isTurnActive,
  })
}

export interface DirectReadOnlyOccupiedRetryContext {
  readonly skillTurn?: import('../pact-skills/skill-mcp').PactSkillTurn | undefined
  readonly core: ConversationRuntimeCore
  readonly run: AgentRun
  readonly execution: ActiveExecution
  readonly owner: NativeObservation
  readonly runInput: AgentRunInput
  readonly promptEnvelope: AgentPromptEnvelope
  readonly adapter: AgentAdapter
  readonly generation: string
  readonly isEphemeralCold: boolean
  readonly isSideChat: boolean
  readonly resumingReview: boolean
  readonly effectiveRoleCapability: 'read_only' | 'write'
  readonly effectiveTurnWriteAccess: 'read_only' | 'write'
  readonly effectiveRoleInstructions?: string | undefined
  readonly signal: AbortSignal
  readonly streamError: unknown
  readonly runDeliveryPossible: boolean
  readonly hasRunBackground: () => boolean | undefined
  readonly stillOwned: () => boolean
  readonly ownsFrozenSourceRoot: () => boolean
}

function isConfirmedUnstartedInFlightOccupiedRun(
  run: Parameters<typeof isConfirmedUnstartedRunFields>[0],
): boolean {
  if (isConfirmedUnstartedRunFields(run, false)) return true
  return (
    run.nativeEffectsState === 'pending' &&
    run.nativeEffectsReason == null &&
    isConfirmedUnstartedRunFields({ ...run, nativeEffectsState: 'not_dispatched' }, false)
  )
}

/**
 * Automatically retries a Direct ephemeral read-only resumed run once in a fresh read-only thread
 * when the target native thread is occupied before native execution starts (`native_session_occupied`).
 *
 * - Strictly capped at once (clears `resumeFromRunId` atomically in SQLite).
 * - Runs all fallible preparation, budget, and preflight checks BEFORE mutating SQLite or emitting
 *   the subtle `continued_in_new_thread` system note so aborts/errors leave zero orphaned records.
 * - Freezes `handoff.sourceRefs` into `conversation_run_source_refs` in the same SQLite transaction.
 */
export async function tryPrepareDirectReadOnlyOccupiedFreshRetry(
  ctx: DirectReadOnlyOccupiedRetryContext,
): Promise<AgentRunInput | undefined> {
  const { core, run, execution, owner, runInput, promptEnvelope, signal, streamError } = ctx
  const isOccupied =
    streamError instanceof NativeThreadOccupiedError ||
    classifyAgentError(streamError).kind === 'native_session_occupied'
  if (
    !isOccupied ||
    run.runPurpose === 'delegation_synthesis' ||
    execution.strictFrozenResume ||
    !ctx.isEphemeralCold ||
    ctx.isSideChat ||
    !ctx.resumingReview ||
    !runInput.nativeSessionId ||
    run.delegationId ||
    (run.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID ||
    ctx.effectiveRoleCapability !== 'read_only' ||
    ctx.effectiveTurnWriteAccess !== 'read_only' ||
    execution.stopRequested ||
    signal.aborted ||
    core.disposed ||
    core.gate.nativeQuitSealed() ||
    ctx.runDeliveryPossible ||
    ctx.hasRunBackground() ||
    !ctx.stillOwned()
  ) {
    return undefined
  }
  const saved = core.conversations.findRun(run.id)
  if (
    !saved ||
    !saved.resumeFromRunId ||
    !isConfirmedUnstartedInFlightOccupiedRun(saved) ||
    core.conversations.hasCommittedUserStop(run.id)
  ) {
    return undefined
  }

  const occupiedHash = createHash('sha256')
    .update(runInput.nativeSessionId)
    .digest('hex')
    .slice(0, 16)
  const userMessageSequence = core.conversations.internalMessage(
    run.userMessageId,
    run.sessionId,
  )?.sequence
  const throughSequence =
    userMessageSequence !== undefined && userMessageSequence > 1
      ? userMessageSequence - 1
      : undefined

  const freshPolicy = resolveRoleExecutionPolicy({
    roleId: run.roleId ?? LEAD_ROLE_ID,
    capability: 'read_only',
    turnWriteAccess: 'read_only',
    invocation: { kind: 'direct' },
    isSideChat: false,
  })
  const omitFoldedImages = freshPolicy.ok && freshPolicy.historyAccess === 'session_history'
  let handoff: Awaited<ReturnType<ConversationRuntimeCore['collectHandoff']>>
  try {
    handoff = await core.collectHandoff(
      run.sessionId,
      run.agentId,
      signal,
      run.userMessageId,
      throughSequence,
      false,
      run.roleId,
      'ephemeral_cold',
      'incremental_handoff',
      undefined,
      undefined,
      omitFoldedImages,
    )
  } catch {
    return undefined
  }
  if (
    core.disposed ||
    signal.aborted ||
    execution.stopRequested ||
    core.gate.nativeQuitSealed() ||
    ctx.hasRunBackground() ||
    !ctx.stillOwned() ||
    core.conversations.hasCommittedUserStop(run.id)
  ) {
    return undefined
  }

  const broker = core.contextBroker
  const shadowRun: AgentRun = {
    ...run,
    resumeFromRunId: undefined,
    nativeSessionId: undefined,
    contextMode: 'incremental_handoff',
  }
  const freshEnvelope = broker.buildPromptEnvelope({
    sessionId: run.sessionId,
    message: promptEnvelope.message,
    comments: [],
    handoff,
  })
  freshEnvelope.contextMode = 'incremental_handoff'
  freshEnvelope.targetAgentId = run.agentId
  if (promptEnvelope.requestSessionTitle) freshEnvelope.requestSessionTitle = true
  if (promptEnvelope.terminalAttachments?.length) {
    freshEnvelope.terminalAttachments = promptEnvelope.terminalAttachments
  }
  if (promptEnvelope.conversationAttachments?.length) {
    freshEnvelope.conversationAttachments = promptEnvelope.conversationAttachments
    freshEnvelope.allowCrossSessionRead = promptEnvelope.allowCrossSessionRead
  }
  if (promptEnvelope.sessionWorktreeBranch !== undefined) {
    freshEnvelope.sessionWorktreeBranch = promptEnvelope.sessionWorktreeBranch
  }
  if (!freshEnvelope.skillInvocation && promptEnvelope.skillInvocation) {
    freshEnvelope.skillInvocation = promptEnvelope.skillInvocation
  }
  freshEnvelope.universalSkillInvocation ??= promptEnvelope.universalSkillInvocation
  freshEnvelope.availablePactSkills = promptEnvelope.availablePactSkills
  const originalInputBatch = core.conversations.inputBatchForRun(run.id)
  freshEnvelope.inputBatchRef = originalInputBatch ?? promptEnvelope.inputBatchRef
  broker.inlineCurrentComments(freshEnvelope, {
    sessionId: run.sessionId,
    runId: run.id,
    batchId: freshEnvelope.inputBatchRef?.id,
  })
  const preCommitRefOrigins = handoff.sourceRefs.length
    ? core.conversations
        .messageOriginCutoffs(
          run.sessionId,
          handoff.sourceRefs.map((ref) => ref.id),
        )
        .filter((entry) => entry.maxMessageSequence >= 0)
        .map((entry) => entry.originSideChat.cutoffId)
    : []
  const preCommitCutoffIds = [
    ...new Set([
      ...broker.authorizedCutoffsForEnvelope(shadowRun, freshEnvelope, false),
      ...preCommitRefOrigins,
    ]),
  ]
  broker.attachCutoffSupplement(
    run.sessionId,
    run.agentId,
    run.bindingGeneration ?? 1,
    freshEnvelope,
    preCommitCutoffIds,
    {
      roleId: run.roleId,
      ephemeralCold: true,
      isSideChat: false,
      isCleanBrief: false,
    },
  )
  const access = broker.historyAccess(shadowRun, freshEnvelope, true, undefined)
  freshEnvelope.hasSessionHistory = !!access.history
  broker.prepareDelivery(shadowRun, freshEnvelope, signal, access)
  const needsGrant = broker.needsSourceGrant(freshEnvelope, preCommitCutoffIds)
  freshEnvelope.sourceGrant = needsGrant ? { runId: run.id, grant: ctx.generation } : undefined

  const { nativeSessionId: _dropNativeSessionId, ...baseRunInput } = runInput
  const buildRetryInput = (sourceReader: FrozenSourceReader | undefined): AgentRunInput => {
    const retryHost = runInput.host
      ? {
          ...runInput.host,
          workflow: {
            ...runInput.host.workflow,
            sourceReader,
          },
          sessionControl: core.sessionControlTools.createPortForRun({
            skillTurn: ctx.skillTurn,
            remoteRestricted: ctx.skillTurn?.remoteRestricted,
            sameSessionThroughSequence: access.maxSearchSequence,
            sessionId: run.sessionId,
            runId: run.id,
            roleId: run.roleId ?? LEAD_ROLE_ID,
            subagentDepth: 0,
            isSideChat: false,
            hasReviewTool: false,
            canOrganize: false,
            canCreateOrMessage: false,
            sourcePermissionMode: run.permissionMode,
            sourceReadOnly: true,
            contextMode: 'incremental_handoff',
            runSignal: signal,
            isTurnActive: () => ctx.stillOwned() && !signal.aborted,
          }),
        }
      : undefined
    return {
      ...baseRunInput,
      ...(retryHost ? { host: retryHost } : {}),
      promptEnvelope: freshEnvelope,
    }
  }

  try {
    broker.assertPromptFitsBudget(freshEnvelope, run.agentId, ctx.effectiveRoleInstructions)
    ctx.adapter.preflightPrompt?.(buildRetryInput(owner.sourceReader))
  } catch {
    return undefined
  }
  if (
    core.disposed ||
    signal.aborted ||
    execution.stopRequested ||
    core.gate.nativeQuitSealed() ||
    ctx.hasRunBackground() ||
    !ctx.stillOwned() ||
    core.conversations.hasCommittedUserStop(run.id)
  ) {
    return undefined
  }

  let fallback: ReturnType<
    ConversationRuntimeCore['conversations']['recordContinuedInNewThreadFallback']
  >
  try {
    fallback = core.conversations.recordContinuedInNewThreadFallback(run.id, handoff.sourceRefs)
  } catch {
    return undefined
  }
  if (!fallback) return undefined

  run.resumeFromRunId = undefined
  run.nativeSessionId = undefined
  run.contextMode = 'incremental_handoff'
  const authorizedCutoffIds = broker.authorizedCutoffsForEnvelope(run, freshEnvelope, false)
  owner.sourceReader?.retire()
  owner.sourceReader = freshEnvelope.sourceGrant
    ? new FrozenSourceReader(
        freshEnvelope.sourceGrant,
        run.sessionId,
        core.conversations,
        () => ctx.stillOwned() && !signal.aborted && ctx.ownsFrozenSourceRoot(),
        () => execution.promptEnvelope?.inputBatchRef?.id ?? freshEnvelope.inputBatchRef?.id,
        {
          agentId: run.agentId,
          signal,
          originalBatchId: originalInputBatch?.id,
          authorizedCutoffIds,
          images: core.images,
          allowSessionSearch: access.allowSessionSearch,
          maxSearchSequence: access.maxSearchSequence,
          history: access.history,
        },
      )
    : undefined

  core.publish(fallback.patch)
  recordDiagnostic({
    operation: 'native_check',
    phase: 'completed',
    level: 'info',
    scope: 'run',
    sessionId: run.sessionId,
    runId: run.id,
    agentId: run.agentId,
    code: 'native_session_occupied',
    codexOccupied: {
      nativeSessionHash: occupiedHash,
      bindingGeneration: run.bindingGeneration ?? 1,
      occupiedRecoveryMode: 'fresh_thread_auto',
    },
  })
  return buildRetryInput(owner.sourceReader)
}
