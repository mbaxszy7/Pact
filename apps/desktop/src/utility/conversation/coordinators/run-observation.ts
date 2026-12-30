import { randomUUID } from 'node:crypto'

import type { AgentAdapter, AgentPromptEnvelope, RunExecutionHost } from '@pact/agent-runtime'
import type { AgentRun } from '@pact/contracts'

import {
  LEAD_ROLE_ID,
  nativeBackgroundReportIdentitySchema,
  nativeBackgroundReportSchema,
} from '@pact/contracts'
import { RunOperationConflictError } from '@pact/persistence'

import type { ConversationRuntimeCore } from '../conversation-runtime-core'

import { recordDiagnostic } from '../../../diagnostics/utility-log'
import { classifyAgentError, NativeInputWithheldError } from '../agent-execution-error'
import {
  applyUnknownNativeEffectsCleanup,
  recordClosingNativeEvidence,
  settleRunPreDispatchFailure,
  type ActiveExecution,
  type NativeObservation,
} from '../conversation-types'
import { observeLocalTelemetryDelta } from '../local-telemetry-tracker'
import { safeNativePermissionText } from '../native-permission-wait'
import { recordProtocolAnomaly, RunOutputArchiver } from '../run-output-archiver'
import { isStopFailure } from '../task-control-tools'
import { createCommitOccupiedForkRebind } from './occupied-context-recovery'

export function settleOrphanedPendingEffects(
  core: ConversationRuntimeCore,
  runId: string,
  deliveryPossible: boolean,
): void {
  const saved = core.conversations.findRun(runId)
  if (saved?.nativeEffectsState !== 'pending') return
  if (
    !deliveryPossible &&
    saved.nativeEffectsReason !== 'background_inherited' &&
    (saved.dispatchPhase === 'not_sent' || saved.dispatchPhase === 'rejected') &&
    !saved.nativeTurnId &&
    !saved.nativeOutcome
  ) {
    core.publish(
      core.conversations.recordNativeEffects(
        runId,
        'not_dispatched',
        'stopped_before_native_dispatch',
      ),
    )
    return
  }
  core.publish(
    core.conversations.recordNativeEffects(runId, 'unknown', 'observer_ended_without_settlement'),
  )
}

type PreDispatchFailure = Parameters<typeof settleRunPreDispatchFailure>[0]['info']

// One native observation may outlive the foreground execution. Its stream archive,
// delivery receipts and release callbacks must all share the same ownership checks.
export function createRunObservation(
  core: ConversationRuntimeCore,
  {
    run,
    execution,
    promptEnvelope,
    adapter,
    priorSessionId,
    consumedSuccessor,
    isEphemeralCold,
    peerAssistanceAllowed,
    releaseWriteCheckout,
  }: {
    run: AgentRun
    execution: ActiveExecution
    promptEnvelope: AgentPromptEnvelope
    adapter: AgentAdapter
    consumedSuccessor?: boolean
    priorSessionId: string | undefined
    isEphemeralCold: boolean
    peerAssistanceAllowed: boolean
    releaseWriteCheckout: () => void
  },
) {
  const signal = execution.abortController.signal
  const dispatch = {
    injectedCutoffIds: [] as string[],
    workspaceSyncThroughSeq: -1,
    enteredNativeAdapter: false,
    runDeliveryPossible: !!consumedSuccessor,
    pendingPreDispatchFailure: undefined as PreDispatchFailure | undefined,
  }
  const generation =
    consumedSuccessor && promptEnvelope.sourceGrant?.runId === run.id
      ? promptEnvelope.sourceGrant.grant
      : randomUUID()
  let cutoffsMarked = false
  let workspaceSyncMarked = false
  let dispatchAcceptedOrEnded = false
  const markInjectedCutoffs = (options?: { onlyIfAccepted?: boolean }): void => {
    if (isEphemeralCold) return
    if (!options?.onlyIfAccepted) {
      dispatchAcceptedOrEnded = true
    } else if (!dispatchAcceptedOrEnded) {
      const phase = core.conversations.findRun(run.id)?.dispatchPhase
      if (phase !== 'accepted' && phase !== 'ended') return
      dispatchAcceptedOrEnded = true
    }
    const currentBindingGen =
      core.conversations.findRun(run.id)?.bindingGeneration ?? run.bindingGeneration ?? 1
    if (!cutoffsMarked && dispatch.injectedCutoffIds.length > 0) {
      const marked = core.conversations.markCutoffsDelivered(
        run.sessionId,
        run.agentId,
        currentBindingGen,
        dispatch.injectedCutoffIds,
        run.roleId,
      )
      if (marked.length > 0) cutoffsMarked = true
    }
    if (!workspaceSyncMarked && dispatch.workspaceSyncThroughSeq >= 0) {
      workspaceSyncMarked = core.conversations.advanceWorkspaceSyncWatermark(
        run.sessionId,
        run.agentId,
        currentBindingGen,
        dispatch.workspaceSyncThroughSeq,
        run.roleId,
      )
    }
  }
  const ownsCurrentNativeRun = (): boolean =>
    core.activeExecutions.getByRunId(run.id) === execution &&
    execution.run.id === run.id &&
    core.conversations.ownsNativeControl(run.id)
  const ownsAdmittedForegroundBatch = (): boolean => {
    if (!ownsCurrentNativeRun()) return false
    const saved = core.conversations.findRun(run.id)
    return Boolean(saved && ['starting', 'running', 'recovering'].includes(saved.status))
  }
  const ownsForegroundOutput = (): boolean => {
    if (!core.executor.ownsExecution(execution, run.id)) return false
    return ownsAdmittedForegroundBatch()
  }
  const currentControl = (): boolean => !core.disposed && ownsCurrentNativeRun()
  // Construct the single-writer RunOutputArchiver first, then bind it to NativeObservation.
  let ownerRef!: NativeObservation
  const stillOwned = (): boolean =>
    !core.disposed && core.nativeObservations.get(run.id) === ownerRef
  // A-3: Keep already-queued archive/background-report persistence alive during close() drain
  // while `core.disposed = true` rejects new external requests.
  const canDrainObservation = (): boolean =>
    (!core.disposed || core.drainingForClose) && core.nativeObservations.get(run.id) === ownerRef
  const archiver = new RunOutputArchiver({
    run,
    peerAssistanceAllowed,
    isOwned: canDrainObservation,
    isDisposed: () => core.disposed && !core.drainingForClose,
    ownsCurrentControl: ownsForegroundOutput,
    ownsAdmittedForegroundBatch,
    isRunEnded: () => core.conversations.findRun(run.id)?.dispatchPhase === 'ended',
    applyStreamBatch: (events, archive) =>
      archive
        ? core.conversations.applyArchivedBatch(run.sessionId, run.id, events)
        : core.conversations.applyStreamBatch(run.sessionId, run.id, events),
    applyEvent: (fact, archive) =>
      archive
        ? core.conversations.applyArchivedEvent(run.sessionId, run.id, fact)
        : core.conversations.applyEvent(run.sessionId, run.id, fact),
    completeAnswer: (metadata, parts, bodySignal, archive) =>
      core.conversations.completeAnswer(
        run.id,
        metadata,
        parts,
        bodySignal,
        archive ? { archive: true } : undefined,
      ),
    recordNativeEvidence: (evidence) => core.conversations.recordNativeEvidence(evidence, 'retry'),
    recordOutputFailure: (failure) => core.conversations.recordOutputFailure(run.id, failure),
    settleKnownNativeEnding: (failure) =>
      core.conversations.settleKnownNativeEnding(run.id, failure),
    recordWorkflowPlan: (plan) => {
      core.conversations.recordWorkflowPlan(run.id, plan)
    },
    recordWorkflowReview: (review) => {
      core.conversations.recordWorkflowReview(run.id, review)
    },
    publish: (patch, progress) => {
      try {
        core.publish(patch, progress, ownerRef)
      } catch {
        // Subscriber throw must not disrupt RunOutputArchiver persistence state.
      }
    },
    observeNormalizedDelta: (fact, archived) => {
      observeLocalTelemetryDelta(run.id, fact)
      core.observeNormalizedDelta(ownerRef, fact, archived)
    },
    markInjectedCutoffs,
    reconcileCompletedCollaboration: (receipt) => {
      core.executor.reconcileOwnedCompletedCollaboration(run.id, receipt)
    },
    observeUncertainEffects: () => {
      core.workspaceChanges?.observeUncertainEffects(run.id)
    },
    onCodexTitleUpdated: () => {
      if (isEphemeralCold || (run.roleId ?? LEAD_ROLE_ID) !== LEAD_ROLE_ID) return
      const binding = core.conversations.nativeContext(run.sessionId, 'codex', run.roleId)
      if (binding?.nativeSessionId) {
        core.interactions.observeNativeTitle(
          run.sessionId,
          adapter,
          binding.nativeSessionId,
          run.bindingGeneration ?? 1,
        )
      }
    },
    onSessionStartedOrTitleUpdated: () => {
      core.interactions.scheduleNativeTitleSync(run.sessionId)
    },
  })
  const { promise: released, resolve: markReleased } = Promise.withResolvers<void>()
  const owner: NativeObservation = {
    generation,
    sessionId: run.sessionId,
    ...(run.delegationId ? { delegationId: run.delegationId } : {}),
    adapter,
    background: execution.background,
    archiver,
    foregroundExited: false,
    observationController: new AbortController(),
    released,
    markReleased,
    backgroundReportTasks: new Set(),
  }
  ownerRef = owner
  core.nativeObservations.set(run.id, owner)
  owner.streamTrace = core.createStreamTrace(run, owner)
  execution.streamBuffer = archiver.foregroundBuffer
  execution.lastArchiver = archiver
  const closingObservation = (): NativeObservation['shutdown'] => {
    const shutdown = owner.shutdown
    if (
      !core.disposed ||
      !shutdown ||
      Date.now() >= shutdown.deadlineAt ||
      core.nativeObservations.get(run.id) !== owner ||
      owner.adapter !== adapter ||
      !core.adapterOwnsExecutor(adapter, shutdown.executorId)
    ) {
      return undefined
    }
    const saved = core.conversations.findRun(run.id)
    const closingContext = isEphemeralCold
      ? undefined
      : core.conversations.nativeContext(run.sessionId, run.agentId, run.roleId)
    return saved &&
      saved.controlDisposition !== 'abandoned' &&
      saved.executorId === shutdown.executorId &&
      saved.nativeSessionId === shutdown.nativeSessionId &&
      saved.nativeTurnId === shutdown.nativeTurnId &&
      saved.bindingGeneration === shutdown.bindingGeneration &&
      (isEphemeralCold ||
        (closingContext?.lastRunId === run.id &&
          closingContext.nativeSessionId === shutdown.nativeSessionId &&
          closingContext.bindingGeneration === shutdown.bindingGeneration))
      ? shutdown
      : undefined
  }
  const hasRunBackground = () =>
    adapter.hasActiveBackgroundWork?.(run.id, core.conversations.findRun(run.id)?.executorId)
  const restorePreDispatchBinding = (
    savedRun: AgentRun,
    allowWithheldWithoutUserStop = false,
  ): void => {
    if (
      !allowWithheldWithoutUserStop &&
      (savedRun.status !== 'interrupted' || !isStopFailure(savedRun.failureKind))
    ) {
      return
    }
    if (
      hasRunBackground() ||
      (!allowWithheldWithoutUserStop &&
        core.interactions.pendingNativeInteractions(run.sessionId).length > 0)
    ) {
      return
    }
    const patch = core.conversations.restorePreDispatchContext(run.id)
    core.publish(patch)
  }

  const settlePreDispatchFailure = (
    savedRun: AgentRun,
    info: PreDispatchFailure,
    options?: Parameters<typeof settleRunPreDispatchFailure>[0]['options'],
  ): void =>
    settleRunPreDispatchFailure({
      core,
      adapter,
      run,
      isEphemeralCold,
      savedRun,
      info,
      formatMessage: safeNativePermissionText,
      options,
    })

  const settleDelayedPreDispatchFailure = (savedRun: AgentRun): void => {
    const pending = dispatch.pendingPreDispatchFailure
    if (!pending) return
    dispatch.pendingPreDispatchFailure = undefined
    settlePreDispatchFailure(savedRun, pending)
  }

  const settlePreDispatchUserStop = (savedRun: AgentRun): void => {
    const provenUnsent =
      savedRun.dispatchPhase === 'rejected' ||
      (!dispatch.runDeliveryPossible && savedRun.dispatchPhase === 'not_sent')
    if (
      !provenUnsent ||
      savedRun.nativeEffectsState === 'unknown' ||
      savedRun.nativeEffectsReason === 'background_inherited'
    )
      return
    if (savedRun.nativeEffectsState === 'pending' && !hasRunBackground()) {
      core.publish(
        core.conversations.recordNativeEffects(
          run.id,
          'not_dispatched',
          'stopped_before_native_dispatch',
        ),
      )
    }
    restorePreDispatchBinding(savedRun)
  }

  let latestEffectsReportSeq = 0
  let pendingDeferredEffects: (() => void) | undefined

  const release = (): void => {
    if (
      !stillOwned() ||
      !owner.foregroundExited ||
      hasRunBackground() ||
      (owner.backgroundReportTasks?.size ?? 0) > 0
    )
      return
    if (archiver.archiveTail) {
      void archiver.archiveTail.then(release, release)
      return
    }
    if (pendingDeferredEffects) {
      const flushEffects = pendingDeferredEffects
      pendingDeferredEffects = undefined
      flushEffects()
      if (!stillOwned() || archiver.archiveTail) return
    }
    const terminal = core.conversations.findRun(run.id)
    if (terminal && ['starting', 'running', 'recovering'].includes(terminal.status)) {
      return
    }
    archiver.flush()
    const disposedOk = archiver.dispose()
    const unrecordedFailure = archiver.failureRecordingError ?? owner.backgroundReportRecordingError
    if (!disposedOk || archiver.outputFailure || unrecordedFailure !== undefined) {
      core.workspaceChanges?.observeUncertainEffects(run.id)
    }
    if (unrecordedFailure !== undefined) {
      core.recordUnrecordedArchiveFailure(run.id, run.sessionId, unrecordedFailure)
      recordDiagnostic({
        operation: 'native_check',
        phase: 'failed',
        level: 'warn',
        scope: 'run',
        sessionId: run.sessionId,
        runId: run.id,
        agentId: run.agentId,
        runtimeBoundary: 'archive',
        code: classifyAgentError(unrecordedFailure).kind,
      })
    }
    owner.observationController.abort()
    settleOrphanedPendingEffects(
      core,
      run.id,
      dispatch.enteredNativeAdapter || dispatch.runDeliveryPossible,
    )
    core.retireStreamTrace(owner, archiver.foregroundBuffer)
    owner.sourceReader?.retire()
    core.recovery.clearBackgroundStop(owner)
    core.nativeObservations.delete(run.id)
    if (terminal && !core.disposed)
      recordProtocolAnomaly(core.conversations, terminal, promptEnvelope, priorSessionId)
    releaseWriteCheckout()
    // When foreground execution is still active, trackExecution's finally owns workspace finalization.
    if (core.activeExecutions.getByRunId(run.id)) return
    const cleanupDeferredRun = (): void => {
      core.clearLoopBreakerRun(run.sessionId, run.id)
      core.releaseRunAdapter(run)
    }
    void core.executor.finalizeWorkspaceChanges(run.id).then(
      () => {
        if (core.disposed || core.activeExecutions.getByRunId(run.id)) return undefined
        cleanupDeferredRun()
        const sessionHasActiveRuns = core.activeExecutions.hasAnyExecution(run.sessionId)
        const settledRun = core.conversations.findRun(run.id)
        if (settledRun) {
          if (!sessionHasActiveRuns) core.sessionControlTools.onChildRunSettled(settledRun)
          if (
            !sessionHasActiveRuns ||
            settledRun.runPurpose === 'delegation_synthesis' ||
            Boolean(settledRun.delegationId || settledRun.fanoutBatchId)
          ) {
            core.delegations.onRunSettled(settledRun)
          }
        }
        return undefined
      },
      (error: unknown) => {
        if (core.disposed) return undefined
        const activeExecution = core.activeExecutions.getByRunId(run.id)
        if (activeExecution) {
          activeExecution.deferredWorkspaceFinalizeError = error
          return undefined
        }
        cleanupDeferredRun()
        const sessionHasActiveRuns = core.activeExecutions.hasAnyExecution(run.sessionId)
        const settledRun = core.conversations.findRun(run.id)
        if (!settledRun) return undefined
        const synthesis = settledRun.runPurpose === 'delegation_synthesis'
        if (
          !sessionHasActiveRuns ||
          synthesis ||
          settledRun.delegationId ||
          settledRun.fanoutBatchId
        ) {
          core.delegations.settleAfterWorkspaceRecordFailure(
            settledRun,
            error instanceof Error ? error.message : 'Workspace changes could not be recorded.',
          )
        }
        // Workspace failure settles children, not the results this Lead was meant to consume.
        if (synthesis) core.delegations.onRunSettled(settledRun)
        return undefined
      },
    )
    owner.markReleased()
  }
  owner.release = release

  const ports = (
    effectiveRoleId: string,
    assertPermissionCurrent?: () => void,
  ): Pick<RunExecutionHost, 'lifecycle' | 'effects'> => ({
    lifecycle: {
      assertPermissionCurrent,
      recordExecutor: (executorId) => {
        if (consumedSuccessor && run.executorId === executorId) return
        if (stillOwned()) {
          recordDiagnostic({
            operation: 'process',
            scope: 'run',
            phase: 'started',
            sessionId: run.sessionId,
            runId: run.id,
            agentId: run.agentId,
            executorId,
          })
          core.publish(core.conversations.recordExecutor(run.id, executorId))
        }
      },
      observeNativeTitle: (nativeSessionId, logicalTitle) => {
        if (currentControl() && !logicalTitle) {
          core.interactions.observeNativeTitle(
            run.sessionId,
            adapter,
            nativeSessionId,
            run.bindingGeneration ?? 1,
          )
          core.interactions.scheduleNativeTitleSync(run.sessionId)
        }
      },
      observeNativeDelta: (value) => {
        if (stillOwned()) core.observeNativeDelta(owner, value)
      },
      recordDispatch: (phase, nativeId, executorId) => {
        if (phase === 'possibly_sent') {
          try {
            assertPermissionCurrent?.()
            core.conversations.assertWorkflowDispatch(run.id)
          } catch (error) {
            if (error instanceof NativeInputWithheldError) throw error
            throw new NativeInputWithheldError()
          }
        }
        if (stillOwned()) {
          recordDiagnostic({
            operation: 'send',
            scope: 'run',
            phase:
              phase === 'possibly_sent' || phase === 'accepted'
                ? 'dispatched'
                : phase === 'rejected'
                  ? 'blocked'
                  : 'started',
            sessionId: run.sessionId,
            runId: run.id,
            agentId: run.agentId,
            ...(executorId ? { executorId } : {}),
          })
        }
        if (phase === 'possibly_sent' || phase === 'accepted') {
          dispatch.runDeliveryPossible = true
          if (execution.run.id === run.id) {
            execution.deliveryPossible = true
          }
        }
        if (stillOwned()) {
          if (!(consumedSuccessor && phase === 'accepted'))
            core.publish(core.conversations.recordDispatch(run.id, phase, nativeId, executorId))
          if (phase === 'accepted') {
            markInjectedCutoffs()
            if (!promptEnvelope.collaboration && effectiveRoleId === LEAD_ROLE_ID) {
              core.sessionControlTools.notifyParentSessionsOfChildUpdate(run.sessionId)
            }
          }
        }
      },
      onPreparationWait: (waiting) => {
        if (stillOwned() && !core.disposed && (!waiting || !owner.foregroundExited))
          core.liveProjection.setRunPreparing(run.sessionId, run.id, waiting, 'occupied_wait')
      },
      commitOccupiedForkRebind: createCommitOccupiedForkRebind(
        core,
        run,
        signal,
        () =>
          !dispatchAcceptedOrEnded &&
          !dispatch.runDeliveryPossible &&
          !execution.stopRequested &&
          stillOwned() &&
          ownsCurrentNativeRun(),
      ),
      recordNativeEvidence: (evidence) => {
        if (core.disposed) {
          recordClosingNativeEvidence(
            core.conversations,
            run,
            owner,
            closingObservation(),
            evidence,
          )
          return
        }
        if (
          !stillOwned() ||
          evidence.identity.bindingGeneration !== (run.bindingGeneration ?? 1) ||
          evidence.identity.runId !== run.id ||
          (core.conversations.findRun(run.id)?.executorId &&
            evidence.identity.executorId !== core.conversations.findRun(run.id)?.executorId)
        ) {
          return
        }
        archiver.admitTerminalReceipt(evidence)
      },
      recordInputConsumption: (id, identity) => {
        if (!stillOwned() || !identity.nativeTurnId) return
        archiver.flush()
        const steering = execution.steering
        core.publish(
          core.conversations.recordQueuedSteerConsumption(
            {
              runId: run.id,
              sessionId: run.sessionId,
              bindingGeneration: run.bindingGeneration ?? 1,
              nativeSessionId: identity.nativeSessionId,
              nativeTurnId: identity.nativeTurnId,
              executorId: identity.executorId,
            },
            id,
            steering?.inputId === id ? steering.invocation : undefined,
          ),
        )
        core.sendAndSteer.refreshExecutionInputScope(execution)
      },
      recordOutputFailure: (error) => {
        if (stillOwned()) archiver.markAborted(error)
      },
      waitForRootOutput: async () => {
        if (stillOwned()) archiver.flush()
        const pending = archiver.archiveTail
        if (pending) await pending
      },
      currentPromptEnvelope: () => execution.promptEnvelope ?? promptEnvelope,
    },
    effects: {
      recordArchivedEvent: (event) => {
        archiver.admitArchiveEventSync(event)
      },
      recordBackgroundReportUnavailable: (value) => {
        if (!stillOwned() || owner.observationController.signal.aborted) return
        const report = nativeBackgroundReportIdentitySchema.parse(value)
        if (report.runId !== run.id || report.bindingGeneration !== (run.bindingGeneration ?? 1)) {
          return
        }
        const patch = core.conversations.recordBackgroundReportUnavailable(report)
        if (patch) core.publish(patch)
      },
      recordBackgroundReport: async (value) => {
        if (!stillOwned() || owner.observationController.signal.aborted) return
        const report = nativeBackgroundReportSchema.parse(value)
        if (report.runId !== run.id || report.bindingGeneration !== (run.bindingGeneration ?? 1)) {
          return
        }
        const task = (async () => {
          const recordUnavailableBestEffort = (
            sourceError?: unknown,
          ): { ok: true } | { ok: false; error: unknown } => {
            try {
              const patch = core.conversations.recordBackgroundReportUnavailable(report)
              if (patch && stillOwned()) core.publish(patch)
              return { ok: true }
            } catch (unavailableError) {
              if (
                sourceError instanceof RunOperationConflictError &&
                unavailableError instanceof RunOperationConflictError
              ) {
                return { ok: true }
              }
              owner.backgroundReportRecordingError ??= unavailableError
              core.workspaceChanges?.observeUncertainEffects(run.id)
              core.recordUnrecordedArchiveFailure(run.id, run.sessionId, unavailableError)
              return { ok: false, error: unavailableError }
            }
          }
          try {
            // A-3: Strictly await root answer `archiveTail` BEFORE allocating a background
            // report sequence so background reports never invert ahead of a large root answer.
            if (archiver.archiveTail) {
              await archiver.archiveTail.catch(() => undefined)
            }
            if (owner.observationController.signal.aborted || !canDrainObservation()) {
              recordUnavailableBestEffort()
              return
            }
            const patch = await core.conversations.recordBackgroundReport(
              report,
              (bodySignal) => RunOutputArchiver.answerParts(report.text, bodySignal),
              owner.observationController.signal,
            )
            if (patch && stillOwned()) core.publish(patch)
          } catch (error) {
            const unavailable = recordUnavailableBestEffort(error)
            if (!core.disposed) {
              recordDiagnostic({
                operation: 'native_check',
                phase: 'failed',
                level: 'warn',
                scope: 'run',
                sessionId: run.sessionId,
                runId: run.id,
                agentId: run.agentId,
                runtimeBoundary: 'archive',
                code: classifyAgentError(error).kind,
              })
            }
            if (!unavailable.ok && !core.disposed && !core.drainingForClose) {
              throw unavailable.error
            }
          }
        })()
        owner.backgroundReportTasks?.add(task)
        try {
          await task
        } finally {
          owner.backgroundReportTasks?.delete(task)
          if (owner.foregroundExited) owner.release?.()
        }
      },
      recordUncertainEffects: () => {
        if (!stillOwned()) return
        core.workspaceChanges?.observeUncertainEffects(run.id)
      },
      backgroundWorkChanged: () => {
        if (stillOwned()) {
          if (owner.foregroundExited)
            core.collaboration.schedulePendingRoutedContinuations(run.sessionId)
          core.publish(core.conversations.metadataPatch(run.sessionId))
        }
      },
      reportNativeEffects: (report) => {
        if (core.disposed) {
          try {
            const shutdown = closingObservation()
            if (
              !shutdown ||
              report.runId !== run.id ||
              report.generation !== generation ||
              report.state !== 'settled' ||
              report.reason !== 'native_work_drained'
            ) {
              return
            }
            shutdown.drained = true
            if (shutdown.ended) {
              core.conversations.recordNativeEffects(run.id, report.state, report.reason)
              shutdown.complete()
            }
          } catch {
            if (owner.shutdown) {
              owner.shutdown.failed = true
              owner.shutdown.complete()
            }
          }
          return
        }
        if (!stillOwned() || report.runId !== run.id || report.generation !== generation) return
        const reportSeq = (latestEffectsReportSeq += 1)
        pendingDeferredEffects = undefined
        let committed = false
        const commitEffectsReport = (): void => {
          if (committed || reportSeq !== latestEffectsReportSeq) return
          if (core.disposed) {
            committed = true
            if (pendingDeferredEffects === commitEffectsReport) pendingDeferredEffects = undefined
            try {
              const shutdown = closingObservation()
              if (
                !shutdown ||
                report.state !== 'settled' ||
                report.reason !== 'native_work_drained'
              ) {
                return
              }
              shutdown.drained = true
              if (shutdown.ended) {
                core.conversations.recordNativeEffects(run.id, report.state, report.reason)
                shutdown.complete()
              }
            } catch {
              if (owner.shutdown) {
                owner.shutdown.failed = true
                owner.shutdown.complete()
              }
            }
            return
          }
          if (!stillOwned()) {
            if (pendingDeferredEffects === commitEffectsReport) pendingDeferredEffects = undefined
            return
          }
          if (report.state === 'settled' && owner.archiver.archiveTail) {
            pendingDeferredEffects = commitEffectsReport
            void owner.archiver.archiveTail.then(commitEffectsReport, commitEffectsReport)
            return
          }
          committed = true
          if (pendingDeferredEffects === commitEffectsReport) pendingDeferredEffects = undefined
          if (
            owner.handoffToRunId &&
            core.conversations.findRun(run.id)?.nativeEffectsReason === 'background_handed_off'
          ) {
            if (report.reason !== 'background_handed_off') return
            // The checkout transaction already settled this owner and journaled the transfer.
            try {
              core.publish(core.conversations.runPatch(run.id))
            } finally {
              release()
              core.collaboration.schedulePendingRoutedContinuations()
            }
            return
          }
          // A-4: When `recordOutputFailure` failed to persist into SQLite (`failureRecordingError`),
          // retry recording it before settling effects; if it still cannot persist, converge to `unknown`
          // so SQLite never shows clean `settled` with zero persistence-failure evidence.
          let effectiveState = report.state
          let effectiveReason = report.reason
          if (report.state === 'settled') {
            if (owner.archiver.failureRecordingError !== undefined) {
              try {
                const failure =
                  owner.archiver.outputFailure ??
                  classifyAgentError(owner.archiver.failureRecordingError)
                core.publish(core.conversations.recordOutputFailure(run.id, failure))
                if (core.conversations.findRun(run.id)?.dispatchPhase === 'ended') {
                  core.publish(core.conversations.settleKnownNativeEnding(run.id, failure))
                }
                owner.archiver.clearFailureRecordingError()
                if (owner.backgroundReportRecordingError === undefined) {
                  core.unrecordedArchiveFailures.delete(run.id)
                }
              } catch {
                effectiveState = 'unknown'
                effectiveReason =
                  owner.archiver.outputFailure?.message ??
                  'Output archive failure could not be recorded before native effects settled.'
              }
            }
            if (owner.backgroundReportRecordingError !== undefined) {
              effectiveState = 'unknown'
              effectiveReason =
                'Background report failure could not be recorded before native effects settled.'
            }
          }
          if (owner.backgroundStop && effectiveState !== 'pending') {
            core.recovery.clearBackgroundStop(owner)
            if (effectiveState === 'unknown') owner.backgroundStopUnconfirmed = true
          }
          const applyTerminalEffects = (
            stateToCommit: 'settled' | 'unknown' | 'not_dispatched',
            reasonToCommit?: string,
          ): boolean => {
            let committedState: 'settled' | 'unknown' | 'not_dispatched' | undefined
            try {
              core.publish(
                core.conversations.recordNativeEffects(
                  run.id,
                  stateToCommit,
                  reasonToCommit,
                  owner.handoffToRunId,
                ),
              )
              committedState = stateToCommit
            } catch {
              const dbState = core.conversations.findRun(run.id)?.nativeEffectsState
              if (dbState === 'settled' || dbState === 'unknown' || dbState === 'not_dispatched') {
                committedState = dbState
              }
            }
            if (!committedState) return false
            try {
              if (committedState === 'unknown') {
                for (const patch of applyUnknownNativeEffectsCleanup(core, run)) {
                  core.publish(patch)
                }
              }
              const saved = core.conversations.findRun(run.id)
              const confirmedUnsent =
                Boolean(saved) &&
                !saved!.nativeTurnId &&
                !saved!.nativeOutcome &&
                ['not_sent', 'rejected'].includes(saved!.dispatchPhase ?? '')
              if (
                committedState === 'settled' &&
                (reasonToCommit === 'workflow_input_withheld' ||
                  reasonToCommit === 'native_turn_not_started' ||
                  reasonToCommit === 'inherited_background_released') &&
                saved &&
                confirmedUnsent &&
                core.conversations.ownsNativeControl(run.id)
              ) {
                restorePreDispatchBinding(
                  saved,
                  reasonToCommit === 'workflow_input_withheld' ||
                    reasonToCommit === 'inherited_background_released',
                )
              }
              if (
                committedState === 'settled' &&
                saved &&
                confirmedUnsent &&
                (reasonToCommit === 'inherited_background_released' ||
                  (reasonToCommit === 'workflow_input_withheld' &&
                    Boolean(core.sessions.find(saved.sessionId)?.parentSessionId)))
              ) {
                if (saved.runPurpose === 'delegation_synthesis') {
                  const reverted = core.conversations.revertUnstartedDelegationResumeLeadRun({
                    sessionId: saved.sessionId,
                    runId: saved.id,
                    reason: saved.failureMessage ?? 'Lead synthesis failed before dispatch.',
                  })
                  if (reverted.reverted) core.publish(reverted.patch)
                } else {
                  const returned = core.conversations.returnUnsentRunInput(
                    saved.sessionId,
                    saved.id,
                  )
                  if (returned) core.publish(returned)
                }
              }
              if (committedState === 'settled' && saved) settleDelayedPreDispatchFailure(saved)
              core.publish(core.conversations.reconcileCompletedCollaboration(run.id))
            } finally {
              release()
              core.collaboration.schedulePendingRoutedContinuations()
            }
            return true
          }
          if (effectiveState === 'pending') {
            core.publish(core.conversations.recordNativeEffects(run.id, 'pending', effectiveReason))
            return
          }
          if (!applyTerminalEffects(effectiveState, effectiveReason)) {
            // Persist failed before commit: revoke compound Stop and release the in-memory
            // observation owner so the session is never permanently wedged in RAM.
            try {
              core.recovery.safeRevokeCompoundStop(
                run.sessionId,
                run.id,
                'Background work could not be confirmed. Resume when ready, or edit or remove the queued message.',
              )
            } finally {
              release()
              core.collaboration.schedulePendingRoutedContinuations()
            }
          }
        }
        commitEffectsReport()
      },
    },
  })
  return {
    owner,
    stillOwned,
    currentControl,
    hasRunBackground,
    restorePreDispatchBinding,
    settlePreDispatchFailure,
    settlePreDispatchUserStop,
    release,
    ports,
    dispatch,
  }
}
