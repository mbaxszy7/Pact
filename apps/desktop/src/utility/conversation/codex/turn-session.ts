import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

import type {
  CollaborationInputObservation,
  CollaborationRetainedPlan,
  CollaborationReviewObservation,
  NormalizedAgentEvent,
} from '@pact/contracts'

import { canonicalToolKey, resolveReadOnlyModeFlags, type AgentRunInput } from '@pact/agent-runtime'
import {
  awaitWithinStopBudget,
  createRunStopAbortReason,
  isRequestedStop,
  readRunStopAbortReason,
  RunLifecycleKernel,
  sanitizeNativeTerminalFailure,
  validateSourceGrant,
} from '@pact/agent-runtime'
import {
  LEAD_ROLE_ID,
  PACT_MCP_SERVER_NAMES,
  PACT_SKILL_WRITE_TOOL_NAMES,
  PACT_SKILL_READ_TOOL_NAMES,
  buildDelegateRoleToolDescription,
  collaborationInputOutcomeAllowed,
  collaborationOpenPlanPublishAllowed,
  collaborationPlanRetentionAllowed,
  isLeadProgressEligible,
  normalizeRunProgressSteps,
  resolvePactMcpServerName,
} from '@pact/contracts'
import { diagnosticEventSchema } from '@pact/contracts/diagnostics'

import type { CodexAppServerConnection } from '../codex-app-server-connection'

import { recordDiagnostic } from '../../../diagnostics/utility-log'
import { AgentAnswerAssembler } from '../agent-answer-assembler'
import {
  AgentExecutionError,
  classifyAgentError,
  isRequestedStopCancellationError,
  NativeCapacityError,
  NativeInputWithheldError,
  NativeThreadArchivedError,
  NativeThreadOccupiedError,
} from '../agent-execution-error'
import { trailPortFor } from '../code-trail-mcp'
import { mergeWorkflowInput, mergeWorkflowReview } from '../collaboration-answer'
import {
  collaborationInputResultAllowed,
  collaborationPlanMode,
  collaborationReadOnly,
  collaborationReviewMode,
} from '../collaboration-prompt'
import { enqueueDelegationAndSettle } from '../conversation-types'
import { NativeWorkingMemory } from '../native-working-memory'
import {
  isDelegatedSkillTurn,
  hasPactSkillWriteTools,
  hasPactSkillTools,
  isSkillReviewTier,
} from '../pact-skills/skill-mcp'
import { TurnResourceScope } from '../turn-resource-scope'
import { extractCodexTokenUsage } from '../usage-metrics-normalizer'
import { resolveCodexModelDefaults } from './connection-and-settings'
import { canDelegateOnCodexTurn } from './connection-capabilities'
import {
  buildCodexLeadDeveloperInstructionsField,
  createDeferredCodexLeadInstructionsRecorder,
  syncCodexLeadDeveloperInstructions,
} from './lead-instructions'
import { CodexTurnNativeObserver } from './native-event-observer'
import { openCodexThread, unsubscribeAndConfirmCodexThreadUnload } from './thread-open'
import {
  extractCodexToolInvocationArgs,
  CODEX_THREAD_RPC_TIMEOUT_MS,
  CODEX_TURN_ACCEPT_TIMEOUT_MS,
  CodexReasoningSummaryTracker,
  WINDOWS_CODEX_SANDBOX_POLICY_FAILURE_MESSAGE,
  acceptsCodexReroute,
  buildCodexRecoveryConfiguration,
  buildCodexRecoverySettings,
  buildCodexStartupRequest,
  buildCodexTurnStartParams,
  classifyCodexRpcError,
  cleanTitle,
  confirmPermissionMode,
  describeTool,
  isWindowsCodexSandboxPolicyError,
  observeThreadTitle,
  reasoningSummary,
  relayPermissionInputFromRun,
  resolveCodexThreadConfiguration,
  resolvedModelEvent,
  threadTitle,
  toolFailed,
  type CodexAdapterRuntime,
  type CodexLoadedThreadOwner,
  type CodexToolConfig,
  type NativeBackground,
} from './types'

export function codexSessionControlMask(
  scPort: Partial<import('@pact/agent-runtime').RunSessionControlPort> | undefined,
  lead: boolean,
  isSideChat: boolean,
  root: boolean,
) {
  return [
    scPort && !scPort.skillsOnly && !isSideChat && root ? '1' : '0',
    scPort?.canEnterWorktree && lead && !isSideChat && root ? '1' : '0',
    scPort?.canCreateOrMessage && lead && !isSideChat ? '1' : '0',
    scPort?.canOrganize && lead && !isSideChat ? '1' : '0',
    scPort?.canProposeLeadHandoff && !lead && !isSideChat ? '1' : '0',
    scPort?.canReadParentSession && isSideChat && root ? '1' : '0',
    scPort?.canSendParentMessage && isSideChat && root ? '1' : '0',
    scPort?.canExitWorktree && lead && !isSideChat && root ? '1' : '0',
    root && hasPactSkillTools(scPort) ? '1' : '',
    root && lead && !isSideChat && hasPactSkillWriteTools(scPort) ? 'w' : '',
  ].join('')
}
// The loaded catalog can serve a narrower caller. Each invocation still checks its live grant.
export function codexRequiresColdCatalog(
  owner: CodexLoadedThreadOwner,
  target: Pick<
    CodexLoadedThreadOwner,
    | 'mcpServerName'
    | 'sideChat'
    | 'taskControls'
    | 'codeTrail'
    | 'sessionControlMask'
    | 'delegateRoleDescription'
  >,
  strict: boolean,
) {
  return (
    owner.mcpServerName !== target.mcpServerName ||
    owner.sideChat !== target.sideChat ||
    (target.codeTrail && !owner.codeTrail) ||
    (target.taskControls && !owner.taskControls) ||
    (owner.sessionControlMask !== undefined &&
      owner.sessionControlMask !== target.sessionControlMask) ||
    (target.mcpServerName === PACT_MCP_SERVER_NAMES.lead &&
      !target.sideChat &&
      owner.delegateRoleDescription !== target.delegateRoleDescription) ||
    (strict && owner.loadedWithExternalMcpServers)
  )
}

/**
 * Explicit TurnSession FSM for a single Codex app-server Turn execution.
 *
 * Drives RunLifecycleKernel across PreLease -> BootstrappingSession ->
 * ReadyToDispatch -> DispatchedStreaming -> TerminalObserved | AbortRequested ->
 * DrainingEffects -> Settled, while preserving Codex CLI invariants C1-C7:
 * - C1: Notification & server-request listeners pre-registered before thread/start|resume & turn/start ACK.
 * - C2: Root settles only after rootTerminal and drained root/child operations.
 * - C3-C7: Zero-turn thread non-resumable handling, single turn/interrupt, thread/settings/update
 *   physical barrier, and strict sub-turn vs root-turn isolation.
 */
export class CodexTurnSession {
  readonly kernel: RunLifecycleKernel

  constructor(
    private readonly runtime: CodexAdapterRuntime,
    private readonly input: AgentRunInput,
    private readonly signal: AbortSignal,
  ) {
    this.kernel = new RunLifecycleKernel({
      agentId: 'codex',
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
    const rejectBeforeStart = async (error: Error): Promise<never> => {
      await this.kernel.settle()
      throw error
    }
    if (this.runtime.disposed || this.runtime.disposal)
      await rejectBeforeStart(
        new AgentExecutionError('agent_process_crash', 'Codex is shutting down.', false),
      )
    if (this.runtime.peerToolServer.hasSourceGrant())
      await rejectBeforeStart(
        new NativeCapacityError(
          'The previous native root still owns its frozen sources. No new task was submitted.',
        ),
      )
    const sourceReader = input.host?.workflow?.sourceReader
    const hasSourceReader = Boolean(sourceReader)
    const grantCheck = validateSourceGrant({
      runId: input.runId,
      nativeGeneration: input.nativeGeneration,
      hasSourceReader,
      sourceGrant: input.promptEnvelope.sourceGrant,
      readerIdentity: sourceReader?.identity,
    })
    if (!grantCheck.ok)
      await rejectBeforeStart(
        new AgentExecutionError(
          'protocol_error',
          grantCheck.reason ?? 'The source reader has no exact root owner.',
          false,
        ),
      )
    const sourceGrant = grantCheck.grant ? { ...grantCheck.grant } : undefined
    if (this.runtime.nativeBackground.size + this.runtime.nativeForkOwners.size >= 8)
      await rejectBeforeStart(
        new NativeCapacityError(
          'Codex has too many owned native background contexts. Wait for one to settle; no new task was submitted.',
        ),
      )
    if (this.runtime.running) {
      await rejectBeforeStart(
        new AgentExecutionError(
          'protocol_error',
          'This Codex connection already has an active Run.',
          false,
        ),
      )
    }
    if (this.runtime.disposed) {
      await rejectBeforeStart(
        new AgentExecutionError('agent_process_crash', 'Codex is shutting down.', false),
      )
    }
    if (signal.aborted) {
      const stopAbort = readRunStopAbortReason(signal)
      await rejectBeforeStart(
        isRequestedStop(stopAbort)
          ? new AgentExecutionError('user_stopped', 'Stopped by the user.', false)
          : new AgentExecutionError('agent_process_crash', 'Codex was interrupted.', false),
      )
    }

    const workflow = input.promptEnvelope.collaboration
    const roleId = input.roleId ?? LEAD_ROLE_ID
    const subagentDepth = input.subagentDepth ?? 0
    const isLeadRoot = roleId === LEAD_ROLE_ID && subagentDepth === 0
    const isSideChat = input.isSideChat === true
    this.runtime.running = true
    clearTimeout(this.runtime.idleTimer)
    this.runtime.idleTimer = undefined
    this.runtime.terminalEvidence.delete(input.runId)
    this.runtime.ephemeralTerminalRunIds.delete(input.runId)
    this.runtime.admitEvidenceCache()
    let connection: CodexAppServerConnection | undefined
    let recoveryConfiguration: { model: string; effort: string | null; policy: object } | undefined
    let threadId = input.nativeSessionId
    let turnId: string | undefined
    const delivery: {
      phase: 'before_dispatch' | 'possibly_delivered' | 'accepted' | 'terminal'
    } = { phase: 'before_dispatch' }
    let inputWithheldError: NativeInputWithheldError | undefined
    let lastSuggestedTitle: string | undefined
    let lastProgressStepsJson: string | undefined
    let peerReceipt: string | undefined
    let retryNotifications = 0
    let successfulCommands = 0
    let sandboxPolicyBlockedCommands = 0
    let lastSandboxPolicyCommandId: string | undefined
    const seenSandboxPolicyCommandIds = new Set<string>()
    let sandboxPolicyAbortTriggered = false
    const sandboxPolicyAbortController = new AbortController()
    const foregroundNotificationSignal = AbortSignal.any([
      signal,
      sandboxPolicyAbortController.signal,
    ])
    let foreignErrorNotifications = 0
    const effectiveInput: AgentRunInput = { ...input }
    const background: NativeBackground = {
      input: effectiveInput,
      sourceGrant,
      parents: new Map(),
      threads: new Set(),
      operations: new Set(),
      spawns: new Set(),
      interactions: new Set(),
      early: [],
      earlyBytes: 0,
      observation: new AbortController(),
      foregroundReleased: false,
      rootTerminal: false,
      rootNotStarted: false,
      reportedUnknown: false,
      untrackedWork: false,
      turns: new Map(),
      turnIds: new Set(),
      receivedRootForegroundSeq: 0,
      processedRootForegroundSeq: 0,
      observedSteerConsumptions: new Map(),
      steerInputIds: new Set(),
      foregroundCommands: new Map(),
      foregroundCommandBytes: 0,
      cancellationPending: false,
      stopRequested: false,
      rootInterruptAttempted: false,
      unknown: false,
      closed: false,
    }
    // Stop withdraws only the foreground's current interaction. Native child
    // and detached requests keep their separate observation owner.
    const foregroundInteractionSignal = AbortSignal.any([signal, background.observation.signal])
    let stoppedCommands: Map<string, string | undefined> | undefined
    let observerRef: CodexTurnNativeObserver | undefined
    const freezeForegroundCommands = (): void => {
      const stopAbort = readRunStopAbortReason(signal)
      this.kernel.requestAbort(stopAbort?.reason, stopAbort?.deadlineAt)
      background.stopRequested = true
      if (background.closed || stoppedCommands) return
      if (sourceGrant) this.runtime.peerToolServer.retireSourceReader(sourceGrant)
      stoppedCommands = background.rootTerminal ? new Map() : background.foregroundCommands
      background.foregroundCommands = new Map()
      background.foregroundCommandBytes = 0
      background.cancellationPending = true
      if (isRequestedStop(stopAbort) && background.primaryTurnId && !background.rootTerminal) {
        void observerRef?.maybeInterruptRoot(stoppedCommands, false, true, stopAbort.deadlineAt)
      }
    }
    const foregroundScope = new TurnResourceScope()
    const releaseScope = new TurnResourceScope()
    signal.addEventListener('abort', freezeForegroundCommands, { once: true })
    foregroundScope.add('codex_abort_listener', () => {
      signal.removeEventListener('abort', freezeForegroundCommands)
    })
    let provisionalThreadId: string | undefined
    let threadStartupDispatched = false
    let threadStartupCompleted = false
    let lateStartupRejection: Error | undefined
    let rootTurnRequested = false
    let foregroundTurnCompletedYielded = false
    const answer = new AgentAnswerAssembler(input.runId)
    const planMemory = releaseScope.trackReservation(
      'plan_memory',
      new NativeWorkingMemory().reserve(0),
    )
    let submittedPlan: { nativeId: string; text: string } | undefined
    let retainedPlan: CollaborationRetainedPlan | undefined
    let planOperationObserved = false
    let reviewResult: CollaborationReviewObservation | undefined
    let inputResult: CollaborationInputObservation | undefined
    let projectionFailure: unknown
    releaseScope.add('answer_and_plan_state', () => {
      answer.dispose()
      submittedPlan = undefined
      retainedPlan = undefined
    })
    if (sourceGrant) {
      releaseScope.add('source_reader', () =>
        this.runtime.peerToolServer.retireSourceReader(sourceGrant),
      )
    }
    const failProjection = (error: unknown): void => {
      if (projectionFailure) return
      const failure = classifyAgentError(error)
      projectionFailure = failure
      answer.dispose()
      input.host?.lifecycle?.recordOutputFailure?.(failure)
    }
    const projectOutput = <T>(project: () => T): T | undefined => {
      if (projectionFailure) return undefined
      try {
        return project()
      } catch (error) {
        failProjection(error)
        return undefined
      }
    }
    const capturePlan = (nativeId: string, text: string): void => {
      if (
        !isLeadRoot ||
        (!collaborationPlanMode(workflow, input.promptEnvelope.collaborationAuthorization) &&
          !collaborationOpenPlanPublishAllowed(
            workflow,
            input.promptEnvelope.collaborationAuthorization,
          ))
      )
        return
      projectOutput(() => {
        planMemory.resize(4096 + Buffer.byteLength(text) * 4 + text.length * 2)
        submittedPlan = { nativeId, text }
        input.host?.workflow?.recordPlan?.(submittedPlan)
      })
    }
    const observePlanOperation = (): void => {
      if (
        !isLeadRoot ||
        !collaborationPlanMode(workflow, input.promptEnvelope.collaborationAuthorization)
      )
        return
      planOperationObserved = true
      const terminal = this.runtime.terminalEvidence.get(input.runId)
      if (terminal?.output?.retainedPlan) {
        const { retainedPlan: _retired, ...output } = terminal.output
        this.runtime.terminalEvidence.set(input.runId, { ...terminal, output })
      }
      if (retainedPlan) {
        retainedPlan = undefined
        try {
          input.host?.workflow?.recordPlanUnavailable?.()
        } catch {
          // The in-memory intent is already invalid. A metadata failure cannot
          // change the native outcome or make this intent eligible for settlement.
        }
      }
    }
    const captureRetainedPlan = (nativeId: unknown): void => {
      const authorization = input.promptEnvelope.collaborationAuthorization
      if (
        !isLeadRoot ||
        signal.aborted ||
        background.cancellationPending ||
        planOperationObserved ||
        submittedPlan ||
        retainedPlan ||
        inputResult ||
        background.interactions.size ||
        !collaborationPlanRetentionAllowed(workflow, authorization) ||
        !authorization?.planReference ||
        typeof nativeId !== 'string' ||
        !nativeId ||
        nativeId.length > 1024
      )
        return
      const { sha256, bytes, chars } = authorization.planReference.document
      const candidate = { nativeId, sha256, bytes, chars }
      projectOutput(() => {
        planMemory.resize(4096 + Buffer.byteLength(JSON.stringify(candidate)) * 6)
        retainedPlan = candidate
      })
    }
    const captureReview = (verdict: CollaborationReviewObservation): void => {
      if (!collaborationReviewMode(workflow, input.promptEnvelope.collaborationAuthorization))
        return
      projectOutput(() => {
        reviewResult = mergeWorkflowReview(reviewResult, verdict)
        input.host?.workflow?.recordReview?.(reviewResult)
      })
    }
    const captureInputResult = (outcome: CollaborationInputObservation): void => {
      if (
        !workflow ||
        !collaborationInputResultAllowed(
          workflow,
          input.promptEnvelope.collaborationAuthorization,
        ) ||
        !collaborationInputOutcomeAllowed(
          workflow,
          input.promptEnvelope.collaborationAuthorization,
          outcome.outcome,
        )
      )
        return
      projectOutput(() => {
        inputResult = mergeWorkflowInput(inputResult, outcome)
        input.host?.workflow?.recordInputResult?.(outcome)
      })
    }
    background.release = () => {
      const terminal = this.runtime.terminalEvidence.get(input.runId)
      if (
        retainedPlan &&
        !planOperationObserved &&
        !submittedPlan &&
        (!inputResult || inputResult.outcome === 'explanation_only') &&
        !projectionFailure &&
        !signal.aborted &&
        background.rootTerminal &&
        !background.unknown &&
        !background.untrackedWork &&
        !background.cancellationPending &&
        !background.threads.size &&
        !background.operations.size &&
        !background.spawns.size &&
        !background.interactions.size &&
        !background.early.length &&
        terminal?.kind === 'ended' &&
        terminal.outcome === 'completed' &&
        terminal.output &&
        input.host?.workflow?.recordPlanRetained
      ) {
        const confirmed = { ...retainedPlan, confirmation: 'native_root_settled_v1' as const }
        try {
          input.host?.workflow?.recordPlanRetained?.(confirmed)
          this.runtime.terminalEvidence.set(input.runId, {
            ...terminal,
            output: { ...terminal.output, retainedPlan: confirmed },
          })
          this.runtime.admitEvidenceCache()
        } catch {
          // A missing final confirmation leaves workflow input pending. Native
          // completion, answer content and actual effects remain independent.
        }
      }
      releaseScope.dispose()
      if (background.unknown) {
        this.kernel.reportNativeEffects('unknown', 'native_observation_released')
      } else {
        this.kernel.reportNativeEffects(
          'settled',
          background.rootInputWithheld
            ? 'workflow_input_withheld'
            : background.rootNotStarted
              ? 'native_turn_not_started'
              : 'native_work_drained',
        )
      }
      void this.kernel.settle()
    }
    let wakeStopWaiter: (() => void) | undefined
    const notifyStopWaiter = (): void => {
      const wake = wakeStopWaiter
      wakeStopWaiter = undefined
      wake?.()
    }
    const pendingDelegationCommits: Promise<void>[] = []
    const captureDelegation = (
      nativeCallId: string,
      args: import('@pact/contracts').DelegateRoleInput,
    ): void => {
      const enqueue = input.host?.workflow?.enqueueDelegation
      if (!isLeadRoot || isSideChat || typeof enqueue !== 'function') return
      const receipt = peerReceipt
      pendingDelegationCommits.push(
        enqueueDelegationAndSettle({
          agentId: 'codex',
          sessionId: input.sessionId,
          runId: input.runId,
          nativeCallId,
          args,
          enqueue,
          hasEnqueued: input.host?.workflow?.hasEnqueuedDelegation,
          settle: (outcome) => {
            if (receipt) {
              this.runtime.peerToolServer.settleDelegationCommit(receipt, nativeCallId, outcome)
            }
          },
        }),
      )
    }
    const reasoningSummaries = new CodexReasoningSummaryTracker()
    const { strictFrozenReadOnly, roleReadOnly, effectiveReadOnly } = resolveReadOnlyModeFlags({
      strictFrozenReadOnly: input.strictFrozenReadOnly,
      readOnlyStage: collaborationReadOnly(
        workflow,
        input.promptEnvelope.collaborationAuthorization,
      ),
      isSideChat,
      turnWriteAccess: input.turnWriteAccess,
      roleCapability: input.roleCapability,
    })
    const mcpServerName = resolvePactMcpServerName({
      roleId,
      subagentDepth,
      hasReviewTool:
        collaborationReviewMode(workflow, input.promptEnvelope.collaborationAuthorization) ||
        collaborationInputResultAllowed(workflow, input.promptEnvelope.collaborationAuthorization),
      isSideChat,
      delegationId: input.delegationId,
    })
    const observer = new CodexTurnNativeObserver({
      runtime: this.runtime,
      kernel: this.kernel,
      input: effectiveInput,
      mcpServerName,
      signal,
      foregroundInteractionSignal,
      sourceGrant,
      background,
      delivery,
      answer,
      getConnection: () => connection,
      getThreadId: () => threadId,
      getTurnId: () => turnId,
      setTurnId: (nextTurnId) => {
        turnId = nextTurnId
      },
      getProvisionalThreadId: () => provisionalThreadId,
      setProvisionalThreadId: (nextThreadId) => {
        provisionalThreadId = nextThreadId
      },
      isThreadStartupDispatched: () => threadStartupDispatched,
      isForegroundTurnCompletedYielded: () => foregroundTurnCompletedYielded,
      getPeerReceipt: () => peerReceipt,
      getProjectionFailure: () => projectionFailure,
      setProjectionFailure: (err) => {
        projectionFailure = err
      },
      projectOutput,
      capturePlan,
      observePlanOperation,
      captureRetainedPlan,
      captureReview,
      captureInputResult,
      captureDelegation,
      getWorkflowArtifacts: () => ({ submittedPlan, reviewResult, inputResult }),
      onStateChanged: notifyStopWaiter,
    })
    observerRef = observer
    let handoffForegroundStream = (): void => {
      observer.handoffForegroundToBackground()
    }

    try {
      const expectedRecovery = input.host?.recovery?.expected
      connection = await this.runtime.connections.ensureConnection(input.cwd, signal)
      if (
        expectedRecovery &&
        (expectedRecovery.executorId !== connection.executorId ||
          expectedRecovery.nativeSessionId !== input.nativeSessionId)
      )
        throw new NativeInputWithheldError(
          'The original native executor or Session changed. The replacement input was withheld.',
        )
      const loadedOwner = input.nativeSessionId
        ? this.runtime.loadedThreadOwners.get(input.nativeSessionId)
        : undefined
      if (
        loadedOwner &&
        (loadedOwner.sessionId !== input.sessionId || loadedOwner.roleId !== roleId)
      ) {
        throw new AgentExecutionError(
          'protocol_error',
          'This Codex native Thread belongs to a different session role and cannot be cross-reused.',
          false,
        )
      }
      const peerToolUrl = await this.runtime.peerToolServer.start(mcpServerName, {
        sideChat: isSideChat,
      })
      const scPort = input.host?.sessionControl
      const delegatedSkills = isDelegatedSkillTurn(mcpServerName, scPort, input)
      const taskControl =
        input.runPurpose !== 'incremental_triage' &&
        isLeadRoot &&
        !isSideChat &&
        !input.promptEnvelope.collaboration &&
        !input.promptEnvelope.collaborationAuthorization
          ? input.host?.taskControl
          : undefined
      const codeTrail = trailPortFor(input)
      const sessionControlMask = codexSessionControlMask(
        scPort,
        roleId === LEAD_ROLE_ID,
        isSideChat,
        delegatedSkills || (!input.delegationId && subagentDepth === 0),
      )
      const computeDelegateRoleDescription = (nativeRootSupported: boolean): string | undefined =>
        nativeRootSupported &&
        mcpServerName === PACT_MCP_SERVER_NAMES.lead &&
        isLeadRoot &&
        !isSideChat
          ? buildDelegateRoleToolDescription(input.promptEnvelope.compactRoster)
          : undefined
      let delegateRoleDescription = computeDelegateRoleDescription(
        this.runtime.capabilities?.roleDelegation === 'supported',
      )
      let toolConfig: CodexToolConfig | undefined
      // Loaded Threads ignore resume config: each capability tier owns a stable physical endpoint,
      // and switching external MCP isolation or session-control capabilities on an already-loaded
      // Thread requires a clean cold reconnect BEFORE binding the final executor.
      let needsColdMcpReconnect = false
      if (loadedOwner) {
        needsColdMcpReconnect = codexRequiresColdCatalog(
          loadedOwner,
          {
            mcpServerName,
            sideChat: isSideChat,
            taskControls: Boolean(taskControl),
            codeTrail: Boolean(codeTrail),
            sessionControlMask,
            delegateRoleDescription,
          },
          strictFrozenReadOnly,
        )
        if (!needsColdMcpReconnect && loadedOwner.externalMcpDisabled !== strictFrozenReadOnly) {
          await this.runtime.connections.initializeConnection(connection, signal)
          toolConfig = await this.runtime.connections.pactToolConfig(
            connection,
            peerToolUrl,
            input.cwd,
            signal,
            input.permissionMode,
            {
              serverName: mcpServerName,
              targetThreadId: input.nativeSessionId,
              readOnly: effectiveReadOnly,
              strictFrozenReadOnly,
              roleReadOnly,
            },
          )
          needsColdMcpReconnect = toolConfig.hasExternalMcpServers
        }
      } else if (input.nativeSessionId && this.runtime.loadedThreadOwnersEvicted) {
        needsColdMcpReconnect = true
      }
      if (needsColdMcpReconnect) {
        if (expectedRecovery) {
          throw new NativeInputWithheldError(
            'The original native executor cannot switch Codex MCP sandbox configuration without reconnecting. The replacement input was withheld.',
          )
        }
        if (this.runtime.hasActiveBackgroundWork()) {
          throw new AgentExecutionError(
            'runtime_incompatible',
            'Cannot switch Codex MCP sandbox configuration while another background task is active on this connection.',
            false,
          )
        }
        this.runtime.connections.detachConnection(connection)
        await this.runtime.connections.closeConnection(
          connection,
          new Error('Codex connection reconnecting for MCP sandbox switch.'),
        )
        connection = await this.runtime.connections.ensureConnection(input.cwd, signal)
        toolConfig = undefined
      }
      this.kernel.bindExecutor(connection.executorId)
      await this.runtime.connections.initializeConnection(connection, signal)
      delegateRoleDescription = computeDelegateRoleDescription(
        this.runtime.capabilities?.roleDelegation === 'supported',
      )
      toolConfig ??= await this.runtime.connections.pactToolConfig(
        connection,
        peerToolUrl,
        input.cwd,
        signal,
        input.permissionMode,
        {
          serverName: mcpServerName,
          freshThread: !input.nativeSessionId,
          targetThreadId: input.nativeSessionId,
          readOnly: effectiveReadOnly,
          strictFrozenReadOnly,
          roleReadOnly,
        },
      )
      background.connection = connection
      this.runtime.nativeBackground.add(background)
      const capabilities = this.runtime.capabilities
      const canDelegate =
        mcpServerName === PACT_MCP_SERVER_NAMES.lead && canDelegateOnCodexTurn(capabilities, input)
      background.sourceReadForm =
        capabilities?.nativeSourceRead === 'supported' &&
        input.host?.workflow?.sourceReader?.readNativeRoot
          ? 'nativeRoot'
          : 'explicitGrant'
      peerReceipt = this.runtime.peerToolServer.beginTurn(
        'claude',
        false,
        workflow,
        subagentDepth === 0 && input.promptEnvelope.requestSessionTitle === true,
        sourceGrant,
        input.host?.workflow?.sourceReader,
        input.promptEnvelope.collaborationAuthorization,
        () =>
          !signal.aborted &&
          !background.rootTerminal &&
          !background.closed &&
          !background.cancellationPending &&
          !planOperationObserved &&
          !inputResult &&
          background.interactions.size === 0,
        {
          serverTier: mcpServerName,
          sideChat: isSideChat,
          roleId,
          subagentDepth,
          delegationId: input.delegationId,
          validateDelegation: canDelegate ? input.host?.workflow?.validateDelegation : undefined,
          enqueueDelegation: canDelegate ? input.host?.workflow?.enqueueDelegation : undefined,
          compactRoster: canDelegate ? input.promptEnvelope.compactRoster : undefined,
          codeTrail,
          taskControl: capabilities?.nativeTurnIdentity === 'supported' ? taskControl : undefined,
          sessionControl:
            capabilities?.nativeTurnIdentity === 'supported' &&
            (delegatedSkills ||
              (!input.delegationId &&
                subagentDepth === 0 &&
                ((!isSideChat &&
                  (mcpServerName === PACT_MCP_SERVER_NAMES.lead ||
                    mcpServerName === PACT_MCP_SERVER_NAMES.specialistDirect ||
                    isSkillReviewTier(mcpServerName, scPort))) ||
                  (isSideChat &&
                    (scPort?.canReadParentSession === true ||
                      scPort?.canSendParentMessage === true) &&
                    (mcpServerName === PACT_MCP_SERVER_NAMES.lead ||
                      mcpServerName === PACT_MCP_SERVER_NAMES.specialistDirect)))))
              ? input.host?.sessionControl
              : undefined,
          requireNativeTurnRoot: capabilities?.nativeTurnIdentity === 'supported',
        },
      )
      const activePeerReceipt = peerReceipt
      foregroundScope.add('peer_tool_turn', () =>
        this.runtime.peerToolServer.endTurn(activePeerReceipt),
      )
      let phasePolicy = toolConfig.settingsPolicy
      let confirmedForkPolicy: object | undefined
      const forceStartupPolicy = strictFrozenReadOnly || roleReadOnly
      const nativeConnection = connection
      observer.attachSubscriptions(nativeConnection, releaseScope)

      // Native resume preserves the installed stable capability for a loaded Thread.
      {
        if (input.nativeSessionId) {
          await this.runtime.connections.awaitSettingsBarrier(
            connection,
            input.nativeSessionId,
            signal,
          )
        }
        const activeConnection = connection
        const startupRequest = buildCodexStartupRequest(input, toolConfig, forceStartupPolicy)
        const opened = await openCodexThread({
          connection: activeConnection,
          nativeSessionId: input.nativeSessionId,
          signal,
          waitForLocalWriterRelease: this.runtime.writerReleaseTracker
            ? async (occupiedThreadId, waitSignal) => {
                const waitStartedAt = Date.now()
                const hash = createHash('sha256')
                  .update(occupiedThreadId)
                  .digest('hex')
                  .slice(0, 16)
                input.host?.lifecycle?.onPreparationWait?.(true)
                let released = false
                try {
                  released = await this.runtime.writerReleaseTracker!.waitForRelease(
                    occupiedThreadId,
                    activeConnection.executorId,
                    waitSignal,
                  )
                } finally {
                  input.host?.lifecycle?.onPreparationWait?.(false)
                }
                recordDiagnostic({
                  operation: 'native_check',
                  phase: waitSignal.aborted ? 'interrupted' : released ? 'completed' : 'timeout',
                  level: 'info',
                  scope: 'run',
                  sessionId: input.sessionId,
                  runId: input.runId,
                  agentId: 'codex',
                  ...(released || waitSignal.aborted ? {} : { code: 'native_session_occupied' }),
                  durationMs: Date.now() - waitStartedAt,
                  codexOccupied: {
                    nativeSessionHash: hash,
                    bindingGeneration: input.bindingGeneration ?? 1,
                    occupiedRecoveryMode: 'internal_retry',
                  },
                })
                return released
              }
            : undefined,
          tryAutoForkOccupied:
            input.host?.lifecycle?.commitOccupiedForkRebind && !expectedRecovery
              ? async (occupiedThreadId, forkSignal) => {
                  const forkStartedAt = Date.now()
                  const hash = createHash('sha256')
                    .update(occupiedThreadId)
                    .digest('hex')
                    .slice(0, 16)
                  input.host?.lifecycle?.onPreparationWait?.(true)
                  try {
                    try {
                      const readResp = await activeConnection.request(
                        'thread/read',
                        { threadId: occupiedThreadId, includeTurns: false },
                        { timeoutMs: 1_500, signal: forkSignal },
                      )
                      if (Reflect.get(readResp, 'error')) {
                        return { status: 'unavailable' }
                      }
                      const readResult = Reflect.get(readResp, 'result')
                      const readThread =
                        readResult && typeof readResult === 'object'
                          ? Reflect.get(readResult, 'thread')
                          : undefined
                      if (
                        !readThread ||
                        typeof readThread !== 'object' ||
                        Reflect.get(readThread, 'id') !== occupiedThreadId
                      ) {
                        return { status: 'unavailable' }
                      }
                      const statusObj = Reflect.get(readThread, 'status')
                      const statusType =
                        statusObj && typeof statusObj === 'object'
                          ? Reflect.get(statusObj, 'type')
                          : undefined
                      // Only silently auto-fork when thread/read positively proves `idle`.
                      // Cross-process writers appear as `notLoaded` on our own app-server and may
                      // still be actively mutating the workspace; require explicit user `fork_continue`.
                      if (statusType !== 'idle') {
                        const reportedStatus =
                          statusType === 'active'
                            ? 'active'
                            : statusType === 'notLoaded'
                              ? 'not_loaded'
                              : statusType === 'systemError'
                                ? 'system_error'
                                : 'unknown'
                        recordDiagnostic({
                          operation: 'native_check',
                          phase: 'blocked',
                          level: 'info',
                          scope: 'run',
                          sessionId: input.sessionId,
                          runId: input.runId,
                          agentId: 'codex',
                          code: 'native_session_occupied',
                          durationMs: Date.now() - forkStartedAt,
                          codexOccupied: {
                            nativeSessionHash: hash,
                            bindingGeneration: input.bindingGeneration ?? 1,
                            occupiedRemoteStatus: reportedStatus,
                          },
                        })
                        return { status: 'remote_active' }
                      }
                    } catch (readError) {
                      if (forkSignal.aborted) throw readError
                      return { status: 'unavailable' }
                    }
                    if (forkSignal.aborted) {
                      throw forkSignal.reason instanceof Error
                        ? forkSignal.reason
                        : new Error('Auto-fork cancelled.')
                    }

                    const cleanupUncommittedFork = async (uncommittedId: string) => {
                      const unloaded = await unsubscribeAndConfirmCodexThreadUnload(
                        activeConnection,
                        uncommittedId,
                        1_000,
                      )
                      if (!unloaded && this.runtime.connection === activeConnection) {
                        this.runtime.connections.rememberThread(uncommittedId)
                        this.runtime.loadedThreadOwnersEvicted = true
                      }
                    }

                    const forkConfig = Object.fromEntries(
                      Object.entries(toolConfig.config).filter(
                        ([key, value]) =>
                          key !== 'sandbox_workspace_write' ||
                          (value !== null && typeof value === 'object' && !Array.isArray(value)),
                      ),
                    )
                    const forkParams: Record<string, unknown> = {
                      threadId: occupiedThreadId,
                      cwd: input.cwd,
                      excludeTurns: true,
                      deferGoalContinuation: true,
                      config: {
                        ...forkConfig,
                        ...(input.effort ? { model_reasoning_effort: input.effort } : {}),
                      },
                      ...toolConfig.nativePolicy,
                      ...(input.model ? { model: input.model } : {}),
                      ...buildCodexLeadDeveloperInstructionsField(input),
                    }

                    let forkResp: object
                    try {
                      const forkOp = activeConnection.requestOwned('thread/fork', forkParams, {
                        timeoutMs: CODEX_THREAD_RPC_TIMEOUT_MS,
                        signal: forkSignal,
                        onLateReply: (lateMsg) => {
                          if (Reflect.get(lateMsg, 'error')) return
                          const lateRes = Reflect.get(lateMsg, 'result')
                          const lateThread =
                            lateRes && typeof lateRes === 'object'
                              ? Reflect.get(lateRes, 'thread')
                              : undefined
                          const lateId =
                            lateThread && typeof lateThread === 'object'
                              ? Reflect.get(lateThread, 'id')
                              : undefined
                          if (typeof lateId === 'string' && lateId && lateId !== occupiedThreadId) {
                            void cleanupUncommittedFork(lateId)
                          }
                        },
                      })
                      forkResp = await forkOp.result
                    } catch (forkError) {
                      if (forkSignal.aborted) throw forkError
                      return { status: 'unavailable' }
                    }
                    if (Reflect.get(forkResp, 'error')) return { status: 'unavailable' }
                    const forkResult = Reflect.get(forkResp, 'result')
                    const forkThread =
                      forkResult && typeof forkResult === 'object'
                        ? Reflect.get(forkResult, 'thread')
                        : undefined
                    const forkedThreadId =
                      forkThread && typeof forkThread === 'object'
                        ? Reflect.get(forkThread, 'id')
                        : undefined
                    if (
                      typeof forkedThreadId !== 'string' ||
                      !forkedThreadId ||
                      forkedThreadId === occupiedThreadId
                    ) {
                      return { status: 'unavailable' }
                    }
                    if (forkSignal.aborted) {
                      await cleanupUncommittedFork(forkedThreadId)
                      throw forkSignal.reason instanceof Error
                        ? forkSignal.reason
                        : new Error('Auto-fork cancelled before commit.')
                    }
                    let committed:
                      | { readonly ok: true; readonly bindingGeneration: number }
                      | { readonly ok: false }
                      | undefined
                    try {
                      confirmedForkPolicy = await this.runtime.connections.applyPermissionSettings(
                        activeConnection,
                        forkedThreadId,
                        phasePolicy,
                        forkSignal,
                        forkResp,
                        background,
                        () => observer.maybeSettle(),
                      )
                      forkSignal.throwIfAborted()
                      committed = input.host?.lifecycle?.commitOccupiedForkRebind?.({
                        oldNativeSessionId: occupiedThreadId,
                        newNativeSessionId: forkedThreadId,
                        executorId: activeConnection.executorId,
                      })
                    } catch (commitError) {
                      await cleanupUncommittedFork(forkedThreadId)
                      throw commitError
                    }
                    if (!committed?.ok) {
                      await cleanupUncommittedFork(forkedThreadId)
                      return { status: 'unavailable' }
                    }
                    recordDiagnostic({
                      operation: 'native_check',
                      phase: 'completed',
                      level: 'info',
                      scope: 'run',
                      sessionId: input.sessionId,
                      runId: input.runId,
                      agentId: 'codex',
                      durationMs: Date.now() - forkStartedAt,
                      codexOccupied: {
                        nativeSessionHash: hash,
                        bindingGeneration: committed.bindingGeneration,
                        occupiedRecoveryMode: 'auto_fork',
                        occupiedRemoteStatus: 'idle',
                      },
                    })
                    return {
                      status: 'forked',
                      response: forkResp,
                      forkedThreadId,
                      newBindingGeneration: committed.bindingGeneration,
                    }
                  } finally {
                    input.host?.lifecycle?.onPreparationWait?.(false)
                  }
                }
              : undefined,
          sendStartupAttempt: async (classifyRejection) => {
            threadStartupDispatched = false
            threadStartupCompleted = false
            const startupOp = activeConnection.requestOwned(
              startupRequest.method,
              startupRequest.params,
              {
                timeoutMs: CODEX_THREAD_RPC_TIMEOUT_MS,
                signal,
                // A-F4: If Stop/timeout aborted foreground after thread startup write and before reply,
                // bind the late reply to replay startup hooks, mark root Turn not started, and settle.
                onLateReply: (lateMessage) => {
                  if (background.closed || background.rootNotStarted) return
                  const lateError = Reflect.get(lateMessage, 'error')
                  if (lateError) {
                    lateStartupRejection = classifyRejection(lateError)
                    let evidenceFailed = false
                    try {
                      if (
                        background.foregroundReleased &&
                        input.nativeSessionId &&
                        lateStartupRejection instanceof AgentExecutionError &&
                        lateStartupRejection.kind === 'context_resume_failed' &&
                        !(lateStartupRejection instanceof NativeThreadArchivedError)
                      ) {
                        input.host?.lifecycle?.recordNativeEvidence?.({
                          kind: 'missing',
                          source: 'native_error',
                          identity: this.runtime.runIdentity(input, input.nativeSessionId),
                        })
                      }
                    } catch {
                      evidenceFailed = true
                    }
                    const isExplicitStartupRejection =
                      lateStartupRejection instanceof NativeThreadArchivedError ||
                      lateStartupRejection instanceof NativeThreadOccupiedError ||
                      (lateStartupRejection instanceof AgentExecutionError &&
                        lateStartupRejection.kind === 'context_resume_failed')
                    const mustLockUnknown =
                      evidenceFailed ||
                      !isExplicitStartupRejection ||
                      background.interactions.size > 0 ||
                      background.operations.size > 0 ||
                      background.spawns.size > 0 ||
                      background.turns.size > 0 ||
                      background.foregroundCommands.size > 0
                    if (background.foregroundReleased && mustLockUnknown) {
                      observer.reportUnknown(lateStartupRejection.message)
                    }
                    observer.markRootNotStartedIfUnsent(input.nativeSessionId)
                    observer.maybeSettle()
                    return
                  }
                  const lateResult = Reflect.get(lateMessage, 'result')
                  const lateThread =
                    lateResult && typeof lateResult === 'object'
                      ? Reflect.get(lateResult, 'thread')
                      : null
                  const lateThreadId =
                    lateThread && typeof lateThread === 'object'
                      ? Reflect.get(lateThread, 'id')
                      : undefined
                  if (
                    typeof lateThreadId === 'string' &&
                    lateThreadId &&
                    lateThreadId.length <= 1024 &&
                    (!input.nativeSessionId || input.nativeSessionId === lateThreadId) &&
                    (!provisionalThreadId || provisionalThreadId === lateThreadId)
                  ) {
                    threadId = lateThreadId
                    background.primaryThreadId = lateThreadId
                    const existingLateOwner = this.runtime.loadedThreadOwners.get(lateThreadId)
                    this.runtime.connections.rememberThreadOwner(
                      lateThreadId,
                      existingLateOwner ?? {
                        sessionId: input.sessionId,
                        roleId,
                        mcpServerName,
                        externalMcpDisabled: strictFrozenReadOnly,
                        loadedWithExternalMcpServers:
                          !strictFrozenReadOnly && toolConfig.hasExternalMcpServers,
                        sideChat: isSideChat,
                        taskControls: Boolean(taskControl),
                        codeTrail: Boolean(codeTrail),
                        sessionControlMask,
                        delegateRoleDescription,
                      },
                    )
                    observer.drainPendingOwnedFacts(false)
                    observer.markRootNotStartedIfUnsent(lateThreadId)
                    observer.maybeSettle()
                  } else {
                    observer.reportUnknown(
                      'Codex late thread startup reply carried an invalid or mismatched thread identity.',
                    )
                    observer.markRootNotStartedIfUnsent(input.nativeSessionId)
                    observer.maybeSettle()
                  }
                },
              },
            )
            threadStartupDispatched = startupOp.requestId !== null
            void startupOp.physicalCompletion
              .then((completion) => {
                if (completion === 'not_sent') {
                  observer.markRootNotStartedIfUnsent(input.nativeSessionId)
                  observer.maybeSettle()
                }
                return undefined
              })
              .catch(() => undefined)
            const reply = await startupOp.result
            threadStartupCompleted = true
            return reply
          },
          onUnarchiveLateReply: () => {
            observer.markRootNotStartedIfUnsent(input.nativeSessionId)
            observer.maybeSettle()
          },
          onExplicitRejection: () => {
            observer.markRootNotStartedIfUnsent(input.nativeSessionId)
          },
          onUnarchiveDispatched: (physicalCompletion) => {
            if (!input.nativeSessionId) return
            const barrierKey = `${activeConnection.executorId}:${input.nativeSessionId}`
            const done = physicalCompletion.then(
              () => undefined,
              () => undefined,
            )
            const entry = {
              executorId: activeConnection.executorId,
              threadId: input.nativeSessionId,
              done,
            }
            this.runtime.pendingSettingsBarriers.set(barrierKey, entry)
            background.interactions.add(done)
            void done.finally(() => {
              if (this.runtime.pendingSettingsBarriers.get(barrierKey) === entry) {
                this.runtime.pendingSettingsBarriers.delete(barrierKey)
              }
              background.interactions.delete(done)
              observer.maybeSettle()
              this.runtime.connections.scheduleIdleDisconnect()
            })
          },
        })
        const message = opened.message
        const autoForkedThreadId = opened.autoForkedThreadId
        if (opened.newBindingGeneration !== undefined) {
          effectiveInput.bindingGeneration = opened.newBindingGeneration
        }
        if (autoForkedThreadId) {
          effectiveInput.nativeSessionId = autoForkedThreadId
        }
        const result = Reflect.get(message, 'result')
        const thread = result && typeof result === 'object' ? Reflect.get(result, 'thread') : null
        const resolvedModel =
          result && typeof result === 'object' ? Reflect.get(result, 'model') : undefined
        const resolvedEffort =
          result && typeof result === 'object' ? Reflect.get(result, 'reasoningEffort') : undefined
        const resolvedThreadId =
          thread && typeof thread === 'object' ? Reflect.get(thread, 'id') : undefined
        if (typeof resolvedThreadId !== 'string') {
          throw new AgentExecutionError('protocol_error', 'Codex returned no Thread ID.', false)
        }
        const expectedThreadId = autoForkedThreadId ?? input.nativeSessionId
        if (expectedThreadId && expectedThreadId !== resolvedThreadId) {
          observer.markRootNotStartedIfUnsent(expectedThreadId)
          // S3-F7: Thread ID mismatch is a protocol contradiction, NOT proof the saved thread is missing.
          throw new AgentExecutionError(
            'protocol_error',
            'Codex resumed a different native Thread. The original binding was preserved.',
            false,
          )
        }
        if (provisionalThreadId && provisionalThreadId !== resolvedThreadId)
          throw new AgentExecutionError(
            'protocol_error',
            'Codex returned a Thread different from its startup interaction.',
            false,
          )
        threadId = resolvedThreadId
        background.primaryThreadId = threadId
        const existingLoadedOwner = this.runtime.loadedThreadOwners.get(resolvedThreadId)
        this.runtime.connections.rememberThreadOwner(
          resolvedThreadId,
          existingLoadedOwner ?? {
            sessionId: input.sessionId,
            roleId,
            mcpServerName,
            externalMcpDisabled: strictFrozenReadOnly,
            loadedWithExternalMcpServers: !strictFrozenReadOnly && toolConfig.hasExternalMcpServers,
            sideChat: isSideChat,
            taskControls: Boolean(taskControl),
            codeTrail: Boolean(codeTrail),
            sessionControlMask,
            delegateRoleDescription,
          },
        )
        observer.replayEarly()
        let appliedPolicy: object
        try {
          if (!phasePolicy && toolConfig.resolveStartupPolicy)
            phasePolicy = toolConfig.resolveStartupPolicy(message)
          if (autoForkedThreadId && confirmedForkPolicy) appliedPolicy = confirmedForkPolicy
          else if (input.nativeSessionId || forceStartupPolicy)
            appliedPolicy = await this.runtime.connections.applyPermissionSettings(
              connection,
              resolvedThreadId,
              phasePolicy,
              signal,
              message,
              background,
              () => observer.maybeSettle(),
              !!toolConfig.resolveStartupPolicy,
            )
          else {
            const readback = confirmPermissionMode(message, input.permissionMode)
            toolConfig.rememberNative?.(readback)
            appliedPolicy = readback
          }
        } catch (error) {
          background.rootNotStarted = true
          this.kernel.recordDispatch('rejected', resolvedThreadId, connection.executorId)
          throw error
        }
        const priorConfig = this.runtime.loadedThreadConfigurations.get(resolvedThreadId)
        // A resume can echo a sticky override. Only a fresh thread/start, an existing
        // baseline, or this connection's native config/catalog can establish defaults.
        const startupModel =
          typeof resolvedModel === 'string' && resolvedModel ? resolvedModel : undefined
        const startupEffort =
          typeof resolvedEffort === 'string' || resolvedEffort === null ? resolvedEffort : undefined
        let defaultModel = priorConfig?.defaultModel
        let defaultEffort = priorConfig?.defaultEffort
        if (!defaultModel && !expectedThreadId) {
          defaultModel = startupModel
          defaultEffort = startupEffort
        }
        let model = input.model ?? defaultModel
        let effort = input.effort ?? (model === defaultModel ? defaultEffort : undefined)
        if ((!model && expectedThreadId) || (input.model && effort === undefined)) {
          const native = toolConfig.nativeDefaults
          try {
            const selected = await resolveCodexModelDefaults(
              connection,
              defaultModel ? undefined : native,
              input.model,
              signal,
            )
            model = selected.model
            effort = input.effort ?? selected.effort
            if (!input.model) {
              defaultModel = selected.model
              defaultEffort = selected.effort
            }
          } catch (error) {
            signal.throwIfAborted()
            if (!input.model) {
              if (expectedThreadId) {
                if (error instanceof AgentExecutionError) throw error
                throw new AgentExecutionError(
                  'runtime_incompatible',
                  'Codex could not verify the default model for this resumed thread. Nothing was submitted.',
                  false,
                )
              }
              model = startupModel
              effort = input.effort ?? startupEffort
            }
            // Unknown explicit-model effort stays unknown for recovery and null on the wire.
          }
        }
        if (model) {
          const configuration = resolveCodexThreadConfiguration(input, {
            model,
            reasoningEffort: effort,
          })
          this.runtime.connections.rememberThread(resolvedThreadId, {
            ...configuration,
            ...(defaultModel ? { defaultModel, defaultEffort } : {}),
            sessionId: input.sessionId,
            roleId,
            mcpServerName,
          })
          recoveryConfiguration = buildCodexRecoveryConfiguration(
            input,
            configuration.model,
            effort,
            appliedPolicy,
          )
          yield* resolvedModelEvent(configuration)
        } else {
          this.runtime.connections.rememberThread(resolvedThreadId)
        }
        yield { agentId: 'codex', type: 'session.started', nativeSessionId: threadId }
        observeThreadTitle(thread, input.host?.lifecycle?.observeNativeTitle)
        const existingTitle = threadTitle(thread)
        if (existingTitle) {
          lastSuggestedTitle = existingTitle
          yield { agentId: 'codex', type: 'session.title.updated', title: existingTitle }
        }
      }

      if (!threadId) {
        throw new AgentExecutionError('protocol_error', 'Codex returned no Thread ID.', false)
      }
      const confirmedThreadId = threadId
      const leadSync = await syncCodexLeadDeveloperInstructions({
        connection,
        input: effectiveInput,
        threadId: confirmedThreadId,
        bindingGeneration: effectiveInput.bindingGeneration ?? 1,
        wasExistingThread: Boolean(input.nativeSessionId),
        timeoutMs: CODEX_THREAD_RPC_TIMEOUT_MS,
        signal,
        classifyRpcError: classifyCodexRpcError,
      })
      const recordDeferredLeadInstructions = createDeferredCodexLeadInstructionsRecorder(
        effectiveInput,
        confirmedThreadId,
        leadSync,
      )
      this.runtime.preflightPrompt({ ...effectiveInput, nativeSessionId: confirmedThreadId })
      if (input.promptEnvelope.skillInvocation) {
        const selected = input.promptEnvelope.skillInvocation.bindings.filter(
          (entry) => entry.agentId === 'codex',
        )
        const current = await this.runtime.discoverSkills(input.cwd, signal)
        if (selected.some((entry) => !current.some((candidate) => candidate.id === entry.id)))
          throw new AgentExecutionError(
            'protocol_error',
            'The native Skill catalog changed before this task was sent.',
            false,
          )
      }
      const acceptanceDeadline = Date.now() + CODEX_TURN_ACCEPT_TIMEOUT_MS
      const modeConfiguration = this.runtime.loadedThreadConfigurations.get(threadId)
      const modeModel = input.model ?? modeConfiguration?.model
      if (!modeModel)
        throw new AgentExecutionError(
          'runtime_incompatible',
          'Codex did not resolve the model required by its native collaboration mode. Nothing was submitted.',
          false,
        )
      const speed = await this.runtime.connections.resolveTurnSpeed(
        connection,
        input.speed ?? 'native',
        modeModel,
        signal,
        acceptanceDeadline,
      )
      const recoverySettings =
        input.host?.recovery && recoveryConfiguration
          ? buildCodexRecoverySettings(
              input,
              recoveryConfiguration,
              modeModel,
              speed.serviceTier,
              workflow,
            )
          : undefined
      if (recoverySettings && input.host?.recovery) {
        input.host.recovery.recordEffectiveSettings(recoverySettings, {
          executorId: connection.executorId,
          nativeSessionId: threadId,
        })
      }
      if (
        input.host?.recovery?.expected &&
        (!recoverySettings ||
          !isDeepStrictEqual(recoverySettings, input.host?.recovery.expected.settings))
      )
        throw new NativeInputWithheldError(
          'The native execution settings could not be confirmed unchanged. The replacement input was withheld.',
        )
      await this.runtime.connections.awaitSettingsBarrier(connection, threadId, signal)
      // S3-F5: Construct complete turn/start params BEFORE calling requestOwned / setting
      // rootTurnRequested so a retired FrozenSourceReader throw never strands an unsent observer.
      const turnStartParams = buildCodexTurnStartParams({
        threadId,
        input,
        workflow,
        authorization: input.promptEnvelope.collaborationAuthorization,
        sourceReader: input.host?.workflow?.sourceReader,
        sourceReadForm: background.sourceReadForm ?? 'explicitGrant',
        withSourceCallable: (text) => this.runtime.withSourceCallable(text, mcpServerName),
        phasePolicy,
        readOnly: effectiveReadOnly,
        modeModel,
        modeEffort: modeConfiguration?.effort,
        serviceTier: speed.serviceTier,
        omitCompactRoster: !canDelegate,
        leadInstructionFallbackText: leadSync.fallbackInputText,
      })
      const rootOperation = connection.requestOwned('turn/start', turnStartParams, {
        timeoutMs: Math.max(1, acceptanceDeadline - Date.now()),
        signal,
        canDispatch: input.host?.recovery?.expected
          ? () => {
              if (input.host?.recovery?.canDispatch?.() === true) return true
              inputWithheldError = new NativeInputWithheldError(
                'The replacement authority changed before native input delivery.',
              )
              background.rootInputWithheld = true
              observer.markRootNotStartedIfUnsent(threadId)
              return false
            }
          : undefined,
        onDispatch: () => {
          try {
            this.kernel.recordDispatch('possibly_sent', threadId, nativeConnection.executorId)
          } catch (error) {
            if (error instanceof NativeInputWithheldError) {
              inputWithheldError = error
              background.rootInputWithheld = true
              observer.markRootNotStartedIfUnsent(threadId)
            }
            throw error
          }
          delivery.phase = 'possibly_delivered'
        },
        // S3-F4 & A-F3: Unified late-ACK binding through bindRootTurn so identity persistence,
        // arrival-order fact replay, and one-shot Stop interruption share one transition.
        onLateReply: (lateMessage) => {
          if (background.closed || background.rootNotStarted) return
          const lateTurnError = Reflect.get(lateMessage, 'error')
          if (lateTurnError) {
            if (!background.primaryTurnId) {
              const classified = classifyCodexRpcError(lateTurnError, 'Codex rejected turn/start.')
              lateStartupRejection = classified
              if (background.foregroundReleased) {
                observer.reportUnknown(classified.message)
              }
              observer.markRootNotStartedIfUnsent(threadId)
              observer.maybeSettle()
            }
            return
          }
          const lateResult = Reflect.get(lateMessage, 'result')
          const lateTurn =
            lateResult && typeof lateResult === 'object' ? Reflect.get(lateResult, 'turn') : null
          const lateTurnId =
            lateTurn && typeof lateTurn === 'object' ? Reflect.get(lateTurn, 'id') : undefined
          if (typeof lateTurnId !== 'string' || !lateTurnId || lateTurnId.length > 1024) {
            observer.reportUnknown('Codex late turn/start reply carried an invalid Turn identity.')
            observer.releaseRootStartupEarly()
            observer.maybeSettle()
            return
          }
          if (observer.bindRootTurn(lateTurnId, 'late_ack')) {
            recordDeferredLeadInstructions()
          }
        },
      })
      rootTurnRequested = rootOperation.requestId !== null
      {
        const recovery = input.host?.recovery
        const identity = { executorId: connection.executorId, nativeSessionId: threadId }
        const requestId = rootOperation.requestId
        // Only the actual writer's joined result proves that this exact root
        // frame never reached stdin. RPC rejection/EOF/timeout is insufficient.
        void rootOperation.physicalCompletion
          .then((completion) => {
            if (completion === 'not_sent') {
              observer.markRootNotStartedIfUnsent(threadId)
              if (recovery && requestId !== null) {
                recovery.recordConfirmedUnsent(
                  { kind: 'codex_root_frame_not_written', requestId },
                  identity,
                )
              }
              observer.maybeSettle()
            }
            return undefined
          })
          .catch(() => undefined)
      }
      const turnResponse = await rootOperation.result
      const turnRpcError = Reflect.get(turnResponse, 'error')
      if (turnRpcError) {
        delivery.phase = 'before_dispatch'
        if (!background.primaryTurnId) observer.markRootNotStartedIfUnsent(threadId)
        throw classifyCodexRpcError(turnRpcError, 'Codex rejected turn/start.')
      }
      const turnResult = Reflect.get(turnResponse, 'result')
      const turn =
        turnResult && typeof turnResult === 'object' ? Reflect.get(turnResult, 'turn') : null
      const resolvedTurnId = turn && typeof turn === 'object' ? Reflect.get(turn, 'id') : undefined
      if (typeof resolvedTurnId !== 'string') {
        throw new AgentExecutionError('protocol_error', 'Codex returned no Turn ID.', false)
      }
      if (!observer.bindRootTurn(resolvedTurnId, 'ack')) {
        turnId = undefined
        background.primaryTurnId = undefined
        throw new AgentExecutionError(
          'protocol_error',
          'Codex acknowledged a different Turn from its confirmed user message identity.',
          false,
        )
      }
      recordDeferredLeadInstructions()
      const isTurnRootCurrent = () =>
        this.runtime.connection === nativeConnection &&
        nativeConnection.isOpen &&
        !this.runtime.disposed &&
        !background.closed &&
        !background.rootTerminal &&
        !signal.aborted
      if (peerReceipt && !background.rootTerminal) {
        this.runtime.peerToolServer.bindNativeTurnRoot(
          peerReceipt,
          { executorId: connection.executorId, threadId, turnId: resolvedTurnId },
          isTurnRootCurrent,
        )
      }
      if (
        sourceGrant &&
        (background.sourceReadForm === 'nativeRoot' ||
          capabilities?.nativeTurnIdentity === 'supported') &&
        !background.rootTerminal
      )
        this.runtime.peerToolServer.bindNativeSourceRoot(
          sourceGrant,
          { executorId: connection.executorId, threadId, turnId: resolvedTurnId },
          isTurnRootCurrent,
        )
      delivery.phase = 'accepted'
      const activeConnection = connection
      let lastForegroundMessage: object | undefined
      let awaitingSteerAtTerminal = false
      const streamDrainWaiters = new Set<{ target: number; resolve: (drained: boolean) => void }>()
      const notifyStreamDrainWaiters = (): void => {
        for (const waiter of streamDrainWaiters) {
          if (background.processedRootForegroundSeq >= waiter.target) {
            streamDrainWaiters.delete(waiter)
            waiter.resolve(true)
          }
        }
      }
      const flushAllStreamDrainWaiters = (drained: boolean): void => {
        for (const waiter of streamDrainWaiters) {
          streamDrainWaiters.delete(waiter)
          waiter.resolve(drained)
        }
      }
      const finishForegroundNotification = (): void => {
        if (!lastForegroundMessage) return
        const completed = lastForegroundMessage
        lastForegroundMessage = undefined
        observer.markForegroundNotificationProcessed(completed)
        notifyStreamDrainWaiters()
      }
      handoffForegroundStream = (): void => {
        const clean = observer.handoffForegroundToBackground()
        background.waitForBufferedStreamDrain = undefined
        flushAllStreamDrainWaiters(clean)
      }
      // Install before yielding `turn.started` so any steer dispatched immediately after
      // turn admission observes pre-response root outputs and terminal handoff cleanly.
      background.waitForBufferedStreamDrain = async (
        waitSignal?: AbortSignal,
        inputId?: string,
      ): Promise<boolean> => {
        if (awaitingSteerAtTerminal) {
          observer.flushReadySteerConsumptions(true)
          return true
        }
        if (background.foregroundReleased) {
          return background.foregroundHandedOffCleanly === true
        }
        if (waitSignal?.aborted || background.closed || !activeConnection.isOpen) {
          return false
        }
        const observed = inputId ? background.observedSteerConsumptions.get(inputId) : undefined
        const target = observed ? observed.afterSeq : background.receivedRootForegroundSeq
        if (background.processedRootForegroundSeq >= target) {
          observer.flushReadySteerConsumptions(false)
          return true
        }
        return await new Promise<boolean>((resolveWait) => {
          const finish = (drained: boolean): void => {
            waitSignal?.removeEventListener('abort', onAbort)
            streamDrainWaiters.delete(entry)
            resolveWait(drained)
          }
          const onAbort = (): void => finish(false)
          const entry = { target, resolve: finish }
          streamDrainWaiters.add(entry)
          waitSignal?.addEventListener('abort', onAbort, { once: true })
          if (awaitingSteerAtTerminal || background.processedRootForegroundSeq >= target) {
            observer.flushReadySteerConsumptions(false)
            finish(true)
          } else if (background.foregroundReleased) {
            finish(background.foregroundHandedOffCleanly === true)
          }
        })
      }

      yield {
        agentId: 'codex',
        type: 'run.speed.resolved',
        requested: input.speed ?? 'native',
        ...(speed.serviceTier === 'default' ? { speed: 'standard' as const } : {}),
        ...(speed.detail ? { detail: speed.detail } : {}),
      }
      yield { agentId: 'codex', type: 'turn.started', turnId: resolvedTurnId }

      let streamObserver = input.host?.lifecycle?.observeNativeDelta
      while (delivery.phase !== 'terminal') {
        finishForegroundNotification()
        // The Adapter consumes only provider notifications; RPC responses are routed independently.
        // oxlint-disable-next-line no-await-in-loop
        const message = await connection.nextNotification(undefined, foregroundNotificationSignal)
        lastForegroundMessage = message
        const method = Reflect.get(message, 'method')
        const params = Reflect.get(message, 'params')
        if (typeof method !== 'string' || !params || typeof params !== 'object') continue
        if (
          streamObserver &&
          (method === 'item/agentMessage/delta' || method === 'item/reasoning/summaryTextDelta')
        ) {
          const delta = Reflect.get(params, 'delta')
          if (typeof delta === 'string' && delta.length) {
            const sourceThread = Reflect.get(params, 'threadId'),
              sourceTurn = Reflect.get(params, 'turnId')
            try {
              streamObserver({
                kind: method === 'item/agentMessage/delta' ? 'text' : 'reasoning',
                identity:
                  typeof sourceThread !== 'string' || typeof sourceTurn !== 'string' || !turnId
                    ? 'missing_identity'
                    : sourceThread !== threadId
                      ? 'foreign_thread'
                      : sourceTurn !== turnId
                        ? 'foreign_turn'
                        : 'matched',
                bytes: Buffer.byteLength(delta, 'utf8'),
              })
            } catch {
              streamObserver = undefined
            }
          }
        }
        // The cached connection can still deliver notifications from an earlier Turn or missing threadId.
        // Filter strict (threadId, turnId) ownership BEFORE awaiting steeringDone or projecting (S3-F2/S3-F6).
        const notificationThreadId =
          Reflect.get(params, 'threadId') ?? Reflect.get(params, 'conversationId')
        const notificationTurn = Reflect.get(params, 'turn')
        const notificationTurnId =
          Reflect.get(params, 'turnId') ??
          (notificationTurn && typeof notificationTurn === 'object'
            ? Reflect.get(notificationTurn, 'id')
            : undefined)
        const isCurrentRootMessage =
          notificationThreadId === threadId && notificationTurnId === turnId
        if (
          background.steering &&
          background.steeringDone &&
          isCurrentRootMessage &&
          method === 'turn/completed'
        ) {
          // Every pre-terminal foreground notification (including text deltas and exact
          // userMessage consumption echoes) has already been processed; latch this state so
          // a steer RPC response arriving while we await steeringDone never deadlocks.
          awaitingSteerAtTerminal = true
          observer.flushReadySteerConsumptions(true)
          flushAllStreamDrainWaiters(true)
          // oxlint-disable-next-line no-await-in-loop -- One same-owner steering RPC has its existing absolute deadline.
          await background.steeringDone
          awaitingSteerAtTerminal = false
        }
        if (observer.handleOwnedNativeEvent(message, true)) continue
        if (typeof notificationThreadId === 'string' && notificationThreadId !== threadId) {
          const requestId = Reflect.get(message, 'id')
          if (typeof requestId === 'string' || typeof requestId === 'number')
            // oxlint-disable-next-line no-await-in-loop -- Explicitly reject an unowned native request.
            await connection.respondError(requestId, 'This native thread is not owned by the Run.')
          continue
        }
        if (
          method === 'error' &&
          (notificationThreadId !== threadId || notificationTurnId !== turnId)
        ) {
          foreignErrorNotifications = Math.min(
            Number.MAX_SAFE_INTEGER,
            foreignErrorNotifications + 1,
          )
          if (foreignErrorNotifications === 1)
            recordDiagnostic({
              operation: 'native_check',
              phase: 'dropped',
              level: 'warn',
              scope: 'run',
              agentId: 'codex',
              sessionId: input.sessionId,
              runId: input.runId,
              runtimeBoundary: 'native_notification',
              count: foreignErrorNotifications,
            })
          continue
        }
        if (
          (method.startsWith('item/') || method === 'turn/completed') &&
          (notificationThreadId !== threadId || notificationTurnId !== turnId)
        )
          continue
        if (typeof notificationTurnId === 'string' && notificationTurnId !== turnId) {
          const requestId = Reflect.get(message, 'id')
          if (typeof requestId === 'string' || typeof requestId === 'number')
            // oxlint-disable-next-line no-await-in-loop -- Explicitly reject an unowned native request.
            await connection.respondError(
              requestId,
              'This native request does not belong to the active Turn.',
            )
          continue
        }
        if (method === 'thread/name/updated') {
          const eventThreadId = Reflect.get(params, 'threadId')
          const rawTitle = Reflect.get(params, 'threadName')
          const title = cleanTitle(rawTitle)
          if (eventThreadId === threadId && typeof rawTitle === 'string' && rawTitle.trim())
            input.host?.lifecycle?.observeNativeTitle?.(threadId, title)
          if (eventThreadId === threadId && title && title !== lastSuggestedTitle) {
            lastSuggestedTitle = title
            yield { agentId: 'codex', type: 'session.title.updated', title }
          }
        } else if (method === 'turn/plan/updated') {
          if (
            isLeadProgressEligible(input) &&
            !signal.aborted &&
            notificationThreadId === threadId &&
            Boolean(turnId) &&
            notificationTurnId === turnId
          ) {
            const rawPlan = Reflect.get(params, 'plan')
            if (Array.isArray(rawPlan)) {
              const steps = normalizeRunProgressSteps(
                rawPlan.map((entry: unknown) =>
                  entry && typeof entry === 'object'
                    ? {
                        title: Reflect.get(entry, 'step'),
                        status: Reflect.get(entry, 'status'),
                      }
                    : {},
                ),
              )
              if (rawPlan.length === 0 || steps.length > 0) {
                const serialized = JSON.stringify(steps)
                if (serialized !== lastProgressStepsJson) {
                  lastProgressStepsJson = serialized
                  yield {
                    agentId: 'codex',
                    type: 'run.steps.updated',
                    turnId: turnId!,
                    steps,
                  }
                }
              }
            }
          }
        } else if (method === 'thread/tokenUsage/updated') {
          if (notificationThreadId === threadId && turnId) {
            const usage = extractCodexTokenUsage(params)
            if (usage) {
              yield {
                agentId: 'codex',
                type: 'run.usage.updated',
                turnId,
                usage,
              }
            }
          }
        } else if (method === 'model/rerouted') {
          const eventThreadId = Reflect.get(params, 'threadId')
          const eventTurnId = Reflect.get(params, 'turnId')
          const toModel = Reflect.get(params, 'toModel')
          if (
            acceptsCodexReroute(threadId, turnId, eventThreadId, eventTurnId) &&
            typeof toModel === 'string' &&
            toModel
          ) {
            const current = this.runtime.loadedThreadConfigurations.get(eventThreadId)
            const configuration = {
              ...current,
              model: toModel,
              effort: input.effort ?? (current?.model === toModel ? current.effort : null),
              sessionId: current?.sessionId ?? input.sessionId,
              roleId: current?.roleId ?? roleId,
              mcpServerName: current?.mcpServerName ?? mcpServerName,
            }
            this.runtime.connections.rememberThread(eventThreadId, configuration)
            yield* resolvedModelEvent(configuration)
          }
        } else if (method === 'item/started') {
          const item = Reflect.get(params, 'item')
          if (!turnId || !item || typeof item !== 'object') continue
          const itemId = Reflect.get(item, 'id')
          observer.cacheApprovalItem(item, threadId, turnId)
          if (Reflect.get(item, 'type') === 'contextCompaction') {
            yield { agentId: 'codex', type: 'run.compaction', turnId, phase: 'started' }
            continue
          }
          if (Reflect.get(item, 'type') === 'reasoning' && typeof itemId === 'string') continue
          if (
            Reflect.get(item, 'type') === 'mcpToolCall' &&
            Reflect.get(item, 'server') === mcpServerName &&
            [
              'publish_session_title',
              'submit_review',
              'submit_input_result',
              'retain_current_plan',
              'present_code_trail',
              'publish_plan',
              'delegate_role',
              ...PACT_SKILL_READ_TOOL_NAMES,
              ...PACT_SKILL_WRITE_TOOL_NAMES,
            ].includes(String(Reflect.get(item, 'tool')))
          )
            continue
          const activity = describeTool(item, input.cwd, false)
          if (activity) {
            const rawToolArgs = extractCodexToolInvocationArgs(item)
            yield {
              agentId: 'codex',
              type: 'tool.started',
              turnId,
              toolCallId: activity.toolCallId,
              toolName: activity.toolName,
              title: activity.title,
              ...(activity.detail ? { detail: activity.detail } : {}),
              ...(rawToolArgs !== undefined
                ? { argSignature: canonicalToolKey(activity.toolName, rawToolArgs) }
                : {}),
            }
          }
        } else if (method === 'item/reasoning/summaryTextDelta') {
          const delta = Reflect.get(params, 'delta')
          const itemId = Reflect.get(params, 'itemId')
          if (turnId && typeof itemId === 'string' && typeof delta === 'string') {
            const outcome = reasoningSummaries.pushDelta(itemId, delta)
            if (outcome.kind === 'overflow') {
              failProjection(outcome.error)
            } else if (outcome.kind === 'emit') {
              yield {
                agentId: 'codex',
                type: 'reasoning.summary.delta',
                turnId,
                activityId: itemId,
                text: outcome.text,
              }
            }
          }
        } else if (method === 'item/agentMessage/delta') {
          const delta = Reflect.get(params, 'delta')
          const itemId = Reflect.get(params, 'itemId')
          if (typeof delta === 'string' && typeof itemId === 'string') {
            if (!turnId) continue
            const appended = projectOutput(() => answer.append(itemId, delta))
            if (appended !== undefined)
              yield {
                agentId: 'codex',
                type: 'text.delta',
                turnId,
                outputId: answer.outputId,
                text: appended,
              }
          }
        } else if (method === 'item/completed') {
          const item = Reflect.get(params, 'item')
          if (!item || typeof item !== 'object' || !turnId) continue
          if (Reflect.get(item, 'type') === 'contextCompaction') {
            yield { agentId: 'codex', type: 'run.compaction', turnId, phase: 'completed' }
          } else if (Reflect.get(item, 'type') === 'agentMessage') {
            const text = Reflect.get(item, 'text')
            const itemId = Reflect.get(item, 'id')
            if (typeof text === 'string' && typeof itemId === 'string') {
              const completed = projectOutput(() => answer.complete(itemId, text))
              if (completed !== undefined)
                yield {
                  agentId: 'codex',
                  type: 'text.completed',
                  turnId,
                  outputId: answer.outputId,
                  ...completed,
                }
            }
          } else if (Reflect.get(item, 'type') === 'reasoning') {
            const itemId = Reflect.get(item, 'id')
            const text = reasoningSummary(item)
            if (typeof itemId === 'string') reasoningSummaries.complete(itemId)
            if (typeof itemId === 'string' && text) {
              yield {
                agentId: 'codex',
                type: 'reasoning.summary.completed',
                turnId,
                activityId: itemId,
                text,
              }
            }
          } else if (
            input.promptEnvelope.requestSessionTitle &&
            Reflect.get(item, 'type') === 'mcpToolCall' &&
            Reflect.get(item, 'server') === mcpServerName &&
            Reflect.get(item, 'tool') === 'publish_session_title'
          ) {
            const result = Reflect.get(item, 'result')
            const structured =
              result && typeof result === 'object'
                ? Reflect.get(result, 'structuredContent')
                : undefined
            const receipt =
              structured && typeof structured === 'object'
                ? Reflect.get(structured, 'pactSessionTitle')
                : undefined
            if (
              notificationThreadId === threadId &&
              Reflect.get(item, 'status') === 'completed' &&
              Reflect.get(item, 'error') === null &&
              receipt &&
              typeof receipt === 'object' &&
              Reflect.get(receipt, 'accepted') === true &&
              Reflect.get(receipt, 'receipt') === this.runtime.peerToolServer.capabilityReceipt
            ) {
              const title = this.runtime.peerToolServer.acceptSessionTitle(
                Reflect.get(item, 'arguments'),
                peerReceipt,
              )
              if (title)
                yield {
                  agentId: 'codex',
                  type: 'session.title.updated',
                  title,
                  origin: 'turn_result',
                }
            }
          } else if (
            Reflect.get(item, 'type') === 'plan' ||
            (Reflect.get(item, 'type') === 'mcpToolCall' &&
              Reflect.get(item, 'server') === mcpServerName &&
              [
                'submit_review',
                'submit_input_result',
                'retain_current_plan',
                'present_code_trail',
                'publish_plan',
                'delegate_role',
                ...PACT_SKILL_READ_TOOL_NAMES,
                ...PACT_SKILL_WRITE_TOOL_NAMES,
              ].includes(String(Reflect.get(item, 'tool'))))
          ) {
            // Root plan/review metadata was captured by the owned native observer.
          } else {
            const activity = describeTool(item, input.cwd, true)
            if (activity) {
              yield {
                agentId: 'codex',
                type: 'tool.completed',
                turnId,
                toolCallId: activity.toolCallId,
                toolName: activity.toolName,
                title: activity.title,
                ...(activity.detail ? { detail: activity.detail } : {}),
                outcome: toolFailed(item)
                  ? background.stopRequested || signal.aborted
                    ? 'interrupted'
                    : 'failed'
                  : 'completed',
              }
            }
            if (Reflect.get(item, 'type') === 'commandExecution') {
              if (!toolFailed(item)) {
                successfulCommands += 1
                sandboxPolicyBlockedCommands = 0
                lastSandboxPolicyCommandId = undefined
              } else if (
                effectiveReadOnly &&
                successfulCommands === 0 &&
                !background.rootTerminal &&
                !background.stopRequested &&
                !signal.aborted &&
                !sandboxPolicyAbortTriggered
              ) {
                if (isWindowsCodexSandboxPolicyError(item)) {
                  const rawId = Reflect.get(item, 'id')
                  const cmdId = typeof rawId === 'string' && rawId.length > 0 ? rawId : undefined
                  if (
                    cmdId &&
                    cmdId !== lastSandboxPolicyCommandId &&
                    !seenSandboxPolicyCommandIds.has(cmdId) &&
                    seenSandboxPolicyCommandIds.size < 8
                  ) {
                    lastSandboxPolicyCommandId = cmdId
                    seenSandboxPolicyCommandIds.add(cmdId)
                    sandboxPolicyBlockedCommands += 1
                  }
                  if (sandboxPolicyBlockedCommands >= 2) {
                    sandboxPolicyAbortTriggered = true
                    background.stopRequested = true
                    if (!stoppedCommands) {
                      stoppedCommands = background.rootTerminal
                        ? new Map()
                        : background.foregroundCommands
                      background.foregroundCommands = new Map()
                      background.foregroundCommandBytes = 0
                    }
                    background.cancellationPending = true
                    sandboxPolicyAbortController.abort()
                  }
                } else {
                  sandboxPolicyBlockedCommands = 0
                  lastSandboxPolicyCommandId = undefined
                }
              }
            }
          }
        } else if (method === 'turn/completed') {
          const completedTurn = Reflect.get(params, 'turn')
          if (!completedTurn || typeof completedTurn !== 'object') continue
          const status = Reflect.get(completedTurn, 'status')
          if (!turnId) continue
          if (!['completed', 'failed', 'interrupted'].includes(String(status))) continue
          delivery.phase = 'terminal'
          if (projectionFailure) throw projectionFailure
          if (sandboxPolicyAbortTriggered && status !== 'completed') {
            throw new AgentExecutionError(
              'runtime_incompatible',
              WINDOWS_CODEX_SANDBOX_POLICY_FAILURE_MESSAGE,
              false,
            )
          }
          if (status === 'failed') {
            const error = Reflect.get(completedTurn, 'error')
            throw classifyCodexRpcError(error, 'Codex Run failed.')
          }
          const finalSnapshot =
            answer.finalize() ?? (submittedPlan && !answer.text ? { text: '' } : undefined)
          if (finalSnapshot !== undefined)
            yield {
              agentId: 'codex',
              type: 'text.completed',
              turnId,
              outputId: answer.outputId,
              ...finalSnapshot,
            }
          if (status === 'completed') {
            if (pendingDelegationCommits.length > 0) {
              // oxlint-disable-next-line no-await-in-loop -- Flush staged delegation commits before yielding turn.completed.
              await Promise.allSettled(pendingDelegationCommits)
            }
            if (submittedPlan)
              yield { agentId: 'codex', type: 'collaboration.plan', turnId, ...submittedPlan }
            if (reviewResult)
              yield {
                agentId: 'codex',
                type: 'collaboration.review',
                turnId,
                ...reviewResult,
              }
          }
          foregroundTurnCompletedYielded = true
          yield {
            agentId: 'codex',
            type: 'turn.completed',
            turnId,
            outcome: status === 'interrupted' ? 'interrupted' : 'completed',
          }
        } else if (method === 'error') {
          const nativeError = Reflect.get(params, 'error'),
            willRetry = Reflect.get(params, 'willRetry')
          const rawMessage =
            nativeError && typeof nativeError === 'object'
              ? Reflect.get(nativeError, 'message')
              : undefined
          if (typeof willRetry !== 'boolean' || typeof rawMessage !== 'string')
            throw new AgentExecutionError(
              'protocol_error',
              'Invalid owned native error notification.',
              false,
            )
          const classified = classifyAgentError(new Error(rawMessage))
          const failure = new AgentExecutionError(
            classified.kind,
            sanitizeNativeTerminalFailure(rawMessage) || 'Codex reported a native error.',
            classified.retryable,
          )
          if (willRetry) {
            retryNotifications = Math.min(Number.MAX_SAFE_INTEGER, retryNotifications + 1)
            if (retryNotifications === 1)
              recordDiagnostic({
                operation: 'native_check',
                phase: 'dispatched',
                level: 'warn',
                scope: 'run',
                agentId: 'codex',
                sessionId: input.sessionId,
                runId: input.runId,
                runtimeBoundary: 'native_notification',
                nativeWillRetry: true,
                code: failure.kind,
                count: retryNotifications,
              })
            // Native retries the same owned Turn. Keep observing; Pact never starts another.
            continue
          }
          recordDiagnostic({
            operation: 'native_check',
            phase: 'failed',
            level: 'warn',
            scope: 'run',
            agentId: 'codex',
            sessionId: input.sessionId,
            runId: input.runId,
            runtimeBoundary: 'native_notification',
            nativeWillRetry: false,
            code: failure.kind,
          })
          throw failure
        } else if (Object.hasOwn(message, 'id')) {
          input.host?.lifecycle?.recordNativeEvidence?.({
            kind: 'waiting_user',
            source: 'live_runtime',
            identity: this.runtime.runIdentity(effectiveInput, threadId, turnId),
          })
          flushAllStreamDrainWaiters(true)
          // oxlint-disable-next-line no-await-in-loop -- A native approval is one ordered request/reply exchange.
          await this.runtime.connections.relayPermission(
            connection,
            message,
            method,
            params,
            relayPermissionInputFromRun(input),
            threadId,
            turnId,
            signal,
            observer.handledRequests,
            observer.approvalItems,
          )
          if (!background.rootTerminal)
            input.host?.lifecycle?.recordNativeEvidence?.({
              kind: 'running',
              source: 'live_runtime',
              identity: this.runtime.runIdentity(effectiveInput, threadId, turnId),
            })
        } else if (
          method === 'mcpServer/elicitation/complete' ||
          method === 'mcpServer/elicitation/completed'
        ) {
          // This is native progress, not a Pact assertion that OAuth succeeded.
        }
      }
      finishForegroundNotification()
    } catch (error) {
      // The frame writer wraps callback failures. Preserve the host's exact
      // proven-unsent reason instead of mistaking that wrapper for native work.
      const failure = inputWithheldError ?? classifyAgentError(error)
      recordDiagnostic({
        operation: 'native_check',
        phase: 'failed',
        level: 'warn',
        scope: 'run',
        agentId: 'codex',
        sessionId: input.sessionId,
        runId: input.runId,
        runtimeBoundary: 'foreground',
        code: failure.kind,
        runtimeErrorType:
          diagnosticEventSchema.shape.runtimeErrorType.safeParse(
            error instanceof Error ? error.name : 'other',
          ).data ?? 'other',
      })
      if (!threadStartupDispatched || (threadStartupCompleted && !rootTurnRequested)) {
        observer.markRootNotStartedIfUnsent()
      }
      const stopAbort = readRunStopAbortReason(signal)
      const isUserStopCancelError = isRequestedStopCancellationError(error, signal)
      const drainBoundedRootStop = async (
        deadlineAt: number,
        exitEarlyOnRefusedInterrupt: boolean,
      ): Promise<boolean> => {
        if (!connection?.isOpen || background.closed || this.runtime.disposed) return false
        const remainingMs = (): number => Math.max(0, Math.ceil(deadlineAt - performance.now()))
        handoffForegroundStream()
        const interruptTask = observer.maybeInterruptRoot(stoppedCommands, false, true, deadlineAt)
        let interruptRefused = false
        if (exitEarlyOnRefusedInterrupt && interruptTask) {
          void (async () => {
            const confirmed = await interruptTask
            if (!confirmed && !background.rootTerminal) {
              interruptRefused = true
              wakeStopWaiter?.()
            }
          })()
        }
        const waitUntil = async (
          predicate: () => boolean,
          remainingMsFn: () => number,
        ): Promise<void> => {
          while (!predicate()) {
            const left = remainingMsFn()
            if (left <= 0) return
            // oxlint-disable-next-line no-await-in-loop -- Event-driven wait bounded by monotonic stop deadline.
            await new Promise<void>((resolve) => {
              const done = (): void => {
                clearTimeout(timer)
                background.observation.signal.removeEventListener('abort', done)
                if (wakeStopWaiter === done) wakeStopWaiter = undefined
                resolve()
              }
              const timer = setTimeout(done, left)
              wakeStopWaiter = done
              background.observation.signal.addEventListener('abort', done, { once: true })
              if (predicate()) done()
            })
          }
        }
        const stopTerminalReady = (): boolean =>
          !connection?.isOpen ||
          this.runtime.disposed ||
          background.closed ||
          background.rootNotStarted ||
          (background.rootTerminal && !observer.hasRootOperations() && !background.early.length)
        await waitUntil(
          () =>
            stopTerminalReady() ||
            (exitEarlyOnRefusedInterrupt && interruptRefused) ||
            (background.rootTerminal &&
              !background.early.length &&
              observer.hasStillOpenStoppedCommands()),
          remainingMs,
        )
        const activeInterrupt = observer.getRootInterruptState().promise
        if (activeInterrupt) {
          await awaitWithinStopBudget(
            activeInterrupt,
            createRunStopAbortReason('user_stop', deadlineAt),
          )
        }
        if (
          background.rootTerminal &&
          observer.hasStillOpenStoppedCommands() &&
          connection.isOpen &&
          !background.closed
        ) {
          const c2GraceEnd = performance.now() + Math.min(remainingMs(), 250)
          await waitUntil(stopTerminalReady, () =>
            Math.max(0, Math.ceil(c2GraceEnd - performance.now())),
          )
          observer.clearConfirmedStoppedRootCommands()
        }
        if (!stopTerminalReady() && !interruptRefused && remainingMs() > 0) {
          await waitUntil(stopTerminalReady, remainingMs)
        }
        return stopTerminalReady()
      }
      if (
        sandboxPolicyAbortTriggered &&
        sandboxPolicyAbortController.signal.aborted &&
        !signal.aborted &&
        !inputWithheldError &&
        !projectionFailure
      ) {
        await drainBoundedRootStop(performance.now() + 2_500, true)
        if (signal.aborted && isRequestedStop(readRunStopAbortReason(signal))) {
          // Concurrent User Stop arrived during policy drain; continue into User Stop handling.
        } else if (background.rootTerminal) {
          if (observer.getRootTerminalOutcome() === 'completed') {
            return
          }
          throw new AgentExecutionError(
            'runtime_incompatible',
            WINDOWS_CODEX_SANDBOX_POLICY_FAILURE_MESSAGE,
            false,
          )
        } else {
          observer.reportUnknown(
            'Codex read-only sandbox abort could not be confirmed. Native observation remains active.',
            'unlisted',
            'awaiting_terminal',
          )
          throw new AgentExecutionError(
            'unknown_delivery',
            'Codex read-only sandbox abort could not be confirmed. Native observation remains active.',
            false,
          )
        }
      }
      const effectiveStopAbort = readRunStopAbortReason(signal) ?? stopAbort
      if (
        isRequestedStop(effectiveStopAbort) &&
        (isUserStopCancelError || sandboxPolicyAbortTriggered) &&
        !inputWithheldError &&
        !projectionFailure
      ) {
        if (lateStartupRejection) {
          throw lateStartupRejection
        }
        if (background.rootNotStarted) {
          return
        }
        if (connection?.isOpen && !background.closed && !this.runtime.disposed) {
          const terminalReady = await drainBoundedRootStop(
            effectiveStopAbort.deadlineAt ?? performance.now() + 10_000,
            false,
          )
          if (lateStartupRejection) {
            throw lateStartupRejection
          }
          if (background.rootNotStarted) {
            return
          }
          const interruptState = observer.getRootInterruptState()
          if (
            interruptState.promise !== undefined &&
            !interruptState.confirmed &&
            (!background.rootTerminal || observer.hasRootOperations())
          ) {
            observer.reportUnknown(
              'Codex interruption could not be confirmed before the Stop deadline.',
            )
          }
          if (terminalReady && connection.isOpen && !background.closed && !this.runtime.disposed) {
            return
          }
        }
        if (sandboxPolicyAbortTriggered && signal.aborted) {
          throw new AgentExecutionError('user_stopped', 'Stopped by the user.', false)
        }
      }
      if (!background.rootTerminal && !background.rootNotStarted && threadId)
        input.host?.lifecycle?.recordNativeEvidence?.({
          kind: 'no_evidence',
          identity: this.runtime.runIdentity(effectiveInput, threadId, turnId),
          reason: 'The native stream ended without a matching terminal receipt.',
        })
      // A foreground deadline/error does not prove native commands or descendants stopped.
      // Actual connection loss is retired by detachConnection, not by killing a healthy server.
      if (
        !background.rootTerminal &&
        (delivery.phase === 'possibly_delivered' ||
          (delivery.phase === 'accepted' &&
            [
              'transient_transport',
              'agent_process_crash',
              'protocol_error',
              'response_too_large',
            ].includes(failure.kind)))
      ) {
        throw new AgentExecutionError(
          'unknown_delivery',
          'Codex may have received the Turn, but Pact could not confirm its final state.',
          false,
          failure.kind === 'response_too_large' ? 'response_too_large' : undefined,
        )
      }
      throw failure
    } finally {
      foregroundScope.dispose()
      handoffForegroundStream()
      observer.handoffUndeliveredTerminalSnapshot()
      if (background.closed) answer.dispose()
      if (
        sourceGrant &&
        (background.rootTerminal ||
          background.rootNotStarted ||
          signal.aborted ||
          !connection?.isOpen)
      )
        this.runtime.peerToolServer.retireSourceReader(sourceGrant)
      if (retryNotifications || foreignErrorNotifications)
        recordDiagnostic({
          operation: 'native_check',
          phase: background.rootTerminal ? 'completed' : 'interrupted',
          scope: 'run',
          agentId: 'codex',
          sessionId: input.sessionId,
          runId: input.runId,
          runtimeBoundary: 'native_notification',
          nativeWillRetry: retryNotifications > 0,
          count: retryNotifications + foreignErrorNotifications,
        })
      const finallyInterrupt = observer.maybeInterruptRoot(stoppedCommands, false)
      if (finallyInterrupt) {
        await finallyInterrupt
      }
      stoppedCommands?.clear()
      background.cancellationPending = false
      this.runtime.running = false
      if (!threadStartupDispatched || (threadStartupCompleted && !rootTurnRequested)) {
        observer.markRootNotStartedIfUnsent()
      }
      if (!connection?.isOpen) {
        if (!background.rootNotStarted) background.unknown = true
        this.runtime.settleNativeBackground(background)
      } else {
        if (!background.rootTerminal && !background.rootNotStarted)
          // The background observer still receives every frame on this live connection.
          // Its later exact terminal and fully drained work can settle this temporary state.
          observer.reportUnknown(
            'The foreground ended without proof that native work finished.',
            'unlisted',
            'awaiting_terminal',
          )
        observer.maybeSettle()
      }
      if (background.closed) {
        await this.kernel.settle()
      }
      this.runtime.connections.scheduleIdleDisconnect()
    }
  }
}
