import type { ChildProcessWithoutNullStreams } from 'node:child_process'

import { randomUUID } from 'node:crypto'

import type {
  AgentAdapter,
  AgentNativeCheckContext,
  AgentNativeCheckOperation,
  AgentNativeForkBoundary,
  AgentNativeForkInput,
  AgentNativeForkInspection,
  AgentNativeForkResult,
  AgentNativeForkSourceInput,
  AgentNativeInputProbeInput,
  AgentNativeProbeInput,
  AgentNativeTitleInput,
  AgentRunInput,
  AgentShutdownSettlement,
  AgentSteerInput,
  AgentSteerResult,
  AgentTitleEnrichmentInput,
} from '@pact/agent-runtime'
import type {
  CollaborationInputObservation,
  CollaborationReviewObservation,
  NativeEvidenceIdentity,
  NativeProbeResult,
  NormalizedAgentEvent,
  PactMcpServerName,
  SkillBinding,
} from '@pact/contracts'
import type { LogicalIpcWorkerTraffic } from '@pact/shared/logical-ipc-traffic'

import {
  LEAD_ROLE_ID,
  PACT_MCP_SERVER_NAMES,
  buildDelegateRoleToolDescription,
  nativeCodexSkillListSchema,
  resolvePactMcpServerName,
} from '@pact/contracts'

import type { AnswerSnapshot } from './agent-answer-assembler'
import type {
  CodexAppServerConnection,
  CodexConnectionDiagnostics,
} from './codex-app-server-connection'
import type { CodexWriterReleaseTracker } from './codex/writer-release-tracker'

import { AgentExecutionError, classifyAgentError } from './agent-execution-error'
import { CodexConnectionManager } from './codex/connection-and-settings'
import {
  canDelegateOnCodexTurn,
  type CodexConnectionCapabilities,
} from './codex/connection-capabilities'
import { CodexLifecycleCoordinator } from './codex/fork-and-rebuild'
import {
  formatCodexInjectedLeadDeveloperUpdate,
  formatCodexStickyLeadDeveloperInstructions,
} from './codex/lead-instructions'
import { unsubscribeAndConfirmCodexThreadUnload } from './codex/thread-open'
import {
  codexRequiresColdCatalog,
  codexSessionControlMask,
  CodexTurnSession,
} from './codex/turn-session'
import {
  CODEX_THREAD_RPC_TIMEOUT_MS,
  CODEX_TITLE_TIMEOUT_MS,
  CODEX_TURN_ACCEPT_TIMEOUT_MS,
  acceptsCodexReroute,
  resolveCodexThreadConfiguration,
  resolveLoadedCodexConfiguration,
  type CodexAdapterRuntime,
  type CodexNativeForkOwner,
  type CodexProcessFactory,
  type CodexRunConfiguration,
  type CodexSettingsBarrier,
  type NativeBackground,
} from './codex/types'
import {
  collaborationInputResultAllowed,
  collaborationInstructions,
  collaborationPlanMode,
  collaborationReviewMode,
  frozenSourceInstructions,
} from './collaboration-prompt'
import { cutoffSourceNavigator } from './frozen-source-reader'
import { NativeCheckOperation } from './native-check-operation'
import { nativeFileChangesSettled } from './native-file-changes'
import { NativeForkFiles } from './native-fork-files'
import { codexPromptInput } from './native-image-content'
import { freezeNativeJsonFrame } from './native-json-encoder'
import { nativeSkillCatalog } from './native-skill-catalog'
import { NATIVE_OWNER_WORKING_BYTES, NativeWorkingMemory } from './native-working-memory'
import { PactPeerToolServer } from './pact-peer-tool-server'

export {
  CODEX_THREAD_RPC_TIMEOUT_MS,
  CODEX_TITLE_TIMEOUT_MS,
  CODEX_TURN_ACCEPT_TIMEOUT_MS,
  acceptsCodexReroute,
  resolveCodexThreadConfiguration,
  resolveLoadedCodexConfiguration,
}

export class CodexAgentAdapter implements AgentAdapter {
  readonly id = 'codex' as const
  private readonly runtime: CodexAdapterRuntime
  private occupiedForks = 0
  private readonly connections: CodexConnectionManager
  private readonly lifecycle: CodexLifecycleCoordinator

  get executorId(): string {
    return this.runtime.connection?.executorId ?? this.runtime.latestExecutorId
  }

  constructor(
    executablePath: string,
    processFactory?: CodexProcessFactory,
    nativeReadOptions: { storageRoot?: string } = {},
    ipcTraffic?: LogicalIpcWorkerTraffic,
    shouldDeferIdleDisconnect?: () => boolean,
    writerReleaseTracker?: CodexWriterReleaseTracker,
  ) {
    const evidenceCacheWork = new NativeWorkingMemory().reserve(0)
    const terminalEvidence = new Map<string, Extract<NativeProbeResult, { kind: 'ended' }>>()
    const ephemeralTerminalRunIds = new Set<string>()
    const loadedThreadIds = new Set<string>()
    const loadedThreadConfigurations = new Map<string, CodexRunConfiguration>()
    const loadedThreadOwners = new Map<string, import('./codex/types').CodexLoadedThreadOwner>()
    const peerToolServer = new PactPeerToolServer()
    const nativeBackground = new Set<NativeBackground>()
    const pendingSettingsBarriers = new Map<string, CodexSettingsBarrier>()
    const retiredNativeTurns = new Set<string>()
    const retiredNativeChildren = new Set<string>()
    const nativeForkOwners = new Map<string, CodexNativeForkOwner>()

    let disposed = false
    const nativeCheck = new NativeCheckOperation(() => !disposed)
    const nativeForkFiles = new NativeForkFiles(ipcTraffic, (signal, physicalCompletion) =>
      nativeCheck.observeRequest(signal, physicalCompletion),
    )

    const runtime: CodexAdapterRuntime = {
      id: 'codex',
      executablePath,
      processFactory,
      nativeReadOptions,
      ipcTraffic,
      shouldDeferIdleDisconnect: () =>
        this.occupiedForks > 0 || Boolean(shouldDeferIdleDisconnect?.()),
      writerReleaseTracker,
      latestExecutorId: randomUUID(),
      evidenceCacheWork,
      terminalEvidence,
      ephemeralTerminalRunIds,
      connection: undefined as CodexAppServerConnection | undefined,
      connectionStarting: undefined,
      featureProbe: undefined,
      processCwd: undefined,
      processStorageRoot: undefined,
      processEnvironmentKey: undefined,
      connectionProcess: undefined as ChildProcessWithoutNullStreams | undefined,
      nativeInspection: undefined,
      initialized: false,
      capabilities: undefined,
      running: false,
      get disposed() {
        return disposed
      },
      set disposed(value: boolean) {
        disposed = value
      },
      disposal: undefined,
      shutdownDeadlineAt: undefined,
      loadedThreadIds,
      loadedThreadConfigurations,
      loadedThreadOwners,
      loadedThreadOwnersEvicted: false,
      skillCatalogChanged: undefined,
      peerToolServer,
      nativeBackground,
      pendingSettingsBarriers,
      retiredNativeTurns,
      retiredNativeChildren,
      idleTimer: undefined,
      uncertainTitleExecutor: undefined,
      nativeForkFiles,
      nativeCheck,
      nativeForkOwners,
      get executorId() {
        return runtime.connection?.executorId ?? runtime.latestExecutorId
      },
      withSourceCallable: (
        instructions: string,
        serverName: PactMcpServerName = PACT_MCP_SERVER_NAMES.lead,
      ) => {
        const name = `mcp__${serverName}__read_collaboration_source`
        return `${instructions}\nFor permitted Source reads in this current native Root, the exact CodeMode callable is tools[${JSON.stringify(name)}]. Bind that exact function before using it; do not guess an unqualified name or reuse a callable from another Root. This binding does not require a tool call when the current task forbids tools.`
      },
      beginNativeCheck: (signal, operation, context) =>
        this.beginNativeCheck(signal, operation, context),
      hasActiveBackgroundWork: (runId) => this.hasActiveBackgroundWork(runId),
      describeBackgroundWork: (owner) => this.describeBackgroundWork(owner),
      trackNativeBackground: (background, item, ownerThreadId, ownerTurnId) =>
        this.trackNativeBackground(background, item, ownerThreadId, ownerTurnId),
      settleNativeBackground: (background) => this.settleNativeBackground(background),
      preflightPrompt: (input) => this.preflightPrompt(input),
      discoverSkills: (cwd, signal) => this.discoverSkills(cwd, signal),
      runIdentity: (input, nativeSessionId, nativeTurnId) =>
        this.runIdentity(input, nativeSessionId, nativeTurnId),
      admitEvidenceCache: () => this.admitEvidenceCache(),
      recordTerminal: (input, nativeSessionId, nativeTurnId, outcome, answer, workflow) =>
        this.recordTerminal(input, nativeSessionId, nativeTurnId, outcome, answer, workflow),
      get connections(): CodexConnectionManager {
        return connections
      },
      get lifecycle(): CodexLifecycleCoordinator {
        return lifecycle
      },
    }

    const connections = new CodexConnectionManager(runtime)
    const lifecycle = new CodexLifecycleCoordinator(runtime)

    this.runtime = runtime
    this.connections = connections
    this.lifecycle = lifecycle
  }

  setSkillCatalogListener(listener: (() => void) | undefined): void {
    this.runtime.skillCatalogChanged = listener
  }

  releaseIdleLoadedThread(threadId: string, signal: AbortSignal): Promise<boolean> {
    return this.connections.releaseIdleLoadedThread(threadId, signal)
  }

  /**
   * Losslessly forks an occupied Codex thread into a fresh Pact-owned thread without touching the
   * source thread's cross-process OS writer lock. Returns the new `forkedThreadId` and `executorId`.
   */
  async forkOccupiedThread(
    input: {
      readonly nativeSessionId: string
      readonly cwd: string
      readonly roleId?: string | undefined
      readonly sideChat?: boolean | undefined
      readonly model?: string | null | undefined
      readonly effort?: string | null | undefined
      readonly permissionMode?: import('@pact/contracts').SessionPermissionMode | undefined
      readonly readOnly?: boolean | undefined
      readonly leadInstructions?: string | undefined
      readonly canDispatch?: (() => boolean) | undefined
    },
    signal: AbortSignal,
  ): Promise<{ readonly forkedThreadId: string; readonly executorId: string }> {
    if (this.runtime.disposed || this.runtime.disposal) {
      throw new AgentExecutionError('agent_process_crash', 'Codex is shutting down.', false)
    }
    if (this.runtime.running) {
      throw new AgentExecutionError(
        'protocol_error',
        'This Codex connection already has an active Run.',
        false,
      )
    }
    this.occupiedForks++
    try {
      return await this.createOccupiedFork(input, signal)
    } finally {
      this.occupiedForks--
      this.connections.scheduleIdleDisconnect()
    }
  }

  private async createOccupiedFork(
    input: Parameters<CodexAgentAdapter['forkOccupiedThread']>[0],
    signal: AbortSignal,
  ) {
    const connection = await this.connections.ensureConnection(input.cwd, signal)
    await this.connections.initializeConnection(connection, signal)
    const isSideChat = input.sideChat === true
    const mcpServerName = resolvePactMcpServerName({
      roleId: input.roleId ?? LEAD_ROLE_ID,
      subagentDepth: 0,
      hasReviewTool: false,
      isSideChat,
    })
    const peerUrl = await this.runtime.peerToolServer.start(mcpServerName, { sideChat: isSideChat })
    const toolConfig = await this.connections.pactToolConfig(
      connection,
      peerUrl,
      input.cwd,
      signal,
      input.permissionMode,
      {
        serverName: mcpServerName,
        targetThreadId: input.nativeSessionId,
        readOnly: input.readOnly,
      },
    )
    const forkConfig = Object.fromEntries(
      Object.entries(toolConfig.config).filter(
        ([key, value]) =>
          key !== 'sandbox_workspace_write' ||
          (value !== null && typeof value === 'object' && !Array.isArray(value)),
      ),
    )
    const forkParams: Record<string, unknown> = {
      threadId: input.nativeSessionId,
      cwd: input.cwd,
      excludeTurns: true,
      deferGoalContinuation: true,
      config: {
        ...forkConfig,
        ...(input.effort ? { model_reasoning_effort: input.effort } : {}),
      },
      ...toolConfig.nativePolicy,
      ...(input.model ? { model: input.model } : {}),
      ...(input.leadInstructions !== undefined
        ? {
            developerInstructions: formatCodexStickyLeadDeveloperInstructions(
              input.leadInstructions,
            ),
          }
        : {}),
    }
    if (input.canDispatch && !input.canDispatch()) {
      throw new AgentExecutionError(
        'protocol_error',
        'Occupied Codex recovery eligibility changed before fork dispatch.',
        false,
      )
    }
    const forkOp = connection.requestOwned('thread/fork', forkParams, {
      timeoutMs: CODEX_THREAD_RPC_TIMEOUT_MS,
      signal,
      ...(input.canDispatch ? { canDispatch: input.canDispatch } : {}),
      onLateReply: (lateMsg) => {
        if (Reflect.get(lateMsg, 'error')) return
        const lateResult = Reflect.get(lateMsg, 'result')
        const lateThread =
          lateResult && typeof lateResult === 'object'
            ? Reflect.get(lateResult, 'thread')
            : undefined
        const lateThreadId =
          lateThread && typeof lateThread === 'object' ? Reflect.get(lateThread, 'id') : undefined
        if (
          typeof lateThreadId === 'string' &&
          lateThreadId &&
          lateThreadId !== input.nativeSessionId
        ) {
          void unsubscribeAndConfirmCodexThreadUnload(connection, lateThreadId, 1_000).then(
            (unloaded) => {
              if (!unloaded && this.runtime.connection === connection) {
                this.connections.rememberThread(lateThreadId)
                this.runtime.loadedThreadOwnersEvicted = true
              }
              return undefined
            },
          )
        }
      },
    })
    const response = await forkOp.result
    if (Reflect.get(response, 'error')) {
      throw classifyAgentError(new Error(JSON.stringify(Reflect.get(response, 'error'))))
    }
    const result = Reflect.get(response, 'result')
    const thread = result && typeof result === 'object' ? Reflect.get(result, 'thread') : undefined
    const forkedThreadId =
      thread && typeof thread === 'object' ? Reflect.get(thread, 'id') : undefined
    if (
      typeof forkedThreadId !== 'string' ||
      !forkedThreadId ||
      forkedThreadId === input.nativeSessionId
    ) {
      throw new AgentExecutionError(
        'runtime_incompatible',
        'Codex did not return a valid forked thread identity.',
        false,
      )
    }
    try {
      await this.connections.applyPermissionSettings(
        connection,
        forkedThreadId,
        toolConfig.settingsPolicy,
        signal,
        response,
      )
    } finally {
      const unloaded = await unsubscribeAndConfirmCodexThreadUnload(
        connection,
        forkedThreadId,
        1_000,
      )
      if (!unloaded && this.runtime.connection === connection) {
        this.connections.rememberThread(forkedThreadId)
        this.runtime.loadedThreadOwnersEvicted = true
      }
    }
    if (signal.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new Error('Codex occupied thread fork cancelled.')
    }
    return { forkedThreadId, executorId: connection.executorId }
  }

  async unsubscribeThreadBestEffort(threadId: string): Promise<void> {
    if (!this.runtime.connection?.isOpen) return
    const unloaded = await unsubscribeAndConfirmCodexThreadUnload(
      this.runtime.connection,
      threadId,
      1_000,
    )
    if (unloaded) {
      this.runtime.loadedThreadIds.delete(threadId)
      this.runtime.loadedThreadConfigurations.delete(threadId)
      this.runtime.loadedThreadOwners.delete(threadId)
    } else {
      this.connections.rememberThread(threadId)
      this.runtime.loadedThreadOwnersEvicted = true
    }
  }

  retireSourceGrant(owner: { runId: string; grant: string }): void {
    this.runtime.peerToolServer.retireSourceReader(owner)
  }

  async probe(): Promise<{ id: 'codex'; available: true }> {
    return { id: 'codex', available: true }
  }

  prepareNativeFork(
    input: AgentNativeForkSourceInput,
    signal: AbortSignal,
  ): Promise<AgentNativeForkBoundary> {
    return this.lifecycle.prepareNativeFork(input, signal)
  }

  inspectNativeFork(
    input: AgentNativeForkInput,
    signal: AbortSignal,
  ): Promise<AgentNativeForkInspection> {
    return this.lifecycle.inspectNativeFork(input, signal)
  }

  forkNativeContext(
    input: AgentNativeForkInput,
    signal: AbortSignal,
  ): Promise<AgentNativeForkResult> {
    return this.lifecycle.forkNativeContext(input, signal)
  }

  initializeNativeFork(
    input: AgentNativeForkInput,
    signal: AbortSignal,
  ): Promise<AgentNativeForkResult> {
    return this.lifecycle.initializeNativeFork(input, signal)
  }

  probeNativeInputs(input: AgentNativeInputProbeInput, signal: AbortSignal): Promise<void> {
    return this.lifecycle.probeNativeInputs(input, signal)
  }

  beginNativeInputsCheck(
    input: AgentNativeInputProbeInput,
    signal: AbortSignal,
    context?: AgentNativeCheckContext,
  ): AgentNativeCheckOperation<void> {
    return this.lifecycle.beginNativeInputsCheck(input, signal, context)
  }

  probeNativeStatus(input: AgentNativeProbeInput, signal: AbortSignal): Promise<NativeProbeResult> {
    return this.lifecycle.probeNativeStatus(input, signal)
  }

  beginNativeStatusCheck(
    input: AgentNativeProbeInput,
    signal: AbortSignal,
    context?: AgentNativeCheckContext,
  ): AgentNativeCheckOperation<NativeProbeResult> {
    return this.lifecycle.beginNativeStatusCheck(input, signal, context)
  }

  discoverSkills(cwd: string, signal: AbortSignal): Promise<SkillBinding[]> {
    return this.lifecycle.discoverSkills(cwd, signal)
  }

  preflightPrompt(input: AgentRunInput): void {
    const workflow = input.promptEnvelope.collaboration
    const authorization = input.promptEnvelope.collaborationAuthorization
    if (
      workflow &&
      (!authorization ||
        authorization.runId !== input.runId ||
        authorization.taskId !== workflow.id ||
        authorization.taskRevision !== workflow.revision ||
        authorization.stage !== workflow.stage ||
        authorization.inputSequence !== workflow.inputSequence ||
        workflow.sessionId !== input.sessionId ||
        input.promptEnvelope.sessionId !== input.sessionId ||
        authorization.actor !== this.id ||
        workflow.actor !== this.id)
    )
      throw new AgentExecutionError(
        'protocol_error',
        'The frozen Pact duty authorization is missing or inconsistent. Nothing was sent.',
        false,
      )
    const mcpServerName = resolvePactMcpServerName({
      roleId: input.roleId,
      subagentDepth: input.subagentDepth,
      hasReviewTool:
        collaborationReviewMode(workflow, authorization) ||
        collaborationInputResultAllowed(workflow, authorization),
      isSideChat: input.isSideChat,
      delegationId: input.delegationId,
    })
    const canDelegate = canDelegateOnCodexTurn(this.runtime.capabilities, input)
    const isTriage = input.runPurpose === 'incremental_triage'
    const roleInstructions = isTriage ? undefined : input.roleInstructions?.trim()
    const leadInstructionsFallback =
      !isTriage && input.leadInstructions?.trim()
        ? formatCodexInjectedLeadDeveloperUpdate(input.leadInstructions)
        : undefined
    const request = {
      id: Number.MAX_SAFE_INTEGER,
      method: 'turn/start',
      params: {
        threadId: input.nativeSessionId ?? 'x'.repeat(256),
        clientUserMessageId: input.runId,
        input: [
          ...(input.promptEnvelope.collaboration || input.host?.workflow?.sourceReader
            ? [
                {
                  type: 'text',
                  text: this.runtime.withSourceCallable(
                    input.promptEnvelope.collaboration
                      ? collaborationInstructions(
                          input.promptEnvelope.collaboration,
                          input.promptEnvelope.collaborationAuthorization,
                          undefined,
                          {
                            leadReadOnly:
                              input.turnWriteAccess === 'read_only' &&
                              (input.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID &&
                              (input.subagentDepth ?? 0) === 0,
                            delegationAvailable: canDelegate,
                          },
                        )
                      : frozenSourceInstructions,
                    mcpServerName,
                  ),
                },
              ]
            : []),
          ...(leadInstructionsFallback ? [{ type: 'text', text: leadInstructionsFallback }] : []),
          ...(roleInstructions
            ? [{ type: 'text', text: `Role instructions:\n${roleInstructions}` }]
            : []),
          ...codexPromptInput(
            input.promptEnvelope,
            undefined,
            undefined,
            !canDelegate ? { omitCompactRoster: true } : undefined,
          ),
        ],
        ...(input.model ? { model: input.model } : {}),
        ...(input.effort ? { effort: input.effort } : {}),
        collaborationMode: {
          mode: collaborationPlanMode(workflow, authorization) ? 'plan' : 'default',
          settings: {
            model: input.model ?? 'x'.repeat(256),
            reasoning_effort: input.effort,
            developer_instructions: null,
          },
        },
      },
    }
    if (freezeNativeJsonFrame(request) + 256 * 1024 > NATIVE_OWNER_WORKING_BYTES)
      throw new AgentExecutionError(
        'response_too_large',
        'Native request preparation capacity is full. Nothing was sent.',
        false,
      )
  }

  async steer(input: AgentSteerInput, signal: AbortSignal): Promise<AgentSteerResult> {
    const owner = [...this.runtime.nativeBackground].find(
      (entry) => entry.input.runId === input.runId,
    )
    const current = (): boolean =>
      Boolean(
        owner &&
        this.runtime.running &&
        !this.runtime.disposed &&
        !signal.aborted &&
        !owner.closed &&
        !owner.foregroundReleased &&
        !owner.rootTerminal &&
        !owner.rootNotStarted &&
        !owner.cancellationPending &&
        !owner.observation.signal.aborted &&
        owner.input.nativeGeneration === input.nativeGeneration &&
        (owner.input.bindingGeneration ?? 1) === input.bindingGeneration &&
        owner.primaryThreadId === input.nativeSessionId &&
        owner.primaryTurnId === input.nativeTurnId &&
        owner.connection === this.runtime.connection &&
        owner.connection?.isOpen,
      )
    if (!owner || !current())
      return {
        status: 'rejected',
        reason: 'The target execution is no longer available for steering.',
      }
    // Scope observations to this exact connection, even if delivery races a reconnect.
    const capabilities = this.runtime.capabilities
    const canDelegate = canDelegateOnCodexTurn(capabilities, owner.input)
    if (capabilities?.steering === 'unsupported')
      return {
        status: 'unsupported',
        reason: 'This Codex version does not support steering an active turn.',
      }
    if (owner.steering)
      return { status: 'rejected', reason: 'Another steering request is still being delivered.' }
    owner.steering = true
    const receipt = { id: input.inputId, consumed: false }
    owner.steeringInput = receipt
    const done = Promise.withResolvers<void>()
    owner.steeringDone = done.promise
    let sent = false
    const deadline = Date.now() + 10_000
    try {
      this.preflightPrompt({ ...owner.input, promptEnvelope: input.promptEnvelope })
      const workflow = input.promptEnvelope.collaboration
      if (input.promptEnvelope.skillInvocation) {
        const listed = await owner.connection!.request(
          'skills/list',
          { cwds: [owner.input.cwd], forceReload: true },
          { timeoutMs: Math.max(1, deadline - Date.now()), signal, canDispatch: current },
        )
        if (Reflect.get(listed, 'error')) throw new Error('Native Skills are unavailable.')
        const catalog = nativeCodexSkillListSchema.parse(Reflect.get(listed, 'result'))
        const directory = catalog.data.find((entry) => entry.cwd === owner.input.cwd)
        if (!directory || directory.errors.length) throw new Error('Native Skills are incomplete.')
        const bindings = nativeSkillCatalog(
          'codex',
          owner.input.cwd,
          this.runtime.executablePath,
          directory.skills,
        )
        const selected = input.promptEnvelope.skillInvocation.bindings.filter(
          (binding) => binding.agentId === 'codex',
        )
        if (selected.some((binding) => !bindings.some((candidate) => candidate.id === binding.id)))
          throw new Error('The steering Skill binding no longer matches the native catalog.')
      }
      if (owner.steerInputIds.size >= 64)
        throw new AgentExecutionError(
          'runtime_incompatible',
          'Native input observation capacity is occupied.',
          false,
        )
      owner.steerInputIds.add(input.inputId)
      const ownerSourceReader = owner.input.host?.workflow?.sourceReader
      const ownerMcpServerName = resolvePactMcpServerName({
        roleId: owner.input.roleId,
        subagentDepth: owner.input.subagentDepth,
        hasReviewTool:
          collaborationReviewMode(workflow, input.promptEnvelope.collaborationAuthorization) ||
          collaborationInputResultAllowed(
            workflow,
            input.promptEnvelope.collaborationAuthorization,
          ),
        isSideChat: owner.input.isSideChat,
        delegationId: owner.input.delegationId,
      })
      const response = await owner.connection!.request(
        'turn/steer',
        {
          threadId: input.nativeSessionId,
          expectedTurnId: input.nativeTurnId,
          clientUserMessageId: input.inputId,
          input: [
            ...(workflow || ownerSourceReader
              ? [
                  {
                    type: 'text',
                    text: this.runtime.withSourceCallable(
                      workflow
                        ? collaborationInstructions(
                            workflow,
                            input.promptEnvelope.collaborationAuthorization,
                            undefined,
                            {
                              leadReadOnly:
                                owner.input.turnWriteAccess === 'read_only' &&
                                (owner.input.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID &&
                                (owner.input.subagentDepth ?? 0) === 0,
                              delegationAvailable: canDelegate,
                            },
                          )
                        : frozenSourceInstructions,
                      ownerMcpServerName,
                    ),
                  },
                ]
              : []),
            ...codexPromptInput(
              input.promptEnvelope,
              ownerSourceReader
                ? (target) =>
                    // Steer batches stay unauthorized until accepted/consumed; emit only the
                    // unsigned native-root selector here and let readNativeRoot authorize on read.
                    owner.sourceReadForm === 'nativeRoot' &&
                    target.source === 'batch' &&
                    target.batchId &&
                    target.batchId === input.promptEnvelope.inputBatchRef?.id
                      ? {
                          context: 'native-root-v1',
                          source: 'batch',
                          batchId: target.batchId,
                          offset: 0,
                        }
                      : ownerSourceReader.navigation(
                          target,
                          owner.sourceReadForm ?? 'explicitGrant',
                        )
                : undefined,
              cutoffSourceNavigator(ownerSourceReader, owner.sourceReadForm ?? 'explicitGrant'),
              !canDelegate ? { omitCompactRoster: true } : undefined,
            ),
          ],
        },
        {
          timeoutMs: Math.max(1, deadline - Date.now()),
          signal,
          canDispatch: current,
          onDispatch: () => {
            sent = true
            input.recordDispatch('possibly_sent')
          },
        },
      )
      const error = Reflect.get(response, 'error')
      if (receipt.consumed) return { status: 'accepted' }
      // Drain buffered pre-response foreground notifications (including any exact userMessage
      // consumption receipt or pre-steer text deltas) before evaluating RPC error or accepted ACK.
      const drained = owner.waitForBufferedStreamDrain
        ? await owner.waitForBufferedStreamDrain(signal, input.inputId)
        : owner.foregroundHandedOffCleanly === true
      if (receipt.consumed) return { status: 'accepted' }
      const observedSteer = owner.observedSteerConsumptions.get(input.inputId)
      if (observedSteer) {
        owner.observedSteerConsumptions.delete(input.inputId)
        owner.steerInputIds.delete(input.inputId)
        receipt.consumed = true
        owner.input.host?.lifecycle?.recordInputConsumption?.(input.inputId, {
          nativeSessionId: observedSteer.threadId,
          nativeTurnId: observedSteer.turnId,
          executorId: observedSteer.executorId,
        })
        return { status: 'accepted' }
      }
      if (error) {
        if (!drained && sent) {
          throw new AgentExecutionError(
            'unknown_delivery',
            'Codex steering response arrived while foreground stream drain was interrupted. Do not resend automatically.',
            false,
          )
        }
        owner.steerInputIds.delete(input.inputId)
        input.recordDispatch('rejected')
        const missingMethod = typeof error === 'object' && Reflect.get(error, 'code') === -32601
        if (capabilities && missingMethod) capabilities.steering = 'unsupported'
        return {
          status: missingMethod ? 'unsupported' : 'rejected',
          reason: missingMethod
            ? 'This Codex version does not support steering an active turn.'
            : 'Codex rejected steering for this exact active turn. The message was kept.',
        }
      }
      const result = Reflect.get(response, 'result')
      if (
        !result ||
        typeof result !== 'object' ||
        Reflect.get(result, 'turnId') !== input.nativeTurnId
      )
        throw new AgentExecutionError(
          'unknown_delivery',
          'Codex did not confirm the steering request for its exact turn. Do not resend it automatically.',
          false,
        )
      if (capabilities) capabilities.steering = 'supported'
      input.recordDispatch('accepted')
      return { status: 'accepted' }
    } catch (error) {
      if (receipt.consumed) return { status: 'accepted' }
      if (sent)
        throw new AgentExecutionError(
          'unknown_delivery',
          'Codex may have received this steering message. Do not resend it automatically.',
          false,
        )
      owner.steerInputIds.delete(input.inputId)
      input.recordDispatch('rejected')
      if (signal.aborted) throw error
      return { status: 'rejected', reason: 'The steering message was not delivered to Codex.' }
    } finally {
      owner.steering = false
      if (owner.steeringInput === receipt) owner.steeringInput = undefined
      done.resolve()
    }
  }

  run(input: AgentRunInput, signal: AbortSignal): AsyncIterable<NormalizedAgentEvent> {
    return new CodexTurnSession(this.runtime, input, signal).run()
  }

  enrichTitle(input: AgentTitleEnrichmentInput, signal: AbortSignal): Promise<string | undefined> {
    return this.lifecycle.enrichTitle(input, signal)
  }

  setNativeTitle(
    input: AgentNativeTitleInput,
    signal: AbortSignal,
  ): Promise<'synchronized' | 'unavailable' | 'unknown_delivery'> {
    return this.lifecycle.setNativeTitle(input, signal)
  }

  diagnostics(): CodexConnectionDiagnostics & {
    capabilities?: Readonly<CodexConnectionCapabilities>
  } {
    const features = this.runtime.capabilities
    return {
      ...this.connections.diagnostics(),
      ...(features ? { capabilities: { ...features } } : {}),
    }
  }

  dispose(shutdown?: AgentShutdownSettlement): Promise<void> {
    if (this.runtime.disposal) return this.runtime.disposal
    const connection = this.runtime.connection
    if (shutdown) {
      this.runtime.shutdownDeadlineAt = Math.min(
        this.runtime.shutdownDeadlineAt ?? Infinity,
        shutdown.flushDeadlineAt,
      )
      connection?.capShutdownDeadline(this.runtime.shutdownDeadlineAt)
      this.runtime.nativeInspection?.connection?.capShutdownDeadline(
        this.runtime.shutdownDeadlineAt,
      )
    }
    const foreground = shutdown?.foregroundSettlement && connection?.isOpen ? shutdown : undefined
    if (!foreground) this.runtime.disposed = true
    // Publish the single close owner before callbacks or the abort path can reenter.
    const disposal = Promise.resolve().then(() =>
      this.connections.closeAdapter(
        shutdown
          ? { ...shutdown, foregroundSettlement: foreground?.foregroundSettlement }
          : undefined,
      ),
    )
    this.runtime.disposal = disposal
    void disposal.catch(() => {
      // A later explicit disposal can join a late physical release. The native
      // close owners keep their original promises and are never restarted here.
      this.runtime.disposed = true
      if (this.runtime.disposal === disposal) this.runtime.disposal = undefined
    })
    return disposal
  }

  hasLiveBackgroundWork(runId?: string, executorId?: string): boolean {
    return (
      [...this.runtime.nativeBackground].some(
        (background) =>
          !runId ||
          (background.input.runId === runId &&
            (!executorId || background.connection?.executorId === executorId)),
      ) ||
      [...this.runtime.nativeForkOwners].some(
        ([id, owner]) =>
          !runId || (id === runId && (!executorId || owner.executorId === executorId)),
      )
    )
  }

  // A live child prevents reconnecting to remove external MCPs or add root tools.
  canCoordinateWithLiveBackground(turn: import('@pact/agent-runtime').LiveBackgroundTurn): boolean {
    const owner = this.runtime.loadedThreadOwners.get(turn.nativeSessionId)
    if (
      !owner ||
      owner.sessionId !== turn.sessionId ||
      owner.roleId !== turn.roleId ||
      owner.sideChat ||
      this.runtime.disposed
    )
      return false
    const strict = turn.roleCapability === 'write' && turn.turnWriteAccess === 'read_only'
    if (!strict && owner.externalMcpDisabled) return false
    return !codexRequiresColdCatalog(
      owner,
      {
        mcpServerName: PACT_MCP_SERVER_NAMES.lead,
        sideChat: false,
        taskControls: !!turn.taskControls,
        codeTrail: Boolean(turn.codeTrail),
        // Ordinary Main Lead can inspect, create/message and organize sessions.
        sessionControlMask: codexSessionControlMask(
          { canCreateOrMessage: true, canOrganize: true },
          true,
          false,
          true,
        ),
        delegateRoleDescription:
          this.runtime.capabilities?.roleDelegation === 'supported'
            ? buildDelegateRoleToolDescription(turn.compactRoster)
            : undefined,
      },
      strict,
    )
  }

  hasActiveResources(): boolean {
    return (
      this.runtime.nativeCheck.active ||
      this.runtime.nativeInspection !== undefined ||
      this.runtime.nativeForkFiles.active ||
      this.runtime.pendingSettingsBarriers.size > 0 ||
      this.hasLiveBackgroundWork()
    )
  }

  whenPhysicallyReleased(): Promise<void> | undefined {
    return this.connections.whenUnconfirmedClosingsReleased()
  }

  hasActiveBackgroundWork(runId?: string, executorId?: string): boolean {
    return runId ? this.hasLiveBackgroundWork(runId, executorId) : this.hasActiveResources()
  }

  backgroundWork(runId: string, executorId: string): 'working' | 'stoppable' | undefined {
    const owner = [...this.runtime.nativeBackground].find(
      (item) => item.input.runId === runId && item.connection?.executorId === executorId,
    )
    return owner ? this.describeBackgroundWork(owner) : undefined
  }

  private describeBackgroundWork(owner: NativeBackground): 'working' | 'stoppable' | undefined {
    if (
      !owner.rootTerminal ||
      owner.closed ||
      !owner.connection?.isOpen ||
      (!owner.threads.size && !owner.operations.size && !owner.spawns.size)
    )
      return undefined
    if (
      owner.unknown ||
      owner.untrackedWork ||
      owner.spawns.size ||
      owner.early.length ||
      [...owner.threads].some((thread) => !owner.turns.has(thread)) ||
      [...owner.operations].some((key) => {
        const operation: unknown = JSON.parse(key)
        if (!Array.isArray(operation)) return true
        const [thread, turn, id] = operation
        if (typeof thread !== 'string' || typeof turn !== 'string' || typeof id !== 'string')
          return true
        return thread === owner.primaryThreadId
          ? turn !== owner.primaryTurnId || !owner.foregroundCommands.has(id)
          : !owner.threads.has(thread) || owner.turns.get(thread) !== turn
      })
    )
      return 'working'
    return 'stoppable'
  }

  async stopBackgroundWork(runId: string, executorId: string, signal: AbortSignal): Promise<void> {
    const owner = [...this.runtime.nativeBackground].find(
      (item) => item.input.runId === runId && item.connection?.executorId === executorId,
    )
    const connection = owner?.connection
    if (!owner || !connection || this.describeBackgroundWork(owner) !== 'stoppable')
      throw new Error('The original Codex background work is no longer available to stop.')
    const commands = new Map(owner.foregroundCommands)
    const children = [...owner.threads].map((thread) => [thread, owner.turns.get(thread)!] as const)
    if (commands.size && owner.primaryThreadId && owner.primaryTurnId)
      await this.connections.interruptForegroundCommands(
        owner,
        connection,
        owner.primaryThreadId,
        owner.primaryTurnId,
        commands,
        signal,
        true,
      )
    for (const [thread, turn] of children) {
      if (
        signal.aborted ||
        this.runtime.disposed ||
        this.runtime.connection !== connection ||
        owner.connection !== connection ||
        !connection.isOpen
      )
        throw new Error('Native interruption ownership is no longer current.')
      if (owner.closed) return
      if (!owner.threads.has(thread) || owner.turns.get(thread) !== turn) continue
      // oxlint-disable-next-line no-await-in-loop -- Exact owned child Turns share one Stop deadline.
      await this.connections.interruptForegroundCommands(
        owner,
        connection,
        thread,
        turn,
        new Map(),
        signal,
      )
    }
  }

  private beginNativeCheck<T>(
    signal: AbortSignal,
    operation: (signal: AbortSignal) => Promise<T>,
    context?: AgentNativeCheckContext,
  ): AgentNativeCheckOperation<T> {
    const check = this.runtime.nativeCheck.begin(signal, operation, context)
    void check.physicalCompletion.then(
      () => this.connections.scheduleIdleDisconnect(),
      () => undefined,
    )
    return check
  }

  private trackNativeBackground(
    background: NativeBackground,
    item: object,
    ownerThreadId?: string,
    ownerTurnId?: string,
  ): void {
    const type = Reflect.get(item, 'type')
    if (
      ['commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall'].includes(String(type))
    ) {
      const id = Reflect.get(item, 'id')
      if (typeof id !== 'string' || !ownerThreadId || !ownerTurnId) {
        background.unknown = true
        background.untrackedWork = true
        return
      }
      background.operations.delete(JSON.stringify([ownerThreadId, ownerTurnId, id]))
      if (
        ownerThreadId === background.primaryThreadId &&
        ownerTurnId === background.primaryTurnId &&
        background.foregroundCommands.has(id)
      ) {
        const handle = background.foregroundCommands.get(id)
        background.foregroundCommands.delete(id)
        background.foregroundCommandBytes -= Buffer.byteLength(JSON.stringify([id, handle ?? null]))
      }
    } else if (type === 'collabAgentToolCall' || type === 'collabToolCall') {
      const itemId = Reflect.get(item, 'id')
      if (typeof itemId === 'string' && ownerThreadId && ownerTurnId)
        background.spawns.delete(JSON.stringify([ownerThreadId, ownerTurnId, itemId]))
      const sender = Reflect.get(item, 'senderThreadId')
      if (sender !== ownerThreadId || typeof ownerThreadId !== 'string') {
        background.unknown = true
        background.untrackedWork = true
        return
      }
      const receivers = Reflect.get(item, 'receiverThreadIds')
      const states = Reflect.get(item, 'agentsStates')
      if (!Array.isArray(receivers) || receivers.length > 64) {
        background.unknown = true
        background.untrackedWork = true
        return
      }
      for (const id of receivers) {
        if (typeof id !== 'string' || id.length > 1024) {
          background.unknown = true
          background.untrackedWork = true
          continue
        }
        const state = states && typeof states === 'object' ? Reflect.get(states, id) : undefined
        const status = state && typeof state === 'object' ? Reflect.get(state, 'status') : undefined
        if (!background.parents.has(id)) {
          if (Reflect.get(item, 'tool') !== 'spawnAgent' || background.parents.size >= 64) {
            background.unknown = true
            background.untrackedWork = true
            continue
          }
          background.parents.set(id, ownerThreadId)
        }
        if (['completed', 'errored', 'shutdown', 'notFound'].includes(String(status)))
          background.threads.delete(id)
        else background.threads.add(id)
      }
    }
  }

  private settleNativeBackground(background: NativeBackground): void {
    if (background.closed) return
    background.closed = true
    if (background.sourceGrant)
      this.runtime.peerToolServer.retireSourceReader(background.sourceGrant)
    background.foregroundCommands.clear()
    background.steerInputIds.clear()
    background.foregroundCommandBytes = 0
    background.release?.()
    clearTimeout(background.earlyTimer)
    for (const entry of background.early) entry.reservation.release()
    background.early = []
    background.earlyBytes = 0
    background.observation.abort()
    for (const [thread, turn] of background.turns)
      this.runtime.retiredNativeTurns.add(JSON.stringify([thread, turn]))
    if (background.primaryThreadId && background.primaryTurnId)
      this.runtime.retiredNativeTurns.add(
        JSON.stringify([background.primaryThreadId, background.primaryTurnId]),
      )
    for (const child of background.parents.keys()) this.runtime.retiredNativeChildren.add(child)
    for (const retired of [this.runtime.retiredNativeTurns, this.runtime.retiredNativeChildren]) {
      let bytes = [...retired].reduce((sum, identity) => sum + Buffer.byteLength(identity), 0)
      while (retired.size > 256 || bytes > 512 * 1024) {
        const oldest = retired.values().next().value
        if (!oldest) break
        retired.delete(oldest)
        bytes -= Buffer.byteLength(oldest)
      }
    }
    this.runtime.nativeBackground.delete(background)
    nativeFileChangesSettled(
      background.input,
      background.unknown ? 'unknown' : 'settled',
      background.rootInputWithheld
        ? 'workflow_input_withheld'
        : background.rootNotStarted
          ? 'native_turn_not_started'
          : background.unknown
            ? 'native_observation_released'
            : 'native_work_drained',
    )
    this.connections.scheduleIdleDisconnect()
  }

  private runIdentity(
    input: Pick<AgentRunInput, 'sessionId' | 'runId' | 'bindingGeneration'>,
    nativeSessionId: string,
    nativeTurnId?: string,
  ): NativeEvidenceIdentity {
    return {
      sessionId: input.sessionId,
      agentId: this.id,
      runId: input.runId,
      requestId: input.runId,
      nativeSessionId,
      bindingGeneration: input.bindingGeneration ?? 1,
      executorId: this.executorId,
      ...(nativeTurnId ? { nativeTurnId } : {}),
    }
  }

  private admitEvidenceCache(): void {
    const bytes = (): number =>
      [...this.runtime.terminalEvidence.values()].reduce(
        (sum, entry) => sum + freezeNativeJsonFrame(entry),
        0,
      )
    while (this.runtime.terminalEvidence.size > 8 || bytes() > 16 * 1024 * 1024) {
      const oldest = this.runtime.terminalEvidence.keys().next().value!
      this.runtime.terminalEvidence.delete(oldest)
      this.runtime.ephemeralTerminalRunIds.delete(oldest)
    }
    for (;;) {
      try {
        this.runtime.evidenceCacheWork.resize(bytes())
        return
      } catch (error) {
        if (!(error instanceof AgentExecutionError) || !this.runtime.terminalEvidence.size)
          throw error
        const oldest = this.runtime.terminalEvidence.keys().next().value!
        this.runtime.terminalEvidence.delete(oldest)
        this.runtime.ephemeralTerminalRunIds.delete(oldest)
      }
    }
  }

  private recordTerminal(
    input: AgentRunInput,
    nativeSessionId: string,
    nativeTurnId: string,
    outcome: 'completed' | 'failed' | 'interrupted',
    answer: { outputId: string } & AnswerSnapshot,
    workflow?: {
      plan?: { nativeId: string; text: string } | undefined
      reviewResult?: CollaborationReviewObservation | undefined
      inputResult?: CollaborationInputObservation | undefined
    },
  ): void {
    const evidence: Extract<NativeProbeResult, { kind: 'ended' }> = {
      kind: 'ended',
      source: 'live_terminal',
      outcome,
      ...(answer.text || (outcome === 'completed' && (workflow?.plan || workflow?.reviewResult))
        ? {
            output: {
              outputId: answer.outputId,
              text: answer.text,
              ...(answer.finalSegmentOffset !== undefined
                ? { finalSegmentOffset: answer.finalSegmentOffset }
                : {}),
              completeness: outcome === 'completed' ? 'complete' : 'partial',
              ...(outcome === 'completed' && workflow?.plan ? { plan: workflow.plan } : {}),
              ...(outcome === 'completed' && workflow?.reviewResult
                ? { reviewResult: workflow.reviewResult }
                : {}),
              ...(outcome === 'completed' && workflow?.inputResult
                ? { inputResult: workflow.inputResult }
                : {}),
            },
          }
        : {}),
      identity: this.runIdentity(input, nativeSessionId, nativeTurnId),
    }
    if (!this.runtime.disposed) {
      this.runtime.terminalEvidence.delete(input.runId)
      this.runtime.terminalEvidence.set(input.runId, evidence)
      if (input.rolePersistence === 'ephemeral_cold') {
        this.runtime.ephemeralTerminalRunIds.add(input.runId)
      } else {
        this.runtime.ephemeralTerminalRunIds.delete(input.runId)
      }
      this.admitEvidenceCache()
    }
    input.host?.lifecycle?.recordNativeEvidence?.(evidence)
  }
}
