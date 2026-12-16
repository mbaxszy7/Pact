import type {
  HookCallbackMatcher,
  HookEvent,
  query,
  SDKMessage,
  SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk'

import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'

import type { AgentRunInput, AgentSteerInput, AgentSteerResult } from '@pact/agent-runtime'
import type { NormalizedAgentEvent, RunEffectiveExecutionSettings } from '@pact/contracts'
import type { DiagnosticEvent } from '@pact/contracts/diagnostics'

import {
  awaitWithinStopBudget,
  readRunStopAbortReason,
  remainingStopBudgetMs,
  RunLifecycleKernel,
  type RunStopAbortReason,
  validateSourceGrant,
} from '@pact/agent-runtime'
import { PACT_MCP_SERVER_NAMES } from '@pact/contracts'

import {
  AgentExecutionError,
  ClaudeHandoffUnavailableError,
  classifyAgentError,
  isUserStopCancellationError,
  NativeCapacityError,
  NativeInputWithheldError,
  PermissionModeRejectedError,
} from '../agent-execution-error'
import { ClaudeAnswerAssembler } from '../claude-answer-assembler'
import { nativeEffectsUncertain, nativeFileChangesSettled } from '../native-file-changes'
import { NativePermissionWait } from '../native-permission-wait'
import { nativeSkillCatalog } from '../native-skill-catalog'
import { NativeWorkingMemory, type NativeMemoryReservation } from '../native-working-memory'
import { TurnResourceScope } from '../turn-resource-scope'
import {
  acquireClaudeLiveSession,
  awaitDrainOrAbort,
  ClaudeLiveSession,
  waitForDrainFrameOrWake,
  wrapClaudeLiveSessionHooks,
  type ClaudeBackgroundHandoff,
  type ClaudeLiveSessionOwner,
  type ClaudeSessionReuseSignature,
} from './live-session'
import { ClaudeMessageProjector } from './message-projector'
import {
  assertClaudeWorkflowAuthorization,
  bindClaudeSteeringReservation,
  buildClaudeAllowedToolsOption,
  buildClaudeSystemPromptOption,
  buildClaudeToolPermissionOptions,
  claudeTurnInstructions,
  configureFastMode,
  confirmAutoMode,
  confirmNativeExecutionMode,
  drainStderr,
  elicitationHandler,
  isClaudeHookOnFailureUnsupportedError,
  nextWithCancellation,
  permissionHandler,
  promptMessages,
  readClaudeAppliedSettings,
  resolveClaudeTurnPolicy,
  runSettingsOptions,
  settleClaudeSteeringFailure,
  validateClaudeSteeringAdmission,
  verifyClaudeSteeringSkills,
  withDeadline,
  type ClaudeTurnPolicy,
} from './permissions-and-settings'
import { ClaudePlanCaptureCoordinator } from './plan-capture-coordinator'
import { createClaudeTurnMcpServer } from './turn-mcp-server'
import {
  CLAUDE_WAKE_LEASE_MS,
  ClaudeNativeWork,
  FAST_MODE_CHECK_TIMEOUT_MS,
  interruptClaudeQueryWithSteeringSweep,
  isClaudeInterruptedReaderClosed,
  waitForClaudeActorExit,
  isClaudeWorkConfirmedOnExit,
  isExactClaudeMissingSessionError,
  issueClaudeBackgroundStopRequests,
  MAX_NATIVE_CLAUDE_QUERIES,
  MAX_STEERING_INPUTS,
  NATIVE_INTERRUPT_TIMEOUT_MS,
  recordClaudeWakeDiagnostic,
  RUN_STARTUP_TIMEOUT_MS,
  type ClaudeAdapterRuntime,
  type ClaudeNativeWorkObservation,
  type ClaudePostTerminalPhase,
  type ClaudeRecordableEvidence,
  type ClaudeSteeringInput,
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
  private readonly startupDeadline = Date.now() + RUN_STARTUP_TIMEOUT_MS
  private nativeExecutorId: string = randomUUID()
  private readonly resolvedSessionId: string
  private readonly policy: ClaudeTurnPolicy
  private liveSession: ClaudeLiveSession | undefined
  private chromeProcessEnv: NodeJS.ProcessEnv | undefined
  private sdkHooksCache: Partial<Record<HookEvent, HookCallbackMatcher[]>> | undefined
  private readonly sourceReader: NonNullable<
    NonNullable<AgentRunInput['host']>['workflow']
  >['sourceReader']
  private readonly hasSourceReader: boolean
  private readonly sourceGrant: { runId: string; grant: string; active: boolean } | undefined

  private readonly sessionScope = new TurnResourceScope()
  private readonly abortController = new AbortController()
  private readonly observation = new AbortController()
  private readonly backgroundPermissionAbort = new AbortController()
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
  private drainTask: Promise<void> | undefined
  private parkIdleRequested = false
  private handoffRequested = false
  private handoffCallerSignal: AbortSignal | undefined
  private handoffResult: ClaudeBackgroundHandoff | undefined
  private drainWakeCallback: (() => void) | undefined
  private liveExitUnsubscribe: (() => void) | undefined
  private liveHandoffPendingRead: Promise<IteratorResult<SDKMessage>> | undefined

  private session: ReturnType<typeof query> | undefined
  private iterator: AsyncIterator<SDKMessage> | undefined
  private nativeActor: ChildProcess | undefined
  private sessionStarted = false
  private permissionRefused = false
  private turnStarted = false
  private terminalKnown = false
  private terminalOutcome: 'completed' | 'failed' | 'interrupted' | undefined
  private currentRequestMatched = false
  private foregroundReleased = false
  private readonly sessionControlAbort = new AbortController()
  private nativeNotStarted = false
  private inputWithheldError: NativeInputWithheldError | undefined
  private observedBackgroundActivity = false
  private pendingRead: Promise<IteratorResult<SDKMessage>> | undefined
  private iteratorDone = false
  private interruptedReaderClosed = false
  private unknownReported = false
  private rootObservationUnknown = false
  private deliveryAttempted = false
  private interruptRequested = false
  private wakeInterruptRequested = false
  private wakeInterruptConfirmed = false
  private backgroundStopRequested = false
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
  private nativeQueueCancellationSupported = false
  private skillCatalogChangedDuringRun = false
  private speedDetail: string | undefined
  private projectionFailure: AgentExecutionError | undefined

  private inputReservation: NativeMemoryReservation | undefined
  private removeAbortListener: (() => void) | undefined

  private inputOpen = true
  private pendingInput: ClaudeSteeringInput | undefined
  private wakeInput: (() => void) | undefined
  private readonly steeredInputs = new Map<string, ClaudeSteeringInput>()
  private interruptTask: Promise<void> | undefined
  private releaseExitedTask: Promise<void> | undefined

  private readonly speedInput: PromiseWithResolvers<boolean> | undefined
  private readonly recoveryInput: PromiseWithResolvers<boolean> | undefined
  private readonly skillInput: PromiseWithResolvers<boolean> | undefined
  private confirmPermissionInput: ((confirmed: boolean) => void) | undefined
  private readonly permissionInput: Promise<boolean> | undefined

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

    this.speedInput = input.speed === 'fast' ? Promise.withResolvers<boolean>() : undefined
    this.recoveryInput = input.host?.recovery ? Promise.withResolvers<boolean>() : undefined
    this.skillInput = input.promptEnvelope.skillInvocation
      ? Promise.withResolvers<boolean>()
      : undefined
    this.permissionInput =
      this.policy.nativePlanning ||
      this.policy.effectivePermissionMode === 'auto' ||
      (this.policy.workflow && this.policy.effectivePermissionMode === 'native')
        ? new Promise<boolean>((resolve) => {
            this.confirmPermissionInput = resolve
          })
        : undefined

    this.kernel = new RunLifecycleKernel({
      agentId: 'claude',
      runId: input.runId,
      sessionId: input.sessionId,
      nativeGeneration: input.nativeGeneration ?? input.runId,
      callbacks: {
        onExecutorBound: (executorId) => input.host?.lifecycle?.recordExecutor?.(executorId),
        onDispatchPhase: (phase, nativeSessionId, executorId) =>
          input.host?.lifecycle?.recordDispatch?.(phase, nativeSessionId, executorId),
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
      steeredInputs: this.steeredInputs,
      ...this.policy,
      isSessionStarted: () => this.sessionStarted,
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
      isTerminalKnown: () => this.terminalKnown,
      getTerminalOutcome: () => this.terminalOutcome,
      isCurrentRequestMatched: () => this.currentRequestMatched,
      setCurrentRequestMatched: (matched) => {
        this.currentRequestMatched = matched
      },
      isForegroundReleased: () => this.foregroundReleased,
      isInterruptRequested: () => this.interruptRequested,
      isWakeInterruptRequested: () => this.wakeInterruptRequested,
      getProjectionFailure: () => this.projectionFailure,
      getSpeedDetail: () => this.speedDetail,
      backgroundWork: () => this.backgroundWork(),
      unfinishedSteering: () => this.unfinishedSteering(),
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
        this.planCapture.clearPendingWakeDelegations()
        this.nativeWork.clearWakeCandidate()
        if (this.postTerminalPhase === 'awaiting_wake') {
          this.enterDraining('abort')
        } else if (this.wakeState !== 'idle' || this.postTerminalPhase === 'wake_running') {
          this.reportUnknown(true)
          this.enterDraining('abort')
        }
      },
      recordEvidence: (fact) => this.recordEvidence(fact),
      onNativeQueueCancellationSupported: (supported) => {
        this.nativeQueueCancellationSupported = supported
        if (this.liveSession) this.liveSession.nativeQueueCancellationSupported = supported
      },
      onSkillCatalogChanged: () => {
        this.skillCatalogChangedDuringRun = true
        this.runtime.skillCatalogChanged?.()
      },
      onSteeredInputConsumed: (entry) => {
        entry.request.recordConsumption(entry.request.inputId)
        this.liveSession?.acknowledgeRoster(entry.request.inputId)
        entry.consumed = true
        if (this.pendingInput === entry) this.pendingInput = undefined
        this.wakeInput?.()
        this.wakeInput = undefined
      },
    })

    runtime.latestExecutorId = this.nativeExecutorId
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
    this.skillInput?.resolve(false)
    this.speedInput?.resolve(false)
    this.confirmPermissionInput?.(false)
    if (!this.shouldKeepInputOpenPostTerminal()) this.closeInput()
    const activeSession = this.session
    if (!activeSession || !this.deliveryAttempted || this.interruptRequested || this.terminalKnown)
      return
    this.interruptRequested = true
    const interruptTimeoutMs =
      stopAbort?.reason === 'user_stop'
        ? Math.max(1, Math.min(remainingStopBudgetMs(stopAbort), 10_000))
        : NATIVE_INTERRUPT_TIMEOUT_MS
    // Stop cancels the foreground/permission wait while this independent SDK
    // lifetime remains open to receive the real matching termination receipt.
    this.interruptTask = withDeadline(
      interruptClaudeQueryWithSteeringSweep({
        activeSession,
        hasUnfinishedSteering: () => this.unfinishedSteering(),
        steeredInputs: this.steeredInputs.values(),
        onInterruptConfirmed: () => {
          this.interruptConfirmed = true
        },
        onUnknown: () => this.reportUnknown(),
      }),
      interruptTimeoutMs,
      this.abortController.signal,
    ).catch(() => {
      if (!this.terminalKnown && stopAbort?.reason !== 'user_stop') {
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
      inputOpen: this.inputOpen,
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

  private notifyBackgroundWorkIfChanged(): void {
    const next = this.backgroundWork()
    const key = next
      ? `${next}:${next === 'stoppable' && Boolean(this.liveSession?.backgroundHandoffHandler)}`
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
      this.inputOpen &&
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
      !this.unfinishedSteering() &&
      !this.permissionWait.waiting,
    )
  }

  private canParkLiveSessionIdle(): boolean {
    return (
      this.isPersistentDrainEligible() &&
      !this.nativeWork.pending &&
      this.projector.outstandingToolCount === 0
    )
  }

  private canHandOffBackground(): boolean {
    return (
      this.isPersistentDrainEligible() &&
      !this.backgroundStopRequested &&
      !this.nativeWork.isUnconfirmed &&
      this.wakeState === 'idle' &&
      this.postTerminalPhase === 'background_active' &&
      this.nativeWork.activeTaskCount > 0 &&
      !this.nativeWork.hooksRunning
    )
  }

  private syncLiveBackgroundHandoff(): void {
    const live = this.liveSession
    if (!live || live.isClosed || this.transportReleased) return
    live.backgroundHandoffHandler = this.canHandOffBackground()
      ? (callerSignal?: AbortSignal) => this.handOffBackgroundToNextTurn(callerSignal)
      : undefined
  }

  private canCommitHandoff(): boolean {
    if (this.handoffRequested && this.handoffCallerSignal?.aborted) {
      this.handoffRequested = false
      this.handoffCallerSignal = undefined
    }
    return this.handoffRequested && this.canHandOffBackground()
  }

  private async handOffBackgroundToNextTurn(
    callerSignal?: AbortSignal,
  ): Promise<ClaudeBackgroundHandoff | undefined> {
    if (callerSignal?.aborted || !this.canHandOffBackground() || !this.drainTask) return undefined
    this.handoffCallerSignal = callerSignal
    this.handoffRequested = true
    this.wakeDrainLoop()
    await awaitDrainOrAbort(this.drainTask, callerSignal)
    return this.handoffResult
  }

  private wakeDrainLoop(): void {
    const wake = this.drainWakeCallback
    this.drainWakeCallback = undefined
    wake?.()
  }

  private shouldKeepInputOpenPostTerminal(): boolean {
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
    if (this.postTerminalPhase !== 'awaiting_wake' || this.permissionWait.waiting) return
    this.nativeWork.clearWakeCandidate()
    this.logWakeStage('wake_timeout', 'timeout')
    this.enterDraining('timeout')
  }

  private onNativeWorkObserved(
    observation: ClaudeNativeWorkObservation,
    message: SDKMessage,
  ): void {
    this.liveSession?.observeCompaction(message)
    if (!this.terminalKnown || this.transportReleased) return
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
        (this.postTerminalPhase === 'draining' && this.inputOpen)
      ) {
        this.cancelWakeTimers('wake')
        this.postTerminalPhase = 'background_active'
      }
      this.notifyBackgroundWorkIfChanged()
      return
    }
    if (this.wakeState !== 'idle' || this.postTerminalPhase === 'wake_running') {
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
    // In `background_active`, mid-background assistant text without a wake candidate is a
    // progress update rather than a post-empty wake turn; only tool/control/candidate signals start a wake.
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
    const wasWakeRunning = this.wakeState !== 'idle' || this.postTerminalPhase === 'wake_running'
    this.wakeState = 'idle'
    this.cancelWakeTimers('interrupt')
    this.nativeWork.consumeWake()
    if (this.nativeWork.active) {
      this.cancelWakeTimers('wake')
      this.postTerminalPhase = 'background_active'
      this.notifyBackgroundWorkIfChanged()
      return
    }
    this.reconcilePostTerminalEmptyWork(
      'result',
      wasWakeRunning && this.nativeWork.hasWakeCandidate,
    )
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

  private unfinishedSteering(): boolean {
    return [...this.steeredInputs.values()].some((entry) => entry.yielded && !entry.finished)
  }

  private backgroundWork(): 'working' | 'stoppable' | undefined {
    this.syncLiveBackgroundHandoff()
    if (this.actorExited || this.readerSettled || this.transportReleased) {
      return undefined
    }
    if (!this.terminalKnown) {
      if (this.nativeWork.activeTaskCount === 0) return undefined
      return !this.nativeWork.isUnconfirmed &&
        this.inputOpen &&
        this.nativeActor?.stdin?.writable !== false &&
        typeof this.session?.stopTask === 'function'
        ? 'stoppable'
        : 'working'
    }
    const activePhase =
      this.nativeWork.active ||
      this.wakeState !== 'idle' ||
      this.postTerminalPhase === 'awaiting_wake' ||
      this.postTerminalPhase === 'wake_running'
    if (!activePhase) return undefined
    return !this.nativeWork.isUnconfirmed &&
      this.inputOpen &&
      this.nativeActor?.stdin?.writable !== false
      ? 'stoppable'
      : 'working'
  }

  /**
   * Snapshot-scoped Stop modeled on Orca `stopStructuredAgentSessionBackgroundWork`.
   * During an active foreground Turn, stops ONLY live background tasks via `stopTask(taskId)`
   * without interrupting the foreground Turn or closing the persistent session.
   * Post-terminal, stops active tasks + active wake and fail-closes if control ACKs fail/timeout.
   */
  private async stopBackgroundWork(stopSignal: AbortSignal): Promise<void> {
    if (!this.terminalKnown) {
      const queryOwner = this.session
      const tasks = this.nativeWork.activeTaskInstances()
      if (!queryOwner || typeof queryOwner.stopTask !== 'function' || tasks.length === 0) {
        throw new Error('The original Claude background work is no longer available to stop.')
      }
      stopSignal.throwIfAborted()
      const outcomes = await Promise.allSettled(
        tasks.map((task) =>
          withDeadline(queryOwner.stopTask(task.taskId), NATIVE_INTERRUPT_TIMEOUT_MS, stopSignal),
        ),
      )
      const firstRejected = outcomes.find((entry) => entry.status === 'rejected')
      if (firstRejected?.status === 'rejected') {
        throw firstRejected.reason
      }
      this.notifyBackgroundWorkIfChanged()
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
    if (!this.backgroundPermissionAbort.signal.aborted) {
      this.backgroundPermissionAbort.abort()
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

  private rejectUnyieldedPendingSteering(): void {
    if (!this.pendingInput || this.pendingInput.yielded) return
    const entry = this.pendingInput
    this.pendingInput = undefined
    this.steeredInputs.delete(entry.request.inputId)
    try {
      entry.request.recordDispatch('rejected')
    } catch {
      this.reportUnknown()
    }
    entry.result.resolve({
      status: 'rejected',
      reason: 'The message was not delivered before the target execution ended.',
    })
  }

  private closeInput(trigger?: NonNullable<DiagnosticEvent['claudeWake']>['trigger']): void {
    const wasOpen = this.inputOpen
    this.inputOpen = false
    if (wasOpen && this.terminalKnown && (this.observedBackgroundActivity || this.wakeRound > 0)) {
      this.logWakeStage('close_input', trigger)
    }
    this.rejectUnyieldedPendingSteering()
    this.wakeInput?.()
    this.wakeInput = undefined
    if (this.liveSession && !this.canParkLiveSessionIdle()) {
      this.liveSession.inbox.close()
    }
  }

  private finalizeCommonOwnership(closeLive: boolean): void {
    this.wakeState = 'idle'
    this.cancelWakeTimers()
    this.nativeWork.clearWakeCandidate()
    if (!this.backgroundPermissionAbort.signal.aborted) this.backgroundPermissionAbort.abort()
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
      this.cancelWakeTimers()
      this.closeInput('stop')
      this.liveSession?.inbox.close()
      this.detachAbortListener()
      this.readerSettled = true
      this.readerEof = this.iteratorDone
      await this.releaseExitedQuery()
      return
    }
    this.inputOpen = false
    this.rejectUnyieldedPendingSteering()
    this.wakeInput?.()
    this.wakeInput = undefined
    this.detachAbortListener()
    this.finalizeCommonOwnership(false)
    const parkedRead = this.pendingRead
    this.pendingRead = undefined
    live.parkIdle(parkedRead)
    // Yield two microtasks so finite in-memory generators observe EOF and close cleanly before returning.
    await Promise.resolve()
    await Promise.resolve()
    await this.emitEffectsSettlement(true, 'native_observation_released')
  }

  private async settlePersistentTurnForHandoff(): Promise<void> {
    const live = this.liveSession
    if (this.transportReleased || !live || live.isClosed) return
    this.handoffResult = {
      workState: this.nativeWork.exportHandoffState(),
      pendingRead: this.pendingRead,
    }
    this.pendingRead = undefined
    this.inputOpen = false
    this.rejectUnyieldedPendingSteering()
    this.wakeInput?.()
    this.wakeInput = undefined
    this.detachAbortListener()
    this.finalizeCommonOwnership(false)
    live.owner = undefined
    await this.emitEffectsSettlement(true, 'background_handed_off')
  }

  private steerCurrent(request: AgentSteerInput, requestSignal: AbortSignal): boolean {
    return (
      this.inputOpen &&
      !this.runtime.disposed &&
      !this.signal.aborted &&
      !requestSignal.aborted &&
      !this.foregroundReleased &&
      !this.terminalKnown &&
      !this.transportReleased &&
      this.turnStarted &&
      request.runId === this.input.runId &&
      request.nativeSessionId === this.resolvedSessionId &&
      request.nativeTurnId === this.input.runId &&
      request.nativeGeneration === this.input.nativeGeneration &&
      request.bindingGeneration === (this.input.bindingGeneration ?? 1) &&
      request.promptEnvelope.sessionId === this.input.sessionId
    )
  }

  private async steer(
    request: AgentSteerInput,
    requestSignal: AbortSignal,
  ): Promise<AgentSteerResult> {
    if (!this.steerCurrent(request, requestSignal) || !this.session)
      return {
        status: 'rejected',
        reason: 'The target execution is no longer available for steering.',
      }
    const admissionRejection = validateClaudeSteeringAdmission({
      nativeQueueCancellationSupported: this.nativeQueueCancellationSupported,
      session: this.session,
      hasPendingInput: Boolean(this.pendingInput),
      steeredInputsCount: this.steeredInputs.size,
      maxSteeringInputs: MAX_STEERING_INPUTS,
      alreadyTracked: this.steeredInputs.has(request.inputId),
      inputId: request.inputId,
      duty: request.promptEnvelope.collaboration,
      scope: request.promptEnvelope.collaborationAuthorization,
      workflowId: this.policy.workflow?.id,
      runtimeId: this.runtime.id,
      runId: this.input.runId,
    })
    if (admissionRejection) return admissionRejection
    const controller = new AbortController()
    const entry: ClaudeSteeringInput = {
      request,
      signal: AbortSignal.any([this.signal, requestSignal, controller.signal]),
      result: Promise.withResolvers<AgentSteerResult>(),
      started: false,
      yielded: false,
      consumed: false,
      finished: false,
      cancelled: false,
    }
    this.pendingInput = entry
    this.planCapture.invalidateTerminalPlanIntent()
    this.steeredInputs.set(request.inputId, entry)
    this.wakeInput?.()
    this.wakeInput = undefined
    try {
      return await withDeadline(entry.result.promise, 10_000, requestSignal)
    } catch (error) {
      if (entry.yielded)
        throw new AgentExecutionError(
          'unknown_delivery',
          'Claude Code may have received this steering message. Do not resend it automatically.',
          false,
        )
      request.recordDispatch('rejected')
      if (requestSignal.aborted) throw error
      return {
        status: 'rejected',
        reason: 'The steering message was not delivered to Claude Code.',
      }
    } finally {
      controller.abort()
      if (!entry.yielded) {
        if (this.pendingInput === entry) this.pendingInput = undefined
        this.steeredInputs.delete(request.inputId)
        entry.releaseReservation?.()
      }
    }
  }

  private async *steeringMessages(): AsyncIterable<SDKUserMessage> {
    while (true) {
      if (!this.inputOpen) return
      const entry = this.pendingInput
      if (!entry || entry.started) {
        // Exactly one parked producer waiter, woken by admission or close.
        // oxlint-disable-next-line no-await-in-loop
        await new Promise<void>((resolve) => {
          this.wakeInput = resolve
        })
        continue
      }
      entry.started = true
      const envelope = entry.request.promptEnvelope
      try {
        if (envelope.skillInvocation) {
          // oxlint-disable-next-line no-await-in-loop -- Read the same initialized Query's bounded command snapshot before this message can escape.
          await verifyClaudeSteeringSkills({
            skillCatalogChangedDuringRun: this.skillCatalogChangedDuringRun,
            session: this.session,
            cwd: this.input.cwd,
            executablePath: this.runtime.executablePath,
            bindings: envelope.skillInvocation.bindings,
            signal: entry.signal,
          })
        }
        yield* promptMessages(
          { ...this.input, runId: entry.request.inputId, promptEnvelope: envelope },
          this.resolvedSessionId,
          () => {
            if (!this.steerCurrent(entry.request, entry.signal)) return false
            entry.request.recordDispatch('possibly_sent')
            entry.yielded = true
            return true
          },
          undefined,
          entry.signal,
          undefined,
          this.queryMemory,
          (reservation) => bindClaudeSteeringReservation(this.sessionScope, entry, reservation),
          {
            priority: 'next',
            prefix: claudeTurnInstructions(
              envelope.collaboration,
              envelope.collaborationAuthorization,
              this.hasSourceReader,
              this.policy.effectiveReadOnly && this.policy.isLeadRoot,
              this.policy.delegateRoleAllowed,
            ),
          },
          {
            onRosterSent: () => {
              if (
                this.policy.delegateRoleAllowed &&
                envelope.compactRoster === this.input.promptEnvelope.compactRoster
              )
                this.liveSession?.markRosterSent(entry.request.inputId)
            },
            omitCompactRoster: () =>
              !this.policy.delegateRoleAllowed ||
              (this.liveSession?.rosterAccepted === true &&
                envelope.compactRoster === this.input.promptEnvelope.compactRoster),
          },
        )
        entry.result.resolve(
          entry.yielded
            ? { status: 'submitted' }
            : {
                status: 'rejected',
                reason: 'The target execution ended before this input was sent.',
              },
        )
      } catch {
        settleClaudeSteeringFailure(entry)
      }
      if (!entry.yielded) {
        try {
          entry.request.recordDispatch('rejected')
        } catch {
          // A retired foreground cannot turn one refused supplemental input
          // into an exception from the SDK producer and kill its native work.
          this.reportUnknown()
        }
        if (this.pendingInput === entry) this.pendingInput = undefined
      }
    }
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
          !this.unfinishedSteering() &&
          !this.nativeWork.pending &&
          this.projector.outstandingToolCount === 0 &&
          this.planCapture.workflowCalls.size === 0 &&
          this.planCapture.planCalls.size === 0 &&
          !this.permissionWait.waiting
        terminalPlanProjectionFailed = await this.planCapture.verifyTerminalPlanOnExit(settledRoot)
        wakeUnfinished = this.wakeState !== 'idle' || this.postTerminalPhase === 'wake_running'
      } catch {
        this.reportUnknown(true)
      } finally {
        // Synchronous non-yielding handoff: release exited transport & backgroundRuns BEFORE
        // notifying RunExecutor via kernel.reportNativeEffects.
        this.finalizeCommonOwnership(true)
        const workConfirmed = isClaudeWorkConfirmedOnExit({
          terminalKnown: this.terminalKnown,
          permissionRefused: this.permissionRefused,
          nativeNotStarted: this.nativeNotStarted,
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
          unfinishedSteering: this.unfinishedSteering(),
          nativeWorkPending: this.nativeWork.pending,
          outstandingToolCount: this.projector.outstandingToolCount,
          permissionWaiting: this.permissionWait.waiting,
        })
        const settleReason = this.inputWithheldError
          ? 'workflow_input_withheld'
          : this.permissionRefused || this.nativeNotStarted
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

  private isPostTerminalWakeDelegationAllowed(): boolean {
    return (
      this.policy.isLeadRoot &&
      !this.input.isSideChat &&
      this.policy.delegateRoleAllowed &&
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

  private waitForActorExit(stopAbort: RunStopAbortReason): Promise<boolean> {
    return waitForClaudeActorExit({
      actorObserved: this.actorObserved,
      isActorExited: () => this.actorExited,
      remainingMs: remainingStopBudgetMs(stopAbort),
      waiters: this.actorExitWaiters,
      setTimeout: (label, cb, ms) => this.sessionScope.setTimeout(label, cb, ms),
    })
  }

  /** Bounded `user_stop` exit: awaits drain, Claude 2.1 PID exit (lock release), and query release. */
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
      !this.unfinishedSteering() &&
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
      let rootOutputTransferred = false
      try {
        while (true) {
          this.notifyBackgroundWorkIfChanged()
          if (this.canCommitHandoff()) break
          if (this.parkIdleRequested && this.canParkLiveSessionIdle()) break
          if (this.terminalKnown && !rootOutputTransferred) {
            // oxlint-disable-next-line no-await-in-loop -- One-time barrier precedes the first post-terminal SDK read.
            await this.input.host?.lifecycle?.waitForRootOutput?.()
            this.answer.discardProjection()
            rootOutputTransferred = true
            this.notifyBackgroundWorkIfChanged()
            if (this.canCommitHandoff()) break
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
                this.canCommitHandoff() ||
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
            if (!this.terminalKnown && !this.permissionRefused && !this.nativeNotStarted)
              this.recordEvidence({
                kind: 'no_evidence',
                reason: 'The native stream closed without a matching Turn termination receipt.',
              })
            effectsKnown = true
            break
          }
          const hadEnded = this.terminalKnown
          for (const event of this.projector.projectMessage(result.value)) {
            this.input.host?.effects?.recordArchivedEvent?.(event)
          }
          if (hadEnded) {
            // oxlint-disable-next-line no-await-in-loop -- One background body is durably sealed before reading the next SDK frame.
            await this.projector.backgroundReport(result.value)
          }
          this.notifyBackgroundWorkIfChanged()
          if (this.canCommitHandoff()) break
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
          unfinishedSteering: this.unfinishedSteering(),
          nativeWorkPending: this.nativeWork.pending,
          outstandingToolCount: this.projector.outstandingToolCount,
          permissionWaiting: this.permissionWait.waiting,
        })
        if (!this.interruptedReaderClosed) {
          nativeEffectsUncertain(this.input, 'Native background completion could not be confirmed.')
          if (!this.terminalKnown && !this.permissionRefused && !this.nativeNotStarted)
            this.recordEvidence({
              kind: 'no_evidence',
              reason: 'The native stream ended without a matching terminal receipt.',
            })
          this.reportUnknown(true)
        }
      } finally {
        this.drainWakeCallback = undefined
        if (this.canCommitHandoff() && !this.iteratorDone) {
          await this.settlePersistentTurnForHandoff()
        } else if (this.parkIdleRequested && this.canParkLiveSessionIdle() && !this.iteratorDone) {
          await this.settlePersistentTurnToIdle()
        } else {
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

  private usesHookOnFailureBlock(): boolean {
    return (
      this.runtime.hookOnFailureSupported !== false &&
      (this.policy.effectiveReadOnly ||
        this.policy.delegateRoleAllowed ||
        this.policy.hasDeferredMcpTools)
    )
  }

  private async *createRootPromptStream(
    attemptSignal?: AbortSignal,
    suppressConfirmedUnsent?: () => boolean,
  ): AsyncIterable<SDKUserMessage> {
    let rootYielded = false
    const streamSignal = attemptSignal ? AbortSignal.any([this.signal, attemptSignal]) : this.signal
    try {
      for await (const message of promptMessages(
        this.input,
        this.resolvedSessionId,
        () => {
          try {
            if (this.liveSession && !this.liveSession.inbox.isOpen) {
              return false
            }
            if (
              this.input.host?.recovery?.expected &&
              this.input.host.recovery.canDispatch?.() !== true
            )
              throw new NativeInputWithheldError(
                'The replacement authority changed before native input delivery.',
              )
            this.kernel.recordDispatch(
              'possibly_sent',
              this.resolvedSessionId,
              this.nativeExecutorId,
            )
          } catch (error) {
            if (!(error instanceof NativeInputWithheldError)) throw error
            this.inputWithheldError = error
            this.nativeNotStarted = true
            this.kernel.recordDispatch('rejected', this.resolvedSessionId, this.nativeExecutorId)
            return false
          }
          this.liveSession?.markRosterSent()
          this.deliveryAttempted = true
          if (this.signal.aborted) this.onAbort()
          return true
        },
        this.permissionInput,
        streamSignal,
        this.speedInput || this.recoveryInput
          ? Promise.all([
              this.speedInput?.promise ?? true,
              this.skillInput?.promise ?? true,
              this.recoveryInput?.promise ?? true,
            ]).then((gates) => gates.every(Boolean))
          : this.skillInput?.promise,
        this.queryMemory,
        (reservation) => {
          this.inputReservation = this.sessionScope.trackReservation(
            'root_input_mem',
            reservation,
            () => {
              this.inputReservation = undefined
            },
          )
        },
        undefined,
        {
          omitCompactRoster: () =>
            !this.policy.delegateRoleAllowed || (this.liveSession?.canOmitRoster ?? true),
        },
      )) {
        rootYielded = true
        yield message
      }
      if (this.deliveryAttempted) yield* this.steeringMessages()
    } finally {
      if (!rootYielded && !suppressConfirmedUnsent?.()) {
        if (!this.deliveryAttempted) this.nativeNotStarted = true
        this.kernel.recordConfirmedUnsent(
          { kind: 'claude_root_not_yielded' },
          {
            executorId: this.nativeExecutorId,
            nativeSessionId: this.resolvedSessionId,
          },
        )
      }
    }
  }

  private bindLiveExitListener(live: ClaudeLiveSession): void {
    this.liveExitUnsubscribe?.()
    this.liveExitUnsubscribe = live.addExitListener((code, sig) => {
      if (this.liveSession !== live) return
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

  private buildCanUseTool() {
    return permissionHandler(
      {
        cwd: this.input.cwd,
        permissionMode: this.policy.effectivePermissionMode,
        readOnly: this.policy.effectiveReadOnly,
        strictFrozenReadOnly: this.policy.strictFrozenReadOnly,
        roleReadOnly: this.policy.roleReadOnly,
        allowAskUserQuestion: this.policy.allowLeadInteractiveQuestions,
        allowReadOnlySubagents: this.policy.allowReadOnlySubagents,
        allowDeferredToolSearch: this.policy.hasDeferredMcpTools,
        allowLeadProgressTools:
          this.policy.isLeadRoot &&
          !this.input.delegationId &&
          !this.input.isSideChat &&
          !this.policy.effectiveReadOnly,
        isTurnEnded: () => this.terminalKnown || this.transportReleased,
        requestPermission: this.input.host?.interactions?.requestPermission,
        requestUserInput: this.input.host?.interactions?.requestUserInput,
      },
      AbortSignal.any([this.signal, this.backgroundPermissionAbort.signal]),
      this.permissionWait,
      this.policy.nativePlanning
        ? (id, toolInput) => this.planCapture.handlePlanSubmissionPermission(id, toolInput)
        : undefined,
    )
  }

  private buildOnElicitation() {
    return elicitationHandler(
      {
        requestUserInput: this.input.host?.interactions?.requestUserInput,
        allowElicitation:
          !this.policy.effectiveReadOnly || this.policy.allowLeadInteractiveQuestions,
      },
      AbortSignal.any([this.signal, this.backgroundPermissionAbort.signal]),
      this.permissionWait,
    )
  }

  private buildLiveSessionOwner(): ClaudeLiveSessionOwner {
    const canUseTool = this.buildCanUseTool()
    const onElicitation = this.buildOnElicitation()
    return {
      input: this.input,
      sessionControlSignal: this.sessionControlAbort.signal,
      sourceReader: this.sourceReader,
      sourceGrant: this.sourceGrant,
      canUseTool,
      onElicitation,
      handleHook: async (event, hook, toolUseId, options) => {
        this.sdkHooksCache ??= this.planCapture.buildSdkHooks()
        const callback = this.sdkHooksCache[event]?.[0]?.hooks?.[0]
        return callback ? callback(hook, toolUseId, options) : {}
      },
      isRetired: () =>
        this.runtime.disposed ||
        this.transportReleased ||
        this.terminalKnown ||
        this.foregroundReleased ||
        this.signal.aborted,
      isPermissionWaiting: () => this.permissionWait.waiting,
      isPostTerminalWakeDelegationAllowed: () => this.isPostTerminalWakeDelegationAllowed(),
      consumeAdmittedSessionControlCall: (toolUseId, toolName, rawInput) =>
        this.planCapture.consumeAdmittedSessionControlCall(toolUseId, toolName, rawInput),
      consumeAdmittedWakeDelegationCall: (toolUseId, args) =>
        this.planCapture.consumeAdmittedWakeDelegationCall(toolUseId, args),
      isDelegationSlotTaken: (capability) => this.planCapture.isDelegationSlotTaken(capability),
      recordValidatedDelegation: (args, toolUseId, capability) =>
        this.planCapture.recordValidatedDelegation(args, toolUseId, capability),
      recordRejectedDelegationCall: (toolUseId, args) =>
        this.planCapture.recordRejectedDelegationCall(toolUseId, args),
    }
  }

  private createPeerServer(live?: ClaudeLiveSession) {
    return createClaudeTurnMcpServer({
      serverName: this.policy.mcpServerName,
      input: this.input,
      ...this.policy,
      ...(live ? { getInput: () => live.owner?.input ?? this.input } : {}),
      hasSourceReader: this.hasSourceReader,
      sourceReader: this.sourceReader,
      sourceGrant: this.sourceGrant,
      ...(live
        ? {
            getSourceReader: () => live.owner?.sourceReader,
            getSourceGrant: () => live.owner?.sourceGrant,
            queueDisposeSignal: live.abortController.signal,
          }
        : {}),
      leadReadOnly: this.policy.effectiveReadOnly && this.policy.isLeadRoot,
      consumeAdmittedSessionControlCall: (toolUseId, toolName, rawInput) =>
        live
          ? live.owner?.consumeAdmittedSessionControlCall(toolUseId, toolName, rawInput)
          : this.planCapture.consumeAdmittedSessionControlCall(toolUseId, toolName, rawInput),
      sessionControlSignal: this.sessionControlAbort.signal,
      ...(live ? { getSessionControlSignal: () => live.owner?.sessionControlSignal } : {}),
      openPlanPublish: this.planCapture.openPlanPublish,
      permissionWait: this.permissionWait,
      ...(live ? { isPermissionWaiting: () => live.owner?.isPermissionWaiting() ?? false } : {}),
      isRetired: () =>
        live
          ? (live.owner?.isRetired() ?? true)
          : this.runtime.disposed ||
            this.transportReleased ||
            this.terminalKnown ||
            this.foregroundReleased ||
            this.signal.aborted,
      isPostTerminalWakeDelegationAllowed: () =>
        live
          ? (live.owner?.isPostTerminalWakeDelegationAllowed() ?? false)
          : this.isPostTerminalWakeDelegationAllowed(),
      consumeAdmittedWakeDelegationCall: (toolUseId, args) =>
        live
          ? live.owner?.consumeAdmittedWakeDelegationCall(toolUseId, args)
          : this.planCapture.consumeAdmittedWakeDelegationCall(toolUseId, args),
      canRetainPlan: () =>
        !this.runtime.disposed &&
        !this.transportReleased &&
        !this.terminalKnown &&
        !this.signal.aborted &&
        !this.planCapture.retentionBlocked &&
        !this.planCapture.planPublication.plan &&
        !this.planCapture.inputResult &&
        !this.permissionWait.waiting,
      isDelegationSlotTaken: (capability) =>
        live
          ? (live.owner?.isDelegationSlotTaken(capability) ?? true)
          : this.planCapture.isDelegationSlotTaken(capability),
      recordValidatedDelegation: (args, toolUseId, capability) =>
        live
          ? (live.owner?.recordValidatedDelegation(args, toolUseId, capability) ?? false)
          : this.planCapture.recordValidatedDelegation(args, toolUseId, capability),
      recordRejectedDelegationCall: (toolUseId, args) => {
        if (live) live.owner?.recordRejectedDelegationCall(toolUseId, args)
        else this.planCapture.recordRejectedDelegationCall(toolUseId, args)
      },
      recordValidatedInputResult: (outcome, toolUseId) =>
        this.planCapture.recordValidatedInputResult(outcome, toolUseId),
      stageOpenPlanChunk: (raw, toolUseId) => this.planCapture.stageOpenPlanChunk(raw, toolUseId),
    })
  }

  private registerBackgroundRun(): void {
    this.runtime.backgroundRuns.set(this.input.runId, {
      observation: this.observation,
      isDetached: () => this.foregroundReleased,
      sourceGrant: this.sourceGrant,
      sourceReader: this.sourceReader,
      executorId: this.nativeExecutorId,
      steer: (req, sig) => this.steer(req, sig),
      work: () => this.backgroundWork(),
      stopWork: (sig) => this.stopBackgroundWork(sig),
    })
  }

  private async verifySelectedSkills(activeSession: ReturnType<typeof query>): Promise<void> {
    if (!this.input.promptEnvelope.skillInvocation) return
    const selected = this.input.promptEnvelope.skillInvocation.bindings.filter(
      (entry) => entry.agentId === 'claude',
    )
    const commands = await withDeadline(
      activeSession.supportedCommands(),
      Math.max(1, Math.min(10_000, this.startupDeadline - Date.now())),
      this.signal,
    )
    const current = nativeSkillCatalog(
      'claude',
      this.input.cwd,
      this.runtime.executablePath,
      commands.filter((entry) => selected.some((item) => item.name === entry.name)),
    )
    if (selected.some((entry) => !current.some((candidate) => candidate.id === entry.id))) {
      throw new AgentExecutionError(
        'protocol_error',
        'The native Skill catalog changed before this task was sent.',
        false,
      )
    }
    this.skillInput?.resolve(true)
  }

  private async *consumeForegroundStream(): AsyncGenerator<NormalizedAgentEvent, void, void> {
    const iterator = this.iterator
    if (!iterator) return
    while (true) {
      const readPromise = this.pendingRead ?? iterator.next()
      this.pendingRead = readPromise
      // oxlint-disable-next-line no-await-in-loop
      const next = await nextWithCancellation(this.signal, readPromise)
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

  private async *finishStartupGatesAndStream(params: {
    readonly activeSession: ReturnType<typeof query>
    readonly reused: boolean
    readonly live?: ClaudeLiveSession | undefined
    readonly attemptedHookBlock?: boolean | undefined
  }): AsyncGenerator<NormalizedAgentEvent, void, void> {
    const { activeSession, reused, live, attemptedHookBlock = false } = params
    if (this.speedInput) {
      if (reused) {
        this.speedDetail = live?.cachedSpeedDetail
      } else {
        this.speedDetail = await configureFastMode(
          activeSession,
          () => this.nativeActor,
          this.input,
          this.signal,
          this.queryMemory,
          this.startupDeadline,
        )
        if (live) live.cachedSpeedDetail = this.speedDetail
      }
      yield {
        agentId: 'claude',
        type: 'run.speed.resolved',
        requested: 'fast',
        ...(this.speedDetail ? { speed: 'standard' as const, detail: this.speedDetail } : {}),
      }
    }
    await this.verifySelectedSkills(activeSession)
    if (this.permissionInput) {
      if (!reused) {
        const remainingMs = Math.max(1, this.startupDeadline - Date.now())
        if (this.policy.nativePlanning) {
          await confirmNativeExecutionMode(activeSession, this.signal, remainingMs, true)
        } else if (this.policy.effectivePermissionMode === 'auto') {
          await confirmAutoMode(activeSession, this.signal, remainingMs)
        } else {
          await confirmNativeExecutionMode(activeSession, this.signal, remainingMs)
        }
      }
      this.sessionStarted = true
      yield {
        agentId: 'claude',
        type: 'session.started',
        nativeSessionId: this.resolvedSessionId,
      }
      this.confirmPermissionInput?.(true)
    }
    if (this.recoveryInput) {
      if (reused) {
        if (live?.cachedEffectiveSettings) {
          this.input.host?.recovery?.recordEffectiveSettings(live.cachedEffectiveSettings, {
            executorId: this.nativeExecutorId,
            nativeSessionId: this.resolvedSessionId,
          })
        }
        this.recoveryInput.resolve(true)
      } else {
        let settings: RunEffectiveExecutionSettings | undefined
        const recoveryController = new AbortController()
        try {
          settings = await withDeadline(
            readClaudeAppliedSettings({
              session: activeSession,
              actor: this.nativeActor,
              input: this.input,
              signal: AbortSignal.any([this.signal, recoveryController.signal]),
              memory: this.queryMemory,
            }),
            Math.max(1, Math.min(FAST_MODE_CHECK_TIMEOUT_MS, this.startupDeadline - Date.now())),
            this.signal,
          )
          if (settings) {
            if (live) live.cachedEffectiveSettings = settings
            this.input.host?.recovery?.recordEffectiveSettings(settings, {
              executorId: this.nativeExecutorId,
              nativeSessionId: this.resolvedSessionId,
            })
          }
          if (
            this.input.host?.recovery?.expected &&
            (!settings ||
              JSON.stringify(settings) !==
                JSON.stringify(this.input.host.recovery.expected.settings))
          ) {
            this.inputWithheldError = new NativeInputWithheldError(
              'The native execution settings could not be confirmed unchanged. The replacement input was withheld.',
            )
            this.nativeNotStarted = true
            this.kernel.recordDispatch('rejected', this.resolvedSessionId, this.nativeExecutorId)
            throw this.inputWithheldError
          }
          this.recoveryInput.resolve(true)
        } catch (error) {
          if (
            this.input.host?.recovery?.expected ||
            this.signal.aborted ||
            (attemptedHookBlock && isClaudeHookOnFailureUnsupportedError(error))
          ) {
            throw error
          }
          this.recoveryInput.resolve(true)
        } finally {
          recoveryController.abort()
        }
      }
    }
    if (this.speedInput) {
      if (!this.sessionStarted) {
        this.sessionStarted = true
        yield {
          agentId: 'claude',
          type: 'session.started',
          nativeSessionId: this.resolvedSessionId,
        }
      }
      this.signal.throwIfAborted()
      this.speedInput.resolve(true)
    }
    this.kernel.markReadyToDispatch(this.resolvedSessionId)
    if (reused && live) live.inbox.attachTurn(this.createRootPromptStream())
    yield* this.consumeForegroundStream()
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
    this.nativeQueueCancellationSupported = live.nativeQueueCancellationSupported
    this.bindLiveExitListener(live)
    const inheritedRead = this.liveHandoffPendingRead
    this.liveHandoffPendingRead = undefined
    this.pendingRead = live.attachOwner(this.buildLiveSessionOwner()) ?? inheritedRead
    this.registerBackgroundRun()
    if (modelToUpdate) {
      live.signature = targetSignature
    }
    yield* this.finishStartupGatesAndStream({ activeSession: activeQuery, reused: true, live })
  }

  /**
   * Executes one SDK Query attempt. Returns `true` strictly when a legacy Claude Code CLI
   * (e.g. 2.1.272) rejected `onFailure: "block"` during `initialize` before any turn was
   * delivered, after tearing down the failed attempt and caching capability absence so the
   * caller can perform a single fallback attempt without `onFailure: "block"`.
   */
  private async *runSessionAttempt(
    attempt: 0 | 1,
    persistentSignature?: ClaudeSessionReuseSignature,
  ): AsyncGenerator<NormalizedAgentEvent, boolean, void> {
    const attemptedHookBlock = this.usesHookOnFailureBlock()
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
      void live.attachOwner(this.buildLiveSessionOwner())
    }
    if (live) {
      live.inbox.attachTurn(
        this.createRootPromptStream(attemptAbort.signal, () => retryingHookCompatibility),
      )
    }
    const peerServer = this.createPeerServer(live)
    try {
      this.session = this.runtime.dependencies.query({
        prompt: live
          ? live.inbox.messages
          : this.createRootPromptStream(attemptAbort.signal, () => retryingHookCompatibility),
        options: {
          abortController: live ? live.abortController : attemptAbort,
          cwd: this.input.cwd,
          ...(this.chromeProcessEnv ? { env: this.chromeProcessEnv } : {}),
          pathToClaudeCodeExecutable: this.runtime.executablePath,
          spawnClaudeCodeProcess: (options) => {
            const child = (this.runtime.dependencies.spawn ?? spawn)(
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
              child.once('close', (code, sig) => {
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
          canUseTool: live
            ? async (toolName, toolInput, options) => {
                if (!live.owner) {
                  return {
                    behavior: 'deny' as const,
                    message: 'No active Pact turn owns this Claude session.',
                  }
                }
                return live.owner.canUseTool(toolName, toolInput, options)
              }
            : this.buildCanUseTool(),
          ...buildClaudeAllowedToolsOption({
            ...this.policy,
            requestSessionTitle: Boolean(this.input.promptEnvelope.requestSessionTitle),
            subagentDepth: this.input.subagentDepth ?? 0,
            hasWorkflow: Boolean(this.policy.workflow),
            hasSourceReader: this.hasSourceReader,
            peerServer,
            leadServerName: PACT_MCP_SERVER_NAMES.lead,
            specialistReviewServerName: PACT_MCP_SERVER_NAMES.specialistReview,
          }),
          ...buildClaudeToolPermissionOptions({
            ...this.policy,
            inputPermissionMode: this.input.permissionMode,
          }),
          onElicitation: live
            ? async (request, options) => {
                if (!live.owner) return { action: 'cancel' as const }
                return live.owner.onElicitation(request, options)
              }
            : this.buildOnElicitation(),
          systemPrompt: buildClaudeSystemPromptOption({
            workflow: this.policy.workflow,
            authorization: this.policy.authorization,
            leadReadOnly: this.policy.effectiveReadOnly && this.policy.isLeadRoot,
            hasSourceReader: this.hasSourceReader,
            roleInstructions: this.input.roleInstructions,
            compactRoster:
              this.policy.isLeadRoot && this.policy.delegateRoleAllowed
                ? this.input.promptEnvelope.compactRoster
                : undefined,
          }),
          hooks: live
            ? wrapClaudeLiveSessionHooks(live, this.usesHookOnFailureBlock())
            : this.planCapture.buildSdkHooks(),
          persistSession: true,
          includePartialMessages: true,
          includeHookEvents: true,
          settingSources: ['user', 'project', 'local'],
          ...(this.input.nativeSessionId ? { resume: this.input.nativeSessionId } : {}),
          ...(!this.input.nativeSessionId ? { sessionId: this.resolvedSessionId } : {}),
          ...(this.input.model ? { model: this.input.model } : {}),
          ...runSettingsOptions(this.input),
          ...(this.policy.showReasoningSummaries
            ? { thinking: { type: 'adaptive' as const, display: 'summarized' as const } }
            : {}),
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
      yield* this.finishStartupGatesAndStream({
        activeSession: createdSession,
        reused: false,
        live,
        attemptedHookBlock,
      })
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
        // Legacy Claude Code CLIs (<= 2.1.272) lack `hook_on_failure_supported`; retry once
        // without `onFailure: "block"` while keeping the in-process fail-closed PreToolUse guard.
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
        this.deliveryAttempted = false
        this.inputReservation?.release()
        this.inputReservation = undefined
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
        return true
      }
      throw error
    }
  }

  async *run(): AsyncIterable<NormalizedAgentEvent> {
    this.signal.addEventListener('abort', this.onAbort, { once: true })
    this.removeAbortListener = this.sessionScope.add('abort_listener', () => {
      this.signal.removeEventListener('abort', this.onAbort)
    })

    try {
      this.planCapture.initializeMetadataBudget()

      const selection = await acquireClaudeLiveSession({
        liveSessions: this.runtime.liveSessions,
        input: this.input,
        policy: this.policy,
        resolvedSessionId: this.resolvedSessionId,
        startupDeadline: this.startupDeadline,
        signal: this.signal,
        isDisposed: () => this.runtime.disposed,
      })
      this.chromeProcessEnv = selection.chromeProcessEnv
      const { reuseLive, reuseModelUpdate, persistentSignature, handoff } = selection
      if (!reuseLive && (this.signal.aborted || this.runtime.disposed))
        throw new AgentExecutionError('user_stopped', 'Claude turn was cancelled.', false)
      if (handoff) {
        this.nativeWork.importHandoffState(handoff.workState)
        this.liveHandoffPendingRead = handoff.pendingRead
      }
      if (reuseLive) this.nativeExecutorId = reuseLive.executorId
      this.runtime.latestExecutorId = this.nativeExecutorId
      this.kernel.bindExecutor(this.nativeExecutorId)
      if (!this.permissionInput && !this.speedInput) {
        this.sessionStarted = true
        yield {
          agentId: 'claude',
          type: 'session.started',
          nativeSessionId: this.resolvedSessionId,
        }
      }
      if (reuseLive && persistentSignature)
        yield* this.runReusedLiveSession(reuseLive, persistentSignature, reuseModelUpdate)
      else if (yield* this.runSessionAttempt(0, persistentSignature))
        yield* this.runSessionAttempt(1, persistentSignature)
      if (this.terminalKnown) {
        const stopAbort = readRunStopAbortReason(this.signal)
        if (stopAbort?.reason === 'user_stop' && this.deliveryAttempted)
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
      if (this.inputWithheldError) throw this.inputWithheldError
      if (
        (error instanceof ClaudeHandoffUnavailableError ||
          error instanceof NativeInputWithheldError ||
          (error instanceof AgentExecutionError &&
            error.kind === 'user_stopped' &&
            (this.signal.aborted || this.runtime.disposed))) &&
        !this.deliveryAttempted &&
        !this.session
      ) {
        this.nativeNotStarted = true
        this.kernel.recordDispatch('rejected', this.resolvedSessionId, this.nativeExecutorId)
        throw error
      }
      const failure = classifyAgentError(error)
      if (error instanceof PermissionModeRejectedError && !this.deliveryAttempted) {
        this.permissionRefused = true
        this.kernel.recordDispatch('rejected', this.resolvedSessionId, this.nativeExecutorId)
      }
      if (
        !this.deliveryAttempted &&
        !this.turnStarted &&
        this.input.nativeSessionId &&
        isExactClaudeMissingSessionError(error, this.input.nativeSessionId)
      ) {
        this.nativeNotStarted = true
        this.kernel.recordDispatch('rejected', this.resolvedSessionId, this.nativeExecutorId)
        this.recordEvidence({ kind: 'missing', source: 'native_error' })
        throw new AgentExecutionError(
          'context_resume_failed',
          'Claude Code explicitly rejected the missing Native Session before this Turn started.',
          false,
        )
      }
      const stopAbort = readRunStopAbortReason(this.signal)
      const isUserStopCancelError = isUserStopCancellationError(error, this.signal)
      if (
        stopAbort?.reason === 'user_stop' &&
        isUserStopCancelError &&
        !this.permissionRefused &&
        !this.projectionFailure
      ) {
        if (!this.deliveryAttempted) {
          this.nativeNotStarted = true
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
      if (!this.terminalKnown && !this.permissionRefused && !this.nativeNotStarted)
        this.recordEvidence({
          kind: 'no_evidence',
          reason: 'The native stream ended without a matching terminal receipt.',
        })
      if (
        this.deliveryAttempted &&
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
      this.skillInput?.resolve(false)
      this.speedInput?.resolve(false)
      this.recoveryInput?.resolve(false)
      this.confirmPermissionInput?.(false)
      if (!this.shouldKeepInputOpenPostTerminal()) this.closeInput()
      this.foregroundReleased = true
      this.sessionControlAbort.abort()
      this.planCapture.clearAdmittedSessionControlCalls()
      const emptyRejectedOwner =
        this.nativeNotStarted &&
        !this.inputWithheldError &&
        !this.observedBackgroundActivity &&
        !this.permissionWait.waiting
      const canParkDirectly =
        this.canParkLiveSessionIdle() &&
        !this.nativeWork.active &&
        this.wakeState === 'idle' &&
        (this.postTerminalPhase === 'foreground' ||
          (this.postTerminalPhase === 'draining' && this.parkIdleRequested))
      if (canParkDirectly) {
        await this.settlePersistentTurnToIdle()
      } else if (this.session && this.iterator && !this.iteratorDone && !emptyRejectedOwner) {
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
