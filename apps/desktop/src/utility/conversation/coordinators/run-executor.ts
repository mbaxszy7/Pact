import { randomUUID } from 'node:crypto'

import type {
  AgentAdapter,
  AgentPromptEnvelope,
  AgentRunInput,
  ExpectedBackgroundHandoff,
  RunExecutionHost,
} from '@pact/agent-runtime'
import type { AgentRun, RuntimeAgentId, SessionSettings } from '@pact/contracts'

import {
  isCollaborationOpenMode,
  isLeadSessionControlWriteStageAllowed,
  LEAD_ROLE_ID,
  deriveRolePersistence,
  nativeBackgroundReportIdentitySchema,
  nativeBackgroundReportSchema,
  resolveLeadDelegationPolicy,
} from '@pact/contracts'
import { diagnosticEventSchema } from '@pact/contracts/diagnostics'
import { RunOperationConflictError } from '@pact/persistence'

import type { ConversationRuntimeCore } from '../conversation-runtime-core'

import { recordDiagnostic } from '../../../diagnostics/utility-log'
import { canonicalizePathSync, pathsOverlap } from '../../session-workspace/session-workspace-root'
import {
  AgentExecutionError,
  ClaudeHandoffUnavailableError,
  classifyAgentError,
  isUserStopCancellationError,
  NativeCapacityError,
  NativeInputWithheldError,
  NativeThreadArchivedError,
  NativeThreadOccupiedError,
  PermissionModeRejectedError,
} from '../agent-execution-error'
import {
  collaborationReadOnly,
  collaborationReviewMode,
  collaborationReviewOrInputCommand,
  isLeadSessionControlReadOnlySource,
} from '../collaboration-prompt'
import {
  applyUnknownNativeEffectsCleanup,
  recordClosingNativeEvidence,
  resolveSessionRoleConfig,
  RETURNABLE_PRE_DISPATCH_FAILURE_KINDS,
  runAdapterSlotSuffix,
  settleRunPreDispatchFailure,
  type ActiveExecution,
  type AdapterSlotReservation,
  type NativeObservation,
} from '../conversation-types'
import { FrozenSourceReader } from '../frozen-source-reader'
import {
  emitLocalTelemetryRunSettled,
  observeLocalTelemetryDelta,
  observeLocalTelemetryExecutionStart,
} from '../local-telemetry-tracker'
import { safeNativePermissionText } from '../native-permission-wait'
import { RunOutputArchiver, type CompletedNativeReceipt } from '../run-output-archiver'
import { commitAutoForkRebindForRun } from './occupied-context-recovery'
import {
  awaitOverlappingReadOnlyAuditEntries,
  finalizeReadOnlyGitSnapshotEntry,
  markOverlappingReadOnlyAudits,
  prepareReadOnlyGitAuditBaseline,
  publishWorkspaceChangesFinishResult,
  setBoundedMapEntry,
  type ReadOnlyGitAuditEntry,
  type ReadOnlyGitAuditOutcome,
} from './read-only-dirty-check'
import { categorizeSuggestedPaths } from './role-delegation-prompt'

/**
 * Autonomous coordinator owning Run lifecycle execution, single-writer output archiving
 * (`RunOutputArchiver`), workspace-change finalization, and grouped `RunExecutionHost` port construction.
 */
export class RunExecutor {
  private readonly finalizingWorkspaceChanges = new Map<
    string,
    { sessionId: string; promise: Promise<void>; readOnlyAudit: boolean; canonicalCwd?: string }
  >()
  private readonly activeWriteCheckouts = new Map<string, string>()
  private readonly readOnlyGitSnapshots = new Map<string, ReadOnlyGitAuditEntry>()
  private readonly inFlightReadOnlyBaselines = new Set<string>()
  private readonly settledReadOnlyGitAudits = new Map<string, ReadOnlyGitAuditOutcome>()
  private readonly failedWorkspaceFinalizations = new Map<
    string,
    { sessionId: string; error: unknown }
  >()

  constructor(private readonly core: ConversationRuntimeCore) {}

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

  finalizingPromisesForCheckout(
    matchesSession: (sessionId: string) => boolean,
  ): Array<Promise<void>> {
    const pending: Array<Promise<void>> = []
    for (const entry of this.finalizingWorkspaceChanges.values()) {
      if (matchesSession(entry.sessionId)) {
        pending.push(
          entry.promise.then(
            () => undefined,
            () => undefined,
          ),
        )
      }
    }
    return pending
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
  ): Promise<void> {
    return this.trackExecution(
      run,
      async (execution) => {
        try {
          await this.executeAttempts(
            execution,
            run,
            initialPrompt,
            cwd,
            settings,
            executablePaths,
            adapterReservation,
            expectedBackgroundHandoff,
          )
        } finally {
          if (!this.core.nativeObservations.has(run.id)) this.activeWriteCheckouts.delete(run.id)
          adapterReservation?.release()
        }
      },
      initialAdapter,
    )
  }

  trackExecution(
    run: AgentRun,
    work: (execution: ActiveExecution) => Promise<void>,
    initialAdapter?: AgentAdapter,
  ): Promise<void> {
    if (this.core.activeExecutions.hasConflictForRun(run)) {
      throw new RunOperationConflictError('This Session already has an active operation.')
    }
    const execution: ActiveExecution = {
      ...(initialAdapter ? { adapter: initialAdapter } : {}),
      run,
      protectedAgentId: run.agentId,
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
          !execution.cancelledByUser &&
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
              !owner.adapter.hasActiveBackgroundWork?.(execution.run.id) &&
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
                this.settleOrphanedPendingEffects(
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
            const hasQueuedDelegationHandoff =
              finished?.status === 'completed' &&
              finished.dispatchPhase === 'ended' &&
              finished.nativeOutcome === 'completed' &&
              (finished.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID &&
              this.core.conversations
                .listDelegationsForParentRun(execution.run.id)
                .some((entry) => entry.status === 'queued_on_turn')
            const queuedReceived = this.core.conversations.receivedCollaborationInput(run.sessionId)
            const isSingleFanoutSiblingStop = Boolean(
              finished?.fanoutBatchId &&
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
              this.core.conversations.queueState(run.sessionId).input?.state === 'queued' &&
              !queuedReceived?.taskId &&
              (finished?.status !== 'completed' ||
                finished.dispatchPhase !== 'ended' ||
                finished.nativeOutcome !== 'completed' ||
                (!this.core.conversations.hasCompleteResponse(execution.run.id) &&
                  !this.core.conversations.hasCompleteBackgroundReport(execution.run.id) &&
                  !hasQueuedDelegationHandoff &&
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
            }
            this.core.clearLoopBreakerRun(run.sessionId, run.id)
            this.core.recovery.scheduleDrainPendingSilentChecks()
          }
          if (runAdapterSlotSuffix(run)) {
            void this.core.evictIdleFanoutAdapterForRun(run).catch(() => undefined)
          }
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

  private settleOrphanedPendingEffects(runId: string, deliveryPossible: boolean): void {
    const saved = this.core.conversations.findRun(runId)
    if (saved?.nativeEffectsState !== 'pending') return
    if (
      !deliveryPossible &&
      (saved.dispatchPhase === 'not_sent' || saved.dispatchPhase === 'rejected') &&
      !saved.nativeTurnId &&
      !saved.nativeOutcome
    ) {
      this.core.publish(
        this.core.conversations.recordNativeEffects(
          runId,
          'not_dispatched',
          'stopped_before_native_dispatch',
        ),
      )
      return
    }
    this.core.publish(
      this.core.conversations.recordNativeEffects(
        runId,
        'unknown',
        'observer_ended_without_settlement',
      ),
    )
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
    if (activeAdapter?.hasActiveBackgroundWork?.(runId)) {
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
        await this.finalizeReadOnlyGitSnapshot(run)
        const summary = await this.core.workspaceChanges?.finish(runId)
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
          !this.core.activeExecutions.has(settledRun.sessionId) &&
          !this.core.nativeObservations.has(runId)
        ) {
          this.core.sessionControlTools.onChildRunSettled(settledRun)
        }
      }
    })().finally(() => {
      if (this.finalizingWorkspaceChanges.get(runId)?.promise === task) {
        this.finalizingWorkspaceChanges.delete(runId)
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
          } else {
            this.core.collaboration.schedulePendingRoutedContinuations()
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
    return task
  }

  hasOverlappingReadOnlyAudit(canonicalRoot: string): boolean {
    for (const entry of this.finalizingWorkspaceChanges.values()) {
      if (
        entry.readOnlyAudit &&
        entry.canonicalCwd &&
        pathsOverlap(entry.canonicalCwd, canonicalRoot)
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

  isFinalizingWorkspaceChanges(runId: string): boolean {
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
      execution.cancelledByUser ||
      execution.enteredNativeAdapter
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
      !execution.cancelledByUser &&
      this.core.activeExecutions.getByRunId(runId) === execution &&
      execution.run.id === runId
    )
  }

  async executeAttempts(
    execution: ActiveExecution,
    run: AgentRun,
    promptEnvelope: AgentPromptEnvelope,
    cwd: string,
    settings: SessionSettings,
    executablePaths: Record<RuntimeAgentId, string>,
    adapterReservation?: AdapterSlotReservation,
    expectedBackgroundHandoff?: ExpectedBackgroundHandoff,
  ): Promise<void> {
    const diagnosticStartedAt = Date.now()
    // Reset per-Run delivery state; preserve `initialAdapter` handed over for this exact Run so
    // the slot stays pinned across async pre-start waits (read-only audit / Git baseline).
    execution.deliveryPossible = false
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
    const peerAssistanceAllowed = false
    const signal = execution.abortController.signal
    const isEphemeralCold = run.rolePersistence === 'ephemeral_cold'
    let adapter: AgentAdapter
    try {
      context = isEphemeralCold
        ? undefined
        : this.core.conversations.nativeContext(run.sessionId, run.agentId, run.roleId)
      const resolvedPreStartRole = resolveSessionRoleConfig(settings, run.agentId, run.roleId, {
        allowLegacyFallback: true,
      })
      const preStartReadOnly =
        run.turnWriteAccess === 'read_only' ||
        (run.roleCapability ?? resolvedPreStartRole.roleCapability) === 'read_only' ||
        collaborationReadOnly(
          this.core.conversations.collaboration(run.sessionId, run.id, false),
          this.core.conversations.collaborationTurnAuthorization(run.id),
        )
      const canonicalWriteCwd = preStartReadOnly ? undefined : canonicalizePathSync(cwd)
      if (canonicalWriteCwd) {
        await this.awaitOverlappingReadOnlyAudits(canonicalWriteCwd, signal)
        this.activeWriteCheckouts.set(run.id, canonicalWriteCwd)
        markOverlappingReadOnlyAudits(this.readOnlyGitSnapshots.values(), canonicalWriteCwd)
      }
      const recordingIssue = preStartReadOnly
        ? undefined
        : await this.core.workspaceChanges?.start(run, signal)
      if (recordingIssue) {
        this.core.publish(
          this.core.conversations.recordWorkspaceRecordingUnavailable(run.id, recordingIssue),
        )
      }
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
        this.settleUnstartedAutoPausedRun(execution, run)
        return
      }
      this.retireChangedSourceGrants(run.sessionId, run.agentId)
      if (this.core.nativeObservations.size >= 40 && !this.core.nativeObservations.has(run.id)) {
        throw new NativeCapacityError('Native observation capacity is occupied.')
      }
    } catch (error) {
      if (this.core.disposed) return
      if (
        execution.autoPausedByBreaker &&
        !execution.cancelledByUser &&
        !execution.enteredNativeAdapter
      ) {
        this.settleUnstartedAutoPausedRun(execution, run)
        return
      }
      const saved = this.core.conversations.findRun(run.id)
      if (
        isUserStopCancellationError(error, signal, execution.cancelledByUser) &&
        saved?.status === 'interrupted' &&
        saved.failureKind === 'user_stopped'
      ) {
        if (saved.nativeEffectsState === 'pending') {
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
      this.core.conversations.finishCollaboration(run.id, false, failure.message)
      if (saved && ['starting', 'running', 'recovering', 'interrupted'].includes(saved.status)) {
        try {
          this.core.publish(
            this.core.conversations.failRun(run.id, failure.kind, failure.message, false),
          )
        } catch (conflict) {
          if (!(conflict instanceof RunOperationConflictError)) throw conflict
        }
        if (error instanceof NativeCapacityError) {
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

    const generation = randomUUID()
    let cutoffsMarked = false
    let workspaceSyncMarked = false
    let dispatchAcceptedOrEnded = false
    let injectedCutoffIds: string[] = []
    let workspaceSyncThroughSeq = -1
    const markInjectedCutoffs = (options?: { onlyIfAccepted?: boolean }): void => {
      if (isEphemeralCold) return
      if (!options?.onlyIfAccepted) {
        dispatchAcceptedOrEnded = true
      } else if (!dispatchAcceptedOrEnded) {
        const phase = this.core.conversations.findRun(run.id)?.dispatchPhase
        if (phase !== 'accepted' && phase !== 'ended') return
        dispatchAcceptedOrEnded = true
      }
      const currentBindingGen =
        this.core.conversations.findRun(run.id)?.bindingGeneration ?? run.bindingGeneration ?? 1
      if (!cutoffsMarked && injectedCutoffIds.length > 0) {
        const marked = this.core.conversations.markCutoffsDelivered(
          run.sessionId,
          run.agentId,
          currentBindingGen,
          injectedCutoffIds,
          run.roleId,
        )
        if (marked.length > 0) cutoffsMarked = true
      }
      if (!workspaceSyncMarked && workspaceSyncThroughSeq >= 0) {
        workspaceSyncMarked = this.core.conversations.advanceWorkspaceSyncWatermark(
          run.sessionId,
          run.agentId,
          currentBindingGen,
          workspaceSyncThroughSeq,
          run.roleId,
        )
      }
    }

    const ownsCurrentNativeRun = (): boolean =>
      this.core.activeExecutions.getByRunId(run.id) === execution &&
      execution.run.id === run.id &&
      this.core.conversations.ownsNativeControl(run.id)
    const ownsAdmittedForegroundBatch = (): boolean => {
      if (!ownsCurrentNativeRun()) return false
      const saved = this.core.conversations.findRun(run.id)
      return Boolean(saved && ['starting', 'running', 'recovering'].includes(saved.status))
    }
    const ownsForegroundOutput = (): boolean => {
      if (!this.ownsExecution(execution, run.id)) return false
      return ownsAdmittedForegroundBatch()
    }
    const currentControl = (): boolean => !this.core.disposed && ownsCurrentNativeRun()

    // Construct the single-writer RunOutputArchiver first, then bind it to NativeObservation.
    let ownerRef!: NativeObservation
    const stillOwned = (): boolean =>
      !this.core.disposed && this.core.nativeObservations.get(run.id) === ownerRef
    // A-3: Keep already-queued archive/background-report persistence alive during close() drain
    // while `this.core.disposed = true` rejects new external requests.
    const canDrainObservation = (): boolean =>
      (!this.core.disposed || this.core.drainingForClose) &&
      this.core.nativeObservations.get(run.id) === ownerRef

    const archiver = new RunOutputArchiver({
      run,
      peerAssistanceAllowed,
      isOwned: canDrainObservation,
      isDisposed: () => this.core.disposed && !this.core.drainingForClose,
      ownsCurrentControl: ownsForegroundOutput,
      ownsAdmittedForegroundBatch,
      isRunEnded: () => this.core.conversations.findRun(run.id)?.dispatchPhase === 'ended',
      applyStreamBatch: (events, archive) =>
        archive
          ? this.core.conversations.applyArchivedBatch(run.sessionId, run.id, events)
          : this.core.conversations.applyStreamBatch(run.sessionId, run.id, events),
      applyEvent: (fact, archive) =>
        archive
          ? this.core.conversations.applyArchivedEvent(run.sessionId, run.id, fact)
          : this.core.conversations.applyEvent(run.sessionId, run.id, fact),
      completeAnswer: (metadata, parts, bodySignal, archive) =>
        this.core.conversations.completeAnswer(
          run.id,
          metadata,
          parts,
          bodySignal,
          archive ? { archive: true } : undefined,
        ),
      recordNativeEvidence: (evidence) =>
        this.core.conversations.recordNativeEvidence(evidence, 'retry'),
      recordOutputFailure: (failure) =>
        this.core.conversations.recordOutputFailure(run.id, failure),
      settleKnownNativeEnding: (failure) =>
        this.core.conversations.settleKnownNativeEnding(run.id, failure),
      recordWorkflowPlan: (plan) => {
        this.core.conversations.recordWorkflowPlan(run.id, plan)
      },
      recordWorkflowReview: (review) => {
        this.core.conversations.recordWorkflowReview(run.id, review)
      },
      publish: (patch, progress) => {
        try {
          this.core.publish(patch, progress, ownerRef)
        } catch {
          // Subscriber throw must not disrupt RunOutputArchiver persistence state.
        }
      },
      observeNormalizedDelta: (fact, archived) => {
        observeLocalTelemetryDelta(run.id, fact)
        this.core.observeNormalizedDelta(ownerRef, fact, archived)
      },
      markInjectedCutoffs,
      reconcileCompletedCollaboration: (receipt) => {
        this.reconcileOwnedCompletedCollaboration(run.id, receipt)
      },
      observeUncertainEffects: () => {
        this.core.workspaceChanges?.observeUncertainEffects(run.id)
      },
      onCodexTitleUpdated: () => {
        if (isEphemeralCold || (run.roleId ?? LEAD_ROLE_ID) !== LEAD_ROLE_ID) return
        const binding = this.core.conversations.nativeContext(run.sessionId, 'codex', run.roleId)
        if (binding?.nativeSessionId) {
          this.core.interactions.observeNativeTitle(
            run.sessionId,
            adapter,
            binding.nativeSessionId,
            run.bindingGeneration ?? 1,
          )
        }
      },
      onSessionStartedOrTitleUpdated: () => {
        this.core.interactions.scheduleNativeTitleSync(run.sessionId)
      },
    })

    let markReleased!: () => void
    const released = new Promise<void>((resolve) => {
      markReleased = resolve
    })
    const owner: NativeObservation = {
      generation,
      sessionId: run.sessionId,
      ...(run.delegationId ? { delegationId: run.delegationId } : {}),
      adapter,
      backgroundReadOnly: Boolean(run.delegationId && run.turnWriteAccess === 'read_only'),
      archiver,
      foregroundExited: false,
      observationController: new AbortController(),
      released,
      markReleased,
      backgroundReportTasks: new Set(),
    }
    ownerRef = owner
    this.core.nativeObservations.set(run.id, owner)
    owner.streamTrace = this.core.createStreamTrace(run, owner)
    execution.streamBuffer = archiver.foregroundBuffer
    execution.lastArchiver = archiver

    const closingObservation = (): NativeObservation['shutdown'] => {
      const shutdown = owner.shutdown
      if (
        !this.core.disposed ||
        !shutdown ||
        Date.now() >= shutdown.deadlineAt ||
        this.core.nativeObservations.get(run.id) !== owner ||
        owner.adapter !== adapter ||
        !this.core.adapterOwnsExecutor(adapter, shutdown.executorId)
      ) {
        return undefined
      }
      const saved = this.core.conversations.findRun(run.id)
      const closingContext = isEphemeralCold
        ? undefined
        : this.core.conversations.nativeContext(run.sessionId, run.agentId, run.roleId)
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

    let enteredNativeAdapter = false
    let runDeliveryPossible = false

    const restorePreDispatchBinding = (
      savedRun: AgentRun,
      allowWithheldWithoutUserStop = false,
    ): void => {
      if (
        !allowWithheldWithoutUserStop &&
        (savedRun.status !== 'interrupted' || savedRun.failureKind !== 'user_stopped')
      ) {
        return
      }
      if (
        adapter.hasActiveBackgroundWork?.(run.id) ||
        (!allowWithheldWithoutUserStop &&
          this.core.interactions.pendingNativeInteractions(run.sessionId).length > 0)
      ) {
        return
      }
      const patch = this.core.conversations.restorePreDispatchContext(run.id)
      this.core.publish(patch)
    }

    let pendingPreDispatchFailure:
      | {
          readonly kind: ReturnType<typeof classifyAgentError>['kind']
          readonly message: string
          readonly nativeRejectionKind?: 'occupied' | 'archived' | undefined
        }
      | undefined

    const settlePreDispatchFailure = (
      savedRun: AgentRun,
      info: {
        readonly kind: ReturnType<typeof classifyAgentError>['kind']
        readonly message: string
        readonly nativeRejectionKind?: 'occupied' | 'archived' | undefined
      },
      options?: { readonly provenUnsent?: boolean; readonly unchangedReadyBinding?: boolean },
    ): void =>
      settleRunPreDispatchFailure({
        core: this.core,
        adapter,
        run,
        isEphemeralCold,
        savedRun,
        info,
        formatMessage: safeNativePermissionText,
        options,
      })

    const settleDelayedPreDispatchFailure = (savedRun: AgentRun): void => {
      const pending = pendingPreDispatchFailure
      if (!pending) return
      pendingPreDispatchFailure = undefined
      settlePreDispatchFailure(savedRun, pending)
    }

    const settlePreDispatchUserStop = (savedRun: AgentRun): void => {
      const provenUnsent =
        savedRun.dispatchPhase === 'rejected' ||
        (!runDeliveryPossible && savedRun.dispatchPhase === 'not_sent')
      if (!provenUnsent || savedRun.nativeEffectsState === 'unknown') return
      if (savedRun.nativeEffectsState === 'pending' && !adapter.hasActiveBackgroundWork?.(run.id)) {
        this.core.publish(
          this.core.conversations.recordNativeEffects(
            run.id,
            'not_dispatched',
            'stopped_before_native_dispatch',
          ),
        )
      }
      restorePreDispatchBinding(savedRun)
    }

    const release = (): void => {
      if (
        !stillOwned() ||
        !owner.foregroundExited ||
        adapter.hasActiveBackgroundWork?.(run.id) ||
        (owner.backgroundReportTasks?.size ?? 0) > 0
      )
        return
      if (archiver.archiveTail) {
        void archiver.archiveTail.then(release, release)
        return
      }
      if (
        ['starting', 'running', 'recovering'].includes(
          this.core.conversations.findRun(run.id)?.status ?? '',
        )
      ) {
        return
      }
      archiver.flush()
      const disposedOk = archiver.dispose()
      const unrecordedFailure =
        archiver.failureRecordingError ?? owner.backgroundReportRecordingError
      if (!disposedOk || archiver.outputFailure || unrecordedFailure !== undefined) {
        this.core.workspaceChanges?.observeUncertainEffects(run.id)
      }
      if (unrecordedFailure !== undefined) {
        this.core.recordUnrecordedArchiveFailure(run.id, run.sessionId, unrecordedFailure)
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
      this.settleOrphanedPendingEffects(run.id, enteredNativeAdapter || runDeliveryPossible)
      this.core.retireStreamTrace(owner, archiver.foregroundBuffer)
      owner.sourceReader?.retire()
      this.core.recovery.clearBackgroundStop(owner)
      this.core.nativeObservations.delete(run.id)
      this.activeWriteCheckouts.delete(run.id)
      // When foreground execution is still active, trackExecution's finally owns workspace finalization.
      if (this.core.activeExecutions.getByRunId(run.id)) return
      const cleanupDeferredRun = (): void => {
        this.core.clearLoopBreakerRun(run.sessionId, run.id)
        if (runAdapterSlotSuffix(run)) {
          void this.core.evictIdleFanoutAdapterForRun(run).catch(() => undefined)
        }
      }
      void this.finalizeWorkspaceChanges(run.id).then(
        () => {
          if (this.core.disposed || this.core.activeExecutions.getByRunId(run.id)) return undefined
          cleanupDeferredRun()
          const sessionHasActiveRuns = this.core.activeExecutions.has(run.sessionId)
          const settledRun = this.core.conversations.findRun(run.id)
          if (settledRun) {
            if (!sessionHasActiveRuns) this.core.sessionControlTools.onChildRunSettled(settledRun)
            if (
              !sessionHasActiveRuns ||
              Boolean(settledRun.delegationId || settledRun.fanoutBatchId)
            ) {
              this.core.delegations.onRunSettled(settledRun)
            }
          }
          return undefined
        },
        (error: unknown) => {
          if (this.core.disposed) return undefined
          const activeExecution = this.core.activeExecutions.getByRunId(run.id)
          if (activeExecution) {
            activeExecution.deferredWorkspaceFinalizeError = error
            return undefined
          }
          cleanupDeferredRun()
          const sessionHasActiveRuns = this.core.activeExecutions.has(run.sessionId)
          const settledRun = this.core.conversations.findRun(run.id)
          if (
            settledRun &&
            (!sessionHasActiveRuns || Boolean(settledRun.delegationId || settledRun.fanoutBatchId))
          ) {
            this.core.delegations.settleAfterWorkspaceRecordFailure(
              settledRun,
              error instanceof Error ? error.message : 'Workspace changes could not be recorded.',
            )
          }
          return undefined
        },
      )
      owner.markReleased()
    }
    owner.release = release

    const interactionOwner = () => ({
      id: run.id,
      sessionId: run.sessionId,
      agentId: run.agentId,
      roleId: run.roleId ?? LEAD_ROLE_ID,
      rolePersistence: run.rolePersistence,
      bindingGeneration: run.bindingGeneration ?? 1,
      executorId: this.core.conversations.findRun(run.id)?.executorId ?? adapter.executorId,
      valid: () =>
        stillOwned() && (currentControl() || Boolean(adapter.hasActiveBackgroundWork?.(run.id))),
    })

    try {
      const frozenAuthorization = this.core.conversations.collaborationTurnAuthorization(run.id)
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
      const frozenWorkflow = this.core.conversations.collaboration(run.sessionId, run.id, false)
      promptEnvelope.collaboration = frozenWorkflow
        ? this.core.conversations.collaborationPromptState(frozenWorkflow)
        : undefined
      promptEnvelope.collaborationAuthorization = frozenAuthorization
      const isCleanBriefRun = run.contextMode === 'clean_brief'
      const suppressDelegatedRootInput = isCleanBriefRun && Boolean(run.delegationId)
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
        this.core.contextBroker.inlineCurrentComments(promptEnvelope, {
          sessionId: run.sessionId,
          runId: run.id,
          batchId: promptEnvelope.inputBatchRef?.id,
        })
      }
      if (!isCleanBriefRun) {
        this.core.contextBroker.attachWorkspaceStateEvents(
          promptEnvelope,
          run.sessionId,
          run.agentId,
          run.bindingGeneration ?? 1,
          { roleId: run.roleId, ephemeralCold: isEphemeralCold },
        )
      }
      this.core.contextBroker.attachPlanSummary(promptEnvelope, run.sessionId, run.id)
      workspaceSyncThroughSeq =
        isEphemeralCold || isCleanBriefRun
          ? -1
          : Math.max(
              -1,
              ...(promptEnvelope.workspaceStateEvents ?? []).map((entry) => entry.sequence),
            )
      const runSession = this.core.sessions.find(run.sessionId)
      const isSideChatRun = Boolean(runSession?.parentSessionId)
      const authorizedCutoffIds = isCleanBriefRun
        ? []
        : this.core.contextBroker.authorizedCutoffsForEnvelope(run, promptEnvelope, isSideChatRun)
      injectedCutoffIds = isCleanBriefRun
        ? []
        : this.core.contextBroker.attachCutoffSupplement(
            run.sessionId,
            run.agentId,
            run.bindingGeneration ?? 1,
            promptEnvelope,
            authorizedCutoffIds,
            {
              roleId: run.roleId,
              ephemeralCold: isEphemeralCold,
              isSideChat: isSideChatRun,
              isCleanBrief: isCleanBriefRun,
              delegationId: run.delegationId,
            },
          )
      const allowSessionSearch =
        !isCleanBriefRun && !runSession?.parentSessionId && !promptEnvelope.collaboration
      const rawSearchThroughSequence = allowSessionSearch
        ? this.core.conversations.handoffRange(
            run.sessionId,
            run.agentId,
            run.roleId,
            'ephemeral_cold',
          ).throughSequence
        : undefined
      const fanoutCapSeq =
        allowSessionSearch && run.fanoutBatchId
          ? run.delegationId
            ? (this.core.delegations.fanoutContextCutoff(run.sessionId, run.fanoutBatchId)
                ?.messageThroughSequence ??
              this.core.conversations.internalMessage(run.userMessageId, run.sessionId)?.sequence)
            : (() => {
                const seq = this.core.conversations.internalMessage(
                  run.userMessageId,
                  run.sessionId,
                )?.sequence
                return seq !== undefined ? seq - 1 : undefined
              })()
          : undefined
      const maxSearchSequence =
        rawSearchThroughSequence !== undefined && fanoutCapSeq !== undefined
          ? Math.min(rawSearchThroughSequence, fanoutCapSeq)
          : rawSearchThroughSequence
      promptEnvelope.sourceGrant =
        promptEnvelope.collaboration ||
        promptEnvelope.inputBatchRef ||
        promptEnvelope.handoffContext?.some((source) => source.inputBatchRef) ||
        Boolean(promptEnvelope.handoffSpine?.length) ||
        Boolean(promptEnvelope.handoffEarlierOmittedCount) ||
        Boolean(promptEnvelope.handoffImages?.length) ||
        Boolean(promptEnvelope.delegationResolution?.reportRef) ||
        Boolean(promptEnvelope.delegationResolutions?.some((entry) => Boolean(entry.reportRef))) ||
        authorizedCutoffIds.length > 0
          ? { runId: run.id, grant: generation }
          : undefined
      if (promptEnvelope.sourceGrant) {
        owner.sourceReader = new FrozenSourceReader(
          promptEnvelope.sourceGrant,
          run.sessionId,
          this.core.conversations,
          () => stillOwned() && !signal.aborted && this.ownsFrozenSourceRoot(run),
          () => execution.promptEnvelope?.inputBatchRef?.id ?? promptEnvelope.inputBatchRef?.id,
          (error) => {
            recordDiagnostic({
              operation: 'native_check',
              phase: 'failed',
              level: 'warn',
              scope: 'run',
              sessionId: run.sessionId,
              runId: run.id,
              agentId: run.agentId,
              runtimeBoundary: 'source_read',
              code: classifyAgentError(error).kind,
              runtimeErrorType:
                diagnosticEventSchema.shape.runtimeErrorType.safeParse(
                  error instanceof Error ? error.name : 'other',
                ).data ?? 'other',
            })
          },
          signal,
          originalInputBatch?.id,
          authorizedCutoffIds,
          { allowSessionSearch, maxSearchSequence },
        )
      }
      const resolvedRoleConfig = resolveSessionRoleConfig(settings, run.agentId, run.roleId, {
        allowLegacyFallback: true,
      })
      const effectiveRoleId = run.roleId ?? resolvedRoleConfig.roleId
      const effectiveRoleSlug = run.roleSlug ?? resolvedRoleConfig.roleSlug
      const effectiveRoleCapability = run.roleCapability ?? resolvedRoleConfig.roleCapability
      const effectiveTurnWriteAccess =
        run.turnWriteAccess === 'read_only' ||
        effectiveRoleCapability === 'read_only' ||
        collaborationReadOnly(
          promptEnvelope.collaboration,
          promptEnvelope.collaborationAuthorization,
        )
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

      const isSideChat = Boolean(runSession?.parentSessionId)
      const isDirectFrozenWorkflow = collaborationReadOnly(
        promptEnvelope.collaboration,
        promptEnvelope.collaborationAuthorization,
      )
      const isClarificationLeadMicroTurn = Boolean(
        run.delegationId && effectiveRoleId === LEAD_ROLE_ID,
      )
      const isDelegatedFromFrozenWorkflow = (() => {
        if (!run.delegationId || isClarificationLeadMicroTurn) return false
        const delegation = this.core.conversations.getRoleDelegation(run.delegationId)
        if (!delegation) return false
        const parentAuth = this.core.conversations.collaborationTurnAuthorization(
          delegation.parentRunId,
        )
        if (!parentAuth) return false
        if (parentAuth.replyIntentBasis?.kind === 'ask_only') return true
        return !['implement', 'repair', 'collaborate'].includes(parentAuth.stage)
      })()
      const strictFrozenReadOnly =
        (isSideChat && effectiveTurnWriteAccess === 'read_only') ||
        isDirectFrozenWorkflow ||
        isClarificationLeadMicroTurn ||
        isDelegatedFromFrozenWorkflow
      const directRoleReadOnlyReminder =
        effectiveTurnWriteAccess === 'read_only' && !strictFrozenReadOnly && !run.delegationId
          ? 'Read-only role boundary: do not modify repository files; write any temporary scratch files only under the system temp directory.'
          : undefined
      const effectiveRoleInstructions = [
        resolvedRoleConfig.instructions?.trim(),
        directRoleReadOnlyReminder,
      ]
        .filter((part): part is string => Boolean(part))
        .join('\n\n')
      const resumeResolution = context?.nativeSessionId
        ? undefined
        : this.core.conversations.resolveDelegationResumeForRun(run)
      if (resumeResolution?.kind === 'invalid') {
        throw new AgentExecutionError('context_resume_failed', resumeResolution.message, false)
      }
      const effectiveNativeSessionId =
        context?.nativeSessionId ??
        (resumeResolution?.kind === 'resume' ? resumeResolution.nativeSessionId : undefined)
      execution.promptEnvelope = promptEnvelope
      adapter.preflightPrompt?.({
        runId: run.id,
        sessionId: run.sessionId,
        ...(isSideChat ? { isSideChat: true } : {}),
        roleId: effectiveRoleId,
        roleSlug: effectiveRoleSlug,
        roleCapability: effectiveRoleCapability,
        rolePersistence: effectiveRolePersistence,
        turnWriteAccess: effectiveTurnWriteAccess,
        strictFrozenReadOnly,
        subagentDepth: effectiveSubagentDepth,
        ...(run.delegationId ? { delegationId: run.delegationId } : {}),
        ...(effectiveRoleInstructions ? { roleInstructions: effectiveRoleInstructions } : {}),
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
      if (promptEnvelope.collaboration && !promptEnvelope.collaborationBasis) {
        promptEnvelope.collaborationBasis = await this.core.sendAndSteer.collaborationBasis(
          promptEnvelope.collaboration,
          promptEnvelope.message.id,
          signal,
        )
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
      const forbidWriteRolesForLead = leadDelegationPolicy === 'read_only_only'
      const attachDroppedSuggestedPaths = <T extends { readonly ok: boolean }>(
        result: T,
        suggestedPaths?: readonly string[],
      ): T => {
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
        sessionId: run.sessionId,
        parentRunId: run.id,
        rootUserMessageId: run.userMessageId,
        expectedRole:
          settings.roles.find((role) => !role.retiredAt && role.slug === req.roleSlug) ?? null,
        forbidWriteRoles: forbidWriteRolesForLead,
      })
      const hasReviewOrInputCmd = collaborationReviewOrInputCommand(
        promptEnvelope.collaboration,
        promptEnvelope.collaborationAuthorization,
      )

      const host: RunExecutionHost = {
        lifecycle: {
          recordExecutor: (executorId) => {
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
              this.core.publish(this.core.conversations.recordExecutor(run.id, executorId))
            }
          },
          observeNativeTitle: (nativeSessionId, logicalTitle) => {
            if (currentControl() && !logicalTitle) {
              this.core.interactions.observeNativeTitle(
                run.sessionId,
                adapter,
                nativeSessionId,
                run.bindingGeneration ?? 1,
              )
              this.core.interactions.scheduleNativeTitleSync(run.sessionId)
            }
          },
          observeNativeDelta: (value) => {
            if (stillOwned()) this.core.observeNativeDelta(owner, value)
          },
          recordDispatch: (phase, nativeId, executorId) => {
            if (phase === 'possibly_sent') {
              try {
                this.core.conversations.assertWorkflowDispatch(run.id)
              } catch {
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
              runDeliveryPossible = true
              if (execution.run.id === run.id) {
                execution.deliveryPossible = true
              }
            }
            if (stillOwned()) {
              this.core.publish(
                this.core.conversations.recordDispatch(run.id, phase, nativeId, executorId),
              )
              if (phase === 'accepted') {
                markInjectedCutoffs()
                if (!promptEnvelope.collaboration && effectiveRoleId === LEAD_ROLE_ID) {
                  this.core.sessionControlTools.notifyParentSessionsOfChildUpdate(run.sessionId)
                }
              }
            }
          },
          commitOccupiedForkRebind: (rebind) => commitAutoForkRebindForRun(this.core, run, rebind),
          recordNativeEvidence: (evidence) => {
            if (this.core.disposed) {
              recordClosingNativeEvidence(
                this.core.conversations,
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
              (this.core.conversations.findRun(run.id)?.executorId &&
                evidence.identity.executorId !==
                  this.core.conversations.findRun(run.id)?.executorId)
            ) {
              return
            }
            archiver.admitTerminalReceipt(evidence)
          },
          recordInputConsumption: (id, identity) => {
            if (!stillOwned() || !identity.nativeTurnId) return
            archiver.flush()
            const steering = execution.steering
            this.core.publish(
              this.core.conversations.recordQueuedSteerConsumption(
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
            this.core.sendAndSteer.refreshExecutionInputScope(execution)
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
            if (
              report.runId !== run.id ||
              report.bindingGeneration !== (run.bindingGeneration ?? 1)
            ) {
              return
            }
            const patch = this.core.conversations.recordBackgroundReportUnavailable(report)
            if (patch) this.core.publish(patch)
          },
          recordBackgroundReport: async (value) => {
            if (!stillOwned() || owner.observationController.signal.aborted) return
            const report = nativeBackgroundReportSchema.parse(value)
            if (
              report.runId !== run.id ||
              report.bindingGeneration !== (run.bindingGeneration ?? 1)
            ) {
              return
            }
            const task = (async () => {
              const recordUnavailableBestEffort = (
                sourceError?: unknown,
              ): { ok: true } | { ok: false; error: unknown } => {
                try {
                  const patch = this.core.conversations.recordBackgroundReportUnavailable(report)
                  if (patch && stillOwned()) this.core.publish(patch)
                  return { ok: true }
                } catch (unavailableError) {
                  if (
                    sourceError instanceof RunOperationConflictError &&
                    unavailableError instanceof RunOperationConflictError
                  ) {
                    return { ok: true }
                  }
                  owner.backgroundReportRecordingError ??= unavailableError
                  this.core.workspaceChanges?.observeUncertainEffects(run.id)
                  this.core.recordUnrecordedArchiveFailure(run.id, run.sessionId, unavailableError)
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
                const patch = await this.core.conversations.recordBackgroundReport(
                  report,
                  (bodySignal) => RunOutputArchiver.answerParts(report.text, bodySignal),
                  owner.observationController.signal,
                )
                if (patch && stillOwned()) this.core.publish(patch)
              } catch (error) {
                const unavailable = recordUnavailableBestEffort(error)
                if (!this.core.disposed) {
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
                if (!unavailable.ok && !this.core.disposed && !this.core.drainingForClose) {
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
            this.core.workspaceChanges?.observeUncertainEffects(run.id)
          },
          backgroundWorkChanged: () => {
            if (stillOwned()) {
              this.core.publish(this.core.conversations.metadataPatch(run.sessionId))
            }
          },
          reportNativeEffects: (report) => {
            if (this.core.disposed) {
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
                  this.core.conversations.recordNativeEffects(run.id, report.state, report.reason)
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
                  this.core.publish(this.core.conversations.recordOutputFailure(run.id, failure))
                  if (this.core.conversations.findRun(run.id)?.dispatchPhase === 'ended') {
                    this.core.publish(
                      this.core.conversations.settleKnownNativeEnding(run.id, failure),
                    )
                  }
                  owner.archiver.clearFailureRecordingError()
                  if (owner.backgroundReportRecordingError === undefined) {
                    this.core.unrecordedArchiveFailures.delete(run.id)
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
              this.core.recovery.clearBackgroundStop(owner)
              if (effectiveState === 'unknown') owner.backgroundStopUnconfirmed = true
            }
            const applyTerminalEffects = (
              stateToCommit: 'settled' | 'unknown' | 'not_dispatched',
              reasonToCommit?: string,
            ): boolean => {
              let committedState: 'settled' | 'unknown' | 'not_dispatched' | undefined
              try {
                this.core.publish(
                  this.core.conversations.recordNativeEffects(
                    run.id,
                    stateToCommit,
                    reasonToCommit,
                  ),
                )
                committedState = stateToCommit
              } catch {
                const dbState = this.core.conversations.findRun(run.id)?.nativeEffectsState
                if (
                  dbState === 'settled' ||
                  dbState === 'unknown' ||
                  dbState === 'not_dispatched'
                ) {
                  committedState = dbState
                }
              }
              if (!committedState) return false
              try {
                if (committedState === 'unknown') {
                  for (const patch of applyUnknownNativeEffectsCleanup(this.core, run)) {
                    this.core.publish(patch)
                  }
                }
                const saved = this.core.conversations.findRun(run.id)
                if (
                  committedState === 'settled' &&
                  (reasonToCommit === 'workflow_input_withheld' ||
                    reasonToCommit === 'native_turn_not_started') &&
                  saved &&
                  !saved.nativeTurnId &&
                  !saved.nativeOutcome &&
                  ['not_sent', 'rejected'].includes(saved.dispatchPhase ?? '') &&
                  this.core.conversations.ownsNativeControl(run.id)
                ) {
                  restorePreDispatchBinding(saved, reasonToCommit === 'workflow_input_withheld')
                }
                if (committedState === 'settled' && saved) settleDelayedPreDispatchFailure(saved)
                this.core.publish(this.core.conversations.reconcileCompletedCollaboration(run.id))
              } finally {
                release()
                this.core.collaboration.schedulePendingRoutedContinuations()
              }
              return true
            }
            if (effectiveState === 'pending') {
              this.core.publish(
                this.core.conversations.recordNativeEffects(run.id, 'pending', effectiveReason),
              )
              return
            }
            if (!applyTerminalEffects(effectiveState, effectiveReason)) {
              // Persist failed before commit: revoke compound Stop and release the in-memory
              // observation owner so the session is never permanently wedged in RAM.
              try {
                this.core.recovery.safeRevokeCompoundStop(
                  run.sessionId,
                  run.id,
                  'Background work could not be confirmed. Resume when ready, or edit or remove the queued message.',
                )
              } finally {
                release()
                this.core.collaboration.schedulePendingRoutedContinuations()
              }
            }
          },
        },
        workflow: {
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
                        this.core.conversations.validateRoleDelegation(toDelegationPayload(req)),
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
                      message: 'This background wake delegation belongs to a released Lead turn.',
                      nextStep: 'Finish this wake notification without delegating.',
                    }
                  }
                  if (
                    this.core.activeExecutions
                      .forSession(run.sessionId)
                      .some((entry) => entry.run.id !== run.id)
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
          requestPermission: (request, ioSignal) =>
            this.core.interactions.requestNativePermission(interactionOwner(), request, ioSignal),
          requestUserInput: (request, ioSignal) =>
            this.core.interactions.requestNativeUserInput(interactionOwner(), request, ioSignal),
        },
        sessionControl: this.core.sessionControlTools.createPortForRun({
          sessionId: run.sessionId,
          runId: run.id,
          roleId: effectiveRoleId,
          subagentDepth: effectiveSubagentDepth,
          isSideChat,
          delegationId: run.delegationId,
          hasReviewTool: hasReviewOrInputCmd,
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
              stage: promptEnvelope.collaboration?.stage,
              openMode: promptEnvelope.collaboration
                ? isCollaborationOpenMode(promptEnvelope.collaboration)
                : undefined,
              replyIntentKind: promptEnvelope.collaborationAuthorization?.replyIntentBasis?.kind,
              isReviewCommand: hasReviewOrInputCmd,
            }),
          sourcePermissionMode: run.permissionMode,
          sourceReadOnly: isLeadSessionControlReadOnlySource({
            effectiveTurnWriteAccess,
            effectiveRoleCapability,
            effectiveRoleId,
            effectiveSubagentDepth,
            isSideChat,
            strictFrozenReadOnly,
            roles: settings.roles,
          }),
          ...(run.contextMode ? { contextMode: run.contextMode } : {}),
          runSignal: signal,
          isTurnActive: () => stillOwned() && !signal.aborted,
        }),
      }

      const runInput: AgentRunInput = {
        host,
        runId: run.id,
        sessionId: run.sessionId,
        ...(isSideChat ? { isSideChat: true } : {}),
        ...(expectedBackgroundHandoff ? { expectedBackgroundHandoff } : {}),
        roleId: effectiveRoleId,
        roleSlug: effectiveRoleSlug,
        roleCapability: effectiveRoleCapability,
        rolePersistence: effectiveRolePersistence,
        turnWriteAccess: effectiveTurnWriteAccess,
        strictFrozenReadOnly,
        subagentDepth: effectiveSubagentDepth,
        ...(run.delegationId ? { delegationId: run.delegationId } : {}),
        ...(effectiveRoleInstructions ? { roleInstructions: effectiveRoleInstructions } : {}),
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
      if (
        effectiveTurnWriteAccess === 'read_only' &&
        !isSideChat &&
        runProject?.kind === 'git' &&
        !this.readOnlyGitSnapshots.has(run.id)
      ) {
        this.inFlightReadOnlyBaselines.add(run.id)
        try {
          await prepareReadOnlyGitAuditBaseline({
            snapshots: this.readOnlyGitSnapshots,
            activeWriteCheckouts: this.activeWriteCheckouts,
            conversations: this.core.conversations,
            publishIfOpen: (patch) => this.core.publish(patch),
            isOwnedAndOpen: () => this.ownsExecution(execution, run.id) && !this.core.disposed,
            isProtectedSnapshotKey: (id) =>
              this.core.activeExecutions.getByRunId(id) !== undefined ||
              this.core.nativeObservations.has(id) ||
              this.inFlightReadOnlyBaselines.has(id) ||
              this.failedWorkspaceFinalizations.has(id) ||
              this.finalizingWorkspaceChanges.has(id),
            run,
            cwd,
            canonicalAuditCwd: canonicalizePathSync(cwd),
            signal,
          })
        } finally {
          this.inFlightReadOnlyBaselines.delete(run.id)
        }
      }

      if (!this.ownsExecution(execution, run.id)) {
        this.readOnlyGitSnapshots.delete(run.id)
        this.settleUnstartedAutoPausedRun(execution, run)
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
      this.core.publish(this.core.conversations.recordNativeEffects(run.id, 'pending'))
      enteredNativeAdapter = true
      execution.enteredNativeAdapter = true

      let notifiedParentTurnStarted = false
      for await (const event of adapter.run(runInput, signal)) {
        if (this.core.disposed) return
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
        durationMs: Date.now() - diagnosticStartedAt,
      })
      if (
        execution.cancelledByUser &&
        saved &&
        (saved.dispatchPhase === 'not_sent' || saved.dispatchPhase === 'rejected')
      ) {
        settlePreDispatchUserStop(saved)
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
      const failure = classifyAgentError(error)
      const userStopCancelError = isUserStopCancellationError(
        error,
        signal,
        execution.cancelledByUser,
      )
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
      // R2-A3: When native terminal `ended` is already durable, defer collaboration settlement
      // until after `archiver.drain()` so an archived completed snapshot is not prematurely
      // locked to `interrupted` or stamped with `pact.output_unavailable`.
      if (saved?.dispatchPhase !== 'ended') {
        this.core.conversations.finishCollaboration(
          run.id,
          false,
          execution.cancelledByUser ? 'Stopped by the user.' : failure.message,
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
        durationMs: Date.now() - diagnosticStartedAt,
      })
      if (
        !enteredNativeAdapter &&
        userStopCancelError &&
        saved?.status === 'interrupted' &&
        saved.failureKind === 'user_stopped'
      ) {
        if (saved.nativeEffectsState === 'pending') {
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
          !execution.cancelledByUser &&
          drainedSaved?.nativeOutcome === 'completed' &&
          !archiver.outputFailure &&
          this.core.conversations.hasCompleteResponse(run.id)
        this.core.publish(
          execution.cancelledByUser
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
        if (completedReceipt && !execution.cancelledByUser) {
          this.reconcileOwnedCompletedCollaboration(run.id, completedReceipt)
        }
      } else if (saved?.dispatchPhase === 'rejected' || saved?.dispatchPhase === 'not_sent') {
        if (
          execution.cancelledByUser &&
          userStopCancelError &&
          !archiver.outputFailure &&
          saved.status === 'interrupted' &&
          saved.failureKind === 'user_stopped'
        ) {
          settlePreDispatchUserStop(saved)
          return
        }
        this.core.publish(
          this.core.conversations.failRun(run.id, failure.kind, failure.message, false),
        )
        this.core.gate.recordSettledBatchSandboxFailure(run.id)
        const provenUnsentWithheld =
          error instanceof NativeInputWithheldError &&
          (!runDeliveryPossible || saved.dispatchPhase === 'rejected') &&
          !saved.nativeTurnId &&
          !saved.nativeOutcome &&
          !this.core.interactions.pendingNativeInteractions(run.sessionId).length
        const withheldSettled =
          provenUnsentWithheld &&
          !adapter.hasActiveBackgroundWork?.(run.id) &&
          (saved.nativeEffectsState === undefined ||
            ['not_dispatched', 'settled'].includes(saved.nativeEffectsState))
        if (withheldSettled) {
          restorePreDispatchBinding(this.core.conversations.findRun(run.id)!, true)
        }
        const currentContext = isEphemeralCold
          ? undefined
          : this.core.conversations.nativeContext(run.sessionId, run.agentId, run.roleId)
        const preDispatchProvenUnsent =
          (!runDeliveryPossible || saved.dispatchPhase === 'rejected') &&
          !saved.nativeTurnId &&
          !saved.nativeOutcome &&
          !adapter.hasActiveBackgroundWork?.(run.id) &&
          !this.core.interactions.pendingNativeInteractions(run.sessionId).length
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
          (refreshedEffectsState === undefined ||
            ['not_dispatched', 'settled'].includes(refreshedEffectsState))
        const awaitingDelayedPhysicalSettlement = Boolean(
          !provenUnsent &&
          (!runDeliveryPossible || saved.dispatchPhase === 'rejected') &&
          !saved.nativeTurnId &&
          !saved.nativeOutcome &&
          !this.core.interactions.pendingNativeInteractions(run.sessionId).length &&
          (saved.nativeEffectsState === 'pending' || adapter.hasActiveBackgroundWork?.(run.id)),
        )
        const nativeRejectionKind =
          error instanceof NativeThreadOccupiedError
            ? ('occupied' as const)
            : error instanceof NativeThreadArchivedError
              ? ('archived' as const)
              : undefined
        if (awaitingDelayedPhysicalSettlement) {
          pendingPreDispatchFailure = {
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
        if (confirmedUnsentBinding) {
          this.core.publish(
            this.core.conversations.setContinuation(
              run.sessionId,
              run.agentId,
              'ready',
              safeNativePermissionText(failure.message, 240),
              run.bindingGeneration,
              {
                kind: failure.kind,
                message: safeNativePermissionText(failure.message, 1024),
                action: 'none',
              },
              run.roleId,
            ),
          )
          const returnedPatch = this.core.conversations.returnUnsentRunInput(run.sessionId, run.id)
          if (returnedPatch) this.core.publish(returnedPatch)
        }
        const capacityRefusedBeforeStartup =
          error instanceof NativeCapacityError &&
          saved.dispatchPhase === 'not_sent' &&
          !saved.nativeTurnId &&
          !saved.nativeOutcome &&
          !runDeliveryPossible &&
          !adapter.hasActiveBackgroundWork?.(run.id)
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
          error instanceof ClaudeHandoffUnavailableError &&
          provenUnsent &&
          !adapter.hasActiveBackgroundWork?.(run.id)
        if (handoffUnavailable) {
          const returnedPatch = this.core.conversations.returnUnsentRunInput(run.sessionId, run.id)
          if (returnedPatch) this.core.publish(returnedPatch)
        }
        const unchangedReadyBinding =
          confirmedUnsentBinding ||
          withheldSettled ||
          handoffUnavailable ||
          (context?.continuationState === 'ready' &&
            currentContext?.continuationState === 'ready' &&
            currentContext.nativeSessionId === context.nativeSessionId &&
            currentContext.bindingGeneration === context.bindingGeneration &&
            ((error instanceof PermissionModeRejectedError &&
              (!adapter.hasActiveBackgroundWork?.() ||
                (run.agentId === 'claude' &&
                  saved.dispatchPhase === 'rejected' &&
                  !saved.nativeTurnId &&
                  !saved.nativeOutcome &&
                  !runDeliveryPossible))) ||
              capacityRefusedBeforeStartup))
        settlePreDispatchFailure(
          saved,
          {
            kind: failure.kind,
            message: failure.message,
            nativeRejectionKind,
          },
          { provenUnsent, unchangedReadyBinding },
        )
      } else {
        this.core.workspaceChanges?.observeUncertainEffects(run.id)
        this.core.publish(
          this.core.conversations.observationUnavailable(
            run.id,
            'Pact could not confirm the native Turn.',
          ),
        )
      }
    } finally {
      archiver.flushForeground()
      owner.foregroundExited = true
      release()
      if (!this.core.nativeObservations.has(run.id)) this.activeWriteCheckouts.delete(run.id)
    }
  }
}
