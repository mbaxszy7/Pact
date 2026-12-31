import type { query, SDKMessage } from '@anthropic-ai/claude-agent-sdk'

import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'

import type { AgentRunInput, RunLifecycleSink, PostTerminalSuccessor } from '@pact/agent-runtime'
import type { NormalizedAgentEvent } from '@pact/contracts'
import type { DiagnosticEvent } from '@pact/contracts/diagnostics'

import {
  awaitWithinStopBudget,
  isRequestedStop,
  readRunStopAbortReason,
  remainingStopBudgetMs,
  RunLifecycleKernel,
  type RunStopAbortReason,
  validateSourceGrant,
} from '@pact/agent-runtime'

import {
  AgentExecutionError,
  ClaudeHandoffUnavailableError,
  classifyAgentError,
  isRequestedStopCancellationError,
  NativeCapacityError,
  NativeInputWithheldError,
  PermissionModeRejectedError,
} from '../agent-execution-error'
import { ClaudeAnswerAssembler } from '../claude-answer-assembler'
import { CLAUDE_FROZEN_SKILL_MESSAGE, hasClaudeNativeSkill } from '../collaboration-prompt'
import { nativeEffectsUncertain, nativeFileChangesSettled } from '../native-file-changes'
import { NativePermissionWait } from '../native-permission-wait'
import { NativeWorkingMemory } from '../native-working-memory'
import { TurnResourceScope } from '../turn-resource-scope'
import {
  acquireClaudeLiveSession,
  awaitDrainOrAbort,
  ClaudeLiveSession,
  waitForDrainFrameOrWake,
  type ClaudeBackgroundHandoff,
  type ClaudePendingSuccessor,
  type ClaudeSessionReuseSignature,
} from './live-session'
import { ClaudeMessageProjector } from './message-projector'
import {
  assertClaudeWorkflowAuthorization,
  drainStderr,
  isClaudeHookOnFailureUnsupportedError,
  nextWithCancellation,
  resolveClaudeTurnPolicy,
  withDeadline,
  type ClaudeTurnPolicy,
} from './permissions-and-settings'
import { ClaudePlanCaptureCoordinator } from './plan-capture-coordinator'
import { loadClaudeSdk } from './sdk'
import { ClaudeTurnRequest } from './turn-request'
import {
  CLAUDE_WAKE_LEASE_MS,
  ClaudeNativeWork,
  interruptClaudeQueryWithSteeringSweep,
  isClaudeInterruptedReaderClosed,
  waitForClaudeActorExit,
  isClaudeWorkConfirmedOnExit,
  isExactClaudeMissingSessionError,
  issueClaudeBackgroundStopRequests,
  MAX_NATIVE_CLAUDE_QUERIES,
  NATIVE_INTERRUPT_TIMEOUT_MS,
  recordClaudeWakeDiagnostic,
  RUN_STARTUP_TIMEOUT_MS,
  type ClaudeAdapterRuntime,
  type ClaudeNativeWorkObservation,
  type ClaudePostTerminalPhase,
  type ClaudeRecordableEvidence,
} from './types'

/**
 * Explicit TurnSession FSM for a single Claude Code native Query execution.
 *
 * Drives `RunLifecycleKernel` across:
 *   PreLease -> BootstrappingSession -> ReadyToDispatch -> DispatchedStreaming
 *     -> TerminalObserved | AbortRequested -> DrainingEffects -> Settled
 *
 * Owns structured LIFO teardown via `TurnResourceScope` while preserving all
 * Claude CLI protocol invariants (L1-L5):
 * - L1: Exit code 1 after confirmed interrupt + terminal result + stdin close is normal settlement.
 * - L2: Assembled vs delivered answer tracking via `ClaudeAnswerAssembler`.
 * - L3: Irreversible `unknown` lock on unconfirmed interruption/timeout/overflow.
 * - L4: Dual proof (reader EOF + actor exit) and `ambientTasks` exclusion from stoppable work.
 * - L5: Deferred result flushing after `interrupt({ cancelQueued: true })` recalls queued steering inputs.
 */
export class ClaudeTurnSession {
  readonly kernel: RunLifecycleKernel
  private readonly request: ClaudeTurnRequest
  private readonly startupDeadline = Date.now() + RUN_STARTUP_TIMEOUT_MS
  private nativeExecutorId: string = randomUUID()
  private readonly resolvedSessionId: string
  private readonly policy: ClaudeTurnPolicy
  private liveSession: ClaudeLiveSession | undefined
  private chromeProcessEnv: NodeJS.ProcessEnv | undefined
  private readonly sourceReader: NonNullable<
    NonNullable<AgentRunInput['host']>['workflow']
  >['sourceReader']
  private readonly hasSourceReader: boolean
  private readonly sourceGrant: { runId: string; grant: string; active: boolean } | undefined
  private readonly sessionScope = new TurnResourceScope()
  private readonly abortController = new AbortController()
  private readonly observation = new AbortController()
  private readonly backgroundControlAbort = new AbortController()
  private readonly runStartedAtMs = performance.now()
  private readonly queryMemory = new NativeWorkingMemory()
  private readonly answer: ClaudeAnswerAssembler
  private readonly nativeWork = new ClaudeNativeWork()
  private readonly permissionWait = new NativePermissionWait()
  private readonly planCapture: ClaudePlanCaptureCoordinator
  private readonly projector: ClaudeMessageProjector
  private readonly actorExitWaiters = new Set<() => void>()
  private actorExitCode: number | null = null
  private actorExitSignal: NodeJS.Signals | null = null
  private interruptConfirmed = false
  private rootOutputTransferred = false
  private drainTask: Promise<void> | undefined
  private parkIdleRequested = false
  private handoffRequest:
    | {
        controller: AbortController
        signal: AbortSignal
        canCommit?: (() => boolean) | undefined
        commit?: () => void
        committed: boolean
      }
    | undefined
  private handoffResult: ClaudeBackgroundHandoff | undefined
  private inheritedBackground = false
  private promptFailure: PromiseWithResolvers<never> | undefined
  private drainWakeCallback: (() => void) | undefined
  private liveExitUnsubscribe: (() => void) | undefined
  private liveHandoffPendingRead: Promise<IteratorResult<SDKMessage>> | undefined
  private session: ReturnType<typeof query> | undefined
  private iterator: AsyncIterator<SDKMessage> | undefined
  private nativeActor: ChildProcess | undefined
  private permissionRefused = false
  private turnStarted = false
  private terminalKnown = false
  private terminalOutcome: 'completed' | 'failed' | 'interrupted' | undefined
  private currentRequestMatched = false
  private foregroundReleased = false
  private readonly sessionControlAbort = new AbortController()
  private observedBackgroundActivity = false
  private pendingRead: Promise<IteratorResult<SDKMessage>> | undefined
  private iteratorDone = false
  private interruptedReaderClosed = false
  private unknownReported = false
  private rootObservationUnknown = false
  private interruptRequested = false
  private wakeInterruptRequested = false
  private wakeInterruptConfirmed = false
  private backgroundStopRequested = false
  private foregroundStopCount = 0
  private actorObserved = false
  private actorExited = false
  private readerSettled = false
  private readerEof = false
  private transportReleased = false
  private postTerminalPhase: ClaudePostTerminalPhase = 'foreground'
  private wakeState: 'idle' | 'speculative' | 'confirmed' = 'idle'
  private wakeRound = 0
  private backgroundStopTask: Promise<void> | undefined
  private clearWakeTimer: (() => void) | undefined
  private clearWakeInterruptTimer: (() => void) | undefined
  private lastNotifiedBackgroundState: string | undefined
  private wakeDiagnosticCount = 0
  private wakeToolOverflow = false
  private projectionFailure: AgentExecutionError | undefined
  private removeAbortListener: (() => void) | undefined
  private interruptTask: Promise<void> | undefined
  private releaseExitedTask: Promise<void> | undefined

  constructor(
    private readonly runtime: ClaudeAdapterRuntime,
    private readonly input: AgentRunInput,
    private readonly signal: AbortSignal,
  ) {
    if (runtime.disposed)
      throw new AgentExecutionError('agent_process_crash', 'Claude Code is shutting down.', false)
    if (signal.aborted)
      throw new AgentExecutionError('agent_process_crash', 'Claude Code was interrupted.', false)
    this.sourceReader = input.host?.workflow?.sourceReader
    this.hasSourceReader = Boolean(this.sourceReader)
    this.sourceGrant = input.promptEnvelope.sourceGrant
      ? { ...input.promptEnvelope.sourceGrant, active: true }
      : undefined
    const grantCheck = validateSourceGrant({
      runId: input.runId,
      nativeGeneration: input.nativeGeneration,
      hasSourceReader: this.hasSourceReader,
      sourceGrant: input.promptEnvelope.sourceGrant,
    })
    if (!grantCheck.ok)
      throw new AgentExecutionError(
        'protocol_error',
        grantCheck.reason ?? 'The source reader has no exact root owner.',
        false,
      )
    if (runtime.backgroundRuns.size + runtime.forkInitializing.size >= MAX_NATIVE_CLAUDE_QUERIES)
      throw new NativeCapacityError(
        'Claude Code has too many owned native queries. Wait for background work to finish; no new task was submitted.',
      )
    if (
      input.host?.recovery?.expected &&
      (input.host.recovery.expected.executorId !== this.nativeExecutorId ||
        input.host.recovery.expected.nativeSessionId !== input.nativeSessionId)
    )
      throw new NativeInputWithheldError(
        'The original native executor or Session changed. The replacement input was withheld.',
      )
    assertClaudeWorkflowAuthorization(input, runtime.id)
    this.resolvedSessionId = input.nativeSessionId ?? randomUUID()
    this.policy = resolveClaudeTurnPolicy(input, this.hasSourceReader)
    // Register base teardowns bottom-to-top in LIFO order so controller cleanup always runs last.
    runtime.activeControllers.add(this.abortController)
    this.sessionScope.add('active_controller', () => {
      runtime.activeControllers.delete(this.abortController)
    })
    this.sessionScope.add('source_reader', () => {
      this.sourceReader?.retire()
    })
    this.answer = new ClaudeAnswerAssembler(input.runId, this.queryMemory)
    this.sessionScope.add('answer_dispose', () => {
      this.answer.dispose()
    })
    this.kernel = new RunLifecycleKernel({
      agentId: 'claude',
      runId: input.runId,
      sessionId: input.sessionId,
      nativeGeneration: input.nativeGeneration ?? input.runId,
      callbacks: {
        onExecutorBound: (executorId) => input.host?.lifecycle?.recordExecutor?.(executorId),
        onDispatchPhase: (phase, nativeSessionId, executorId) =>
          input.host?.lifecycle?.recordDispatch?.(
            phase,
            this.request.waitsForBinding ? undefined : nativeSessionId,
            executorId,
          ),
        onConfirmedUnsent: (boundary, identity) =>
          input.host?.recovery?.recordConfirmedUnsent(boundary, identity),
      },
    })
    this.planCapture = new ClaudePlanCaptureCoordinator({
      runtime,
      input,
      resolvedSessionId: this.resolvedSessionId,
      ...this.policy,
      allowHookOnFailureBlock: () => this.runtime.hookOnFailureSupported !== false,
      peerServerName: this.policy.mcpServerName,
      queryMemory: this.queryMemory,
      permissionWait: this.permissionWait,
      signal,
      observationSignal: this.observation.signal,
      isTerminalOrReleased: () =>
        this.terminalKnown || this.transportReleased || this.foregroundReleased,
      isPostTerminalWakeDelegationAllowed: () => this.isPostTerminalWakeDelegationAllowed(),
      isPostTerminalWakeTaskControlAllowed: () => this.isPostTerminalWakeTaskControlAllowed(),
      onPostTerminalControlCallback: () => this.onPostTerminalWakeSignal('control_callback'),
      getProjectionFailure: () => this.projectionFailure,
      setProjectionFailure: (failure) => {
        this.projectionFailure = failure
      },
      failProjection: (error, defer) => this.failProjection(error, defer),
      recordEvidence: (fact) => this.recordEvidence(fact),
    })
    this.sessionScope.add('plan_capture_dispose', () => {
      this.planCapture.dispose()
    })
    const readNativeExecutorId = () => this.nativeExecutorId
    this.request = new ClaudeTurnRequest({
      runtime,
      input,
      signal,
      backgroundControlSignal: this.backgroundControlAbort.signal,
      sessionControlSignal: this.sessionControlAbort.signal,
      resolvedSessionId: this.resolvedSessionId,
      policy: this.policy,
      sessionScope: this.sessionScope,
      queryMemory: this.queryMemory,
      kernel: this.kernel,
      planCapture: this.planCapture,
      permissionWait: this.permissionWait,
      hasSourceReader: this.hasSourceReader,
      sourceReader: this.sourceReader,
      sourceGrant: this.sourceGrant,
      startupDeadline: this.startupDeadline,
      canSubmitSuccessor: (pending) => this.canSubmitSuccessor(pending),
      isControlRevoked: () =>
        this.terminalKnown && this.terminalOutcome === 'completed' && !this.interruptRequested
          ? this.backgroundControlAbort.signal.aborted
          : this.signal.aborted || this.interruptRequested,
      submitSuccessor: (request) => this.submitSuccessor(request),
      currentQuery: () => this.session,
      currentLiveSession: () => this.liveSession,
      currentActor: () => this.nativeActor,
      currentExecutorId: readNativeExecutorId,
      isForegroundReleased: () => this.foregroundReleased,
      isTerminal: () => this.terminalKnown,
      isTransportReleased: () => this.transportReleased,
      isTurnStarted: () => this.turnStarted,
      reportUnknown: () => this.reportUnknown(),
      onAbort: this.onAbort,
      isPostTerminalWakeDelegationAllowed: () => this.isPostTerminalWakeDelegationAllowed(),
      isPostTerminalWakeTaskControlAllowed: () => this.isPostTerminalWakeTaskControlAllowed(),
    })
    this.projector = new ClaudeMessageProjector({
      runtime,
      input,
      signal,
      resolvedSessionId: this.resolvedSessionId,
      get nativeExecutorId() {
        return readNativeExecutorId()
      },
      queryMemory: this.queryMemory,
      sessionScope: this.sessionScope,
      answer: this.answer,
      nativeWork: this.nativeWork,
      planCapture: this.planCapture,
      steeredInputs: this.request.steeredInputs,
      ...this.policy,
      isSessionStarted: () => this.request.sessionStarted,
      isTurnStarted: () => this.turnStarted,
      markTurnAccepted: () => {
        this.turnStarted = true
        this.liveSession?.acknowledgeRoster()
        this.kernel.recordDispatch('accepted', this.resolvedSessionId, this.nativeExecutorId)
        this.recordEvidence({
          kind: 'running',
          source: 'live_runtime',
        })
      },
      isTerminalKnown: () => this.terminalKnown || this.drainingUnsentHandoff,
      getTerminalOutcome: () => this.terminalOutcome,
      isCurrentRequestMatched: () => this.currentRequestMatched,
      setCurrentRequestMatched: (matched) => {
        this.currentRequestMatched = matched
      },
      isForegroundReleased: () => this.foregroundReleased,
      isInterruptRequested: () => this.interruptRequested,
      isWakeInterruptRequested: () => this.wakeInterruptRequested,
      isBackgroundStopPending: () => this.backgroundStopRequested || this.foregroundStopCount > 0,
      getProjectionFailure: () => this.projectionFailure,
      getSpeedDetail: () => this.request.speedDetail,
      backgroundWork: () => this.backgroundWork(),
      unfinishedSteering: () => this.request.unfinishedSteering(),
      recordEnding: (outcome) => this.recordEnding(outcome),
      failProjection: (error, defer) => this.failProjection(error, defer),
      onObservedBackgroundActivity: () => {
        this.observedBackgroundActivity = true
      },
      onNativeWorkObserved: (observation, message) =>
        this.onNativeWorkObserved(observation, message),
      onPostTerminalWakeSignal: (trigger) => this.onPostTerminalWakeSignal(trigger),
      onPostTerminalSessionIdle: () => this.onPostTerminalSessionIdle(),
      onPostTerminalWakeResult: (result) => this.onPostTerminalWakeResult(result),
      onPostTerminalToolOverflow: () => {
        this.wakeToolOverflow = true
        this.reportUnknown(true)
      },
      onWakeAttributionContradicted: () => {
        const pending = this.liveSession?.successor
        if (pending && !pending.yielded) void pending.cancel()
        this.planCapture.clearPendingWakeDelegations()
        this.nativeWork.clearWakeCandidate()
        if (this.postTerminalPhase === 'awaiting_wake') {
          this.enterDraining('abort')
        } else if (this.isWakeRunning()) {
          this.reportUnknown(true)
          this.enterDraining('abort')
        }
      },
      recordEvidence: (fact) => this.recordEvidence(fact),
      onNativeQueueCancellationSupported: (supported) => {
        this.request.nativeQueueCancellationSupported = supported
        if (this.liveSession) this.liveSession.nativeQueueCancellationSupported = supported
      },
      onSkillCatalogChanged: () => {
        this.request.skillCatalogChangedDuringRun = true
        if (this.liveSession) this.liveSession.skillCatalogVersion += 1
        this.runtime.skillCatalogChanged?.()
      },
      onSteeredInputConsumed: (entry) => {
        this.request.consumeSteering(entry)
      },
    })
    runtime.nativeEvidence.delete(input.runId)
    runtime.admitEvidenceCache()

    const releasePermissionObservation = this.permissionWait.subscribe(() => {
      if (this.currentRequestMatched && !this.terminalKnown) {
        this.recordEvidence({
          kind: this.permissionWait.waiting ? 'waiting_user' : 'running',
          source: 'live_runtime',
        })
        return
      }
      if (!this.terminalKnown || this.transportReleased) return
      if (this.permissionWait.waiting) {
        if (this.postTerminalPhase === 'awaiting_wake') {
          this.cancelWakeTimers('wake')
        }
        return
      }
      if (this.wakeState === 'idle' && !this.nativeWork.active) {
        if (this.postTerminalPhase === 'draining') {
          this.closeInput('control_callback')
        } else if (
          this.postTerminalPhase === 'background_active' ||
          this.postTerminalPhase === 'awaiting_wake'
        ) {
          this.reconcilePostTerminalEmptyWork('control_callback')
        }
      } else if (
        this.wakeState !== 'idle' &&
        !this.nativeWork.active &&
        this.projector.hasForeignBackgroundInput() &&
        this.projector.outstandingToolCount === 0
      ) {
        this.enterDraining('abort')
      }
    })
    this.observation.signal.addEventListener('abort', releasePermissionObservation, { once: true })
  }
  private recordEvidence(fact: ClaudeRecordableEvidence): void {
    this.runtime.recordEvidence(this.input, this.resolvedSessionId, fact, {
      executorId: this.nativeExecutorId,
      includeTurnId: fact.kind === 'missing' ? false : this.turnStarted,
    })
  }
  private detachAbortListener(): void {
    this.signal.removeEventListener('abort', this.onAbort)
    this.removeAbortListener?.()
    this.removeAbortListener = undefined
  }

  private readonly onAbort = (): void => {
    const stopAbort = readRunStopAbortReason(this.signal)
    this.kernel.requestAbort(stopAbort?.reason, stopAbort?.deadlineAt)
    this.request.cancelStartup()
    if (this.input.expectedBackgroundHandoff && !this.request.deliveryAttempted) return
    if (!this.shouldKeepInputOpenPostTerminal()) this.closeInput()
    const activeSession = this.session
    if (
      !activeSession ||
      !this.request.deliveryAttempted ||
      this.interruptRequested ||
      this.terminalKnown
    )
      return
    this.interruptRequested = true
    const interruptTimeoutMs = isRequestedStop(stopAbort)
      ? Math.max(1, Math.min(remainingStopBudgetMs(stopAbort), 10_000))
      : NATIVE_INTERRUPT_TIMEOUT_MS
    // Stop cancels the foreground/permission wait while this independent SDK
    // lifetime remains open to receive the real matching termination receipt.
    this.interruptTask = withDeadline(
      interruptClaudeQueryWithSteeringSweep({
        activeSession,
        hasUnfinishedSteering: () => this.request.unfinishedSteering(),
        steeredInputs: this.request.steeredInputs.values(),
        onInterruptConfirmed: () => {
          this.interruptConfirmed = true
        },
        onUnknown: () => this.reportUnknown(),
      }),
      interruptTimeoutMs,
      this.abortController.signal,
    ).catch(() => {
      if (!this.terminalKnown && !isRequestedStop(stopAbort)) {
        this.recordEvidence({
          kind: 'no_evidence',
          reason:
            'Native interruption or queued-input cancellation was not confirmed; observation remains active.',
        })
        this.reportUnknown()
      }
    })
  }

  private reportUnknown(unconfirmed = true): void {
    this.rootObservationUnknown ||= unconfirmed
    if (!this.backgroundControlAbort.signal.aborted) this.backgroundControlAbort.abort()
    if (this.liveSession?.successor && this.liveSession.owner?.input === this.input)
      this.liveSession.successor.result.reject(new Error('Claude successor observation was lost.'))
    if (this.unknownReported) return
    this.unknownReported = true
    this.kernel.reportNativeEffects('unknown', 'native_work_unconfirmed')
    nativeFileChangesSettled(this.input, 'unknown', 'native_work_unconfirmed')
  }

  private failProjection(error: unknown, deferForegroundFailure = false): void {
    if (!this.projectionFailure) {
      this.projectionFailure = classifyAgentError(error)
      this.answer.discardProjection()
      this.projector.discardProjectionState()
      this.input.host?.lifecycle?.recordOutputFailure?.(this.projectionFailure)
    }
    // Report once, then let the existing background reader retain control
    // receipts even when a later body/carrier cannot be retained.
    if (!this.foregroundReleased && !deferForegroundFailure) throw this.projectionFailure
  }

  private logWakeStage(
    stage: NonNullable<DiagnosticEvent['claudeWake']>['stage'],
    trigger?: NonNullable<DiagnosticEvent['claudeWake']>['trigger'],
  ): void {
    if (this.wakeDiagnosticCount >= 64) return
    this.wakeDiagnosticCount += 1
    recordClaudeWakeDiagnostic({
      sessionId: this.input.sessionId,
      runId: this.input.runId,
      executorId: this.nativeExecutorId,
      durationMs: Math.max(0, Math.round(performance.now() - this.runStartedAtMs)),
      stage,
      phase: this.postTerminalPhase,
      trigger,
      inputOpen: this.request.inputOpen,
      stdinWritableEnded: this.nativeActor?.stdin?.writableEnded,
      activeTaskCount: this.nativeWork.activeTaskCount,
      wakeRound: this.wakeRound,
    })
  }

  private cancelWakeTimers(kind: 'all' | 'wake' | 'interrupt' = 'all'): void {
    if (kind === 'all' || kind === 'wake') {
      this.clearWakeTimer?.()
      this.clearWakeTimer = undefined
    }
    if (kind === 'all' || kind === 'interrupt') {
      this.clearWakeInterruptTimer?.()
      this.clearWakeInterruptTimer = undefined
    }
  }

  private isWakeRunning(): boolean {
    return this.wakeState !== 'idle' || this.postTerminalPhase === 'wake_running'
  }

  private notifyBackgroundWorkIfChanged(): void {
    const next = this.backgroundWork()
    const canHandoff = next === 'stoppable' && Boolean(this.liveSession?.backgroundHandoffHandler)
    const key = next
      ? `${next}:${this.projectedBackgroundWork()}:${canHandoff}:${this.rootOutputTransferred}:${this.nativeWork.hooksRunning}:${this.isWakeRunning()}:${this.postTerminalPhase}:${this.nativeWork.backgroundStartedAt}`
      : undefined
    if (key === this.lastNotifiedBackgroundState) return
    this.lastNotifiedBackgroundState = key
    try {
      this.input.host?.effects?.backgroundWorkChanged?.()
    } catch {
      if (this.transportReleased) this.rootObservationUnknown = true
      else this.reportUnknown(true)
    }
  }

  private shouldAwaitWake(): boolean {
    return (
      this.request.inputOpen &&
      this.terminalKnown &&
      this.terminalOutcome === 'completed' &&
      !this.backgroundStopRequested &&
      !this.signal.aborted &&
      !this.interruptRequested &&
      !this.runtime.disposed &&
      !this.rootObservationUnknown &&
      !this.iteratorDone &&
      !this.transportReleased &&
      !this.projector.hasForeignBackgroundInput() &&
      this.nativeWork.hasWakeCandidate
    )
  }

  private isPersistentDrainEligible(): boolean {
    return Boolean(
      this.liveSession &&
      !this.liveSession.isClosed &&
      this.terminalKnown &&
      this.terminalOutcome === 'completed' &&
      !this.projectionFailure &&
      !this.signal.aborted &&
      !this.interruptRequested &&
      !this.backgroundStopTask &&
      !this.interruptTask &&
      !this.rootObservationUnknown &&
      !this.wakeToolOverflow &&
      !this.runtime.disposed &&
      !this.iteratorDone &&
      !this.actorExited &&
      !this.request.unfinishedSteering() &&
      !this.permissionWait.waiting,
    )
  }

  private canParkLiveSessionIdle(): boolean {
    return (
      !this.liveSession?.successor &&
      this.isPersistentDrainEligible() &&
      !this.nativeWork.pending &&
      this.projector.outstandingToolCount === 0
    )
  }

  private canHandOffBackground(): boolean {
    return (
      !this.liveSession?.successor &&
      this.isPersistentDrainEligible() &&
      !this.backgroundStopRequested &&
      !this.nativeWork.isUnconfirmed &&
      this.wakeState === 'idle' &&
      this.postTerminalPhase === 'background_active' &&
      this.nativeWork.activeTaskCount > 0 &&
      !this.nativeWork.hooksRunning
    )
  }

  private canSubmitSuccessor(pending?: ClaudePendingSuccessor): boolean {
    return (
      this.isPersistentDrainEligible() &&
      this.rootOutputTransferred &&
      !!this.drainTask &&
      !this.handoffRequest &&
      this.liveSession?.successor === pending &&
      this.liveSession?.owner?.input === this.input &&
      !this.nativeWork.hooksRunning &&
      !this.backgroundControlAbort.signal.aborted &&
      !this.backgroundStopRequested &&
      !this.nativeWork.isUnconfirmed &&
      this.request.inputOpen &&
      !this.projector.hasForeignBackgroundInput() &&
      (this.postTerminalPhase === 'wake_running' || this.postTerminalPhase === 'awaiting_wake') &&
      this.policy.isLeadRoot &&
      !this.input.isSideChat &&
      !this.input.delegationId &&
      !this.input.promptEnvelope.collaboration &&
      this.input.rolePersistence === 'persistent'
    )
  }

  // One reservation uses the existing prompt producer, reader and Stop channel.
  private async submitSuccessor(request: PostTerminalSuccessor): Promise<void> {
    const live = this.liveSession
    if (
      !live ||
      !this.canSubmitSuccessor() ||
      request.signal.aborted ||
      live.owner?.input !== this.input ||
      request.turn.runId !== this.input.runId
    )
      throw new Error('Claude successor is no longer eligible.')
    const controller = new AbortController()
    const result = Promise.withResolvers<void>()
    let recall: Promise<void> | undefined
    const cancel = async () => {
      if (pending.consumed || live.successor !== pending) return
      try {
        if (pending.yielded) {
          const query = live.query
          const fn = query && Reflect.get(query, 'cancelAsyncMessage')
          if (typeof fn !== 'function') throw new Error('Claude recall is unsupported.')
          const cancelled = await withDeadline(
            Promise.resolve(fn.call(query, request.runId)),
            NATIVE_INTERRUPT_TIMEOUT_MS,
            controller.signal,
          )
          if (pending.consumed || live.successor !== pending) return
          if (cancelled === false) {
            // The CLI won the race. Keep the reader and tool fence until its exact echo.
            await withDeadline(result.promise, NATIVE_INTERRUPT_TIMEOUT_MS, controller.signal)
            return
          }
          if (cancelled !== true) throw new Error('Claude recall is unconfirmed.')
          pending.recalled = true
          request.recalled()
        }
        controller.abort()
        result.reject(new Error('Claude successor was cancelled.'))
      } catch (error) {
        if (!pending.consumed) result.reject(error)
      }
    }
    const pending: ClaudePendingSuccessor = {
      request,
      controller,
      result,
      ready: Promise.withResolvers<boolean>(),
      yielded: false,
      consumed: false,
      stopRequested: false,
      cancel: () => (recall ??= cancel()),
    }
    live.successor = pending
    this.parkIdleRequested = false
    this.cancelWakeTimers('wake')
    const abort = () => {
      pending.stopRequested = true
      void pending.cancel()
    }
    request.signal.addEventListener('abort', abort, { once: true })
    // Claude can only consume the prompt after the current tool returns.
    const toolDeadline = performance.now() + 60 * 60_000
    const timer = setTimeout(() => {
      if (live.successor !== pending || pending.consumed) return
      if (
        pending.yielded &&
        this.projector.outstandingToolCount &&
        performance.now() < toolDeadline
      )
        timer.refresh()
      else void pending.cancel()
    }, 60_000)
    timer.unref?.()
    void pending.ready.promise.then(() => clearTimeout(timer))
    try {
      this.request.offerSuccessor(pending)
      await result.promise
    } catch (error) {
      controller.abort()
      pending.ready.resolve(false)
      if (pending.yielded && !pending.recalled) {
        this.reportUnknown()
        void live.close()
      } else {
        if (live.successor === pending) live.successor = undefined
        if (!this.backgroundStopRequested && !this.transportReleased) {
          if (!this.nativeWork.active && !this.isWakeRunning())
            this.reconcilePostTerminalEmptyWork('result')
          this.notifyBackgroundWorkIfChanged()
        }
      }
      throw error
    } finally {
      this.request.withdrawSuccessor(pending)
      request.signal.removeEventListener('abort', abort)
    }
  }

  private syncLiveBackgroundHandoff(): void {
    const live = this.liveSession
    if (!live || live.isClosed || this.transportReleased) return
    if (!this.canHandOffBackground()) {
      live.backgroundHandoffHandler = undefined
      if (!this.handoffRequest?.committed) this.handoffRequest?.controller.abort()
      return
    }
    live.backgroundHandoffHandler = (signal, prepare, canCommit) =>
      this.handOffBackgroundToNextTurn(signal, prepare, canCommit)
  }

  // Only the reader commits. A lost race or failed CAS leaves it on the same pending read.
  private tryCommitHandoff(): boolean {
    const request = this.handoffRequest
    if (!request?.commit || request.signal.aborted) return false
    if (this.canHandOffBackground() && request.canCommit?.() !== false) {
      try {
        request.commit()
        request.committed = true
        return true
      } catch {
        // No checkout changes escaped the transaction.
      }
    }
    request.controller.abort()
    return false
  }

  private async handOffBackgroundToNextTurn(
    callerSignal?: AbortSignal,
    prepare?: RunLifecycleSink['prepareBackgroundHandoff'],
    canCommit?: () => boolean,
  ): Promise<ClaudeBackgroundHandoff | undefined> {
    if (
      this.handoffRequest ||
      callerSignal?.aborted ||
      !this.canHandOffBackground() ||
      !this.drainTask
    )
      return undefined
    const controller = new AbortController()
    const signal = AbortSignal.any([
      controller.signal,
      callerSignal ?? this.signal,
      this.observation.signal,
    ])
    this.handoffRequest = { controller, signal, canCommit, committed: false }
    const request = this.handoffRequest
    let prepared
    try {
      // Keep the old drain running throughout Git I/O so wake/Stop frames can veto transfer.
      prepared = await prepare?.(signal)
      if (signal.aborted || !this.canHandOffBackground() || canCommit?.() === false)
        return undefined
      request.commit = prepared?.commit ?? (() => {})
      this.wakeDrainLoop()
      await awaitDrainOrAbort(this.drainTask, signal)
      if (request.committed) await this.drainTask
      return this.handoffResult
    } finally {
      this.handoffRequest = undefined
      if (!request.committed) await prepared?.discard?.()
    }
  }

  private wakeDrainLoop(): void {
    const wake = this.drainWakeCallback
    this.drainWakeCallback = undefined
    wake?.()
  }

  private get drainingUnsentHandoff(): boolean {
    return (
      this.inheritedBackground && this.request.nativeNotStarted && !this.request.deliveryAttempted
    )
  }

  private shouldKeepInputOpenPostTerminal(): boolean {
    if (this.drainingUnsentHandoff) return this.nativeWork.pending
    if (this.liveSession && !this.liveSession.isClosed && this.canParkLiveSessionIdle()) return true
    return (
      this.terminalKnown &&
      !this.iteratorDone &&
      !this.transportReleased &&
      (this.permissionWait.waiting ||
        this.wakeState !== 'idle' ||
        this.postTerminalPhase === 'background_active' ||
        this.postTerminalPhase === 'awaiting_wake' ||
        this.postTerminalPhase === 'wake_running')
    )
  }

  private reconcilePostTerminalEmptyWork(
    trigger: NonNullable<DiagnosticEvent['claudeWake']>['trigger'],
    allowAwaitWake = true,
  ): void {
    if (this.liveSession?.successor) {
      this.postTerminalPhase = 'awaiting_wake'
      this.notifyBackgroundWorkIfChanged()
      return
    }
    if (allowAwaitWake && this.shouldAwaitWake()) {
      this.enterAwaitingWake(trigger)
      return
    }
    this.nativeWork.clearWakeCandidate()
    this.enterDraining(trigger)
  }

  private enterAwaitingWake(trigger: NonNullable<DiagnosticEvent['claudeWake']>['trigger']): void {
    this.cancelWakeTimers('wake')
    this.postTerminalPhase = 'awaiting_wake'
    this.nativeWork.armWakeLease(CLAUDE_WAKE_LEASE_MS)
    if (!this.permissionWait.waiting) {
      this.clearWakeTimer = this.sessionScope.setTimeout(
        'wake_first_frame_wait',
        () => this.onWakeTimeout(),
        CLAUDE_WAKE_LEASE_MS,
      )
    }
    this.logWakeStage('awaiting_wake', trigger)
    this.notifyBackgroundWorkIfChanged()
  }

  private enterDraining(trigger: NonNullable<DiagnosticEvent['claudeWake']>['trigger']): void {
    if (this.liveSession?.successor && trigger !== 'abort' && trigger !== 'stop') return
    this.cancelWakeTimers()
    if (this.postTerminalPhase !== 'settled') this.postTerminalPhase = 'draining'
    if (this.canParkLiveSessionIdle() && this.wakeState === 'idle') {
      this.parkIdleRequested = true
      this.wakeDrainLoop()
    } else {
      this.closeInput(trigger)
    }
    this.notifyBackgroundWorkIfChanged()
  }

  private onWakeTimeout(): void {
    this.clearWakeTimer = undefined
    if (
      this.liveSession?.successor ||
      this.postTerminalPhase !== 'awaiting_wake' ||
      this.permissionWait.waiting
    )
      return
    this.nativeWork.clearWakeCandidate()
    this.logWakeStage('wake_timeout', 'timeout')
    this.enterDraining('timeout')
  }

  private onNativeWorkObserved(
    observation: ClaudeNativeWorkObservation,
    message: SDKMessage,
  ): void {
    this.liveSession?.observeCompaction(message)
    if (this.transportReleased) return
    if (this.drainingUnsentHandoff && !this.nativeWork.pending) this.closeInput()
    if (!this.terminalKnown) {
      if (this.foregroundStopCount === 0) this.nativeWork.clearBatchStartedAtIfIdle()
      this.notifyBackgroundWorkIfChanged()
      return
    }
    const pending = this.liveSession?.successor
    if (pending && !pending.yielded && this.nativeWork.isUnconfirmed) void pending.cancel()
    if (observation.tasksBecameEmpty && message.type === 'system') {
      const level = message.subtype === 'background_tasks_changed'
      this.logWakeStage(
        level ? 'background_level_empty' : 'task_notification',
        level ? 'background_level' : 'task_notification',
      )
    } else if (observation.wakeNotification) {
      this.logWakeStage('task_notification', 'task_notification')
    }
    if (
      this.postTerminalPhase === 'awaiting_wake' &&
      observation.nonAmbientTaskStarted &&
      !this.backgroundStopRequested &&
      !this.projector.hasForeignBackgroundInput()
    ) {
      this.onPostTerminalWakeSignal('task_started')
      return
    }
    if (this.nativeWork.active) {
      if (this.wakeState !== 'idle') {
        this.postTerminalPhase = 'wake_running'
      } else if (
        this.postTerminalPhase === 'awaiting_wake' ||
        (this.postTerminalPhase === 'draining' && this.request.inputOpen)
      ) {
        this.cancelWakeTimers('wake')
        this.postTerminalPhase = 'background_active'
      }
      this.notifyBackgroundWorkIfChanged()
      return
    }
    if (this.isWakeRunning()) {
      this.postTerminalPhase = 'wake_running'
      this.notifyBackgroundWorkIfChanged()
    } else if (this.permissionWait.waiting || this.postTerminalPhase === 'draining') {
      this.notifyBackgroundWorkIfChanged()
    } else if (this.postTerminalPhase === 'background_active') {
      this.reconcilePostTerminalEmptyWork(
        observation.wakeNotification ? 'task_notification' : 'background_level',
      )
    } else if (this.postTerminalPhase === 'awaiting_wake' && !this.shouldAwaitWake()) {
      this.nativeWork.clearWakeCandidate()
      this.enterDraining('task_notification')
    }
  }

  private onPostTerminalWakeSignal(
    trigger:
      | 'session_state'
      | 'stream_event'
      | 'assistant_text'
      | 'assistant_tool'
      | 'assistant_other'
      | 'control_callback'
      | 'task_started',
  ): void {
    if (!this.terminalKnown || this.transportReleased) return
    if (this.backgroundStopRequested || this.postTerminalPhase === 'draining') return
    if (trigger === 'control_callback') {
      this.logWakeStage('hook_callback', 'control_callback')
    }
    const diagTrigger: NonNullable<DiagnosticEvent['claudeWake']>['trigger'] =
      trigger === 'assistant_text' || trigger === 'assistant_tool' || trigger === 'assistant_other'
        ? 'assistant'
        : trigger
    if (this.wakeState !== 'idle') {
      if (trigger !== 'session_state') this.wakeState = 'confirmed'
      return
    }
    // Mid-background text alone is progress. Tool, control or candidate signals start a wake.
    const canStartInBackgroundActive =
      this.postTerminalPhase === 'background_active' &&
      (this.nativeWork.hasWakeCandidate ||
        trigger === 'assistant_tool' ||
        trigger === 'control_callback')
    if (this.postTerminalPhase === 'awaiting_wake' || canStartInBackgroundActive) {
      this.cancelWakeTimers('wake')
      this.wakeRound += 1
      this.wakeState = trigger === 'session_state' ? 'speculative' : 'confirmed'
      this.postTerminalPhase = 'wake_running'
      this.logWakeStage('wake_started', diagTrigger)
      this.notifyBackgroundWorkIfChanged()
    }
  }

  private releaseSpeculativeWake(reason: 'session_state' | 'empty_result'): void {
    this.wakeState = 'idle'
    this.cancelWakeTimers('interrupt')
    if (this.nativeWork.active) {
      this.postTerminalPhase = 'background_active'
      this.notifyBackgroundWorkIfChanged()
      return
    }
    this.reconcilePostTerminalEmptyWork(reason)
  }

  private onPostTerminalSessionIdle(): void {
    if (!this.terminalKnown || this.transportReleased || this.wakeState !== 'speculative') return
    this.releaseSpeculativeWake('session_state')
  }

  private onPostTerminalWakeResult(result: {
    readonly emptyLifecycle: boolean
    readonly originRunId?: string | undefined
  }): void {
    if (!this.terminalKnown || this.transportReleased) return
    if (result.emptyLifecycle) {
      this.logWakeStage('wake_result', 'empty_result')
      if (this.wakeState === 'speculative') this.releaseSpeculativeWake('empty_result')
      return
    }
    this.logWakeStage('wake_result', 'result')
    this.wakeState = 'idle'
    this.cancelWakeTimers('interrupt')
    this.nativeWork.consumeWake(result.originRunId)
    if (this.nativeWork.active) {
      this.cancelWakeTimers('wake')
      this.postTerminalPhase = 'background_active'
      this.notifyBackgroundWorkIfChanged()
      return
    }
    this.reconcilePostTerminalEmptyWork('result', this.nativeWork.hasWakeCandidate)
  }

  private recordEnding(outcome: 'completed' | 'failed' | 'interrupted'): void {
    this.terminalKnown = true
    this.kernel.recordTerminal(outcome)
    this.sourceReader?.retire()
    this.terminalOutcome = outcome
    this.recordEvidence({
      kind: 'ended',
      source: 'live_terminal',
      outcome,
      ...(this.planCapture.planPublication.unavailable ? { planUnavailable: true as const } : {}),
    })
    if (this.nativeWork.active || this.nativeWork.hasWakeCandidate) {
      this.logWakeStage('root_result', 'result')
    }
    if (this.nativeWork.active) {
      this.postTerminalPhase = 'background_active'
      this.notifyBackgroundWorkIfChanged()
    } else if (
      this.shouldAwaitWake() &&
      !this.planCapture.hasPendingOrCommittedForegroundDelegations()
    ) {
      this.enterAwaitingWake('result')
    } else if (!this.canParkLiveSessionIdle()) {
      this.enterDraining('result')
    }
  }

  private isPostTerminalDraining(): boolean {
    return (
      !this.transportReleased &&
      this.terminalKnown &&
      this.postTerminalPhase === 'draining' &&
      !this.nativeWork.pending &&
      this.wakeState === 'idle' &&
      !this.rootObservationUnknown &&
      !this.permissionWait.waiting &&
      !this.backgroundStopRequested &&
      !this.backgroundStopTask &&
      !this.interruptRequested &&
      !this.interruptTask &&
      !this.signal.aborted &&
      !this.runtime.disposed &&
      !this.wakeToolOverflow &&
      !this.projectionFailure &&
      !this.request.unfinishedSteering() &&
      this.projector.outstandingToolCount === 0 &&
      !this.projector.hasForeignBackgroundInput()
    )
  }

  private backgroundWork(): 'working' | 'stoppable' | undefined {
    this.syncLiveBackgroundHandoff()
    return this.readBackgroundWork(true)
  }

  private projectedBackgroundWork(): 'working' | 'stoppable' | undefined {
    // Only a persistent session presents the idle wait for the first wake frame.
    return this.readBackgroundWork(Boolean(this.liveSession))
  }

  private readBackgroundWork(includeWakeLease: boolean): 'working' | 'stoppable' | undefined {
    if (this.actorExited || this.readerSettled || this.transportReleased) return undefined
    if (!this.terminalKnown) {
      if (this.nativeWork.activeTaskCount === 0) return undefined
      const stopChannelOpen = this.drainingUnsentHandoff
        ? Boolean(this.liveSession && !this.liveSession.isClosed)
        : this.request.inputOpen
      return !this.nativeWork.isUnconfirmed &&
        stopChannelOpen &&
        this.nativeActor?.stdin?.writable !== false &&
        typeof this.session?.stopTask === 'function'
        ? 'stoppable'
        : 'working'
    }
    const activePhase =
      this.nativeWork.active ||
      this.wakeState !== 'idle' ||
      (includeWakeLease && this.postTerminalPhase === 'awaiting_wake') ||
      this.postTerminalPhase === 'wake_running'
    if (!activePhase) return undefined
    return !this.nativeWork.isUnconfirmed &&
      this.request.inputOpen &&
      this.nativeActor?.stdin?.writable !== false
      ? 'stoppable'
      : 'working'
  }

  /**
   * Stop the background tasks captured at the time of the request.
   * While the foreground turn is active, use `stopTask(taskId)` and keep the session open.
   * After the turn ends, also stop any active wake. A failed or timed-out
   * acknowledgement leaves the stop unconfirmed.
   */
  private async stopBackgroundWork(stopSignal: AbortSignal): Promise<void> {
    const successor = this.liveSession?.successor
    if (successor) {
      successor.stopRequested = true
      await successor.cancel()
      if (successor.consumed) return
      if (successor.yielded && !successor.recalled)
        throw new Error('Claude successor recall is unconfirmed.')
    }
    if (!this.terminalKnown) {
      const queryOwner = this.session
      const tasks = this.nativeWork.activeTaskInstances()
      if (!queryOwner || typeof queryOwner.stopTask !== 'function' || tasks.length === 0) {
        throw new Error('The original Claude background work is no longer available to stop.')
      }
      stopSignal.throwIfAborted()
      if (this.drainingUnsentHandoff) {
        this.backgroundStopRequested = true
        this.notifyBackgroundWorkIfChanged()
      }
      this.foregroundStopCount++
      try {
        const stopPromises: Array<Promise<unknown>> = tasks.map((task) =>
          withDeadline(queryOwner.stopTask(task.taskId), NATIVE_INTERRUPT_TIMEOUT_MS, stopSignal),
        )
        if (this.drainingUnsentHandoff && this.nativeWork.hooksRunning) {
          stopPromises.push(
            withDeadline(queryOwner.interrupt(), NATIVE_INTERRUPT_TIMEOUT_MS, stopSignal),
          )
        }
        const outcomes = await Promise.allSettled(stopPromises)
        const firstRejected = outcomes.find((entry) => entry.status === 'rejected')
        if (firstRejected?.status === 'rejected') throw firstRejected.reason
      } finally {
        this.foregroundStopCount--
        if (!this.terminalKnown && this.foregroundStopCount === 0) {
          this.nativeWork.clearBatchStartedAtIfIdle()
          if (this.drainingUnsentHandoff && !this.nativeWork.pending) this.closeInput('stop')
        }
        this.notifyBackgroundWorkIfChanged()
      }
      return
    }
    if (this.backgroundStopTask) {
      await this.backgroundStopTask
      return
    }
    const phaseBeforeStop = this.postTerminalPhase
    const hadPendingPermissionWait = this.permissionWait.waiting
    this.backgroundStopRequested = true
    this.notifyBackgroundWorkIfChanged()
    this.cancelWakeTimers('wake')
    this.nativeWork.clearWakeCandidate()
    this.planCapture.clearPendingWakeDelegations()
    this.planCapture.clearAdmittedSessionControlCalls()
    if (!this.backgroundControlAbort.signal.aborted) {
      this.backgroundControlAbort.abort()
    }
    const queryOwner = this.session
    if (!queryOwner || this.backgroundWork() !== 'stoppable') {
      if (phaseBeforeStop === 'wake_running') {
        this.reportUnknown(true)
        this.closeInput('stop')
      } else if (!this.nativeWork.active && this.terminalKnown) {
        this.enterDraining('stop')
      }
      throw new Error('The original Claude background work is no longer available to stop.')
    }
    this.logWakeStage('wake_stop', 'stop')
    if (
      phaseBeforeStop === 'awaiting_wake' &&
      !this.nativeWork.active &&
      !hadPendingPermissionWait
    ) {
      this.enterDraining('stop')
      return
    }
    const stoppingWake = this.wakeState !== 'idle' || phaseBeforeStop === 'wake_running'
    const shouldInterrupt = this.nativeWork.hooksRunning || stoppingWake || hadPendingPermissionWait
    const tasks = this.nativeWork.activeTaskInstances()
    const runStop = async (): Promise<void> => {
      try {
        stopSignal.throwIfAborted()
        if (stoppingWake) this.wakeInterruptRequested = true
        const stopOutcome = await issueClaudeBackgroundStopRequests({
          shouldInterrupt,
          stoppingWake,
          tasks,
          hasTask: (taskId) => this.nativeWork.hasTask(taskId),
          interrupt: () => queryOwner.interrupt(),
          stopTask: (taskId) => queryOwner.stopTask(taskId),
          onWakeInterruptConfirmed: () => {
            this.wakeInterruptConfirmed = true
          },
          isWakeInterruptConfirmed: () => this.wakeInterruptConfirmed,
          awaitWithDeadline: (promise) =>
            withDeadline(promise, NATIVE_INTERRUPT_TIMEOUT_MS, stopSignal),
        })
        if (stopOutcome.firstError !== undefined) {
          this.cancelWakeTimers('interrupt')
          this.reportUnknown(true)
          this.closeInput('stop')
          throw stopOutcome.firstError
        }
        if (stoppingWake && this.postTerminalPhase === 'wake_running' && !this.transportReleased) {
          this.cancelWakeTimers('interrupt')
          this.clearWakeInterruptTimer = this.sessionScope.setTimeout(
            'wake_interrupt_drain',
            () => {
              this.clearWakeInterruptTimer = undefined
              if (this.postTerminalPhase === 'wake_running' && !this.transportReleased) {
                this.reportUnknown(true)
                this.closeInput('stop')
              }
            },
            NATIVE_INTERRUPT_TIMEOUT_MS,
          )
        }
      } finally {
        if (
          !this.nativeWork.active &&
          this.postTerminalPhase !== 'wake_running' &&
          this.postTerminalPhase !== 'draining' &&
          this.postTerminalPhase !== 'settled'
        ) {
          this.reconcilePostTerminalEmptyWork('stop', false)
        } else {
          this.notifyBackgroundWorkIfChanged()
        }
      }
    }
    const stopPromise = runStop()
    void stopPromise.catch(() => undefined)
    this.backgroundStopTask = stopPromise
    await stopPromise
  }

  private closeInput(trigger?: NonNullable<DiagnosticEvent['claudeWake']>['trigger']): void {
    if (
      this.liveSession?.successor &&
      !this.readerSettled &&
      !this.rootObservationUnknown &&
      trigger !== 'eof'
    )
      return
    this.request.closeInput(() => {
      if (this.terminalKnown && (this.observedBackgroundActivity || this.wakeRound > 0)) {
        this.logWakeStage('close_input', trigger)
      }
    })
    if (this.liveSession && !this.canParkLiveSessionIdle()) {
      this.liveSession.inbox.close()
    }
  }

  private finalizeCommonOwnership(closeLive: boolean): void {
    this.wakeState = 'idle'
    this.cancelWakeTimers()
    this.nativeWork.clearWakeCandidate()
    if (!this.backgroundControlAbort.signal.aborted) this.backgroundControlAbort.abort()
    this.postTerminalPhase = 'settled'
    this.transportReleased = true
    this.projector.clearDeferredResult()
    this.sessionScope.dispose()
    this.liveExitUnsubscribe?.()
    this.liveExitUnsubscribe = undefined
    if (this.liveSession) {
      this.liveSession.backgroundHandoffHandler = undefined
    }
    if (closeLive && this.liveSession && !this.liveSession.isClosed) {
      void this.liveSession.close()
    }
    this.runtime.backgroundRuns.delete(this.input.runId)
    this.observation.abort()
    this.notifyBackgroundWorkIfChanged()
  }

  private async emitEffectsSettlement(workConfirmed: boolean, settleReason: string): Promise<void> {
    if (!workConfirmed) {
      nativeEffectsUncertain(this.input, 'Native background completion could not be confirmed.')
    }
    const state = workConfirmed ? 'settled' : 'unknown'
    nativeFileChangesSettled(this.input, state, settleReason)
    try {
      this.kernel.reportNativeEffects(state, settleReason)
    } catch {
      // Best-effort effects handoff; kernel.settle still releases remaining lifecycle state.
    }
    await this.kernel.settle().catch(() => undefined)
  }

  private async settlePersistentTurnToIdle(): Promise<void> {
    if (this.transportReleased) return
    await this.settleStopReceipts()
    const live = this.liveSession
    if (!live || live.isClosed || !this.canParkLiveSessionIdle()) {
      if (this.terminalKnown && this.postTerminalPhase === 'foreground') {
        this.postTerminalPhase = 'draining'
      }
      this.cancelWakeTimers()
      this.closeInput('stop')
      this.liveSession?.inbox.close()
      this.detachAbortListener()
      this.readerSettled = true
      this.readerEof = this.iteratorDone
      await this.releaseExitedQuery()
      return
    }
    this.request.closeInput()
    this.detachAbortListener()
    this.finalizeCommonOwnership(false)
    const parkedRead = this.pendingRead
    this.pendingRead = undefined
    live.parkIdle(parkedRead)
    this.nativeWork.resetForNextTurn()
    // Commit SQLite settlement synchronously before yielding so concurrent admission checks
    // never observe an empty backgroundRuns map while binding.lastRunId is still pending.
    await this.emitEffectsSettlement(true, 'native_observation_released')
    // Yield two microtasks so finite in-memory generators observe EOF and close cleanly before returning.
    await Promise.resolve()
    await Promise.resolve()
  }

  private async settlePersistentTurnForHandoff(): Promise<void> {
    const live = this.liveSession
    if (this.transportReleased || !live || live.isClosed) return
    this.handoffResult = {
      workState: this.nativeWork.exportHandoffState(),
      pendingRead: this.pendingRead,
    }
    this.pendingRead = undefined
    this.request.closeInput()
    this.detachAbortListener()
    this.finalizeCommonOwnership(false)
    live.owner = undefined
    await this.emitEffectsSettlement(true, 'background_handed_off')
  }

  private releaseExitedQuery(): Promise<void> {
    if (this.releaseExitedTask) return this.releaseExitedTask
    if (
      this.transportReleased ||
      !this.readerSettled ||
      (this.actorObserved ? !this.actorExited : Boolean(this.session) && !this.readerEof)
    )
      return Promise.resolve()
    // Register before the first await: close/drain callers join the same physical proof and cleanup.
    this.releaseExitedTask = (async () => {
      await Promise.resolve()
      let terminalPlanProjectionFailed = false
      let wakeUnfinished = true
      try {
        await this.settleStopReceipts()
        const settledRoot = (): boolean =>
          this.actorObserved &&
          this.actorExited &&
          this.currentRequestMatched &&
          !this.rootObservationUnknown &&
          !this.wakeToolOverflow &&
          this.postTerminalPhase !== 'wake_running' &&
          this.terminalOutcome === 'completed' &&
          this.readerEof &&
          !this.signal.aborted &&
          !this.interruptRequested &&
          !this.projectionFailure &&
          !this.request.unfinishedSteering() &&
          !this.nativeWork.pending &&
          this.projector.outstandingToolCount === 0 &&
          this.planCapture.workflowCalls.size === 0 &&
          this.planCapture.planCalls.size === 0 &&
          !this.permissionWait.waiting
        terminalPlanProjectionFailed = await this.planCapture.verifyTerminalPlanOnExit(settledRoot)
        wakeUnfinished = this.isWakeRunning()
      } catch {
        this.reportUnknown(true)
      } finally {
        // Synchronous non-yielding handoff: release exited transport & backgroundRuns BEFORE
        // notifying RunExecutor via kernel.reportNativeEffects.
        this.finalizeCommonOwnership(true)
        const workConfirmed = isClaudeWorkConfirmedOnExit({
          terminalKnown: this.terminalKnown,
          permissionRefused: this.permissionRefused,
          nativeNotStarted: this.request.nativeNotStarted,
          terminalPlanProjectionFailed,
          workflowProjectionFailed: this.planCapture.workflowProjectionFailed,
          rootObservationUnknown: this.rootObservationUnknown,
          wakeToolOverflow: this.wakeToolOverflow,
          wakeUnfinished,
          hasSession: Boolean(this.session),
          readerEof: this.readerEof,
          actorObserved: this.actorObserved,
          actorExited: this.actorExited,
          interruptedReaderClosed: this.interruptedReaderClosed,
          actorExitSignal: this.actorExitSignal,
          actorExitCode: this.actorExitCode,
          unfinishedSteering: this.request.unfinishedSteering(),
          nativeWorkPending: this.nativeWork.pending,
          outstandingToolCount: this.projector.outstandingToolCount,
          permissionWaiting: this.permissionWait.waiting,
        })
        const settleReason = this.request.inputWithheldError
          ? 'workflow_input_withheld'
          : this.drainingUnsentHandoff
            ? 'inherited_background_released'
            : this.permissionRefused || this.request.nativeNotStarted
              ? 'native_turn_not_started'
              : 'native_observation_released'
        await this.emitEffectsSettlement(workConfirmed, settleReason)
      }
    })()
    this.runtime.backgroundDrains.add(this.releaseExitedTask)
    void this.releaseExitedTask
      .finally(() => this.runtime.backgroundDrains.delete(this.releaseExitedTask!))
      .catch(() => undefined)
    return this.releaseExitedTask
  }

  private isPostTerminalWakeControlOwner(): boolean {
    return (
      this.policy.isLeadRoot &&
      !this.input.isSideChat &&
      !this.nativeWork.isUnconfirmed &&
      !this.backgroundControlAbort.signal.aborted &&
      this.terminalKnown &&
      this.terminalOutcome === 'completed' &&
      this.foregroundReleased &&
      (this.postTerminalPhase === 'background_active' ||
        this.postTerminalPhase === 'awaiting_wake' ||
        this.postTerminalPhase === 'wake_running') &&
      !this.transportReleased &&
      !this.runtime.disposed &&
      !this.signal.aborted &&
      !this.observation.signal.aborted &&
      !this.interruptRequested &&
      !this.backgroundStopRequested &&
      !this.rootObservationUnknown &&
      !this.projectionFailure &&
      !this.permissionWait.waiting &&
      this.projector.hasAttributableBackgroundWakeEvidence()
    )
  }

  private isPostTerminalWakeDelegationAllowed(): boolean {
    return this.policy.delegateRoleAllowed && this.isPostTerminalWakeControlOwner()
  }

  private isPostTerminalWakeTaskControlAllowed(): boolean {
    return Boolean(this.input.host?.taskControl) && this.isPostTerminalWakeControlOwner()
  }

  private waitForActorExit(stopAbort: RunStopAbortReason): Promise<boolean> {
    return waitForClaudeActorExit({
      actorObserved: this.actorObserved,
      isActorExited: () => this.actorExited,
      remainingMs: remainingStopBudgetMs(stopAbort),
      waiters: this.actorExitWaiters,
      setTimeout: (label, cb, ms) => this.sessionScope.setTimeout(label, cb, ms),
    })
  }

  /** Bounded user Stop waits for drain, process exit and Query release. */
  private async awaitUserStopSettlement(stopAbort: RunStopAbortReason): Promise<boolean> {
    this.foregroundReleased = true
    this.cancelWakeTimers('wake')
    this.nativeWork.clearWakeCandidate()
    if (this.postTerminalPhase !== 'settled') {
      this.postTerminalPhase = 'draining'
    }
    this.closeInput('stop')
    this.liveSession?.inbox.close()
    const drainPromise =
      this.session && this.iterator && !this.iteratorDone
        ? this.startDrain(this.iterator)
        : Promise.resolve()
    const drainedInTime = await awaitWithinStopBudget(drainPromise, stopAbort)
    const exitedInTime = await this.waitForActorExit(stopAbort)
    let releasedInTime = true
    if (this.releaseExitedTask) {
      releasedInTime = await awaitWithinStopBudget(this.releaseExitedTask, stopAbort)
    }
    const settledCleanly =
      this.terminalKnown &&
      drainedInTime &&
      exitedInTime &&
      releasedInTime &&
      !this.rootObservationUnknown &&
      !this.request.unfinishedSteering() &&
      !this.nativeWork.pending &&
      !this.permissionWait.waiting
    if (!settledCleanly) {
      // L3: Monotonic 10s deadline expired or child still holds lock -> keep recovery gate closed.
      this.reportUnknown(true)
    }
    return settledCleanly
  }

  private async settleStopReceipts(): Promise<void> {
    await Promise.allSettled([this.interruptTask, this.backgroundStopTask])
  }

  private startDrain(ownedIterator: AsyncIterator<SDKMessage>): Promise<void> {
    if (this.drainTask) return this.drainTask
    this.notifyBackgroundWorkIfChanged()
    const drain = (async () => {
      let effectsKnown = false
      let readingNative = false
      let successor: ClaudePendingSuccessor | undefined
      try {
        while (true) {
          this.notifyBackgroundWorkIfChanged()
          if (this.tryCommitHandoff()) break
          if (this.parkIdleRequested && this.canParkLiveSessionIdle()) break
          if (this.terminalKnown && !this.rootOutputTransferred) {
            // oxlint-disable-next-line no-await-in-loop -- One-time barrier precedes the first post-terminal SDK read.
            await this.input.host?.lifecycle?.waitForRootOutput?.()
            this.answer.discardProjection()
            this.rootOutputTransferred = true
            this.notifyBackgroundWorkIfChanged()
            if (this.tryCommitHandoff()) break
            if (this.parkIdleRequested && this.canParkLiveSessionIdle()) break
          }
          readingNative = true
          const next = this.pendingRead ?? ownedIterator.next()
          this.pendingRead = next
          let result: IteratorResult<SDKMessage>
          if (this.liveSession && !this.liveSession.isClosed) {
            // oxlint-disable-next-line no-await-in-loop -- Single-listener re-armable wake wait per SDK read.
            const race = await waitForDrainFrameOrWake({
              next,
              shouldBreak: () =>
                this.tryCommitHandoff() ||
                (this.parkIdleRequested && this.canParkLiveSessionIdle()),
              isLiveOpen: () => Boolean(this.liveSession && !this.liveSession.isClosed),
              setWakeCallback: (cb) => {
                this.drainWakeCallback = cb
              },
              clearWakeCallback: (cb) => {
                if (this.drainWakeCallback === cb) this.drainWakeCallback = undefined
              },
            })
            if (race.kind === 'break') {
              readingNative = false
              break
            }
            result = race.value
          } else {
            // oxlint-disable-next-line no-await-in-loop -- The native stream remains owned until actual EOF.
            result = await next
          }
          this.pendingRead = undefined
          readingNative = false
          if (result.done) {
            if (this.observedBackgroundActivity || this.wakeRound > 0) {
              this.logWakeStage('eof', 'eof')
            }
            // oxlint-disable-next-line no-await-in-loop -- Native EOF must include bounded Stop receipts before settling queued inputs.
            await this.settleStopReceipts()
            for (const event of this.projector.flushDeferredOnEof())
              this.input.host?.effects?.recordArchivedEvent?.(event)
            if (!this.terminalKnown && !this.permissionRefused && !this.request.nativeNotStarted)
              this.recordEvidence({
                kind: 'no_evidence',
                reason: 'The native stream closed without a matching Turn termination receipt.',
              })
            effectsKnown = true
            break
          }
          const pending = this.liveSession?.successor
          if (
            pending?.yielded &&
            this.projector.isSuccessorEcho(result.value, pending.request.runId)
          ) {
            pending.consumed = true
            if (!this.isPersistentDrainEligible() || this.nativeWork.isUnconfirmed)
              pending.controller.abort()
            const live = this.liveSession!
            live.acknowledgeRoster(pending.request.runId)
            const deadline = setTimeout(() => {
              if (live.successor === pending) void live.close()
            }, 30_000)
            deadline.unref?.()
            void pending.ready.promise.then(() => clearTimeout(deadline))
            // oxlint-disable-next-line no-await-in-loop -- The reader alone owns the exact transition frame.
            await pending.request.materialize(pending.controller.signal)
            this.pendingRead = Promise.resolve(result)
            successor = pending
            break
          }
          const hadEnded = this.terminalKnown
          for (const event of this.projector.projectMessage(result.value)) {
            this.input.host?.effects?.recordArchivedEvent?.(event)
          }
          if (hadEnded) {
            const report = this.projector.backgroundReport(result.value)
            if (this.liveSession) this.liveSession.sealingReport = report
            try {
              // oxlint-disable-next-line no-await-in-loop -- Seal the report before reading the successor echo.
              await report
            } finally {
              if (this.liveSession) this.liveSession.sealingReport = undefined
            }
          }
          this.notifyBackgroundWorkIfChanged()
          if (this.tryCommitHandoff()) break
          if (this.parkIdleRequested && this.canParkLiveSessionIdle()) break
        }
      } catch {
        // Converge bounded Stop control ACKs before deciding whether reader teardown represents a
        // confirmed foreground/wake interrupt or an unconfirmed failure.
        await this.settleStopReceipts()
        // L1: Exit code 0/1 (signal=null) after confirmed interrupt + matched interrupted result
        // (or confirmed wake interrupt that finished draining via wake result) + stdin close is
        // normal settlement. A completed root exiting nonzero without EOF stays unknown.
        this.interruptedReaderClosed = isClaudeInterruptedReaderClosed({
          readingNative,
          terminalOutcome: this.terminalOutcome,
          interruptRequested: this.interruptRequested,
          interruptConfirmed: this.interruptConfirmed,
          wakeInterruptRequested: this.wakeInterruptRequested,
          wakeInterruptConfirmed: this.wakeInterruptConfirmed,
          postTerminalPhase: this.postTerminalPhase,
          actorExited: this.actorExited,
          actorExitSignal: this.actorExitSignal,
          actorExitCode: this.actorExitCode,
          rootObservationUnknown: this.rootObservationUnknown,
          wakeToolOverflow: this.wakeToolOverflow,
          unfinishedSteering: this.request.unfinishedSteering(),
          nativeWorkPending: this.nativeWork.pending,
          outstandingToolCount: this.projector.outstandingToolCount,
          permissionWaiting: this.permissionWait.waiting,
        })
        const confirmedZeroInputRejection =
          (this.permissionRefused || this.request.nativeNotStarted) &&
          !this.request.deliveryAttempted &&
          !this.turnStarted &&
          !this.observedBackgroundActivity &&
          !this.nativeWork.pending &&
          this.projector.outstandingToolCount === 0 &&
          !this.permissionWait.waiting
        if (confirmedZeroInputRejection) {
          this.iteratorDone = true
          effectsKnown = true
        } else if (!this.interruptedReaderClosed) {
          nativeEffectsUncertain(this.input, 'Native background completion could not be confirmed.')
          if (!this.terminalKnown && !this.permissionRefused && !this.request.nativeNotStarted)
            this.recordEvidence({
              kind: 'no_evidence',
              reason: 'The native stream ended without a matching terminal receipt.',
            })
          this.reportUnknown(true)
        }
      } finally {
        this.drainWakeCallback = undefined
        if (successor) {
          try {
            await this.settlePersistentTurnForHandoff()
            if (this.handoffResult) {
              successor.handoff = this.handoffResult
              successor.result.resolve()
            } else successor.result.reject(new Error('Claude successor transfer was lost.'))
          } catch (error) {
            successor.result.reject(error)
          }
        } else if (this.handoffRequest?.committed) {
          await this.settlePersistentTurnForHandoff()
        } else if (this.parkIdleRequested && this.canParkLiveSessionIdle() && !this.iteratorDone) {
          await this.settlePersistentTurnToIdle()
        } else {
          this.liveSession?.successor?.result.reject(
            new Error('Claude closed before successor transfer.'),
          )
          this.cancelWakeTimers()
          this.closeInput('eof')
          this.liveSession?.inbox.close()
          this.detachAbortListener()
          this.readerSettled = true
          this.readerEof = effectsKnown
          await this.releaseExitedQuery()
        }
      }
    })()
    this.drainTask = drain
    this.runtime.backgroundDrains.add(drain)
    void drain.finally(() => this.runtime.backgroundDrains.delete(drain)).catch(() => undefined)
    return drain
  }

  private bindLiveExitListener(live: ClaudeLiveSession): void {
    this.liveExitUnsubscribe?.()
    this.liveExitUnsubscribe = live.addExitListener((code, sig) => {
      if (this.liveSession !== live) return
      this.actorExitCode = code
      this.actorExitSignal = sig
      this.actorExited = true
      live.successor?.controller.abort()
      live.successor?.result.reject(new Error('Claude exited during successor delivery.'))
      if (this.observedBackgroundActivity || this.wakeRound > 0) {
        this.logWakeStage('actor_close', 'close')
      }
      for (const wake of this.actorExitWaiters) wake()
      this.actorExitWaiters.clear()
      void this.releaseExitedQuery()
    })
  }

  private registerBackgroundRun(): void {
    this.runtime.backgroundRuns.set(this.input.runId, {
      observation: this.observation,
      isWakeRunning: () => this.isWakeRunning(),
      isPostTerminalDraining: () => this.isPostTerminalDraining(),
      isDetached: () => this.foregroundReleased,
      sourceGrant: this.sourceGrant,
      sourceReader: this.sourceReader,
      executorId: this.nativeExecutorId,
      steer: (req, sig) => this.request.steer(req, sig),
      work: () => this.backgroundWork(),
      projectedWork: () => this.projectedBackgroundWork(),
      backgroundStartedAt: () => this.nativeWork.backgroundStartedAt,
      stopWork: (sig) => this.stopBackgroundWork(sig),
    })
  }

  private async *consumeForegroundStream(): AsyncGenerator<NormalizedAgentEvent, void, void> {
    const iterator = this.iterator
    if (!iterator) return
    while (true) {
      const readPromise = this.pendingRead ?? iterator.next()
      this.pendingRead = readPromise
      const readWait = nextWithCancellation(this.signal, readPromise)
      if (this.promptFailure) void readWait.catch(() => undefined)
      const nextPromise = this.promptFailure
        ? Promise.race([readWait, this.promptFailure.promise])
        : readWait
      // oxlint-disable-next-line no-await-in-loop
      const next = await nextPromise
      this.pendingRead = undefined
      if (next.done) {
        // oxlint-disable-next-line no-await-in-loop -- Native EOF must include the one bounded Stop receipt before settling queued inputs.
        await this.interruptTask
        for (const event of this.projector.flushDeferredOnEof()) {
          if (event.type === 'turn.completed') {
            // oxlint-disable-next-line no-await-in-loop -- Flush staged delegation commits before settling the root turn.
            await this.planCapture.flushPendingDelegationCommits()
          }
          yield event
        }
        this.iteratorDone = true
        break
      }
      for (const event of this.projector.projectMessage(next.value)) {
        if (event.type === 'turn.completed') {
          // oxlint-disable-next-line no-await-in-loop -- Flush staged delegation commits before settling the root turn.
          await this.planCapture.flushPendingDelegationCommits()
        }
        yield event
      }
      if (this.terminalKnown) {
        break
      }
    }
  }

  private async *runReusedLiveSession(
    live: ClaudeLiveSession,
    targetSignature: ClaudeSessionReuseSignature,
    modelToUpdate: string | undefined,
  ): AsyncGenerator<NormalizedAgentEvent, void, void> {
    const activeQuery = live.query
    const activeIterator = live.iterator
    if (!activeQuery || !activeIterator || live.isClosed) {
      throw new AgentExecutionError(
        'transient_transport',
        'Persistent Claude session closed before reuse.',
        true,
      )
    }
    this.liveSession = live
    this.session = activeQuery
    this.iterator = activeIterator
    this.nativeActor = live.child
    this.actorObserved = live.actorObserved
    this.actorExited = live.actorExited
    this.actorExitCode = live.actorExitCode
    this.actorExitSignal = live.actorExitSignal
    this.request.nativeQueueCancellationSupported = live.nativeQueueCancellationSupported
    this.bindLiveExitListener(live)
    const inheritedRead = this.liveHandoffPendingRead
    this.liveHandoffPendingRead = undefined
    this.pendingRead = live.attachOwner(this.request.buildLiveSessionOwner()) ?? inheritedRead
    this.registerBackgroundRun()
    this.kernel.bindExecutor(this.nativeExecutorId)
    if (modelToUpdate) {
      live.signature = targetSignature
    }
    const promptFailure = Promise.withResolvers<never>()
    void promptFailure.promise.catch(() => undefined)
    this.promptFailure = promptFailure
    if (this.input.consumedSuccessor) {
      const successor = live.successor!
      this.kernel.markReadyToDispatch(this.resolvedSessionId)
      this.kernel.recordDispatch('accepted', this.resolvedSessionId, this.nativeExecutorId)
      this.currentRequestMatched = true
      if (
        !live.inbox.attachTurn(this.request.steeringMessages(), (error) =>
          promptFailure.reject(error),
        )
      )
        throw new Error('Claude successor inbox closed.')
      if (successor.stopRequested) {
        try {
          successor.request.stopAfterAttach()
          if (!this.signal.aborted) throw new Error('Successor Stop was not acknowledged.')
        } catch (error) {
          void live.close()
          throw error
        }
      }
      live.successor = undefined
      successor.ready.resolve(!successor.stopRequested)
      yield this.request.startEvent()
      yield* this.consumeForegroundStream()
      return
    }
    if (!this.request.defersStart) yield this.request.startEvent()
    yield* this.request.finishStartup({
      activeSession: activeQuery,
      reused: true,
      live,
      onPromptError: (error) => promptFailure.reject(error),
    })
    if (this.nativeWork.activeTaskCount > 0) this.notifyBackgroundWorkIfChanged()
    yield* this.consumeForegroundStream()
  }

  // A legacy Hook refusal can retry once only before native dispatch.
  private async *runSessionAttempt(
    attempt: 0 | 1,
    persistentSignature?: ClaudeSessionReuseSignature,
  ): AsyncGenerator<NormalizedAgentEvent, boolean, void> {
    // Load the SDK and its synchronous MCP factory before acquiring a live session.
    const [sdk, { createClaudeTurnMcpServer }] = await Promise.all([
      loadClaudeSdk(),
      import('./turn-mcp-server'),
    ])
    if (this.runtime.disposed)
      throw new AgentExecutionError('agent_process_crash', 'Claude Code is shutting down.', false)
    this.abortController.signal.throwIfAborted()
    const attemptedHookBlock = this.request.usesHookOnFailureBlock()
    const attemptAbort = new AbortController()
    const forwardAbort = (): void => {
      if (!attemptAbort.signal.aborted) attemptAbort.abort(this.abortController.signal.reason)
    }
    if (this.abortController.signal.aborted) {
      forwardAbort()
    } else {
      this.abortController.signal.addEventListener('abort', forwardAbort, { once: true })
    }
    const removeForwardAbort = this.sessionScope.add(`attempt_abort:${attempt}`, () => {
      this.abortController.signal.removeEventListener('abort', forwardAbort)
      if (!attemptAbort.signal.aborted) attemptAbort.abort()
    })
    let removeActiveSession: (() => void) | undefined
    let retryingHookCompatibility = false
    const actorClose = Promise.withResolvers<void>()
    let live: ClaudeLiveSession | undefined
    if (persistentSignature) {
      while (this.runtime.activeSessions.size >= MAX_NATIVE_CLAUDE_QUERIES) {
        // oxlint-disable-next-line no-await-in-loop -- Evict oldest idle persistent session to honor the shared slot budget.
        if (!(await this.runtime.evictOldestIdleLiveSession())) break
      }
      live = new ClaudeLiveSession(
        persistentSignature,
        (closed, closedQuery) => {
          if (this.runtime.liveSessions.get(closed.key) === closed) {
            this.runtime.liveSessions.delete(closed.key)
          }
          if (closedQuery) {
            this.runtime.activeSessions.delete(closedQuery)
          }
        },
        undefined,
        this.nativeExecutorId,
      )
      this.liveSession = live
      this.runtime.liveSessions.set(live.key, live)
      this.bindLiveExitListener(live)
      void live.attachOwner(this.request.buildLiveSessionOwner())
    }
    if (live) {
      const promptFailure = Promise.withResolvers<never>()
      void promptFailure.promise.catch(() => undefined)
      this.promptFailure = promptFailure
      live.inbox.attachTurn(
        this.request.createRootPromptStream(attemptAbort.signal, () => retryingHookCompatibility),
        (error) => promptFailure.reject(error),
      )
    }
    const peerServer = this.request.createPeerServer(createClaudeTurnMcpServer, live)
    try {
      this.session = (this.runtime.dependencies ?? sdk).query({
        prompt: live
          ? live.inbox.messages
          : this.request.createRootPromptStream(
              attemptAbort.signal,
              () => retryingHookCompatibility,
            ),
        options: {
          abortController: live ? live.abortController : attemptAbort,
          cwd: this.input.cwd,
          ...(this.chromeProcessEnv ? { env: this.chromeProcessEnv } : {}),
          pathToClaudeCodeExecutable: this.runtime.executablePath,
          spawnClaudeCodeProcess: (options) => {
            const child = (this.runtime.dependencies?.spawn ?? spawn)(
              options.command,
              options.args,
              {
                cwd: options.cwd,
                env: options.env,
                signal: options.signal,
                stdio: ['pipe', 'pipe', 'pipe'],
                windowsHide: true,
                shell: false,
              },
            )
            this.nativeActor = child
            drainStderr(child)
            this.actorObserved = true
            if (live) {
              live.child = child
              live.actorObserved = true
              child.once('close', (code, sig) => {
                actorClose.resolve()
                live.markActorExit(code, sig)
              })
            } else {
              this.runtime.coldExits.add(actorClose.promise)
              child.once('close', (code, sig) => {
                this.runtime.coldExits.delete(actorClose.promise)
                actorClose.resolve()
                if (this.nativeActor !== child) return
                this.actorExitCode = code
                this.actorExitSignal = sig
                this.actorExited = true
                if (this.observedBackgroundActivity || this.wakeRound > 0) {
                  this.logWakeStage('actor_close', 'close')
                }
                for (const wake of this.actorExitWaiters) wake()
                this.actorExitWaiters.clear()
                void this.releaseExitedQuery()
              })
            }
            return child
          },
          ...this.request.queryOptions(live, peerServer),
        },
      })
      const createdSession = this.session
      this.runtime.activeSessions.add(createdSession)
      if (live) {
        live.query = createdSession
        live.iterator = createdSession[Symbol.asyncIterator]()
        this.iterator = live.iterator
      } else {
        removeActiveSession = this.sessionScope.add(`active_session:${attempt}`, () => {
          this.runtime.activeSessions.delete(createdSession)
        })
        this.iterator = createdSession[Symbol.asyncIterator]()
      }
      this.registerBackgroundRun()
      yield* this.request.finishStartup({
        activeSession: createdSession,
        reused: false,
        live,
        attemptedHookBlock,
      })
      yield* this.consumeForegroundStream()
      return false
    } catch (error) {
      if (
        attemptedHookBlock &&
        attempt === 0 &&
        !this.turnStarted &&
        !this.terminalKnown &&
        !this.signal.aborted &&
        !this.runtime.disposed &&
        isClaudeHookOnFailureUnsupportedError(error)
      ) {
        retryingHookCompatibility = true
        this.runtime.hookOnFailureSupported = false
        const failedSession = this.session
        const failedLive = this.liveSession
        const hadActor = this.actorObserved
        const actorWasExited = this.actorExited
        this.liveExitUnsubscribe?.()
        this.liveExitUnsubscribe = undefined
        this.session = undefined
        this.liveSession = undefined
        this.iterator = undefined
        this.pendingRead = undefined
        this.iteratorDone = false
        this.nativeActor = undefined
        this.actorObserved = false
        this.actorExited = false
        this.actorExitCode = null
        this.actorExitSignal = null
        this.request.resetRejectedAttempt()
        removeActiveSession?.()
        removeForwardAbort()
        this.abortController.signal.removeEventListener('abort', forwardAbort)
        if (!attemptAbort.signal.aborted) attemptAbort.abort()
        if (failedLive) {
          await failedLive.close()
        } else if (failedSession) {
          this.runtime.activeSessions.delete(failedSession)
          failedSession.close()
        }
        if (hadActor && !actorWasExited) {
          await withDeadline(
            actorClose.promise,
            Math.max(1, Math.min(NATIVE_INTERRUPT_TIMEOUT_MS, this.startupDeadline - Date.now())),
            this.signal,
          ).catch(() => undefined)
        }
        if (this.policy.requireBlockingReadOnlyHook) this.refuseUnprotectedTurn()
        return true
      }
      throw error
    }
  }

  private refuseUnprotectedTurn(): never {
    this.request.nativeNotStarted = true
    this.kernel.recordDispatch('rejected', this.resolvedSessionId, this.nativeExecutorId)
    throw new AgentExecutionError(
      'runtime_incompatible',
      'Claude cannot enforce this read-only turn.',
      false,
    )
  }

  async *run(): AsyncIterable<NormalizedAgentEvent> {
    this.signal.addEventListener('abort', this.onAbort, { once: true })
    this.removeAbortListener = this.sessionScope.add('abort_listener', () => {
      this.signal.removeEventListener('abort', this.onAbort)
    })

    try {
      if (this.policy.requireBlockingReadOnlyHook && !this.request.usesHookOnFailureBlock())
        this.refuseUnprotectedTurn()
      this.planCapture.initializeMetadataBudget()

      if (this.input.consumedSuccessor) {
        const live = [...this.runtime.liveSessions.values()].find(
          (item) => item.successor?.request.runId === this.input.runId,
        )
        const pending = live?.successor
        if (
          !live ||
          !pending?.handoff ||
          live.isClosed ||
          live.executorId !== this.input.expectedBackgroundHandoff?.executorId
        )
          throw new Error('The consumed Claude successor lost its original Query.')
        this.nativeExecutorId = live.executorId
        this.nativeWork.importHandoffState(pending.handoff.workState)
        this.inheritedBackground = true
        this.observedBackgroundActivity = true
        this.liveHandoffPendingRead = pending.handoff.pendingRead
        this.request.deliveryAttempted = true
        yield* this.runReusedLiveSession(live, live.signature, undefined)
        return
      }
      if (
        (this.policy.strictFrozenReadOnly || this.policy.nativePlanning) &&
        hasClaudeNativeSkill(this.input.promptEnvelope.skillInvocation)
      ) {
        this.request.nativeNotStarted = true
        this.kernel.recordDispatch('rejected', this.resolvedSessionId, this.nativeExecutorId)
        throw new AgentExecutionError('permission_blocked', CLAUDE_FROZEN_SKILL_MESSAGE, false)
      }
      const selection = await acquireClaudeLiveSession({
        liveSessions: this.runtime.liveSessions,
        input: this.input,
        policy: this.policy,
        resolvedSessionId: this.resolvedSessionId,
        startupDeadline: this.startupDeadline,
        signal: this.signal,
        isDisposed: () => this.runtime.disposed,
        verifyHandoff: (query, catalogVersion) =>
          this.request.verifySelectedSkills(query, catalogVersion),
      })
      this.chromeProcessEnv = selection.chromeProcessEnv
      const { reuseLive, reuseModelUpdate, persistentSignature, handoff } = selection
      if (!reuseLive && (this.signal.aborted || this.runtime.disposed))
        throw new AgentExecutionError('user_stopped', 'Claude turn was cancelled.', false)
      if (handoff) {
        this.inheritedBackground = true
        this.nativeWork.importHandoffState(handoff.workState)
        this.observedBackgroundActivity = true
        this.liveHandoffPendingRead = handoff.pendingRead
      }
      if (reuseLive) this.nativeExecutorId = reuseLive.executorId
      this.runtime.latestExecutorId = this.nativeExecutorId
      if (!reuseLive) this.kernel.bindExecutor(this.nativeExecutorId)
      if (!reuseLive && !this.request.defersStart) {
        yield this.request.startEvent()
      }
      if (reuseLive && persistentSignature)
        yield* this.runReusedLiveSession(reuseLive, persistentSignature, reuseModelUpdate)
      else if (yield* this.runSessionAttempt(0, persistentSignature))
        yield* this.runSessionAttempt(1, persistentSignature)
      if (this.terminalKnown) {
        const stopAbort = readRunStopAbortReason(this.signal)
        if (isRequestedStop(stopAbort) && this.request.deliveryAttempted)
          await this.awaitUserStopSettlement(stopAbort)
        return
      }
      throw new AgentExecutionError(
        this.turnStarted ? 'unknown_delivery' : 'agent_process_crash',
        this.turnStarted
          ? 'Claude Code started the Turn, but Pact could not confirm its final state.'
          : 'Claude Code exited before completing the Run.',
        !this.turnStarted,
      )
    } catch (error) {
      if (this.inheritedBackground && !this.request.deliveryAttempted) {
        // Cancelling an unread root cannot cancel the previously accepted native tasks.
        this.request.nativeNotStarted = true
        this.request.closeInput()
        if (!this.request.inputWithheldError)
          this.kernel.recordDispatch('rejected', this.resolvedSessionId, this.nativeExecutorId)
        if (isRequestedStop(readRunStopAbortReason(this.signal))) return
        throw error
      }
      if (this.request.inputWithheldError) throw this.request.inputWithheldError
      const handoffUnavailable = error instanceof ClaudeHandoffUnavailableError
      if (
        (handoffUnavailable ||
          error instanceof NativeInputWithheldError ||
          (error instanceof AgentExecutionError &&
            error.kind === 'user_stopped' &&
            (this.signal.aborted || this.runtime.disposed))) &&
        !this.request.deliveryAttempted &&
        !this.session
      ) {
        this.request.nativeNotStarted = true
        if (!handoffUnavailable || !this.input.expectedBackgroundHandoff)
          this.kernel.recordDispatch('rejected', this.resolvedSessionId, this.nativeExecutorId)
        throw error
      }
      const failure = classifyAgentError(error)
      if (error instanceof PermissionModeRejectedError && !this.request.deliveryAttempted) {
        this.permissionRefused = true
        this.kernel.recordDispatch('rejected', this.resolvedSessionId, this.nativeExecutorId)
        if (
          this.policy.effectivePermissionMode === 'full' ||
          this.policy.effectivePermissionMode === 'native'
        ) {
          this.request.nativeNotStarted = true
          this.request.cancelStartup(true)
          if (this.liveSession) void this.liveSession.close()
          else this.session?.close()
        }
      }
      if (
        !this.request.deliveryAttempted &&
        !this.turnStarted &&
        this.input.nativeSessionId &&
        isExactClaudeMissingSessionError(error, this.input.nativeSessionId)
      ) {
        this.request.nativeNotStarted = true
        this.kernel.recordDispatch('rejected', this.resolvedSessionId, this.nativeExecutorId)
        this.recordEvidence({ kind: 'missing', source: 'native_error' })
        throw new AgentExecutionError(
          'context_resume_failed',
          'Claude Code explicitly rejected the missing Native Session before this Turn started.',
          false,
        )
      }
      const stopAbort = readRunStopAbortReason(this.signal)
      const isUserStopCancelError = isRequestedStopCancellationError(error, this.signal)
      if (
        isRequestedStop(stopAbort) &&
        isUserStopCancelError &&
        !this.permissionRefused &&
        !this.projectionFailure
      ) {
        if (!this.request.deliveryAttempted) {
          this.request.nativeNotStarted = true
          this.kernel.recordDispatch('rejected', this.resolvedSessionId, this.nativeExecutorId)
          this.closeInput()
          if (this.liveSession && !this.liveSession.isClosed) void this.liveSession.close()
          if (this.actorObserved && !this.actorExited) {
            this.abortController.abort()
            if (!(await this.waitForActorExit(stopAbort))) {
              this.reportUnknown(true)
              throw new AgentExecutionError(
                'unknown_delivery',
                'Claude Code did not exit before the Stop deadline.',
                false,
              )
            }
          }
          return
        }
        if (await this.awaitUserStopSettlement(stopAbort)) return
      }
      if (!this.terminalKnown && !this.permissionRefused && !this.request.nativeNotStarted)
        this.recordEvidence({
          kind: 'no_evidence',
          reason: 'The native stream ended without a matching terminal receipt.',
        })
      if (
        this.request.deliveryAttempted &&
        !this.terminalKnown &&
        ['transient_transport', 'agent_process_crash', 'protocol_error'].includes(failure.kind)
      ) {
        throw new AgentExecutionError(
          'unknown_delivery',
          'Claude Code may have received the Turn, but Pact could not confirm its final state.',
          false,
        )
      }
      throw failure
    } finally {
      if (
        this.inheritedBackground &&
        !this.request.deliveryAttempted &&
        !this.request.nativeNotStarted
      ) {
        this.request.nativeNotStarted = true
        this.request.closeInput()
        try {
          this.kernel.recordDispatch('rejected', this.resolvedSessionId, this.nativeExecutorId)
        } catch {
          // Preserve inherited background draining even if kernel already transitioned.
        }
      }
      if (this.liveHandoffPendingRead) {
        this.pendingRead ??= this.liveHandoffPendingRead
        this.liveHandoffPendingRead = undefined
      }
      this.request.cancelStartup(true)
      if (!this.shouldKeepInputOpenPostTerminal()) this.closeInput()
      this.foregroundReleased = true
      this.sessionControlAbort.abort()
      this.planCapture.clearAdmittedSessionControlCalls()
      const emptyRejectedOwner =
        this.request.nativeNotStarted &&
        !this.request.inputWithheldError &&
        !this.observedBackgroundActivity &&
        !this.permissionWait.waiting &&
        !(this.actorObserved && !this.actorExited)
      const canParkDirectly =
        this.canParkLiveSessionIdle() &&
        !this.nativeWork.active &&
        this.wakeState === 'idle' &&
        (this.postTerminalPhase === 'foreground' ||
          (this.postTerminalPhase === 'draining' && this.parkIdleRequested))
      if (canParkDirectly) {
        await this.settlePersistentTurnToIdle()
      } else if (this.session && this.iterator && !this.iteratorDone && !emptyRejectedOwner) {
        if (this.terminalKnown && this.postTerminalPhase === 'foreground') {
          this.postTerminalPhase = 'draining'
        }
        void this.startDrain(this.iterator)
      } else {
        this.cancelWakeTimers('wake')
        this.detachAbortListener()
        if (!this.session || !this.iterator || this.iteratorDone || emptyRejectedOwner) {
          this.readerSettled = true
          this.readerEof = this.iteratorDone || emptyRejectedOwner
          await this.releaseExitedQuery()
        }
        if (!this.transportReleased) this.reportUnknown(false)
      }
    }
  }
}
