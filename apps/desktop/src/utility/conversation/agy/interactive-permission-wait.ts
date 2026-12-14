import type { AgentRunInput } from '@pact/agent-runtime'
import type { NormalizedAgentEvent } from '@pact/contracts'

import type { AgyAcpConnection } from '../agy-acp-connection'
import type { buildAgyPermissionCard } from './permission-and-elicitation'
import type { ActiveAgyRun, AgyToolState } from './types'

import { NativeFrameWriteError } from '../native-frame-writer'
import { NativePermissionWait } from '../native-permission-wait'
import {
  isAgyToolStateDisallowedWorkspaceWrite,
  releaseCompletedToolEvidenceIfIdle,
} from './role-readonly-guard'

export async function runAgyInteractivePermissionWait(wait: {
  readonly connection: AgyAcpConnection
  readonly rpcId: string | number
  readonly runId: string
  readonly cwd: string
  readonly roleReadOnly: boolean
  readonly rejectOnceOptionId: string | undefined
  readonly card: ReturnType<typeof buildAgyPermissionCard>
  readonly validTcId: string | undefined
  readonly trackedToolState: AgyToolState | undefined
  readonly standaloneReadOnlyBlocked: boolean
  readonly activeRun: ActiveAgyRun | undefined
  readonly tools: Map<string, AgyToolState>
  readonly signal: AbortSignal
  readonly permissionWait: NativePermissionWait
  readonly requestPermission: NonNullable<
    NonNullable<NonNullable<AgentRunInput['host']>['interactions']>['requestPermission']
  >
  readonly pushEvent: (event: NormalizedAgentEvent) => void
  readonly getSessionId: () => string | undefined
  readonly adjustActiveCount: (delta: number) => void
  readonly interactionControllers: Set<AbortController>
  readonly registerInteraction?: ((controller: AbortController) => void) | undefined
  readonly unregisterInteraction?: ((controller: AbortController) => void) | undefined
  readonly isCancelFenceCurrent: () => boolean
  readonly isFenceCurrent: () => boolean
  readonly onRequestTurnCancel?: ((signal: AbortSignal) => Promise<void> | undefined) | undefined
  readonly arePermissionFramesCurrent?: (() => boolean) | undefined
  readonly waitForPermissionFramesCurrent?:
    | ((waitSignal: AbortSignal, timeoutMs: number) => Promise<boolean>)
    | undefined
  readonly resizeToolStateBytes?: ((state: AgyToolState, nextBytes: number) => void) | undefined
}): Promise<void> {
  const {
    connection,
    rpcId,
    runId,
    cwd,
    roleReadOnly,
    rejectOnceOptionId,
    card,
    validTcId,
    trackedToolState,
    standaloneReadOnlyBlocked,
    activeRun,
    tools,
    signal,
    permissionWait,
    requestPermission,
    pushEvent,
    getSessionId,
    adjustActiveCount,
    interactionControllers,
    registerInteraction,
    unregisterInteraction,
    isCancelFenceCurrent,
    isFenceCurrent,
    onRequestTurnCancel,
    arePermissionFramesCurrent,
    waitForPermissionFramesCurrent,
    resizeToolStateBytes,
  } = wait
  const denyPermission = async (): Promise<void> => {
    const payload = rejectOnceOptionId
      ? { outcome: { outcome: 'selected', optionId: rejectOnceOptionId } }
      : { outcome: { outcome: 'cancelled' } }
    await connection.respond(rpcId, payload).catch(() => undefined)
  }

  adjustActiveCount(1)
  const endConnectionWait = connection.beginPermissionWait()
  const endLocalWait = permissionWait.begin()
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
    pushEvent({
      agentId: 'agy',
      type: 'interaction.requested',
      turnId: runId,
      requestId: String(rpcId),
      category: 'approval',
    })
    const combinedSignal = AbortSignal.any([signal, interactionAbort.signal])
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
    const isInteractiveAllow = card.allowDecisionIds.has(decisionId)
    const isRoleReadOnlyEvidenceBlockedNow = (): boolean => {
      if (!isInteractiveAllow) return false
      if (
        trackedToolState?.completedEmitted ||
        trackedToolState?.denyPendingPermissions ||
        trackedToolState?.toolIdentityConflicted
      ) {
        return true
      }
      if (!roleReadOnly) return false
      if (trackedToolState) {
        return isAgyToolStateDisallowedWorkspaceWrite(trackedToolState, cwd)
      }
      return standaloneReadOnlyBlocked
    }
    const isFramesLaggingNow = (): boolean =>
      Boolean(
        isInteractiveAllow &&
        roleReadOnly &&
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
      if (isRoleReadOnlyEvidenceBlockedNow()) {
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
      let blockedByLateReadOnlyEvidence = false
      let blockedByLaggingFrames = false
      const canDispatchReply = (): boolean => {
        if (!isFenceCurrent()) return false
        if (isRoleReadOnlyEvidenceBlockedNow()) {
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
        await connection
          .respond(rpcId, { outcome: { outcome: 'cancelled' } })
          .catch(() => undefined)
      }
      return
    }
    if (dispatchOutcome === 'deny') {
      await denyPermission()
      return
    }
  } catch (err) {
    if (connection.isOpen && !(err instanceof NativeFrameWriteError && err.possiblyWritten)) {
      await connection.respond(rpcId, { outcome: { outcome: 'cancelled' } }).catch(() => undefined)
    }
  } finally {
    if (trackedToolState && validTcId !== undefined) {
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
    if (unregisterInteraction) unregisterInteraction(interactionAbort)
    else interactionControllers.delete(interactionAbort)
    endLocalWait()
    endConnectionWait()
    adjustActiveCount(-1)
  }
}
