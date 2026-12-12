import { randomUUID } from 'node:crypto'

import type {
  AgentRun,
  ConversationGetInput,
  ConversationPage,
  ConversationPatch,
  ConversationRetryInput,
  ConversationStopInput,
  NativeContextRebuildInput,
  RpcResult,
  RuntimeAgentId,
} from '@pact/contracts'
import type { ConversationRepository } from '@pact/persistence'

import {
  createRunStopAbortReason,
  type AgentAdapter,
  type AgentNativeCheckContext,
  type AgentNativeCheckOperation,
} from '@pact/agent-runtime'
import { LEAD_ROLE_ID, NATIVE_PERMISSION_REQUESTS } from '@pact/contracts'
import {
  HANDOFF_READ_DEADLINE_MS,
  HANDOFF_SAFETY_BYTES,
  HandoffTooLargeError,
  RunOperationConflictError,
} from '@pact/persistence'

import type { ConversationRuntimeCore } from '../conversation-runtime-core'
import type { ActiveNativeRebuild, NativeObservation } from '../conversation-types'

import { AgentExecutionError, classifyAgentError } from '../agent-execution-error'
import { isVerifiedAgyRebuildWitness } from '../agy/native-storage-client'
import {
  BACKGROUND_STOP_TIMEOUT_MS,
  DELIVERY_RECONCILIATION_TIMEOUT_MS,
  MAX_AGENT_OPERATIONS,
  resolveSessionRoleConfig,
} from '../conversation-types'
import { safeNativePermissionText } from '../native-permission-wait'

export class NativeRecoveryCoordinator {
  constructor(private readonly core: ConversationRuntimeCore) {}

  private pauseSessionForStop(
    sessionId: string,
    queueReason = 'The execution was stopped. Resume the queued message when ready.',
  ): void {
    if (this.core.conversations.receivedCollaborationInput(sessionId))
      this.core.publish(this.core.conversations.pauseConversationQueue(sessionId, queueReason))
    this.core.conversations.pauseCollaboration(sessionId, 'stopped')
    this.core.collaboration.abortPreparedWorkflow(sessionId)
  }

  clearBackgroundStop(owner: NativeObservation): void {
    if (!owner.backgroundStop) return
    clearTimeout(owner.backgroundStop.deadline)
    owner.backgroundStop.controller.abort()
    owner.backgroundStop = undefined
  }

  private stopBackground(
    sessionId: string,
    target: NonNullable<ConversationStopInput['background']>,
  ): RpcResult<ConversationPatch> {
    const { runId, executorId } = target
    const run = this.core.conversations.findRun(runId)
    const owner =
      run?.sessionId === sessionId &&
      run.bindingGeneration === target.bindingGeneration &&
      run.nativeSessionId === target.nativeSessionId &&
      run.executorId === executorId
        ? this.core.gate.ownedBackground(run)
        : undefined
    if (owner?.backgroundStop) return this.core.recoveryResult(sessionId)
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

    this.pauseSessionForStop(sessionId, '')
    this.core.delegations.cancelForRunStop(sessionId, runId)
    this.core.publish(this.core.conversations.cancelPendingRoutedContinuation(sessionId))
    const controller = new AbortController()
    const unconfirmed = (): void => {
      if (this.core.disposed || owner.backgroundStop?.controller !== controller) return
      this.clearBackgroundStop(owner)
      owner.backgroundStopUnconfirmed = true
      this.core.publish(this.core.conversations.metadataPatch(sessionId))
    }
    owner.backgroundStop = {
      controller,
      deadline: setTimeout(unconfirmed, BACKGROUND_STOP_TIMEOUT_MS),
    }
    const result = this.core.recoveryResult(sessionId)
    // The RPC acknowledges this request. Only the existing native effects owner
    // can confirm that work has ended and clear the stopping projection.
    void owner.adapter.stopBackgroundWork(runId, executorId, controller.signal).catch(unconfirmed)
    return result
  }

  stop(input: ConversationStopInput): RpcResult<ConversationPatch> {
    if (this.core.disposed) return this.core.shuttingDown()
    try {
      if (input.background) return this.stopBackground(input.sessionId, input.background)
      // Targeted single-specialist independent Stop for parallel read-only fan-out runs:
      // aborts ONLY that specialist without interrupting sibling specialists or pausing the session.
      if (input.runId) {
        const target = this.core.activeExecutions.getByRunId(input.runId)
        if (
          target &&
          target.run.sessionId === input.sessionId &&
          target.run.fanoutBatchId &&
          target.run.turnWriteAccess === 'read_only'
        ) {
          const beforeStop = this.core.conversations.findRun(target.run.id)
          const alreadyCompleted =
            !beforeStop ||
            beforeStop.status === 'completed' ||
            beforeStop.status === 'failed' ||
            beforeStop.status === 'interrupted' ||
            (beforeStop.dispatchPhase === 'ended' && beforeStop.nativeOutcome === 'completed')
          if (alreadyCompleted) {
            const patch = this.core.conversations.metadataPatch(input.sessionId)
            return { ok: true, value: patch }
          }
          let streamSaved = true
          try {
            streamSaved = target.lastArchiver
              ? target.lastArchiver.freezeForeground()
              : (target.streamBuffer?.dispose() ?? true)
          } finally {
            target.streamBuffer = undefined
            target.adapter = undefined
            target.cancelledByUser = true
            target.abortController.abort(createRunStopAbortReason('user_stop'))
          }
          this.core.delegations.cancelForRunStop(input.sessionId, target.run.id)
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
              : this.core.conversations.failRun(
                  current.id,
                  'user_stopped',
                  'Stopped by the user.',
                  true,
                )
            this.core.publish(patch)
            return { ok: true, value: patch }
          }
          const patch = this.core.conversations.metadataPatch(input.sessionId)
          this.core.publish(patch)
          return { ok: true, value: patch }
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
          sibling.adapter = undefined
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
          execution.adapter = undefined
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
            message:
              'Pact has no foreground Stop handle for this native task. Check its state or explicitly rebuild; it was not stopped.',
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

  async retry(input: ConversationRetryInput): Promise<RpcResult<ConversationPatch>> {
    if (this.core.disposed) return this.core.shuttingDown()
    if (this.core.gate.nativeQuitSealed()) return this.core.quitPrepared()
    const original = this.core.conversations.findRun(input.runId)
    if (original?.forkSourceRunId)
      return {
        ok: false,
        error: { code: 'CONFLICT', message: 'Inherited native actions are read-only.' },
      }
    const sessionId = input.sessionId ?? original?.sessionId
    const agentId = input.agentId ?? original?.agentId
    if (!sessionId || !agentId)
      return {
        ok: false,
        error: { code: 'VALIDATION', message: 'The native binding is unavailable.' },
      }
    if (
      (original && (original.sessionId !== sessionId || original.agentId !== agentId)) ||
      (!original && input.runId !== sessionId)
    )
      return {
        ok: false,
        error: { code: 'CONFLICT', message: 'This Check does not match its original execution.' },
      }
    if (original?.rolePersistence === 'ephemeral_cold') {
      return this.inspectPreviousRun(original)
    }
    const binding = this.core.conversations.nativeContext(sessionId, agentId, original?.roleId)
    const receiptCheck =
      original && this.core.nativeChecks.get(`${sessionId}:${agentId}:${original.id}`)
    if (receiptCheck?.receiptSessionId)
      return receiptCheck.physicalCompletion.then(() => this.retry(input))
    if (
      original &&
      (!binding ||
        original.bindingGeneration !== binding.bindingGeneration ||
        original.nativeSessionId !== binding.nativeSessionId ||
        !this.core.conversations.isCurrentBackgroundCursor(original.id))
    )
      return this.inspectPreviousRun(original)
    // The first cold Check may establish the root ending. Keep its exact owner
    // so that the result can expose recovery for still-unconfirmed work.
    const background = original
      ? { runId: original.id, owner: this.core.gate.ownedBackground(original) }
      : undefined
    return this.checkNativeBinding(sessionId, agentId, original?.id, background, original?.roleId)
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
    // The page RPC never waits for native I/O. A receipt publishes its own bounded resync.
    void this.inspectPreviousRun(run, true)
    if (this.core.nativeChecks.has(`${run.sessionId}:${run.agentId}:${run.id}`))
      this.core.steerReceiptChecks.set(page.sessionId, intent)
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
  }

  inspectPreviousRun(run: AgentRun, receiptsOnly = false): Promise<RpcResult<ConversationPatch>> {
    const key = `${run.sessionId}:${run.agentId}:${run.id}`
    const pending = this.core.nativeChecks.get(key)
    if (pending)
      return !receiptsOnly && pending.receiptSessionId
        ? pending.physicalCompletion.then(() => this.inspectPreviousRun(run))
        : pending.task
    if (!run.nativeSessionId)
      return Promise.resolve({
        ok: false,
        error: {
          code: 'CONFLICT',
          message:
            'The previous task has no confirmed native identity. The current binding was not changed.',
        },
      })
    if (
      this.core.gate.hasSessionOperation(run.sessionId, false, undefined, true) ||
      this.core.gate.operationCount() >= MAX_AGENT_OPERATIONS
    )
      return Promise.resolve(this.core.capacityFailure())
    const controller = new AbortController()
    return this.startNativeCheck(
      key,
      controller,
      async () => {
        try {
          const session = this.core.sessions.find(run.sessionId),
            project = session && this.core.projects.find(session.projectId)
          if (!session || !project) throw new Error('The project is unavailable.')
          const effectiveCwd = this.core.resolveSessionWorkspaceRoot(session, project).effectiveCwd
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
          )
          try {
            await this.probeSteerInputs(run, adapter, controller)
          } catch (error) {
            if (receiptsOnly || controller.signal.aborted) throw error
            // An unavailable input receipt must not suppress independent root inspection.
          }
          if (receiptsOnly)
            return { ok: true, value: this.core.conversations.metadataPatch(run.sessionId) }
          const evidence = await this.runNativeCheck(controller, (checkContext, checkSignal) => {
            if (!adapter.beginNativeStatusCheck)
              throw new Error('The runtime cannot own a native check.')
            return adapter.beginNativeStatusCheck(
              {
                sessionId: run.sessionId,
                agentId: run.agentId,
                runId: run.id,
                requestId: run.id,
                nativeSessionId: run.nativeSessionId!,
                bindingGeneration: run.bindingGeneration ?? 1,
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
                cwd: effectiveCwd,
                model: run.model,
                effort: run.effort,
              },
              checkSignal,
              checkContext,
            )
          })
          const archiveTail = this.core.nativeObservations.get(run.id)?.archiver.archiveTail
          if (archiveTail) await archiveTail
          if (!evidence || this.core.disposed || controller.signal.aborted)
            throw new Error('The previous native result could not be checked.')
          this.core.executor.flushRunOutput(run)
          this.core.publish(this.core.conversations.recordNativeEvidence(evidence))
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
          return evidence.kind === 'ended'
            ? { ok: true, value: this.core.conversations.contextPatch(run.sessionId) }
            : {
                ok: false,
                error: {
                  code: 'CONFLICT',
                  message:
                    'The previous native result was not confirmed. The current binding was not changed.',
                },
              }
        } catch {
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
      receiptsOnly ? { receiptSessionId: run.sessionId } : {},
    )
  }

  checkNativeBinding(
    sessionId: string,
    agentId: RuntimeAgentId,
    expectedRunId?: string,
    background?: { runId: string; owner?: NativeObservation | undefined },
    expectedRoleId?: string,
  ): Promise<RpcResult<ConversationPatch>> {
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
      if (coldTarget.sessionId !== sessionId || coldTarget.agentId !== agentId) {
        return Promise.resolve({
          ok: false,
          error: {
            code: 'CONFLICT',
            message: 'This Check does not match its original execution.',
          },
        })
      }
      return this.inspectPreviousRun(coldTarget)
    }
    const checkedRoleId = expectedRoleId ?? explicitRun?.roleId
    const backgroundOwner = background?.owner
    const fork = this.core.conversations.forkOperation(sessionId)
    const forkBinding = this.core.conversations.nativeContext(sessionId, agentId, checkedRoleId)
    if (
      fork &&
      !this.core.conversations.latestAgentRun(sessionId, agentId, undefined, checkedRoleId) &&
      (!forkBinding || forkBinding.bindingGeneration === 1)
    )
      return this.core.fork
        .forkSession({ action: 'check', sessionId, operationId: fork.id, agentId })
        .then((result) =>
          result.ok
            ? { ok: true, value: this.core.conversations.metadataPatch(sessionId) }
            : result,
        )
    const adapterKey = `${sessionId}:${agentId}`
    const key =
      checkedRoleId && checkedRoleId !== LEAD_ROLE_ID
        ? `${adapterKey}:${checkedRoleId}`
        : adapterKey
    const pending = this.core.nativeChecks.get(key)
    if (pending)
      return pending.targetRunId === expectedRunId
        ? pending.task
        : Promise.resolve({
            ok: false,
            error: { code: 'CONFLICT', message: 'A different native execution is being checked.' },
          })
    if (
      this.core.gate.hasSessionOperation(sessionId, false, undefined, true) ||
      backgroundOwner?.backgroundStop
    )
      return Promise.resolve(this.core.capacityFailure())
    if (this.core.gate.operationCount() >= MAX_AGENT_OPERATIONS)
      return Promise.resolve(this.core.capacityFailure())
    const controller = new AbortController()
    let markLogicalTimeout: (() => void) | undefined
    return this.startNativeCheck(
      key,
      controller,
      async () => {
        const context = this.core.conversations.nativeContext(sessionId, agentId, checkedRoleId)
        const resolvedRoleId = checkedRoleId ?? context?.roleId
        const candidate = context?.lastRunId
          ? this.core.conversations.findRun(context.lastRunId)
          : this.core.conversations.latestAgentRun(sessionId, agentId, undefined, resolvedRoleId)
        const run =
          candidate?.bindingGeneration === context?.bindingGeneration &&
          candidate?.nativeSessionId === context?.nativeSessionId
            ? candidate
            : undefined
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
        const currentTarget = (): boolean => {
          const current = this.core.conversations.nativeContext(sessionId, agentId, resolvedRoleId)
          return (
            !this.core.disposed &&
            !controller.signal.aborted &&
            this.core.nativeChecks.get(key)?.controller === controller &&
            current?.bindingGeneration === generation &&
            current.nativeSessionId === context.nativeSessionId &&
            current.lastRunId === context.lastRunId &&
            !this.core.conversations.pendingNativeRebuild(sessionId, agentId, resolvedRoleId) &&
            (!run ||
              context.lastRunId !== run.id ||
              this.core.conversations.isCurrentBackgroundCursor(run.id))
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
          if (!currentTarget()) return
          const message =
            'Native state check timed out. Cleanup remains pending. No task was reexecuted.'
          this.core.publish(
            this.core.conversations.setContinuation(
              sessionId,
              agentId,
              'recovery_required',
              message,
              generation,
              { kind: 'transient_transport', message, action: 'rebuild' },
              resolvedRoleId,
            ),
          )
        }
        if (!currentTarget()) return changedTarget
        this.core.publish(
          this.core.conversations.setContinuation(
            sessionId,
            agentId,
            'checking',
            undefined,
            generation,
            undefined,
            resolvedRoleId,
          ),
        )
        try {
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
            )
          }
          if (run) {
            try {
              await this.probeSteerInputs(run, adapter, controller)
            } catch (error) {
              if (controller.signal.aborted) throw error
              // Receipt availability cannot change the separately checked root outcome.
            }
          }
          const observeCheckedTitle = (nativeSessionId: string, logicalTitle?: string): void => {
            const current = this.core.conversations.nativeContext(
              sessionId,
              agentId,
              resolvedRoleId,
            )
            if (
              !currentTarget() ||
              this.core.adapters.get(adapterKey)?.adapter !== adapter ||
              current?.nativeSessionId !== nativeSessionId ||
              current.bindingGeneration !== generation
            )
              return
            if (logicalTitle) {
              // A late first title must follow the same save/priority guard as
              // terminal enrichment before its Native name can be decorated.
              if (!run || !this.core.conversations.ownsNativeControl(run.id)) return
              try {
                this.core.publish(
                  this.core.conversations.applyEvent(sessionId, run.id, {
                    agentId,
                    type: 'session.title.updated',
                    title: logicalTitle,
                  }),
                )
              } catch {
                return // Title I/O cannot turn a reliable Native check into a failure.
              }
            }
            this.core.interactions.observeNativeTitle(
              sessionId,
              adapter,
              nativeSessionId,
              generation,
            )
          }
          if (!run) {
            const initialized = this.core.conversations.confirmedNativeInitialization(
              sessionId,
              agentId,
              resolvedRoleId,
            )
            if (!initialized || !adapter.beginNativeStatusCheck)
              throw new Error('There is no confirmed current initialization to check.')
            const chunks = this.core.conversations.readNativeRebuildSource(initialized.rebuildId)
            const initializedRoleConfig = resolveSessionRoleConfig(
              session.settings,
              agentId,
              context?.roleId,
              { allowLegacyFallback: true },
            )
            const evidence = await this.runNativeCheck(controller, (checkContext, checkSignal) =>
              adapter.beginNativeStatusCheck!(
                {
                  target: 'initialized_binding',
                  resolveImage: (id, _signal) => this.core.resolveRebuildImage(sessionId, id),
                  sessionId,
                  agentId,
                  requestId: initialized.rebuildId,
                  nativeSessionId: initialized.nativeSessionId,
                  bindingGeneration: initialized.bindingGeneration,
                  cwd: effectiveCwd,
                  model: initializedRoleConfig.model,
                  effort: initializedRoleConfig.effort,
                  confirmedInitialization: {
                    rebuildId: initialized.rebuildId,
                    sourceHash: initialized.sourceHash,
                    ...(initialized.witness ? { witness: initialized.witness } : {}),
                  },
                  source: (async function* () {
                    yield* chunks
                  })(),
                  observeNativeTitle: observeCheckedTitle,
                },
                checkSignal,
                checkContext,
              ),
            )
            if (!evidence || !currentTarget())
              throw new Error('The initialized binding could not be checked.')
            this.core.publish(this.core.conversations.recordNativeEvidence(evidence))
            if (evidence.kind !== 'binding_ready')
              throw new Error('Native initialization readback did not confirm this binding.')
            this.core.interactions.scheduleNativeTitleSync(sessionId)
            return { ok: true, value: this.core.conversations.contextPatch(sessionId) }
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
          const evidence = await this.runNativeCheck(controller, (checkContext, checkSignal) => {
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
                ...(agentId === 'claude' &&
                run?.dispatchPhase === 'ended' &&
                run.controlDisposition !== 'abandoned' &&
                run.nativeSessionId === targetNativeSessionId &&
                run.bindingGeneration === generation &&
                run.nativeTurnId
                  ? {
                      confirmedTerminal: {
                        kind: 'ended' as const,
                        source: 'stored_terminal' as const,
                        identity: {
                          sessionId,
                          agentId,
                          requestId: run.id,
                          runId: run.id,
                          nativeSessionId: targetNativeSessionId,
                          nativeTurnId: run.nativeTurnId,
                          bindingGeneration: generation,
                          ...(run.executorId ? { executorId: run.executorId } : {}),
                        },
                        ...(run.nativeOutcome ? { outcome: run.nativeOutcome } : {}),
                      },
                    }
                  : {}),
                cwd: effectiveCwd,
                model: checkedRoleConfig.model,
                effort: checkedRoleConfig.effort,
                observeNativeTitle: observeCheckedTitle,
              },
              checkSignal,
              checkContext,
            )
          })
          if (!evidence || !currentTarget())
            throw new Error('The native check did not return evidence.')
          const archiveTail = run && this.core.nativeObservations.get(run.id)?.archiver.archiveTail
          if (archiveTail) await archiveTail
          if (!currentTarget()) return changedTarget
          if (run) this.core.executor.flushRunOutput(run)
          this.core.publish(this.core.conversations.recordNativeEvidence(evidence))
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
          if (evidence.kind === 'no_evidence' || evidence.kind === 'missing')
            return {
              ok: false,
              error: {
                code: 'NATIVE_CONTEXT_RECOVERY_REQUIRED',
                message:
                  evidence.kind === 'missing'
                    ? 'The native session is unavailable. Rebuild it to continue.'
                    : 'The native check did not confirm the Turn. You can retry or rebuild; no task was reexecuted.',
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
          this.core.interactions.scheduleNativeTitleSync(sessionId)
          return { ok: true, value: this.core.conversations.contextPatch(sessionId) }
        } catch (error) {
          if (this.core.disposed) return this.core.shuttingDown()
          if (!currentTarget()) return changedTarget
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
            'recovery_required',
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
              action: [
                'authentication_required',
                'quota_or_rate_limit',
                'permission_blocked',
                'runtime_incompatible',
              ].includes(classified.kind)
                ? 'retry'
                : 'rebuild',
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
        }
      },
      {
        targetRunId: expectedRunId,
        onLogicalTimeout: () => markLogicalTimeout?.(),
      },
    )
  }

  async rebuildNativeContext(
    input: NativeContextRebuildInput,
  ): Promise<RpcResult<ConversationPatch>> {
    if (this.core.disposed) return this.core.shuttingDown()
    if (this.core.gate.nativeQuitSealed()) return this.core.quitPrepared()
    if (input.intent === 'claim_input' || input.intent === 'discard_input') {
      try {
        if (!input.expectedRebuildId || this.core.gate.hasSessionOperation(input.sessionId))
          throw new RunOperationConflictError(
            'Input recovery is unavailable while this Session is working.',
          )
        const patch =
          input.intent === 'claim_input'
            ? this.core.conversations.claimReturnedInput(
                input.sessionId,
                input.expectedRebuildId,
                input.expectedGeneration ?? 0,
                input.expectedCommentsRevision ?? -1,
              )
            : this.core.conversations.discardReturnedInput(input.sessionId, input.expectedRebuildId)
        this.core.publish(patch)
        return { ok: true, value: patch }
      } catch (error) {
        return this.core.sendFailure(error)
      }
    }
    if (this.core.conversations.forkOperation(input.sessionId)?.ready === false)
      return {
        ok: false,
        error: {
          code: 'CONFLICT',
          message:
            'Confirm the original native fork candidates first. Rebuild cannot replace this fork.',
        },
      }
    const operationRoleId = input.clientOperationId
      ? this.core.conversations.nativeRebuildOperationRoleId(input.clientOperationId)
      : undefined
    const existingOperation = input.clientOperationId
      ? this.core.conversations.nativeRebuildOperation(input.clientOperationId)
      : undefined
    const explicitRun = input.expectedRunId
      ? this.core.conversations.findRun(input.expectedRunId)
      : undefined
    const unackRun =
      this.core.conversations.unacknowledgedNativeRun(input.sessionId, input.agentId) ??
      this.core.conversations.unsettledColdNativeRun(input.sessionId, input.agentId)
    // Only fall back to session-wide unacknowledged cold run when there is NO existing rebuild
    // receipt, NO explicit roleId, and expectedRunId was omitted (not explicit null).
    const coldRecoveryRun =
      explicitRun?.rolePersistence === 'ephemeral_cold'
        ? explicitRun
        : input.expectedRunId === undefined &&
            !existingOperation &&
            !input.roleId &&
            unackRun?.rolePersistence === 'ephemeral_cold' &&
            unackRun.agentId === input.agentId
          ? unackRun
          : undefined
    if (coldRecoveryRun) {
      if (
        coldRecoveryRun.sessionId !== input.sessionId ||
        coldRecoveryRun.agentId !== input.agentId ||
        (input.roleId && coldRecoveryRun.roleId && input.roleId !== coldRecoveryRun.roleId)
      ) {
        return {
          ok: false,
          error: {
            code: 'CONFLICT',
            message:
              'The session changed since this recovery card was shown. Review the refreshed card before continuing.',
          },
        }
      }
      if (input.intent === 'inspect') {
        return this.inspectPreviousRun(coldRecoveryRun)
      }
      if (
        this.core.gate.hasSessionOperation(
          input.sessionId,
          false,
          undefined,
          false,
          false,
          coldRecoveryRun.id,
        )
      ) {
        return {
          ok: false,
          error: {
            code: 'CONFLICT',
            message:
              'The current foreground task is still observed. Stop it or check its state first.',
          },
        }
      }
      try {
        const patch = this.core.conversations.abandonColdUnacknowledgedRun({
          sessionId: input.sessionId,
          runId: coldRecoveryRun.id,
          agentId: input.agentId,
          abandon: input.abandon === true,
        })
        this.core.publish(patch)
        this.core.delegations.reconcilePendingSessions()
        return { ok: true, value: patch }
      } catch (error) {
        return this.core.sendFailure(error)
      }
    }
    if (
      (input.roleId && explicitRun?.roleId && input.roleId !== explicitRun.roleId) ||
      (input.roleId && operationRoleId && input.roleId !== operationRoleId)
    ) {
      return {
        ok: false,
        error: {
          code: 'CONFLICT',
          message: 'The requested role does not match the recovery target.',
        },
      }
    }
    const targetRoleId = explicitRun?.roleId ?? operationRoleId ?? input.roleId
    if (input.intent === 'create' && input.clientOperationId && existingOperation) {
      try {
        this.core.conversations.verifyRebuildReceipt(
          input.clientOperationId,
          input.sessionId,
          input.agentId,
          input.expectedRunId,
          targetRoleId,
        )
        return this.core.recoveryResult(input.sessionId)
      } catch (error) {
        return this.core.sendFailure(error)
      }
    }
    const context = this.core.conversations.nativeContext(
      input.sessionId,
      input.agentId,
      targetRoleId,
    )
    const resolvedRoleId = targetRoleId ?? context?.roleId
    const currentOperation = this.core.conversations.lastNativeRebuild(
      input.sessionId,
      input.agentId,
      resolvedRoleId,
    )
    const currentOperationId =
      currentOperation && !['completed', 'superseded'].includes(currentOperation.stage)
        ? currentOperation.id
        : null
    if (
      (input.expectedNativeSessionId !== undefined &&
        context?.nativeSessionId !== input.expectedNativeSessionId) ||
      (input.expectedRunId !== undefined &&
        this.core.conversations.nativeRecoveryRun(input.sessionId, input.agentId, resolvedRoleId)
          ?.id !== (input.expectedRunId ?? undefined)) ||
      (input.expectedRebuildId !== undefined && currentOperationId !== input.expectedRebuildId)
    )
      return {
        ok: false,
        error: {
          code: 'CONFLICT',
          message:
            'The session changed since this recovery card was shown. Review the refreshed card before continuing.',
        },
      }

    const last = input.clientOperationId
      ? this.core.conversations.nativeRebuildOperation(input.clientOperationId)
      : this.core.conversations.lastNativeRebuild(input.sessionId, input.agentId, resolvedRoleId)
    if (input.intent === 'inspect') {
      if (input.clientOperationId) {
        try {
          this.core.conversations.verifyRebuildReceipt(
            input.clientOperationId,
            input.sessionId,
            input.agentId,
            input.expectedRunId,
            resolvedRoleId,
          )
          if (
            input.expectedGeneration !== undefined &&
            last?.oldGeneration !== input.expectedGeneration
          )
            throw new RunOperationConflictError(
              'The rebuild confirmation belongs to a different generation.',
            )
        } catch (error) {
          return this.core.sendFailure(error)
        }
      }
      if (last?.stage === 'completed') return this.core.recoveryResult(input.sessionId)
      // Checking an unacknowledged creation never invokes create/resume or a model.
      if (!last?.provisionalNativeSessionId)
        return {
          ok: false,
          error: {
            code: 'CONFLICT',
            message:
              'Native creation returned no identity. It cannot be confirmed by retrying creation. Create another only as a new explicit operation.',
          },
        }
      return this.checkNativeRebuild(input.sessionId, input.agentId, last, resolvedRoleId)
    }
    if (!input.clientOperationId)
      return {
        ok: false,
        error: { code: 'VALIDATION', message: 'Rebuild requires a confirmation identity.' },
      }
    if (
      this.core.nativeRebuilds.has(input.sessionId) ||
      this.core.preparingSends.size >= MAX_AGENT_OPERATIONS ||
      this.core.gate.operationCount() >= MAX_AGENT_OPERATIONS
    )
      return this.core.capacityFailure()
    if (this.core.permissions.size >= NATIVE_PERMISSION_REQUESTS)
      return {
        ok: false,
        error: {
          code: 'AGENT_CAPACITY',
          message:
            'All 8 native interaction slots are occupied. Rebuild was not started; no native request was cancelled.',
        },
      }
    if (this.core.gate.hasSessionOperation(input.sessionId))
      return {
        ok: false,
        error: {
          code: 'CONFLICT',
          message:
            'The current foreground task is still observed. Stop it or check its state first.',
        },
      }
    try {
      const patch = this.core.conversations.beginNativeRebuild({
        id: input.clientOperationId,
        sessionId: input.sessionId,
        agentId: input.agentId,
        ...(resolvedRoleId ? { roleId: resolvedRoleId } : {}),
        expectedGeneration: input.expectedGeneration ?? context?.bindingGeneration ?? 1,
        ...(input.expectedRunId !== undefined ? { expectedRunId: input.expectedRunId } : {}),
        abandon: input.abandon === true,
        ...(input.agentId === 'claude' ? { reservedNativeSessionId: randomUUID() } : {}),
      })
      this.core.publish(patch)
      this.startNativeRebuildOperation(
        input.sessionId,
        input.agentId,
        input.clientOperationId,
        this.core.conversations.nativeRebuildOperationRoleId(input.clientOperationId) ??
          resolvedRoleId,
      )
      return { ok: true, value: patch }
    } catch (error) {
      return this.core.sendFailure(error)
    }
  }

  startNativeRebuildOperation(
    sessionId: string,
    agentId: RuntimeAgentId,
    rebuildId: string,
    roleId?: string,
  ): void {
    const resolvedRoleId = roleId ?? this.core.conversations.nativeRebuildOperationRoleId(rebuildId)
    const rebuild: ActiveNativeRebuild = {
      agentId,
      ...(resolvedRoleId ? { roleId: resolvedRoleId } : {}),
      rebuildId,
      abortController: new AbortController(),
    }
    this.core.nativeRebuilds.set(sessionId, rebuild)
    this.core.workspaceChanges?.cancelUndoForNativeSession(sessionId)
    rebuild.completion = this.runNativeContextRebuild(sessionId, rebuild).finally(() => {
      if (this.core.nativeRebuilds.get(sessionId) === rebuild)
        this.core.nativeRebuilds.delete(sessionId)
      if (!this.core.disposed) this.core.publish(this.core.conversations.metadataPatch(sessionId))
    })
  }

  checkNativeRebuild(
    sessionId: string,
    agentId: RuntimeAgentId,
    operation: NonNullable<ReturnType<ConversationRepository['nativeRebuildOperation']>>,
    roleId?: string,
  ): Promise<RpcResult<ConversationPatch>> {
    const resolvedRoleId =
      roleId ?? this.core.conversations.nativeRebuildOperationRoleId(operation.id)
    const key = `${sessionId}:${agentId}:rebuild:${operation.id}`
    const pending = this.core.nativeChecks.get(key)
    if (pending) return pending.task
    if (this.core.gate.operationCount() >= MAX_AGENT_OPERATIONS)
      return Promise.resolve(this.core.capacityFailure())
    if (this.core.gate.hasSessionOperation(sessionId, false, undefined, true))
      return Promise.resolve(this.core.archiveBusy())
    const controller = new AbortController()
    const expectedNativeSessionId = this.core.conversations.nativeContext(
      sessionId,
      agentId,
      resolvedRoleId,
    )?.nativeSessionId
    return this.startNativeCheck(
      key,
      controller,
      async () => {
        try {
          this.core.conversations.verifyRebuildReceipt(
            operation.id,
            sessionId,
            agentId,
            undefined,
            resolvedRoleId,
          )
          const session = this.core.sessions.find(sessionId)
          const project = session && this.core.projects.find(session.projectId)
          if (!session || !project) throw new Error('The Session project is unavailable.')
          const effectiveCwd = this.core.resolveSessionWorkspaceRoot(session, project).effectiveCwd
          const executable = await this.core.runtimePreparation.findRecoveryExecutable(
            agentId,
            controller.signal,
          )
          if (!executable) throw new Error('The native executable is unavailable.')
          const adapter = await this.core.adapterFor(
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
          )
          const chunks = this.core.conversations.readNativeRebuildSource(operation.id)
          const rebuildCheckConfig = resolveSessionRoleConfig(
            session.settings,
            agentId,
            resolvedRoleId,
            { allowLegacyFallback: true },
          )

          const result = await this.runNativeCheck(controller, (checkContext, checkSignal) => {
            if (!adapter.beginNativeRebuildCheck)
              throw new Error('The runtime cannot own candidate inspection.')
            return adapter.beginNativeRebuildCheck(
              {
                rebuildId: operation.id,
                sessionId,
                resolveImage: (id, _signal) => this.core.resolveRebuildImage(sessionId, id),
                cwd: effectiveCwd,
                model: rebuildCheckConfig.model,
                effort: rebuildCheckConfig.effort,
                ...(operation.provisionalNativeSessionId
                  ? { nativeSessionId: operation.provisionalNativeSessionId }
                  : {}),
                ...(operation.sourceHash ? { sourceHash: operation.sourceHash } : {}),
              },
              (async function* () {
                yield* chunks
              })(),
              checkSignal,
              checkContext,
            )
          })
          if (controller.signal.aborted) throw new Error('The native check was interrupted.')
          if (this.core.disposed) throw new Error('Pact is shutting down.')
          if (
            !result ||
            (agentId === 'agy' &&
              !isVerifiedAgyRebuildWitness(
                result.initializationWitness,
                result.nativeSessionId,
                operation.sourceHash ?? undefined,
              ))
          ) {
            this.core.publish(
              this.core.conversations.recordNativeRebuildCheck(
                sessionId,
                agentId,
                operation,
                expectedNativeSessionId,
                resolvedRoleId,
              ),
            )
            return {
              ok: false,
              error: {
                code: 'NATIVE_CONTEXT_RECOVERY_REQUIRED',
                message: 'Pact couldn’t confirm the new session.',
              },
            }
          }
          const patch = this.core.conversations.completeNativeRebuild(
            operation.id,
            result.nativeSessionId,
            adapter.executorId,
            result.initializationWitness,
          )
          this.core.executor.retireChangedSourceGrants(sessionId, agentId)
          const checkedRoleId = this.core.conversations.nativeRebuildOperationRoleId(operation.id)
          for (const interaction of this.core.permissions.values()) {
            if (
              interaction.sessionId === sessionId &&
              interaction.agentId === agentId &&
              (!checkedRoleId ||
                interaction.roleId === checkedRoleId ||
                interaction.operationId === operation.id)
            ) {
              interaction.visible = false
            }
          }
          this.core.publish(patch)
          this.core.interactions.scheduleNativeTitleSync(sessionId)
          return { ok: true, value: patch }
        } catch (error) {
          return this.core.sendFailure(error)
        }
      },
      {
        onPhysicalCompletion: () => {
          if (!this.core.disposed) this.core.recoveryResult(sessionId)
        },
      },
    )
  }

  private async runNativeContextRebuild(
    sessionId: string,
    rebuild: ActiveNativeRebuild,
  ): Promise<void> {
    try {
      const prepared = await this.core.prepareSession(sessionId, rebuild.abortController.signal, [
        rebuild.agentId,
      ])
      if (!prepared.ok) throw new Error(prepared.error.message)
      const roleConfig = resolveSessionRoleConfig(
        prepared.value.session.settings,
        rebuild.agentId,
        rebuild.roleId,
        { allowLegacyFallback: true },
      )
      // The existing slot owner reserves a compatible Adapter or refuses before native creation.
      const adapter = await this.core.adapterFor(
        sessionId,
        rebuild.agentId,
        prepared.value.executablePaths[rebuild.agentId],
        rebuild.abortController.signal,
        prepared.value.projectDirectory,
      )
      rebuild.adapter = adapter
      this.core.archiveAndQuit.nativeMetadataChanged()
      if (this.core.permissions.size >= NATIVE_PERMISSION_REQUESTS)
        throw new AgentExecutionError(
          'runtime_incompatible',
          'All 8 native interaction slots are occupied. No replacement native session was created.',
          false,
        )
      let dispatchedExecutorId = adapter.executorId
      rebuild.executorId = dispatchedExecutorId
      const chunks: import('@pact/contracts').NativeContextRebuildChunk[] = []
      const sourceRevisions = new Map<string, number>()

      let bytes = 2
      const sourceDeadline = Date.now() + HANDOFF_READ_DEADLINE_MS
      for await (const chunk of this.core.conversations.nativeContextRebuildSource(
        sessionId,
        rebuild.abortController.signal,
        rebuild.rebuildId,
        sourceRevisions,
      )) {
        bytes += Buffer.byteLength(JSON.stringify(chunk)) + 1
        if (chunks.length >= 4096 || bytes > HANDOFF_SAFETY_BYTES || Date.now() > sourceDeadline)
          throw new HandoffTooLargeError(
            'The complete rebuild history exceeds its bounded preparation. It was not shortened.',
          )
        chunks.push(chunk)
      }
      const sourceHash = this.core.conversations.freezeNativeRebuildSource(
        rebuild.rebuildId,
        chunks,
        sourceRevisions,
      )
      sourceRevisions.clear()
      const operation = this.core.conversations.nativeRebuildOperation(rebuild.rebuildId)!
      const current = (): boolean => {
        const saved = this.core.conversations.nativeRebuildOperation(rebuild.rebuildId)
        return (
          !this.core.disposed &&
          saved !== undefined &&
          !['completed', 'failed', 'superseded'].includes(saved.stage) &&
          (this.core.conversations.nativeContext(sessionId, rebuild.agentId, rebuild.roleId)
            ?.bindingGeneration ?? 1) === operation.oldGeneration &&
          (this.core.nativeRebuilds.get(sessionId) === rebuild ||
            adapter.hasActiveBackgroundWork?.(rebuild.rebuildId) === true)
        )
      }
      const owner = () => ({
        id: rebuild.rebuildId,
        sessionId,
        agentId: rebuild.agentId,
        roleId: rebuild.roleId,
        bindingGeneration: operation.oldGeneration + 1,
        executorId: dispatchedExecutorId,
        valid: () => current(),
      })
      const rebuildIsSideChat = Boolean(prepared.value.session.parentSessionId)
      const rebuildReadOnly = rebuildIsSideChat || roleConfig.roleCapability === 'read_only'
      const result = await adapter.rebuildNativeContext(
        {
          rebuildId: rebuild.rebuildId,
          sessionId,
          roleId: rebuild.roleId,
          isSideChat: rebuildIsSideChat,
          resolveImage: (id, _signal) => this.core.resolveRebuildImage(sessionId, id),
          cwd: prepared.value.projectDirectory,
          model: roleConfig.model,
          effort: roleConfig.effort,
          sourceHash,

          permissionMode: rebuildReadOnly ? 'ask' : roleConfig.permissionMode,
          ...(rebuildReadOnly ? { readOnly: true } : {}),
          ...(operation.provisionalNativeSessionId
            ? { nativeSessionId: operation.provisionalNativeSessionId }
            : {}),
          onNativeCreationDispatched: async (executorId) => {
            if (!current()) throw new Error('The rebuild creation owner changed.')
            dispatchedExecutorId = executorId
            rebuild.executorId = executorId
            this.core.conversations.markNativeRebuildDispatched(rebuild.rebuildId, executorId)
          },
          onNativeSessionCreated: async (nativeId) => {
            if (!current()) throw new Error('The rebuild acknowledgement owner changed.')
            this.core.conversations.recordNativeRebuildIdentity(rebuild.rebuildId, nativeId)
          },

          reportNativeWork: (report) => {
            dispatchedExecutorId = report.executorId
            rebuild.executorId = report.executorId
            this.core.conversations.recordNativeRebuildWork(
              rebuild.rebuildId,
              report.executorId,
              report.nativeSessionId,
              report.state,
            )
          },
          requestPermission: (request, signal) =>
            this.core.interactions.requestNativePermission(owner(), request, signal),
          requestUserInput: (request, signal) =>
            this.core.interactions.requestNativeUserInput(owner(), request, signal),
        },
        (async function* () {
          yield* chunks
        })(),
        rebuild.abortController.signal,
      )
      if (!current()) return
      if (
        rebuild.agentId === 'agy' &&
        !isVerifiedAgyRebuildWitness(
          result.initializationWitness,
          result.nativeSessionId,
          sourceHash ?? operation.sourceHash ?? undefined,
        )
      ) {
        throw new Error('Antigravity rebuild cold-load receipt could not be confirmed.')
      }
      this.core.publish(
        this.core.conversations.completeNativeRebuild(
          rebuild.rebuildId,
          result.nativeSessionId,
          dispatchedExecutorId,
          result.initializationWitness,
        ),
      )
      this.core.executor.retireChangedSourceGrants(sessionId, rebuild.agentId)
      this.core.interactions.scheduleNativeTitleSync(sessionId)
      // Retire only the UI/control projection. Do not answer or cancel old Native requests.
      for (const pending of this.core.permissions.values())
        if (
          pending.sessionId === sessionId &&
          pending.agentId === rebuild.agentId &&
          (pending.roleId ?? LEAD_ROLE_ID) === rebuild.roleId &&
          pending.operationId !== rebuild.rebuildId
        )
          pending.visible = false
    } catch (error) {
      if (this.core.disposed || this.core.nativeRebuilds.get(sessionId) !== rebuild) return
      this.core.publish(
        this.core.conversations.failNativeRebuild(
          rebuild.rebuildId,
          error instanceof Error ? error.message : 'Native initialization could not be confirmed.',
        ),
      )
    } finally {
      rebuild.adapter = undefined
      this.core.archiveAndQuit.nativeMetadataChanged()
    }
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
      if (this.core.nativeChecks.get(key) === owner) {
        owner.phase = 'cleanup_unconfirmed'
        this.core.archiveAndQuit.nativeMetadataChanged()
      }
    })
    void work
      .then(
        () => undefined,
        () => undefined,
      )
      .then(async () => {
        await Promise.all(owner.physicalOperations)
        if (this.core.nativeChecks.get(key) === owner) {
          owner.adapter = undefined
          this.core.nativeChecks.delete(key)
          physical.resolve()
          this.core.archiveAndQuit.nativeMetadataChanged()
          this.core.collaboration.schedulePendingRoutedContinuations()
          options.onPhysicalCompletion?.()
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
    }, DELIVERY_RECONCILIATION_TIMEOUT_MS)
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
}
