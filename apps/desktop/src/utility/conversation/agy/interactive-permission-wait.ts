import type { AgentRunInput } from '@pact/agent-runtime'
import type { NormalizedAgentEvent } from '@pact/contracts'

import type { AgyAcpConnection } from '../agy-acp-connection'
import type { AgyRunMcpServer } from './peer-mcp-server'
import type { buildAgyPermissionCard } from './permission-and-elicitation'

import { NativeFrameWriteError } from '../native-frame-writer'
import { NativePermissionWait } from '../native-permission-wait'
import { isAgyReadOnlyCommandGrantCurrent, type AgyReadOnlyCommandGrant } from './readonly-command'
import {
  computeFullAgyToolStateBytes,
  isAgyToolStateDisallowedStrictLocalRead,
  isAgyToolStateDisallowedWorkspaceWrite,
  releaseCompletedToolEvidenceIfIdle,
  tryAccumulateAgyToolSecurityFacts,
} from './role-readonly-guard'
import {
  AGY_MAX_TOOL_STATES,
  isPlainObject,
  type ActiveAgyRun,
  type AgyToolState,
  type ValidatedAgyFrame,
} from './types'

export function createAgyAutoAllowRootFence(params: {
  readonly isFenceCurrent: () => boolean
  readonly isRootActive?: (() => boolean) | undefined
  readonly mcpServer: Pick<AgyRunMcpServer, 'isRootActive' | 'pinnedTrajectory' | 'minStepIdx'>
  readonly activeRun: ActiveAgyRun | undefined
  readonly frameTrajId: string | undefined
  readonly frameStepIdx: number | undefined
  readonly tokenTrajId: string | undefined
  readonly tokenStepIdx: number | undefined
  readonly isPostBindHistorical?: (() => boolean) | undefined
}): () => boolean {
  const {
    isFenceCurrent,
    isRootActive,
    mcpServer,
    activeRun,
    frameTrajId,
    frameStepIdx,
    tokenTrajId,
    tokenStepIdx,
    isPostBindHistorical,
  } = params
  return (): boolean =>
    isFenceCurrent() &&
    (isRootActive ? isRootActive() : mcpServer.isRootActive()) &&
    !activeRun?.replayingHistory &&
    !activeRun?.foreignTurnActiveUntilRootBound &&
    !isPostBindHistorical?.() &&
    !(
      frameTrajId !== undefined &&
      mcpServer.pinnedTrajectory !== undefined &&
      frameTrajId !== mcpServer.pinnedTrajectory
    ) &&
    !(
      tokenTrajId !== undefined &&
      mcpServer.pinnedTrajectory !== undefined &&
      tokenTrajId !== mcpServer.pinnedTrajectory
    ) &&
    !(
      frameStepIdx !== undefined &&
      mcpServer.minStepIdx !== undefined &&
      frameStepIdx < mcpServer.minStepIdx
    ) &&
    !(
      tokenStepIdx !== undefined &&
      mcpServer.minStepIdx !== undefined &&
      tokenStepIdx < mcpServer.minStepIdx
    )
}

/**
 * Pins or creates bounded `AgyToolState` for `validTcId` BEFORE entering a guarded permission wait
 * so permission-before-tool_call shares one owner with subsequent updates, active waiters prevent
 * 64-item eviction, and security evidence is charged to tool-state memory before retaining.
 */
export function pinAgyPermissionToolState(params: {
  readonly validTcId: string
  readonly tools: Map<string, AgyToolState>
  readonly stubToolName: string
  readonly accumulatedExistingState: boolean
  readonly rawToolCall: unknown
  readonly validated: ValidatedAgyFrame
  readonly resizeToolStateBytes?: ((state: AgyToolState, nextBytes: number) => void) | undefined
}): AgyToolState | undefined {
  const {
    validTcId,
    tools,
    stubToolName,
    accumulatedExistingState,
    rawToolCall,
    validated,
    resizeToolStateBytes,
  } = params
  let trackedToolState = tools.get(validTcId)
  let createdPermissionStub = false
  if (!trackedToolState) {
    if (tools.size >= AGY_MAX_TOOL_STATES) {
      for (const [k, existing] of tools) {
        if (existing.completedEmitted && (existing.pendingPermissionCount ?? 0) === 0) {
          resizeToolStateBytes?.(existing, 0)
          tools.delete(k)
          break
        }
      }
    }
    if (tools.size >= AGY_MAX_TOOL_STATES) return undefined
    trackedToolState = {
      toolCallId: validTcId,
      name: (stubToolName || 'tool').slice(0, 120),
      ...(stubToolName ? { explicitToolName: stubToolName } : {}),
      title: (stubToolName || 'Tool').slice(0, 160),
      status: 'pending',
      reservedBytes: 0,
      startedEmitted: false,
      completedEmitted: false,
      pendingPermissionCount: 0,
    }
    tools.set(validTcId, trackedToolState)
    createdPermissionStub = true
  }
  if (!accumulatedExistingState) {
    if (isPlainObject(rawToolCall)) {
      const mergedOk = tryAccumulateAgyToolSecurityFacts(
        trackedToolState,
        rawToolCall,
        validated,
        resizeToolStateBytes,
      )
      if (!mergedOk) {
        if (createdPermissionStub) {
          resizeToolStateBytes?.(trackedToolState, 0)
          tools.delete(validTcId)
        }
        return undefined
      }
    } else {
      try {
        resizeToolStateBytes?.(trackedToolState, computeFullAgyToolStateBytes(trackedToolState))
      } catch {
        if (createdPermissionStub) {
          resizeToolStateBytes?.(trackedToolState, 0)
          tools.delete(validTcId)
        } else {
          trackedToolState.denyPendingPermissions = true
        }
        return undefined
      }
    }
  }
  trackedToolState.pendingPermissionCount = (trackedToolState.pendingPermissionCount ?? 0) + 1
  return trackedToolState
}

export function wrapAgyAutoAllowSyncForResumedExecution(params: {
  readonly activeRun:
    | Pick<ActiveAgyRun, 'resumedExistingSession' | 'providerExecutionId'>
    | undefined
  readonly frameExecutionId: string | undefined
  readonly waitForRootExecutionBinding: (signal: AbortSignal) => Promise<void>
  readonly onExecutionOwnershipConfirmed?: (() => void) | undefined
  readonly arePermissionFramesCurrent?: (() => boolean) | undefined
  readonly waitForPermissionFramesCurrent?:
    | ((waitSignal: AbortSignal, timeoutMs: number) => Promise<boolean>)
    | undefined
}): {
  readonly arePermissionFramesCurrent?: (() => boolean) | undefined
  readonly waitForPermissionFramesCurrent?:
    | ((waitSignal: AbortSignal, timeoutMs: number) => Promise<boolean>)
    | undefined
} {
  const {
    activeRun,
    frameExecutionId,
    waitForRootExecutionBinding,
    onExecutionOwnershipConfirmed,
    arePermissionFramesCurrent,
    waitForPermissionFramesCurrent,
  } = params
  if (!activeRun?.resumedExistingSession || frameExecutionId === undefined) {
    return { arePermissionFramesCurrent, waitForPermissionFramesCurrent }
  }
  let confirmed = false
  const confirmIfMatched = (): void => {
    if (!confirmed && activeRun.providerExecutionId === frameExecutionId) {
      confirmed = true
      onExecutionOwnershipConfirmed?.()
    }
  }
  return {
    arePermissionFramesCurrent: () => {
      if (activeRun.providerExecutionId === undefined) return false
      confirmIfMatched()
      return arePermissionFramesCurrent ? arePermissionFramesCurrent() : true
    },
    waitForPermissionFramesCurrent: async (waitSignal, timeoutMs) => {
      const deadline = Date.now() + timeoutMs
      if (activeRun.providerExecutionId === undefined) {
        await waitForRootExecutionBinding(
          AbortSignal.any([waitSignal, AbortSignal.timeout(Math.max(1, timeoutMs))]),
        )
      }
      if (activeRun.providerExecutionId === undefined) return false
      confirmIfMatched()
      if (!waitForPermissionFramesCurrent) {
        return arePermissionFramesCurrent ? arePermissionFramesCurrent() : true
      }
      const remainingMs = deadline - Date.now()
      return remainingMs > 0
        ? waitForPermissionFramesCurrent(waitSignal, remainingMs)
        : arePermissionFramesCurrent
          ? arePermissionFramesCurrent()
          : true
    },
  }
}

interface AgyGuardedPermissionBaseContext {
  readonly connection: Pick<AgyAcpConnection, 'isOpen' | 'respond'>
  readonly rpcId: string | number
  readonly cwd: string
  readonly roleReadOnly: boolean
  readonly rejectOnceOptionId: string | undefined
  readonly validTcId: string | undefined
  readonly trackedToolState: AgyToolState | undefined
  readonly tools: Map<string, AgyToolState>
  readonly signal: AbortSignal
  readonly adjustActiveCount: (delta: number) => void
  readonly interactionControllers: Set<AbortController>
  readonly registerInteraction?: ((controller: AbortController) => void) | undefined
  readonly unregisterInteraction?: ((controller: AbortController) => void) | undefined
  readonly isFenceCurrent: () => boolean
  readonly arePermissionFramesCurrent?: (() => boolean) | undefined
  readonly waitForPermissionFramesCurrent?:
    | ((waitSignal: AbortSignal, timeoutMs: number) => Promise<boolean>)
    | undefined
  readonly resizeToolStateBytes?: ((state: AgyToolState, nextBytes: number) => void) | undefined
}

function createDenyPermissionResponder(
  connection: Pick<AgyAcpConnection, 'respond'>,
  rpcId: string | number,
  rejectOnceOptionId: string | undefined,
): () => Promise<void> {
  return async (): Promise<void> => {
    const payload = rejectOnceOptionId
      ? { outcome: { outcome: 'selected', optionId: rejectOnceOptionId } }
      : { outcome: { outcome: 'cancelled' } }
    await connection.respond(rpcId, payload).catch(() => undefined)
  }
}

interface ReadOnlyCommandCheck {
  readonly grant: AgyReadOnlyCommandGrant
  readonly appDataDirs: readonly string[]
}

async function dispatchGuardedAgyPermissionReply(params: {
  readonly connection: Pick<AgyAcpConnection, 'isOpen' | 'respond'>
  readonly rpcId: string | number
  readonly cwd: string
  readonly roleReadOnly: boolean
  readonly checkRoleReadOnlyGuard: boolean
  readonly readOnlyCommandGrant?: ReadOnlyCommandCheck | undefined
  readonly strictLocalReadAppDataDirs?: readonly string[] | undefined
  readonly requireCwdInterior?: boolean | undefined
  readonly allowedExactReadFiles?: readonly string[] | undefined
  readonly requireExactReadFile?: boolean | undefined
  readonly mappedResponse: object
  readonly denyPermission: () => Promise<void>
  readonly trackedToolState: AgyToolState | undefined
  readonly standaloneReadOnlyBlocked: boolean
  readonly combinedSignal: AbortSignal
  readonly isFenceCurrent: () => boolean
  readonly arePermissionFramesCurrent?: (() => boolean) | undefined
  readonly waitForPermissionFramesCurrent?:
    | ((waitSignal: AbortSignal, timeoutMs: number) => Promise<boolean>)
    | undefined
}): Promise<void> {
  const {
    connection,
    rpcId,
    cwd,
    roleReadOnly,
    checkRoleReadOnlyGuard,
    strictLocalReadAppDataDirs,
    readOnlyCommandGrant,
    mappedResponse,
    denyPermission,
    trackedToolState,
    standaloneReadOnlyBlocked,
    combinedSignal,
    isFenceCurrent,
    arePermissionFramesCurrent,
    waitForPermissionFramesCurrent,
  } = params
  const strictLocalReadGuard = strictLocalReadAppDataDirs !== undefined

  const isRoleReadOnlyEvidenceBlockedNow = (allowPendingIdentity: boolean): boolean => {
    if (!checkRoleReadOnlyGuard) return false
    if (
      trackedToolState?.completedEmitted ||
      trackedToolState?.denyPendingPermissions ||
      trackedToolState?.toolIdentityConflicted ||
      trackedToolState?.argsConflicted ||
      trackedToolState?.invalidStatus ||
      trackedToolState?.invalidProgressToken
    ) {
      return true
    }
    if (
      strictLocalReadGuard &&
      (!trackedToolState ||
        isAgyToolStateDisallowedStrictLocalRead(
          trackedToolState,
          cwd,
          strictLocalReadAppDataDirs,
          params.requireCwdInterior,
          params.allowedExactReadFiles,
          params.requireExactReadFile,
        ))
    )
      return true
    if (
      readOnlyCommandGrant &&
      (!trackedToolState ||
        !isAgyReadOnlyCommandGrantCurrent({
          grant: readOnlyCommandGrant.grant,
          trackedToolState,
          cwd,
          appDataDirs: readOnlyCommandGrant.appDataDirs,
        }))
    )
      return true
    if (!roleReadOnly) return false
    if (trackedToolState) {
      return isAgyToolStateDisallowedWorkspaceWrite(trackedToolState, cwd, { allowPendingIdentity })
    }
    return standaloneReadOnlyBlocked
  }
  const isFramesLaggingNow = (): boolean =>
    Boolean(
      checkRoleReadOnlyGuard &&
      (roleReadOnly || strictLocalReadGuard || readOnlyCommandGrant !== undefined) &&
      arePermissionFramesCurrent &&
      !arePermissionFramesCurrent(),
    )

  const frameSyncDeadline = Date.now() + 2_000
  let dispatchOutcome: 'sent' | 'cancel' | 'deny' = 'sent'
  while (true) {
    if (!isFenceCurrent()) {
      dispatchOutcome = 'cancel'
      break
    }
    if (isRoleReadOnlyEvidenceBlockedNow(true)) {
      dispatchOutcome = 'deny'
      break
    }
    if (isFramesLaggingNow()) {
      const remainingMs = frameSyncDeadline - Date.now()
      if (remainingMs <= 0 || !waitForPermissionFramesCurrent) {
        dispatchOutcome = 'deny'
        break
      }
      // oxlint-disable-next-line no-await-in-loop -- Bounded <= 2s wait for queued notifications to project before deciding allow.
      const synced = await waitForPermissionFramesCurrent(combinedSignal, remainingMs)
      if (!isFenceCurrent()) {
        dispatchOutcome = 'cancel'
        break
      }
      if (!synced) {
        dispatchOutcome = 'deny'
        break
      }
      continue
    }
    if (isRoleReadOnlyEvidenceBlockedNow(false)) {
      dispatchOutcome = 'deny'
      break
    }
    let blockedByLateReadOnlyEvidence = false
    let blockedByLaggingFrames = false
    const canDispatchReply = (): boolean => {
      if (!isFenceCurrent()) return false
      if (isRoleReadOnlyEvidenceBlockedNow(false)) {
        blockedByLateReadOnlyEvidence = true
        return false
      }
      if (isFramesLaggingNow()) {
        blockedByLaggingFrames = true
        return false
      }
      return true
    }
    // B-F2: Enforce ownership fence + live roleReadOnly target re-check at physical outbound write boundary.
    try {
      // oxlint-disable-next-line no-await-in-loop -- Retries ONLY when `canDispatchReply` rejected pre-write due to transient frame lag.
      await connection.respond(rpcId, mappedResponse, {
        signal: combinedSignal,
        canDispatch: canDispatchReply,
      })
      dispatchOutcome = 'sent'
      break
    } catch (respondErr) {
      const notWritten = !(
        respondErr instanceof NativeFrameWriteError && respondErr.possiblyWritten
      )
      if (blockedByLateReadOnlyEvidence && notWritten && isFenceCurrent()) {
        dispatchOutcome = 'deny'
        break
      }
      if (blockedByLaggingFrames && notWritten && isFenceCurrent()) {
        if (Date.now() < frameSyncDeadline && waitForPermissionFramesCurrent) {
          continue
        }
        dispatchOutcome = 'deny'
        break
      }
      throw respondErr
    }
  }
  if (dispatchOutcome === 'cancel') {
    if (connection.isOpen) {
      await connection.respond(rpcId, { outcome: { outcome: 'cancelled' } }).catch(() => undefined)
    }
    return
  }
  if (dispatchOutcome === 'deny') {
    await denyPermission()
  }
}

function releaseTrackedToolPermissionRef(params: {
  readonly validTcId: string | undefined
  readonly trackedToolState: AgyToolState | undefined
  readonly tools: Map<string, AgyToolState>
  readonly resizeToolStateBytes?: ((state: AgyToolState, nextBytes: number) => void) | undefined
}): void {
  const { validTcId, trackedToolState, tools, resizeToolStateBytes } = params
  if (!trackedToolState || validTcId === undefined) return
  trackedToolState.pendingPermissionCount = Math.max(
    0,
    (trackedToolState.pendingPermissionCount ?? 1) - 1,
  )
  if (trackedToolState.completedEmitted) {
    releaseCompletedToolEvidenceIfIdle(trackedToolState, resizeToolStateBytes)
  } else if (
    !trackedToolState.startedEmitted &&
    trackedToolState.pendingPermissionCount === 0 &&
    tools.get(validTcId) === trackedToolState
  ) {
    resizeToolStateBytes?.(trackedToolState, 0)
    tools.delete(validTcId)
  }
}

async function runWithinPermissionScope(
  wait: AgyGuardedPermissionBaseContext,
  body: (combinedSignal: AbortSignal, denyPermission: () => Promise<void>) => Promise<void>,
  onFinally?: () => void,
): Promise<void> {
  const {
    connection,
    rpcId,
    rejectOnceOptionId,
    validTcId,
    trackedToolState,
    tools,
    signal,
    adjustActiveCount,
    interactionControllers,
    registerInteraction,
    unregisterInteraction,
    isFenceCurrent,
    resizeToolStateBytes,
  } = wait
  const denyPermission = createDenyPermissionResponder(connection, rpcId, rejectOnceOptionId)
  adjustActiveCount(1)
  const interactionAbort = new AbortController()
  if (registerInteraction) registerInteraction(interactionAbort)
  else interactionControllers.add(interactionAbort)

  try {
    if (!isFenceCurrent()) {
      if (connection.isOpen) {
        await connection
          .respond(rpcId, { outcome: { outcome: 'cancelled' } })
          .catch(() => undefined)
      }
      return
    }
    await body(AbortSignal.any([signal, interactionAbort.signal]), denyPermission)
  } catch (err) {
    if (connection.isOpen && !(err instanceof NativeFrameWriteError && err.possiblyWritten)) {
      await connection.respond(rpcId, { outcome: { outcome: 'cancelled' } }).catch(() => undefined)
    }
  } finally {
    releaseTrackedToolPermissionRef({ validTcId, trackedToolState, tools, resizeToolStateBytes })
    if (unregisterInteraction) unregisterInteraction(interactionAbort)
    else interactionControllers.delete(interactionAbort)
    onFinally?.()
    adjustActiveCount(-1)
  }
}

export async function runAgyGuardedAutoAllow(
  wait: Omit<AgyGuardedPermissionBaseContext, 'validTcId' | 'trackedToolState'> & {
    readonly validTcId: string
    readonly trackedToolState: AgyToolState
    readonly allowOnceOptionId: string
    readonly readOnlyCommandGrant?: ReadOnlyCommandCheck | undefined
    readonly strictLocalReadAppDataDirs?: readonly string[] | undefined
    readonly requireCwdInterior?: boolean | undefined
    readonly allowedExactReadFiles?: readonly string[] | undefined
    readonly requireExactReadFile?: boolean | undefined
  },
): Promise<void> {
  await runWithinPermissionScope(wait, async (combinedSignal, denyPermission) => {
    await dispatchGuardedAgyPermissionReply({
      connection: wait.connection,
      rpcId: wait.rpcId,
      cwd: wait.cwd,
      roleReadOnly: wait.roleReadOnly,
      checkRoleReadOnlyGuard: true,
      readOnlyCommandGrant: wait.readOnlyCommandGrant,
      requireCwdInterior: wait.requireCwdInterior,
      allowedExactReadFiles: wait.allowedExactReadFiles,
      requireExactReadFile: wait.requireExactReadFile,
      ...(wait.strictLocalReadAppDataDirs !== undefined
        ? { strictLocalReadAppDataDirs: wait.strictLocalReadAppDataDirs }
        : {}),
      mappedResponse: { outcome: { outcome: 'selected', optionId: wait.allowOnceOptionId } },
      denyPermission,
      trackedToolState: wait.trackedToolState,
      standaloneReadOnlyBlocked: true,
      combinedSignal,
      isFenceCurrent: wait.isFenceCurrent,
      arePermissionFramesCurrent: wait.arePermissionFramesCurrent,
      waitForPermissionFramesCurrent: wait.waitForPermissionFramesCurrent,
    })
  })
}

export async function runAgyInteractivePermissionWait(
  wait: AgyGuardedPermissionBaseContext & {
    readonly connection: AgyAcpConnection
    readonly runId: string
    readonly card: ReturnType<typeof buildAgyPermissionCard>
    readonly standaloneReadOnlyBlocked: boolean
    readonly activeRun: ActiveAgyRun | undefined
    readonly permissionWait: NativePermissionWait
    readonly requestPermission: NonNullable<
      NonNullable<NonNullable<AgentRunInput['host']>['interactions']>['requestPermission']
    >
    readonly pushEvent: (event: NormalizedAgentEvent) => void
    readonly getSessionId: () => string | undefined
    readonly isCancelFenceCurrent: () => boolean
    readonly onRequestTurnCancel?: ((signal: AbortSignal) => Promise<void> | undefined) | undefined
  },
): Promise<void> {
  const {
    connection,
    rpcId,
    runId,
    cwd,
    roleReadOnly,
    card,
    trackedToolState,
    standaloneReadOnlyBlocked,
    activeRun,
    permissionWait,
    requestPermission,
    pushEvent,
    getSessionId,
    isCancelFenceCurrent,
    isFenceCurrent,
    onRequestTurnCancel,
    arePermissionFramesCurrent,
    waitForPermissionFramesCurrent,
  } = wait
  const endConnectionWait = connection.beginPermissionWait()
  const endLocalWait = permissionWait.begin()

  await runWithinPermissionScope(
    wait,
    async (combinedSignal, denyPermission) => {
      pushEvent({
        agentId: 'agy',
        type: 'interaction.requested',
        turnId: runId,
        requestId: String(rpcId),
        category: 'approval',
      })
      const permWork = requestPermission(card.request, combinedSignal)
      void permWork.catch(() => undefined)
      const decisionId = await NativePermissionWait.decision(permWork, combinedSignal)
      const mappedResponse = card.responses.get(decisionId) ?? {
        outcome: { outcome: 'cancelled' },
      }
      const isCancelDecision = decisionId === 'agy-cancel'
      // Dedicated turn-cancel branch: validate ownership via `isCancelFenceCurrent()` BEFORE and
      // AFTER latching `cancellationPending = true`, respond once to the permission RPC, and
      // hand off to `AgyTurnCancelController` so `session/cancel` is never blocked by itself.
      if (isCancelDecision) {
        if (!isCancelFenceCurrent()) {
          if (connection.isOpen) {
            await connection
              .respond(rpcId, { outcome: { outcome: 'cancelled' } })
              .catch(() => undefined)
          }
          return
        }
        if (activeRun) activeRun.cancellationPending = true
        await connection.respond(rpcId, mappedResponse, {
          signal: combinedSignal,
          canDispatch: isCancelFenceCurrent,
        })
        if (onRequestTurnCancel) {
          await onRequestTurnCancel(combinedSignal)
        } else {
          const cancelSessionId = activeRun?.nativeSessionId ?? getSessionId()
          if (cancelSessionId) {
            await connection
              .notify(
                'session/cancel',
                { sessionId: cancelSessionId },
                { signal: combinedSignal, canDispatch: isCancelFenceCurrent },
              )
              .catch(() => undefined)
          }
        }
        return
      }
      if (!isFenceCurrent()) {
        if (connection.isOpen) {
          await connection
            .respond(rpcId, { outcome: { outcome: 'cancelled' } })
            .catch(() => undefined)
        }
        return
      }
      // Re-verify stream projection currency (bounded wait while unrelated notifications drain!)
      // AND the pinned bounded tool state (including terminal completion & late-frame denial
      // revocation) both immediately and at the physical outbound write boundary (`canDispatch`).
      await dispatchGuardedAgyPermissionReply({
        connection,
        rpcId,
        cwd,
        roleReadOnly,
        checkRoleReadOnlyGuard: card.allowDecisionIds.has(decisionId),
        mappedResponse,
        denyPermission,
        trackedToolState,
        standaloneReadOnlyBlocked,
        combinedSignal,
        isFenceCurrent,
        arePermissionFramesCurrent,
        waitForPermissionFramesCurrent,
      })
    },
    () => {
      endLocalWait()
      endConnectionWait()
    },
  )
}
