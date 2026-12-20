import type {
  AgentRun,
  ConversationGetInput,
  ConversationPage,
  ConversationPatch,
  ConversationReturnedInputActionInput,
  ConversationStopInput,
  NativeAgentContext,
  NativeContinuationState,
  RecoverOccupiedContextInput,
  RpcResult,
  RuntimeAgentId,
} from '@pact/contracts'

import {
  createRunStopAbortReason,
  type AgentAdapter,
  type AgentNativeCheckContext,
  type AgentNativeCheckOperation,
} from '@pact/agent-runtime'
import { LEAD_ROLE_ID } from '@pact/contracts'
import { RunOperationConflictError } from '@pact/persistence'

import type { ConversationRuntimeCore } from '../conversation-runtime-core'
import type { ActiveExecution, AdapterSlotReservation } from '../conversation-types'
import type { NativeObservation } from '../conversation-types'

import { recordDiagnostic } from '../../../diagnostics/utility-log'
import { AgentExecutionError, classifyAgentError } from '../agent-execution-error'
import {
  BACKGROUND_STOP_TIMEOUT_MS,
  DELIVERY_RECONCILIATION_TIMEOUT_MS,
  MAX_ADAPTER_SLOTS,
  MAX_AGENT_OPERATIONS,
  resolveSessionRoleConfig,
} from '../conversation-types'
import { buildClaudeConfirmedTerminal, waitForSilentPreemption } from '../native-check-operation'
import { safeNativePermissionText } from '../native-permission-wait'
import { executeRecoverOccupiedNativeContext } from './occupied-context-recovery'
import { setBoundedMapEntry } from './read-only-dirty-check'

export type PreviousRunCheckMode = 'explicit' | 'steer_receipts' | 'silent_recovery'

const MAX_COLD_SILENT_SCAN_PER_LOAD = 8
const MAX_COLD_SILENT_PROBES_PER_LOAD = 2
const COLD_SILENT_PROBE_TIMEOUT_MS = 2_000
const COLD_NEGATIVE_CACHE_MAX_ENTRIES = 64
const COLD_NEGATIVE_CACHE_NO_EVIDENCE_TTL_MS = 60_000
const COLD_NEGATIVE_CACHE_ERROR_TTL_MS = 15_000

export class NativeRecoveryCoordinator {
  private readonly activeOccupiedRecoveries = new Set<string>()
  private readonly pendingStopRevocations = new Map<
    string,
    {
      readonly targetRunId: string
      readonly reason: string
      readonly expectedRevision?: number | undefined
    }
  >()
  private readonly timedOutSilentCheckKeys = new Map<string, number>()
  private readonly chainedSilentCheckKeys = new Map<string, number>()
  private readonly pendingSilentCheckSessions = new Map<string, number>()
  private readonly coldNegativeCache = new Map<
    string,
    {
      readonly sessionId: string
      readonly expiresAt: number
      readonly reason: 'no_evidence' | 'error'
    }
  >()
  private readonly coldProbesThisLoad = new Map<string, number>()
  private readonly coldLoadCandidateIds = new Map<string, readonly string[]>()
  private readonly explicitPreemptingAdapters = new Map<string, number>()
  private explicitPreemptingAll = 0
  private readonly explicitCapacityWaiters = new Set<() => void>()

  constructor(private readonly core: ConversationRuntimeCore) {}

  clearSession(sessionId: string): void {
    this.pendingStopRevocations.delete(sessionId)
    this.pendingSilentCheckSessions.delete(sessionId)
    this.coldProbesThisLoad.delete(sessionId)
    this.coldLoadCandidateIds.delete(sessionId)
    const prefix = `${sessionId}:`
    for (const key of this.timedOutSilentCheckKeys.keys()) {
      if (key.startsWith(prefix)) this.timedOutSilentCheckKeys.delete(key)
    }
    for (const key of this.chainedSilentCheckKeys.keys()) {
      if (key.startsWith(prefix)) this.chainedSilentCheckKeys.delete(key)
    }
    for (const [runId, entry] of this.coldNegativeCache.entries()) {
      if (entry.sessionId === sessionId) this.coldNegativeCache.delete(runId)
    }
  }

  dispose(): void {
    this.activeOccupiedRecoveries.clear()
    this.pendingStopRevocations.clear()
    this.timedOutSilentCheckKeys.clear()
    this.chainedSilentCheckKeys.clear()
    this.pendingSilentCheckSessions.clear()
    this.coldNegativeCache.clear()
    this.coldProbesThisLoad.clear()
    this.coldLoadCandidateIds.clear()
    this.explicitPreemptingAdapters.clear()
    this.explicitPreemptingAll = 0
    this.explicitCapacityWaiters.clear()
  }

  private getColdNegativeCacheEntry(runId: string, now = Date.now()) {
    const entry = this.coldNegativeCache.get(runId)
    if (!entry) return undefined
    if (entry.expiresAt <= now) {
      this.coldNegativeCache.delete(runId)
      return undefined
    }
    return entry
  }

  private setColdNegativeCacheEntry(
    sessionId: string,
    runId: string,
    reason: 'no_evidence' | 'error',
    now = Date.now(),
  ): void {
    const ttlMs =
      reason === 'no_evidence'
        ? COLD_NEGATIVE_CACHE_NO_EVIDENCE_TTL_MS
        : COLD_NEGATIVE_CACHE_ERROR_TTL_MS
    setBoundedMapEntry(this.coldNegativeCache, COLD_NEGATIVE_CACHE_MAX_ENTRIES, runId, {
      sessionId,
      expiresAt: now + ttlMs,
      reason,
    })
  }

  private silentCandidateKey(
    sessionId: string,
    agentId: RuntimeAgentId,
    roleId: string | undefined,
    runId: string,
  ): string {
    return `${sessionId}:${agentId}:${roleId ?? LEAD_ROLE_ID}:${runId}`
  }

  safeRevokeCompoundStop(
    sessionId: string,
    targetRunId: string,
    reason: string,
    expectedRevision?: number,
  ): void {
    let revokedPatch: ConversationPatch | undefined
    try {
      revokedPatch = this.core.conversations.revokeQueuedDispatchAfterStop(
        sessionId,
        targetRunId,
        reason,
        'conversation.queue.paused_background_unconfirmed',
        expectedRevision,
      )
      this.pendingStopRevocations.delete(sessionId)
    } catch {
      setBoundedMapEntry(this.pendingStopRevocations, 64, sessionId, {
        targetRunId,
        reason,
        ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      })
      return
    }
    this.core.publish(revokedPatch ?? this.core.conversations.metadataPatch(sessionId))
  }

  reconcilePendingStopRevocation(sessionId: string): boolean {
    const pending = this.pendingStopRevocations.get(sessionId)
    if (!pending) return false
    try {
      const revokedPatch = this.core.conversations.revokeQueuedDispatchAfterStop(
        sessionId,
        pending.targetRunId,
        pending.reason,
        'conversation.queue.paused_background_unconfirmed',
        pending.expectedRevision,
      )
      this.pendingStopRevocations.delete(sessionId)
      if (!revokedPatch) return false
      this.core.publish(revokedPatch)
      return true
    } catch {
      return true
    }
  }

  private pauseSessionForStop(sessionId: string, backgroundRunId?: string): void {
    const queued = this.core.conversations.receivedCollaborationInput(sessionId)
    if (
      queued &&
      (!backgroundRunId ||
        this.core.gate.queuedAnchorDependsOnRun(
          sessionId,
          queued.anchorRunId,
          Boolean(queued.taskId),
          backgroundRunId,
        ))
    )
      this.core.publish(
        this.core.conversations.pauseConversationQueue(
          sessionId,
          backgroundRunId ? '' : 'The execution was stopped. Resume the queued message when ready.',
        ),
      )
    if (backgroundRunId) return
    this.core.conversations.pauseCollaboration(sessionId, 'stopped')
    this.core.collaboration.abortPreparedWorkflow(sessionId)
  }

  clearBackgroundStop(owner: NativeObservation): void {
    if (!owner.backgroundStop) return
    clearTimeout(owner.backgroundStop.deadline)
    owner.backgroundStop.controller.abort()
    owner.backgroundStop = undefined
  }

  stopRoleBackground(run: AgentRun, owner: NativeObservation): void {
    if (
      !run.executorId ||
      run.nativeEffectsState !== 'pending' ||
      owner.backgroundStop ||
      owner.backgroundStopUnconfirmed ||
      !owner.adapter.stopBackgroundWork ||
      this.core.gate.ownedBackground(run) !== owner ||
      owner.adapter.backgroundWork?.(run.id, run.executorId) !== 'stoppable'
    )
      return
    this.stopBackgroundOnly(run.sessionId, run.id, run.executorId, owner)
  }

  private stopBackgroundOnly(
    sessionId: string,
    runId: string,
    executorId: string,
    foregroundOwner: NativeObservation,
  ): void {
    // Independent background-task Stop while a foreground Turn is running in the same
    // persistent session: stop ONLY the background task(s), never aborting the foreground Turn.
    const controller = new AbortController()
    const unconfirmed = (): void => {
      if (this.core.disposed || foregroundOwner.backgroundStop?.controller !== controller) return
      this.clearBackgroundStop(foregroundOwner)
      foregroundOwner.backgroundStopUnconfirmed = true
      this.core.publish(this.core.conversations.metadataPatch(sessionId))
    }
    foregroundOwner.backgroundStop = {
      controller,
      deadline: setTimeout(unconfirmed, BACKGROUND_STOP_TIMEOUT_MS),
    }

    void foregroundOwner.adapter.stopBackgroundWork!(runId, executorId, controller.signal)
      .then(() => {
        if (foregroundOwner.backgroundStop?.controller === controller) {
          this.clearBackgroundStop(foregroundOwner)
          this.core.publish(this.core.conversations.metadataPatch(sessionId))
        }
        return undefined
      })
      .catch(() => unconfirmed())
  }

  private cancelBackgroundDelegations(run: AgentRun): void {
    this.core.delegations.cancelDelegationsForStop(run.sessionId, {
      scope: run.delegationId && run.roleId !== LEAD_ROLE_ID ? 'specialist' : 'parent_background',
      runId: run.id,
    })
  }

  private stopBackground(
    sessionId: string,
    target: NonNullable<ConversationStopInput['background']>,
    dispatchQueuedInput?: ConversationStopInput['dispatchQueuedInput'],
  ): RpcResult<ConversationPatch> {
    const { runId, executorId } = target
    const run = this.core.conversations.findRun(runId)
    const targetMatchesRun = Boolean(
      run &&
      run.sessionId === sessionId &&
      (run.bindingGeneration ?? 1) === target.bindingGeneration &&
      run.nativeSessionId === target.nativeSessionId &&
      run.executorId === executorId,
    )
    const activeEntry = this.core.activeExecutions.getByRunId(runId)
    const activeForegroundMatch = Boolean(
      run &&
      run.dispatchPhase !== 'ended' &&
      targetMatchesRun &&
      !dispatchQueuedInput &&
      activeEntry?.run.sessionId === sessionId,
    )
    const foregroundOwner = activeForegroundMatch
      ? this.core.nativeObservations.get(runId)
      : undefined
    if (
      activeForegroundMatch &&
      run &&
      foregroundOwner &&
      !foregroundOwner.backgroundStop &&
      !foregroundOwner.backgroundStopUnconfirmed &&
      foregroundOwner.adapter.stopBackgroundWork &&
      foregroundOwner.adapter.backgroundWork?.(runId, executorId) === 'stoppable'
    ) {
      if (!run.delegationId || run.roleId === LEAD_ROLE_ID) this.cancelBackgroundDelegations(run)
      this.stopBackgroundOnly(sessionId, runId, executorId, foregroundOwner)
      return this.core.recoveryResult(sessionId)
    }
    const owner = targetMatchesRun && run ? this.core.gate.ownedBackground(run) : undefined
    if (dispatchQueuedInput) {
      const queuedRow = this.core.conversations.receivedCollaborationInput(sessionId)
      if (!queuedRow || queuedRow.id !== dispatchQueuedInput.inputId) {
        throw new RunOperationConflictError('This queued message is no longer available.')
      }
      const anchorRun = this.core.conversations.findRun(queuedRow.anchorRunId)
      if (!anchorRun) {
        throw new RunOperationConflictError(
          'The background task no longer matches the queued message.',
        )
      }
      if (
        !this.core.gate.queuedStopTargetMatchesAnchor(
          sessionId,
          anchorRun,
          target,
          Boolean(queuedRow.taskId),
        )
      ) {
        throw new RunOperationConflictError(
          'The background task no longer matches the queued message.',
        )
      }
    }
    let armedRevision: number | undefined
    const armCompoundStop = (): ConversationPatch | undefined => {
      if (!dispatchQueuedInput) return undefined
      const armed = this.core.conversations.armQueuedDispatchAfterStop(
        { sessionId, ...dispatchQueuedInput },
        target,
      )
      if (armed.newlyArmedRevision !== undefined) armedRevision = armed.newlyArmedRevision
      return armed.patch
    }
    const rollbackNewlyArmed = (reason: string): void => {
      if (armedRevision === undefined) return
      const expectedRevision = armedRevision
      armedRevision = undefined
      this.safeRevokeCompoundStop(sessionId, runId, reason, expectedRevision)
    }
    // Composite "Stop background & send now" when the target background work already ended
    // naturally before the click arrived: NEVER stop any newer successor Run; verify the binding
    // and dispatch the queued input directly if eligible.
    if (dispatchQueuedInput && targetMatchesRun && run && !owner) {
      const alreadySettled =
        run.dispatchPhase === 'ended' &&
        (run.nativeEffectsState === 'settled' || run.nativeEffectsState === 'not_dispatched')
      const binding = this.core.conversations.nativeContext(sessionId, run.agentId, run.roleId)
      const bindingStillMatches =
        !binding ||
        ((binding.bindingGeneration ?? 1) === target.bindingGeneration &&
          binding.nativeSessionId === target.nativeSessionId)
      if (alreadySettled && bindingStillMatches) {
        try {
          const armedPatch = armCompoundStop()!
          this.core.publish(armedPatch)
          this.cancelBackgroundDelegations(run)
          this.core.collaboration.schedulePendingRoutedContinuations()
          return { ok: true, value: armedPatch }
        } catch (error) {
          rollbackNewlyArmed(
            'Stop could not be started. Resume when ready, or edit or remove the queued message.',
          )
          throw error
        }
      }
    }
    if (owner?.backgroundStop) {
      try {
        if (dispatchQueuedInput) {
          const armedPatch = armCompoundStop()!
          this.core.publish(armedPatch)
        } else {
          this.core.bumpStopEpoch(sessionId)
          this.pauseSessionForStop(sessionId, runId)
        }
        return this.core.recoveryResult(sessionId)
      } catch (error) {
        rollbackNewlyArmed(
          'Stop could not be started. Resume when ready, or edit or remove the queued message.',
        )
        throw error
      }
    }
    if (
      !run ||
      !owner ||
      owner.backgroundStopUnconfirmed ||
      run.nativeEffectsState !== 'pending' ||
      !owner.adapter.stopBackgroundWork ||
      owner.adapter.backgroundWork?.(runId, executorId) !== 'stoppable'
    )
      throw new RunOperationConflictError(
        'The original background work is no longer available to stop.',
      )

    const controller = new AbortController()
    const unconfirmed = (): void => {
      if (this.core.disposed || owner.backgroundStop?.controller !== controller) return
      this.clearBackgroundStop(owner)
      owner.backgroundStopUnconfirmed = true
      this.safeRevokeCompoundStop(
        sessionId,
        runId,
        'Stop was not confirmed. Resume when ready, or edit or remove the queued message.',
      )
    }
    try {
      let armedPatch: ConversationPatch | undefined
      if (dispatchQueuedInput) {
        // Composite action: atomically persist one-shot dispatchAfterStop intent bound to this
        // exact target BEFORE sending Stop, keeping the single-slot message queued (not paused).
        armedPatch = armCompoundStop()
      } else {
        this.core.bumpStopEpoch(sessionId)
        this.pauseSessionForStop(sessionId, runId)
      }
      // Install Stop owner BEFORE publishing non-authoritative projections so any subscriber
      // exception rolls back the armed one-shot intent cleanly.
      owner.backgroundStop = {
        controller,
        deadline: setTimeout(unconfirmed, BACKGROUND_STOP_TIMEOUT_MS),
      }
      if (armedPatch) this.core.publish(armedPatch)
      this.cancelBackgroundDelegations(run)
      const result = this.core.recoveryResult(sessionId)
      // The RPC acknowledges this request. Only the existing native effects owner
      // can confirm that work has ended and clear the stopping projection.
      void owner.adapter
        .stopBackgroundWork(runId, executorId, controller.signal)
        .catch(() => unconfirmed())
      return result
    } catch (error) {
      this.clearBackgroundStop(owner)
      rollbackNewlyArmed(
        'Stop could not be started. Resume when ready, or edit or remove the queued message.',
      )
      throw error
    }
  }

  // Role-save cancellation has already committed the delegation decision.
  // The same Run still needs its output frozen and a durable terminal state.
  stopSpecialist(target: ActiveExecution, alreadyCancelled: boolean): ConversationPatch {
    const beforeStop = this.core.conversations.findRun(target.run.id)
    const alreadyCompleted =
      !beforeStop ||
      beforeStop.status === 'completed' ||
      beforeStop.status === 'failed' ||
      beforeStop.status === 'interrupted' ||
      (beforeStop.dispatchPhase === 'ended' && beforeStop.nativeOutcome === 'completed')
    if (alreadyCompleted) {
      const patch = this.core.conversations.metadataPatch(target.run.sessionId)
      return patch
    }
    let streamSaved = true
    try {
      streamSaved = target.lastArchiver
        ? target.lastArchiver.freezeForeground()
        : (target.streamBuffer?.dispose() ?? true)
    } finally {
      target.streamBuffer = undefined
      target.cancelledByUser = true
      target.abortController.abort(createRunStopAbortReason('user_stop'))
    }
    if (!alreadyCancelled)
      this.core.delegations.cancelDelegationsForStop(target.run.sessionId, {
        scope: 'specialist',
        runId: target.run.id,
      })
    const current = this.core.conversations.findRun(target.run.id)
    if (current && ['starting', 'running', 'recovering'].includes(current.status)) {
      const outputFailure = target.lastArchiver?.outputFailure
      const patch = !streamSaved
        ? this.core.conversations.failRun(
            current.id,
            outputFailure?.kind ?? 'protocol_error',
            outputFailure?.message ??
              'The specialist stopped, but its latest output could not be saved.',
            true,
            { userStopped: true },
          )
        : this.core.conversations.failRun(current.id, 'user_stopped', 'Stopped by the user.', true)
      this.core.publish(patch)
      return patch
    }
    const patch = this.core.conversations.metadataPatch(target.run.sessionId)
    this.core.publish(patch)
    return patch
  }

  stop(input: ConversationStopInput): RpcResult<ConversationPatch> {
    if (this.core.disposed) return this.core.shuttingDown()
    try {
      if (input.background) {
        return this.stopBackground(input.sessionId, input.background, input.dispatchQueuedInput)
      }
      // Targeted single-specialist independent Stop for parallel read-only fan-out runs:
      // aborts ONLY that specialist without interrupting sibling specialists or pausing the session.
      if (input.runId) {
        const target = this.core.activeExecutions.getByRunId(input.runId)
        if (
          target &&
          target.run.sessionId === input.sessionId &&
          ((target.run.delegationId && target.run.roleId !== LEAD_ROLE_ID) ||
            (target.run.fanoutBatchId && target.run.turnWriteAccess === 'read_only'))
        ) {
          return { ok: true, value: this.stopSpecialist(target, false) }
        }
        // Targeted stop with an explicit runId MUST NEVER fall through to full-session stop-all!
        const savedTarget = this.core.conversations.findRun(input.runId)
        if (!savedTarget || savedTarget.sessionId !== input.sessionId) {
          return {
            ok: false,
            error: {
              code: 'CONFLICT',
              message: 'The target run does not belong to this session.',
            },
          }
        }
        if (
          savedTarget.status === 'completed' ||
          savedTarget.status === 'failed' ||
          savedTarget.status === 'interrupted'
        ) {
          // Already-terminal targeted run: read-only idempotent receipt (never mutate delegations).
          const patch = this.core.conversations.metadataPatch(input.sessionId)
          return { ok: true, value: patch }
        }
        return {
          ok: false,
          error: {
            code: 'CONFLICT',
            message: 'The specified run cannot be stopped independently.',
          },
        }
      }
      this.core.bumpStopEpoch(input.sessionId)
      this.pauseSessionForStop(input.sessionId)
      this.core.sendAndSteer.cancelDirectFanout(input.sessionId)
      const executions = this.core.activeExecutions.forSession(input.sessionId)
      const execution = executions[0]
      // Abort any extra parallel fan-out siblings when doing a full session-wide Stop.
      for (const sibling of executions.slice(1)) {
        const beforeSiblingStop = this.core.conversations.findRun(sibling.run.id)
        if (
          !beforeSiblingStop ||
          !['starting', 'running', 'recovering'].includes(beforeSiblingStop.status) ||
          (beforeSiblingStop.dispatchPhase === 'ended' &&
            beforeSiblingStop.nativeOutcome === 'completed')
        ) {
          continue
        }
        let siblingStreamSaved = true
        try {
          siblingStreamSaved = sibling.lastArchiver
            ? sibling.lastArchiver.freezeForeground()
            : (sibling.streamBuffer?.dispose() ?? true)
        } finally {
          sibling.streamBuffer = undefined
          sibling.cancelledByUser = true
          sibling.abortController.abort(createRunStopAbortReason('user_stop'))
        }
        const savedSibling = this.core.conversations.findRun(sibling.run.id)
        if (savedSibling && ['starting', 'running', 'recovering'].includes(savedSibling.status)) {
          try {
            const outputFailure = sibling.lastArchiver?.outputFailure
            this.core.publish(
              !siblingStreamSaved
                ? this.core.conversations.failRun(
                    savedSibling.id,
                    outputFailure?.kind ?? 'protocol_error',
                    outputFailure?.message ??
                      'The specialist stopped, but its latest output could not be saved.',
                    true,
                    { userStopped: true },
                  )
                : this.core.conversations.failRun(
                    savedSibling.id,
                    'user_stopped',
                    'Stopped by the user.',
                    true,
                  ),
            )
          } catch (error) {
            if (!(error instanceof RunOperationConflictError)) throw error
          }
        }
      }
      const continuation = this.core.preparingContinuations.get(input.sessionId)
      const preparingSend = [...this.core.preparingSends.values()].find(
        (entry) => entry.input.sessionId === input.sessionId,
      )
      if (execution) {
        const beforeStop = this.core.conversations.findRun(execution.run.id)
        const activeRunStatus = Boolean(
          beforeStop && ['starting', 'running', 'recovering'].includes(beforeStop.status),
        )
        // Option 1 intent boundary: if a verified native `completed` terminal already committed
        // BEFORE Stop arrived while this Run is still draining its own body, keep `completed`
        // and let it finish while pausing queue, collaboration, and follow-up `@all` routing.
        if (
          activeRunStatus &&
          beforeStop?.dispatchPhase === 'ended' &&
          beforeStop.nativeOutcome === 'completed'
        ) {
          this.core.delegations.cancelOnUserStop(input.sessionId)
          const patch = this.core.conversations.cancelPendingRoutedContinuation(input.sessionId)
          this.core.publish(patch)
          return { ok: true, value: patch }
        }
        // When `beforeStop` is already terminal (e.g., Primary completed and `@all` is preparing
        // its Secondary continuation), cancel only `continuationAbortController` when active so an
        // already-completed Primary with live background work is not disrupted.
        if (!activeRunStatus) {
          execution.cancelledByUser = true
          if (execution.continuationAbortController) {
            execution.continuationAbortController.abort(createRunStopAbortReason('user_stop'))
          } else {
            execution.abortController.abort(createRunStopAbortReason('user_stop'))
          }
          this.core.delegations.cancelOnUserStop(input.sessionId)
          const patch = this.core.conversations.cancelPendingRoutedContinuation(input.sessionId)
          this.core.publish(patch)
          return { ok: true, value: patch }
        }
        // Freeze foreground output synchronously so every Delta already accepted by Pact
        // crosses the durable checkpoint before the provider is interrupted; late post-Stop
        // display deltas are suppressed while terminal receipts still converge cleanly.
        let streamSaved = true
        try {
          streamSaved = execution.lastArchiver
            ? execution.lastArchiver.freezeForeground()
            : (execution.streamBuffer?.dispose() ?? true)
        } finally {
          execution.streamBuffer = undefined
          execution.cancelledByUser = true
          // Synchronously aborts every root-owned foreground interaction via its exact ioSignal
          // while preserving independent Codex sub-turn interactions on their background signal.
          execution.abortController.abort(createRunStopAbortReason('user_stop'))
        }
        this.core.delegations.cancelOnUserStop(input.sessionId)
        const current = this.core.conversations.findRun(execution.run.id)
        if (!streamSaved) {
          if (current && ['starting', 'running', 'recovering'].includes(current.status)) {
            const outputFailure = execution.lastArchiver?.outputFailure
            try {
              const failedPatch = this.core.conversations.failRun(
                current.id,
                outputFailure?.kind ?? 'protocol_error',
                outputFailure?.message ??
                  'The response stopped, but its latest output could not be saved.',
                true,
                { userStopped: true },
              )
              this.core.publish(failedPatch)
            } catch (error) {
              if (!(error instanceof RunOperationConflictError)) throw error
            }
          }
          return {
            ok: false,
            error: {
              code: 'INTERNAL',
              message: 'The response stopped, but its latest output could not be saved.',
            },
          }
        }
        let patch: ConversationPatch
        if (
          current &&
          ['starting', 'running', 'recovering'].includes(current.status) &&
          !(current.dispatchPhase === 'ended' && current.nativeOutcome === 'completed')
        ) {
          try {
            patch = this.core.conversations.failRun(
              current.id,
              'user_stopped',
              'Stopped by the user.',
              true,
            )
          } catch (error) {
            if (!(error instanceof RunOperationConflictError)) throw error
            patch = this.core.conversations.cancelPendingRoutedContinuation(input.sessionId)
          }
        } else {
          patch = this.core.conversations.cancelPendingRoutedContinuation(input.sessionId)
        }
        this.core.publish(patch)
        return { ok: true, value: patch }
      }
      if (continuation) continuation.controller.abort()
      if (preparingSend) preparingSend.controller.abort()
      this.core.routingOpenInputs.get(input.sessionId)?.abort()
      if (
        this.core.conversations
          .nativeContexts(input.sessionId)
          .some(
            (context) =>
              context.continuationState === 'responding' ||
              context.continuationState === 'waiting_user',
          )
      )
        return {
          ok: false,
          error: {
            code: 'CONFLICT',
            message: 'Pact has no foreground Stop handle for this native task; it was not stopped.',
          },
        }
      this.core.delegations.cancelOnUserStop(input.sessionId)
      const patch = this.core.conversations.cancelPendingRoutedContinuation(input.sessionId)
      this.core.publish(patch)
      return { ok: true, value: patch }
    } catch (error) {
      return {
        ok: false,
        error: {
          code: error instanceof RunOperationConflictError ? 'CONFLICT' : 'INTERNAL',
          message: error instanceof Error ? error.message : 'The Run could not be stopped.',
        },
      }
    }
  }

  resolveReturnedInput(input: ConversationReturnedInputActionInput): RpcResult<ConversationPatch> {
    if (this.core.disposed) return this.core.shuttingDown()
    if (this.core.gate.nativeQuitSealed()) return this.core.quitPrepared()
    try {
      if (this.core.gate.hasSessionOperation(input.sessionId))
        throw new RunOperationConflictError(
          'Input recovery is unavailable while this Session is working.',
        )
      const expectedGeneration =
        input.action === 'claim'
          ? (input.expectedGeneration ??
            this.core.conversations.rebuildInputRecovery(input.sessionId)?.bindingGeneration ??
            1)
          : undefined
      const patch =
        input.action === 'claim'
          ? this.core.conversations.claimReturnedInput(
              input.sessionId,
              input.operationId,
              expectedGeneration!,
              input.expectedCommentsRevision ?? -1,
            )
          : this.core.conversations.discardReturnedInput(input.sessionId, input.operationId)
      this.core.publish(patch)
      return { ok: true, value: patch }
    } catch (error) {
      return this.core.sendFailure(error)
    }
  }

  scheduleSteerReceiptCheck(
    page: Extract<ConversationPage, { scope: 'messages' }>,
    input: Extract<ConversationGetInput, { scope: 'messages' }>,
  ): void {
    if (
      !this.core.interestedSessionIds.has(page.sessionId) ||
      this.core.disposed ||
      this.core.gate.nativeQuitSealed()
    )
      return
    const intent =
      input.includeHistoricalSource && input.aroundMessageId ? input.aroundMessageId : 'latest'
    const previous = this.core.steerReceiptChecks.get(page.sessionId)
    if (previous && (intent === 'latest' || previous === intent)) return
    const target = page.messages.find((item) => item.message.id === input.aroundMessageId)?.message
      .runId
    const candidates = target
      ? page.runs.filter((run) => run.id === target)
      : page.runs.toReversed()
    const run = candidates.find(
      (entry) =>
        (entry.agentId === 'codex' || entry.agentId === 'agy') &&
        entry.nativeSessionId &&
        entry.nativeTurnId &&
        !entry.forkSourceRunId &&
        !this.core.nativeObservations.has(entry.id) &&
        this.core.conversations.unresolvedSteerInputs(entry.id).length > 0,
    )
    if (!run) return
    // The page RPC never waits for native I/O. Record dedup synchronously upon probe completion
    // inside inspectPreviousRun before startNativeCheck cleanup notifies presence listeners.
    void this.inspectPreviousRun(run, 'steer_receipts', { receiptIntent: intent }).catch(
      () => undefined,
    )
  }

  private async probeSteerInputs(
    run: AgentRun,
    adapter: AgentAdapter,
    controller: AbortController,
  ): Promise<void> {
    if (
      (run.agentId !== 'codex' && run.agentId !== 'agy') ||
      run.forkSourceRunId ||
      !run.nativeSessionId ||
      !run.nativeTurnId ||
      !adapter.beginNativeInputsCheck ||
      this.core.nativeObservations.has(run.id)
    )
      return
    const ids = this.core.conversations
      .unresolvedSteerInputs(run.id)
      .flatMap((entry) => (entry.inputId ? [entry.inputId] : []))
    if (!ids.length) return
    const proof = {
      runId: run.id,
      sessionId: run.sessionId,
      nativeSessionId: run.nativeSessionId,
      nativeTurnId: run.nativeTurnId,
      bindingGeneration: run.bindingGeneration ?? 1,
      executorId: run.executorId,
    }
    const runSession = this.core.sessions.find(run.sessionId)!
    const runProject = this.core.projects.find(runSession.projectId)!
    const effectiveCwd = this.core.resolveSessionWorkspaceRoot(runSession, runProject).effectiveCwd
    await this.runNativeCheck(
      controller,
      (checkContext, checkSignal) =>
        adapter.beginNativeInputsCheck!(
          {
            ...proof,
            requestId: run.id,
            agentId: run.agentId,
            cwd: effectiveCwd,
            model: run.model,
            effort: run.effort,
            unresolvedInputIds: ids,
            recordConsumption: (id) => {
              if (this.core.disposed || checkSignal.aborted || !ids.includes(id)) return
              this.core.publish(this.core.conversations.recordQueuedSteerConsumption(proof, id))
            },
          },
          checkSignal,
          checkContext,
        ),
      true,
    )
    if (!controller.signal.aborted && !this.core.disposed) {
      let runs = this.core.probedSteerReceiptRuns.get(run.sessionId)
      if (!runs) {
        if (this.core.probedSteerReceiptRuns.size >= 64) {
          const oldest = this.core.probedSteerReceiptRuns.keys().next().value
          if (oldest !== undefined) this.core.probedSteerReceiptRuns.delete(oldest)
        }
        runs = new Set()
        this.core.probedSteerReceiptRuns.set(run.sessionId, runs)
      }
      if (runs.size >= 16) {
        const oldestRun = runs.values().next().value
        if (oldestRun !== undefined) runs.delete(oldestRun)
      }
      runs.add(run.id)
    }
  }

  private admitSilentNativeCheck(
    sessionId: string,
    agentId: RuntimeAgentId,
    key: string,
  ):
    | { readonly kind: 'existing'; readonly task: Promise<RpcResult<ConversationPatch>> }
    | { readonly kind: 'denied' }
    | { readonly kind: 'admitted'; readonly reservation: AdapterSlotReservation } {
    const MAX_CONCURRENT_SILENT_NATIVE_CHECKS = 2
    const MAX_PHYSICAL_NATIVE_CHECKS = 8
    const adapterKey = `${sessionId}:${agentId}`
    if (
      this.explicitPreemptingAll > 0 ||
      (this.explicitPreemptingAdapters.get(adapterKey) ?? 0) > 0
    ) {
      return { kind: 'denied' }
    }
    const adapterPrefix = `${adapterKey}:`
    for (const [existingKey, existingOwner] of this.core.nativeChecks.entries()) {
      if (existingKey === adapterKey || existingKey.startsWith(adapterPrefix)) {
        return existingKey === key &&
          !existingOwner.controller.signal.aborted &&
          existingOwner.phase !== 'cleanup_unconfirmed'
          ? { kind: 'existing', task: existingOwner.task }
          : { kind: 'denied' }
      }
    }
    const activeSilentCount = [...this.core.nativeChecks.values()].filter(
      (owner) =>
        owner.silent && !owner.controller.signal.aborted && owner.phase !== 'cleanup_unconfirmed',
    ).length
    if (
      this.core.nativeChecks.size >= MAX_PHYSICAL_NATIVE_CHECKS ||
      activeSilentCount >= MAX_CONCURRENT_SILENT_NATIVE_CHECKS ||
      this.core.gate.hasSessionOperation(sessionId, {
        includeBackground: true,
        allowUnresolvedArchive: true,
        delegationScope: 'in_flight_only',
      }) ||
      this.core.gate.availableSlots('background_read_only') <= 0
    ) {
      return { kind: 'denied' }
    }
    const reservation = this.core.tryReserveAdapterSlot(adapterKey, {
      admissionClass: 'background_read_only',
    })
    if (!reservation) return { kind: 'denied' }
    return { kind: 'admitted', reservation }
  }

  private preemptSilentChecksForExplicit(
    sessionId: string,
    adapterKey: string,
    timeoutMs: number,
    continueCheck: (remainingMs: number) => Promise<RpcResult<ConversationPatch>>,
  ): Promise<RpcResult<ConversationPatch>> | undefined {
    const adapterPrefix = `${adapterKey}:`
    const needsCapacityPreemption =
      this.core.gate.operationCount() >= MAX_AGENT_OPERATIONS ||
      this.core.pinnedAdapterSlotCount() >= MAX_ADAPTER_SLOTS
    const sameAdapterPeers: Array<Promise<unknown>> = []
    const otherPeers: Array<Promise<unknown>> = []
    const silentControllers: AbortController[] = []
    for (const [existingKey, owner] of this.core.nativeChecks.entries()) {
      if (!owner.silent) continue
      if (existingKey === adapterKey || existingKey.startsWith(adapterPrefix)) {
        sameAdapterPeers.push(owner.physicalCompletion)
        silentControllers.push(owner.controller)
      } else if (needsCapacityPreemption) {
        otherPeers.push(owner.physicalCompletion)
        silentControllers.push(owner.controller)
      }
    }
    if (silentControllers.length === 0) return undefined
    this.pendingSilentCheckSessions.delete(sessionId)
    const deadlineAt = Date.now() + Math.max(0, timeoutMs)
    this.explicitPreemptingAdapters.set(
      adapterKey,
      (this.explicitPreemptingAdapters.get(adapterKey) ?? 0) + 1,
    )
    if (needsCapacityPreemption) this.explicitPreemptingAll += 1
    for (const controller of silentControllers) controller.abort()
    const unconfirmedResult: RpcResult<ConversationPatch> = {
      ok: false,
      error: {
        code: 'NATIVE_CONTEXT_RECOVERY_REQUIRED',
        message: 'Native state could not be confirmed. No task was reexecuted.',
      },
    }
    return (async () => {
      let nextTask: Promise<RpcResult<ConversationPatch>> | undefined
      try {
        const cleaned = await waitForSilentPreemption(
          sameAdapterPeers,
          otherPeers,
          () =>
            !needsCapacityPreemption ||
            (this.core.gate.operationCount() < MAX_AGENT_OPERATIONS &&
              this.core.pinnedAdapterSlotCount() < MAX_ADAPTER_SLOTS),
          deadlineAt - Date.now(),
          needsCapacityPreemption
            ? (wake) => {
                this.explicitCapacityWaiters.add(wake)
                return () => this.explicitCapacityWaiters.delete(wake)
              }
            : undefined,
        )
        if (this.core.disposed) return this.core.shuttingDown()
        const remainingAfterMs = deadlineAt - Date.now()
        if (!cleaned || remainingAfterMs <= 0) return unconfirmedResult
        nextTask = continueCheck(remainingAfterMs)
      } finally {
        const remainingFence = (this.explicitPreemptingAdapters.get(adapterKey) ?? 1) - 1
        if (remainingFence <= 0) this.explicitPreemptingAdapters.delete(adapterKey)
        else this.explicitPreemptingAdapters.set(adapterKey, remainingFence)
        if (needsCapacityPreemption) {
          this.explicitPreemptingAll = Math.max(0, this.explicitPreemptingAll - 1)
        }
        if (!nextTask && this.pendingSilentCheckSessions.size > 0) {
          this.scheduleDrainPendingSilentChecks()
        }
      }
      return nextTask
    })()
  }

  inspectPreviousRun(
    run: AgentRun,
    mode: PreviousRunCheckMode = 'explicit',
    options?: {
      readonly receiptIntent?: string | undefined
      readonly timeoutMs?: number | undefined
      readonly onPhysicalCompletion?: (() => void) | undefined
      readonly reservation?: AdapterSlotReservation | undefined
      readonly preempted?: boolean | undefined
    },
  ): Promise<RpcResult<ConversationPatch>> {
    const isSilent = mode !== 'explicit'
    const receiptsOnly = mode === 'steer_receipts'
    const isSilentRecovery = mode === 'silent_recovery'
    const receiptIntent = options?.receiptIntent
    const adapterKey = `${run.sessionId}:${run.agentId}`
    const key = `${adapterKey}:${run.id}`
    const timeoutMs =
      options?.timeoutMs ??
      (isSilentRecovery ? COLD_SILENT_PROBE_TIMEOUT_MS : DELIVERY_RECONCILIATION_TIMEOUT_MS)
    const releasePreReserved = (): void => {
      options?.reservation?.release()
    }
    if (mode === 'explicit' && !options?.preempted) {
      const preemptedTask = this.preemptSilentChecksForExplicit(
        run.sessionId,
        adapterKey,
        timeoutMs,
        (remainingMs) =>
          this.inspectPreviousRun(run, 'explicit', {
            ...(options?.receiptIntent ? { receiptIntent: options.receiptIntent } : {}),
            ...(options?.onPhysicalCompletion
              ? { onPhysicalCompletion: options.onPhysicalCompletion }
              : {}),
            timeoutMs: remainingMs,
            preempted: true,
          }),
      )
      if (preemptedTask) {
        releasePreReserved()
        return preemptedTask
      }
    }
    const pending = this.core.nativeChecks.get(key)
    if (pending) {
      releasePreReserved()
      return pending.task
    }
    if (mode === 'explicit') {
      this.coldNegativeCache.delete(run.id)
    } else if (isSilentRecovery) {
      const cached = this.getColdNegativeCacheEntry(run.id)
      if (cached) {
        releasePreReserved()
        recordDiagnostic({
          operation: 'native_check',
          phase: 'dropped',
          level: 'debug',
          scope: 'run',
          sessionId: run.sessionId,
          runId: run.id,
          agentId: run.agentId,
          ...(run.delegationId ? { delegationId: run.delegationId } : {}),
          ...(run.roleSlug ? { roleSlug: run.roleSlug } : {}),
          nativeCheckOutcome: 'negative_cached',
        })
        return Promise.resolve({
          ok: false,
          error: {
            code: 'NATIVE_CONTEXT_RECOVERY_REQUIRED',
            message: 'The previous native result was recently unconfirmed. No task was reexecuted.',
          },
        })
      }
    }
    if (!run.nativeSessionId) {
      releasePreReserved()
      return Promise.resolve({
        ok: false,
        error: {
          code: 'CONFLICT',
          message:
            'The previous task has no confirmed native identity. The current binding was not changed.',
        },
      })
    }
    let reservation: AdapterSlotReservation | undefined = options?.reservation
    if (isSilent) {
      if (!reservation) {
        const admission = this.admitSilentNativeCheck(run.sessionId, run.agentId, key)
        if (admission.kind === 'existing') return admission.task
        if (admission.kind === 'denied') {
          if (isSilentRecovery && this.core.interestedSessionIds.has(run.sessionId)) {
            setBoundedMapEntry(this.pendingSilentCheckSessions, 64, run.sessionId, Date.now())
          }
          return Promise.resolve(this.core.capacityFailure())
        }
        reservation = admission.reservation
      }
    } else if (
      this.core.gate.hasSessionOperation(run.sessionId, {
        includeBackground: false,
        allowUnresolvedArchive: true,
        delegationScope: 'in_flight_only',
      }) ||
      this.core.gate.operationCount() >= MAX_AGENT_OPERATIONS
    ) {
      releasePreReserved()
      return Promise.resolve(this.core.capacityFailure())
    }
    const controller = new AbortController()
    const startedAt = Date.now()
    let timedOut = false
    let diagnosticRecorded = false
    const recordColdDiagnostic = (
      phase: 'completed' | 'timeout' | 'failed' | 'interrupted',
      outcome: 'ended' | 'running' | 'missing' | 'no_evidence' | 'timeout' | 'error' | 'preempted',
    ): void => {
      if (!isSilentRecovery || diagnosticRecorded) return
      diagnosticRecorded = true
      recordDiagnostic({
        operation: 'native_check',
        phase,
        level: 'info',
        scope: 'run',
        sessionId: run.sessionId,
        runId: run.id,
        agentId: run.agentId,
        ...(run.delegationId ? { delegationId: run.delegationId } : {}),
        ...(run.roleSlug ? { roleSlug: run.roleSlug } : {}),
        durationMs: Math.max(0, Date.now() - startedAt),
        nativeCheckOutcome: outcome,
      })
    }
    try {
      return this.startNativeCheck(
        key,
        controller,
        async () => {
          try {
            const session = this.core.sessions.find(run.sessionId),
              project = session && this.core.projects.find(session.projectId)
            if (!session || !project) throw new Error('The project is unavailable.')
            const effectiveCwd = this.core.resolveSessionWorkspaceRoot(
              session,
              project,
            ).effectiveCwd
            const executable = await this.core.runtimePreparation.findRecoveryExecutable(
              run.agentId,
              controller.signal,
            )
            if (!executable) throw new Error('The native executable is unavailable.')
            const adapter = await this.core.adapterFor(
              run.sessionId,
              run.agentId,
              executable,
              controller.signal,
              effectiveCwd,
              (acquired) => {
                const owner = this.core.nativeChecks.get(key)
                if (owner?.controller !== controller || controller.signal.aborted)
                  throw new RunOperationConflictError('The native check is no longer current.')
                owner.adapter = acquired
                this.core.archiveAndQuit.nativeMetadataChanged()
              },
              undefined,
              reservation,
            )
            try {
              await this.probeSteerInputs(run, adapter, controller)
            } catch (error) {
              if (receiptsOnly || controller.signal.aborted) throw error
              // An unavailable input receipt must not suppress independent root inspection.
            }
            if (receiptsOnly) {
              if (
                receiptIntent &&
                !controller.signal.aborted &&
                !this.core.disposed &&
                this.core.interestedSessionIds.has(run.sessionId)
              ) {
                this.core.steerReceiptChecks.set(run.sessionId, receiptIntent)
              }
              return { ok: true, value: this.core.conversations.metadataPatch(run.sessionId) }
            }
            const generation = run.bindingGeneration ?? 1
            const evidence = await this.runNativeCheck(
              controller,
              (checkContext, checkSignal) => {
                if (!adapter.beginNativeStatusCheck)
                  throw new Error('The runtime cannot own a native check.')
                return adapter.beginNativeStatusCheck(
                  {
                    sessionId: run.sessionId,
                    agentId: run.agentId,
                    runId: run.id,
                    requestId: run.id,
                    nativeSessionId: run.nativeSessionId!,
                    bindingGeneration: generation,
                    ...(run.nativeTurnId ? { nativeTurnId: run.nativeTurnId } : {}),
                    nativeInputIds: this.core.conversations.nativeInputIdsForRun(run.id),
                    planSource: this.core.conversations.workflowPlanSourceExpected(run.id),
                    ...(this.core.conversations.needsWorkflowPlanRecovery(run.id) ||
                    this.core.conversations.workflowPlanRecoveryState(run.id)?.recoveryRequired ||
                    this.core.conversations.workflowOpenPlanPublishIntents(run.id).length > 0
                      ? { inspectMissingPlan: true }
                      : {}),
                    planCheckpoint: this.core.conversations.workflowPlanCheckpoint(
                      run.id,
                      run.nativeSessionId!,
                    ),
                    ...(run.executorId ? { executorId: run.executorId } : {}),
                    ...buildClaudeConfirmedTerminal(run, run.nativeSessionId!, generation),
                    cwd: effectiveCwd,
                    model: run.model,
                    effort: run.effort,
                  },
                  checkSignal,
                  checkContext,
                )
              },
              false,
              timeoutMs,
            )
            const archiveTail = this.core.nativeObservations.get(run.id)?.archiver.archiveTail
            if (archiveTail) await archiveTail
            if (!evidence || this.core.disposed || controller.signal.aborted) {
              throw new Error('The previous native result could not be checked.')
            }
            this.core.executor.flushRunOutput(run)
            this.core.publish(this.core.conversations.recordNativeEvidence(evidence, 'retry'))
            if ('output' in evidence && evidence.output)
              this.core.publish(
                await this.core.conversations.recordNativeOutputComplete(
                  run.id,
                  evidence.output,
                  controller.signal,
                ),
              )
            if (evidence.kind === 'ended') {
              this.core.publish(this.core.conversations.settleKnownNativeEnding(run.id))
              const hasSettledOutput =
                this.core.conversations.hasCompleteResponse(run.id) ||
                this.core.conversations.hasCompleteBackgroundReport(run.id)
              if (isSilentRecovery && evidence.outcome === 'completed' && !hasSettledOutput) {
                this.setColdNegativeCacheEntry(run.sessionId, run.id, 'no_evidence')
              } else {
                this.coldNegativeCache.delete(run.id)
              }
              if (
                evidence.outcome === 'completed' &&
                evidence.output?.completeness === 'complete' &&
                evidence.identity.nativeTurnId
              )
                this.core.executor.reconcileOwnedCompletedCollaboration(run.id, {
                  nativeTurnId: evidence.identity.nativeTurnId,
                  source: evidence.source,
                  ...(evidence.identity.executorId
                    ? { executorId: evidence.identity.executorId }
                    : {}),
                })
              recordColdDiagnostic('completed', 'ended')
              return { ok: true, value: this.core.conversations.contextPatch(run.sessionId) }
            }
            if (isSilentRecovery) {
              const outcome =
                evidence.kind === 'missing' || evidence.kind === 'running'
                  ? evidence.kind
                  : 'no_evidence'
              if (outcome !== 'running') {
                this.setColdNegativeCacheEntry(run.sessionId, run.id, 'no_evidence')
              }
              recordColdDiagnostic('completed', outcome)
            }
            return {
              ok: false,
              error: {
                code: 'CONFLICT',
                message:
                  'The previous native result was not confirmed. The current binding was not changed.',
              },
            }
          } catch {
            if (isSilentRecovery) {
              if (timedOut) {
                this.setColdNegativeCacheEntry(run.sessionId, run.id, 'error')
                recordColdDiagnostic('timeout', 'timeout')
              } else if (controller.signal.aborted || this.core.disposed) {
                recordColdDiagnostic('interrupted', 'preempted')
              } else {
                this.setColdNegativeCacheEntry(run.sessionId, run.id, 'error')
                recordColdDiagnostic('failed', 'error')
              }
            }
            return {
              ok: false,
              error: {
                code: 'CONFLICT',
                message:
                  'The previous native result could not be checked. The current binding was not changed.',
              },
            }
          }
        },
        receiptsOnly
          ? { receiptSessionId: run.sessionId, silent: true, releaseSlot: reservation?.release }
          : isSilentRecovery
            ? {
                targetRunId: run.id,
                silent: true,
                releaseSlot: reservation?.release,
                onLogicalTimeout: () => {
                  timedOut = true
                  this.setColdNegativeCacheEntry(run.sessionId, run.id, 'error')
                  recordColdDiagnostic('timeout', 'timeout')
                },
                onPhysicalCompletion: () => {
                  if (!controller.signal.aborted) {
                    setBoundedMapEntry(
                      this.chainedSilentCheckKeys,
                      64,
                      this.silentCandidateKey(run.sessionId, run.agentId, run.roleId, run.id),
                      Date.now(),
                    )
                    if (!timedOut) options?.onPhysicalCompletion?.()
                    this.scheduleSessionLoadNativeChecksForSession(run.sessionId, true)
                  }
                },
              }
            : {},
      )
    } catch (syncError) {
      reservation?.release()
      throw syncError
    }
  }

  /**
   * Cancels in-flight silent background native checks (for one session when `sessionId` is given,
   * or across all sessions when omitted) so interactive operations never wait or hit `AGENT_CAPACITY`.
   */
  cancelSilentNativeChecks(sessionId?: string): void {
    if (sessionId) {
      this.pendingSilentCheckSessions.delete(sessionId)
    } else {
      this.pendingSilentCheckSessions.clear()
    }
    const prefix = sessionId ? `${sessionId}:` : undefined
    for (const [key, owner] of this.core.nativeChecks.entries()) {
      if (owner.silent && (!prefix || key.startsWith(prefix))) {
        owner.controller.abort()
      }
    }
  }

  private pendingSilentCheckDrainScheduled = false

  scheduleDrainPendingSilentChecks(): void {
    for (const wake of Array.from(this.explicitCapacityWaiters)) wake()
    if (
      this.pendingSilentCheckDrainScheduled ||
      this.pendingSilentCheckSessions.size === 0 ||
      this.core.disposed ||
      this.core.gate.nativeQuitSealed()
    ) {
      return
    }
    this.pendingSilentCheckDrainScheduled = true
    queueMicrotask(() => {
      this.pendingSilentCheckDrainScheduled = false
      this.drainPendingSilentChecks()
    })
  }

  private drainPendingSilentChecks(): void {
    for (const wake of Array.from(this.explicitCapacityWaiters)) wake()
    if (this.core.disposed || this.core.gate.nativeQuitSealed()) {
      this.pendingSilentCheckSessions.clear()
      return
    }
    if (this.explicitPreemptingAll > 0) return
    for (const pendingSessionId of Array.from(this.pendingSilentCheckSessions.keys())) {
      if (!this.core.interestedSessionIds.has(pendingSessionId)) {
        this.pendingSilentCheckSessions.delete(pendingSessionId)
        continue
      }
      if (
        this.core.gate.hasSessionOperation(pendingSessionId, {
          includeBackground: true,
          allowUnresolvedArchive: true,
          delegationScope: 'in_flight_only',
        })
      ) {
        continue
      }
      this.pendingSilentCheckSessions.delete(pendingSessionId)
      // Continue the current load round (`skipChained = true`) so already-attempted `no_evidence`
      // candidates never loop while capacity-deferred or newly-reloaded candidates still run.
      this.scheduleSessionLoadNativeChecksForSession(pendingSessionId, true)
    }
  }

  /** Preempts silent background checks across sessions whenever logical or physical capacity is tight. */
  preemptSilentNativeChecksForCapacity(): void {
    if (
      this.core.gate.operationCount() >= MAX_AGENT_OPERATIONS ||
      this.core.pinnedAdapterSlotCount() >= MAX_ADAPTER_SLOTS
    ) {
      this.cancelSilentNativeChecks()
    }
  }

  /**
   * Event-driven, single-flight silent read-only check with short foreground wait.
   * Reserves capacity for interactive operations, serializes per `(sessionId, agentId)` Adapter,
   * never flips `continuationState` to `checking`, and never escalates to Rebuild.
   */
  scheduleSilentNativeCheck(
    sessionId: string,
    agentId: RuntimeAgentId,
    expectedRunId?: string,
    expectedRoleId?: string,
    foregroundWaitMs = 2_000,
    onCompleted?: () => void,
  ): Promise<RpcResult<ConversationPatch>> | undefined {
    if (this.core.disposed || this.core.gate.nativeQuitSealed()) return undefined
    const context = this.core.conversations.nativeContext(sessionId, agentId, expectedRoleId)
    if (!context?.nativeSessionId) return undefined
    const resolvedRoleId = expectedRoleId ?? context.roleId
    const adapterKey = `${sessionId}:${agentId}`
    const key =
      resolvedRoleId && resolvedRoleId !== LEAD_ROLE_ID
        ? `${adapterKey}:${resolvedRoleId}`
        : adapterKey
    const admission = this.admitSilentNativeCheck(sessionId, agentId, key)
    if (admission.kind === 'existing') return admission.task
    if (admission.kind === 'denied') {
      if (this.core.interestedSessionIds.has(sessionId)) {
        setBoundedMapEntry(this.pendingSilentCheckSessions, 64, sessionId, Date.now())
      }
      return undefined
    }
    const targetRunId = expectedRunId ?? context.lastRunId
    let task: Promise<RpcResult<ConversationPatch>>
    try {
      task = this.checkNativeBinding(sessionId, agentId, targetRunId, undefined, resolvedRoleId, {
        silent: true,
        timeoutMs: foregroundWaitMs,
        onPhysicalCompletion: onCompleted,
        reservation: admission.reservation,
      })
    } catch {
      admission.reservation.release()
      return undefined
    }
    void task.catch(() => undefined)
    return task
  }

  private needsSilentRecovery(
    context: Pick<
      NativeAgentContext,
      'nativeSessionId' | 'state' | 'continuationState' | 'recoveryAction' | 'lastRunId'
    >,
    run: AgentRun | undefined,
  ): boolean {
    if (
      !context.nativeSessionId ||
      context.state === 'missing' ||
      context.recoveryAction === 'rebuild' ||
      !context.lastRunId ||
      !run ||
      run.id !== context.lastRunId ||
      run.forkSourceRunId ||
      this.core.nativeObservations.has(run.id)
    ) {
      return false
    }
    if (
      context.continuationState === 'recovery_required' &&
      !run.nativeOutcome &&
      run.failureKind !== 'user_stopped' &&
      !this.core.conversations.hasCommittedUserStop(run.id) &&
      (run.nativeEffectsReason === 'pact_restarted' ||
        ['accepted', 'possibly_sent'].includes(run.dispatchPhase ?? ''))
    ) {
      return true
    }
    // Also recover a confirmed completed native run whose >16 KiB output sealing was aborted
    // before settleKnownNativeEnding or crashed after terminal metadata commit.
    return (
      (run.status === 'interrupted' || run.status === 'completed') &&
      run.dispatchPhase === 'ended' &&
      run.nativeOutcome === 'completed' &&
      run.failureKind !== 'user_stopped' &&
      !this.core.conversations.hasCommittedUserStop(run.id) &&
      !this.core.conversations.hasCompleteResponse(run.id) &&
      !this.core.conversations.hasCompleteBackgroundReport(run.id) &&
      !this.core.conversations.workflowPlanSettled(run.id) &&
      !this.core.conversations.hasOutputUnavailable(run.id)
    )
  }

  private locallyConvergeEndedRun(run: AgentRun, logColdConvergence = false): void {
    try {
      this.core.publish(this.core.conversations.settleKnownNativeEnding(run.id))
      if (run.nativeTurnId && this.core.conversations.hasCompleteResponse(run.id)) {
        this.core.executor.reconcileOwnedCompletedCollaboration(run.id, {
          nativeTurnId: run.nativeTurnId,
          source: 'stored_terminal',
          ...(run.executorId ? { executorId: run.executorId } : {}),
        })
      }
      if (logColdConvergence) {
        recordDiagnostic({
          operation: 'native_check',
          phase: 'completed',
          level: 'info',
          scope: 'run',
          sessionId: run.sessionId,
          runId: run.id,
          agentId: run.agentId,
          ...(run.delegationId ? { delegationId: run.delegationId } : {}),
          ...(run.roleSlug ? { roleSlug: run.roleSlug } : {}),
          nativeCheckOutcome: 'local_converged',
        })
      }
    } catch {
      // Best-effort local convergence; leave untouched if SQLite is transiently unavailable.
    }
  }

  private scheduleSessionLoadNativeChecksForSession(sessionId: string, skipChained: boolean): void {
    if (
      !this.core.interestedSessionIds.has(sessionId) ||
      this.core.disposed ||
      this.core.gate.nativeQuitSealed() ||
      this.core.gate.hasSessionOperation(sessionId, {
        includeBackground: true,
        allowUnresolvedArchive: true,
        delegationScope: 'in_flight_only',
      })
    ) {
      return
    }
    if (!skipChained) {
      this.coldProbesThisLoad.delete(sessionId)
      this.coldLoadCandidateIds.delete(sessionId)
      const prefix = `${sessionId}:`
      for (const existingKey of this.chainedSilentCheckKeys.keys()) {
        if (existingKey.startsWith(prefix)) this.chainedSilentCheckKeys.delete(existingKey)
      }
    }
    type Candidate = {
      readonly agentId: RuntimeAgentId
      readonly roleId: string | undefined
      readonly runId: string
      readonly candidateKey: string
    }
    const byAdapter = new Map<string, Candidate[]>()
    for (const context of this.core.conversations.nativeContexts(sessionId)) {
      const run = context.lastRunId ? this.core.conversations.findRun(context.lastRunId) : undefined
      // Locally converge runs whose confirmed complete output was already sealed durably before
      // a crash or projection error prevented settleKnownNativeEnding — no new probe needed.
      if (
        run &&
        run.id === context.lastRunId &&
        !run.forkSourceRunId &&
        !this.core.nativeObservations.has(run.id) &&
        run.status === 'interrupted' &&
        run.dispatchPhase === 'ended' &&
        run.nativeOutcome === 'completed' &&
        run.failureKind !== 'user_stopped' &&
        !this.core.conversations.hasCommittedUserStop(run.id) &&
        (this.core.conversations.hasCompleteResponse(run.id) ||
          this.core.conversations.hasCompleteBackgroundReport(run.id))
      ) {
        this.locallyConvergeEndedRun(run)
        continue
      }
      if (!this.needsSilentRecovery(context, run) || !run) continue
      const candidateKey = this.silentCandidateKey(
        sessionId,
        context.agentId,
        context.roleId,
        run.id,
      )
      if (skipChained && this.chainedSilentCheckKeys.has(candidateKey)) continue
      const adapterKey = `${sessionId}:${context.agentId}`
      const list = byAdapter.get(adapterKey) ?? []
      list.push({ agentId: context.agentId, roleId: context.roleId, runId: run.id, candidateKey })
      byAdapter.set(adapterKey, list)
    }
    for (const group of byAdapter.values()) {
      group.sort((left, right) => {
        const leftTimedOut = this.timedOutSilentCheckKeys.has(left.candidateKey) ? 1 : 0
        const rightTimedOut = this.timedOutSilentCheckKeys.has(right.candidateKey) ? 1 : 0
        if (leftTimedOut !== rightTimedOut) return leftTimedOut - rightTimedOut
        const leftLead = (left.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID ? 0 : 1
        const rightLead = (right.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID ? 0 : 1
        return leftLead - rightLead
      })
      const nextCandidate = group[0]
      if (!nextCandidate) continue
      void this.scheduleSilentNativeCheck(
        sessionId,
        nextCandidate.agentId,
        nextCandidate.runId,
        nextCandidate.roleId,
        2_000,
      )
    }

    let coldProbesUsed = this.coldProbesThisLoad.get(sessionId) ?? 0
    const coldScheduledAdapters = new Set<string>(byAdapter.keys())
    const snapshotIds = this.coldLoadCandidateIds.get(sessionId)
    const coldCandidates = snapshotIds
      ? snapshotIds
          .map((id) => this.core.conversations.findRun(id))
          .filter((r): r is AgentRun => Boolean(r))
      : (() => {
          const rows = this.core.conversations.listSilentColdRecoveryCandidates(
            sessionId,
            MAX_COLD_SILENT_SCAN_PER_LOAD,
          )
          setBoundedMapEntry(
            this.coldLoadCandidateIds,
            64,
            sessionId,
            rows.map((r) => r.id),
          )
          return rows
        })()
    const probeCandidates: AgentRun[] = []
    for (const coldRun of coldCandidates) {
      if (
        !coldRun.nativeSessionId ||
        coldRun.forkSourceRunId ||
        coldRun.controlDisposition === 'abandoned' ||
        this.core.nativeObservations.has(coldRun.id) ||
        coldRun.failureKind === 'user_stopped' ||
        this.core.conversations.hasCommittedUserStop(coldRun.id)
      )
        continue
      const hasCompleteOutput =
        this.core.conversations.hasCompleteResponse(coldRun.id) ||
        this.core.conversations.hasCompleteBackgroundReport(coldRun.id)
      if (
        coldRun.status === 'interrupted' &&
        coldRun.dispatchPhase === 'ended' &&
        coldRun.nativeOutcome === 'completed' &&
        hasCompleteOutput
      ) {
        this.locallyConvergeEndedRun(coldRun, true)
        continue
      }
      if (
        hasCompleteOutput ||
        this.core.conversations.workflowPlanSettled(coldRun.id) ||
        this.core.conversations.hasOutputUnavailable(coldRun.id)
      )
        continue
      probeCandidates.push(coldRun)
    }
    for (const coldRun of probeCandidates) {
      if (coldProbesUsed >= MAX_COLD_SILENT_PROBES_PER_LOAD) break
      const candidateKey = this.silentCandidateKey(
        sessionId,
        coldRun.agentId,
        coldRun.roleId,
        coldRun.id,
      )
      if (skipChained && this.chainedSilentCheckKeys.has(candidateKey)) continue
      if (this.getColdNegativeCacheEntry(coldRun.id)) continue
      const adapterKey = `${sessionId}:${coldRun.agentId}`
      if (coldScheduledAdapters.has(adapterKey)) continue
      const probeKey = `${adapterKey}:${coldRun.id}`
      const admission = this.admitSilentNativeCheck(sessionId, coldRun.agentId, probeKey)
      if (admission.kind === 'existing') {
        coldScheduledAdapters.add(adapterKey)
        continue
      }
      if (admission.kind === 'denied') {
        if (this.core.interestedSessionIds.has(sessionId)) {
          setBoundedMapEntry(this.pendingSilentCheckSessions, 64, sessionId, Date.now())
        }
        continue
      }
      coldScheduledAdapters.add(adapterKey)
      coldProbesUsed += 1
      setBoundedMapEntry(this.coldProbesThisLoad, 64, sessionId, coldProbesUsed)
      try {
        void this.inspectPreviousRun(coldRun, 'silent_recovery', {
          timeoutMs: COLD_SILENT_PROBE_TIMEOUT_MS,
          reservation: admission.reservation,
        }).catch(() => undefined)
      } catch {
        admission.reservation.release()
      }
    }
  }

  scheduleSessionLoadNativeChecks(page: Extract<ConversationPage, { scope: 'messages' }>): void {
    this.scheduleSessionLoadNativeChecksForSession(page.sessionId, false)
  }

  checkNativeBinding(
    sessionId: string,
    agentId: RuntimeAgentId,
    expectedRunId?: string,
    background?: { runId: string; owner?: NativeObservation | undefined },
    expectedRoleId?: string,
    options?: {
      readonly silent?: boolean | undefined
      readonly timeoutMs?: number | undefined
      readonly onPhysicalCompletion?: (() => void) | undefined
      readonly reservation?: AdapterSlotReservation | undefined
      readonly preempted?: boolean | undefined
    },
  ): Promise<RpcResult<ConversationPatch>> {
    const reservation = options?.reservation
    const releaseSlot = reservation?.release
    try {
      return this.checkNativeBindingWithCleanup(
        sessionId,
        agentId,
        expectedRunId,
        background,
        expectedRoleId,
        options,
      )
    } catch (syncError) {
      releaseSlot?.()
      throw syncError
    }
  }

  private checkNativeBindingWithCleanup(
    sessionId: string,
    agentId: RuntimeAgentId,
    expectedRunId?: string,
    background?: { runId: string; owner?: NativeObservation | undefined },
    expectedRoleId?: string,
    options?: {
      readonly silent?: boolean | undefined
      readonly timeoutMs?: number | undefined
      readonly onPhysicalCompletion?: (() => void) | undefined
      readonly reservation?: AdapterSlotReservation | undefined
      readonly preempted?: boolean | undefined
    },
  ): Promise<RpcResult<ConversationPatch>> {
    const reservation = options?.reservation
    const releaseSlot = reservation?.release
    const silent = options?.silent === true
    const timeoutMs = options?.timeoutMs ?? DELIVERY_RECONCILIATION_TIMEOUT_MS
    const explicitRun = expectedRunId ? this.core.conversations.findRun(expectedRunId) : undefined
    const coldTarget =
      explicitRun?.rolePersistence === 'ephemeral_cold'
        ? explicitRun
        : !explicitRun
          ? (() => {
              const candidate = this.core.conversations.unacknowledgedNativeRun(sessionId)
              return candidate?.rolePersistence === 'ephemeral_cold' &&
                candidate.agentId === agentId
                ? candidate
                : undefined
            })()
          : undefined
    if (coldTarget) {
      releaseSlot?.()
      if (coldTarget.sessionId !== sessionId || coldTarget.agentId !== agentId) {
        return Promise.resolve({
          ok: false,
          error: {
            code: 'CONFLICT',
            message: 'This Check does not match its original execution.',
          },
        })
      }
      return this.inspectPreviousRun(coldTarget, 'explicit')
    }
    const checkedRoleId = expectedRoleId ?? explicitRun?.roleId
    const backgroundOwner = background?.owner
    const fork = this.core.conversations.forkOperation(sessionId)
    const forkBinding = this.core.conversations.nativeContext(sessionId, agentId, checkedRoleId)
    if (
      fork &&
      !this.core.conversations.latestAgentRun(sessionId, agentId, undefined, checkedRoleId) &&
      (!forkBinding || forkBinding.bindingGeneration === 1)
    ) {
      releaseSlot?.()
      return this.core.fork
        .forkSession({ action: 'check', sessionId, operationId: fork.id, agentId })
        .then((result) =>
          result.ok
            ? { ok: true, value: this.core.conversations.metadataPatch(sessionId) }
            : result,
        )
    }
    const adapterKey = `${sessionId}:${agentId}`
    const key =
      checkedRoleId && checkedRoleId !== LEAD_ROLE_ID
        ? `${adapterKey}:${checkedRoleId}`
        : adapterKey
    if (!silent && !options?.preempted) {
      const preemptedTask = this.preemptSilentChecksForExplicit(
        sessionId,
        adapterKey,
        timeoutMs,
        (remainingMs) =>
          this.checkNativeBinding(sessionId, agentId, expectedRunId, background, expectedRoleId, {
            ...options,
            silent: false,
            timeoutMs: remainingMs,
            preempted: true,
          }),
      )
      if (preemptedTask) {
        releaseSlot?.()
        return preemptedTask
      }
      this.preemptSilentNativeChecksForCapacity()
    }
    const pending = this.core.nativeChecks.get(key)
    if (pending) {
      releaseSlot?.()
      return pending.targetRunId === expectedRunId
        ? pending.task
        : Promise.resolve({
            ok: false,
            error: { code: 'CONFLICT', message: 'A different native execution is being checked.' },
          })
    }
    if (
      this.core.gate.hasSessionOperation(sessionId, {
        includeBackground: false,
        allowUnresolvedArchive: true,
        delegationScope: 'in_flight_only',
      }) ||
      backgroundOwner?.backgroundStop
    ) {
      releaseSlot?.()
      return Promise.resolve(this.core.capacityFailure())
    }
    if (this.core.gate.operationCount() >= MAX_AGENT_OPERATIONS) {
      releaseSlot?.()
      return Promise.resolve(this.core.capacityFailure())
    }
    const controller = new AbortController()
    let markLogicalTimeout: (() => void) | undefined
    let timedOut = false
    let chainRunId: string | undefined = expectedRunId
    let chainRoleId: string | undefined = checkedRoleId
    return this.startNativeCheck(
      key,
      controller,
      async () => {
        const context = this.core.conversations.nativeContext(sessionId, agentId, checkedRoleId)
        const resolvedRoleId = checkedRoleId ?? context?.roleId
        chainRoleId = resolvedRoleId
        const candidate = context?.lastRunId
          ? this.core.conversations.findRun(context.lastRunId)
          : this.core.conversations.latestAgentRun(sessionId, agentId, undefined, resolvedRoleId)
        const run =
          candidate?.bindingGeneration === context?.bindingGeneration &&
          candidate?.nativeSessionId === context?.nativeSessionId
            ? candidate
            : undefined
        if (run) chainRunId = run.id
        if (expectedRunId && run?.id !== expectedRunId)
          return {
            ok: false,
            error: {
              code: 'CONFLICT',
              message: 'The native plan source is no longer the current execution.',
            },
          }
        if (!context)
          return {
            ok: false,
            error: {
              code: 'CONFLICT',
              message:
                'No native identity was confirmed. You can create a replacement without reexecuting the task.',
            },
          }
        const generation = context.bindingGeneration ?? 1
        const sameBindingTarget = (): boolean => {
          const current = this.core.conversations.nativeContext(sessionId, agentId, resolvedRoleId)
          const latest = this.core.conversations.latestAgentRun(
            sessionId,
            agentId,
            undefined,
            resolvedRoleId,
          )
          return (
            !this.core.disposed &&
            this.core.nativeChecks.get(key)?.controller === controller &&
            current?.bindingGeneration === generation &&
            current.nativeSessionId === context.nativeSessionId &&
            current.lastRunId === context.lastRunId &&
            (!run || latest?.id === run.id) &&
            (!run ||
              context.lastRunId !== run.id ||
              this.core.conversations.isCurrentBackgroundCursor(run.id))
          )
        }
        const currentTarget = (): boolean =>
          !timedOut && !controller.signal.aborted && sameBindingTarget()
        const restoreContinuationState: NativeContinuationState =
          !context.continuationState || context.continuationState === 'checking'
            ? 'ready'
            : context.continuationState
        const restoreContinuationReason = context.recoveryReason
        let markedChecking = false
        const restoreCheckingIfOwned = (reason?: string): void => {
          if (!markedChecking || !sameBindingTarget()) return
          const latestCtx = this.core.conversations.nativeContext(
            sessionId,
            agentId,
            resolvedRoleId,
          )
          markedChecking = false
          if (!latestCtx || latestCtx.continuationState !== 'checking') return
          this.core.publish(
            this.core.conversations.setContinuation(
              sessionId,
              agentId,
              restoreContinuationState,
              reason ?? restoreContinuationReason,
              generation,
              undefined,
              resolvedRoleId,
            ),
          )
        }
        const changedTarget: RpcResult<ConversationPatch> = {
          ok: false,
          error: {
            code: 'CONFLICT',
            message: 'The native Check target changed. The current binding was not changed.',
          },
        }
        markLogicalTimeout = () => {
          const stillCurrent = currentTarget()
          timedOut = true
          if (silent && run) {
            const candidateKey = this.silentCandidateKey(sessionId, agentId, resolvedRoleId, run.id)
            setBoundedMapEntry(this.timedOutSilentCheckKeys, 64, candidateKey, Date.now())
            setBoundedMapEntry(this.chainedSilentCheckKeys, 64, candidateKey, Date.now())
          }
          if (!stillCurrent || silent) return
          // Timeout only ends waiting — never escalate to Rebuild or fabricate settlement.
          const message =
            'Native state check timed out. Cleanup remains pending. No task was reexecuted.'
          this.core.publish(
            this.core.conversations.setContinuation(
              sessionId,
              agentId,
              'ready',
              message,
              generation,
              undefined,
              resolvedRoleId,
            ),
          )
        }
        if (!currentTarget()) return changedTarget
        try {
          if (!silent) {
            const checkingPatch = this.core.conversations.setContinuation(
              sessionId,
              agentId,
              'checking',
              undefined,
              generation,
              undefined,
              resolvedRoleId,
            )
            markedChecking = true
            this.core.publish(checkingPatch)
          }
          const session = this.core.sessions.find(sessionId)
          const project = session && this.core.projects.find(session.projectId)
          if (!session || !project) throw new Error('The Session project is unavailable.')
          const effectiveCwd = this.core.resolveSessionWorkspaceRoot(session, project).effectiveCwd
          let adapter = backgroundOwner?.adapter
          if (adapter) {
            const owner = this.core.nativeChecks.get(key)
            if (owner?.controller !== controller)
              throw new RunOperationConflictError('The native check is no longer current.')
            owner.adapter = adapter
            releaseSlot?.()
          } else {
            const executable = await this.core.runtimePreparation.findRecoveryExecutable(
              agentId,
              controller.signal,
            )
            if (executable === undefined)
              throw new AgentExecutionError(
                'runtime_incompatible',
                'The native executable is unavailable. Restore the executable, then Retry.',
                false,
              )
            adapter = await this.core.adapterFor(
              sessionId,
              agentId,
              executable,
              controller.signal,
              effectiveCwd,
              (acquired) => {
                const owner = this.core.nativeChecks.get(key)
                if (owner?.controller !== controller || controller.signal.aborted)
                  throw new RunOperationConflictError('The native check is no longer current.')
                owner.adapter = acquired
                this.core.archiveAndQuit.nativeMetadataChanged()
              },
              undefined,
              reservation,
            )
          }
          if (run && !(silent && this.core.probedSteerReceiptRuns.get(sessionId)?.has(run.id))) {
            try {
              await this.probeSteerInputs(run, adapter, controller)
            } catch (error) {
              if (controller.signal.aborted) throw error
              // Receipt availability cannot change the separately checked root outcome.
            }
          }
          let deferredTitleObservation:
            | { readonly nativeSessionId: string; readonly logicalTitle?: string | undefined }
            | undefined
          const observeCheckedTitle = (nativeSessionId: string, logicalTitle?: string): void => {
            if (!nativeSessionId || nativeSessionId.length > 1024) return
            deferredTitleObservation = {
              nativeSessionId,
              ...(logicalTitle
                ? { logicalTitle: safeNativePermissionText(logicalTitle, 240) }
                : {}),
            }
          }
          const commitDeferredTitleObservation = (): void => {
            const titleCandidate = deferredTitleObservation
            deferredTitleObservation = undefined
            if (!titleCandidate) return
            const current = this.core.conversations.nativeContext(
              sessionId,
              agentId,
              resolvedRoleId,
            )
            if (
              !currentTarget() ||
              this.core.adapters.get(adapterKey)?.adapter !== adapter ||
              current?.nativeSessionId !== titleCandidate.nativeSessionId ||
              current.bindingGeneration !== generation
            )
              return
            if (titleCandidate.logicalTitle) {
              if (!run || !this.core.conversations.ownsNativeControl(run.id)) return
              try {
                this.core.publish(
                  this.core.conversations.applyEvent(sessionId, run.id, {
                    agentId,
                    type: 'session.title.updated',
                    title: titleCandidate.logicalTitle,
                  }),
                )
              } catch {
                return
              }
            }
            this.core.interactions.observeNativeTitle(
              sessionId,
              adapter,
              titleCandidate.nativeSessionId,
              generation,
            )
          }
          if (!run) {
            return {
              ok: false,
              error: {
                code: 'CONFLICT',
                message: 'There is no current native execution to check.',
              },
            }
          }
          const targetNativeSessionId = context.nativeSessionId
          if (!targetNativeSessionId) {
            throw new Error('There is no native session binding to check yet.')
          }
          const checkedRoleConfig = resolveSessionRoleConfig(
            session.settings,
            agentId,
            run?.roleId ?? context.roleId,
            { allowLegacyFallback: true },
          )
          const evidence = await this.runNativeCheck(
            controller,
            (checkContext, checkSignal) => {
              if (!adapter.beginNativeStatusCheck)
                throw new AgentExecutionError(
                  'runtime_incompatible',
                  'The runtime cannot provide a safe native check. Update the runtime, then Retry.',
                  false,
                )
              return adapter.beginNativeStatusCheck(
                {
                  sessionId,
                  agentId,
                  requestId: run?.id ?? sessionId,
                  ...(run ? { runId: run.id } : {}),
                  nativeSessionId: targetNativeSessionId,
                  ...(run?.nativeTurnId ? { nativeTurnId: run.nativeTurnId } : {}),
                  ...(run
                    ? {
                        nativeInputIds: this.core.conversations.nativeInputIdsForRun(run.id),
                        planSource: this.core.conversations.workflowPlanSourceExpected(run.id),
                        planCheckpoint: this.core.conversations.workflowPlanCheckpoint(
                          run.id,
                          targetNativeSessionId,
                        ),
                      }
                    : {}),
                  ...(run &&
                  (this.core.conversations.needsWorkflowPlanRecovery(run.id) ||
                    this.core.conversations.workflowPlanRecoveryState(run.id)?.recoveryRequired ||
                    this.core.conversations.workflowOpenPlanPublishIntents(run.id).length > 0)
                    ? { inspectMissingPlan: true }
                    : {}),
                  bindingGeneration: generation,
                  ...(run?.executorId ? { executorId: run.executorId } : {}),
                  ...buildClaudeConfirmedTerminal(run, targetNativeSessionId, generation),
                  cwd: effectiveCwd,
                  model: checkedRoleConfig.model,
                  effort: checkedRoleConfig.effort,
                  observeNativeTitle: observeCheckedTitle,
                },
                checkSignal,
                checkContext,
              )
            },
            false,
            timeoutMs,
          )
          if (!evidence || !currentTarget())
            throw new Error('The native check did not return evidence.')
          const archiveTail = run && this.core.nativeObservations.get(run.id)?.archiver.archiveTail
          if (archiveTail) await archiveTail
          if (!currentTarget()) return changedTarget
          if (run) this.core.executor.flushRunOutput(run)
          if (evidence.kind === 'missing') {
            const provenUnsent =
              !run ||
              ((run.dispatchPhase === 'not_sent' || run.dispatchPhase === 'rejected') &&
                !run.nativeTurnId &&
                !run.nativeOutcome)
            if (!provenUnsent) {
              // Storage miss on an already accepted/possibly_sent/ended run does NOT prove the
              // input was unsent: preserve original binding, generation, cursor, and historical
              // unknown, while clearing any temporary 'checking' state set by this check.
              restoreCheckingIfOwned('The native session could not be confirmed.')
              return {
                ok: false,
                error: {
                  code: 'NATIVE_CONTEXT_RECOVERY_REQUIRED',
                  message: 'The native session could not be confirmed. No task was reexecuted.',
                },
              }
            }
            this.core.publish(this.core.conversations.recordNativeEvidence(evidence, 'retry'))
            this.core.publish(
              this.core.conversations.invalidateMissingNativeContext({
                sessionId,
                agentId,
                roleId: resolvedRoleId,
                expectedGeneration: generation,
                expectedNativeSessionId: targetNativeSessionId,
                reason: 'The native session is unavailable.',
              }),
            )
            return { ok: true, value: this.core.conversations.contextPatch(sessionId) }
          }
          this.core.publish(this.core.conversations.recordNativeEvidence(evidence, 'retry'))
          if (run && 'output' in evidence && evidence.output) {
            const outputPatch = await this.core.conversations.recordNativeOutputComplete(
              run.id,
              evidence.output,
              controller.signal,
            )
            if (!currentTarget()) return changedTarget
            this.core.publish(outputPatch)
          }
          if (run && evidence.kind === 'ended') {
            this.core.publish(this.core.conversations.settleKnownNativeEnding(run.id))
            if (evidence.outcome === 'completed') {
              commitDeferredTitleObservation()
            }
            if (
              evidence.outcome === 'completed' &&
              evidence.output?.completeness === 'complete' &&
              evidence.identity.nativeTurnId
            )
              this.core.executor.reconcileOwnedCompletedCollaboration(run.id, {
                nativeTurnId: evidence.identity.nativeTurnId,
                source: evidence.source,
                ...(evidence.identity.executorId
                  ? { executorId: evidence.identity.executorId }
                  : {}),
              })
          }
          if (evidence.kind === 'no_evidence')
            return {
              ok: false,
              error: {
                code: 'NATIVE_CONTEXT_RECOVERY_REQUIRED',
                message: 'The native check did not confirm the Turn. No task was reexecuted.',
              },
            }
          if (background && evidence.kind === 'ended') {
            const checked = this.core.conversations.findRun(background.runId)
            const owned = checked && this.core.gate.ownedBackground(checked)
            if (
              checked &&
              this.core.gate.isCurrentBackground(checked) &&
              (checked.nativeEffectsState === 'pending' ||
                checked.nativeEffectsState === 'unknown') &&
              (owned?.backgroundStopUnconfirmed ||
                owned?.adapter.backgroundWork?.(checked.id, checked.executorId!) !== 'stoppable')
            ) {
              // The check confirmed a root ending, not the old work. Record an
              // explicit recovery choice without changing the effects evidence.
              this.core.publish(
                this.core.conversations.recordNativeEffects(
                  checked.id,
                  checked.nativeEffectsState,
                  'background_check_unconfirmed',
                ),
              )
            }
          }
          if (silent && run) {
            const candidateKey = this.silentCandidateKey(sessionId, agentId, resolvedRoleId, run.id)
            this.timedOutSilentCheckKeys.delete(candidateKey)
          }
          this.core.interactions.scheduleNativeTitleSync(sessionId)
          return { ok: true, value: this.core.conversations.contextPatch(sessionId) }
        } catch (error) {
          if (this.core.disposed) return this.core.shuttingDown()
          if (timedOut || !currentTarget()) return changedTarget
          if (silent) {
            return {
              ok: false,
              error: {
                code: 'NATIVE_CONTEXT_RECOVERY_REQUIRED',
                message:
                  'The native check did not provide reliable evidence. No task was reexecuted.',
              },
            }
          }
          const classified = classifyAgentError(error)
          if (
            classified.kind === 'authentication_required' ||
            classified.kind === 'runtime_incompatible' ||
            classified.kind === 'agent_process_crash'
          ) {
            this.core.runtimePreparation.invalidateAgentReadiness(agentId)
          }
          const patch = this.core.conversations.setContinuation(
            sessionId,
            agentId,
            'ready',
            safeNativePermissionText(
              `Native state check failed: ${error instanceof Error ? error.message : 'No reliable response.'}`,
              240,
            ),
            generation,
            {
              kind: classified.kind,
              message: safeNativePermissionText(
                error instanceof Error ? error.message : 'No reliable native response.',
                1024,
              ),
              action: 'none',
            },
            resolvedRoleId,
          )
          this.core.publish(patch)
          return {
            ok: false,
            error: {
              code: 'NATIVE_CONTEXT_RECOVERY_REQUIRED',
              message:
                'The native check did not provide reliable evidence. No task was reexecuted.',
            },
          }
        } finally {
          restoreCheckingIfOwned()
        }
      },
      {
        targetRunId: expectedRunId,
        silent,
        releaseSlot,
        onLogicalTimeout: () => markLogicalTimeout?.(),
        onPhysicalCompletion: () => {
          if (!controller.signal.aborted) {
            if (silent && chainRunId) {
              setBoundedMapEntry(
                this.chainedSilentCheckKeys,
                64,
                this.silentCandidateKey(sessionId, agentId, chainRoleId, chainRunId),
                Date.now(),
              )
            }
            if (!timedOut) options?.onPhysicalCompletion?.()
            if (silent) this.scheduleSessionLoadNativeChecksForSession(sessionId, true)
          }
        },
      },
    )
  }

  private startNativeCheck(
    key: string,
    controller: AbortController,
    operation: () => Promise<RpcResult<ConversationPatch>>,
    options: {
      receiptSessionId?: string
      onPhysicalCompletion?: () => void
      onLogicalTimeout?: () => void
      targetRunId?: string | undefined
      silent?: boolean | undefined
      releaseSlot?: (() => void) | undefined
    } = {},
  ): Promise<RpcResult<ConversationPatch>> {
    const physical = Promise.withResolvers<void>()
    const interruption = Promise.withResolvers<RpcResult<ConversationPatch>>()
    const aborted = (): void =>
      interruption.resolve({
        ok: false,
        error: {
          code: 'NATIVE_CONTEXT_RECOVERY_REQUIRED',
          message: 'Native state could not be confirmed. No task was reexecuted.',
        },
      })
    const owner: NonNullable<ReturnType<typeof this.core.nativeChecks.get>> = {
      controller,
      task: interruption.promise,
      physicalCompletion: physical.promise,
      physicalOperations: new Set(),
      logicalTimeout: () => {
        try {
          options.onLogicalTimeout?.()
        } catch {
          // A failed recovery projection cannot disable the check's deadline.
        } finally {
          aborted()
        }
      },
      phase: 'checking',
      ...(options.silent ? { silent: true } : {}),
      targetRunId: options.targetRunId,
      ...(options.receiptSessionId ? { receiptSessionId: options.receiptSessionId } : {}),
    }
    this.core.nativeChecks.set(key, owner)
    controller.signal.addEventListener('abort', aborted, { once: true })
    const work = Promise.resolve().then(() => {
      controller.signal.throwIfAborted()
      return operation()
    })
    owner.task = Promise.race([work, interruption.promise]).finally(() => {
      controller.signal.removeEventListener('abort', aborted)
      try {
        options.releaseSlot?.()
      } catch {
        // Best-effort reservation cleanup.
      }
      if (this.core.nativeChecks.get(key) === owner) {
        owner.phase = 'cleanup_unconfirmed'
        this.core.archiveAndQuit.nativeMetadataChanged()
      }
    })
    void owner.task.catch(() => undefined)
    void work
      .then(
        () => undefined,
        () => undefined,
      )
      .then(async () => {
        await Promise.all(owner.physicalOperations)
        try {
          options.releaseSlot?.()
        } catch {
          // Best-effort reservation cleanup.
        }
        if (this.core.nativeChecks.get(key) === owner) {
          owner.adapter = undefined
          this.core.nativeChecks.delete(key)
          physical.resolve()
          const postCleanupSteps: Array<() => void> = [
            () => this.core.archiveAndQuit.nativeMetadataChanged(),
            () => this.core.collaboration.schedulePendingRoutedContinuations(),
            () => options.onPhysicalCompletion?.(),
            () => {
              if (owner.receiptSessionId && !controller.signal.aborted) {
                this.scheduleSessionLoadNativeChecksForSession(owner.receiptSessionId, true)
              }
            },
            () => this.drainPendingSilentChecks(),
          ]
          for (const step of postCleanupSteps) {
            try {
              step()
            } catch {
              // Isolate each post-cleanup step so no error skips draining or chaining.
            }
          }
        }
        physical.resolve()
        return undefined
      })
      .catch(physical.reject)
    // A rejected cleanup stays owned; disposal reports the failure instead of releasing its slot.
    void physical.promise.catch(() => undefined)
    this.core.archiveAndQuit.nativeMetadataChanged()
    return owner.task
  }

  private async runNativeCheck<T>(
    controller: AbortController,
    begin: (
      context: AgentNativeCheckContext | undefined,
      signal: AbortSignal,
    ) => AgentNativeCheckOperation<T>,
    receiptStage = false,
    timeoutMs = DELIVERY_RECONCILIATION_TIMEOUT_MS,
  ): Promise<T> {
    const owner = [...this.core.nativeChecks.values()].find(
      (entry) => entry.controller === controller,
    )
    if (!owner || controller.signal.aborted)
      throw new Error('The native check is no longer current.')
    const child = new AbortController()
    const checkSignal = AbortSignal.any([controller.signal, child.signal])
    const interruption = Promise.withResolvers<never>(),
      ownerInterruption = Promise.withResolvers<never>()
    const interrupted = () => interruption.reject(new Error('The native check was interrupted.'))
    const ownerAborted = () =>
      ownerInterruption.reject(new Error('The native check owner was cancelled.'))
    checkSignal.addEventListener('abort', interrupted, { once: true })
    controller.signal.addEventListener('abort', ownerAborted, { once: true })
    // Both rejections are also observed while the result/physical branch is awaiting its peer.
    void interruption.promise.catch(() => undefined)
    void ownerInterruption.promise.catch(() => undefined)
    const timer = setTimeout(() => {
      try {
        if (!receiptStage) owner.logicalTimeout()
      } finally {
        child.abort()
      }
    }, timeoutMs)
    try {
      const operation = begin(undefined, checkSignal)
      owner.physicalOperations.add(operation.physicalCompletion)
      void operation.physicalCompletion.then(
        () => owner.physicalOperations.delete(operation.physicalCompletion),
        () => undefined,
      )
      try {
        const result = await Promise.race([
          operation.result.then(
            (value) => ({ ok: true as const, value }),
            (error) => ({ ok: false as const, error }),
          ),
          interruption.promise,
        ])
        // Serial stages cannot overlap a still-owned RPC, reader, encoder, or cleanup.
        await Promise.race([operation.physicalCompletion, interruption.promise])
        controller.signal.throwIfAborted()
        if (!result.ok) throw result.error
        return result.value
      } catch (error) {
        if (child.signal.aborted && !controller.signal.aborted)
          await Promise.race([operation.physicalCompletion, ownerInterruption.promise])
        throw error
      }
    } finally {
      clearTimeout(timer)
      checkSignal.removeEventListener('abort', interrupted)
      controller.signal.removeEventListener('abort', ownerAborted)
    }
  }

  recoverOccupiedNativeContext(
    input: RecoverOccupiedContextInput,
  ): Promise<RpcResult<ConversationPatch>> {
    return executeRecoverOccupiedNativeContext(this.core, this.activeOccupiedRecoveries, input)
  }
}
