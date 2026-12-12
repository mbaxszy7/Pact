import type { query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'

import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'

import type { AgentRunInput, AgentSteerInput, AgentSteerResult } from '@pact/agent-runtime'
import type {
  CollaborationTask,
  CollaborationTurnAuthorization,
  NormalizedAgentEvent,
  PactMcpServerName,
  RunEffectiveExecutionSettings,
  SessionPermissionMode,
} from '@pact/contracts'

import {
  awaitWithinStopBudget,
  readRunStopAbortReason,
  remainingStopBudgetMs,
  resolveReadOnlyModeFlags,
  RunLifecycleKernel,
  type RunStopAbortReason,
  validateSourceGrant,
} from '@pact/agent-runtime'
import {
  LEAD_ROLE_ID,
  PACT_MCP_SERVER_NAMES,
  SESSION_CONTROL_READ_TOOL_NAMES,
  collaborationAskMode,
  collaborationOpenPlanPublishAllowed,
  collaborationPlanRetentionAllowed,
  resolvePactMcpServerName,
} from '@pact/contracts'

import {
  AgentExecutionError,
  classifyAgentError,
  isUserStopCancellationError,
  NativeCapacityError,
  NativeInputWithheldError,
  PermissionModeRejectedError,
} from '../agent-execution-error'
import { ClaudeAnswerAssembler } from '../claude-answer-assembler'
import {
  CLAUDE_READ_ONLY_DISALLOWED_TOOLS,
  CLAUDE_READ_ONLY_TOOLS,
  CLAUDE_ROLE_READ_ONLY_DISALLOWED_TOOLS,
  CLAUDE_WORKFLOW_READ_ONLY_TOOLS,
  buildClaudeReadOnlySubagentDefinitions,
  collaborationInputResultAllowed,
  collaborationInstructions,
  collaborationPlanMode,
  collaborationPlanningInstructions,
  collaborationReadOnly,
  collaborationReviewMode,
  frozenSourceInstructions,
} from '../collaboration-prompt'
import { nativeEffectsUncertain, nativeFileChangesSettled } from '../native-file-changes'
import { NativePermissionWait } from '../native-permission-wait'
import { nativeSkillCatalog } from '../native-skill-catalog'
import { NativeWorkingMemory, type NativeMemoryReservation } from '../native-working-memory'
import { TurnResourceScope } from '../turn-resource-scope'
import { ClaudeMessageProjector } from './message-projector'
import {
  configureFastMode,
  confirmAutoMode,
  confirmNativeExecutionMode,
  drainStderr,
  elicitationHandler,
  isClaudeHookOnFailureUnsupportedError,
  isRequestUuid,
  nextWithCancellation,
  permissionHandler,
  permissionOptions,
  promptMessages,
  readRunSettings,
  runSettingsOptions,
  supportsReasoningSummaries,
  withDeadline,
} from './permissions-and-settings'
import { ClaudePlanCaptureCoordinator } from './plan-capture-coordinator'
import { createClaudeTurnMcpServer } from './turn-mcp-server'
import {
  ClaudeNativeWork,
  FAST_MODE_CHECK_TIMEOUT_MS,
  MAX_NATIVE_CLAUDE_QUERIES,
  MAX_STEERING_INPUTS,
  NATIVE_INTERRUPT_TIMEOUT_MS,
  RUN_STARTUP_TIMEOUT_MS,
  type ClaudeAdapterRuntime,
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
  private readonly nativeExecutorId = randomUUID()
  private readonly resolvedSessionId: string
  private readonly sourceReader: ReturnType<
    NonNullable<AgentRunInput['host']>['workflow'] extends infer W
      ? W extends { sourceReader?: infer R }
        ? () => R
        : () => undefined
      : () => undefined
  >
  private readonly hasSourceReader: boolean
  private readonly sourceGrant: { runId: string; grant: string; active: boolean } | undefined
  private readonly workflow: CollaborationTask | undefined
  private readonly authorization: CollaborationTurnAuthorization | undefined
  private readonly nativePlanning: boolean
  private readonly nativeRetention: boolean
  private readonly nativeOpenPlanPublish: boolean
  private readonly nativeReview: boolean
  private readonly nativeInputResult: boolean
  private readonly readOnlyStage: boolean
  private readonly strictFrozenReadOnly: boolean
  private readonly roleReadOnly: boolean
  private readonly effectiveReadOnly: boolean
  private readonly isLeadRoot: boolean
  private readonly allowLeadInteractiveQuestions: boolean
  private readonly allowReadOnlySubagents: boolean
  private readonly effectivePermissionMode: SessionPermissionMode | undefined
  private readonly mcpServerName: PactMcpServerName
  private readonly delegateRoleAllowed: boolean
  private readonly sessionControlReadAllowed: boolean
  private readonly sessionControlCreateOrMessageAllowed: boolean
  private readonly sessionControlOrganizeAllowed: boolean
  private readonly sessionControlProposeLeadHandoffAllowed: boolean
  private readonly showReasoningSummaries: boolean

  private readonly sessionScope = new TurnResourceScope()
  private readonly abortController = new AbortController()
  private readonly observation = new AbortController()
  private readonly queryMemory = new NativeWorkingMemory()
  private readonly answer: ClaudeAnswerAssembler
  private readonly nativeWork = new ClaudeNativeWork()
  private readonly permissionWait = new NativePermissionWait()
  private readonly planCapture: ClaudePlanCaptureCoordinator
  private readonly projector: ClaudeMessageProjector

  private readonly titleToolName: string
  private readonly reviewToolName: string
  private readonly inputResultToolName: string
  private readonly retentionToolName: string
  private readonly publishPlanToolName: string
  private readonly delegateRoleToolName: string
  private readonly sessionControlReadToolNames: readonly string[]
  private readonly sessionControlCreateOrMessageToolNames: readonly string[]
  private readonly sessionControlOrganizeToolName: string
  private readonly sessionControlProposeLeadHandoffToolName: string

  private readonly actorExitWaiters = new Set<() => void>()
  private actorExitCode: number | null = null
  private actorExitSignal: NodeJS.Signals | null = null
  private interruptConfirmed = false
  private drainTask: Promise<void> | undefined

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
  private backgroundStopRequested = false
  private actorObserved = false
  private actorExited = false
  private readerSettled = false
  private readerEof = false
  private transportReleased = false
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
    if (runtime.disposed) {
      throw new AgentExecutionError('agent_process_crash', 'Claude Code is shutting down.', false)
    }
    if (signal.aborted) {
      throw new AgentExecutionError('agent_process_crash', 'Claude Code was interrupted.', false)
    }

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
    if (!grantCheck.ok) {
      throw new AgentExecutionError(
        'protocol_error',
        grantCheck.reason ?? 'The source reader has no exact root owner.',
        false,
      )
    }

    // An exited transport with a missing Native ending remains unresolved and
    // still occupies one of the shared eight Native context slots.
    if (runtime.backgroundRuns.size + runtime.forkInitializing.size >= MAX_NATIVE_CLAUDE_QUERIES) {
      throw new NativeCapacityError(
        'Claude Code has too many owned native queries. Wait for background work to finish; no new task was submitted.',
      )
    }

    if (
      input.host?.recovery?.expected &&
      (input.host.recovery.expected.executorId !== this.nativeExecutorId ||
        input.host.recovery.expected.nativeSessionId !== input.nativeSessionId)
    ) {
      throw new NativeInputWithheldError(
        'The original native executor or Session changed. The replacement input was withheld.',
      )
    }

    this.workflow = input.promptEnvelope.collaboration
    this.authorization = input.promptEnvelope.collaborationAuthorization
    if (
      this.workflow &&
      (!this.authorization ||
        this.authorization.runId !== input.runId ||
        this.authorization.taskId !== this.workflow.id ||
        this.authorization.taskRevision !== this.workflow.revision ||
        this.authorization.stage !== this.workflow.stage ||
        this.authorization.inputSequence !== this.workflow.inputSequence ||
        this.workflow.sessionId !== input.sessionId ||
        input.promptEnvelope.sessionId !== input.sessionId ||
        this.authorization.actor !== runtime.id ||
        this.workflow.actor !== runtime.id)
    ) {
      throw new AgentExecutionError(
        'protocol_error',
        'The frozen Pact duty authorization is missing or inconsistent. Nothing was sent.',
        false,
      )
    }

    const isLeadRoot =
      (input.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID && (input.subagentDepth ?? 0) === 0
    this.isLeadRoot = isLeadRoot
    this.resolvedSessionId = input.nativeSessionId ?? randomUUID()
    this.showReasoningSummaries = supportsReasoningSummaries(input.model)
    this.nativePlanning = isLeadRoot && collaborationPlanMode(this.workflow, this.authorization)
    this.nativeRetention =
      isLeadRoot && collaborationPlanRetentionAllowed(this.workflow, this.authorization)
    this.nativeOpenPlanPublish =
      isLeadRoot && collaborationOpenPlanPublishAllowed(this.workflow, this.authorization)
    this.nativeReview = collaborationReviewMode(this.workflow, this.authorization)
    this.nativeInputResult = collaborationInputResultAllowed(this.workflow, this.authorization)
    this.readOnlyStage = collaborationReadOnly(this.workflow, this.authorization)
    const roFlags = resolveReadOnlyModeFlags({
      strictFrozenReadOnly: input.strictFrozenReadOnly,
      readOnlyStage: this.readOnlyStage,
      isSideChat: input.isSideChat,
      turnWriteAccess: input.turnWriteAccess,
      roleCapability: input.roleCapability,
    })
    this.strictFrozenReadOnly = roFlags.strictFrozenReadOnly
    this.roleReadOnly = roFlags.roleReadOnly
    this.effectiveReadOnly = roFlags.effectiveReadOnly
    const askOnlyStage = Boolean(
      this.workflow && collaborationAskMode(this.workflow, this.authorization),
    )
    this.allowLeadInteractiveQuestions = isLeadRoot && !askOnlyStage && !this.nativeReview
    this.allowReadOnlySubagents = !this.workflow && this.effectiveReadOnly
    this.effectivePermissionMode = this.strictFrozenReadOnly ? 'ask' : input.permissionMode
    this.mcpServerName = resolvePactMcpServerName({
      roleId: input.roleId,
      subagentDepth: input.subagentDepth,
      hasReviewTool: this.nativeReview || this.nativeInputResult,
      isSideChat: input.isSideChat,
      delegationId: input.delegationId,
    })
    this.delegateRoleAllowed =
      this.mcpServerName === PACT_MCP_SERVER_NAMES.lead &&
      !input.isSideChat &&
      !input.delegationId &&
      (input.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID &&
      (input.subagentDepth ?? 0) === 0 &&
      typeof input.host?.workflow?.validateDelegation === 'function' &&
      typeof input.host?.workflow?.enqueueDelegation === 'function'
    this.sessionControlReadAllowed =
      !input.isSideChat &&
      !input.delegationId &&
      (input.subagentDepth ?? 0) === 0 &&
      (this.mcpServerName === PACT_MCP_SERVER_NAMES.lead ||
        this.mcpServerName === PACT_MCP_SERVER_NAMES.specialistDirect) &&
      Boolean(input.host?.sessionControl)
    this.sessionControlCreateOrMessageAllowed =
      this.mcpServerName === PACT_MCP_SERVER_NAMES.lead &&
      !input.isSideChat &&
      !input.delegationId &&
      (input.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID &&
      (input.subagentDepth ?? 0) === 0 &&
      input.host?.sessionControl?.canCreateOrMessage === true
    this.sessionControlOrganizeAllowed =
      this.mcpServerName === PACT_MCP_SERVER_NAMES.lead &&
      !input.isSideChat &&
      !input.delegationId &&
      (input.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID &&
      (input.subagentDepth ?? 0) === 0 &&
      input.host?.sessionControl?.canOrganize === true
    this.sessionControlProposeLeadHandoffAllowed =
      this.mcpServerName === PACT_MCP_SERVER_NAMES.specialistDirect &&
      !input.isSideChat &&
      !input.delegationId &&
      (input.roleId ?? LEAD_ROLE_ID) !== LEAD_ROLE_ID &&
      (input.subagentDepth ?? 0) === 0 &&
      input.host?.sessionControl?.canProposeLeadHandoff === true

    this.titleToolName = `mcp__${this.mcpServerName}__publish_session_title`
    this.reviewToolName = `mcp__${this.mcpServerName}__submit_review`
    this.inputResultToolName = `mcp__${this.mcpServerName}__submit_input_result`
    this.retentionToolName = `mcp__${this.mcpServerName}__retain_current_plan`
    this.publishPlanToolName = `mcp__${this.mcpServerName}__publish_plan`
    this.delegateRoleToolName = `mcp__${this.mcpServerName}__delegate_role`
    this.sessionControlReadToolNames = SESSION_CONTROL_READ_TOOL_NAMES.map(
      (name) => `mcp__${this.mcpServerName}__${name}`,
    )
    this.sessionControlCreateOrMessageToolNames = [
      `mcp__${this.mcpServerName}__create_session`,
      `mcp__${this.mcpServerName}__send_session_message`,
    ]
    this.sessionControlOrganizeToolName = `mcp__${this.mcpServerName}__organize_session`
    this.sessionControlProposeLeadHandoffToolName = `mcp__${this.mcpServerName}__propose_lead_session_action`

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
      this.nativePlanning ||
      this.effectivePermissionMode === 'auto' ||
      (this.workflow && this.effectivePermissionMode === 'native')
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
      workflow: this.workflow,
      authorization: this.authorization,
      nativePlanning: this.nativePlanning,
      nativeRetention: this.nativeRetention,
      nativeOpenPlanPublish: this.nativeOpenPlanPublish,
      nativeReview: this.nativeReview,
      nativeInputResult: this.nativeInputResult,
      readOnlyStage: this.readOnlyStage,
      strictFrozenReadOnly: this.strictFrozenReadOnly,
      roleReadOnly: this.roleReadOnly,
      effectiveReadOnly: this.effectiveReadOnly,
      allowLeadInteractiveQuestions: this.allowLeadInteractiveQuestions,
      allowReadOnlySubagents: this.allowReadOnlySubagents,
      allowHookOnFailureBlock: () => this.runtime.hookOnFailureSupported !== false,
      delegateRoleAllowed: this.delegateRoleAllowed,
      sessionControlReadAllowed: this.sessionControlReadAllowed,
      sessionControlCreateOrMessageAllowed: this.sessionControlCreateOrMessageAllowed,
      sessionControlOrganizeAllowed: this.sessionControlOrganizeAllowed,
      sessionControlProposeLeadHandoffAllowed: this.sessionControlProposeLeadHandoffAllowed,
      peerServerName: this.mcpServerName,
      titleToolName: this.titleToolName,
      reviewToolName: this.reviewToolName,
      inputResultToolName: this.inputResultToolName,
      retentionToolName: this.retentionToolName,
      publishPlanToolName: this.publishPlanToolName,
      delegateRoleToolName: this.delegateRoleToolName,
      queryMemory: this.queryMemory,
      permissionWait: this.permissionWait,
      signal,
      observationSignal: this.observation.signal,
      isTerminalOrReleased: () =>
        this.terminalKnown || this.transportReleased || this.foregroundReleased,
      isPostTerminalWakeDelegationAllowed: () => this.isPostTerminalWakeDelegationAllowed(),
      getProjectionFailure: () => this.projectionFailure,
      setProjectionFailure: (failure) => {
        this.projectionFailure = failure
      },
      failProjection: (error, defer) => this.failProjection(error, defer),
    })
    this.sessionScope.add('plan_capture_dispose', () => {
      this.planCapture.dispose()
    })

    this.projector = new ClaudeMessageProjector({
      runtime,
      input,
      signal,
      resolvedSessionId: this.resolvedSessionId,
      nativeExecutorId: this.nativeExecutorId,
      queryMemory: this.queryMemory,
      sessionScope: this.sessionScope,
      answer: this.answer,
      nativeWork: this.nativeWork,
      planCapture: this.planCapture,
      steeredInputs: this.steeredInputs,
      showReasoningSummaries: this.showReasoningSummaries,
      nativePlanning: this.nativePlanning,
      nativeRetention: this.nativeRetention,
      nativeOpenPlanPublish: this.nativeOpenPlanPublish,
      nativeReview: this.nativeReview,
      nativeInputResult: this.nativeInputResult,
      delegateRoleAllowed: this.delegateRoleAllowed,
      titleToolName: this.titleToolName,
      reviewToolName: this.reviewToolName,
      inputResultToolName: this.inputResultToolName,
      retentionToolName: this.retentionToolName,
      publishPlanToolName: this.publishPlanToolName,
      delegateRoleToolName: this.delegateRoleToolName,
      isSessionStarted: () => this.sessionStarted,
      isTurnStarted: () => this.turnStarted,
      markTurnAccepted: () => {
        this.turnStarted = true
        this.kernel.recordDispatch('accepted', this.resolvedSessionId, this.nativeExecutorId)
        this.runtime.recordEvidence(this.input, this.resolvedSessionId, {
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
      getProjectionFailure: () => this.projectionFailure,
      getSpeedDetail: () => this.speedDetail,
      backgroundWork: () => this.backgroundWork(),
      unfinishedSteering: () => this.unfinishedSteering(),
      closeInput: () => this.closeInput(),
      recordEnding: (outcome) => this.recordEnding(outcome),
      failProjection: (error, defer) => this.failProjection(error, defer),
      onObservedBackgroundActivity: () => {
        this.observedBackgroundActivity = true
      },
      onWakeAttributionContradicted: () => {
        this.planCapture.clearPendingWakeDelegations()
      },
      onNativeQueueCancellationSupported: (supported) => {
        this.nativeQueueCancellationSupported = supported
      },
      onSkillCatalogChanged: () => {
        this.skillCatalogChangedDuringRun = true
        this.runtime.skillCatalogChanged?.()
      },
      onSteeredInputConsumed: (entry) => {
        entry.request.recordConsumption(entry.request.inputId)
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
        runtime.recordEvidence(input, this.resolvedSessionId, {
          kind: this.permissionWait.waiting ? 'waiting_user' : 'running',
          source: 'live_runtime',
        })
      }
    })
    this.observation.signal.addEventListener('abort', releasePermissionObservation, { once: true })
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
    if (!this.terminalKnown || !this.nativeWork.active || this.iteratorDone) this.closeInput()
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
      (async () => {
        // The pinned SDK runtime exposes the atomic queue sweep even though
        // its public declaration omits the optional argument. It shares the
        // SDK's exclusive frame writer with the long-lived input producer.
        const interrupt = Reflect.get(activeSession, 'interrupt') as (options: {
          cancelQueued: true
        }) => Promise<{ still_queued?: unknown; cancelled?: unknown } | undefined>
        const receipt = this.unfinishedSteering()
          ? await interrupt.call(activeSession, { cancelQueued: true })
          : await activeSession.interrupt()
        this.interruptConfirmed = true
        const cancelled = receipt?.cancelled
        const queued = receipt?.still_queued
        const cancel = Reflect.get(activeSession, 'cancelAsyncMessage')
        for (const entry of this.steeredInputs.values()) {
          if (!entry.yielded || entry.finished) continue
          let recalled = Array.isArray(cancelled) && cancelled.includes(entry.request.inputId)
          if (
            !recalled &&
            Array.isArray(queued) &&
            queued.includes(entry.request.inputId) &&
            typeof cancel === 'function'
          )
            // oxlint-disable-next-line no-await-in-loop -- Exact queued UUIDs share one native writer and one interrupt deadline.
            recalled = (await cancel.call(activeSession, entry.request.inputId)) === true
          if (recalled) {
            entry.cancelled = true
            entry.finished = true
            if (!entry.consumed) entry.request.recordDispatch('rejected')
          }
        }
        if (this.unfinishedSteering() && !Array.isArray(cancelled) && !Array.isArray(queued))
          this.reportUnknown()
      })(),
      interruptTimeoutMs,
      this.abortController.signal,
    ).catch(() => {
      if (!this.terminalKnown && stopAbort?.reason !== 'user_stop') {
        this.runtime.recordEvidence(this.input, this.resolvedSessionId, {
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

  private recordEnding(outcome: 'completed' | 'failed' | 'interrupted'): void {
    this.terminalKnown = true
    this.kernel.recordTerminal(outcome)
    this.sourceReader?.retire()
    this.terminalOutcome = outcome
    this.runtime.recordEvidence(this.input, this.resolvedSessionId, {
      kind: 'ended',
      source: 'live_terminal',
      outcome,
      ...(this.planCapture.planPublication.unavailable ? { planUnavailable: true as const } : {}),
    })
  }

  private unfinishedSteering(): boolean {
    return [...this.steeredInputs.values()].some((entry) => entry.yielded && !entry.finished)
  }

  private backgroundWork(): 'working' | 'stoppable' | undefined {
    return this.terminalKnown && !this.actorExited && !this.readerSettled && this.nativeWork.active
      ? this.nativeWork.stoppable && this.inputOpen && this.nativeActor?.stdin?.writable !== false
        ? 'stoppable'
        : 'working'
      : undefined
  }

  private async stopBackgroundWork(stopSignal: AbortSignal): Promise<void> {
    // Permanently revoke post-terminal wake delegation admission BEFORE the first await so any
    // late PreToolUse or already-admitted MCP call racing with Stop cannot enqueue a new delegation.
    this.backgroundStopRequested = true
    this.planCapture.clearPendingWakeDelegations()
    const queryOwner = this.session
    if (!queryOwner || this.backgroundWork() !== 'stoppable')
      throw new Error('The original Claude background work is no longer available to stop.')
    const tasks = this.nativeWork.taskIds
    const requestSignal = AbortSignal.any([stopSignal, this.observation.signal])
    // This Query belongs only to this Run. Keep its writer open while observed
    // work remains and keep its reader alive through the terminal work receipts.
    if (this.nativeWork.hooksRunning) {
      requestSignal.throwIfAborted()
      await withDeadline(queryOwner.interrupt(), NATIVE_INTERRUPT_TIMEOUT_MS, requestSignal)
    }
    for (const taskId of tasks) {
      requestSignal.throwIfAborted()
      if (!this.nativeWork.hasTask(taskId)) continue
      // oxlint-disable-next-line no-await-in-loop -- One write per exact task, within the shared Stop deadline.
      await withDeadline(queryOwner.stopTask(taskId), NATIVE_INTERRUPT_TIMEOUT_MS, requestSignal)
    }
  }

  private closeInput(): void {
    this.inputOpen = false
    if (this.pendingInput && !this.pendingInput.yielded) {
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
    this.wakeInput?.()
    this.wakeInput = undefined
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
    if (
      !this.nativeQueueCancellationSupported ||
      typeof Reflect.get(this.session, 'cancelAsyncMessage') !== 'function'
    )
      return {
        status: 'unsupported',
        reason:
          'This Claude runtime cannot confirm safe cancellation of queued steering messages on Stop.',
      }
    if (
      this.pendingInput ||
      this.steeredInputs.size >= MAX_STEERING_INPUTS ||
      this.steeredInputs.has(request.inputId)
    )
      return {
        status: 'rejected',
        reason: 'This execution has no available steering input capacity.',
      }
    if (!isRequestUuid(request.inputId))
      return {
        status: 'rejected',
        reason: 'The steering message has an invalid native input identity.',
      }
    const duty = request.promptEnvelope.collaboration
    const scope = request.promptEnvelope.collaborationAuthorization
    if (
      Boolean(duty) !== Boolean(this.workflow) ||
      (duty &&
        (!scope ||
          duty.id !== this.workflow?.id ||
          duty.actor !== this.runtime.id ||
          scope.taskId !== duty.id ||
          scope.runId !== this.input.runId ||
          scope.actor !== this.runtime.id))
    )
      return {
        status: 'rejected',
        reason: 'The steering input does not belong to this execution duty.',
      }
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
          if (this.skillCatalogChangedDuringRun || !this.session)
            throw new Error('The native Skill catalog changed during this execution.')
          // oxlint-disable-next-line no-await-in-loop -- Read the same initialized Query's bounded command snapshot before this message can escape.
          const commands = await withDeadline(
            this.session.supportedCommands(),
            10_000,
            entry.signal,
          )
          const selected = envelope.skillInvocation.bindings.filter(
            (binding) => binding.agentId === 'claude',
          )
          const current = nativeSkillCatalog(
            'claude',
            this.input.cwd,
            this.runtime.executablePath,
            commands.filter((command) => selected.some((binding) => binding.name === command.name)),
          )
          if (selected.some((binding) => !current.some((candidate) => candidate.id === binding.id)))
            throw new Error('The steering Skill binding no longer matches the native catalog.')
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
          (reservation) => {
            let released = false
            let unregister: (() => void) | undefined
            const release = (): void => {
              if (released) return
              released = true
              try {
                reservation.release()
              } finally {
                entry.reservation = undefined
                entry.releaseReservation = undefined
                unregister?.()
              }
            }
            unregister = this.sessionScope.add(`steer_input_mem:${entry.request.inputId}`, release)
            entry.reservation = reservation
            entry.releaseReservation = release
          },
          {
            priority: 'next',
            prefix: envelope.collaboration
              ? collaborationInstructions(
                  envelope.collaboration,
                  envelope.collaborationAuthorization,
                  undefined,
                  { leadReadOnly: this.effectiveReadOnly && this.isLeadRoot },
                )
              : this.hasSourceReader
                ? frozenSourceInstructions
                : undefined,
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
        if (entry.yielded)
          entry.result.reject(
            new AgentExecutionError(
              'unknown_delivery',
              'Steering input delivery is unconfirmed.',
              false,
            ),
          )
        else
          entry.result.resolve({
            status: 'rejected',
            reason: 'The steering input could not be prepared.',
          })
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
    this.releaseExitedTask = Promise.resolve().then(async () => {
      await this.interruptTask
      const settledRoot = (): boolean =>
        this.actorObserved &&
        this.actorExited &&
        this.currentRequestMatched &&
        !this.rootObservationUnknown &&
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
      const terminalPlanProjectionFailed =
        await this.planCapture.verifyTerminalPlanOnExit(settledRoot)
      this.transportReleased = true
      this.projector.clearDeferredResult()
      this.sessionScope.dispose()
      const validInterruptedExit =
        this.actorObserved &&
        this.actorExited &&
        this.interruptedReaderClosed &&
        this.actorExitSignal === null &&
        (this.actorExitCode === 0 || this.actorExitCode === 1)
      const workConfirmed =
        (this.terminalKnown || this.permissionRefused || this.nativeNotStarted) &&
        !terminalPlanProjectionFailed &&
        !this.planCapture.workflowProjectionFailed &&
        !this.rootObservationUnknown &&
        (!this.session || this.readerEof || validInterruptedExit) &&
        !this.unfinishedSteering() &&
        !this.nativeWork.pending &&
        !this.permissionWait.waiting
      // Actor exit retires transport capacity; it does not prove unobserved
      // descendants or a missing native ending. Keep the recovery/work fence.
      if (
        workConfirmed ||
        (this.readerEof &&
          !this.unfinishedSteering() &&
          !this.nativeWork.pending &&
          !this.permissionWait.waiting) ||
        (!this.session && !this.actorObserved)
      ) {
        this.runtime.backgroundRuns.delete(this.input.runId)
        this.observation.abort()
      }
      const settleReason = this.inputWithheldError
        ? 'workflow_input_withheld'
        : this.permissionRefused || this.nativeNotStarted
          ? 'native_turn_not_started'
          : 'native_observation_released'
      if (!workConfirmed) {
        nativeEffectsUncertain(this.input, 'Native background completion could not be confirmed.')
      }
      this.kernel.reportNativeEffects(workConfirmed ? 'settled' : 'unknown', settleReason)
      await this.kernel.settle()
      nativeFileChangesSettled(this.input, workConfirmed ? 'settled' : 'unknown', settleReason)
      return undefined
    })
    this.runtime.backgroundDrains.add(this.releaseExitedTask)
    void this.releaseExitedTask.finally(() =>
      this.runtime.backgroundDrains.delete(this.releaseExitedTask!),
    )
    return this.releaseExitedTask
  }

  private isPostTerminalWakeDelegationAllowed(): boolean {
    return (
      this.isLeadRoot &&
      !this.input.isSideChat &&
      this.delegateRoleAllowed &&
      this.terminalKnown &&
      this.terminalOutcome === 'completed' &&
      this.foregroundReleased &&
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
    if (!this.actorObserved || this.actorExited) return Promise.resolve(true)
    const remainingMs = remainingStopBudgetMs(stopAbort)
    if (remainingMs <= 0) return Promise.resolve(false)
    return new Promise<boolean>((resolve) => {
      let clearTimer: (() => void) | undefined
      const done = (): void => {
        clearTimer?.()
        clearTimer = undefined
        this.actorExitWaiters.delete(done)
        resolve(this.actorExited)
      }
      clearTimer = this.sessionScope.setTimeout('actor_exit_wait', done, remainingMs)
      this.actorExitWaiters.add(done)
      if (this.actorExited) done()
    })
  }

  /** Bounded `user_stop` exit: awaits drain, Claude 2.1 PID exit (lock release), and query release. */
  private async awaitUserStopSettlement(stopAbort: RunStopAbortReason): Promise<boolean> {
    this.foregroundReleased = true
    this.closeInput()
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

  private startDrain(ownedIterator: AsyncIterator<SDKMessage>): Promise<void> {
    if (this.drainTask) return this.drainTask
    const drain = (async () => {
      let effectsKnown = false
      let readingNative = false
      let rootOutputTransferred = false
      try {
        while (true) {
          if (this.terminalKnown && !rootOutputTransferred) {
            // oxlint-disable-next-line no-await-in-loop -- One-time barrier precedes the first post-terminal SDK read.
            await this.input.host?.lifecycle?.waitForRootOutput?.()
            this.answer.discardProjection()
            rootOutputTransferred = true
          }
          readingNative = true
          const next = this.pendingRead ?? ownedIterator.next()
          this.pendingRead = undefined
          // oxlint-disable-next-line no-await-in-loop -- The native stream remains owned until actual EOF.
          const result = await next
          readingNative = false
          if (result.done) {
            // oxlint-disable-next-line no-await-in-loop -- Native EOF must include the one bounded Stop receipt before settling queued inputs.
            await this.interruptTask
            for (const event of this.projector.flushDeferredOnEof())
              this.input.host?.effects?.recordArchivedEvent?.(event)
            if (!this.terminalKnown && !this.permissionRefused && !this.nativeNotStarted)
              this.runtime.recordEvidence(this.input, this.resolvedSessionId, {
                kind: 'no_evidence',
                reason: 'The native stream closed without a matching Turn termination receipt.',
              })
            effectsKnown = true
            break
          }
          const hadEnded = this.terminalKnown
          for (const event of this.projector.projectMessage(result.value))
            this.input.host?.effects?.recordArchivedEvent?.(event)
          if (hadEnded) {
            // oxlint-disable-next-line no-await-in-loop -- One background body is durably sealed before reading the next SDK frame.
            await this.projector.backgroundReport(result.value)
          }
        }
      } catch {
        // L1: Exit code 0/1 (signal=null) after confirmed interrupt + matched interrupted result
        // + stdin close is normal settlement. A completed root exiting nonzero without EOF
        // stays unknown. Defer unknown/effectsUncertain to releaseExitedQuery on `close`.
        this.interruptedReaderClosed =
          readingNative &&
          this.terminalOutcome === 'interrupted' &&
          this.interruptRequested &&
          this.interruptConfirmed &&
          (!this.actorExited ||
            (this.actorExitSignal === null &&
              (this.actorExitCode === 0 || this.actorExitCode === 1))) &&
          !this.unfinishedSteering() &&
          !this.nativeWork.pending &&
          !this.permissionWait.waiting
        if (!this.interruptedReaderClosed) {
          nativeEffectsUncertain(this.input, 'Native background completion could not be confirmed.')
          if (!this.terminalKnown && !this.permissionRefused && !this.nativeNotStarted)
            this.runtime.recordEvidence(this.input, this.resolvedSessionId, {
              kind: 'no_evidence',
              reason: 'The native stream ended without a matching terminal receipt.',
            })
          this.reportUnknown(true)
        }
      } finally {
        this.closeInput()
        this.detachAbortListener()
        this.readerSettled = true
        this.readerEof = effectsKnown
        await this.releaseExitedQuery()
      }
    })()
    this.drainTask = drain
    this.runtime.backgroundDrains.add(drain)
    void drain.finally(() => this.runtime.backgroundDrains.delete(drain))
    return drain
  }

  private usesHookOnFailureBlock(): boolean {
    return (
      this.runtime.hookOnFailureSupported !== false &&
      (this.effectiveReadOnly ||
        this.delegateRoleAllowed ||
        this.sessionControlReadAllowed ||
        this.sessionControlCreateOrMessageAllowed ||
        this.sessionControlOrganizeAllowed ||
        this.sessionControlProposeLeadHandoffAllowed)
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
        this.isLeadRoot &&
          this.delegateRoleAllowed &&
          Boolean(this.input.promptEnvelope.compactRoster?.trim())
          ? { omitCompactRoster: true }
          : undefined,
      )) {
        rootYielded = true
        yield message
      }
      if (this.deliveryAttempted) yield* this.steeringMessages()
    } finally {
      if (!rootYielded && !suppressConfirmedUnsent?.())
        this.kernel.recordConfirmedUnsent(
          { kind: 'claude_root_not_yielded' },
          {
            executorId: this.nativeExecutorId,
            nativeSessionId: this.resolvedSessionId,
          },
        )
    }
  }

  /**
   * Executes one SDK Query attempt. Returns `true` strictly when a legacy Claude Code CLI
   * (e.g. 2.1.272) rejected `onFailure: "block"` during `initialize` before any turn was
   * delivered, after tearing down the failed attempt and caching capability absence so the
   * caller can perform a single fallback attempt without `onFailure: "block"`.
   */
  private async *runSessionAttempt(
    peerServer: ReturnType<typeof createClaudeTurnMcpServer>,
    hasDeferredMcpTools: boolean,
    attempt: 0 | 1,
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
    try {
      this.session = this.runtime.dependencies.query({
        prompt: this.createRootPromptStream(attemptAbort.signal, () => retryingHookCompatibility),
        options: {
          abortController: attemptAbort,
          cwd: this.input.cwd,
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
            child.once('close', (code, sig) => {
              actorClose.resolve()
              if (this.nativeActor !== child) return
              this.actorExitCode = code
              this.actorExitSignal = sig
              this.actorExited = true
              for (const wake of this.actorExitWaiters) wake()
              this.actorExitWaiters.clear()
              void this.releaseExitedQuery()
            })
            return child
          },
          canUseTool: permissionHandler(
            {
              cwd: this.input.cwd,
              permissionMode: this.effectivePermissionMode,
              readOnly: this.effectiveReadOnly,
              strictFrozenReadOnly: this.strictFrozenReadOnly,
              roleReadOnly: this.roleReadOnly,
              allowAskUserQuestion: this.allowLeadInteractiveQuestions,
              allowReadOnlySubagents: this.allowReadOnlySubagents,
              allowDeferredToolSearch: hasDeferredMcpTools,
              allowLeadProgressTools:
                this.isLeadRoot &&
                !this.input.delegationId &&
                !this.input.isSideChat &&
                !this.effectiveReadOnly,
              isTurnEnded: () => this.terminalKnown || this.transportReleased,
              requestPermission: this.input.host?.interactions?.requestPermission,
              requestUserInput: this.input.host?.interactions?.requestUserInput,
            },
            this.signal,
            this.permissionWait,
            this.nativePlanning
              ? (id, toolInput) => this.planCapture.handlePlanSubmissionPermission(id, toolInput)
              : undefined,
          ),
          ...(this.input.promptEnvelope.requestSessionTitle ||
          this.workflow ||
          this.hasSourceReader ||
          this.delegateRoleAllowed ||
          this.sessionControlReadAllowed ||
          this.sessionControlCreateOrMessageAllowed ||
          this.sessionControlOrganizeAllowed ||
          this.sessionControlProposeLeadHandoffAllowed
            ? {
                allowedTools: [
                  ...(this.input.promptEnvelope.requestSessionTitle &&
                  (this.input.subagentDepth ?? 0) === 0
                    ? [this.titleToolName]
                    : []),
                  ...(this.nativeReview ? [this.reviewToolName] : []),
                  ...(this.nativeInputResult &&
                  (this.mcpServerName === PACT_MCP_SERVER_NAMES.lead ||
                    this.mcpServerName === PACT_MCP_SERVER_NAMES.specialistReview)
                    ? [this.inputResultToolName]
                    : []),
                  ...(this.nativeRetention && this.mcpServerName === PACT_MCP_SERVER_NAMES.lead
                    ? [this.retentionToolName]
                    : []),
                  ...(this.nativeOpenPlanPublish &&
                  this.mcpServerName === PACT_MCP_SERVER_NAMES.lead
                    ? [this.publishPlanToolName]
                    : []),
                  ...(this.delegateRoleAllowed ? [this.delegateRoleToolName] : []),
                  ...(this.sessionControlReadAllowed ? this.sessionControlReadToolNames : []),
                  ...(this.sessionControlCreateOrMessageAllowed
                    ? this.sessionControlCreateOrMessageToolNames
                    : []),
                  ...(this.sessionControlOrganizeAllowed
                    ? [this.sessionControlOrganizeToolName]
                    : []),
                  ...(this.sessionControlProposeLeadHandoffAllowed
                    ? [this.sessionControlProposeLeadHandoffToolName]
                    : []),
                  ...(this.hasSourceReader
                    ? [`mcp__${this.mcpServerName}__read_collaboration_source`]
                    : []),
                ],
              }
            : {}),
          ...(this.nativePlanning
            ? {
                permissionMode: 'plan' as const,
                planModeInstructions: collaborationPlanningInstructions,
                tools: [
                  ...CLAUDE_WORKFLOW_READ_ONLY_TOOLS,
                  'Write',
                  'Edit',
                  'ExitPlanMode',
                  ...(hasDeferredMcpTools ? ['ToolSearch'] : []),
                ],
                disallowedTools: ['Agent'],
                strictMcpConfig: true,
              }
            : this.strictFrozenReadOnly
              ? {
                  permissionMode: 'default' as const,
                  tools: [
                    ...(this.allowLeadInteractiveQuestions
                      ? CLAUDE_WORKFLOW_READ_ONLY_TOOLS
                      : CLAUDE_READ_ONLY_TOOLS),
                    ...(this.allowReadOnlySubagents ? ['Agent'] : []),
                    ...(hasDeferredMcpTools ? ['ToolSearch'] : []),
                  ],
                  disallowedTools: this.allowReadOnlySubagents
                    ? [...CLAUDE_READ_ONLY_DISALLOWED_TOOLS]
                    : [...CLAUDE_READ_ONLY_DISALLOWED_TOOLS, 'Agent'],
                  ...(this.allowReadOnlySubagents
                    ? { agents: buildClaudeReadOnlySubagentDefinitions() }
                    : {}),
                  strictMcpConfig: true,
                }
              : this.roleReadOnly
                ? {
                    ...permissionOptions(this.effectivePermissionMode),
                    disallowedTools: this.allowReadOnlySubagents
                      ? [...CLAUDE_ROLE_READ_ONLY_DISALLOWED_TOOLS]
                      : [...CLAUDE_ROLE_READ_ONLY_DISALLOWED_TOOLS, 'Agent'],
                    ...(this.allowReadOnlySubagents
                      ? { agents: buildClaudeReadOnlySubagentDefinitions() }
                      : {}),
                  }
                : permissionOptions(this.input.permissionMode)),
          onElicitation: elicitationHandler(
            {
              requestUserInput: this.input.host?.interactions?.requestUserInput,
              allowElicitation: !this.effectiveReadOnly || this.allowLeadInteractiveQuestions,
            },
            this.signal,
            this.permissionWait,
          ),
          systemPrompt: (() => {
            const appendParts: string[] = []
            if (this.workflow) {
              appendParts.push(
                collaborationInstructions(this.workflow, this.authorization, undefined, {
                  leadReadOnly: this.effectiveReadOnly && this.isLeadRoot,
                }),
              )
            } else if (this.hasSourceReader) {
              appendParts.push(frozenSourceInstructions)
            }
            const roleInstructions = this.input.roleInstructions?.trim()
            if (roleInstructions) {
              appendParts.push(`Role instructions:\n${roleInstructions}`)
            }
            const compactRoster =
              this.isLeadRoot && this.delegateRoleAllowed
                ? this.input.promptEnvelope.compactRoster?.trim()
                : undefined
            if (compactRoster) {
              appendParts.push(compactRoster)
            }
            const append = appendParts.join('\n\n')
            return {
              type: 'preset' as const,
              preset: 'claude_code' as const,
              ...(append ? { append } : {}),
            }
          })(),
          hooks: this.planCapture.buildSdkHooks(),
          ...(this.workflow ||
          this.input.promptEnvelope.requestSessionTitle ||
          this.hasSourceReader ||
          this.delegateRoleAllowed ||
          this.sessionControlReadAllowed ||
          this.sessionControlCreateOrMessageAllowed ||
          this.sessionControlOrganizeAllowed ||
          this.sessionControlProposeLeadHandoffAllowed
            ? { mcpServers: { [this.mcpServerName]: peerServer } }
            : {}),
          persistSession: true,
          includePartialMessages: true,
          includeHookEvents: true,
          settingSources: ['user', 'project', 'local'],
          ...(this.input.nativeSessionId ? { resume: this.input.nativeSessionId } : {}),
          ...(!this.input.nativeSessionId ? { sessionId: this.resolvedSessionId } : {}),
          ...(this.input.model ? { model: this.input.model } : {}),
          ...runSettingsOptions(this.input),
          ...(this.showReasoningSummaries
            ? { thinking: { type: 'adaptive' as const, display: 'summarized' as const } }
            : {}),
        },
      })
      const createdSession = this.session
      this.runtime.activeSessions.add(createdSession)
      removeActiveSession = this.sessionScope.add(`active_session:${attempt}`, () => {
        this.runtime.activeSessions.delete(createdSession)
      })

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

      this.iterator = this.session[Symbol.asyncIterator]()
      if (this.speedInput) {
        this.speedDetail = await configureFastMode(
          this.session,
          () => this.nativeActor,
          this.input,
          this.signal,
          this.queryMemory,
          this.startupDeadline,
        )
        yield {
          agentId: 'claude',
          type: 'run.speed.resolved',
          requested: 'fast',
          ...(this.speedDetail ? { speed: 'standard' as const, detail: this.speedDetail } : {}),
        }
      }
      if (this.input.promptEnvelope.skillInvocation) {
        const selected = this.input.promptEnvelope.skillInvocation.bindings.filter(
          (entry) => entry.agentId === 'claude',
        )
        const commands = await withDeadline(
          this.session.supportedCommands(),
          Math.max(1, Math.min(10_000, this.startupDeadline - Date.now())),
          this.signal,
        )
        const current = nativeSkillCatalog(
          'claude',
          this.input.cwd,
          this.runtime.executablePath,
          commands.filter((entry) => selected.some((item) => item.name === entry.name)),
        )
        if (selected.some((entry) => !current.some((candidate) => candidate.id === entry.id)))
          throw new AgentExecutionError(
            'protocol_error',
            'The native Skill catalog changed before this task was sent.',
            false,
          )
        this.skillInput?.resolve(true)
      }
      if (this.permissionInput) {
        if (this.nativePlanning)
          await confirmNativeExecutionMode(
            this.session,
            this.signal,
            Math.max(1, this.startupDeadline - Date.now()),
            true,
          )
        else if (this.effectivePermissionMode === 'auto')
          await confirmAutoMode(
            this.session,
            this.signal,
            Math.max(1, this.startupDeadline - Date.now()),
          )
        else
          await confirmNativeExecutionMode(
            this.session,
            this.signal,
            Math.max(1, this.startupDeadline - Date.now()),
          )
        this.sessionStarted = true
        yield {
          agentId: 'claude',
          type: 'session.started',
          nativeSessionId: this.resolvedSessionId,
        }
        this.confirmPermissionInput?.(true)
      }
      if (this.recoveryInput) {
        let settings: RunEffectiveExecutionSettings | undefined
        const recoveryController = new AbortController()
        try {
          const activeSession = this.session
          settings = await withDeadline(
            (async () => {
              const initialization = await activeSession.initializationResult()
              const actual = await readRunSettings(
                this.nativeActor,
                AbortSignal.any([this.signal, recoveryController.signal]),
                this.queryMemory,
              )
              const permission = Reflect.get(initialization, 'current_permission_mode')
              const speed =
                actual.fastMode === true
                  ? 'fast'
                  : actual.fastMode === false ||
                      (this.input.speed === 'standard' && actual.fastModeDisabled)
                    ? 'standard'
                    : undefined
              if (
                !speed ||
                !actual.configurationSha256 ||
                typeof permission !== 'string' ||
                ![
                  'default',
                  'auto',
                  'plan',
                  'bypassPermissions',
                  'acceptEdits',
                  'dontAsk',
                ].includes(permission)
              )
                return undefined
              return {
                version: 1,
                provider: 'claude',
                model: actual.model,
                effort: { known: true, value: actual.effort },
                speed,
                permissionMode: this.input.permissionMode ?? 'native',
                configurationSha256: createHash('sha256')
                  .update(
                    JSON.stringify({ settings: actual.configurationSha256, permission, speed }),
                  )
                  .digest('hex'),
                provenance: 'claude_applied_settings',
              }
            })(),
            Math.max(1, Math.min(FAST_MODE_CHECK_TIMEOUT_MS, this.startupDeadline - Date.now())),
            this.signal,
          )
          if (settings)
            this.input.host?.recovery?.recordEffectiveSettings(settings, {
              executorId: this.nativeExecutorId,
              nativeSessionId: this.resolvedSessionId,
            })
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
          )
            throw error
          this.recoveryInput.resolve(true)
        } finally {
          recoveryController.abort()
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

      while (true) {
        // oxlint-disable-next-line no-await-in-loop
        const next = await nextWithCancellation(
          this.signal,
          (this.pendingRead = this.iterator.next()),
        )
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
        // Legacy Claude Code CLIs (such as the documented minimum 2.1.272) do not
        // advertise `hook_on_failure_supported: true` in `initialize`. The SDK held
        // the user prompt behind `promptHold`, so no turn was delivered; cache the
        // capability absence and retry once without `onFailure: "block"` while keeping
        // the in-process fail-closed PreToolUse guard active.
        retryingHookCompatibility = true
        this.runtime.hookOnFailureSupported = false
        const failedSession = this.session
        const hadActor = this.actorObserved
        const actorWasExited = this.actorExited
        this.session = undefined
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
        if (failedSession) {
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
    const peerServer = createClaudeTurnMcpServer({
      serverName: this.mcpServerName,
      input: this.input,
      workflow: this.workflow,
      authorization: this.authorization,
      hasSourceReader: this.hasSourceReader,
      sourceReader: this.sourceReader,
      sourceGrant: this.sourceGrant,
      nativeInputResult: this.nativeInputResult,
      nativeReview: this.nativeReview,
      nativeOpenPlanPublish: this.nativeOpenPlanPublish,
      nativeRetention: this.nativeRetention,
      leadReadOnly: this.effectiveReadOnly && this.isLeadRoot,
      delegateRoleAllowed: this.delegateRoleAllowed,
      sessionControlReadAllowed: this.sessionControlReadAllowed,
      sessionControlCreateOrMessageAllowed: this.sessionControlCreateOrMessageAllowed,
      sessionControlOrganizeAllowed: this.sessionControlOrganizeAllowed,
      sessionControlProposeLeadHandoffAllowed: this.sessionControlProposeLeadHandoffAllowed,
      consumeAdmittedSessionControlCall: (toolUseId, toolName, rawInput) =>
        this.planCapture.consumeAdmittedSessionControlCall(toolUseId, toolName, rawInput),
      sessionControlSignal: this.sessionControlAbort.signal,
      openPlanPublish: this.planCapture.openPlanPublish,
      permissionWait: this.permissionWait,
      isRetired: () =>
        this.runtime.disposed ||
        this.transportReleased ||
        this.terminalKnown ||
        this.foregroundReleased ||
        this.signal.aborted,
      isPostTerminalWakeDelegationAllowed: () => this.isPostTerminalWakeDelegationAllowed(),
      consumeAdmittedWakeDelegationCall: (toolUseId, args) =>
        this.planCapture.consumeAdmittedWakeDelegationCall(toolUseId, args),
      canRetainPlan: () =>
        !this.runtime.disposed &&
        !this.transportReleased &&
        !this.terminalKnown &&
        !this.signal.aborted &&
        !this.planCapture.retentionBlocked &&
        !this.planCapture.planPublication.plan &&
        !this.planCapture.inputResult &&
        !this.permissionWait.waiting,
      isDelegationSlotTaken: (capability) => this.planCapture.isDelegationSlotTaken(capability),
      recordValidatedDelegation: (args, toolUseId, capability) =>
        this.planCapture.recordValidatedDelegation(args, toolUseId, capability),
      recordRejectedDelegationCall: (toolUseId, args) =>
        this.planCapture.recordRejectedDelegationCall(toolUseId, args),
      recordValidatedInputResult: (outcome, toolUseId) =>
        this.planCapture.recordValidatedInputResult(outcome, toolUseId),
      stageOpenPlanChunk: (raw, toolUseId) => this.planCapture.stageOpenPlanChunk(raw, toolUseId),
    })

    try {
      this.planCapture.initializeMetadataBudget()
      this.kernel.bindExecutor(this.nativeExecutorId)
      if (!this.permissionInput && !this.speedInput) {
        this.sessionStarted = true
        yield {
          agentId: 'claude',
          type: 'session.started',
          nativeSessionId: this.resolvedSessionId,
        }
      }
      const hasDeferredMcpTools =
        this.sessionControlReadAllowed ||
        this.sessionControlCreateOrMessageAllowed ||
        this.sessionControlOrganizeAllowed ||
        this.sessionControlProposeLeadHandoffAllowed
      const retryWithoutHookBlock = yield* this.runSessionAttempt(
        peerServer,
        hasDeferredMcpTools,
        0,
      )
      if (retryWithoutHookBlock) {
        yield* this.runSessionAttempt(peerServer, hasDeferredMcpTools, 1)
      }
      if (this.terminalKnown) {
        const stopAbort = readRunStopAbortReason(this.signal)
        if (stopAbort?.reason === 'user_stop' && this.deliveryAttempted) {
          await this.awaitUserStopSettlement(stopAbort)
        }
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
      const failure = classifyAgentError(error)
      if (error instanceof PermissionModeRejectedError && !this.deliveryAttempted) {
        this.permissionRefused = true
        this.kernel.recordDispatch('rejected', this.resolvedSessionId, this.nativeExecutorId)
      }
      if (
        !this.turnStarted &&
        this.input.nativeSessionId &&
        error instanceof Error &&
        /^No conversation found with session ID:/iu.test(error.message)
      ) {
        this.nativeNotStarted = true
        this.kernel.recordDispatch('rejected', this.resolvedSessionId, this.nativeExecutorId)
        this.runtime.recordEvidence(this.input, this.resolvedSessionId, {
          kind: 'missing',
          source: 'native_error',
        })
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
        if (await this.awaitUserStopSettlement(stopAbort)) {
          return
        }
      }
      if (!this.terminalKnown && !this.permissionRefused && !this.nativeNotStarted)
        this.runtime.recordEvidence(this.input, this.resolvedSessionId, {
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
      if (!this.terminalKnown || !this.nativeWork.active || this.iteratorDone) this.closeInput()
      this.foregroundReleased = true
      this.sessionControlAbort.abort()
      this.planCapture.clearAdmittedSessionControlCalls()
      const emptyRejectedOwner =
        this.nativeNotStarted &&
        !this.inputWithheldError &&
        !this.observedBackgroundActivity &&
        !this.permissionWait.waiting
      if (this.session && this.iterator && !this.iteratorDone && !emptyRejectedOwner) {
        void this.startDrain(this.iterator)
      } else {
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
