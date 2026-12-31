import type {
  AgentAdapter,
  AgentPromptEnvelope,
  AgentRunInput,
  ExpectedBackgroundHandoff,
  RunExecutionHost,
} from '@pact/agent-runtime'
import type { AgentRun, RuntimeAgentId, SessionSettings } from '@pact/contracts'

import {
  isLeadSessionControlWriteStageAllowed,
  isCollaborationOpenMode,
  isDelegatedReader,
  LEAD_ROLE_ID,
  deriveRolePersistence,
  resolveLeadDelegationPolicy,
} from '@pact/contracts'
import { diagnosticEventSchema, type DiagnosticEvent } from '@pact/contracts/diagnostics'
import { RunOperationConflictError } from '@pact/persistence'

import type { ConversationRuntimeCore } from '../conversation-runtime-core'
import type { CompletedNativeReceipt } from '../run-output-archiver'

import { recordDiagnostic } from '../../../diagnostics/utility-log'
import { canonicalizePathSync } from '../../session-workspace/session-workspace-root'
import { rootsOverlap } from '../../session-workspace/workspace-identity'
import {
  AgentExecutionError,
  ClaudeHandoffUnavailableError,
  classifyAgentError,
  isRequestedStopCancellationError,
  NativeCapacityError,
  NativeInputWithheldError,
  NativeThreadArchivedError,
  NativeThreadOccupiedError,
  PermissionModeRejectedError,
} from '../agent-execution-error'
import { createCodeTrailPort, canPresentCodeTrail } from '../code-trail-mcp'
import {
  collaborationReadOnly,
  collaborationReviewMode,
  collaborationReviewOrInputCommand,
  worktreeExitHint,
} from '../collaboration-prompt'
import {
  hasQueuedDelegationHandoff,
  recordResumeRejection,
  resolveSessionRoleConfig,
  RETURNABLE_PRE_DISPATCH_FAILURE_KINDS,
  runAdapterSlotSuffix,
  type ActiveExecution,
  type ConsumedClaudeDelivery,
  type AdapterSlotReservation,
} from '../conversation-types'
import { FrozenSourceReader } from '../frozen-source-reader'
import {
  emitLocalTelemetryRunSettled,
  observeLocalTelemetryExecutionStart,
} from '../local-telemetry-tracker'
import { buildTaskControl, isStopFailure } from '../task-control-tools'
import { loadCollaborationBasis } from './collaboration-and-handoff-coordinator'
import {
  buildRunSessionControlPort,
  createRunDelegationPortHelpers,
  tryPrepareDirectReadOnlyOccupiedFreshRetry,
} from './direct-readonly-occupied-retry'
import { FreshnessDeferralError } from './freshness-evidence-coordinator'
import {
  awaitOverlappingReadOnlyAuditEntries,
  awaitWithAbort,
  captureReadOnlyGitSnapshot,
  emitUnavailable,
  finalizeReadOnlyGitSnapshotEntry,
  markOverlappingReadOnlyAudits,
  prepareReadOnlyGitAuditBaseline,
  publishWorkspaceChangesFinishResult,
  setBoundedMapEntry,
  type ReadOnlyGitAuditEntry,
  type ReadOnlyGitAuditOutcome,
  type ReadOnlyGitSnapshotResult,
} from './read-only-dirty-check'
import { effectiveRoleInstructions as buildRoleInstructions } from './role-delegation-prompt'
import { createRunObservation, settleOrphanedPendingEffects } from './run-observation'
import { preStartIsReadOnly, type InheritedWrite } from './workspace-write-lease-coordinator'

const MAX_READ_ONLY_BASELINE_FLIGHTS = 16

interface RunDispatchTiming {
  readonly startedAt: number
  readonly stages: NonNullable<DiagnosticEvent['sendTiming']>
  emitted: boolean
}

function elapsedMs(startedAt: number): number {
  return Math.max(0, Math.round(performance.now() - startedAt))
}

function takeRunTiming(timing: RunDispatchTiming) {
  const durationMs = elapsedMs(timing.startedAt)
  if (timing.emitted) return { durationMs }
  timing.emitted = true
  return { durationMs, sendTiming: timing.stages }
}

interface ReadOnlyBaselineFlight {
  readonly key: string
  readonly canonicalCwd: string
  readonly abortController: AbortController
  readonly promise: Promise<ReadOnlyGitSnapshotResult>
  sealed: boolean
  waiters: number
}

/**
 * Owns foreground Run admission, dispatch, retry and workspace finalization.
 * Native observations keep their own output and receipt lifetime after foreground exit.
 */
export class RunExecutor {
  private readonly finalizingWorkspaceChanges = new Map<
    string,
    { sessionId: string; promise: Promise<void>; readOnlyAudit: boolean; canonicalCwd?: string }
  >()
  private readonly activeWriteCheckouts = new Map<string, string>()
  private readonly readOnlyGitSnapshots = new Map<string, ReadOnlyGitAuditEntry>()
  private readonly readOnlyBaselineFlights = new Set<ReadOnlyBaselineFlight>()
  private readonly inFlightReadOnlyBaselines = new Set<string>()
  private readonly settledReadOnlyGitAudits = new Map<string, ReadOnlyGitAuditOutcome>()
  private readonly failedWorkspaceFinalizations = new Map<
    string,
    { sessionId: string; error: unknown }
  >()

  constructor(private readonly core: ConversationRuntimeCore) {}

  markWorkspaceMutation(root: string, sourceRunId?: string) {
    this.core.freshness.markMutation(root, sourceRunId)
    markOverlappingReadOnlyAudits(this.readOnlyGitSnapshots.values(), root)
    this.sealOverlappingBaselineFlights(root)
  }

  private sealOverlappingBaselineFlights(root: string): void {
    for (const flight of this.readOnlyBaselineFlights) {
      if (!flight.sealed && rootsOverlap(flight.canonicalCwd, root)) flight.sealed = true
    }
  }

  abortReadOnlyBaselineFlights(): void {
    for (const flight of this.readOnlyBaselineFlights) {
      flight.sealed = true
      flight.abortController.abort()
    }
  }

  private async captureFanoutBaseline(
    run: AgentRun,
    cwd: string,
    canonicalAuditCwd: string,
    signal: AbortSignal,
  ): Promise<ReadOnlyGitSnapshotResult> {
    if (this.core.disposed || signal.aborted) return emitUnavailable('snapshot_aborted')
    const entry = this.readOnlyGitSnapshots.get(run.id)
    if (
      !entry ||
      entry.concurrentWriteOverlapped ||
      this.core.writes.checkoutWriterActive(run.sessionId)
    ) {
      this.sealOverlappingBaselineFlights(canonicalAuditCwd)
      return captureReadOnlyGitSnapshot(cwd, signal)
    }

    const key = `${run.sessionId}\0${run.fanoutBatchId}\0${cwd}`
    const flights = this.readOnlyBaselineFlights
    let flight = [...flights].find(
      (f) => f.key === key && !f.sealed && f.canonicalCwd === canonicalAuditCwd,
    )
    if (!flight) {
      if (flights.size >= MAX_READ_ONLY_BASELINE_FLIGHTS)
        return captureReadOnlyGitSnapshot(cwd, signal)
      const controller = new AbortController()
      const beforeWorktreeScan = () => {
        created.sealed = true
      }
      const created: ReadOnlyBaselineFlight = {
        key,
        canonicalCwd: canonicalAuditCwd,
        abortController: controller,
        sealed: false,
        waiters: 0,
        // Register the owner before capture can seal it. Sealed scans retain capacity until settled.
        promise: Promise.resolve()
          .then(() => captureReadOnlyGitSnapshot(cwd, controller.signal, { beforeWorktreeScan }))
          .catch(() => emitUnavailable('snapshot_failed'))
          .finally(() => {
            created.sealed = true
            flights.delete(created)
          }),
      }
      flights.add(created)
      flight = created
    }

    flight.waiters += 1
    let released = false
    const releaseWaiter = () => {
      if (released) return
      released = true
      flight.waiters = Math.max(0, flight.waiters - 1)
      if (flight.waiters === 0) {
        flight.sealed = true
        flight.abortController.abort()
      }
    }
    signal.addEventListener('abort', releaseWaiter, { once: true })
    try {
      return await awaitWithAbort(flight.promise, signal, emitUnavailable('snapshot_aborted'))
    } finally {
      signal.removeEventListener('abort', releaseWaiter)
      releaseWaiter()
    }
  }

  consumeReadOnlyGitAudit(runId: string): ReadOnlyGitAuditOutcome | undefined {
    const audit = this.settledReadOnlyGitAudits.get(runId)
    if (audit) this.settledReadOnlyGitAudits.delete(runId)
    return audit
  }

  firstFailedWorkspaceFinalization(matchesSession: (sessionId: string) => boolean): unknown {
    for (const entry of this.failedWorkspaceFinalizations.values()) {
      if (matchesSession(entry.sessionId)) return entry.error
    }
    return undefined
  }

  hasFailedWorkspaceFinalization(sessionId: string): boolean {
    return this.firstFailedWorkspaceFinalization((sid) => sid === sessionId) !== undefined
  }

  hasAnyFailedWorkspaceFinalization(): boolean {
    return this.failedWorkspaceFinalizations.size > 0
  }

  failedWorkspaceFinalizationSessionIds(): string[] {
    return [...new Set([...this.failedWorkspaceFinalizations.values()].map((e) => e.sessionId))]
  }

  async retryFailedWorkspaceFinalizationsForScope(
    matchesSession: (sessionId: string) => boolean,
  ): Promise<void> {
    const runIds = [...this.failedWorkspaceFinalizations.entries()]
      .filter(([, entry]) => matchesSession(entry.sessionId))
      .map(([runId]) => runId)
    for (const runId of runIds) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Retry failed per-run finalizations sequentially in order.
      await this.finalizeWorkspaceChanges(runId)
    }
  }

  retryFailedWorkspaceFinalizations(sessionId: string): Promise<void> {
    return this.retryFailedWorkspaceFinalizationsForScope((sid) => sid === sessionId)
  }

  private finalizeReadOnlyGitSnapshot(run: AgentRun): Promise<void> {
    return finalizeReadOnlyGitSnapshotEntry({
      snapshots: this.readOnlyGitSnapshots,
      activeWriteCheckouts: this.activeWriteCheckouts,
      settledAudits: this.settledReadOnlyGitAudits,
      conversations: this.core.conversations,
      publishIfOpen: (patch) => this.core.publish(patch),
      run,
      leadRoleId: LEAD_ROLE_ID,
      isClosedWithoutDrain: () => this.core.disposed && !this.core.drainingForClose,
    })
  }

  /**
   * Awaits any settling (post-terminal-status) executions, draining non-background native
   * observations, and in-flight workspace-change finalizations sharing the same physical checkout
   * without blocking on active turns, detached background tasks, or independent worktrees.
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
        const executorId = savedRun.executorId
        if (executorId && owner.adapter.backgroundWork?.(runId, executorId)) continue
        if (
          savedRun.nativeEffectsState === 'unknown' &&
          owner.adapter.hasActiveBackgroundWork?.(runId, executorId)
        ) {
          continue
        }
        waitedObservationRunIds.add(runId)
        pending.push(raceWithTimeout(owner.released))
      }
      pending.push(...this.finalizingPromisesForCheckout(matchesCheckout))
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

  private finalizingPromisesForCheckout(
    matchesSession: (sessionId: string) => boolean,
  ): Array<Promise<void>> {
    return [...this.finalizingWorkspaceChanges.values()]
      .filter((entry) => matchesSession(entry.sessionId))
      .map((entry) =>
        entry.promise.then(
          () => undefined,
          () => undefined,
        ),
      )
  }

  execute(
    run: AgentRun,
    initialPrompt: AgentPromptEnvelope,
    cwd: string,
    settings: SessionSettings,
    executablePaths: Record<RuntimeAgentId, string>,
    adapterReservation?: AdapterSlotReservation,
    initialAdapter?: AgentAdapter,
    expectedBackgroundHandoff?: ExpectedBackgroundHandoff,
    inheritedWrite?: InheritedWrite,
    consumedDelivery?: ConsumedClaudeDelivery,
  ): Promise<void> {
    const timing: RunDispatchTiming = { startedAt: performance.now(), stages: {}, emitted: false }
    return this.trackExecution(
      run,
      async (execution) => {
        try {
          if (!this.core.liveProjection.hasPreparingReason(run.id, 'dispatch')) {
            this.core.liveProjection.setRunPreparing(run.sessionId, run.id, true, 'dispatch')
          }
          await this.executeAttempts(
            execution,
            run,
            initialPrompt,
            cwd,
            settings,
            executablePaths,
            timing,
            adapterReservation,
            expectedBackgroundHandoff,
            inheritedWrite,
            consumedDelivery,
          )
        } finally {
          if (consumedDelivery) initialAdapter?.closeUnattachedSuccessor?.(run.id)
          this.core.liveProjection.clearRunPreparing(run.sessionId, run.id)
          if (expectedBackgroundHandoff) {
            const previous = this.core.nativeObservations.get(expectedBackgroundHandoff.runId)
            if (
              previous?.handoffToRunId === run.id &&
              this.core.conversations.findRun(expectedBackgroundHandoff.runId)
                ?.nativeEffectsReason !== 'background_handed_off'
            ) {
              delete previous.handoffToRunId
            }
          }
          if (!this.core.nativeObservations.has(run.id)) this.activeWriteCheckouts.delete(run.id)
          adapterReservation?.release()
          if (!timing.emitted) {
            recordDiagnostic({
              operation: 'send',
              scope: 'run',
              phase: this.ownsExecution(execution, run.id) ? 'failed' : 'interrupted',
              sessionId: run.sessionId,
              runId: run.id,
              agentId: run.agentId,
              ...takeRunTiming(timing),
            })
          }
        }
      },
      initialAdapter,
      adapterReservation?.admissionClass === 'background' || Boolean(run.delegationId),
    )
  }

  private trackExecution(
    run: AgentRun,
    work: (execution: ActiveExecution) => Promise<void>,
    initialAdapter?: AgentAdapter,
    background = Boolean(run.delegationId),
  ): Promise<void> {
    const resume =
      run.runPurpose === 'delegation_synthesis'
        ? this.core.conversations.delegationResumeFacts(run.id)
        : undefined
    if (resume?.strictFrozenResume && run.turnWriteAccess !== 'read_only')
      throw new RunOperationConflictError('A frozen Lead resume cannot acquire write access.')
    const scope = {
      ...resume,
      isSideChat: Boolean(this.core.sessions.find(run.sessionId)?.parentSessionId),
    }
    if (
      this.core.activeExecutions.hasConflictForRun(run, scope, (id) =>
        this.core.conversations.hasCommittedStop(id)
          ? undefined
          : this.core.conversations.findRun(id),
      )
    ) {
      throw new RunOperationConflictError('This Session already has an active operation.')
    }
    const execution: ActiveExecution = {
      ...scope,
      ...(initialAdapter ? { adapter: initialAdapter } : {}),
      run,
      protectedAgentId: run.agentId,
      background,
      deliveryPossible: false,
      abortController: new AbortController(),
    }
    this.core.activeExecutions.add(execution)
    observeLocalTelemetryExecutionStart(
      run,
      () => this.core.activeExecutions.forSession(run.sessionId).length,
    )
    execution.completion = work(execution)
      .catch((error: unknown) => {
        if (
          !this.core.disposed &&
          !execution.stopRequested &&
          this.core.activeExecutions.getByRunId(execution.run.id) === execution &&
          this.core.conversations.findRun(execution.run.id)?.status !== 'completed'
        ) {
          this.core.publish(
            this.core.conversations.failRun(
              execution.run.id,
              execution.run.failureKind === 'unknown_delivery' || execution.deliveryPossible
                ? 'unknown_delivery'
                : 'protocol_error',
              error instanceof Error ? error.message : 'Pact could not start the Agent stream.',
            ),
          )
        }
      })
      // oxlint-disable-next-line typescript/no-misused-promises -- Promise.finally awaits asynchronous resource cleanup on both settlement paths.
      .finally(async () => {
        let drainError: unknown
        let workspaceFinalizeError: unknown
        try {
          const owner = this.core.nativeObservations.get(execution.run.id)
          const archiverForRun = owner?.archiver ?? execution.lastArchiver
          if (archiverForRun) {
            try {
              await archiverForRun.drain()
            } catch (error: unknown) {
              drainError = error
            }
          }
          if (owner) {
            owner.foregroundExited = true
            if (
              !owner.adapter.hasActiveBackgroundWork?.(
                execution.run.id,
                this.core.conversations.findRun(execution.run.id)?.executorId,
              ) &&
              !(owner.backgroundReportTasks?.size ?? 0)
            ) {
              if (
                execution.streamBuffer &&
                !archiverForRun?.foregroundFrozen &&
                !execution.streamBuffer.flush()
              ) {
                drainError ??= new Error('The last foreground output could not be committed.')
              }
              if (
                owner.archiver.archiveBuffer &&
                (!owner.archiver.archiveBuffer.flush() || !owner.archiver.archiveBuffer.dispose())
              ) {
                drainError ??= new Error('The late native output could not be committed.')
              }
              owner.release?.()
              if (this.core.nativeObservations.get(execution.run.id) === owner) {
                if (owner.archiver.failureRecordingError !== undefined) {
                  this.core.recordUnrecordedArchiveFailure(
                    execution.run.id,
                    run.sessionId,
                    owner.archiver.failureRecordingError,
                  )
                }
                owner.observationController.abort()
                settleOrphanedPendingEffects(
                  this.core,
                  execution.run.id,
                  Boolean(execution.enteredNativeAdapter) || execution.deliveryPossible,
                )
                this.core.retireStreamTrace(owner, execution.streamBuffer)
                owner.sourceReader?.retire()
                this.core.recovery.clearBackgroundStop(owner)
                this.core.nativeObservations.delete(execution.run.id)
                this.activeWriteCheckouts.delete(execution.run.id)
                owner.markReleased()
              }
            }
          }
          if (drainError === undefined && archiverForRun?.failureRecordingError !== undefined) {
            drainError = archiverForRun.failureRecordingError
          }
          try {
            await this.finalizeWorkspaceChanges(execution.run.id)
          } catch (error: unknown) {
            workspaceFinalizeError = error
          }
          const settled = this.core.conversations.reconcileCompletedCollaboration(execution.run.id)
          if (settled) this.core.publish(settled)
          if (drainError !== undefined) throw drainError
        } finally {
          let finished: AgentRun | undefined
          try {
            this.settleUnstartedAutoPausedRun(execution, run)
            execution.streamBuffer?.dispose()
            execution.streamBuffer = undefined
            finished = this.core.conversations.findRun(execution.run.id)
            const task = this.core.conversations.collaboration(run.sessionId)
            const queuedReceived = this.core.conversations.receivedCollaborationInput(run.sessionId)
            const isSingleFanoutSiblingStop = Boolean(
              (finished?.fanoutBatchId || finished?.delegationId) &&
              finished.turnWriteAccess === 'read_only' &&
              queuedReceived?.anchorRunId &&
              queuedReceived.anchorRunId !== finished.id,
            )
            const awaitingBackgroundCompletion =
              finished?.status === 'completed' &&
              finished.dispatchPhase === 'ended' &&
              finished.nativeOutcome === 'completed' &&
              finished.nativeEffectsState === 'pending'
            if (
              !this.core.disposed &&
              !isSingleFanoutSiblingStop &&
              !(
                finished &&
                this.core.delegations.isRunConfirmedUnstartedTerminal(finished) &&
                (execution.promptEnvelope?.delegationResolution ||
                  this.core.conversations.hasDelegationsForResumeLeadRun(finished.id))
              ) &&
              this.core.conversations.queueState(run.sessionId).input?.state === 'queued' &&
              !queuedReceived?.taskId &&
              (finished?.status !== 'completed' ||
                finished.dispatchPhase !== 'ended' ||
                finished.nativeOutcome !== 'completed' ||
                (!this.core.conversations.hasCompleteResponse(execution.run.id) &&
                  !this.core.conversations.hasCompleteBackgroundReport(execution.run.id) &&
                  !hasQueuedDelegationHandoff(this.core.conversations, finished) &&
                  !awaitingBackgroundCompletion) ||
                finished.nativeEffectsState === 'unknown' ||
                (task?.runId === execution.run.id && task.status === 'failed'))
            ) {
              this.core.publish(
                this.core.conversations.pauseConversationQueue(
                  run.sessionId,
                  'The execution did not complete normally. Resume the queued message when ready.',
                  undefined,
                  'conversation.queue.paused_execution_incomplete',
                ),
              )
            }
          } finally {
            if (this.core.activeExecutions.getByRunId(run.id) === execution) {
              this.core.activeExecutions.deleteByRunId(run.id)
              this.core.writes.retire(execution.run.id)
            }
            this.core.clearLoopBreakerRun(run.sessionId, run.id)
            this.core.recovery.scheduleDrainPendingSilentChecks()
          }
          this.core.releaseRunAdapter(run)
          if (!this.core.disposed && finished) {
            emitLocalTelemetryRunSettled(finished)
            const effectiveWorkspaceError =
              workspaceFinalizeError ?? execution.deferredWorkspaceFinalizeError
            if (effectiveWorkspaceError !== undefined) {
              this.core.delegations.settleAfterWorkspaceRecordFailure(
                finished,
                effectiveWorkspaceError instanceof Error
                  ? effectiveWorkspaceError.message
                  : 'Workspace changes could not be recorded.',
              )
            } else {
              this.core.delegations.onRunSettled(finished)
            }
            const hasDeferredBackgroundWork = this.core.nativeObservations.has(execution.run.id)
            if (!hasDeferredBackgroundWork && effectiveWorkspaceError === undefined) {
              this.core.sessionControlTools.onChildRunSettled(finished)
            }
          }
          if (!this.core.disposed) {
            try {
              this.core.publish(this.core.conversations.metadataPatch(run.sessionId))
            } catch {
              /* best-effort metadata refresh */
            }
          }
          this.core.collaboration.schedulePendingRoutedContinuations()
        }
      })
    void execution.completion.catch(() => undefined)
    return execution.completion
  }

  /** A Steer boundary freezes only output committed before its accepted User. */
  flushRunOutput(run: Pick<AgentRun, 'id' | 'sessionId'>): void {
    const owner = this.core.nativeObservations.get(run.id)
    if (owner) {
      owner.archiver.flush()
      return
    }
    const execution = this.core.activeExecutions.getByRunId(run.id)
    const foreground = execution?.streamBuffer
    if (foreground && !foreground.flush()) {
      this.failRunOutput(
        run,
        new AgentExecutionError(
          'protocol_error',
          'The current output could not be committed before its input boundary.',
          false,
        ),
      )
    }
  }

  /** Quarantine only the body lane; exact native control callbacks stay live. */
  failRunOutput(run: Pick<AgentRun, 'id' | 'sessionId'>, error: unknown): AgentExecutionError {
    const owner = this.core.nativeObservations.get(run.id)
    if (owner) {
      return owner.archiver.markAborted(error)
    }
    const failure = classifyAgentError(error)
    const execution = this.core.activeExecutions.getByRunId(run.id)
    execution?.streamBuffer?.discard()
    this.core.publish(this.core.conversations.recordOutputFailure(run.id, failure))
    if (this.core.conversations.findRun(run.id)?.dispatchPhase === 'ended') {
      this.core.publish(this.core.conversations.settleKnownNativeEnding(run.id))
    }
    return failure
  }

  finalizeWorkspaceChanges(runId: string): Promise<void> {
    const existing = this.finalizingWorkspaceChanges.get(runId)
    if (existing) return existing.promise
    if (this.core.disposed && !this.core.drainingForClose) return Promise.resolve()
    const run = this.core.conversations.findRun(runId)
    if (!run || ['starting', 'running', 'recovering'].includes(run.status)) {
      return Promise.resolve()
    }
    const activeAdapter =
      this.core.nativeObservations.get(runId)?.adapter ??
      this.core.adapters.get(this.core.adapterSlotKeyForRun(run))?.adapter
    if (activeAdapter?.hasActiveBackgroundWork?.(runId, run.executorId)) {
      const recorded = this.core.workspaceChanges?.summary(runId)
      if (run.dispatchPhase === 'ended' && recorded && recorded.fileCount > 0) {
        this.core.publish(this.core.conversations.recordWorkspaceChanges(recorded))
      }
      return Promise.resolve()
    }
    const readOnlyEntry = this.readOnlyGitSnapshots.get(runId)
    const readOnlyAudit = Boolean(readOnlyEntry)
    const canonicalCwd = readOnlyEntry?.canonicalCwd
    const task = (async () => {
      let recoveredFailure = false
      try {
        const execution = this.core.activeExecutions.getByRunId(runId)
        if (execution && !execution.enteredNativeAdapter && !execution.deliveryPossible)
          this.core.writes.discardBeforeDispatch(run)
        const formalCompleted = await this.core.freshness.complete(run, readOnlyEntry)
        await this.finalizeReadOnlyGitSnapshot(run)
        if (formalCompleted)
          this.core.publish(this.core.conversations.reconcileCompletedCollaboration(run.id))
        const summary = await this.core.writes.finish(run)
        if (this.core.disposed && !this.core.drainingForClose) return
        publishWorkspaceChangesFinishResult({
          conversations: this.core.conversations,
          publishIfOpen: (patch) => this.core.publish(patch),
          run,
          summary,
        })
        recoveredFailure = this.failedWorkspaceFinalizations.delete(runId)
        const activeExec = this.core.activeExecutions.getByRunId(runId)
        if (activeExec) activeExec.deferredWorkspaceFinalizeError = undefined
      } catch (error: unknown) {
        setBoundedMapEntry(this.failedWorkspaceFinalizations, 64, runId, {
          sessionId: run.sessionId,
          error,
        })
        throw error
      }
      if (recoveredFailure && !this.core.disposed) {
        const settledRun = this.core.conversations.findRun(runId)
        if (
          settledRun &&
          !['starting', 'running', 'recovering'].includes(settledRun.status) &&
          settledRun.controlDisposition !== 'abandoned' &&
          !this.core.activeExecutions.hasAnyExecution(settledRun.sessionId) &&
          !this.core.nativeObservations.has(runId)
        ) {
          this.core.sessionControlTools.onChildRunSettled(settledRun)
        }
      }
    })().finally(() => {
      if (this.finalizingWorkspaceChanges.get(runId)?.promise === task) {
        this.finalizingWorkspaceChanges.delete(runId)
        this.core.writes.retire(runId)
        if (!this.core.disposed) {
          if (this.failedWorkspaceFinalizations.has(runId)) {
            if (this.core.conversations.queueState(run.sessionId).input?.state === 'queued') {
              this.core.publish(
                this.core.conversations.pauseConversationQueue(
                  run.sessionId,
                  'Workspace changes or read-only audit could not be recorded. Resume when ready.',
                  undefined,
                  'conversation.queue.paused_execution_incomplete',
                ),
              )
            }
          }
          this.core.collaboration.schedulePendingRoutedContinuations()
          this.core.liveProjection.publishIfLiveBackgroundProjectionChanged(run.sessionId)
          if (
            readOnlyAudit &&
            canonicalCwd &&
            this.core.listeners.size &&
            !this.failedWorkspaceFinalizations.has(runId) &&
            !this.hasOverlappingReadOnlyAudit(canonicalCwd)
          ) {
            for (const id of this.core.interestedSessionIds) {
              if (id === run.sessionId) continue
              try {
                const peer = this.core.sessions.find(id)
                const project = peer && this.core.projects.find(peer.projectId)
                if (
                  peer &&
                  project &&
                  canonicalizePathSync(
                    this.core.resolveSessionWorkspaceRoot(peer, project).effectiveCwd,
                  ) === canonicalCwd
                )
                  this.core.publish(this.core.conversations.metadataPatch(id))
              } catch {
                // Peer projection cannot change the outcome of this audit.
              }
            }
          }
        }
      }
    })
    this.finalizingWorkspaceChanges.set(runId, {
      sessionId: run.sessionId,
      promise: task,
      readOnlyAudit,
      ...(canonicalCwd ? { canonicalCwd } : {}),
    })
    this.core.liveProjection.publishIfLiveBackgroundProjectionChanged(run.sessionId)
    return task
  }

  hasOverlappingReadOnlyAudit(canonicalRoot: string): boolean {
    for (const entry of this.finalizingWorkspaceChanges.values()) {
      if (
        entry.readOnlyAudit &&
        entry.canonicalCwd &&
        rootsOverlap(entry.canonicalCwd, canonicalRoot)
      )
        return true
    }
    return false
  }

  async awaitOverlappingReadOnlyAudits(canonicalRoot: string, signal?: AbortSignal): Promise<void> {
    while (this.hasOverlappingReadOnlyAudit(canonicalRoot)) {
      // oxlint-disable-next-line no-await-in-loop -- Re-verify after each audit wave in case a sibling audit started while waiting.
      await awaitOverlappingReadOnlyAuditEntries(
        this.finalizingWorkspaceChanges.values(),
        canonicalRoot,
        signal,
      )
    }
  }

  finalizingAuditSnapshots(): ReadonlyArray<{
    readonly runId: string
    readonly sessionId: string
    readonly readOnlyAudit: boolean
    readonly canonicalCwd?: string | undefined
    readonly promise: Promise<void>
  }> {
    return [...this.finalizingWorkspaceChanges.entries()].map(([runId, entry]) => ({
      runId,
      sessionId: entry.sessionId,
      readOnlyAudit: entry.readOnlyAudit,
      canonicalCwd: entry.canonicalCwd,
      promise: entry.promise,
    }))
  }

  isFinalizingWorkspaceChanges(runId: string, includeFailed = false): boolean {
    if (includeFailed && this.failedWorkspaceFinalizations.has(runId)) return true
    return this.finalizingWorkspaceChanges.has(runId)
  }

  isSessionFinalizingWorkspaceChanges(
    sessionId: string,
    ignoreFanoutBatchId?: string | null,
  ): boolean {
    for (const [runId, entry] of this.finalizingWorkspaceChanges.entries()) {
      if (entry.sessionId !== sessionId) continue
      if (ignoreFanoutBatchId) {
        const run = this.core.conversations.findRun(runId)
        if (run?.fanoutBatchId === ignoreFanoutBatchId) continue
      }
      return true
    }
    return false
  }

  finalizingWorkspaceRunForSession(sessionId: string): AgentRun | undefined {
    for (const [runId, entry] of this.finalizingWorkspaceChanges.entries()) {
      if (entry.sessionId !== sessionId) continue
      const run = this.core.conversations.findRun(runId)
      if (run) return run
    }
    return undefined
  }

  ownsFrozenSourceRoot(run: AgentRun): boolean {
    const saved = this.core.conversations.findRun(run.id)
    if (saved?.rolePersistence === 'ephemeral_cold') {
      return (
        !saved.forkSourceRunId &&
        saved.controlDisposition !== 'abandoned' &&
        saved.dispatchPhase !== 'ended'
      )
    }
    const binding = this.core.conversations.nativeContext(run.sessionId, run.agentId, run.roleId)
    // A merely prepared/failed replacement candidate is not committed source
    // ownership loss. Its previous live root keeps only its original grant.
    return Boolean(
      saved &&
      !saved.forkSourceRunId &&
      saved.controlDisposition !== 'abandoned' &&
      saved.dispatchPhase !== 'ended' &&
      this.core.conversations.latestAgentRun(run.sessionId, run.agentId, undefined, run.roleId)
        ?.id === run.id &&
      (!binding ||
        (binding.bindingGeneration === (run.bindingGeneration ?? 1) &&
          (!saved.nativeSessionId || binding.nativeSessionId === saved.nativeSessionId))),
    )
  }

  retireChangedSourceGrants(sessionId: string, agentId: RuntimeAgentId): void {
    for (const [runId, owner] of this.core.nativeObservations) {
      const saved = this.core.conversations.findRun(runId)
      if (
        !owner.sourceReader ||
        saved?.sessionId !== sessionId ||
        saved.agentId !== agentId ||
        this.ownsFrozenSourceRoot(saved)
      ) {
        continue
      }
      owner.adapter.retireSourceGrant?.(owner.sourceReader.identity)
      owner.sourceReader.retire()
      owner.sourceReader = undefined
    }
  }

  reconcileOwnedCompletedCollaboration(runId: string, receipt: CompletedNativeReceipt): void {
    if (this.core.disposed || !this.core.conversations.ownsNativeControl(runId)) return
    const run = this.core.conversations.findRun(runId)
    if (
      !run ||
      run.forkSourceRunId ||
      run.nativeTurnId !== receipt.nativeTurnId ||
      run.dispatchPhase !== 'ended' ||
      run.nativeOutcome !== 'completed'
    ) {
      return
    }
    if (run.rolePersistence !== 'ephemeral_cold') {
      const binding = this.core.conversations.nativeContext(run.sessionId, run.agentId, run.roleId)
      if (
        !binding ||
        binding.nativeSessionId !== run.nativeSessionId ||
        binding.bindingGeneration !== (run.bindingGeneration ?? 1)
      ) {
        return
      }
    }
    const patch = this.core.conversations.reconcileCompletedCollaboration(runId)
    if (patch) this.core.publish(patch)
  }

  private settleUnstartedAutoPausedRun(execution: ActiveExecution, run: AgentRun): void {
    if (
      this.core.disposed ||
      !execution.autoPausedByBreaker ||
      execution.stopRequested ||
      execution.enteredNativeAdapter ||
      execution.deliveryPossible
    ) {
      return
    }
    const live = this.core.conversations.findRun(run.id)
    if (!live || !['starting', 'running', 'recovering'].includes(live.status)) return
    this.core.publish(
      this.core.conversations.failRun(
        run.id,
        'transient_transport',
        'Loop breaker paused this execution before native dispatch.',
        true,
        { userStopped: false },
      ),
    )
    this.core.publish(this.core.conversations.recordNativeEffects(run.id, 'not_dispatched'))
  }

  ownsExecution(execution: ActiveExecution, runId: string): boolean {
    return (
      !this.core.disposed &&
      !execution.abortController.signal.aborted &&
      !execution.stopRequested &&
      this.core.activeExecutions.getByRunId(runId) === execution &&
      execution.run.id === runId
    )
  }

  private async executeAttempts(
    execution: ActiveExecution,
    run: AgentRun,
    promptEnvelope: AgentPromptEnvelope,
    cwd: string,
    settings: SessionSettings,
    executablePaths: Record<RuntimeAgentId, string>,
    timing: RunDispatchTiming,
    adapterReservation?: AdapterSlotReservation,
    expectedBackgroundHandoff?: ExpectedBackgroundHandoff,
    inheritedWrite?: InheritedWrite,
    consumedDelivery?: ConsumedClaudeDelivery,
  ): Promise<void> {
    const { stages } = timing
    if (expectedBackgroundHandoff) {
      const previous = this.core.nativeObservations.get(expectedBackgroundHandoff.runId)
      if (previous) previous.handoffToRunId = run.id
    }
    // Keep this Run's reserved adapter pinned across asynchronous preflight.
    execution.deliveryPossible = !!consumedDelivery
    if (promptEnvelope.delegationResolution) execution.promptEnvelope = promptEnvelope
    execution.enteredNativeAdapter = false
    if (execution.run.id !== run.id) execution.adapter = undefined
    execution.streamBuffer = undefined
    execution.lastArchiver = undefined
    recordDiagnostic({
      operation: 'send',
      scope: 'run',
      phase: 'started',
      sessionId: run.sessionId,
      runId: run.id,
      agentId: run.agentId,
    })
    let context: ReturnType<ConversationRuntimeCore['conversations']['nativeContext']>
    const broker = this.core.contextBroker
    const peerAssistanceAllowed = false
    const signal = execution.abortController.signal
    const isEphemeralCold = run.rolePersistence === 'ephemeral_cold'
    const writableSynthesis =
      run.runPurpose === 'delegation_synthesis' && run.turnWriteAccess === 'write'
    const failBeforeAttach = () => {
      execution.adapter?.closeUnattachedSuccessor?.(run.id)
      if (this.core.disposed) return
      this.core.workspaceChanges?.observeUncertainEffects(run.id)
      if (this.core.conversations.findRun(run.id)?.nativeEffectsState === 'pending')
        this.core.publish(
          this.core.conversations.recordNativeEffects(run.id, 'unknown', 'successor_attach_failed'),
        )
    }
    let adapter: AgentAdapter
    try {
      context = isEphemeralCold
        ? undefined
        : this.core.conversations.nativeContext(run.sessionId, run.agentId, run.roleId)
      const freshnessStart = performance.now()
      try {
        await this.core.freshness.prepare(run, cwd, promptEnvelope, signal)
      } finally {
        stages.freshnessMs = elapsedMs(freshnessStart)
      }
      signal.throwIfAborted()
      if (
        run.runPurpose === 'delegation_synthesis' &&
        this.core.conversations.writes.freshnessDeferred(run.id)
      )
        this.core.freshness.narrow(run, cwd, promptEnvelope)
      const preStartReadOnly = preStartIsReadOnly(this.core, run, settings)
      const canonicalWriteCwd = preStartReadOnly ? undefined : canonicalizePathSync(cwd)
      if (canonicalWriteCwd) {
        await this.awaitOverlappingReadOnlyAudits(canonicalWriteCwd, signal)
        this.activeWriteCheckouts.set(run.id, canonicalWriteCwd)
        this.markWorkspaceMutation(canonicalWriteCwd, run.id)
      }
      if (!preStartReadOnly && !inheritedWrite) {
        const writesStart = performance.now()
        try {
          await this.core.writes.start(run, cwd, signal)
        } finally {
          stages.writesStartMs = elapsedMs(writesStart)
        }
      }
      const adapterStart = performance.now()
      try {
        adapter = await this.core.adapterFor(
          run.sessionId,
          run.agentId,
          executablePaths[run.agentId],
          signal,
          cwd,
          (acquired) => {
            execution.adapter = acquired
          },
          runAdapterSlotSuffix(run),
          adapterReservation,
        )
      } finally {
        stages.adapterMs = elapsedMs(adapterStart)
      }
      if (canonicalWriteCwd) {
        await this.awaitOverlappingReadOnlyAudits(canonicalWriteCwd, signal)
      }
      this.core.archiveAndQuit.nativeMetadataChanged()
      if (!isEphemeralCold) {
        const currentBinding = this.core.conversations.nativeContext(
          run.sessionId,
          run.agentId,
          run.roleId,
        )
        if (
          currentBinding &&
          (this.core.gate.isBindingContinuationBlockingSend(currentBinding) ||
            currentBinding.bindingGeneration !== run.bindingGeneration ||
            (run.nativeSessionId && currentBinding.nativeSessionId !== run.nativeSessionId))
        ) {
          throw new RunOperationConflictError(
            'The native binding is no longer ready for this prepared task.',
          )
        }
      }
      if (!this.ownsExecution(execution, run.id)) {
        if (consumedDelivery) failBeforeAttach()
        else this.settleUnstartedAutoPausedRun(execution, run)
        return
      }
      if (!isEphemeralCold) this.retireChangedSourceGrants(run.sessionId, run.agentId)
      if (this.core.nativeObservations.size >= 40 && !this.core.nativeObservations.has(run.id)) {
        throw new NativeCapacityError('Native observation capacity is occupied.')
      }
    } catch (error) {
      if (this.core.disposed) return
      if (consumedDelivery) failBeforeAttach()
      if (
        !consumedDelivery &&
        execution.autoPausedByBreaker &&
        !execution.stopRequested &&
        !execution.enteredNativeAdapter
      ) {
        this.settleUnstartedAutoPausedRun(execution, run)
        return
      }
      const saved = this.core.conversations.findRun(run.id)
      if (
        isRequestedStopCancellationError(error, signal, execution.stopRequested) &&
        saved?.status === 'interrupted' &&
        isStopFailure(saved.failureKind)
      ) {
        if (!consumedDelivery && saved.nativeEffectsState === 'pending') {
          this.core.publish(
            this.core.conversations.recordNativeEffects(
              run.id,
              'not_dispatched',
              'stopped_before_native_dispatch',
            ),
          )
        }
        return
      }
      const failure = classifyAgentError(error)
      if (!signal.aborted) broker.reportFanoutFailure(run, promptEnvelope, 'adapter', error)
      this.core.conversations.finishCollaboration(run.id, false, failure.message)
      if (saved && ['starting', 'running', 'recovering', 'interrupted'].includes(saved.status)) {
        try {
          this.core.publish(
            this.core.conversations.failRun(run.id, failure.kind, failure.message, false),
          )
        } catch (conflict) {
          if (!(conflict instanceof RunOperationConflictError)) throw conflict
        }
        if (!consumedDelivery && error instanceof NativeCapacityError) {
          this.core.publish(
            this.core.conversations.recordNativeEffects(
              run.id,
              'not_dispatched',
              'native_capacity_not_started',
            ),
          )
        }
      }
      return
    }
    const observation = createRunObservation(this.core, {
      run,
      execution,
      promptEnvelope,
      adapter,
      priorSessionId: context?.nativeSessionId,
      isEphemeralCold,
      peerAssistanceAllowed,
      consumedSuccessor: !!consumedDelivery,
      releaseWriteCheckout: () => this.activeWriteCheckouts.delete(run.id),
    })
    let skillTurn: import('../pact-skills/skill-mcp').PactSkillTurn | undefined
    const { owner, stillOwned, currentControl, hasRunBackground, dispatch } = observation
    const { archiver, generation } = owner
    let resumingReview = false
    let isSideChat = false
    const interactionOwner = (strictFrozenReadOnly?: boolean) => ({
      id: run.id,
      sessionId: run.sessionId,
      agentId: run.agentId,
      roleId: run.roleId ?? LEAD_ROLE_ID,
      rolePersistence: run.rolePersistence,
      bindingGeneration: run.bindingGeneration ?? 1,
      executorId: this.core.conversations.findRun(run.id)?.executorId,
      ...(strictFrozenReadOnly ? { strictFrozenReadOnly: true } : {}),
      valid: () => stillOwned() && (currentControl() || Boolean(hasRunBackground())),
    })

    try {
      const delegatedWorkflow = promptEnvelope.delegatedWorkflowSources
      const frozenAuthorization = run.delegationId
        ? undefined
        : this.core.conversations.collaborationTurnAuthorization(run.id)
      if (
        frozenAuthorization?.replyIntentBasis?.kind === 'ask_only' &&
        frozenAuthorization.stage !== 'reply'
      ) {
        throw new AgentExecutionError(
          'protocol_error',
          'Persisted ask-only authorization requires a read-only reply stage and cannot be dispatched.',
          false,
        )
      }
      this.core.publish(this.core.conversations.updateAttempt(run.id, 1, false))
      this.core.sessionControlTools.notifyParentSessionsOfChildUpdate(run.sessionId)
      const frozenWorkflow = run.delegationId
        ? undefined
        : this.core.conversations.collaboration(run.sessionId, run.id, false)
      promptEnvelope.collaboration = frozenWorkflow
        ? this.core.conversations.collaborationPromptState(frozenWorkflow)
        : undefined
      promptEnvelope.collaborationAuthorization = frozenAuthorization
      const skipChatHandoff = run.contextMode !== 'incremental_handoff'
      const suppressDelegatedRootInput = Boolean(skipChatHandoff && run.delegationId)
      promptEnvelope.contextMode = run.contextMode
      const originalInputBatch = suppressDelegatedRootInput
        ? undefined
        : this.core.conversations.inputBatchForRun(run.id)
      promptEnvelope.inputBatchRef = suppressDelegatedRootInput
        ? undefined
        : (originalInputBatch ?? promptEnvelope.inputBatchRef)
      promptEnvelope.requiredInputScopeRef =
        promptEnvelope.collaborationAuthorization?.sourceManifestRef ?? undefined
      if (suppressDelegatedRootInput) {
        promptEnvelope.comments = []
      } else {
        broker.inlineCurrentComments(promptEnvelope, {
          sessionId: run.sessionId,
          runId: run.id,
          batchId: promptEnvelope.inputBatchRef?.id,
        })
      }
      const runSession = this.core.sessions.find(run.sessionId)
      isSideChat = Boolean(runSession?.parentSessionId)
      const authorizedCutoffIds =
        skipChatHandoff || delegatedWorkflow
          ? []
          : broker.authorizedCutoffsForEnvelope(run, promptEnvelope, isSideChat)
      dispatch.injectedCutoffIds =
        consumedDelivery?.injectedCutoffIds ??
        (skipChatHandoff || delegatedWorkflow
          ? []
          : broker.attachCutoffSupplement(
              run.sessionId,
              run.agentId,
              run.bindingGeneration ?? 1,
              promptEnvelope,
              authorizedCutoffIds,
              {
                roleId: run.roleId,
                ephemeralCold: isEphemeralCold,
                isSideChat,
                isCleanBrief: skipChatHandoff,
                delegationId: run.delegationId,
              },
            ))
      if (promptEnvelope.collaboration && !promptEnvelope.collaborationBasis) {
        promptEnvelope.collaborationBasis = await loadCollaborationBasis(
          this.core.conversations,
          this.core.images,
          promptEnvelope.collaboration,
          promptEnvelope.message.id,
          signal,
        )
      }
      let assertFreshAtDispatch: (() => void) | undefined
      if (run.turnWriteAccess === 'write' || run.runPurpose === 'delegation_synthesis') {
        assertFreshAtDispatch = await this.core.freshness.assertDispatch(
          run,
          cwd,
          promptEnvelope,
          signal,
        )
        if (preStartIsReadOnly(this.core, run, settings)) this.activeWriteCheckouts.delete(run.id)
      }
      const resolvedRoleConfig = resolveSessionRoleConfig(settings, run.agentId, run.roleId)
      const effectiveRoleId = run.roleId ?? resolvedRoleConfig.roleId
      const effectiveRoleSlug = run.roleSlug ?? resolvedRoleConfig.roleSlug
      const effectiveRoleCapability = run.roleCapability ?? resolvedRoleConfig.roleCapability
      const isDirectFrozenWorkflow = collaborationReadOnly(
        promptEnvelope.collaboration,
        promptEnvelope.collaborationAuthorization,
      )
      const effectiveTurnWriteAccess =
        execution.strictFrozenResume ||
        run.turnWriteAccess === 'read_only' ||
        effectiveRoleCapability === 'read_only' ||
        isDirectFrozenWorkflow
          ? 'read_only'
          : 'write'
      const effectiveRolePersistence =
        run.rolePersistence ??
        deriveRolePersistence(effectiveRoleId, effectiveRoleCapability, effectiveTurnWriteAccess, {
          collaborationStage:
            promptEnvelope.collaborationAuthorization?.stage ?? promptEnvelope.collaboration?.stage,
          delegated: Boolean(run.delegationId),
        })
      const effectiveSubagentDepth: 0 | 1 = run.delegationId ? 1 : 0
      const effectiveModel = run.model ?? resolvedRoleConfig.model
      const effectiveEffort = run.effort ?? resolvedRoleConfig.effort
      const effectiveSpeed = run.speed ?? resolvedRoleConfig.speed

      const configuredLeadWrite =
        effectiveRoleId === LEAD_ROLE_ID && (settings.lead.capability ?? 'write') === 'write'
      const downgradedLead =
        effectiveRoleId === LEAD_ROLE_ID &&
        (effectiveRoleCapability === 'write' ||
          (run.runPurpose === 'delegation_synthesis' && configuredLeadWrite)) &&
        effectiveTurnWriteAccess === 'read_only'
      const delegatedParentRun =
        run.delegationId && effectiveRoleId !== LEAD_ROLE_ID
          ? (() => {
              const del = this.core.conversations.getRoleDelegation(run.delegationId)
              return del ? this.core.conversations.findRun(del.parentRunId) : undefined
            })()
          : undefined
      const delegatedParentStrictFrozen =
        delegatedParentRun?.runPurpose === 'delegation_synthesis' &&
        this.core.conversations.delegationResumeFacts(delegatedParentRun.id).strictFrozenResume
      const isFrozenWorkflow =
        isDirectFrozenWorkflow ||
        Boolean(
          delegatedWorkflow &&
          !['implement', 'repair', 'collaborate'].includes(delegatedWorkflow.stage),
        )
      const frozenByScope =
        delegatedParentStrictFrozen ||
        execution.strictFrozenResume ||
        isFrozenWorkflow ||
        Boolean(run.delegationId && effectiveRoleId === LEAD_ROLE_ID)
      const historyFrozenByScope =
        delegatedParentStrictFrozen ||
        Boolean(execution.workflowOrSideChatFrozenResume) ||
        isFrozenWorkflow ||
        Boolean(run.delegationId && effectiveRoleId === LEAD_ROLE_ID)
      // A write lease or pending input limits execution without narrowing main-chat history.
      // Live Claude background handoffs and synthesis downgrades must keep strictFrozenReadOnly + blocking hooks because the resident Query may be startupWriteCapable.
      // Ordinary foreground Lead turns downgraded solely by a checkout write lease run as roleReadOnly so Bash/MCP remain available while direct file edits are paused.
      const liveHandoffOrSynthesisDowngrade =
        downgradedLead &&
        (Boolean(expectedBackgroundHandoff) || run.runPurpose === 'delegation_synthesis')
      const strictFrozenReadOnly = frozenByScope || liveHandoffOrSynthesisDowngrade
      const freshnessNarrowedSynthesis =
        writableSynthesis && effectiveTurnWriteAccess === 'read_only'
      const runAccessReason = (): NonNullable<DiagnosticEvent['runAccess']>['reason'] => {
        if (effectiveTurnWriteAccess === 'write') return 'writable'
        if (isFrozenWorkflow || execution.workflowOrSideChatFrozenResume)
          return 'workflow_or_side_chat'
        if (delegatedParentStrictFrozen) return 'parent_readonly'
        if (execution.freezeReason === 'pending_writer') return 'pending_write_delegation'
        if (
          execution.freezeReason === 'pending_input' ||
          execution.freezeReason === 'unhandled_user_input'
        )
          return 'unhandled_user_input'
        if (expectedBackgroundHandoff && downgradedLead) return 'live_background_handoff'
        if (freshnessNarrowedSynthesis) return 'freshness_narrowed'
        if (
          effectiveRoleCapability === 'read_only' &&
          !(run.runPurpose === 'delegation_synthesis' && configuredLeadWrite)
        )
          return 'role_configured_readonly'
        if (run.runPurpose === 'delegation_synthesis') {
          const id = promptEnvelope.delegationResolution?.delegationId
          const delegation = id ? this.core.conversations.getRoleDelegation(id) : undefined
          return delegation &&
            this.core.conversations.findRun(delegation.parentRunId)?.turnWriteAccess === 'read_only'
            ? 'parent_readonly'
            : 'write_lease_unavailable'
        }
        return downgradedLead ? 'write_lease_unavailable' : 'parent_readonly'
      }
      const runAccess: DiagnosticEvent['runAccess'] = {
        purpose: run.runPurpose ?? 'ordinary',
        writeAccess: effectiveTurnWriteAccess,
        readOnlyTier:
          effectiveTurnWriteAccess === 'write'
            ? 'none'
            : strictFrozenReadOnly
              ? 'strict_frozen'
              : 'role_read_only',
        reason: runAccessReason(),
        ...(execution.intentChanged !== undefined
          ? { intentChanged: execution.intentChanged }
          : {}),
      }
      const strictFrozenHistoryScope = historyFrozenByScope || freshnessNarrowedSynthesis
      const access =
        consumedDelivery?.historyAccess ??
        broker.historyAccess(
          run,
          promptEnvelope,
          Boolean(runSession && !isSideChat),
          run.fanoutBatchId && run.delegationId
            ? this.core.delegations.fanoutContextCutoff(run.sessionId, run.fanoutBatchId)
                ?.messageThroughSequence
            : undefined,
          strictFrozenHistoryScope,
        )
      const { history, allowSessionSearch, maxSearchSequence } = access
      promptEnvelope.hasSessionHistory = !!history
      dispatch.workspaceSyncThroughSeq =
        consumedDelivery?.workspaceSyncThroughSeq ??
        broker.prepareDelivery(run, promptEnvelope, signal, access)
      const needsGrant = broker.needsSourceGrant(promptEnvelope, authorizedCutoffIds)
      promptEnvelope.sourceGrant = needsGrant ? { runId: run.id, grant: generation } : undefined
      if (promptEnvelope.sourceGrant) {
        owner.sourceReader = new FrozenSourceReader(
          promptEnvelope.sourceGrant,
          run.sessionId,
          this.core.conversations,
          () => stillOwned() && !signal.aborted && this.ownsFrozenSourceRoot(run),
          () => execution.promptEnvelope?.inputBatchRef?.id ?? promptEnvelope.inputBatchRef?.id,
          {
            agentId: run.agentId,
            signal,
            originalBatchId: originalInputBatch?.id,
            authorizedCutoffIds,
            images: this.core.images,
            allowSessionSearch,
            maxSearchSequence,
            history,
          },
        )
      }
      const isTriageRun = run.runPurpose === 'incremental_triage'
      const isPersistentCodexLead =
        !isTriageRun &&
        run.agentId === 'codex' &&
        effectiveRoleId === LEAD_ROLE_ID &&
        effectiveRolePersistence === 'persistent'
      const codexLeadInstructions = isPersistentCodexLead
        ? (resolvedRoleConfig.instructions ?? '').trim()
        : undefined
      const effectiveRoleInstructions = isTriageRun
        ? ''
        : buildRoleInstructions(
            isPersistentCodexLead ? undefined : resolvedRoleConfig.instructions,
            effectiveTurnWriteAccess === 'read_only' &&
              !strictFrozenReadOnly &&
              !run.delegationId &&
              !(downgradedLead && run.agentId === 'claude'),
            !run.delegationId && effectiveRoleId !== LEAD_ROLE_ID,
            {
              isLead: effectiveRoleId === LEAD_ROLE_ID,
              isClarification: run.runPurpose === 'delegation_clarification',
              // Claude receives temporary checkout lock notices ephemerally in `promptMessages`
              // so sticky `systemPrompt` / `ClaudeSessionReuseSignature.configHash` stay intact
              // for subsequent live-background handoffs.
              temporaryCheckoutLock:
                downgradedLead &&
                !strictFrozenReadOnly &&
                !run.delegationId &&
                run.agentId !== 'claude',
            },
          )
      const budgetRoleInstructions = [codexLeadInstructions, effectiveRoleInstructions]
        .filter(Boolean)
        .join('\n\n')
      const resumeResolution = context?.nativeSessionId
        ? undefined
        : this.core.conversations.resolveDelegationResumeForRun(run)
      if (resumeResolution?.kind === 'invalid') {
        recordResumeRejection(
          run,
          run.delegationId ? 'delegated' : 'direct',
          resumeResolution.failure,
        )
        throw new AgentExecutionError('context_resume_failed', resumeResolution.message, false)
      }
      resumingReview = resumeResolution?.kind === 'resume'
      const effectiveNativeSessionId =
        context?.nativeSessionId ??
        (resumeResolution?.kind === 'resume' ? resumeResolution.nativeSessionId : undefined)
      const hasReviewOrInputCmd = collaborationReviewOrInputCommand(
        promptEnvelope.collaboration,
        promptEnvelope.collaborationAuthorization,
      )

      if (
        this.core.pactSkills &&
        !isTriageRun &&
        run.runPurpose !== 'delegation_clarification' &&
        !(isSideChat && hasReviewOrInputCmd)
      ) {
        const pins =
          effectiveRoleId === LEAD_ROLE_ID
            ? settings.lead.pinnedSkills
            : settings.roles.find((role) => role.id === effectiveRoleId)?.pinnedSkills
        const canProposeSkillChange =
          !isSideChat &&
          effectiveRoleId === LEAD_ROLE_ID &&
          effectiveSubagentDepth === 0 &&
          !run.delegationId &&
          !run.fanoutBatchId &&
          (run.runPurpose ?? 'ordinary') === 'ordinary' &&
          effectiveRoleCapability === 'write' &&
          effectiveTurnWriteAccess === 'write' &&
          !strictFrozenReadOnly &&
          run.contextMode !== 'clean_brief' &&
          isLeadSessionControlWriteStageAllowed({
            stage: frozenAuthorization?.stage ?? promptEnvelope.collaboration?.stage,
            openMode: promptEnvelope.collaboration
              ? isCollaborationOpenMode(promptEnvelope.collaboration)
              : undefined,
            replyIntentKind: frozenAuthorization?.replyIntentBasis?.kind,
            isReviewCommand: hasReviewOrInputCmd,
          }) &&
          this.core.conversations.readRunTriggerOriginHopDepth(run.id) === 0
        skillTurn = await this.core.skills.prepareSkillTurn({
          canProposeSkillChange,
          runId: run.id,
          sessionId: run.sessionId,
          cwd,
          pins: pins ?? [],
          signal,
          isCurrent: () => stillOwned() && currentControl() && !owner.foregroundExited,
          onLoaded: async (skill) => {
            const { scope, name, id: skillId, contentHash } = skill
            const turnId = this.core.conversations.findRun(run.id)?.nativeTurnId ?? run.id
            await archiver.admitEvent(
              {
                type: 'tool.completed',
                agentId: run.agentId,
                turnId,
                toolCallId: `pact-skill:${skillId}:${contentHash}`,
                toolName: 'pact:skill_loaded',
                title: name,
                detail: JSON.stringify({ scope, name, skillId, contentHash }),
                outcome: 'completed',
              },
              'foreground',
              signal,
            )
          },
        })
        signal.throwIfAborted()
      }
      if (skillTurn?.availablePactSkills)
        promptEnvelope.availablePactSkills = skillTurn.availablePactSkills
      else delete promptEnvelope.availablePactSkills

      execution.strictFrozenReadOnly = strictFrozenReadOnly
      execution.promptEnvelope = promptEnvelope
      broker.checkFanoutBudget(promptEnvelope, run.agentId, budgetRoleInstructions)
      adapter.preflightPrompt?.({
        runId: run.id,
        sessionId: run.sessionId,
        ...(isSideChat ? { isSideChat: true } : {}),
        roleId: effectiveRoleId,
        roleSlug: effectiveRoleSlug,
        roleCapability: effectiveRoleCapability,
        rolePersistence: effectiveRolePersistence,
        persistNativeThread: run.persistNativeThread,
        turnWriteAccess: effectiveTurnWriteAccess,
        strictFrozenReadOnly,
        subagentDepth: effectiveSubagentDepth,
        ...(run.delegationId ? { delegationId: run.delegationId } : {}),
        ...(effectiveRoleInstructions ? { roleInstructions: effectiveRoleInstructions } : {}),
        ...(codexLeadInstructions !== undefined ? { leadInstructions: codexLeadInstructions } : {}),
        cwd,
        promptEnvelope,
        ...(effectiveNativeSessionId ? { nativeSessionId: effectiveNativeSessionId } : {}),
        permissionMode: run.permissionMode,
        peerAssistanceAllowed,
        model: effectiveModel,
        effort: effectiveEffort,
        speed: effectiveSpeed,
      })
      const titleSource = runSession?.titleSource
      if (
        effectiveSubagentDepth === 0 &&
        (titleSource === 'placeholder' || titleSource === 'local') &&
        !this.core.conversations.forkOperation(run.sessionId)
      ) {
        promptEnvelope.requestSessionTitle = true
      }
      promptEnvelope.targetAgentId = run.agentId

      const leadDelegationPolicy = resolveLeadDelegationPolicy({
        roleId: run.roleId ?? LEAD_ROLE_ID,
        subagentDepth: run.delegationId ? 1 : 0,
        isSideChat,
        stage:
          promptEnvelope.collaborationAuthorization?.stage ?? promptEnvelope.collaboration?.stage,
        openMode: promptEnvelope.collaboration
          ? isCollaborationOpenMode(promptEnvelope.collaboration)
          : undefined,
        replyIntentKind: promptEnvelope.collaborationAuthorization?.replyIntentBasis?.kind,
        isReviewCommand: collaborationReviewMode(
          promptEnvelope.collaboration,
          promptEnvelope.collaborationAuthorization,
        ),
      })
      const forbidWriteRolesForLead =
        execution.strictFrozenResume === true || leadDelegationPolicy === 'read_only_only'
      const { attachDroppedSuggestedPaths, toDelegationPayload } = createRunDelegationPortHelpers({
        core: this.core,
        run,
        roles: settings.roles,
        cwd,
        strictFrozenReadOnly,
        forbidWriteRolesForLead,
      })
      const assertPermissionCurrent =
        isSideChat && !strictFrozenReadOnly && !consumedDelivery
          ? () => {
              const current = this.core.sessions.find(run.sessionId)
              if (
                !current?.parentSessionId ||
                current.status === 'archived' ||
                current.settings.lead.permissionMode !== run.permissionMode
              )
                throw new NativeInputWithheldError('Side chat permission changed before dispatch.')
            }
          : undefined
      const ports = observation.ports(effectiveRoleId, assertPermissionCurrent)
      if (ports.lifecycle && isPersistentCodexLead) {
        ports.lifecycle.readDeliveredInstructionsSha256 = (nativeSessionId, bindingGen) =>
          this.core.conversations.getDeliveredInstructionsSha256(run.sessionId, effectiveRoleId, {
            bindingGeneration: bindingGen ?? run.bindingGeneration ?? 1,
            nativeSessionId,
          })
        ports.lifecycle.recordDeliveredInstructionsSha256 = (
          nativeSessionId,
          sha256,
          bindingGen,
        ) => {
          this.core.conversations.recordDeliveredInstructionsSha256({
            sessionId: run.sessionId,
            roleId: effectiveRoleId,
            bindingGeneration: bindingGen ?? run.bindingGeneration ?? 1,
            nativeSessionId,
            sha256,
          })
        }
      }
      if (inheritedWrite) {
        if (!ports.lifecycle || !expectedBackgroundHandoff || effectiveTurnWriteAccess !== 'write')
          throw new ClaudeHandoffUnavailableError('Lead write access changed during preparation.')
        ports.lifecycle.prepareBackgroundHandoff = (handoffSignal) =>
          this.core.writes.prepareHandoff(
            run,
            expectedBackgroundHandoff,
            inheritedWrite,
            handoffSignal,
          )
      } else if (
        ports.lifecycle &&
        expectedBackgroundHandoff &&
        !isSideChat &&
        effectiveRoleId === LEAD_ROLE_ID &&
        run.rolePersistence === 'persistent' &&
        run.agentId === 'claude'
      ) {
        ports.lifecycle.prepareBackgroundHandoff = (handoffSignal) =>
          this.core.writes.prepareReadOnlyHandoff(run, expectedBackgroundHandoff, handoffSignal)
      }
      const host: RunExecutionHost = {
        ...ports,
        workflow: delegatedWorkflow
          ? { sourceReader: owner.sourceReader }
          : {
              sourceReader: owner.sourceReader,
              getPlanCheckpoint: (nativeSessionId) =>
                stillOwned()
                  ? this.core.conversations.workflowPlanCheckpoint(run.id, nativeSessionId)
                  : undefined,
              recordPlan: (plan) => {
                if (stillOwned()) this.core.conversations.recordWorkflowPlan(run.id, plan)
              },
              recordOpenPlanFinalIntent: (intent) => {
                if (!stillOwned()) {
                  throw new RunOperationConflictError(
                    'This open-mode run is no longer owned; plan publish intent was rejected.',
                  )
                }
                const committed = this.core.conversations.recordOpenPlanFinalIntent(run.id, intent)
                if (committed === undefined) {
                  throw new RunOperationConflictError(
                    'Failed to persist open-mode plan publish intent for this run.',
                  )
                }
                return true
              },
              recordPlanRetained: (plan) => {
                if (stillOwned()) this.core.conversations.recordWorkflowPlanRetained(run.id, plan)
              },
              recordPlanUnavailable: () => {
                if (stillOwned()) this.core.conversations.recordWorkflowPlanUnavailable(run.id)
              },
              recordReview: (verdict) => {
                if (stillOwned()) this.core.conversations.recordWorkflowReview(run.id, verdict)
              },
              recordInputResult: (outcome) => {
                if (stillOwned()) this.core.conversations.recordWorkflowInputResult(run.id, outcome)
              },
              validateDelegation:
                leadDelegationPolicy === 'none'
                  ? undefined
                  : (req) =>
                      stillOwned()
                        ? attachDroppedSuggestedPaths(
                            this.core.conversations.validateRoleDelegation(
                              toDelegationPayload(req),
                            ),
                            req.suggestedPaths,
                          )
                        : {
                            ok: false as const,
                            code: 'unauthorized_caller' as const,
                            message: 'This delegation request belongs to a retired Lead turn.',
                            nextStep: 'Finish this turn without delegating.',
                          },
              enqueueDelegation:
                leadDelegationPolicy === 'none'
                  ? undefined
                  : (req) =>
                      stillOwned()
                        ? attachDroppedSuggestedPaths(
                            this.core.conversations.enqueueRoleDelegation({
                              ...toDelegationPayload(req),
                              nativeCallId: req.nativeCallId,
                            }),
                            req.suggestedPaths,
                          )
                        : {
                            ok: false as const,
                            code: 'unauthorized_caller' as const,
                            message: 'This delegation request belongs to a retired Lead turn.',
                            nextStep: 'Finish this turn without delegating.',
                          },
              hasEnqueuedDelegation:
                leadDelegationPolicy === 'none'
                  ? undefined
                  : (nativeCallId) =>
                      this.core.conversations.hasEnqueuedRoleDelegation(run.id, nativeCallId),
              enqueueWakeDelegation:
                leadDelegationPolicy === 'none'
                  ? undefined
                  : (req) => {
                      if (
                        this.core.disposed ||
                        this.core.gate.nativeQuitSealed() ||
                        this.core.nativeObservations.get(run.id) !== owner
                      ) {
                        return {
                          ok: false as const,
                          code: 'unauthorized_caller' as const,
                          message:
                            'This background wake delegation belongs to a released Lead turn.',
                          nextStep: 'Finish this wake notification without delegating.',
                        }
                      }
                      if (
                        this.core.activeExecutions
                          .forSession(run.sessionId)
                          .some((entry) => entry.run.id !== run.id && !isDelegatedReader(entry.run))
                      ) {
                        return {
                          ok: false as const,
                          code: 'turn_superseded' as const,
                          message: 'A newer active turn has superseded this background wake.',
                          nextStep:
                            'Do not delegate from this background notification; wait for the next user turn.',
                        }
                      }
                      const enqueued = this.core.conversations.enqueueWakeRoleDelegation({
                        ...toDelegationPayload(req),
                        nativeCallId: req.nativeCallId,
                      })
                      if (enqueued.ok) {
                        this.core.collaboration.schedulePendingRoutedContinuations()
                        try {
                          this.core.publish(this.core.conversations.metadataPatch(run.sessionId))
                        } catch {
                          // Best-effort live projection publish after durable wake delegation staging.
                        }
                      }
                      return attachDroppedSuggestedPaths(enqueued, req.suggestedPaths)
                    },
            },
        interactions: {
          ...(run.permissionMode === 'full' || strictFrozenReadOnly
            ? {}
            : {
                requestPermission: (request, ioSignal) =>
                  this.core.interactions.requestNativePermission(
                    interactionOwner(strictFrozenReadOnly),
                    request,
                    ioSignal,
                  ),
              }),
          requestUserInput: (request, ioSignal) =>
            this.core.interactions.requestNativeUserInput(
              interactionOwner(strictFrozenReadOnly),
              request,
              ioSignal,
            ),
        },
        codeTrail: canPresentCodeTrail({
          roleId: effectiveRoleId,
          subagentDepth: effectiveSubagentDepth,
          isSideChat,
          delegationId: run.delegationId,
          runPurpose: run.runPurpose,
          hasReviewTool: hasReviewOrInputCmd,
          stage:
            promptEnvelope.collaborationAuthorization?.stage ?? promptEnvelope.collaboration?.stage,
        })
          ? createCodeTrailPort(this.core, run, signal, () => stillOwned() && !signal.aborted)
          : undefined,
        taskControl: buildTaskControl(this.core, run, owner, () => stillOwned() && !signal.aborted),
        sessionControl: buildRunSessionControlPort({
          skillTurn,
          core: this.core,
          run,
          effectiveRoleId,
          effectiveSubagentDepth,
          effectiveRoleCapability,
          effectiveTurnWriteAccess,
          isSideChat,
          strictFrozenReadOnly,
          hasReviewOrInputCmd,
          maxSearchSequence,
          collaborationStage: promptEnvelope.collaboration?.stage,
          collaborationOpenMode: promptEnvelope.collaboration
            ? isCollaborationOpenMode(promptEnvelope.collaboration)
            : undefined,
          replyIntentKind: promptEnvelope.collaborationAuthorization?.replyIntentBasis?.kind,
          roles: settings.roles,
          signal,
          isTurnActive: () => stillOwned() && !signal.aborted,
        }),
      }

      promptEnvelope.worktreeExitHint = host.sessionControl?.canExitWorktree
        ? worktreeExitHint
        : undefined
      const allowCrossSessionRead = Boolean(
        host.sessionControl &&
        !host.sessionControl.skillsOnly &&
        !host.sessionControl.canReadParentSession,
      )
      execution.allowCrossSessionRead = allowCrossSessionRead
      if (promptEnvelope.conversationAttachments?.length) {
        promptEnvelope.allowCrossSessionRead = allowCrossSessionRead
      }

      const runInput: AgentRunInput = {
        consumedSuccessor: !!consumedDelivery,
        runPurpose: run.runPurpose,
        requireBlockingReadOnlyHook:
          (liveHandoffOrSynthesisDowngrade || execution.strictFrozenResume === true) &&
          !isSideChat &&
          !isDirectFrozenWorkflow &&
          !run.delegationId,
        backgroundOperation: execution.background,
        host,
        runId: run.id,
        sessionId: run.sessionId,
        ...(isSideChat ? { isSideChat: true } : {}),
        ...(expectedBackgroundHandoff ? { expectedBackgroundHandoff } : {}),
        roleId: effectiveRoleId,
        roleSlug: effectiveRoleSlug,
        roleCapability: effectiveRoleCapability,
        rolePersistence: effectiveRolePersistence,
        persistNativeThread: run.persistNativeThread,
        turnWriteAccess: effectiveTurnWriteAccess,
        strictFrozenReadOnly,
        subagentDepth: effectiveSubagentDepth,
        ...(run.delegationId ? { delegationId: run.delegationId } : {}),
        ...(effectiveRoleInstructions ? { roleInstructions: effectiveRoleInstructions } : {}),
        ...(codexLeadInstructions !== undefined ? { leadInstructions: codexLeadInstructions } : {}),
        permissionMode: run.permissionMode,
        ...(effectiveNativeSessionId ? { nativeSessionId: effectiveNativeSessionId } : {}),
        nativeGeneration: generation,
        bindingGeneration: run.bindingGeneration ?? 1,
        peerAssistanceAllowed,
        cwd,
        promptEnvelope,
        model: effectiveModel,
        effort: effectiveEffort,
        speed: effectiveSpeed,
      }

      const runProject = runSession ? this.core.projects.find(runSession.projectId) : undefined
      const stage = promptEnvelope.collaborationAuthorization?.stage
      const formal = stage === 'code_review' || stage === 'plan_review'
      if (
        effectiveTurnWriteAccess === 'read_only' &&
        (!isSideChat || !strictFrozenReadOnly) &&
        runProject?.kind === 'git' &&
        !this.readOnlyGitSnapshots.has(run.id)
      ) {
        this.inFlightReadOnlyBaselines.add(run.id)
        const baselineStart = performance.now()
        try {
          const canonicalAuditCwd = canonicalizePathSync(cwd)
          const isOwnedAndOpen = () => this.ownsExecution(execution, run.id)
          const shareBaseline =
            run.fanoutBatchId &&
            run.runPurpose === 'delegated_specialist' &&
            isDelegatedReader(run) &&
            !formal &&
            canonicalAuditCwd === cwd &&
            isOwnedAndOpen()
          await prepareReadOnlyGitAuditBaseline({
            snapshots: this.readOnlyGitSnapshots,
            activeWriteCheckouts: this.activeWriteCheckouts,
            conversations: this.core.conversations,
            publishIfOpen: (patch) => this.core.publish(patch),
            isOwnedAndOpen,
            isProtectedSnapshotKey: (id) =>
              this.core.activeExecutions.getByRunId(id) !== undefined ||
              this.core.nativeObservations.has(id) ||
              this.inFlightReadOnlyBaselines.has(id) ||
              this.failedWorkspaceFinalizations.has(id) ||
              this.finalizingWorkspaceChanges.has(id),
            run,
            cwd,
            canonicalAuditCwd,
            captureSnapshot: shareBaseline
              ? () => this.captureFanoutBaseline(run, cwd, canonicalAuditCwd, signal)
              : undefined,
            signal,
          })
        } finally {
          stages.readOnlyBaselineMs = elapsedMs(baselineStart)
          this.inFlightReadOnlyBaselines.delete(run.id)
        }
      }

      if (!this.ownsExecution(execution, run.id)) {
        this.readOnlyGitSnapshots.delete(run.id)
        if (consumedDelivery) failBeforeAttach()
        else this.settleUnstartedAutoPausedRun(execution, run)
        return
      }
      if (expectedBackgroundHandoff) {
        const currentBinding = this.core.conversations.nativeContext(
          run.sessionId,
          run.agentId,
          run.roleId,
        )
        const bindingMatches =
          currentBinding?.bindingGeneration === expectedBackgroundHandoff.bindingGeneration &&
          currentBinding.nativeSessionId === expectedBackgroundHandoff.nativeSessionId
        if (!bindingMatches) {
          throw new ClaudeHandoffUnavailableError(
            'The original native background session binding changed before handoff. Your message was not sent.',
          )
        }
      }
      const auditEntry = this.readOnlyGitSnapshots.get(run.id)
      if (effectiveTurnWriteAccess === 'read_only')
        await this.core.freshness.begin(run, cwd, auditEntry, formal, signal)
      signal.throwIfAborted()
      assertFreshAtDispatch?.()
      assertPermissionCurrent?.()
      if (!runInput.consumedSuccessor)
        this.core.publish(this.core.conversations.recordNativeEffects(run.id, 'pending'))
      if (expectedBackgroundHandoff && !inheritedWrite) {
        const previous = this.core.nativeObservations.get(expectedBackgroundHandoff.runId)
        if (previous?.adapter === adapter) previous.handoffToRunId = run.id
      }
      recordDiagnostic({
        operation: 'send',
        scope: 'run',
        phase: 'dispatched',
        sessionId: run.sessionId,
        runId: run.id,
        agentId: run.agentId,
        runAccess,
      })
      // A withheld prompt does not rule out effects inherited from an earlier turn.
      if (auditEntry && (expectedBackgroundHandoff || inheritedWrite))
        auditEntry.backgroundHandoff = true
      dispatch.enteredNativeAdapter = true
      execution.enteredNativeAdapter = true

      let notifiedParentTurnStarted = false
      const consumeAdapterStream = async (attemptInput: AgentRunInput): Promise<void> => {
        let awaitingProgress = true
        for await (const event of adapter.run(attemptInput, signal)) {
          if (event.type === 'turn.completed') skillTurn?.revoke()
          if (this.core.disposed) return
          const nonEmptyDelta =
            (event.type === 'text.delta' || event.type === 'reasoning.summary.delta') &&
            event.text.length > 0
          if (event.type === 'turn.started') stages.turnStartedMs ??= elapsedMs(timing.startedAt)
          if (nonEmptyDelta) stages.firstDeltaMs ??= elapsedMs(timing.startedAt)
          if (
            awaitingProgress &&
            (event.type === 'turn.started' ||
              nonEmptyDelta ||
              ((event.type === 'text.completed' || event.type === 'reasoning.summary.completed') &&
                event.text.length > 0) ||
              event.type === 'tool.started' ||
              event.type === 'interaction.requested')
          ) {
            awaitingProgress = false
            const eventPublishesRunSynchronously =
              !archiver.foregroundFrozen &&
              stillOwned() &&
              currentControl() &&
              (event.type === 'turn.started' ||
                event.type === 'tool.started' ||
                event.type === 'interaction.requested' ||
                event.type === 'reasoning.summary.completed')
            this.core.liveProjection.setRunPreparing(run.sessionId, run.id, false, 'dispatch', {
              publish: !eventPublishesRunSynchronously,
            })
          }
          if (
            event.type === 'session.started' &&
            inheritedWrite &&
            inheritedWrite.recorderId !== expectedBackgroundHandoff?.runId
          )
            this.core.publish(this.core.conversations.runPatch(inheritedWrite.recorderId))
          await archiver.admitEvent(event, 'foreground', signal)
          if (
            !notifiedParentTurnStarted &&
            event.type === 'turn.started' &&
            !promptEnvelope.collaboration &&
            effectiveRoleId === LEAD_ROLE_ID
          ) {
            notifiedParentTurnStarted = true
            this.core.sessionControlTools.notifyParentSessionsOfChildUpdate(run.sessionId)
          }
          this.core.observeBreakerEvent(
            run.sessionId,
            run.id,
            effectiveRoleId,
            effectiveRoleSlug,
            event,
          )
        }
      }
      try {
        await consumeAdapterStream(runInput)
      } catch (streamError) {
        const retryInput = await tryPrepareDirectReadOnlyOccupiedFreshRetry({
          skillTurn,
          core: this.core,
          run,
          execution,
          owner,
          runInput,
          promptEnvelope,
          adapter,
          generation,
          isEphemeralCold,
          isSideChat,
          resumingReview,
          effectiveRoleCapability,
          effectiveTurnWriteAccess,
          effectiveRoleInstructions,
          signal,
          streamError,
          runDeliveryPossible: dispatch.runDeliveryPossible,
          hasRunBackground,
          stillOwned,
          ownsFrozenSourceRoot: () => this.ownsFrozenSourceRoot(run),
        })
        if (!retryInput) throw streamError
        this.core.liveProjection.setRunPreparing(run.sessionId, run.id, true, 'dispatch')
        resumingReview = false
        execution.promptEnvelope = retryInput.promptEnvelope
        await consumeAdapterStream(retryInput)
      } finally {
        skillTurn?.revoke()
      }

      archiver.flushForeground()
      const saved = this.core.conversations.findRun(run.id)
      recordDiagnostic({
        operation: 'send',
        scope: 'run',
        phase:
          saved?.status === 'completed'
            ? 'completed'
            : saved?.failureKind === 'unknown_delivery'
              ? 'unknown_delivery'
              : 'interrupted',
        sessionId: run.sessionId,
        runId: run.id,
        agentId: run.agentId,
        ...takeRunTiming(timing),
      })
      if (
        execution.stopRequested &&
        saved &&
        (saved.dispatchPhase === 'not_sent' || saved.dispatchPhase === 'rejected')
      ) {
        observation.settlePreDispatchUserStop(saved)
      } else if (saved?.dispatchPhase !== 'ended') {
        this.core.publish(
          this.core.conversations.observationUnavailable(
            run.id,
            'The native Turn has not supplied a reliable ending.',
          ),
        )
      } else {
        try {
          await archiver.drain()
        } catch {
          // Output archive failure is already latched on `archiver`.
        }
        this.core.publish(
          this.core.conversations.settleKnownNativeEnding(run.id, archiver.outputFailure),
        )
        const settledRun = this.core.conversations.findRun(run.id)
        if (
          settledRun?.status === 'failed' &&
          (settledRun.failureKind === 'authentication_required' ||
            settledRun.failureKind === 'runtime_incompatible' ||
            settledRun.failureKind === 'agent_process_crash')
        ) {
          this.core.runtimePreparation.invalidateAgentReadiness(run.agentId)
        }
        const titleBinding =
          isEphemeralCold || (run.roleId ?? LEAD_ROLE_ID) !== LEAD_ROLE_ID
            ? undefined
            : this.core.conversations.nativeContext(run.sessionId, run.agentId, run.roleId)
        if (
          settledRun?.status === 'completed' &&
          titleBinding?.nativeSessionId &&
          titleBinding.bindingGeneration === (run.bindingGeneration ?? 1) &&
          currentControl()
        ) {
          if (!archiver.reportedTitle && !run.collaboration) {
            this.core.interactions.scheduleTitleEnrichment(
              adapter,
              run,
              titleBinding.nativeSessionId,
              cwd,
            )
          }
        }
      }
    } catch (error) {
      archiver.flushForeground()
      if (this.core.disposed) return
      if (consumedDelivery && !dispatch.enteredNativeAdapter) failBeforeAttach()
      // Only this synchronous fence runs before native entry. Revert the claim
      // before failRun or finishCollaboration can consume the pending delivery.
      if (
        error instanceof FreshnessDeferralError &&
        !execution.stopRequested &&
        !dispatch.enteredNativeAdapter &&
        !dispatch.runDeliveryPossible &&
        !hasRunBackground()
      ) {
        const saved = this.core.conversations.findRun(run.id)
        if (
          saved?.runPurpose === 'delegation_synthesis' &&
          saved.dispatchPhase === 'not_sent' &&
          saved.nativeEffectsState === 'not_dispatched' &&
          !saved.nativeTurnId &&
          !saved.nativeOutcome &&
          !this.core.interactions
            .pendingNativeInteractions(run.sessionId)
            .some((item) => item.request.operationId === run.id) &&
          this.core.delegations.deferUnsentHandoff(saved, error.message, 'defer_freshness')
        ) {
          observation.restorePreDispatchBinding(saved, true)
          return
        }
      }
      const failure = classifyAgentError(error)
      const stopped = execution.stopRequested
      const userStopCancelError = isRequestedStopCancellationError(error, signal, stopped)
      if (
        !userStopCancelError &&
        (failure.kind === 'authentication_required' ||
          failure.kind === 'runtime_incompatible' ||
          failure.kind === 'agent_process_crash')
      ) {
        this.core.runtimePreparation.invalidateAgentReadiness(run.agentId)
      }
      if (failure.kind === 'response_too_large') archiver.markAborted(error)
      const saved = this.core.conversations.findRun(run.id)
      if (
        !dispatch.enteredNativeAdapter &&
        !dispatch.runDeliveryPossible &&
        !inheritedWrite &&
        !hasRunBackground() &&
        saved?.dispatchPhase === 'not_sent' &&
        saved.nativeEffectsState === 'not_dispatched' &&
        !saved.nativeTurnId &&
        !saved.nativeOutcome
      )
        this.readOnlyGitSnapshots.delete(run.id)
      if (
        !userStopCancelError &&
        (!dispatch.enteredNativeAdapter ||
          saved?.dispatchPhase === 'not_sent' ||
          saved?.dispatchPhase === 'rejected')
      )
        broker.reportFanoutFailure(
          run,
          promptEnvelope,
          dispatch.enteredNativeAdapter ? 'execute' : 'preflight',
          error,
        )
      // Drain durable terminal output before settling collaboration, preserving completed snapshots.
      if (resumingReview && !userStopCancelError && failure.kind === 'context_resume_failed')
        recordResumeRejection(
          run,
          run.delegationId ? 'delegated' : 'direct',
          'native_resume_rejected',
        )
      if (saved?.dispatchPhase !== 'ended') {
        this.core.conversations.finishCollaboration(
          run.id,
          false,
          execution.stopRequested ? 'Stopped by the user.' : failure.message,
        )
      }
      recordDiagnostic({
        operation: 'send',
        scope: 'run',
        phase: 'failed',
        level: 'warn',
        sessionId: run.sessionId,
        runId: run.id,
        agentId: run.agentId,
        code: failure.kind,
        failureSource: 'classified_error',
        runtimeBoundary: 'foreground',
        runtimeErrorType:
          diagnosticEventSchema.shape.runtimeErrorType.safeParse(
            error instanceof Error ? error.name : 'other',
          ).data ?? 'other',
        ...takeRunTiming(timing),
      })
      if (
        !dispatch.enteredNativeAdapter &&
        userStopCancelError &&
        saved?.status === 'interrupted' &&
        isStopFailure(saved.failureKind)
      ) {
        if (!consumedDelivery && saved.nativeEffectsState === 'pending') {
          this.core.publish(
            this.core.conversations.recordNativeEffects(
              run.id,
              'not_dispatched',
              'stopped_before_native_dispatch',
            ),
          )
        }
        return
      }
      if (saved?.dispatchPhase === 'ended') {
        try {
          await archiver.drain()
        } catch {
          // Output archive failure is already latched on `archiver`.
        }
        const drainedSaved = this.core.conversations.findRun(run.id)
        const completedWithAnswer =
          !execution.stopRequested &&
          drainedSaved?.nativeOutcome === 'completed' &&
          !archiver.outputFailure &&
          this.core.conversations.hasCompleteResponse(run.id)
        this.core.publish(
          execution.stopRequested
            ? this.core.conversations.settleKnownNativeEnding(run.id, archiver.outputFailure)
            : completedWithAnswer
              ? this.core.conversations.settleKnownNativeEnding(run.id)
              : this.core.conversations.settleKnownNativeEnding(
                  run.id,
                  archiver.outputFailure ?? failure,
                ),
        )
        this.core.gate.recordSettledBatchSandboxFailure(run.id)
        const completedReceipt = archiver.completedNativeReceipt
        if (completedReceipt && !execution.stopRequested) {
          this.reconcileOwnedCompletedCollaboration(run.id, completedReceipt)
        }
      } else if (saved?.dispatchPhase === 'rejected' || saved?.dispatchPhase === 'not_sent') {
        if (
          execution.stopRequested &&
          userStopCancelError &&
          !archiver.outputFailure &&
          saved.status === 'interrupted' &&
          isStopFailure(saved.failureKind)
        ) {
          observation.settlePreDispatchUserStop(saved)
          return
        }
        this.core.publish(
          this.core.conversations.failRun(run.id, failure.kind, failure.message, false),
        )
        this.core.gate.recordSettledBatchSandboxFailure(run.id)
        const ownPendingInteraction = this.core.interactions
          .pendingNativeInteractions(run.sessionId)
          .some((item) => item.request.operationId === run.id)
        const inheritedBackground = Boolean(
          (inheritedWrite &&
            this.core.conversations.writes.owner(run.id)?.token === inheritedWrite.token) ||
          (expectedBackgroundHandoff &&
            (saved.nativeEffectsReason === 'background_inherited' ||
              this.core.conversations.writes.effectOwner(run.id)?.effectRunId === run.id ||
              hasRunBackground())),
        )
        const preDispatchProvenUnsent =
          !inheritedBackground &&
          (!dispatch.runDeliveryPossible || saved.dispatchPhase === 'rejected') &&
          !saved.nativeTurnId &&
          !saved.nativeOutcome &&
          !hasRunBackground() &&
          !ownPendingInteraction
        if (preDispatchProvenUnsent && saved.nativeEffectsState === 'pending') {
          this.core.publish(
            this.core.conversations.recordNativeEffects(
              run.id,
              'not_dispatched',
              saved.dispatchPhase === 'rejected'
                ? 'rejected_before_native_dispatch'
                : 'failed_before_native_dispatch',
            ),
          )
        }
        const refreshedEffectsState =
          preDispatchProvenUnsent && saved.nativeEffectsState === 'pending'
            ? 'not_dispatched'
            : saved.nativeEffectsState
        const provenUnsent =
          preDispatchProvenUnsent &&
          (!refreshedEffectsState || ['not_dispatched', 'settled'].includes(refreshedEffectsState))
        const withheldSettled = error instanceof NativeInputWithheldError && provenUnsent
        if (withheldSettled)
          observation.restorePreDispatchBinding(this.core.conversations.findRun(run.id)!, true)
        const currentContext = isEphemeralCold
          ? undefined
          : this.core.conversations.nativeContext(run.sessionId, run.agentId, run.roleId)
        const awaitingDelayedPhysicalSettlement = Boolean(
          !provenUnsent &&
          (!dispatch.runDeliveryPossible || saved.dispatchPhase === 'rejected') &&
          !saved.nativeTurnId &&
          !saved.nativeOutcome &&
          !ownPendingInteraction &&
          (saved.nativeEffectsState === 'pending' || hasRunBackground()),
        )
        const nativeRejectionKind =
          error instanceof NativeThreadOccupiedError
            ? ('occupied' as const)
            : error instanceof NativeThreadArchivedError
              ? ('archived' as const)
              : undefined
        if (awaitingDelayedPhysicalSettlement) {
          dispatch.pendingPreDispatchFailure = {
            kind: failure.kind,
            message: failure.message,
            nativeRejectionKind,
          }
        }
        const confirmedUnsentBinding = Boolean(
          context?.continuationState === 'ready' &&
          currentContext &&
          currentContext.nativeSessionId === context.nativeSessionId &&
          currentContext.bindingGeneration === context.bindingGeneration &&
          provenUnsent &&
          RETURNABLE_PRE_DISPATCH_FAILURE_KINDS.has(failure.kind),
        )
        const capacityRefusedBeforeStartup =
          error instanceof NativeCapacityError &&
          saved.dispatchPhase === 'not_sent' &&
          !saved.nativeTurnId &&
          !saved.nativeOutcome &&
          !dispatch.runDeliveryPossible &&
          !hasRunBackground()
        if (capacityRefusedBeforeStartup) {
          this.core.publish(
            this.core.conversations.recordNativeEffects(
              run.id,
              'not_dispatched',
              'native_capacity_not_started',
            ),
          )
        }
        const handoffUnavailable =
          error instanceof ClaudeHandoffUnavailableError && provenUnsent && !hasRunBackground()
        const blockedBeforeHandoff =
          run.agentId === 'claude' &&
          Boolean(expectedBackgroundHandoff) &&
          provenUnsent &&
          error instanceof AgentExecutionError &&
          error.kind === 'permission_blocked'
        const withheldInput =
          (inheritedBackground ||
            blockedBeforeHandoff ||
            (error instanceof PermissionModeRejectedError &&
              (run.permissionMode === 'full' || run.permissionMode === 'native'))) &&
          !dispatch.runDeliveryPossible &&
          !saved.nativeTurnId &&
          !saved.nativeOutcome &&
          !ownPendingInteraction
        if (
          handoffUnavailable &&
          expectedBackgroundHandoff &&
          run.runPurpose === 'delegation_synthesis'
        ) {
          this.core.delegations.deferUnsentHandoff(saved, failure.message)
        } else if (
          (handoffUnavailable || withheldInput || (withheldSettled && isSideChat)) &&
          run.runPurpose !== 'delegation_synthesis'
        ) {
          const returnedPatch = this.core.conversations.returnUnsentRunInput(run.sessionId, run.id)
          if (returnedPatch) this.core.publish(returnedPatch)
        }
        const unchangedReadyBinding =
          confirmedUnsentBinding ||
          withheldSettled ||
          blockedBeforeHandoff ||
          handoffUnavailable ||
          (context?.continuationState === 'ready' &&
            currentContext?.continuationState === 'ready' &&
            currentContext.nativeSessionId === context.nativeSessionId &&
            currentContext.bindingGeneration === context.bindingGeneration &&
            ((error instanceof PermissionModeRejectedError &&
              (!hasRunBackground() ||
                (run.agentId === 'claude' &&
                  saved.dispatchPhase === 'rejected' &&
                  !saved.nativeTurnId &&
                  !saved.nativeOutcome &&
                  !dispatch.runDeliveryPossible))) ||
              capacityRefusedBeforeStartup))
        observation.settlePreDispatchFailure(
          saved,
          {
            kind: failure.kind,
            message: failure.message,
            nativeRejectionKind,
          },
          {
            provenUnsent,
            unchangedReadyBinding,
            confirmedUnsentBinding:
              confirmedUnsentBinding && run.runPurpose !== 'delegation_synthesis',
          },
        )
      } else {
        if (!consumedDelivery || dispatch.enteredNativeAdapter)
          this.core.workspaceChanges?.observeUncertainEffects(run.id)
        this.core.publish(
          this.core.conversations.observationUnavailable(
            run.id,
            'Pact could not confirm the native Turn.',
          ),
        )
      }
    } finally {
      skillTurn?.revoke()
      archiver.flushForeground()
      owner.foregroundExited = true
      observation.release()
      if (!this.core.nativeObservations.has(run.id)) this.activeWriteCheckouts.delete(run.id)
    }
  }
}
