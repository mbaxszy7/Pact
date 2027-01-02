import type { AgentRunInput } from '@pact/agent-runtime'
import type { NormalizedAgentEvent, SessionPermissionMode } from '@pact/contracts'

import { LEAD_ROLE_ID, NATIVE_PERMISSION_REQUESTS } from '@pact/contracts'

import type { AgyAcpConnection } from '../agy-acp-connection'
import type { AgyAdapterRuntime } from './adapter-runtime'

import { collectAgyTargetPaths } from '../native-file-changes'
import { NativeFrameWriteError } from '../native-frame-writer'
import { NativePermissionWait } from '../native-permission-wait'
import {
  validTaskPermission,
  hasValidArtifactMetadata,
  isVerifiedDirectBrainPlanWriteTarget,
  mergePlainArgsRecords,
  recheckValidatedFrameAgainstRootBoundary,
  resolveValidatedAgyToolIdentity,
} from './frame-validator'
import {
  createAgyAutoAllowRootFence,
  pinAgyPermissionToolState,
  runAgyInteractivePermissionWait,
  runAgyGuardedAutoAllow,
  wrapAgyAutoAllowSyncForResumedExecution,
} from './interactive-permission-wait'
import { isSameVerifiedToolIdentity, type AgyRunMcpServer } from './peer-mcp-server'
import {
  buildAgyPermissionCard,
  findAllowOnceOptionId,
  findRejectOnceOptionId,
} from './permission-and-elicitation'
import { createAgyReadOnlyCommandGrant, hasAgySecurityWarningOption } from './readonly-command'
import {
  accumulateExistingAgyPermissionToolState,
  isAgyRoleReadOnlyDisallowedWorkspaceWrite,
  isAgyStrictReadOnlyAllowedLocalRead,
  isAgyCwdInteriorAllowedLocalRead,
} from './role-readonly-guard'
import {
  asString,
  isPlainObject,
  type ActiveAgyRun,
  type AgyToolState,
  type ValidatedAgyFrame,
} from './types'

export interface AgyPermissionRequestContext {
  connection: AgyAcpConnection
  validated: ValidatedAgyFrame
  rpcId: string | number
  params: Record<string, unknown>
  paramsObjectValid: boolean
  unscopedDuringForeignTurn: boolean
  preBuiltCard: ReturnType<typeof buildAgyPermissionCard> | undefined
  cwd: string
  input: AgentRunInput
  activeRun: ActiveAgyRun | undefined
  getSessionId: () => string | undefined
  mcpServer: AgyRunMcpServer
  tools: Map<string, AgyToolState>
  resizeToolStateBytes?: ((state: AgyToolState, nextBytes: number) => void) | undefined
  arePermissionFramesCurrent?: (() => boolean) | undefined
  waitForPermissionFramesCurrent?:
    | ((signal: AbortSignal, timeoutMs: number) => Promise<boolean>)
    | undefined
  approvedBrainPlanCalls: Map<
    string,
    { readonly toolName: string; readonly args: Record<string, unknown> }
  >
  onBrainPlanWriteApproved: (toolCallId: string) => void
  readOnlyStage: boolean
  roleReadOnly?: boolean | undefined
  allowStrictReadOnlyLocalReads?: boolean | undefined
  allowedExactReadFiles?: readonly string[] | undefined
  planModeStage: boolean
  permissionMode: SessionPermissionMode
  permissionWait: NativePermissionWait
  getActiveCount: () => number
  adjustActiveCount: (delta: number) => void
  interactionControllers: Set<AbortController>
  isExecutionStillOwned?: (() => boolean) | undefined
  isRootActive?: (() => boolean) | undefined
  isHistoricalToolCall?:
    | ((
        toolCallId: string,
        meta: {
          readonly executionId?: string | undefined
          readonly stepIdx?: number | undefined
        },
        options?: { readonly deferUnboundExecution?: boolean | undefined },
      ) => boolean)
    | undefined
  onExecutionOwnershipConfirmed?: (() => void) | undefined
  registerInteraction?: ((controller: AbortController) => void) | undefined
  unregisterInteraction?: ((controller: AbortController) => void) | undefined
  onRequestTurnCancel?: ((signal: AbortSignal) => Promise<void> | undefined) | undefined
  pushEvent: (event: NormalizedAgentEvent) => void
  signal: AbortSignal
}

export async function handleAgyPermissionRequest(
  context: AgyPermissionRequestContext,
  runtime: AgyAdapterRuntime,
  waitForRootExecutionBinding: (run: ActiveAgyRun, signal: AbortSignal) => Promise<void>,
): Promise<void> {
  const {
    connection,
    validated,
    rpcId,
    params,
    paramsObjectValid,
    unscopedDuringForeignTurn,
    preBuiltCard,
    cwd,
    input,
    activeRun,
    getSessionId,
    mcpServer,
    tools,
    resizeToolStateBytes,
    arePermissionFramesCurrent,
    waitForPermissionFramesCurrent,
    approvedBrainPlanCalls,
    onBrainPlanWriteApproved,
    readOnlyStage,
    roleReadOnly = false,
    allowStrictReadOnlyLocalReads = false,
    allowedExactReadFiles,
    planModeStage,
    permissionMode,
    permissionWait,
    getActiveCount,
    adjustActiveCount,
    interactionControllers,
    isExecutionStillOwned,
    isRootActive,
    isHistoricalToolCall,
    onExecutionOwnershipConfirmed,
    registerInteraction,
    unregisterInteraction,
    onRequestTurnCancel,
    pushEvent,
    signal,
  } = context

  const mayRevokeCurrentSessionMcp = validated.sessionAttribution !== 'pure_foreign'
  const hasForeignOrInvalidMeta = validated.hasForeignOrInvalidSessionMeta
  const executionContradicted =
    validated.executionIdInvalid ||
    unscopedDuringForeignTurn ||
    (validated.executionId !== undefined &&
      activeRun?.providerExecutionId !== undefined &&
      validated.executionId !== activeRun.providerExecutionId) ||
    (validated.executionId !== undefined &&
      Boolean(activeRun?.knownForeignExecutionIds.has(validated.executionId)))
  const validTcId = validated.toolCallIdInvalid ? undefined : validated.toolCallId
  const sameExecExistingTool =
    !hasForeignOrInvalidMeta && !executionContradicted && validTcId !== undefined
      ? tools.get(validTcId)
      : undefined
  const inheritedName =
    validated.explicitToolName === undefined &&
    !validated.explicitToolNameInvalid &&
    validTcId !== undefined
      ? mcpServer.lookupVerifiedCallToolName(validTcId)
      : undefined
  const permIdentity = resolveValidatedAgyToolIdentity({
    validated,
    inheritedName,
    existingName: sameExecExistingTool?.explicitToolName,
    isSameVerifiedToolIdentity: (a, b) => isSameVerifiedToolIdentity(a, b, mcpServer),
  })
  const toolIdentityConflictWithExisting = permIdentity.identityConflict
  const wrapperIdentityInvalid = permIdentity.wrapperInvalid
  const effectivePermArgsEvidence = permIdentity.argsEvidence
  const exactToolName = validated.explicitToolName ?? inheritedName ?? ''
  const authorizedTool = mcpServer.isAuthorizedMcpToolCallName(exactToolName)
  const isAuthorizedPactTool =
    !validated.explicitToolNameInvalid &&
    !toolIdentityConflictWithExisting &&
    !wrapperIdentityInvalid &&
    Boolean(authorizedTool) &&
    validTaskPermission(authorizedTool?.tool, effectivePermArgsEvidence, sameExecExistingTool)
  const disputedTokens = validated.tokens.allCanonicalTokens
  const resolvedPt = validated.tokens.resolvedToken
  const hasTerminalOrInvalidPermStatus =
    validated.statusPresent &&
    (validated.statusInvalid ||
      validated.status === 'completed' ||
      validated.status === 'failed' ||
      validated.status === 'cancelled')
  const hasInvalidOrContradictedPermFrame =
    !paramsObjectValid ||
    hasForeignOrInvalidMeta ||
    executionContradicted ||
    validated.rootEvidenceContradicted ||
    validated.tokens.hasInvalidToken ||
    validated.tokens.hasConflictingTokens ||
    validated.toolCallIdInvalid ||
    hasTerminalOrInvalidPermStatus ||
    wrapperIdentityInvalid ||
    toolIdentityConflictWithExisting ||
    sameExecExistingTool?.toolIdentityConflicted === true ||
    effectivePermArgsEvidence.kind === 'invalid_or_conflict'

  const recordNegativeNonPactDecision = (): void => {
    if (!mayRevokeCurrentSessionMcp) return
    mcpServer.observeNonPactCall(validTcId, disputedTokens)
  }

  const rejectOnceOptionId = findRejectOnceOptionId(params.options)
  const validatedExecutionId = validated.executionId
  const denyPermission = async (): Promise<void> => {
    const payload = rejectOnceOptionId
      ? { outcome: { outcome: 'selected', optionId: rejectOnceOptionId } }
      : { outcome: { outcome: 'cancelled' } }
    await connection.respond(rpcId, payload).catch(() => undefined)
  }

  // 1. Full access (`requirements.md:422`): explicitly deny ANY residual `session/request_permission`
  // BEFORE any Pact MCP tool-name auto-allow and without surfacing a user approval card!
  // Record refusal of both call ID and all supplied progressTokens BEFORE sending the negative reply.
  // (`roleReadOnly` runs in `permissionScope: 'standard'` so Layer-2 can deny repo writes
  // before auto-allowing non-edit requests under Full access.)
  if (!readOnlyStage && !roleReadOnly && permissionMode === 'full') {
    if (mayRevokeCurrentSessionMcp) {
      if (isAuthorizedPactTool) {
        mcpServer.revokeDisputedTokens(validTcId, disputedTokens)
      } else {
        recordNegativeNonPactDecision()
      }
    }
    await denyPermission()
    return
  }

  // 2. Record non-Pact call ID & token ownership before replying (independent of activeRun or prior admission).
  if (!isAuthorizedPactTool) {
    recordNegativeNonPactDecision()
  }

  // Reject contradictory, malformed, foreign-execution, terminal-status, or invalid-token
  // permission requests for BOTH Pact and non-Pact tools BEFORE auto-approval or approval cards!
  // If a same-session, same-execution contradictory frame targets an existing tracked tool call,
  // latch conflict/deny on that state so any already-waiting card cannot emit a stale allow.
  if (hasInvalidOrContradictedPermFrame) {
    if (
      mayRevokeCurrentSessionMcp &&
      !hasForeignOrInvalidMeta &&
      !executionContradicted &&
      validTcId !== undefined
    ) {
      const existingForConflict = tools.get(validTcId)
      if (existingForConflict) {
        existingForConflict.denyPendingPermissions = true
        if (effectivePermArgsEvidence.kind === 'invalid_or_conflict') {
          existingForConflict.argsConflicted = true
        }
        if (
          validated.explicitToolNameInvalid ||
          wrapperIdentityInvalid ||
          toolIdentityConflictWithExisting
        ) {
          existingForConflict.toolIdentityConflicted = true
        }
      }
    }
    if (
      mayRevokeCurrentSessionMcp &&
      (isAuthorizedPactTool ||
        toolIdentityConflictWithExisting ||
        wrapperIdentityInvalid ||
        sameExecExistingTool !== undefined)
    ) {
      mcpServer.revokeDisputedTokens(validTcId, disputedTokens)
    }
    await denyPermission()
    return
  }

  // Fail closed on stale prior-turn or foreign Pact-owned MCP tool names (e.g. a closed
  // `mcp_pact_lead_<prevRunHex>_delegate_role` or `pact_lead_<prevRunHex>/delegate_role`
  // repeated from earlier session history) so Pact never surfaces a dead approval card.
  if (
    !isAuthorizedPactTool &&
    /^(?:mcp_|mcp__)?(?:pact_lead|pact_specialist_review|pact_specialist_direct|pact_specialist_source|pact_peer)(?:_[a-f0-9]{8,32})?(?:_|__|\/)/u.test(
      exactToolName,
    )
  ) {
    await denyPermission()
    return
  }

  const fenceEpoch = activeRun?.turnEpoch
  const fenceExecutor = activeRun?.executorId
  const fenceGen = activeRun?.bindingGeneration
  const isCancelFenceCurrent = (): boolean =>
    !runtime.disposed &&
    !signal.aborted &&
    connection.isOpen &&
    (isExecutionStillOwned ? isExecutionStillOwned() : true) &&
    (activeRun
      ? !activeRun.promptRpcCompleted &&
        !activeRun.promptReplyReceived &&
        !activeRun.rootTerminal &&
        activeRun.turnEpoch === fenceEpoch &&
        activeRun.executorId === fenceExecutor &&
        activeRun.bindingGeneration === fenceGen &&
        !(
          validatedExecutionId !== undefined &&
          (activeRun.knownForeignExecutionIds.has(validatedExecutionId) ||
            (activeRun.providerExecutionId !== undefined &&
              activeRun.providerExecutionId !== validatedExecutionId))
        )
      : true)
  // Carbon B-4: Affirmative approvals (MCP auto-allow, Brain Plan auto-allow, interactive select)
  // also require foreground ownership and no pending cancellation right before the first byte writes.
  const isFenceCurrent = (): boolean =>
    isCancelFenceCurrent() &&
    (activeRun
      ? !activeRun.foregroundReleased && !activeRun.rootReleasing && !activeRun.cancellationPending
      : true)

  // Auto-allow ONLY verified current-root Pact MCP tools matching this Run's active allowed list.
  if (
    activeRun &&
    isFenceCurrent() &&
    mcpServer.isRootActive() &&
    !hasInvalidOrContradictedPermFrame &&
    isAuthorizedPactTool
  ) {
    const allowOnce = findAllowOnceOptionId(params.options)
    if (!allowOnce || validTcId === undefined) {
      mcpServer.revokeDisputedTokens(validTcId, disputedTokens)
      await denyPermission()
      return
    }
    const admission = mcpServer.observeAcpToolCall({
      toolCallId: validTcId,
      rawToolName: exactToolName,
      status: validated.status ?? 'pending',
      ...(effectivePermArgsEvidence.kind === 'present'
        ? {
            args: effectivePermArgsEvidence.args,
            argsFingerprint: effectivePermArgsEvidence.fingerprint,
          }
        : {}),
      ...(resolvedPt !== undefined ? { progressToken: resolvedPt.canonical } : {}),
      ...(disputedTokens.length > 0 ? { disputedTokens } : {}),
      ...(validated.trajectoryId !== undefined ? { trajectoryId: validated.trajectoryId } : {}),
      ...(validated.stepIdx !== undefined ? { stepIdx: validated.stepIdx } : {}),
    })
    if (admission !== 'admitted') {
      mcpServer.revokeDisputedTokens(validTcId, disputedTokens)
      await denyPermission()
      return
    }
    // Pin root trajectory/step ONLY after full frame validation AND correlator admission succeeded!
    if (validated.trajectoryId !== undefined) {
      mcpServer.pinRootTrajectoryId(validated.trajectoryId)
    } else if (resolvedPt?.structured && !resolvedPt.structured.hasLeadingZeros) {
      mcpServer.pinRootTrajectoryId(resolvedPt.structured.trajectoryId)
    }
    const isAutoAllowFenceCurrent = (): boolean => {
      if (!isFenceCurrent() || !mcpServer.isCallAuthorizedOpen(validTcId, exactToolName)) {
        return false
      }
      const tracked = tools.get(validTcId)
      return (
        tracked?.toolIdentityConflicted !== true &&
        tracked?.denyPendingPermissions !== true &&
        tracked?.argsConflicted !== true
      )
    }
    try {
      await connection.respond(
        rpcId,
        { outcome: { outcome: 'selected', optionId: allowOnce } },
        { signal, canDispatch: isAutoAllowFenceCurrent },
      )
    } catch (err) {
      if (connection.isOpen && !(err instanceof NativeFrameWriteError && err.possiblyWritten)) {
        await connection
          .respond(rpcId, { outcome: { outcome: 'cancelled' } })
          .catch(() => undefined)
      }
    }
    return
  }
  if (mayRevokeCurrentSessionMcp && isAuthorizedPactTool) {
    mcpServer.revokeDisputedTokens(validTcId, disputedTokens)
  }

  // Phase-1 native planning authorizes bounded Markdown artifact writes strictly inside
  // `<appDataDir>/brain/<nativeSessionId>/*.md` with ArtifactMetadata, strictly for Lead root turns.
  const isLeadRole = (input.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID
  const isBrainPlanTool =
    !validated.explicitToolNameInvalid &&
    (validated.explicitToolName === 'write_file' || validated.explicitToolName === 'edit_file')
  if (
    planModeStage &&
    isLeadRole &&
    activeRun &&
    !activeRun.promptRpcCompleted &&
    !activeRun.promptReplyReceived &&
    !activeRun.rootTerminal &&
    !activeRun.cancellationPending &&
    !activeRun.foreignTurnActiveUntilRootBound &&
    mcpServer.isRootActive() &&
    !signal.aborted &&
    !hasInvalidOrContradictedPermFrame &&
    validated.sessionAttribution === 'matching' &&
    validTcId !== undefined &&
    !approvedBrainPlanCalls.has(validTcId) &&
    approvedBrainPlanCalls.size < 64 &&
    isBrainPlanTool &&
    validated.argsEvidence.kind === 'present' &&
    hasValidArtifactMetadata(validated.argsEvidence.args) &&
    isPlainObject(params.toolCall)
  ) {
    const existingTool = tools.get(validTcId)
    const existingToolHealthy =
      !existingTool ||
      (!existingTool.toolIdentityConflicted &&
        !existingTool.argsConflicted &&
        !existingTool.invalidStatus &&
        !existingTool.completedEmitted &&
        (existingTool.explicitToolName === undefined ||
          existingTool.explicitToolName === validated.explicitToolName) &&
        (existingTool.mergedArgs === undefined ||
          mergePlainArgsRecords(existingTool.mergedArgs, validated.argsEvidence.args).kind ===
            'ok'))
    const stepMatches =
      validated.stepIdx === undefined ||
      mcpServer.minStepIdx === undefined ||
      validated.stepIdx >= mcpServer.minStepIdx
    const trajectoryMatches =
      validated.trajectoryId === undefined ||
      mcpServer.pinnedTrajectory === undefined ||
      validated.trajectoryId === mcpServer.pinnedTrajectory
    const argPath = asString(validated.argsEvidence.args.Path ?? validated.argsEvidence.args.path)
    const collected = collectAgyTargetPaths(params.toolCall)
    if (
      existingToolHealthy &&
      stepMatches &&
      trajectoryMatches &&
      argPath !== undefined &&
      isVerifiedDirectBrainPlanWriteTarget(
        argPath,
        cwd,
        runtime.appDataDirs,
        activeRun.nativeSessionId,
      ) &&
      collected.complete &&
      !collected.hasMoveTarget &&
      collected.paths.length > 0 &&
      collected.paths.every((target) =>
        isVerifiedDirectBrainPlanWriteTarget(
          target,
          cwd,
          runtime.appDataDirs,
          activeRun.nativeSessionId,
        ),
      )
    ) {
      const allowOnce = findAllowOnceOptionId(params.options)
      if (!allowOnce) {
        await denyPermission()
        return
      }
      approvedBrainPlanCalls.set(validTcId, {
        toolName: validated.explicitToolName,
        args: validated.argsEvidence.args,
      })
      onBrainPlanWriteApproved(validTcId)
      try {
        await connection.respond(
          rpcId,
          { outcome: { outcome: 'selected', optionId: allowOnce } },
          { signal, canDispatch: isFenceCurrent },
        )
      } catch (err) {
        if (connection.isOpen && !(err instanceof NativeFrameWriteError && err.possiblyWritten)) {
          await connection
            .respond(rpcId, { outcome: { outcome: 'cancelled' } })
            .catch(() => undefined)
        }
      }
      return
    }
  }

  // 3. Accumulate security facts before strict/role checks; enforce B4 wall or roleReadOnly.
  let accumulatedExistingState = false
  const existingTracked = validTcId !== undefined ? tools.get(validTcId) : undefined
  if (existingTracked) {
    if (
      !accumulateExistingAgyPermissionToolState(
        existingTracked,
        params.toolCall,
        validated,
        resizeToolStateBytes,
      )
    ) {
      await denyPermission()
      return
    }
    accumulatedExistingState = true
  }
  const autoAllowCwdRead =
    !readOnlyStage &&
    (permissionMode === 'ask' ||
      permissionMode === 'native' ||
      (roleReadOnly && permissionMode !== 'full')) &&
    validTcId !== undefined &&
    isAgyCwdInteriorAllowedLocalRead(
      exactToolName,
      params.toolCall,
      validated,
      effectivePermArgsEvidence,
      cwd,
      runtime.appDataDirs,
      tools.get(validTcId),
      allowedExactReadFiles,
    )
  const autoAllowAutoExactSkillRead =
    !readOnlyStage &&
    !roleReadOnly &&
    permissionMode === 'auto' &&
    Boolean(allowedExactReadFiles?.length) &&
    validTcId !== undefined &&
    isAgyStrictReadOnlyAllowedLocalRead(
      exactToolName,
      params.toolCall,
      validated,
      effectivePermArgsEvidence,
      cwd,
      runtime.appDataDirs,
      tools.get(validTcId),
      false,
      allowedExactReadFiles,
      true,
    )
  const requireExactReadFile =
    autoAllowAutoExactSkillRead || (readOnlyStage && !allowStrictReadOnlyLocalReads)
  const autoAllowStrictLocalRead =
    readOnlyStage &&
    !roleReadOnly &&
    (allowStrictReadOnlyLocalReads || Boolean(allowedExactReadFiles?.length)) &&
    isAgyStrictReadOnlyAllowedLocalRead(
      exactToolName,
      params.toolCall,
      validated,
      effectivePermArgsEvidence,
      cwd,
      runtime.appDataDirs,
      validTcId !== undefined ? tools.get(validTcId) : undefined,
      false,
      allowedExactReadFiles,
      requireExactReadFile,
    )
  if (readOnlyStage && !roleReadOnly && !autoAllowStrictLocalRead) {
    if (existingTracked) existingTracked.denyPendingPermissions = true
    await denyPermission()
    return
  }
  const effectiveRoleReadOnlyToolName =
    exactToolName ||
    (validated.mcpWrapper?.kind === 'valid' ? validated.mcpWrapper.canonicalToolName : '')
  const autoAllowRoleReadOnlyFull = !readOnlyStage && roleReadOnly && permissionMode === 'full'
  const deferMissingIdentity = Boolean(
    autoAllowRoleReadOnlyFull &&
    validTcId !== undefined &&
    !validated.explicitToolNameInvalid &&
    arePermissionFramesCurrent &&
    !arePermissionFramesCurrent() &&
    waitForPermissionFramesCurrent,
  )
  if (
    roleReadOnly &&
    (validated.explicitToolNameInvalid ||
      isAgyRoleReadOnlyDisallowedWorkspaceWrite(
        effectiveRoleReadOnlyToolName,
        params.toolCall,
        effectivePermArgsEvidence,
        cwd,
        validTcId !== undefined ? tools.get(validTcId) : undefined,
        { allowPendingIdentity: deferMissingIdentity },
      ))
  ) {
    if (validTcId !== undefined) {
      const existingDenied = tools.get(validTcId)
      if (existingDenied) existingDenied.denyPendingPermissions = true
    }
    await denyPermission()
    return
  }

  // 4. A command that cannot be proved safe stays on the interactive path. Once
  // admitted, it shares the root, frame-sync and pre-write fences of other automatic replies.
  const allowOnceOptionId = findAllowOnceOptionId(params.options)
  const commandGrant =
    !readOnlyStage &&
    roleReadOnly &&
    permissionMode === 'auto' &&
    process.platform !== 'win32' &&
    validTcId !== undefined &&
    Boolean(allowOnceOptionId) &&
    !hasAgySecurityWarningOption(params.options)
      ? createAgyReadOnlyCommandGrant({
          exactToolName,
          toolCall: params.toolCall,
          validated,
          argsEvidence: effectivePermArgsEvidence,
          cwd,
          appDataDirs: runtime.appDataDirs,
          existingTool: existingTracked,
        })
      : undefined
  const frameStepIdx = validated.stepIdx
  const isAutoAllowFenceCurrent = createAgyAutoAllowRootFence({
    isFenceCurrent,
    isRootActive,
    mcpServer,
    activeRun,
    frameTrajId: validated.trajectoryId,
    frameStepIdx,
    tokenTrajId: resolvedPt?.structured?.trajectoryId,
    tokenStepIdx: resolvedPt?.structured?.stepIdx,
    isPostBindHistorical:
      validTcId !== undefined && isHistoricalToolCall
        ? () =>
            isHistoricalToolCall(
              validTcId,
              { executionId: validatedExecutionId, stepIdx: frameStepIdx },
              { deferUnboundExecution: true },
            )
        : undefined,
  })
  let resolvedDispatch:
    | undefined
    | { readonly kind: 'auto_allow'; readonly allowOnceOptionId: string }
    | {
        readonly kind: 'interactive'
        readonly card: ReturnType<typeof buildAgyPermissionCard>
        readonly requestPermission: NonNullable<
          NonNullable<NonNullable<AgentRunInput['host']>['interactions']>['requestPermission']
        >
      }
  const autoAllowLocalRead =
    autoAllowStrictLocalRead || autoAllowCwdRead || autoAllowAutoExactSkillRead
  const requiresAutoAllow = autoAllowRoleReadOnlyFull || autoAllowLocalRead
  if (requiresAutoAllow || commandGrant) {
    if (!requiresAutoAllow && !isFenceCurrent()) {
      if (connection.isOpen) {
        await connection
          .respond(rpcId, { outcome: { outcome: 'cancelled' } })
          .catch(() => undefined)
      }
      return
    }
    const rootReady = activeRun && isAutoAllowFenceCurrent()
    // Only a command awaiting an active root may fall back to Ask. A stale
    // trajectory or step remains disqualifying even before the root is active.
    if (
      (!rootReady &&
        (requiresAutoAllow ||
          activeRun?.foreignTurnActiveUntilRootBound ||
          recheckValidatedFrameAgainstRootBoundary(
            validated,
            mcpServer.pinnedTrajectory,
            mcpServer.minStepIdx,
          ).rootEvidenceContradicted)) ||
      validTcId === undefined ||
      !validated.isAttributableToCurrentSession ||
      getActiveCount() >= NATIVE_PERMISSION_REQUESTS ||
      !allowOnceOptionId
    ) {
      await denyPermission()
      return
    }
    if (rootReady) resolvedDispatch = { kind: 'auto_allow', allowOnceOptionId }
  }
  // A replayed ID cannot authorize either an automatic reply or an interactive card.
  if (
    validTcId !== undefined &&
    isHistoricalToolCall?.(
      validTcId,
      { executionId: validatedExecutionId, stepIdx: frameStepIdx },
      { deferUnboundExecution: true },
    )
  ) {
    await denyPermission()
    return
  }
  if (!resolvedDispatch) {
    const requestPermission = input.host?.interactions?.requestPermission
    if (!requestPermission || getActiveCount() >= NATIVE_PERMISSION_REQUESTS) {
      await denyPermission()
      return
    }
    let card: ReturnType<typeof buildAgyPermissionCard>
    try {
      card = sameExecExistingTool
        ? buildAgyPermissionCard(params, cwd, validated, sameExecExistingTool)
        : (preBuiltCard ?? buildAgyPermissionCard(params, cwd, validated))
    } catch {
      await denyPermission()
      return
    }
    resolvedDispatch = { kind: 'interactive', card, requestPermission }
  }

  let trackedToolState: AgyToolState | undefined
  if (validTcId !== undefined) {
    trackedToolState = pinAgyPermissionToolState({
      validTcId,
      tools,
      stubToolName: exactToolName || permIdentity.boundToolName || '',
      accumulatedExistingState,
      rawToolCall: params.toolCall,
      validated,
      resizeToolStateBytes,
    })
    if (!trackedToolState) {
      await denyPermission()
      return
    }
  }
  const standaloneReadOnlyBlocked =
    roleReadOnly && validTcId === undefined
      ? validated.explicitToolNameInvalid ||
        isAgyRoleReadOnlyDisallowedWorkspaceWrite(
          effectiveRoleReadOnlyToolName,
          params.toolCall,
          effectivePermArgsEvidence,
          cwd,
        )
      : false

  const sharedWait = {
    connection,
    rpcId,
    cwd,
    roleReadOnly,
    rejectOnceOptionId,
    tools,
    signal,
    adjustActiveCount,
    interactionControllers,
    registerInteraction,
    unregisterInteraction,
    arePermissionFramesCurrent,
    waitForPermissionFramesCurrent,
    resizeToolStateBytes,
  }
  if (resolvedDispatch.kind === 'auto_allow' && validTcId !== undefined && trackedToolState) {
    return runAgyGuardedAutoAllow({
      ...sharedWait,
      ...wrapAgyAutoAllowSyncForResumedExecution({
        activeRun,
        frameExecutionId: validatedExecutionId,
        waitForRootExecutionBinding: (sig) =>
          activeRun ? waitForRootExecutionBinding(activeRun, sig) : Promise.resolve(),
        onExecutionOwnershipConfirmed,
        arePermissionFramesCurrent,
        waitForPermissionFramesCurrent,
      }),
      validTcId,
      trackedToolState,
      isFenceCurrent: isAutoAllowFenceCurrent,
      allowOnceOptionId: resolvedDispatch.allowOnceOptionId,
      readOnlyCommandGrant: commandGrant
        ? { grant: commandGrant, appDataDirs: runtime.appDataDirs }
        : undefined,
      ...(autoAllowLocalRead
        ? {
            strictLocalReadAppDataDirs: runtime.appDataDirs,
            requireCwdInterior: autoAllowCwdRead,
            allowedExactReadFiles,
            requireExactReadFile,
          }
        : {}),
    })
  }
  if (resolvedDispatch.kind === 'auto_allow') {
    await denyPermission()
    return
  }

  // Tail-call a dedicated helper carrying ONLY bounded scalars/state so V8 can immediately
  // release `context`, raw `params`, and `validated` (including large `rawInput`/`content`)
  // before suspending on user interaction after the ingress queue frees its byte reservation.
  return runAgyInteractivePermissionWait({
    ...sharedWait,
    validTcId,
    trackedToolState,
    standaloneReadOnlyBlocked,
    isFenceCurrent,
    runId: input.runId,
    card: resolvedDispatch.card,
    activeRun,
    permissionWait,
    requestPermission: resolvedDispatch.requestPermission,
    pushEvent,
    getSessionId,
    isCancelFenceCurrent,
    onRequestTurnCancel,
  })
}
