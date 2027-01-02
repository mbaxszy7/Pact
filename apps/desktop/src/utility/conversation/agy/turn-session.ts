import { setImmediate as yieldToIngress } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'

import type { AgentRunInput } from '@pact/agent-runtime'
import type { NormalizedAgentEvent, SessionPermissionMode } from '@pact/contracts'

import {
  isRequestedStop,
  readRunStopAbortReason,
  remainingStopBudgetMs,
  resolveReadOnlyModeFlags,
  RunLifecycleKernel,
  validateSourceGrant,
} from '@pact/agent-runtime'
import { collaborationAskMode, collaborationPlanMode, LEAD_ROLE_ID } from '@pact/contracts'

import type {
  AgyIngress,
  AgyOrderedSessionStream,
  AgyPoolLease,
  AgyServerRequestOwnerHandle,
} from '../agy-acp-connection'
import type { NativeMemoryReservation } from '../native-working-memory'
import type { AgyAdapterRuntime } from './adapter-runtime'

import { recordDiagnostic } from '../../../diagnostics/utility-log'
import { AgentAnswerAssembler } from '../agent-answer-assembler'
import {
  AgentExecutionError,
  NativeCapacityError,
  NativeInputWithheldError,
  PermissionModeRejectedError,
} from '../agent-execution-error'
import {
  AGY_MAX_CONTEXTS,
  AGY_SESSION_LIFECYCLE_RPC_TIMEOUT_MS,
  createAgyRootFrameNotWrittenProof,
} from '../agy-acp-connection'
import { trailPortFor } from '../code-trail-mcp'
import { collaborationReadOnly, collaborationReviewMode } from '../collaboration-prompt'
import { agyPromptMemoryBytes } from '../native-image-content'
import { NativePermissionWait } from '../native-permission-wait'
import { bindAgySkillSelections } from '../native-skill-catalog'
import { TurnResourceScope } from '../turn-resource-scope'
import {
  classifyAgySessionLoadError,
  formatAgyRpcErrorMessage,
  parseAgyPromptTerminalReply,
  validateAgyFrame,
  validateAgyResponseSessionIdentity,
  type ParsedAgyPromptTerminalReply,
} from './frame-validator'
import { AgyRunMcpServer } from './peer-mcp-server'
import {
  AgyTurnInteractionRouter,
  buildAgyTurnSystemAppend,
  parseAcpSessionDescriptor,
  prepareAgyTurnPromptBlocks,
} from './permission-and-elicitation'
import { extractAllowedAgyBuiltinSkillFiles } from './role-readonly-guard'
import {
  AgyTurnBackgroundObserver,
  AgyTurnCancelController,
  AgyTurnEffectsReporter,
} from './turn-background-observer'
import { AgyTurnCollaborationTracker } from './turn-collaboration-tracker'
import {
  AgyPendingEventQueue,
  AgyPrePromptReplayTracker,
  AgyTurnFrameAdmitter,
} from './turn-frame-admitter'
import { AgyPermissionFrameSync, AgyPrePromptIngressDrainer } from './turn-ingress-sync'
import {
  AGY_CONTROL_DRAIN_HANDOFF_MS,
  AGY_MAX_TOOL_STATE_BYTES,
  AGY_MCP_CORRELATION_WAIT_MS,
  AGY_PHYSICAL_SETTLEMENT_GRACE_MS,
  AGY_PRE_PROMPT_IDENTITY_DEADLINE_MS,
  AGY_SESSION_METADATA_UPDATES,
  asString,
  awaitPhysicalCompletionBounded,
  classifyAgyCloseFailureDiagnostic,
  isPlainObject,
  type AcpConfigOptionEntry,
  type AcpSessionDescriptor,
  type ActiveAgyRun,
  type AgyToolState,
  type ValidatedAgyFrame,
} from './types'

/**
 * Drives one Antigravity ACP turn through RunLifecycleKernel, from lease acquisition
 * and bootstrap through dispatch, streaming and effects settlement (A1-A5).
 */
export class AgyTurnSession {
  readonly kernel: RunLifecycleKernel

  constructor(
    private readonly runtime: AgyAdapterRuntime,
    private readonly input: AgentRunInput,
    private readonly signal: AbortSignal,
  ) {
    const grantCheck = validateSourceGrant({
      runId: input.runId,
      nativeGeneration: input.nativeGeneration,
      hasSourceReader: Boolean(input.host?.workflow?.sourceReader),
      sourceGrant: input.promptEnvelope.sourceGrant,
      readerIdentity: input.host?.workflow?.sourceReader?.identity,
    })
    if (!grantCheck.ok) {
      throw new AgentExecutionError(
        'protocol_error',
        grantCheck.reason ?? 'The source reader has no exact root owner.',
        false,
      )
    }
    this.kernel = new RunLifecycleKernel({
      agentId: 'agy',
      runId: input.runId,
      sessionId: input.sessionId,
      nativeGeneration: input.nativeGeneration ?? input.runId,
      callbacks: {
        onExecutorBound: (executorId) => input.host?.lifecycle?.recordExecutor?.(executorId),
        onDispatchPhase: (phase, nativeSessionId, executorId) =>
          input.host?.lifecycle?.recordDispatch?.(phase, nativeSessionId, executorId),
      },
    })
  }

  async *run(): AsyncIterable<NormalizedAgentEvent> {
    const input = this.input
    const signal = this.signal
    signal.throwIfAborted()
    if (this.runtime.disposed) {
      throw new AgentExecutionError('agent_process_crash', 'Antigravity is shutting down.', false)
    }
    if (this.runtime.activeRuns.size >= AGY_MAX_CONTEXTS) {
      throw new NativeCapacityError(
        'Antigravity has too many active native contexts. Wait for one to settle; no new task was submitted.',
      )
    }

    const isLeadRoot =
      (input.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID && (input.subagentDepth ?? 0) === 0
    const workflow = input.promptEnvelope.collaboration
    const authorization = input.promptEnvelope.collaborationAuthorization ?? workflow?.authorization
    const readOnlyStage = collaborationReadOnly(workflow, authorization)
    const { strictFrozenReadOnly, roleReadOnly, effectiveReadOnly } = resolveReadOnlyModeFlags({
      strictFrozenReadOnly: input.strictFrozenReadOnly,
      readOnlyStage,
      isSideChat: input.isSideChat,
      turnWriteAccess: input.turnWriteAccess,
      roleCapability: input.roleCapability,
    })
    const planModeStage = isLeadRoot && collaborationPlanMode(workflow, authorization)
    const askOnlyStage = Boolean(workflow && collaborationAskMode(workflow, authorization))
    const isReviewStage = collaborationReviewMode(workflow, authorization)
    const effectivePermissionMode: SessionPermissionMode = strictFrozenReadOnly
      ? 'ask'
      : (input.permissionMode ?? 'native')
    const permissionScope =
      !effectiveReadOnly && effectivePermissionMode === 'full' ? 'full' : 'standard'

    const tools = new Map<string, AgyToolState>()
    const collaboration = new AgyTurnCollaborationTracker({
      input,
      planModeStage,
      authorization,
    })
    let unresolvedPreBindOutput = false
    let foregroundDeltaDropped = false

    let sourceRetired = false
    const retireSourceReader = (): void => {
      if (sourceRetired) return
      sourceRetired = true
      input.host?.workflow?.sourceReader?.retire()
    }

    let resolvedSessionId: string | undefined = input.nativeSessionId
    let createdFreshSession = false
    let activeExecutorId = this.runtime.pool.executorId
    let rootFirstByteWritten = false
    let rootWithheldByGuard = false
    let inputWithheldError: NativeInputWithheldError | PermissionModeRejectedError | undefined
    let promptEnteredTransport = false
    let rootConfirmedNotSent = false
    const isConfirmedZeroBytesSent = (): boolean =>
      (!promptEnteredTransport && !rootFirstByteWritten) || rootConfirmedNotSent
    let promptRpcCompleted = false
    let promptReplyReceived = false
    let userCancelRequested = false
    let rootTerminal = false
    let rootReleasing = false
    let foregroundReleased = false
    let controlDrainActive = false
    let onControlSettled: (() => void) | undefined
    let enableEventDiscardMode: (() => void) | undefined

    const foregroundScope = new TurnResourceScope()
    const retainedScope = new TurnResourceScope()
    let lease: AgyPoolLease | undefined
    let sessionStream: AgyOrderedSessionStream | undefined
    let promptMemoryReservation: NativeMemoryReservation | undefined
    let toolStateMemoryReservation: NativeMemoryReservation | undefined
    let foregroundDedupMemoryReservation: NativeMemoryReservation | undefined
    let mcpCorrelationMemoryReservation: NativeMemoryReservation | undefined
    let publishedPlanMemoryReservation: NativeMemoryReservation | undefined
    let pendingEventsMemoryReservation: NativeMemoryReservation | undefined
    let stagedPreBindMemoryReservation: NativeMemoryReservation | undefined
    let foreignExecIdsMemoryReservation: NativeMemoryReservation | undefined
    let postCutoffBgMemoryReservation: NativeMemoryReservation | undefined
    let serverRequestOwner: AgyServerRequestOwnerHandle | undefined
    let backgroundObserver: AgyTurnBackgroundObserver | undefined
    let activeRun: ActiveAgyRun | undefined
    let clearCancelGraceTimer: (() => void) | undefined
    const clearCancelGrace = (): void => {
      clearCancelGraceTimer?.()
      clearCancelGraceTimer = undefined
    }
    let promptSettled = false
    const promptRpcAbort = new AbortController()
    const runDisposeAbort = new AbortController()
    const runSignal = AbortSignal.any([signal, runDisposeAbort.signal])
    const observation = new AbortController()
    const runFinalizer = Promise.withResolvers<void>()
    let stopStreamPump: (() => void) | undefined
    let drainBufferedPostCutoff: (() => void) | undefined
    let stopPrePromptDrain: ((drainRemaining?: boolean) => Promise<void>) | undefined
    let handoffOrderedStreamToBackground: ((onRetainedCleanup: () => void) => void) | undefined
    let cleanupForegroundResources:
      | ((opts?: { readonly keepForeignExecReservation?: boolean | undefined }) => void)
      | undefined
    let compactTerminalCommitted = false
    let finalTerminalEvidenceCommitted = false
    let compactTerminalCommitError: unknown
    let liveTerminalOutcome: 'completed' | 'interrupted' | 'failed' | undefined
    let clearControlDrainTimer: (() => void) | undefined
    const clearControlDrain = (): void => {
      clearControlDrainTimer?.()
      clearControlDrainTimer = undefined
    }
    let releaseReplayMarker: (() => void) | undefined
    let settlePromptFromResponseRef: ((res: object) => void) | undefined
    let promptRpcResolvedResponseRef: object | undefined
    const ensureCompactEndedCommitted = (): boolean => {
      if (compactTerminalCommitted || finalTerminalEvidenceCommitted) return true
      if (!liveTerminalOutcome || !activeRun || !resolvedSessionId) return false
      rootTerminal = true
      activeRun.rootTerminal = true
      this.kernel.recordTerminal(liveTerminalOutcome)
      try {
        this.runtime.recordEvidence(
          input,
          resolvedSessionId,
          activeExecutorId,
          { kind: 'ended', source: 'live_terminal', outcome: liveTerminalOutcome },
          activeRun.nativeTurnId,
        )
        compactTerminalCommitted = true
        return true
      } catch (err) {
        compactTerminalCommitError ??= err
        return false
      }
    }

    const loadHostTrajectoryIdentity = (loadSignal: AbortSignal, deadlineAt?: number) =>
      this.runtime.bootstrap.loadHostTrajectoryIdentity({
        resolvedSessionId,
        cwd: lease?.canonicalCwd ?? input.cwd,
        observationSignal: observation.signal,
        callerSignal: signal,
        loadSignal,
        deadlineAt,
      })

    const mcpServer = new AgyRunMcpServer({
      runId: input.runId,
      ...(input.isSideChat ? { isSideChat: true } : {}),
      roleId: input.roleId,
      subagentDepth: input.subagentDepth,
      delegationId: input.delegationId,
      codeTrail: trailPortFor(input),
      taskControl: input.host?.taskControl,
      sessionControl: input.host?.sessionControl,
      getNativeSessionId: () => resolvedSessionId,
      getExecutorId: () => activeExecutorId,
      getExecutionId: () => activeRun?.providerExecutionId,
      getRootStepIdx: () => activeRun?.rootStepIdx,
      hasZeroTurnStepBoundary: () => createdFreshSession,
      tryLoadHostTrajectoryId: async (remainingMs = AGY_MCP_CORRELATION_WAIT_MS) => {
        const budgetMs = Math.max(0, Math.min(AGY_MCP_CORRELATION_WAIT_MS, remainingMs))
        if (budgetMs <= 0) return undefined
        const res = await loadHostTrajectoryIdentity(
          AbortSignal.any([signal, observation.signal, AbortSignal.timeout(budgetMs)]),
          Date.now() + budgetMs,
        ).catch(() => undefined)
        if (res?.status !== 'ok') return undefined
        return { trajectoryId: res.trajectoryId, stepCount: res.stepCount }
      },
      bindingGeneration: input.bindingGeneration ?? 1,
      isRootCurrent: () =>
        !this.runtime.disposed &&
        rootFirstByteWritten &&
        !promptRpcCompleted &&
        !promptReplyReceived &&
        !rootTerminal &&
        !rootReleasing &&
        !foregroundReleased &&
        !signal.aborted,
      isSourceCurrent: () =>
        !this.runtime.disposed &&
        rootFirstByteWritten &&
        !promptRpcCompleted &&
        !promptReplyReceived &&
        !rootTerminal &&
        !sourceRetired &&
        !signal.aborted,
      workflow,
      authorization,
      requestSessionTitle: input.promptEnvelope.requestSessionTitle === true,
      sourceGrant: input.promptEnvelope.sourceGrant,
      sourceReader: input.host?.workflow?.sourceReader,
      isPlanRetentionCurrent: () => collaboration.isPlanRetentionCurrent(),
      recordOpenPlanFinalIntent: input.host?.workflow?.recordOpenPlanFinalIntent,
      validateDelegation: input.host?.workflow?.validateDelegation,
      enqueueDelegation: input.host?.workflow?.enqueueDelegation,
      compactRoster: input.promptEnvelope.compactRoster,
      reserveCorrelationBytes: (nextBytes) => {
        if (!mcpCorrelationMemoryReservation) return true
        try {
          mcpCorrelationMemoryReservation.resize(nextBytes)
          return true
        } catch {
          return false
        }
      },
    })

    let promptPhysicalSettled = false
    const cancelController = new AgyTurnCancelController({
      runtime: this.runtime,
      input,
      getActiveRun: () => activeRun,
      getResolvedSessionId: () => resolvedSessionId,
      getActiveExecutorId: () => activeExecutorId,
      getConnection: () => lease?.connection,
      isPromptPhysicalSettled: () => promptPhysicalSettled,
      hasServerPromptReply: () => promptRpcResolvedResponseRef !== undefined,
      isCancelEligible: () =>
        rootFirstByteWritten && !promptSettled && !promptRpcCompleted && !rootTerminal,
      isTurnClosedForCancel: () => rootTerminal || promptSettled || promptRpcCompleted,
    })
    const requestTurnCancel = cancelController.requestCancel.bind(cancelController)

    let replayingHistory = false
    let promptCutoffSeq: number | undefined
    const permissionFrameSync = new AgyPermissionFrameSync({
      getLatestEnqueuedSeq: () => sessionStream?.latestEnqueuedSeq?.() ?? 0,
      hasStagedPreBindNotifications: () =>
        Boolean(activeRun && activeRun.stagedPreBindNotifications.length > 0),
      isDisposed: () => this.runtime.disposed,
    })
    const isPermissionFramesCurrent = permissionFrameSync.isCurrent
    const notifyPermissionFrameSyncWaiters = permissionFrameSync.notifyWaiters
    const markOrderedIngressProcessed = permissionFrameSync.markOrderedIngressProcessed
    const waitForPermissionFramesCurrent = permissionFrameSync.waitForCurrent
    let pushPendingEventForRouter: ((event: NormalizedAgentEvent) => void) | undefined
    let resizeToolStateBytesForRouter:
      | ((state: AgyToolState, nextBytes: number) => void)
      | undefined
    const prePromptReplay = new AgyPrePromptReplayTracker()
    let allowedExactReadFiles: readonly string[] = []
    const interactionRouter = new AgyTurnInteractionRouter({
      runtime: this.runtime,
      kernel: this.kernel,
      input,
      mcpServer,
      tools,
      approvedBrainPlanCalls: collaboration.approvedBrainPlanCalls,
      onBrainPlanWriteApproved: (toolCallId) => collaboration.onBrainPlanWriteApproved(toolCallId),
      readOnlyStage: strictFrozenReadOnly,
      roleReadOnly,
      planModeStage,
      askOnlyStage,
      readOnlyNonInteractive: effectiveReadOnly && (!isLeadRoot || askOnlyStage || isReviewStage),
      permissionMode: effectivePermissionMode,
      signal,
      getActiveRun: () => activeRun,
      getResolvedSessionId: () => resolvedSessionId,
      getActiveExecutorId: () => activeExecutorId,
      isRootFirstByteWritten: () => rootFirstByteWritten,
      isRootTerminal: () => rootTerminal,
      isReplayingHistory: () => replayingHistory,
      isHistoricalPrePromptToolCall: (tcId) =>
        Boolean(activeRun?.resumedExistingSession || input.nativeSessionId) &&
        prePromptReplay.has(tcId),
      isPrePromptReplayIncomplete: () =>
        Boolean(activeRun?.resumedExistingSession || input.nativeSessionId) &&
        prePromptReplay.isIncomplete,
      getPromptCutoffSeq: () => promptCutoffSeq,
      arePermissionFramesCurrent: isPermissionFramesCurrent,
      waitForPermissionFramesCurrent,
      resizeToolStateBytes: (state, nextBytes) => resizeToolStateBytesForRouter?.(state, nextBytes),
      onRequestTurnCancel: () =>
        requestTurnCancel({
          onError: () => {
            if (!rootTerminal) {
              reportUnknown(
                'Native Antigravity cancellation could not be confirmed; observation remains active.',
              )
            }
          },
        }),
      pushPendingEvent: (ev) => pushPendingEventForRouter?.(ev),
    })
    const interactionControllers = interactionRouter.interactionControllers
    const cancelDisownedInteractions = (): void => interactionRouter.cancelDisowned()
    const abortOutstandingInteractions = (): void => interactionRouter.abortAll()
    const effectsReporter = new AgyTurnEffectsReporter({
      runtime: this.runtime,
      input,
      getActiveRun: () => activeRun,
    })
    const detachActiveRun = (): void => effectsReporter.detachActiveRun()
    const reportSettled = (): void => effectsReporter.reportSettled()
    const reportUnknown = (reason: string): void => effectsReporter.reportUnknown(reason)

    // Register base retained teardown steps in bottom-to-top LIFO order so pool lease release
    // ALWAYS runs last (after background unsubscribe, reservations, source reader, and observation).
    retainedScope.add('pool_lease', () => {
      lease?.release()
      lease = undefined
    })
    retainedScope.add('detach_active_run', () => detachActiveRun())
    retainedScope.add('observation_abort', () => observation.abort())
    retainedScope.add('retire_source_reader', () => retireSourceReader())

    const recordHostBeforeRootStart = (): void => {
      if (resolvedSessionId && input.host?.recovery) {
        input.host?.recovery.recordConfirmedUnsent(
          { kind: 'host_before_root_start' },
          { executorId: activeExecutorId, nativeSessionId: resolvedSessionId },
        )
      }
    }

    let zeroInputClosePromise: Promise<void> | undefined
    const closeZeroInputSessionOnce = (maxTimeoutMs?: number): Promise<void> => {
      if (zeroInputClosePromise) return zeroInputClosePromise
      if (
        !createdFreshSession ||
        !resolvedSessionId ||
        !isConfirmedZeroBytesSent() ||
        !lease?.connection.isOpen
      ) {
        return Promise.resolve()
      }
      const timeoutMs = maxTimeoutMs !== undefined ? Math.min(1_500, maxTimeoutMs) : 1_500
      if (timeoutMs <= 0) {
        return Promise.resolve()
      }
      const targetSessionId = resolvedSessionId
      const targetLease = lease
      zeroInputClosePromise = (async () => {
        const closeRes = await targetLease.closeSession(targetSessionId, { timeoutMs })
        if (closeRes.confirmed) {
          this.runtime.sessionModes.delete(targetSessionId)
        } else {
          const closeDiag = classifyAgyCloseFailureDiagnostic(closeRes.reason)
          recordDiagnostic({
            operation: 'native_check',
            phase: 'failed',
            level: 'warn',
            scope: 'run',
            sessionId: input.sessionId,
            runId: input.runId,
            agentId: 'agy',
            executorId: activeExecutorId,
            nativeMethod: 'session/close',
            failureSource: closeDiag.failureSource,
            code: closeDiag.code,
          })
        }
      })()
      return zeroInputClosePromise
    }

    let emergencyCleanedUp = false
    let finalizationPromise: Promise<void> | undefined
    const completeFinalTeardown = (options: {
      emergency: boolean
      unknownReason?: string | undefined
    }): Promise<void> => {
      if (options.emergency) {
        emergencyCleanedUp = true
      }
      if (finalizationPromise) {
        return finalizationPromise
      }
      controlDrainActive = false
      onControlSettled = undefined
      finalizationPromise = (async () => {
        let cleanupFailure: unknown = compactTerminalCommitError
        const runIsolated = (fn: () => void): void => {
          try {
            fn()
          } catch (err) {
            cleanupFailure ??= err
          }
        }
        try {
          clearCancelGrace()
          clearControlDrain()
          runIsolated(() => releaseReplayMarker?.())
          // B-F5: If transport already received a verified root reply while consumer paused at soft cap,
          // unblock backpressure and settle that reply BEFORE stopping the stream pump and closing stream.
          if (promptRpcResolvedResponseRef !== undefined && !promptSettled) {
            runIsolated(() => enableEventDiscardMode?.())
            runIsolated(() => settlePromptFromResponseRef?.(promptRpcResolvedResponseRef!))
          }
          promptRpcAbort.abort()
          await stopPrePromptDrain?.(false).catch(() => undefined)
          runIsolated(() => stopStreamPump?.())
          if (!options.emergency && !emergencyCleanedUp) {
            runIsolated(() => drainBufferedPostCutoff?.())
          }
          runIsolated(() => ensureCompactEndedCommitted())
          foregroundReleased = true
          controlDrainActive = false
          const isEmergency = options.emergency || emergencyCleanedUp
          if (isEmergency || !rootTerminal) {
            rootTerminal = true
          }
          if (activeRun) {
            activeRun.foregroundReleased = true
            if (activeRun.controlDrainActive) {
              activeRun.controlDrainActive = false
              runIsolated(() => input.host?.effects?.backgroundWorkChanged?.())
            }
            if (isEmergency || rootTerminal) {
              activeRun.rootTerminal = true
            }
            runIsolated(() => this.runtime.projector.notifyRootExecutionWaiters(activeRun!))
          }
          const fullyDrainedBeforeEmergency =
            isEmergency &&
            Boolean(activeRun) &&
            finalTerminalEvidenceCommitted &&
            !effectsReporter.isUnknownReported &&
            !activeRun!.backgroundUnconfirmed &&
            activeRun!.activeBackgroundTasks.size === 0 &&
            !(backgroundObserver?.hasPendingWork() ?? false)
          runIsolated(() =>
            this.runtime.invalidateNonTerminalEvidence(input.runId, resolvedSessionId),
          )
          // Root Turn has ended: unconditionally revoke and close MCP server before releasing its reservation.
          runIsolated(() => mcpServer.revokeRun())
          await mcpServer.close().catch((err) => {
            cleanupFailure ??= err
          })
          const retainBackground =
            !isEmergency &&
            !this.runtime.disposed &&
            Boolean(
              activeRun &&
              activeRun.activeBackgroundTasks.size > 0 &&
              rootTerminal &&
              (compactTerminalCommitted || finalTerminalEvidenceCommitted),
            )
          runIsolated(() =>
            cleanupForegroundResources?.({ keepForeignExecReservation: retainBackground }),
          )
          cleanupFailure ??= foregroundScope.dispose()
          if (!retainBackground) {
            runIsolated(() => {
              foreignExecIdsMemoryReservation?.release()
              foreignExecIdsMemoryReservation = undefined
            })
          }
          abortOutstandingInteractions()
          tools.clear()
          collaboration.clearApprovedCalls()
          if (!isEmergency) {
            const stopAbort = readRunStopAbortReason(signal)
            await closeZeroInputSessionOnce(
              isRequestedStop(stopAbort) ? remainingStopBudgetMs(stopAbort) : undefined,
            ).catch(() => undefined)
          }
          runIsolated(() => {
            serverRequestOwner?.dispose()
            serverRequestOwner = undefined
          })
          if (retainBackground && activeRun) {
            const retainedRun = activeRun
            const cleanupRetained = (): void => {
              retainedScope.dispose()
            }
            try {
              handoffOrderedStreamToBackground?.(cleanupRetained)
            } catch {
              detachActiveRun()
              reportUnknown(
                'Antigravity background observer handoff exceeded connection listener capacity.',
              )
              sessionStream?.close()
              sessionStream = undefined
              cleanupRetained()
            }
            sessionStream?.close()
            sessionStream = undefined
            if (
              !retainedScope.isDisposed &&
              (retainedRun.observation.signal.aborted ||
                this.runtime.disposed ||
                emergencyCleanedUp)
            ) {
              backgroundObserver?.closeRetainedBackground({
                reason: 'disposed',
                emergency: emergencyCleanedUp || this.runtime.disposed,
              })
              cleanupRetained()
            } else if (!retainedScope.isDisposed) {
              retainedRun.observation.signal.addEventListener(
                'abort',
                () => {
                  backgroundObserver?.closeRetainedBackground({
                    reason: 'disposed',
                    emergency: true,
                  })
                  cleanupRetained()
                },
                { once: true },
              )
            }
          } else {
            runIsolated(() => {
              sessionStream?.close()
              sessionStream = undefined
            })
            if (!isEmergency) {
              await backgroundObserver?.awaitTail().catch(() => undefined)
            }
            // Carbon B-3: Detach activeRun BEFORE reporting terminal effects so RunExecutor sees
            // `hasActiveBackgroundWork(runId) === false` and deterministically reclaims nativeObservations.
            runIsolated(() => detachActiveRun())
            runIsolated(() =>
              effectsReporter.settleNonRetainedTerminalEffects({
                isEmergency,
                fullyDrainedBeforeEmergency,
                rootTerminal,
                confirmedZeroBytesSent: isConfirmedZeroBytesSent(),
                terminalEvidenceCommitted:
                  compactTerminalCommitted || finalTerminalEvidenceCommitted,
                unknownReason: options.unknownReason,
              }),
            )
            runIsolated(() =>
              backgroundObserver?.closeRetainedBackground({
                reason: 'disposed',
                emergency: isEmergency,
              }),
            )
            const revoked =
              permissionScope === 'full' && inputWithheldError && !rootFirstByteWritten
                ? lease
                : undefined
            const releaseFailure = retainedScope.dispose()
            cleanupFailure ??= releaseFailure
            if (revoked)
              await this.runtime.pool
                .retireFullAccess({
                  sessionId: input.sessionId,
                  canonicalCwd: revoked.canonicalCwd,
                })
                .catch((error) => {
                  cleanupFailure ??= error
                })
          }
          await this.kernel
            .settle({ retainBackgroundObservation: retainBackground })
            .catch((err) => {
              cleanupFailure ??= err
            })
        } finally {
          this.runtime.ownedRunHandles.delete(runHandle)
          runFinalizer.resolve()
        }
        if (cleanupFailure !== undefined) {
          throw cleanupFailure
        }
      })()
      return finalizationPromise
    }

    const finalizeRun = (options: { emergency: boolean }): Promise<void> => {
      if (options.emergency) {
        return completeFinalTeardown({ emergency: true })
      }
      if (finalizationPromise) {
        return finalizationPromise
      }
      // S2-F7: Body consumer exited early (e.g., archive persistence failure invoking generator.return())
      // while root control RPC is still live. Keep bounded control-only drain running until the root
      // reply/EOF settles so we never hand a `rootTerminal=false` Run to TurnBackgroundObserver.
      if (
        !emergencyCleanedUp &&
        !rootTerminal &&
        !promptSettled &&
        rootFirstByteWritten &&
        !isConfirmedZeroBytesSent() &&
        !this.runtime.disposed &&
        activeRun &&
        lease?.connection.isOpen
      ) {
        controlDrainActive = true
        foregroundReleased = true
        activeRun.foregroundReleased = true
        activeRun.controlDrainActive = true
        mcpServer.notifyRootStateChanged()
        input.host?.effects?.backgroundWorkChanged?.()
        enableEventDiscardMode?.()
        abortOutstandingInteractions()
        clearControlDrainTimer = foregroundScope.setTimeout(
          'control_drain_timer',
          () => {
            clearControlDrainTimer = undefined
            if (!controlDrainActive) return
            void completeFinalTeardown({
              emergency: true,
              unknownReason: 'Antigravity control-drain handoff exceeded its bounded timeout.',
            }).catch(() => undefined)
          },
          AGY_CONTROL_DRAIN_HANDOFF_MS,
          true,
        )
        onControlSettled = () => {
          if (!controlDrainActive) return
          void completeFinalTeardown({
            emergency: emergencyCleanedUp || this.runtime.disposed,
          }).catch(() => undefined)
        }
        observation.signal.addEventListener(
          'abort',
          () => {
            if (controlDrainActive) {
              void completeFinalTeardown({ emergency: true }).catch(() => undefined)
            }
          },
          { once: true },
        )
        return Promise.resolve()
      }
      return completeFinalTeardown({ emergency: false })
    }

    const runHandle = {
      runId: input.runId,
      cancel: (): void => {
        runDisposeAbort.abort(
          new AgentExecutionError(
            'agent_process_crash',
            'Antigravity adapter is shutting down.',
            false,
          ),
        )
        observation.abort()
        if (activeRun) {
          this.runtime.projector.notifyRootExecutionWaiters(activeRun)
        }
        for (const ctrl of interactionControllers) ctrl.abort()
        clearCancelGrace()
        void requestTurnCancel()
        promptRpcAbort.abort()
      },
      closeZeroInputSession: (deadlineAt?: number): Promise<void> =>
        closeZeroInputSessionOnce(deadlineAt),
      forceCleanup: (): Promise<void> => finalizeRun({ emergency: true }),
      finalized: runFinalizer.promise,
    }
    this.runtime.ownedRunHandles.add(runHandle)

    try {
      const bindings = input.promptEnvelope.skillInvocation?.bindings
      if (bindings?.some((skill) => skill.agentId === 'agy')) {
        const catalog = await this.runtime.discoverSkills(input.cwd, runSignal)
        allowedExactReadFiles = extractAllowedAgyBuiltinSkillFiles(
          bindAgySkillSelections(bindings, catalog),
          input.cwd,
          this.runtime.appDataDirs,
        )
      }

      const mcpDescriptor = mcpServer.hasTools ? await mcpServer.start() : undefined

      const turnSystem = buildAgyTurnSystemAppend({
        runPurpose: input.runPurpose,
        workflow,
        authorization,
        readOnlyStage: strictFrozenReadOnly,
        roleReadOnly,
        planModeStage,
        leadReadOnly: effectiveReadOnly && isLeadRoot,
        isLeadRoot,
        mcpServer,
        roleInstructions: input.roleInstructions,
        compactRoster: input.promptEnvelope.compactRoster,
      })

      lease = await this.runtime.pool.acquire({
        runId: input.runId,
        backgroundOperation: input.backgroundOperation,
        cwd: input.cwd,
        permissionScope,
        assertFullAccessAllowed:
          permissionScope === 'full' && input.host?.lifecycle?.assertPermissionCurrent
            ? () => input.host?.lifecycle?.assertPermissionCurrent?.()
            : undefined,
        permissionMode: effectivePermissionMode,
        readOnly: effectiveReadOnly,
        sessionId: input.sessionId,
        signal: runSignal,
      })
      const connection = lease.connection
      activeExecutorId = connection.executorId
      this.kernel.bindExecutor(activeExecutorId)

      await lease.ensureInitialized(runSignal)

      // Event queue fed by ordered server-request interactions (approval / question) and session updates.
      pendingEventsMemoryReservation = foregroundScope.trackReservation(
        'pending_events_mem',
        connection.reserveWorkingMemory(0),
        () => {
          pendingEventsMemoryReservation = undefined
        },
      )
      let barrierFailure: Error | undefined
      const eventQueue = new AgyPendingEventQueue(
        () => pendingEventsMemoryReservation,
        (err) => {
          barrierFailure ??= err instanceof Error ? err : new Error(String(err))
          if (activeRun) activeRun.barrierFailed = true
          eventQueue.enableDiscardMode()
          eventQueue.notifyEventLoop()
        },
      )
      enableEventDiscardMode = () => {
        eventQueue.enableDiscardMode()
      }
      const notifyEventLoop = (): void => eventQueue.notifyEventLoop()
      const isPendingEventsAtSoftCap = (): boolean => eventQueue.isAtSoftCap()
      const pushPendingEvent = (ev: NormalizedAgentEvent): void => eventQueue.push(ev)
      pushPendingEventForRouter = pushPendingEvent
      const shiftPendingEvent = (): NormalizedAgentEvent | undefined => eventQueue.shift()
      const clearPendingEvents = (): void => eventQueue.clear()

      const permissionWait = new NativePermissionWait()
      const releaseWaitObserver = permissionWait.subscribe(() => {
        if (
          activeRun?.turnAccepted &&
          !rootTerminal &&
          !compactTerminalCommitted &&
          !finalTerminalEvidenceCommitted &&
          !promptRpcCompleted &&
          resolvedSessionId
        ) {
          this.runtime.recordEvidence(
            input,
            resolvedSessionId,
            activeExecutorId,
            {
              kind: permissionWait.waiting ? 'waiting_user' : 'running',
              source: 'live_runtime',
            },
            activeRun.nativeTurnId,
          )
        }
      })
      observation.signal.addEventListener('abort', releaseWaitObserver, { once: true })

      const handleOrderedServerRequest = (
        req: Extract<AgyIngress, { kind: 'server_request' }>,
      ): boolean => {
        markOrderedIngressProcessed(req.seq)
        return interactionRouter.handleOrderedServerRequest({
          connection,
          canonicalCwd: lease!.canonicalCwd,
          permissionWait,
          req,
        })
      }

      // Register this Run in the connection's server-request owner registry for its full lifetime so
      // concurrent sessions sharing one connection properly reject ambiguous unscoped requests (-32601),
      // while session-scoped requests are routed in strict stdout order via `openSessionStream(sessionId)`.
      serverRequestOwner = connection.registerServerRequestOwner({
        ownerId: `run:${input.runId}`,
        knownSessionId: resolvedSessionId,
        handler: (message, seq?: number) => {
          const method = asString(Reflect.get(message, 'method'))
          const rpcId = Reflect.get(message, 'id')
          if (
            (typeof rpcId !== 'string' && typeof rpcId !== 'number') ||
            !method ||
            (method !== 'session/request_permission' && method !== 'elicitation/create') ||
            !isPlainObject(message)
          ) {
            return false
          }
          const effectiveSeq = seq ?? (promptCutoffSeq !== undefined ? promptCutoffSeq + 1 : 0)
          return handleOrderedServerRequest({
            kind: 'server_request',
            seq: effectiveSeq,
            rpcId,
            method,
            message,
          })
        },
      })

      const observePrePromptNotification = (note: object, targetSessionId: string): void => {
        prePromptReplay.observeNotification(note, targetSessionId, (n, sid) => {
          this.runtime.bootstrap.observeSessionTitleFromNotification(n, sid, input)
        })
      }

      let descriptor: AcpSessionDescriptor
      if (input.nativeSessionId) {
        resolvedSessionId = input.nativeSessionId
        replayingHistory = true
        const replaySid = input.nativeSessionId
        this.runtime.replayingSessions.set(
          replaySid,
          (this.runtime.replayingSessions.get(replaySid) ?? 0) + 1,
        )
        let replayMarkerReleased = false
        releaseReplayMarker = () => {
          if (replayMarkerReleased) return
          replayMarkerReleased = true
          const remainingReplays = (this.runtime.replayingSessions.get(replaySid) ?? 1) - 1
          if (remainingReplays <= 0) this.runtime.replayingSessions.delete(replaySid)
          else this.runtime.replayingSessions.set(replaySid, remainingReplays)
        }
        try {
          sessionStream = connection.openSessionStream(input.nativeSessionId)
          let replayConfigOptions: AcpConfigOptionEntry[] | undefined
          const loadOp = connection.requestOwned(
            'session/load',
            {
              sessionId: input.nativeSessionId,
              cwd: lease.canonicalCwd,
              mcpServers: mcpDescriptor ? [mcpDescriptor] : [],
              ...turnSystem.systemPromptMeta,
            },
            {
              timeoutMs: AGY_SESSION_LIFECYCLE_RPC_TIMEOUT_MS,
              signal: runSignal,
              replyTo: sessionStream,
            },
          )
          const loadResp = yield* this.runtime.bootstrap.awaitControlRpcWithConcurrentDrain({
            requestPromise: loadOp.result,
            requestId: loadOp.requestId,
            stream: sessionStream,
            shiftPendingEvent,
            setWakeup: (fn) => {
              eventQueue.wakeEventLoop = fn
            },
            onNotification: (replayed, seq) => {
              observePrePromptNotification(replayed, input.nativeSessionId!)
              const notifiedOptions = this.runtime.bootstrap.extractConfigOptionsFromNotification(
                replayed,
                input.nativeSessionId,
              )
              if (notifiedOptions) replayConfigOptions = notifiedOptions
              markOrderedIngressProcessed(seq)
            },
            onReplySeq: markOrderedIngressProcessed,
            onServerRequest: (req) => {
              handleOrderedServerRequest(req)
            },
          })
          const loadError = Reflect.get(loadResp, 'error')
          const loadResult = Reflect.get(loadResp, 'result')
          if (loadError || !isPlainObject(loadResult)) {
            throw classifyAgySessionLoadError(loadError, input.nativeSessionId)
          }
          const loadIdentity = validateAgyResponseSessionIdentity(
            loadResult,
            input.nativeSessionId,
            'session/load',
          )
          if (!loadIdentity.ok) {
            throw new AgentExecutionError('protocol_error', loadIdentity.message, false)
          }
          descriptor = parseAcpSessionDescriptor(loadResult, input.nativeSessionId)
          if (descriptor.configOptions.length === 0 && replayConfigOptions) {
            descriptor.configOptions = replayConfigOptions
          }
        } finally {
          replayingHistory = false
        }
      } else {
        const newReq = connection.request(
          'session/new',
          {
            cwd: lease.canonicalCwd,
            mcpServers: mcpDescriptor ? [mcpDescriptor] : [],
            ...turnSystem.systemPromptMeta,
          },
          { timeoutMs: AGY_SESSION_LIFECYCLE_RPC_TIMEOUT_MS, signal: runSignal },
        )
        const newResp = yield* this.runtime.bootstrap.awaitControlRpcWithConcurrentDrain({
          requestPromise: newReq,
          stream: undefined,
          shiftPendingEvent,
          setWakeup: (fn) => {
            eventQueue.wakeEventLoop = fn
          },
          onNotification: () => undefined,
        })
        const newError = Reflect.get(newResp, 'error')
        const newResult = Reflect.get(newResp, 'result')
        if (newError || !isPlainObject(newResult)) {
          throw new AgentExecutionError(
            'protocol_error',
            newError
              ? formatAgyRpcErrorMessage(
                  newError,
                  'Antigravity ACP server did not create a session.',
                )
              : 'Antigravity ACP server did not create a session.',
            false,
          )
        }
        descriptor = parseAcpSessionDescriptor(newResult)
        resolvedSessionId = descriptor.sessionId
        createdFreshSession = true
        serverRequestOwner.updateSessionId(resolvedSessionId)
        sessionStream = connection.openSessionStream(resolvedSessionId)
        // Drain any initial metadata updates or early server requests (`available_commands_update` / `config_option_update`).
        while (true) {
          const initialItem = sessionStream.shift()
          if (!initialItem) break
          if (initialItem.kind === 'server_request') {
            handleOrderedServerRequest(initialItem)
            continue
          }
          if (initialItem.kind === 'reply') {
            markOrderedIngressProcessed(initialItem.seq)
            continue
          }
          if (initialItem.kind !== 'notification') continue
          observePrePromptNotification(initialItem.message, resolvedSessionId)
          const notifiedOptions = this.runtime.bootstrap.extractConfigOptionsFromNotification(
            initialItem.message,
            resolvedSessionId,
          )
          if (notifiedOptions) descriptor.configOptions = notifiedOptions
          markOrderedIngressProcessed(initialItem.seq)
        }
      }

      const sessionState = this.runtime.bootstrap.rememberSessionModeState(
        descriptor,
        createdFreshSession,
      )

      // Enforce permission & read-only mode transitions BEFORE preparing or writing `session/prompt`.
      await this.runtime.bootstrap.configureSessionModeBeforePrompt({
        connection,
        sessionId: resolvedSessionId,
        descriptor,
        sessionState,
        sessionStream,
        onMetadataNotification: (note, seq) => {
          observePrePromptNotification(note, resolvedSessionId!)
          markOrderedIngressProcessed(seq)
        },
        onReplySeq: markOrderedIngressProcessed,
        onServerRequest: (req) => {
          handleOrderedServerRequest(req)
        },
        readOnlyStage: strictFrozenReadOnly,
        roleReadOnly,
        permissionMode: effectivePermissionMode,
        signal: runSignal,
      })

      prePromptReplay.expectMode(sessionState.currentModeId)
      // Confirm applied model & thought_level via `session/set_config_option` (keeping speed: 'native').
      const appliedModelAndEffort =
        await this.runtime.bootstrap.configureModelAndEffortBeforePrompt({
          connection,
          sessionId: resolvedSessionId,
          descriptor,
          sessionStream,
          onMetadataNotification: (note, seq) => {
            observePrePromptNotification(note, resolvedSessionId!)
            markOrderedIngressProcessed(seq)
          },
          onReplySeq: markOrderedIngressProcessed,
          onServerRequest: (req) => {
            handleOrderedServerRequest(req)
          },
          sessionState,
          requestedModel: input.model,
          requestedEffort: input.effort,
          signal: runSignal,
        })

      const prePromptDrainer = new AgyPrePromptIngressDrainer({
        connection,
        sessionStream,
        resolvedSessionId,
        onServerRequest: (item) => {
          handleOrderedServerRequest(item)
        },
        onNotification: observePrePromptNotification,
        onIngressProcessed: markOrderedIngressProcessed,
        onBeforeCloseError: () => {
          recordHostBeforeRootStart()
          this.kernel.recordDispatch('rejected', resolvedSessionId, activeExecutorId)
        },
      })
      stopPrePromptDrain = prePromptDrainer.stop
      prePromptDrainer.start()
      const throwIfPrePromptStreamClosed = (): Promise<void> => prePromptDrainer.throwIfClosed()

      let earlyEvent = shiftPendingEvent()
      while (earlyEvent !== undefined) {
        yield earlyEvent
        earlyEvent = shiftPendingEvent()
      }

      // Let ACP resume stdout after the RPC reply and drain any immediately following mode update.
      await yieldToIngress()
      prePromptReplay.assertMode()
      const appliedSettings = this.runtime.bootstrap.buildEffectiveExecutionSettings(
        appliedModelAndEffort.model,
        appliedModelAndEffort.effort,
        appliedModelAndEffort.effortKnown,
        effectivePermissionMode,
        effectiveReadOnly,
        permissionScope,
        sessionState.currentModeId,
        strictFrozenReadOnly ? 'strict_frozen' : roleReadOnly ? 'role_read_only' : 'none',
        input.permissionMode ?? 'native',
        interactionRouter.allowStrictReadOnlyLocalReads,
      )

      if (input.host?.recovery) {
        if (appliedSettings) {
          input.host?.recovery.recordEffectiveSettings(appliedSettings, {
            executorId: activeExecutorId,
            nativeSessionId: resolvedSessionId,
          })
        }
        if (input.host?.recovery.expected) {
          const exp = input.host?.recovery.expected
          if (
            !appliedSettings ||
            exp.executorId !== activeExecutorId ||
            exp.nativeSessionId !== resolvedSessionId ||
            !isDeepStrictEqual(exp.settings, appliedSettings)
          ) {
            rootWithheldByGuard = true
            recordHostBeforeRootStart()
            try {
              this.kernel.recordDispatch('rejected', resolvedSessionId, activeExecutorId)
            } catch {
              // Preserve confirmed-unsent proof and withheld classification if host callback throws.
            }
            inputWithheldError = new NativeInputWithheldError(
              'Antigravity replacement settings or executor differed from the expected recovery binding.',
            )
            throw inputWithheldError
          }
        }
      }

      // Prepare prompt content with Cutoff serialization & verified ACP images.
      const currentEnvelope =
        input.host?.lifecycle?.currentPromptEnvelope?.() ?? input.promptEnvelope
      toolStateMemoryReservation = foregroundScope.trackReservation(
        'tool_state_mem',
        connection.reserveWorkingMemory(0),
        () => {
          toolStateMemoryReservation = undefined
        },
      )
      foregroundDedupMemoryReservation = retainedScope.trackReservation(
        'foreground_dedup_mem',
        connection.reserveWorkingMemory(0),
        () => {
          foregroundDedupMemoryReservation = undefined
        },
      )
      mcpCorrelationMemoryReservation = foregroundScope.trackReservation(
        'mcp_correlation_mem',
        connection.reserveWorkingMemory(0),
        () => {
          mcpCorrelationMemoryReservation = undefined
        },
      )
      publishedPlanMemoryReservation = foregroundScope.trackReservation(
        'published_plan_mem',
        connection.reserveWorkingMemory(0),
        () => {
          publishedPlanMemoryReservation = undefined
        },
      )
      stagedPreBindMemoryReservation = foregroundScope.trackReservation(
        'staged_pre_bind_mem',
        connection.reserveWorkingMemory(0),
        () => {
          stagedPreBindMemoryReservation = undefined
        },
      )
      foreignExecIdsMemoryReservation = retainedScope.trackReservation(
        'foreign_exec_ids_mem',
        connection.reserveWorkingMemory(0),
        () => {
          foreignExecIdsMemoryReservation = undefined
        },
      )
      postCutoffBgMemoryReservation = retainedScope.trackReservation(
        'post_cutoff_bg_mem',
        connection.reserveWorkingMemory(0),
        () => {
          postCutoffBgMemoryReservation = undefined
        },
      )
      const { promptBlocks, expectedFullPromptText } = await prepareAgyTurnPromptBlocks({
        currentEnvelope,
        runId: input.runId,
        runSignal,
        workflow,
        systemAppend: turnSystem.systemAppend,
        turnHostAppend: turnSystem.turnHostAppend,
        includedRoster: turnSystem.includedRoster,
        mcpServer,
        sourceReader: input.host?.workflow?.sourceReader,
        reservePromptMemory: (bytes) => {
          promptMemoryReservation = foregroundScope.trackReservation(
            'prompt_mem',
            connection.reserveWorkingMemory(bytes),
            () => {
              promptMemoryReservation = undefined
            },
          )
        },
      })

      promptMemoryReservation?.resize(agyPromptMemoryBytes(promptBlocks))
      const turnEpoch = this.runtime.nextTurnEpoch++

      const knownForeignExecutionIds = new Set<string>()
      for (const other of this.runtime.activeRuns.values()) {
        if (
          other.nativeSessionId === resolvedSessionId &&
          (!other.rootTerminal ||
            other.activeBackgroundTasks.size > 0 ||
            other.backgroundUnconfirmed) &&
          other.providerExecutionId !== undefined
        ) {
          knownForeignExecutionIds.add(other.providerExecutionId)
        }
      }
      activeRun = {
        runId: input.runId,
        sessionId: input.sessionId,
        cwd: lease.canonicalCwd,
        nativeSessionId: resolvedSessionId,
        nativeTurnId: input.runId,
        providerExecutionId: undefined,
        rootStepIdx: undefined,
        resumedExistingSession: Boolean(input.nativeSessionId),
        knownForeignExecutionIds,
        foreignTurnActiveUntilRootBound: false,
        stagedPreBindNotifications: [],
        bindingGeneration: input.bindingGeneration ?? 1,
        nativeGeneration: input.nativeGeneration ?? input.runId,
        executorId: activeExecutorId,
        connection,
        turnEpoch,
        turnAccepted: false,
        promptRpcCompleted: false,
        promptReplyReceived: false,
        replayingHistory: false,
        foregroundReleased: false,
        rootReleasing: false,
        rootTerminal: false,
        cancellationPending: false,
        steeringInFlight: false,
        steeredInputs: new Map(),
        allowedExactReadFiles,
        pendingSteerOperations: new Set(),
        rootExecutionWaiters: new Set(),
        activeBackgroundTasks: new Set(),
        backgroundTaskAliases: new Map(),
        pendingLaunchToolCallIds: new Set(),
        launchedCompletedToolCallIds: new Set(),
        backgroundUnconfirmed: false,
        reportUnknown,
        observation,
        retireSourceReader,
        steerReplyStream: sessionStream,
        scheduleSteerBarrier: (fn) => eventQueue.pushBarrier(fn),
        isSteerLeaseOpen: () =>
          !this.runtime.disposed &&
          !promptRpcCompleted &&
          !activeRun!.promptRpcCompleted &&
          !promptReplyReceived &&
          !activeRun!.promptReplyReceived &&
          !rootTerminal &&
          !rootReleasing &&
          !foregroundReleased &&
          !activeRun!.cancellationPending &&
          activeRun!.turnAccepted &&
          connection.isOpen,
      }
      this.runtime.activeRuns.set(input.runId, activeRun)

      if (mcpServer.hasTools) {
        const deadlineAt = Date.now() + AGY_PRE_PROMPT_IDENTITY_DEADLINE_MS
        const timeout = AbortSignal.timeout(AGY_PRE_PROMPT_IDENTITY_DEADLINE_MS)
        const hostTrajectory = await this.runtime.bootstrap.loadHostTrajectoryIdentityBeforePrompt({
          resolvedSessionId,
          cwd: lease.canonicalCwd,
          observationSignal: observation.signal,
          callerSignal: signal,
          deadlineAt,
          loadSignal: AbortSignal.any([runSignal, observation.signal, timeout]),
        })
        this.runtime.bootstrap.applyPrePromptHostTrajectory({
          hostTrajectory,
          resumedSession: Boolean(input.nativeSessionId),
          hasRootStepIdx: activeRun.rootStepIdx !== undefined,
          pinHostTrajectoryId: (trajectoryId, stepCount) =>
            mcpServer.pinHostTrajectoryId(trajectoryId, stepCount),
          setRootStepIdx: (stepCount) => {
            activeRun!.rootStepIdx = stepCount
          },
          disallowLazyStorageDbPin: () => mcpServer.disallowLazyStorageDbPin(),
          recordHostBeforeRootStart,
        })
      }

      await throwIfPrePromptStreamClosed()

      yield {
        agentId: 'agy',
        type: 'session.started',
        nativeSessionId: resolvedSessionId,
      }
      yield {
        agentId: 'agy',
        type: 'run.model.resolved',
        model: appliedModelAndEffort.model,
        effort: appliedModelAndEffort.effort,
      }
      const requestedSpeed = input.speed ?? 'native'
      yield {
        agentId: 'agy',
        type: 'run.speed.resolved',
        requested: requestedSpeed,
        ...(requestedSpeed !== 'native'
          ? {
              detail:
                'Antigravity does not expose native speed controls; continuing at native provider speed.',
            }
          : {}),
      }

      input.host?.effects?.reportNativeEffects?.({
        runId: input.runId,
        generation: activeRun.nativeGeneration,
        state: 'pending',
      })

      // Post-turn background listener & dedup observer for attributable out-of-turn completion updates.
      const observer = new AgyTurnBackgroundObserver({
        runtime: this.runtime,
        input,
        mcpServer,
        getActiveRun: () => activeRun,
        getResolvedSessionId: () => resolvedSessionId,
        canSettleEffects: () => !effectsReporter.isUnknownReported,
        isRootTerminal: () => rootTerminal,
        hasVerifiedRootOutcome: () => liveTerminalOutcome !== undefined || rootTerminal,
        ensureCompactEndedCommitted,
        detachBeforeTerminalReport: detachActiveRun,
        reportSettled,
        reportUnknown,
        getForegroundDedupReservation: () => foregroundDedupMemoryReservation,
        getPostCutoffBgReservation: () => postCutoffBgMemoryReservation,
      })
      backgroundObserver = observer
      retainedScope.add('background_observer_unsubscribe', () => observer.unsubscribe())

      // Abort handler: distinguishes pre-write abort (`not_sent`) from post-write `session/cancel`
      // with a bounded settlement window for a real native `{ stopReason: 'cancelled' }` reply.
      const onCallerAbort = (): void => {
        const stopAbort = readRunStopAbortReason(signal)
        this.kernel.requestAbort(stopAbort?.reason, stopAbort?.deadlineAt)
        if (rootTerminal) return
        userCancelRequested = true
        if (activeRun) activeRun.cancellationPending = true
        abortOutstandingInteractions()
        if (!rootFirstByteWritten) {
          promptRpcAbort.abort()
          return
        }
        if (promptSettled || promptRpcCompleted) return
        void requestTurnCancel({
          onError: () => {
            if (!rootTerminal && !isRequestedStop(stopAbort)) {
              reportUnknown(
                'Native Antigravity cancellation could not be confirmed; observation remains active.',
              )
            }
          },
        })
        if (!clearCancelGraceTimer) {
          // A3: Explicit user Stop shares one monotonic 10s deadline; plain abort() preserves 1.5s grace.
          const cancelGraceMs = isRequestedStop(stopAbort)
            ? Math.max(1, remainingStopBudgetMs(stopAbort))
            : AGY_PHYSICAL_SETTLEMENT_GRACE_MS
          clearCancelGraceTimer = foregroundScope.setTimeout(
            'cancel_grace_timer',
            () => {
              clearCancelGraceTimer = undefined
              promptRpcAbort.abort()
            },
            cancelGraceMs,
            true,
          )
        }
      }
      signal.addEventListener('abort', onCallerAbort, { once: true })
      const unregisterCallerAbort = foregroundScope.add('caller_abort_listener', () =>
        signal.removeEventListener('abort', onCallerAbort),
      )
      if (signal.aborted) {
        onCallerAbort()
      }

      // Dispatch `session/prompt` with ordered reply delivery (`replyTo: sessionStream`).
      const promptParams: Record<string, unknown> = {
        sessionId: resolvedSessionId,
        prompt: promptBlocks,
        ...turnSystem.systemPromptMeta,
      }

      await stopPrePromptDrain(true)
      releaseReplayMarker?.()
      await throwIfPrePromptStreamClosed()

      prePromptReplay.assertMode()
      promptEnteredTransport = true
      const promptOp = connection.requestOwned('session/prompt', promptParams, {
        timeoutMs: undefined,
        signal: promptRpcAbort.signal,
        replyTo: sessionStream,
        canDispatch: () => {
          if (this.runtime.disposed || signal.aborted || userCancelRequested) return false
          if (prePromptReplay.modeError) {
            inputWithheldError = prePromptReplay.modeError
            rootWithheldByGuard = true
            return false
          }
          if (input.host?.recovery?.canDispatch && !input.host?.recovery.canDispatch()) {
            rootWithheldByGuard = true
            return false
          }
          return true
        },
        onDispatch: () => {
          try {
            this.kernel.recordDispatch('possibly_sent', resolvedSessionId, activeExecutorId)
          } catch (error) {
            if (error instanceof NativeInputWithheldError) {
              rootWithheldByGuard = true
              inputWithheldError = error
            }
            throw error
          }
          rootFirstByteWritten = true
          promptMemoryReservation?.release()
          promptMemoryReservation = undefined
        },
      })
      void promptOp.physicalOutcome.then(() => {
        promptPhysicalSettled = true
        return undefined
      })

      let promptResponse: object | undefined
      let parsedPromptTerminalReply: ParsedAgyPromptTerminalReply | undefined
      let promptRpcResolvedResponse: object | undefined
      let promptError: Error | undefined
      let pumpError: Error | undefined
      let streamEnded = false
      const pumpAbort = new AbortController()
      stopStreamPump = (): void => {
        pumpAbort.abort()
      }

      const acceptRootTurn = (): boolean => {
        if (!activeRun || activeRun.turnAccepted) return false
        activeRun.turnAccepted = true
        this.kernel.recordDispatch('accepted', resolvedSessionId, activeExecutorId)
        return true
      }

      let drainStagedPreBindIntoQueue: (() => void) | undefined

      const settlePromptFromResponse = (res: object): void => {
        promptResponse = res
        promptRpcResolvedResponseRef ??= res
        parsedPromptTerminalReply = parseAgyPromptTerminalReply(res, resolvedSessionId)
        promptSettled = true
        promptRpcCompleted = true
        promptReplyReceived = true
        abortOutstandingInteractions()
        if (activeRun) {
          activeRun.promptRpcCompleted = true
          activeRun.promptReplyReceived = true
          if (parsedPromptTerminalReply.ok) {
            const respExecId = parsedPromptTerminalReply.executionId
            const hasExecConflict = Boolean(
              respExecId &&
              (activeRun.knownForeignExecutionIds.has(respExecId) ||
                (activeRun.providerExecutionId && activeRun.providerExecutionId !== respExecId)),
            )
            if (!hasExecConflict) {
              const boundHere = Boolean(respExecId && !activeRun.providerExecutionId)
              if (boundHere && respExecId) {
                this.runtime.projector.bindRootExecutionId(activeRun, input, respExecId, {
                  deferSteerPromotion: true,
                })
                cancelDisownedInteractions()
              }
              // Drain staged pre-bind frames synchronously BEFORE opening post-cutoff background
              // routing AND interleave any pre-bind steer replies at their exact ACP seq so M1
              // always precedes U2 and M2 never gets frozen into M1.
              try {
                if (boundHere) {
                  const replySeqs = [...activeRun.steeredInputs.values()]
                    .filter((entry) => !entry.consumed && entry.replySeq !== undefined)
                    .map((entry) => entry.replySeq!)
                    .toSorted((a, b) => a - b)
                  for (const cutSeq of replySeqs) {
                    for (const ev of frameAdmitter.drainStagedPreBindNotes(cutSeq)) {
                      pushPendingEvent(ev)
                    }
                    this.runtime.projector.promoteStagedSteerCandidates(activeRun, input)
                  }
                }
                drainStagedPreBindIntoQueue?.()
              } catch {
                unresolvedPreBindOutput = true
                reportUnknown(
                  'Antigravity staged pre-bind drain exceeded pending event queue capacity; output completeness cannot be confirmed.',
                )
              }
              if (boundHere) {
                this.runtime.projector.promoteStagedSteerCandidates(activeRun, input)
              }
              if (acceptRootTurn()) {
                pushPendingEvent({ agentId: 'agy', type: 'turn.started', turnId: input.runId })
              }
              const earlyOutcome: 'completed' | 'interrupted' | 'failed' =
                parsedPromptTerminalReply.stopReason === 'cancelled'
                  ? 'interrupted'
                  : parsedPromptTerminalReply.stopReason === 'end_turn' ||
                      parsedPromptTerminalReply.stopReason === 'stop_sequence'
                    ? 'completed'
                    : 'failed'
              liveTerminalOutcome = earlyOutcome
              this.kernel.recordTerminal(earlyOutcome)
              if (
                controlDrainActive ||
                activeRun.activeBackgroundTasks.size > 0 ||
                observer.hasObservedBackgroundTask()
              ) {
                ensureCompactEndedCommitted()
              }
              observer.flushPreTerminalEntries()
            }
          }
          this.runtime.projector.notifyRootExecutionWaiters(activeRun)
        }
        clearCancelGrace()
        notifyEventLoop()
        if (controlDrainActive) {
          onControlSettled?.()
        }
      }
      settlePromptFromResponseRef = settlePromptFromResponse

      const failPromptControl = (err: Error, abortPump = false): void => {
        promptError ??= err
        promptSettled = true
        promptRpcCompleted = true
        promptReplyReceived = true
        mcpServer.notifyRootStateChanged()
        abortOutstandingInteractions()
        if (activeRun) {
          activeRun.promptRpcCompleted = true
          activeRun.promptReplyReceived = true
          this.runtime.projector.notifyRootExecutionWaiters(activeRun)
        }
        clearCancelGrace()
        if (abortPump) pumpAbort.abort()
        else promptRpcAbort.abort()
        notifyEventLoop()
        if (controlDrainActive) onControlSettled?.()
      }

      void promptOp.result.then(
        (res) => {
          promptRpcResolvedResponse = res
          promptRpcResolvedResponseRef = res
          promptRpcCompleted = true
          mcpServer.notifyRootStateChanged()
          if (activeRun) {
            activeRun.promptRpcCompleted = true
            this.runtime.projector.notifyRootExecutionWaiters(activeRun)
          }
          abortOutstandingInteractions()
          clearCancelGrace()
          // If the stream already ended before delivering the reply frame, settle immediately.
          if (streamEnded && !promptSettled) {
            settlePromptFromResponse(res)
          }
          return undefined
        },
        (err: unknown) => {
          failPromptControl(err instanceof Error ? err : new Error(String(err)), true)
          return undefined
        },
      )

      const answer = new AgentAnswerAssembler(input.runId)
      let totalToolStateBytes = 0
      const resizeToolStateBytes = (state: AgyToolState, nextBytes: number): void => {
        const clamped = Math.max(0, nextBytes)
        const delta = clamped - state.reservedBytes
        if (delta === 0) return
        const nextTotal = Math.max(0, totalToolStateBytes + delta)
        if (nextTotal > AGY_MAX_TOOL_STATE_BYTES) {
          throw new AgentExecutionError(
            'response_too_large',
            'Antigravity in-flight tool call payloads exceeded the 8 MiB working-memory budget.',
            false,
          )
        }
        toolStateMemoryReservation?.resize(nextTotal)
        totalToolStateBytes = nextTotal
        state.reservedBytes = clamped
      }
      resizeToolStateBytesForRouter = resizeToolStateBytes
      const reasoningItems = new Map<string, string>()
      let reasoningBytes = 0
      let currentMessageIndex = 0
      let currentThoughtIndex = 0
      let sessionTitleEmitted = false

      const projectValidatedFrame = (
        validated: ValidatedAgyFrame,
      ): Generator<NormalizedAgentEvent> => {
        const receivedAfterPromptReply =
          promptCutoffSeq !== undefined && validated.seq > promptCutoffSeq
        return this.runtime.projector.projectSessionNotification({
          validated,
          receivedAfterPromptReply,
          input,
          activeRun: activeRun!,
          cwd: lease!.canonicalCwd,
          mcpServer,
          answer,
          tools,
          approvedBrainPlanCalls: collaboration.approvedBrainPlanCalls,
          resizeToolStateBytes,
          reasoningItems,
          getReasoningBytes: () => reasoningBytes,
          setReasoningBytes: (v) => {
            reasoningBytes = v
          },
          getMessageIndex: () => currentMessageIndex,
          bumpMessageIndex: () => {
            currentMessageIndex += 1
          },
          getThoughtIndex: () => currentThoughtIndex,
          bumpThoughtIndex: () => {
            currentThoughtIndex += 1
          },
          planModeStage,
          ...collaboration.projectorCallbacks({
            mcpServer,
            getPublishedPlanReservation: () => publishedPlanMemoryReservation,
          }),
          getSessionTitleEmitted: () => sessionTitleEmitted,
          markSessionTitleEmitted: () => {
            sessionTitleEmitted = true
          },
          recordSeenForegroundMessageId: (msgIdentity, trustedStepIdx) => {
            observer.recordSeenForegroundMessageId(msgIdentity, trustedStepIdx)
          },
          recordForegroundStepIdx: (stepIdx) => {
            observer.recordForegroundStepIdx(stepIdx)
          },
          onObservedBackgroundTask: () => {
            observer.markObservedBackgroundTask()
          },
          onAcceptTurn: () => {
            acceptRootTurn()
          },
          canAdmitForegroundDelta: () => this.kernel.canAdmitEffect('stream_delta'),
          retainHiddenAnswerAfterFreeze: isRequestedStop(readRunStopAbortReason(signal)),
          canAdmitWorkflowEffect: () => this.kernel.canAdmitEffect('open_plan_publish'),
          onForegroundDeltaDropped: () => {
            foregroundDeltaDropped = true
          },
          reportUnknown,
          signal,
        })
      }

      const frameAdmitter = new AgyTurnFrameAdmitter({
        runtime: this.runtime,
        input,
        activeRun,
        mcpServer,
        prePromptReplay,
        hasCurrentRunTool: (toolCallId) => tools.has(toolCallId),
        expectedFullPromptText,
        expectedPromptContent: currentEnvelope.message.content.trim(),
        getStagedPreBindReservation: () => stagedPreBindMemoryReservation,
        releaseStagedPreBindReservation: () => {
          stagedPreBindMemoryReservation?.release()
          stagedPreBindMemoryReservation = undefined
          notifyPermissionFrameSyncWaiters()
        },
        getForeignExecIdsReservation: () => foreignExecIdsMemoryReservation,
        releaseForeignExecIdsReservation: () => {
          foreignExecIdsMemoryReservation?.release()
          foreignExecIdsMemoryReservation = undefined
        },
        onExecutionOwnershipChanged: cancelDisownedInteractions,
        onOwnedOutOfTurnUpdate: (params, update) => {
          observer.enqueuePostCutoffBackgroundUpdate(params, update)
        },
        projectValidatedFrame,
      })

      drainStagedPreBindIntoQueue = (): void => {
        if (!activeRun || activeRun.stagedPreBindNotifications.length === 0) {
          return
        }
        for (const ev of frameAdmitter.drainStagedPreBindNotes()) {
          pushPendingEvent(ev)
        }
        notifyPermissionFrameSyncWaiters()
      }

      let foregroundResourcesCleaned = false
      cleanupForegroundResources = (opts): void => {
        if (foregroundResourcesCleaned) return
        foregroundResourcesCleaned = true
        try {
          clearPendingEvents()
        } catch {
          // Isolate cleanup errors so later reservations and answer always dispose.
        }
        try {
          frameAdmitter.close(opts)
        } catch {
          // Isolate cleanup errors so answer.dispose() always runs.
        }
        prePromptReplay.clear()
        try {
          answer.dispose()
        } catch {
          // Isolate answer disposal errors.
        }
      }

      const routePostCutoffIngress = (item: AgyIngress): void => {
        if (item.kind === 'server_request') {
          handleOrderedServerRequest(item)
          return
        }
        if (item.kind !== 'notification') return
        if (asString(Reflect.get(item.message, 'method')) !== 'session/update') return
        const params = Reflect.get(item.message, 'params')
        if (!isPlainObject(params)) return
        const sid = asString(params.sessionId ?? params.session_id)
        if (sid !== resolvedSessionId || !isPlainObject(params.update)) return
        observer.enqueuePostCutoffBackgroundUpdate(params, params.update)
      }
      drainBufferedPostCutoff = (): void => {
        if (promptCutoffSeq === undefined || !sessionStream) return
        while (true) {
          const buffered = sessionStream.shift()
          if (!buffered) break
          if (buffered.seq > promptCutoffSeq) routePostCutoffIngress(buffered)
        }
      }

      const seenSteerReplyIds = new Set<number>()
      const steerReplyBarrierWaiters = new Map<number, () => void>()
      const flushSteerReplyBarrierWaiters = (): void => {
        if (steerReplyBarrierWaiters.size === 0) return
        const pending = [...steerReplyBarrierWaiters.values()]
        steerReplyBarrierWaiters.clear()
        for (const fn of pending) {
          eventQueue.pushBarrier(fn)
        }
      }
      const dispatchOrderedIngress = (item: AgyIngress): void => {
        if (item.kind === 'end') {
          streamEnded = true
          if (activeRun) activeRun.steerReplyStream = undefined
          flushSteerReplyBarrierWaiters()
          if (promptCutoffSeq === undefined) {
            if (promptRpcResolvedResponse && !promptSettled) {
              settlePromptFromResponse(promptRpcResolvedResponse)
            } else if (!promptError) {
              if (!activeRun!.turnAccepted && connection.isOpen) {
                void requestTurnCancel()
              }
              failPromptControl(
                new AgentExecutionError(
                  item.cause === 'deadline' ? 'transient_transport' : 'agent_process_crash',
                  item.detail ?? 'Antigravity session stream ended before prompt settlement.',
                  item.cause === 'deadline',
                ),
              )
            }
          }
          permissionFrameSync.markStreamClosed()
          return
        }

        if (item.kind === 'reply') {
          permissionFrameSync.advanceSeq(item.seq)
          if (item.requestId === promptOp.requestId && promptCutoffSeq === undefined) {
            promptCutoffSeq = item.seq
            flushSteerReplyBarrierWaiters()
            settlePromptFromResponse(item.message)
          } else {
            if (activeRun) {
              const rpcResult = Reflect.get(item.message, 'result')
              const resultStepIdx = isPlainObject(rpcResult)
                ? (Reflect.get(rpcResult, 'stepIdx') ?? Reflect.get(rpcResult, 'step_idx'))
                : undefined
              const resultExecId = isPlainObject(rpcResult)
                ? asString(
                    Reflect.get(rpcResult, 'executionId') ?? Reflect.get(rpcResult, 'execution_id'),
                  )
                : undefined
              for (const entry of activeRun.steeredInputs.values()) {
                if (entry.requestId === item.requestId && entry.replySeq === undefined) {
                  entry.replySeq = item.seq
                  if (
                    typeof resultStepIdx === 'number' &&
                    Number.isSafeInteger(resultStepIdx) &&
                    resultStepIdx >= 0 &&
                    resultExecId
                  ) {
                    entry.candidateStepIdx ??= resultStepIdx
                    entry.candidateExecutionId ??= resultExecId
                  }
                  break
                }
              }
            }
            const waiter = steerReplyBarrierWaiters.get(item.requestId)
            if (waiter) {
              steerReplyBarrierWaiters.delete(item.requestId)
              eventQueue.pushBarrier(waiter)
            } else {
              seenSteerReplyIds.add(item.requestId)
            }
          }
          notifyPermissionFrameSyncWaiters()
          return
        }

        // Strict stdout-order post-cutoff routing: even while foreground is still yielding or
        // awaiting `waitForRootOutput()` / `recordingTail`, post-cutoff updates flow immediately
        // into the serialized background observer without blocking or contaminating foreground state.
        if (promptCutoffSeq !== undefined) {
          routePostCutoffIngress(item)
          notifyPermissionFrameSyncWaiters()
          return
        }

        // Pre-cutoff ordered frame (`item.seq < promptCutoffSeq`).
        mcpServer.beginWakeBatch()
        try {
          if (item.kind === 'server_request') {
            permissionFrameSync.advanceSeq(item.seq)
            handleOrderedServerRequest(item)
            return
          }
          if (!rootFirstByteWritten && item.kind === 'notification') {
            const method = asString(Reflect.get(item.message, 'method'))
            const params = Reflect.get(item.message, 'params')
            const update = isPlainObject(params) ? Reflect.get(params, 'update') : undefined
            const sessionUpdate = isPlainObject(update) ? asString(update.sessionUpdate) : undefined
            if (
              method === 'session/update' &&
              (!sessionUpdate ||
                sessionUpdate === 'current_mode_update' ||
                !AGY_SESSION_METADATA_UPDATES.has(sessionUpdate))
            ) {
              if (resolvedSessionId !== undefined) {
                observePrePromptNotification(item.message, resolvedSessionId)
              }
              permissionFrameSync.advanceSeq(item.seq)
              return
            }
          }
          const validated = validateAgyFrame(
            item,
            resolvedSessionId,
            mcpServer.pinnedTrajectory,
            mcpServer.minStepIdx,
          )
          for (const ev of frameAdmitter.admitAndProject(validated)) {
            pushPendingEvent(ev)
          }
          permissionFrameSync.advanceSeq(item.seq)
        } finally {
          mcpServer.endWakeBatch()
          notifyPermissionFrameSyncWaiters()
        }
      }

      handoffOrderedStreamToBackground = (onRetainedCleanup: () => void): void => {
        observer.handoffOrderedStreamToBackground({
          connection,
          sessionStream,
          promptCutoffSeq,
          routePostCutoffIngress,
          onStreamClosed: () => {
            sessionStream = undefined
          },
          onRetainedCleanup,
        })
      }

      // Continuous async frame pump over `sessionStream` with bounded backpressure on `pendingEvents`.
      const isPumpActive = (): boolean =>
        !pumpAbort.signal.aborted && !streamEnded && sessionStream !== undefined
      activeRun.steerReplyStream = sessionStream
      activeRun.scheduleSteerBarrier = (fn: () => void, requestId?: number): void => {
        if (
          requestId !== undefined &&
          !seenSteerReplyIds.has(requestId) &&
          isPumpActive() &&
          promptCutoffSeq === undefined
        ) {
          steerReplyBarrierWaiters.set(requestId, fn)
          return
        }
        if (requestId !== undefined) seenSteerReplyIds.delete(requestId)
        eventQueue.pushBarrier(fn)
      }
      void (async () => {
        try {
          while (isPumpActive()) {
            if (isPendingEventsAtSoftCap() && promptCutoffSeq === undefined) {
              // oxlint-disable-next-line no-await-in-loop -- Apply backpressure to ordered stream when generator consumer lags.
              await new Promise<void>((resolveDrain) => {
                eventQueue.wakePumpForBackpressure = resolveDrain
                if (!isPumpActive() || !isPendingEventsAtSoftCap()) {
                  eventQueue.wakePumpForBackpressure = undefined
                  resolveDrain()
                }
              })
              if (!isPumpActive()) break
            }
            let drainedAny = false
            const canDrainPendingIngress = (): boolean =>
              !isPendingEventsAtSoftCap() || promptCutoffSeq !== undefined
            while (isPumpActive() && canDrainPendingIngress()) {
              const buffered = sessionStream?.shift()
              if (!buffered) break
              drainedAny = true
              dispatchOrderedIngress(buffered)
            }
            if (!isPumpActive() || !sessionStream) break
            if (drainedAny) continue
            let nextItem: AgyIngress
            try {
              // oxlint-disable-next-line no-await-in-loop -- Continuous ordered ingress pump independent of generator yield backpressure.
              nextItem = await sessionStream.nextIngress(undefined, pumpAbort.signal)
            } catch (waitErr) {
              if (pumpAbort.signal.aborted) break
              const err = waitErr instanceof Error ? waitErr : new Error(String(waitErr))
              if (promptCutoffSeq === undefined) {
                if (!activeRun.turnAccepted && connection.isOpen) {
                  void requestTurnCancel()
                }
                failPromptControl(err)
              }
              break
            }
            dispatchOrderedIngress(nextItem)
          }
        } catch (err) {
          pumpError ??= err instanceof Error ? err : new Error(String(err))
          failPromptControl(pumpError)
        } finally {
          if (activeRun) activeRun.steerReplyStream = undefined
          flushSteerReplyBarrierWaiters()
          notifyPermissionFrameSyncWaiters()
        }
      })()

      const drainStagedIntoEventQueue = (): void => {
        if (!activeRun || activeRun.stagedPreBindNotifications.length === 0) return
        for (const ev of frameAdmitter.drainStagedPreBindNotes()) {
          pushPendingEvent(ev)
        }
        notifyPermissionFrameSyncWaiters()
      }
      const bindRootExecutionAndDrain = (executionId?: string): void => {
        if (!activeRun) return
        if (executionId && !activeRun.providerExecutionId) {
          this.runtime.projector.bindRootExecutionId(activeRun, input, executionId, {
            deferSteerPromotion: true,
          })
          cancelDisownedInteractions()
        }
        if (activeRun.providerExecutionId) {
          const replySeqs = [...activeRun.steeredInputs.values()]
            .filter((entry) => !entry.consumed && !entry.settled && entry.replySeq !== undefined)
            .map((entry) => entry.replySeq!)
            .toSorted((a, b) => a - b)
          for (const cutSeq of replySeqs) {
            for (const ev of frameAdmitter.drainStagedPreBindNotes(cutSeq)) {
              pushPendingEvent(ev)
            }
            this.runtime.projector.promoteStagedSteerCandidates(activeRun, input, cutSeq)
          }
          drainStagedIntoEventQueue()
          this.runtime.projector.promoteStagedSteerCandidates(activeRun, input)
          this.runtime.projector.notifyRootExecutionWaiters(activeRun)
        } else {
          drainStagedIntoEventQueue()
        }
      }
      activeRun.drainStagedPreBind = drainStagedIntoEventQueue
      activeRun.bindRootExecutionAndDrain = bindRootExecutionAndDrain

      try {
        while (true) {
          if (barrierFailure) throw barrierFailure
          drainStagedIntoEventQueue()
          if (barrierFailure) throw barrierFailure
          while (eventQueue.length > 0) {
            const nextEv = shiftPendingEvent()
            if (barrierFailure) throw barrierFailure
            if (nextEv) {
              yield nextEv
              if (barrierFailure) throw barrierFailure
            }
            drainStagedIntoEventQueue()
            if (barrierFailure) throw barrierFailure
          }
          if (promptSettled) {
            drainStagedIntoEventQueue()
            if (barrierFailure) throw barrierFailure
            while (eventQueue.length > 0) {
              const nextEv = shiftPendingEvent()
              if (barrierFailure) throw barrierFailure
              if (nextEv) {
                yield nextEv
                if (barrierFailure) throw barrierFailure
              }
              drainStagedIntoEventQueue()
              if (barrierFailure) throw barrierFailure
            }
            break
          }
          // oxlint-disable-next-line no-await-in-loop -- Generator yields events as the independent frame pump pushes them.
          await new Promise<void>((resolveWake) => {
            if (barrierFailure || promptSettled || eventQueue.length > 0) {
              resolveWake()
              return
            }
            eventQueue.wakeEventLoop = resolveWake
          })
        }

        // Fence steer dispatch BEFORE releasing the root Turn, and verify any dispatched steer receipts.
        rootReleasing = true
        activeRun.rootReleasing = true
        signal.removeEventListener('abort', onCallerAbort)
        unregisterCallerAbort()
        clearCancelGrace()

        if (pumpError) {
          promptError = pumpError
        }
        if (promptError) {
          promptRpcAbort.abort()
          const stopAbort = readRunStopAbortReason(signal)
          const physicalBudgetMs = isRequestedStop(stopAbort)
            ? remainingStopBudgetMs(stopAbort)
            : AGY_PHYSICAL_SETTLEMENT_GRACE_MS
          const physical =
            physicalBudgetMs <= 0
              ? 'timeout'
              : await awaitPhysicalCompletionBounded(promptOp.physicalOutcome, physicalBudgetMs)
          if (physical === 'not_sent') {
            rootConfirmedNotSent = true
            rootFirstByteWritten = false
            if (input.host?.recovery && appliedSettings) {
              const unsent = createAgyRootFrameNotWrittenProof({
                runId: input.runId,
                bindingGeneration: input.bindingGeneration ?? 1,
                nativeGeneration: input.nativeGeneration ?? input.runId,
                executorId: activeExecutorId,
                nativeSessionId: resolvedSessionId,
                inputSha256: input.host?.recovery.inputSha256,
                appliedSettings,
                requestId: promptOp.requestId,
                physicalCompletion: physical,
              })
              if (unsent) {
                input.host?.recovery.recordConfirmedUnsent(unsent.boundary, {
                  executorId: activeExecutorId,
                  nativeSessionId: resolvedSessionId,
                })
              }
            }
            try {
              this.kernel.recordDispatch('rejected', resolvedSessionId, activeExecutorId)
            } catch {
              // Keep confirmed-unsent recovery proof and withheld error classification intact
              // even if the host dispatch callback itself threw.
            }
            if (rootWithheldByGuard) {
              throw (
                inputWithheldError ??
                new NativeInputWithheldError(
                  'Antigravity root prompt was withheld by the recovery dispatch guard before any byte was written.',
                )
              )
            }
          } else if (physical === 'invalid_reply') {
            reportUnknown(
              'Antigravity received an invalid session/prompt response after request bytes were written.',
            )
          } else {
            reportUnknown(
              userCancelRequested
                ? 'Antigravity cancellation did not receive a confirmed native terminal settlement.'
                : !activeRun.turnAccepted
                  ? 'Antigravity prompt write started without Turn acceptance confirmation.'
                  : 'Antigravity Turn ended without confirmed native terminal settlement.',
            )
          }
          throw promptError
        }

        const parsedTerminal =
          parsedPromptTerminalReply ??
          parseAgyPromptTerminalReply(promptResponse, resolvedSessionId)
        if (!parsedTerminal.ok) {
          reportUnknown(parsedTerminal.reason)
          throw new AgentExecutionError('protocol_error', parsedTerminal.message, false)
        }
        const stopReason = parsedTerminal.stopReason
        const respExecId = parsedTerminal.executionId
        if (respExecId) {
          if (activeRun.knownForeignExecutionIds.has(respExecId)) {
            reportUnknown(
              'Antigravity root session/prompt execution_id matched a known foreign execution.',
            )
            throw new AgentExecutionError(
              'protocol_error',
              'Antigravity root session/prompt execution_id matched a known foreign execution.',
              false,
            )
          }
          if (activeRun.providerExecutionId && activeRun.providerExecutionId !== respExecId) {
            reportUnknown(
              'Antigravity root session/prompt execution_id conflicted with streamed updates.',
            )
            throw new AgentExecutionError(
              'protocol_error',
              'Antigravity root session/prompt execution_id conflicted with streamed updates.',
              false,
            )
          }
          bindRootExecutionAndDrain(respExecId)
        } else {
          this.runtime.projector.notifyRootExecutionWaiters(activeRun)
          drainStagedIntoEventQueue()
        }
        while (eventQueue.length > 0) {
          const nextEv = shiftPendingEvent()
          if (barrierFailure) throw barrierFailure
          if (nextEv) {
            yield nextEv
            if (barrierFailure) throw barrierFailure
          }
          drainStagedIntoEventQueue()
          if (barrierFailure) throw barrierFailure
        }
        if (activeRun.pendingSteerOperations.size > 0) {
          while (activeRun.pendingSteerOperations.size > 0) {
            drainStagedIntoEventQueue()
            if (barrierFailure) throw barrierFailure
            while (eventQueue.length > 0) {
              const nextEv = shiftPendingEvent()
              if (barrierFailure) throw barrierFailure
              if (nextEv) {
                yield nextEv
                if (barrierFailure) throw barrierFailure
              }
              drainStagedIntoEventQueue()
              if (barrierFailure) throw barrierFailure
            }
            if (activeRun.pendingSteerOperations.size === 0) break
            const pendingSteers = Promise.allSettled(activeRun.pendingSteerOperations).then(
              () => undefined,
            )
            // oxlint-disable-next-line no-await-in-loop -- Yield any staged post-steer events pushed while steer operations settle.
            await Promise.race([
              pendingSteers,
              new Promise<void>((resolveWake) => {
                if (barrierFailure || eventQueue.length > 0) {
                  resolveWake()
                  return
                }
                eventQueue.wakeEventLoop = resolveWake
              }),
            ])
          }
          drainStagedIntoEventQueue()
          if (barrierFailure) throw barrierFailure
          while (eventQueue.length > 0) {
            const nextEv = shiftPendingEvent()
            if (barrierFailure) throw barrierFailure
            if (nextEv) {
              yield nextEv
              if (barrierFailure) throw barrierFailure
            }
            drainStagedIntoEventQueue()
            if (barrierFailure) throw barrierFailure
          }
        }
        if (barrierFailure) throw barrierFailure
        // All staged pre-bind frames and FIFO steer barriers have now been yielded in order;
        // switch to discard/synchronous-barrier mode before finalizing root release.
        enableEventDiscardMode()
        if (frameAdmitter.hasUnresolvedSubstantivePreBind()) {
          unresolvedPreBindOutput = true
          reportUnknown(
            'Antigravity terminal reply completed without binding execution_id for staged updates; output completeness cannot be confirmed.',
          )
        }
        frameAdmitter.clearStagedPreBindNotifications()

        if (!activeRun.turnAccepted) {
          activeRun.turnAccepted = true
          this.kernel.recordDispatch('accepted', resolvedSessionId, activeExecutorId)
          yield { agentId: 'agy', type: 'turn.started', turnId: input.runId }
        }

        const postReplyCheckSignal = stopReason === 'cancelled' ? signal : observation.signal

        // Verify any in-Turn steer writes before releasing the root Turn (`B8`).
        await this.runtime.projector.verifySteerReceiptsBeforeRootRelease(
          activeRun,
          input,
          reportUnknown,
          postReplyCheckSignal,
        )

        // A4: Suppress late `reasoning.summary.completed` emission after user Stop.
        if (!userCancelRequested && !signal.aborted) {
          for (const [idxKey, text] of reasoningItems) {
            if (text) {
              yield {
                agentId: 'agy',
                type: 'reasoning.summary.completed',
                turnId: input.runId,
                activityId: `${input.runId}:thought:${idxKey}`,
                text,
              }
            }
          }
        }
        reasoningItems.clear()

        await collaboration.readbackBrainPlanIfNeeded({
          runtime: this.runtime,
          canonicalCwd: lease.canonicalCwd,
          resolvedSessionId,
          activeRun,
          signal: postReplyCheckSignal,
        })

        const activeStopAbort = readRunStopAbortReason(signal)
        await input.host?.lifecycle?.waitForRootOutput?.()
        drainBufferedPostCutoff?.()
        await observer.awaitTail()
        await collaboration.flushPendingDelegationCommits()

        const incompleteVisiblePrefix = unresolvedPreBindOutput || foregroundDeltaDropped
        const finalSnapshot = answer.finalize()
        const snapshot = finalSnapshot ?? answer.snapshot

        // Preserve verified native `stopReason` (`end_turn` -> `completed`) even if Stop (`signal.aborted`)
        // arrived late while draining foreground output!
        const outcome: 'completed' | 'interrupted' | 'failed' =
          liveTerminalOutcome ??
          (stopReason === 'cancelled'
            ? 'interrupted'
            : stopReason === 'end_turn' || stopReason === 'stop_sequence'
              ? 'completed'
              : 'failed')

        rootTerminal = true
        activeRun.rootTerminal = true
        this.kernel.recordTerminal(outcome)

        const { settledPlan, reviewResult, inputResult } =
          collaboration.getTerminalOutputArtifacts()
        const outputCompleteness: 'complete' | 'partial' =
          outcome === 'completed' && !incompleteVisiblePrefix ? 'complete' : 'partial'
        const terminalEvidence: Parameters<AgyAdapterRuntime['recordEvidence']>[3] = {
          kind: 'ended',
          source: 'live_terminal',
          outcome,
          ...(snapshot.text || (outcome === 'completed' && !incompleteVisiblePrefix && settledPlan)
            ? {
                output: {
                  outputId: answer.outputId,
                  ...snapshot,
                  completeness: outputCompleteness,
                  ...(outcome === 'completed' && !incompleteVisiblePrefix && settledPlan
                    ? { plan: settledPlan }
                    : {}),
                  ...(outcome === 'completed' && !incompleteVisiblePrefix && reviewResult
                    ? { reviewVerdict: reviewResult.verdict, reviewResult }
                    : {}),
                  ...(outcome === 'completed' && !incompleteVisiblePrefix && inputResult
                    ? { inputOutcome: inputResult.outcome, inputResult }
                    : {}),
                },
              }
            : {}),
        }

        // S2-F1 & B-F6: Persist verified native terminal receipt BEFORE yielding `text.completed`
        // or truncated `turn.completed(failed)` so SQLite monotonically retains `nativeOutcome=completed`
        // even if the consumer exits or restarts at that yield point.
        if (!finalTerminalEvidenceCommitted && !foregroundReleased) {
          this.runtime.recordEvidence(
            input,
            resolvedSessionId,
            activeExecutorId,
            terminalEvidence,
            activeRun.nativeTurnId,
          )
          finalTerminalEvidenceCommitted = true
          compactTerminalCommitted = true
        }

        if (parsedTerminal.usage && !foregroundReleased) {
          yield {
            agentId: 'agy',
            type: 'run.usage.updated',
            turnId: input.runId,
            usage: parsedTerminal.usage,
          }
        }

        if (finalSnapshot !== undefined && !incompleteVisiblePrefix) {
          yield {
            agentId: 'agy',
            type: 'text.completed',
            turnId: input.runId,
            outputId: answer.outputId,
            ...finalSnapshot,
          }
        }

        collaboration.recordPlanUnavailabilityIfNeeded({ outcome, mcpServer })
        yield* collaboration.promoteArtifactsIfEligible({
          outcome,
          unknownReported: effectsReporter.isUnknownReported,
          incompleteVisiblePrefix: incompleteVisiblePrefix || isRequestedStop(activeStopAbort),
          resolvedSessionId,
          mcpServer,
        })

        if (!foregroundReleased) {
          if (incompleteVisiblePrefix && outcome === 'completed') {
            yield {
              agentId: 'agy',
              type: 'turn.completed',
              turnId: input.runId,
              outcome: 'failed',
            }
            if (
              !effectsReporter.isUnknownReported &&
              !activeRun.backgroundUnconfirmed &&
              activeRun.activeBackgroundTasks.size === 0
            ) {
              reportSettled()
            }
          } else {
            if (
              !effectsReporter.isUnknownReported &&
              !activeRun.backgroundUnconfirmed &&
              activeRun.activeBackgroundTasks.size === 0
            ) {
              reportSettled()
            }

            yield {
              agentId: 'agy',
              type: 'turn.completed',
              turnId: input.runId,
              outcome,
            }
          }
        }
      } finally {
        ensureCompactEndedCommitted()
        if (
          promptSettled ||
          rootTerminal ||
          isConfirmedZeroBytesSent() ||
          this.runtime.disposed ||
          !lease?.connection.isOpen
        ) {
          cleanupForegroundResources({
            keepForeignExecReservation:
              !emergencyCleanedUp &&
              !this.runtime.disposed &&
              activeRun.activeBackgroundTasks.size > 0 &&
              rootTerminal &&
              (compactTerminalCommitted || finalTerminalEvidenceCommitted),
          })
        }
      }
    } catch (error) {
      if (error instanceof PermissionModeRejectedError && !promptEnteredTransport) {
        recordHostBeforeRootStart()
        this.kernel.recordDispatch('rejected', resolvedSessionId, activeExecutorId)
      }
      if (error instanceof NativeInputWithheldError) inputWithheldError = error
      rootTerminal = true
      if (activeRun) {
        activeRun.rootTerminal = true
        this.runtime.projector.notifyRootExecutionWaiters(activeRun)
      }
      clearCancelGrace()
      promptRpcAbort.abort()
      await stopPrePromptDrain?.(false).catch(() => undefined)
      stopStreamPump?.()
      this.runtime.invalidateNonTerminalEvidence(input.runId, resolvedSessionId)
      const confirmedZeroBytesSent = isConfirmedZeroBytesSent()
      if (!effectsReporter.isUnknownReported) {
        if (confirmedZeroBytesSent) {
          if (activeRun || rootWithheldByGuard) {
            effectsReporter.reportSettled(
              rootWithheldByGuard ? 'workflow_input_withheld' : 'native_turn_not_started',
            )
          }
        } else {
          reportUnknown(
            effectsReporter.lastUnknownReason ??
              'Antigravity failed before its native Turn effects could be confirmed.',
          )
        }
      }
      throw error
    } finally {
      permissionFrameSync.markStreamClosed()
      await finalizeRun({ emergency: false })
    }
  }
}
