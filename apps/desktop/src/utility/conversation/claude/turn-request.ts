import type {
  HookCallbackMatcher,
  HookEvent,
  query,
  SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk'
import type { ChildProcess } from 'node:child_process'

import type {
  AgentRunInput,
  PostTerminalSuccessor,
  AgentSteerInput,
  AgentSteerResult,
  RunLifecycleKernel,
} from '@pact/agent-runtime'
import type { NormalizedAgentEvent, RunEffectiveExecutionSettings } from '@pact/contracts'

import { PACT_MCP_SERVER_NAMES } from '@pact/contracts'

import type { NativePermissionWait } from '../native-permission-wait'
import type { NativeWorkingMemory, NativeMemoryReservation } from '../native-working-memory'
import type { TurnResourceScope } from '../turn-resource-scope'
import type { ClaudePlanCaptureCoordinator } from './plan-capture-coordinator'
import type { createClaudeTurnMcpServer } from './turn-mcp-server'

import { AgentExecutionError, NativeInputWithheldError } from '../agent-execution-error'
import { CLAUDE_FROZEN_SKILL_MESSAGE, hasClaudeNativeSkill } from '../collaboration-prompt'
import { nativeSkillCatalog } from '../native-skill-catalog'
import {
  type ClaudeLiveSession,
  wrapClaudeLiveSessionHooks,
  type ClaudeLiveSessionOwner,
  type ClaudePendingSuccessor,
} from './live-session'
import {
  bindClaudeSteeringReservation,
  buildClaudeAllowedToolsOption,
  buildClaudeSystemPromptOption,
  CLAUDE_UNMANAGED_WORKTREE_DISALLOWED_TOOLS,
  buildClaudeToolPermissionOptions,
  claudeTurnInstructions,
  configureFastMode,
  confirmAutoMode,
  confirmNativeExecutionMode,
  elicitationHandler,
  isClaudeHookOnFailureUnsupportedError,
  permissionHandler,
  promptMessages,
  readClaudeAppliedSettings,
  runSettingsOptions,
  settleClaudeSteeringFailure,
  usesNativeBypassPermissions,
  validateClaudeSteeringAdmission,
  verifyClaudeSteeringSkills,
  withDeadline,
  type ClaudeTurnPolicy,
} from './permissions-and-settings'
import {
  FAST_MODE_CHECK_TIMEOUT_MS,
  MAX_STEERING_INPUTS,
  PERMISSION_MODE_TIMEOUT_MS,
  type ClaudeAdapterRuntime,
  type ClaudeSteeringInput,
} from './types'

interface ClaudeRequestOwner {
  readonly runtime: ClaudeAdapterRuntime
  readonly input: AgentRunInput
  readonly signal: AbortSignal
  readonly kernel: RunLifecycleKernel
  readonly sessionScope: TurnResourceScope
  readonly queryMemory: NativeWorkingMemory
  readonly planCapture: ClaudePlanCaptureCoordinator
  readonly permissionWait: NativePermissionWait
  readonly backgroundControlSignal: AbortSignal
  readonly sessionControlSignal: AbortSignal
  readonly startupDeadline: number
  readonly resolvedSessionId: string
  readonly policy: ClaudeTurnPolicy
  readonly sourceReader: NonNullable<NonNullable<AgentRunInput['host']>['workflow']>['sourceReader']
  readonly hasSourceReader: boolean
  readonly sourceGrant: { runId: string; grant: string; active: boolean } | undefined

  currentQuery(): ReturnType<typeof query> | undefined
  currentLiveSession(): ClaudeLiveSession | undefined
  currentActor(): ChildProcess | undefined
  currentExecutorId(): string
  isForegroundReleased(): boolean
  isTerminal(): boolean
  isTransportReleased(): boolean
  isTurnStarted(): boolean
  reportUnknown(): void
  onAbort(): void
  isControlRevoked(): boolean
  canSubmitSuccessor(pending?: ClaudePendingSuccessor): boolean
  submitSuccessor(request: PostTerminalSuccessor): Promise<void>
  isPostTerminalWakeDelegationAllowed(): boolean
  isPostTerminalWakeTaskControlAllowed(): boolean
}

// One turn owns its input gates, steering reservations and tool authorization.
// A reused Query resolves the current live owner at callback time.
export class ClaudeTurnRequest {
  private sdkHooksCache: Partial<Record<HookEvent, HookCallbackMatcher[]>> | undefined
  sessionStarted = false
  nativeNotStarted = false
  inputWithheldError: NativeInputWithheldError | undefined
  deliveryAttempted = false
  nativeQueueCancellationSupported = false
  skillCatalogChangedDuringRun = false
  speedDetail: string | undefined
  private inputReservation: NativeMemoryReservation | undefined
  private open = true
  get inputOpen() {
    return this.open
  }
  private pendingInput: ClaudeSteeringInput | undefined
  private wakeInput: (() => void) | undefined
  readonly steeredInputs = new Map<string, ClaudeSteeringInput>()
  private readonly speedInput: PromiseWithResolvers<boolean> | undefined
  private readonly recoveryInput: PromiseWithResolvers<boolean> | undefined
  private readonly skillInput: PromiseWithResolvers<boolean> | undefined
  private confirmPermissionInput: ((confirmed: boolean) => void) | undefined
  private readonly permissionInput: Promise<boolean> | undefined
  private readonly bindingInput?: PromiseWithResolvers<boolean>
  private verifiedSkills:
    | { readonly session: ReturnType<typeof query>; readonly version: number }
    | undefined

  constructor(private readonly owner: ClaudeRequestOwner) {
    const { input, policy } = owner
    if (policy.requireBlockingReadOnlyHook && !input.nativeSessionId)
      this.bindingInput = Promise.withResolvers<boolean>()
    this.speedInput = input.speed === 'fast' ? Promise.withResolvers<boolean>() : undefined
    this.recoveryInput = input.host?.recovery ? Promise.withResolvers<boolean>() : undefined
    this.skillInput = input.promptEnvelope.skillInvocation
      ? Promise.withResolvers<boolean>()
      : undefined
    this.permissionInput =
      policy.nativePlanning ||
      usesNativeBypassPermissions(policy) ||
      policy.effectivePermissionMode === 'auto' ||
      (!policy.strictFrozenReadOnly && policy.effectivePermissionMode === 'native')
        ? new Promise<boolean>((resolve) => {
            this.confirmPermissionInput = resolve
          })
        : undefined
  }

  get waitsForBinding() {
    return Boolean(this.bindingInput && !this.sessionStarted)
  }

  get defersStart() {
    return Boolean(this.permissionInput || this.speedInput || this.bindingInput)
  }

  cancelStartup(final = false) {
    this.bindingInput?.resolve(false)
    this.skillInput?.resolve(false)
    this.speedInput?.resolve(false)
    if (final) this.recoveryInput?.resolve(false)
    this.confirmPermissionInput?.(false)
  }

  resetRejectedAttempt() {
    this.deliveryAttempted = false
    this.verifiedSkills = undefined
    this.inputReservation?.release()
    this.inputReservation = undefined
  }

  consumeSteering(entry: ClaudeSteeringInput) {
    entry.request.recordConsumption(entry.request.inputId)
    this.owner.currentLiveSession()?.acknowledgeRoster(entry.request.inputId)
    entry.consumed = true
    if (this.pendingInput === entry) this.pendingInput = undefined
    this.wakeInput?.()
    this.wakeInput = undefined
  }

  closeInput(onFirstClose?: () => void) {
    const wasOpen = this.open
    this.open = false
    if (wasOpen) onFirstClose?.()
    this.rejectUnyieldedPendingSteering()
    this.wakeInput?.()
    this.wakeInput = undefined
  }
  unfinishedSteering(): boolean {
    return [...this.steeredInputs.values()].some((entry) => entry.yielded && !entry.finished)
  }

  private rejectUnyieldedPendingSteering(): void {
    if (!this.pendingInput || this.pendingInput.yielded) return
    const entry = this.pendingInput
    this.pendingInput = undefined
    this.steeredInputs.delete(entry.request.inputId)
    try {
      entry.request.recordDispatch('rejected')
    } catch {
      this.owner.reportUnknown()
    }
    entry.result.resolve({
      status: 'rejected',
      reason: 'The message was not delivered before the target execution ended.',
    })
  }

  private blocksNativeSkill(envelope: AgentRunInput['promptEnvelope']): boolean {
    const { strictFrozenReadOnly, nativePlanning } = this.owner.policy
    return (
      (strictFrozenReadOnly || nativePlanning) && hasClaudeNativeSkill(envelope.skillInvocation)
    )
  }

  private steerCurrent(request: AgentSteerInput, requestSignal: AbortSignal): boolean {
    return (
      this.inputOpen &&
      !this.owner.runtime.disposed &&
      !this.owner.signal.aborted &&
      !requestSignal.aborted &&
      !this.blocksNativeSkill(request.promptEnvelope) &&
      !this.owner.isForegroundReleased() &&
      !this.owner.isTerminal() &&
      !this.owner.isTransportReleased() &&
      this.owner.isTurnStarted() &&
      request.runId === this.owner.input.runId &&
      request.nativeSessionId === this.owner.resolvedSessionId &&
      request.nativeTurnId === this.owner.input.runId &&
      request.nativeGeneration === this.owner.input.nativeGeneration &&
      request.bindingGeneration === (this.owner.input.bindingGeneration ?? 1) &&
      request.promptEnvelope.sessionId === this.owner.input.sessionId
    )
  }

  async steer(request: AgentSteerInput, requestSignal: AbortSignal): Promise<AgentSteerResult> {
    if (this.blocksNativeSkill(request.promptEnvelope))
      return { status: 'rejected', reason: CLAUDE_FROZEN_SKILL_MESSAGE }
    const session = this.steerCurrent(request, requestSignal) && this.owner.currentQuery()
    if (!session)
      return {
        status: 'rejected',
        reason: 'The target execution is no longer available for steering.',
      }
    const admissionRejection = validateClaudeSteeringAdmission({
      nativeQueueCancellationSupported: this.nativeQueueCancellationSupported,
      session,
      hasPendingInput: Boolean(this.pendingInput),
      steeredInputsCount: this.steeredInputs.size,
      maxSteeringInputs: MAX_STEERING_INPUTS,
      alreadyTracked: this.steeredInputs.has(request.inputId),
      inputId: request.inputId,
      duty: request.promptEnvelope.collaboration,
      scope: request.promptEnvelope.collaborationAuthorization,
      workflowId: this.owner.policy.workflow?.id,
      runtimeId: this.owner.runtime.id,
      runId: this.owner.input.runId,
    })
    if (admissionRejection) return admissionRejection
    const controller = new AbortController()
    const entry: ClaudeSteeringInput = {
      request,
      signal: AbortSignal.any([this.owner.signal, requestSignal, controller.signal]),
      result: Promise.withResolvers<AgentSteerResult>(),
      started: false,
      yielded: false,
      consumed: false,
      finished: false,
      cancelled: false,
    }
    this.pendingInput = entry
    this.owner.planCapture.invalidateTerminalPlanIntent()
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

  private successorInput?: ClaudePendingSuccessor | undefined

  offerSuccessor(pending: ClaudePendingSuccessor) {
    this.successorInput = pending
    this.wakeInput?.()
    this.wakeInput = undefined
  }

  withdrawSuccessor(pending: ClaudePendingSuccessor) {
    if (this.successorInput === pending) this.successorInput = undefined
  }

  private async *successorMessages(pending: ClaudePendingSuccessor): AsyncIterable<SDKUserMessage> {
    const { request, controller } = pending
    const { promptEnvelope, turn } = request
    const live = this.owner.currentLiveSession()
    if (!live || live.successor !== pending) return
    const version = live.skillCatalogVersion
    const signal = controller.signal
    try {
      if (turn.requireBlockingReadOnlyHook && hasClaudeNativeSkill(promptEnvelope.skillInvocation))
        throw new AgentExecutionError('permission_blocked', CLAUDE_FROZEN_SKILL_MESSAGE, false)
      if (promptEnvelope.skillInvocation)
        await verifyClaudeSteeringSkills({
          skillCatalogChangedDuringRun: false,
          session: live.query,
          cwd: turn.cwd,
          executablePath: this.owner.runtime.executablePath,
          bindings: promptEnvelope.skillInvocation.bindings,
          signal,
        })
      const input: AgentRunInput = {
        runId: request.runId,
        sessionId: turn.sessionId,
        nativeSessionId: turn.nativeSessionId,
        bindingGeneration: turn.bindingGeneration,
        cwd: turn.cwd,
        runPurpose: 'ordinary',
        roleId: turn.roleId,
        rolePersistence: 'persistent',
        roleCapability: turn.roleCapability,
        promptEnvelope: { ...promptEnvelope, compactRoster: turn.compactRoster },
        expectedBackgroundHandoff: turn,
        turnWriteAccess: turn.turnWriteAccess,
        requireBlockingReadOnlyHook: turn.requireBlockingReadOnlyHook ?? false,
        strictFrozenReadOnly: !!turn.requireBlockingReadOnlyHook,
        roleInstructions: turn.roleInstructions,
        permissionMode: turn.permissionMode,
        model: turn.model ?? null,
        effort: turn.effort ?? null,
        ...(turn.speed ? { speed: turn.speed } : {}),
        host: { workflow: { sourceReader: request.sourceReader } },
      }
      yield* promptMessages(
        input,
        turn.nativeSessionId,
        () => {
          if (
            !this.inputOpen ||
            !this.owner.canSubmitSuccessor(pending) ||
            signal.aborted ||
            (promptEnvelope.skillInvocation && version !== live.skillCatalogVersion)
          )
            throw new Error('Claude successor preparation was revoked.')
          request.beforeYield()
          pending.yielded = true
          return true
        },
        undefined,
        signal,
        undefined,
        this.owner.queryMemory,
        (reservation) => {
          void pending.ready.promise.then(() => reservation.release())
        },
        undefined,
        {
          omitCompactRoster: () => !this.owner.policy.delegateRoleAllowed || live.canOmitRoster,
          onRosterSent: () => live.markRosterSent(request.runId),
        },
      )
    } catch (error) {
      pending.result.reject(error)
    }
  }

  async *steeringMessages(): AsyncIterable<SDKUserMessage> {
    while (true) {
      if (!this.inputOpen) return
      if (this.successorInput) {
        const pending = this.successorInput
        this.successorInput = undefined
        yield* this.successorMessages(pending)
        continue
      }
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
            session: this.owner.currentQuery(),
            cwd: this.owner.input.cwd,
            executablePath: this.owner.runtime.executablePath,
            bindings: envelope.skillInvocation.bindings,
            signal: entry.signal,
          })
        }
        yield* promptMessages(
          { ...this.owner.input, runId: entry.request.inputId, promptEnvelope: envelope },
          this.owner.resolvedSessionId,
          () => {
            if (!this.steerCurrent(entry.request, entry.signal)) return false
            entry.request.recordDispatch('possibly_sent')
            entry.yielded = true
            return true
          },
          undefined,
          entry.signal,
          undefined,
          this.owner.queryMemory,
          (reservation) =>
            bindClaudeSteeringReservation(this.owner.sessionScope, entry, reservation),
          {
            priority: 'next',
            prefix: claudeTurnInstructions(
              envelope.collaboration,
              envelope.collaborationAuthorization,
              this.owner.hasSourceReader,
              this.owner.policy.effectiveReadOnly && this.owner.policy.isLeadRoot,
              this.owner.policy.delegateRoleAllowed,
            ),
          },
          {
            onRosterSent: () => {
              if (
                this.owner.policy.delegateRoleAllowed &&
                envelope.compactRoster === this.owner.input.promptEnvelope.compactRoster
              )
                this.owner.currentLiveSession()?.markRosterSent(entry.request.inputId)
            },
            omitCompactRoster: () =>
              !this.owner.policy.delegateRoleAllowed ||
              (this.owner.currentLiveSession()?.rosterAccepted === true &&
                envelope.compactRoster === this.owner.input.promptEnvelope.compactRoster),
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
          this.owner.reportUnknown()
        }
        if (this.pendingInput === entry) this.pendingInput = undefined
      }
    }
  }

  usesHookOnFailureBlock(): boolean {
    return (
      this.owner.runtime.hookOnFailureSupported !== false &&
      (this.owner.policy.effectiveReadOnly ||
        this.owner.policy.delegateRoleAllowed ||
        Boolean(this.owner.policy.codeTrailToolName) ||
        Boolean(this.owner.policy.taskControlToolNames?.length) ||
        this.owner.policy.hasDeferredMcpTools)
    )
  }

  async *createRootPromptStream(
    attemptSignal?: AbortSignal,
    suppressConfirmedUnsent?: () => boolean,
  ): AsyncIterable<SDKUserMessage> {
    let rootYielded = false
    const streamSignal = attemptSignal
      ? AbortSignal.any([this.owner.signal, attemptSignal])
      : this.owner.signal
    try {
      for await (const message of promptMessages(
        this.owner.input,
        this.owner.resolvedSessionId,
        () => {
          try {
            const live = this.owner.currentLiveSession()
            if (live && !live.inbox.isOpen) {
              return false
            }
            if (
              this.owner.input.host?.recovery?.expected &&
              this.owner.input.host.recovery.canDispatch?.() !== true
            )
              throw new NativeInputWithheldError(
                'The replacement authority changed before native input delivery.',
              )
            this.owner.kernel.recordDispatch(
              'possibly_sent',
              this.owner.resolvedSessionId,
              this.owner.currentExecutorId(),
            )
          } catch (error) {
            if (!(error instanceof NativeInputWithheldError)) throw error
            this.inputWithheldError = error
            this.nativeNotStarted = true
            this.owner.kernel.recordDispatch(
              'rejected',
              this.owner.resolvedSessionId,
              this.owner.currentExecutorId(),
            )
            throw error
          }
          this.owner.currentLiveSession()?.markRosterSent()
          this.deliveryAttempted = true
          if (this.owner.signal.aborted) this.owner.onAbort()
          return true
        },
        this.permissionInput,
        streamSignal,
        this.speedInput || this.recoveryInput || this.bindingInput
          ? Promise.all([
              this.bindingInput?.promise ?? true,
              this.speedInput?.promise ?? true,
              this.skillInput?.promise ?? true,
              this.recoveryInput?.promise ?? true,
            ]).then((gates) => gates.every(Boolean))
          : this.skillInput?.promise,
        this.owner.queryMemory,
        (reservation) => {
          this.inputReservation = this.owner.sessionScope.trackReservation(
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
            !this.owner.policy.delegateRoleAllowed ||
            (this.owner.currentLiveSession()?.canOmitRoster ?? true),
        },
      )) {
        rootYielded = true
        yield message
      }
      if (this.deliveryAttempted) yield* this.steeringMessages()
    } finally {
      if (!rootYielded && !suppressConfirmedUnsent?.()) {
        if (!this.deliveryAttempted) this.nativeNotStarted = true
        this.owner.kernel.recordConfirmedUnsent(
          { kind: 'claude_root_not_yielded' },
          {
            executorId: this.owner.currentExecutorId(),
            nativeSessionId: this.owner.resolvedSessionId,
          },
        )
      }
    }
  }

  private buildCanUseTool() {
    return permissionHandler(
      {
        cwd: this.owner.input.cwd,
        permissionMode: this.owner.policy.effectivePermissionMode,
        isSideChat: this.owner.input.isSideChat,
        readOnly: this.owner.policy.effectiveReadOnly,
        strictFrozenReadOnly: this.owner.policy.strictFrozenReadOnly,
        roleReadOnly: this.owner.policy.roleReadOnly,
        allowFullAccessLocalReadTools: this.owner.policy.allowFullAccessLocalReadTools,
        allowAskUserQuestion: this.owner.policy.allowLeadInteractiveQuestions,
        allowReadOnlySubagents: this.owner.policy.allowReadOnlySubagents,
        allowDeferredToolSearch: this.owner.policy.hasDeferredMcpTools,
        allowRootProgressTools:
          !this.owner.input.delegationId &&
          (this.owner.input.subagentDepth ?? 0) === 0 &&
          !this.owner.policy.strictFrozenReadOnly,
        isTurnEnded: () => this.owner.isTerminal() || this.owner.isTransportReleased(),
        requestPermission: this.owner.input.host?.interactions?.requestPermission,
        requestUserInput: this.owner.input.host?.interactions?.requestUserInput,
      },
      AbortSignal.any([this.owner.signal, this.owner.backgroundControlSignal]),
      this.owner.permissionWait,
      this.owner.policy.nativePlanning
        ? (id, toolInput) => this.owner.planCapture.handlePlanSubmissionPermission(id, toolInput)
        : undefined,
    )
  }

  private buildOnElicitation() {
    return elicitationHandler(
      {
        requestUserInput: this.owner.input.host?.interactions?.requestUserInput,
        allowElicitation:
          !this.owner.policy.effectiveReadOnly || this.owner.policy.allowLeadInteractiveQuestions,
      },
      AbortSignal.any([this.owner.signal, this.owner.backgroundControlSignal]),
      this.owner.permissionWait,
    )
  }

  buildLiveSessionOwner(): ClaudeLiveSessionOwner {
    const canUseTool = this.buildCanUseTool()
    const onElicitation = this.buildOnElicitation()
    return {
      input: this.owner.input,
      policy: this.owner.policy,
      isControlRevoked: () => this.owner.isControlRevoked(),
      canSubmitSuccessor: () => this.owner.canSubmitSuccessor(),
      submitSuccessor: (request) => this.owner.submitSuccessor(request),
      sessionControlSignal: this.owner.sessionControlSignal,
      backgroundControlSignal: this.owner.backgroundControlSignal,
      sourceReader: this.owner.sourceReader,
      sourceGrant: this.owner.sourceGrant,
      canUseTool,
      onElicitation,
      handleHook: async (event, hook, toolUseId, options) => {
        this.sdkHooksCache ??= this.owner.planCapture.buildSdkHooks()
        const callback = this.sdkHooksCache[event]?.[0]?.hooks?.[0]
        return callback ? callback(hook, toolUseId, options) : {}
      },
      isRetired: () =>
        this.owner.runtime.disposed ||
        this.owner.isTransportReleased() ||
        this.owner.isTerminal() ||
        this.owner.isForegroundReleased() ||
        this.owner.signal.aborted,
      isPermissionWaiting: () => this.owner.permissionWait.waiting,
      isPostTerminalWakeDelegationAllowed: () => this.owner.isPostTerminalWakeDelegationAllowed(),
      isPostTerminalWakeTaskControlAllowed: () => this.owner.isPostTerminalWakeTaskControlAllowed(),
      consumeAdmittedSessionControlCall: (toolUseId, toolName, rawInput) =>
        this.owner.planCapture.consumeAdmittedSessionControlCall(toolUseId, toolName, rawInput),
      consumeAdmittedWakeDelegationCall: (toolUseId, args) =>
        this.owner.planCapture.consumeAdmittedWakeDelegationCall(toolUseId, args),
      isDelegationSlotTaken: (capability) =>
        this.owner.planCapture.isDelegationSlotTaken(capability),
      stageValidatedDelegation: (...args) =>
        this.owner.planCapture.stageValidatedDelegation(...args),
      recordRejectedDelegationCall: (toolUseId, args) =>
        this.owner.planCapture.recordRejectedDelegationCall(toolUseId, args),
    }
  }

  createPeerServer(createServer: typeof createClaudeTurnMcpServer, live?: ClaudeLiveSession) {
    return createServer({
      serverName: this.owner.policy.mcpServerName,
      ...(live
        ? {
            successorBarrier: async (signal?: AbortSignal) => {
              if (live.successor) await live.awaitSuccessorMaterializationIfConsumed(signal)
              if (!live.owner || live.owner.isControlRevoked())
                throw new Error('Claude tool control was revoked.')
            },
          }
        : {}),
      input: this.owner.input,
      ...this.owner.policy,
      ...(live ? { getInput: () => live.owner?.input ?? this.owner.input } : {}),
      hasSourceReader: this.owner.hasSourceReader,
      sourceReader: this.owner.sourceReader,
      sourceGrant: this.owner.sourceGrant,
      ...(live
        ? {
            getSourceReader: () => live.owner?.sourceReader,
            getSourceGrant: () => live.owner?.sourceGrant,
            queueDisposeSignal: live.abortController.signal,
          }
        : {}),
      leadReadOnly: this.owner.policy.effectiveReadOnly && this.owner.policy.isLeadRoot,
      consumeAdmittedSessionControlCall: (toolUseId, toolName, rawInput) =>
        live
          ? live.owner?.consumeAdmittedSessionControlCall(toolUseId, toolName, rawInput)
          : this.owner.planCapture.consumeAdmittedSessionControlCall(toolUseId, toolName, rawInput),
      sessionControlSignal: this.owner.sessionControlSignal,
      ...(live ? { getSessionControlSignal: () => live.owner?.sessionControlSignal } : {}),
      getWakeTaskControlSignal: () => {
        const owner = live ? live.owner : this.owner
        return owner?.isPostTerminalWakeTaskControlAllowed()
          ? owner.backgroundControlSignal
          : undefined
      },
      openPlanPublish: this.owner.planCapture.openPlanPublish,
      permissionWait: this.owner.permissionWait,
      ...(live ? { isPermissionWaiting: () => live.owner?.isPermissionWaiting() ?? false } : {}),
      isRetired: () =>
        live
          ? (live.owner?.isRetired() ?? true)
          : this.owner.runtime.disposed ||
            this.owner.isTransportReleased() ||
            this.owner.isTerminal() ||
            this.owner.isForegroundReleased() ||
            this.owner.signal.aborted,
      isPostTerminalWakeDelegationAllowed: () =>
        live
          ? (live.owner?.isPostTerminalWakeDelegationAllowed() ?? false)
          : this.owner.isPostTerminalWakeDelegationAllowed(),
      consumeAdmittedWakeDelegationCall: (toolUseId, args) =>
        live
          ? live.owner?.consumeAdmittedWakeDelegationCall(toolUseId, args)
          : this.owner.planCapture.consumeAdmittedWakeDelegationCall(toolUseId, args),
      canRetainPlan: () =>
        !this.owner.runtime.disposed &&
        !this.owner.isTransportReleased() &&
        !this.owner.isTerminal() &&
        !this.owner.signal.aborted &&
        !this.owner.planCapture.retentionBlocked &&
        !this.owner.planCapture.planPublication.plan &&
        !this.owner.planCapture.inputResult &&
        !this.owner.permissionWait.waiting,
      isDelegationSlotTaken: (capability) =>
        live
          ? (live.owner?.isDelegationSlotTaken(capability) ?? true)
          : this.owner.planCapture.isDelegationSlotTaken(capability),
      stageValidatedDelegation: (...args) =>
        live
          ? (live.owner?.stageValidatedDelegation(...args) ?? { ok: false, reason: 'capacity' })
          : this.owner.planCapture.stageValidatedDelegation(...args),
      recordRejectedDelegationCall: (toolUseId, args) => {
        if (live) live.owner?.recordRejectedDelegationCall(toolUseId, args)
        else this.owner.planCapture.recordRejectedDelegationCall(toolUseId, args)
      },
      recordValidatedInputResult: (outcome, toolUseId) =>
        this.owner.planCapture.recordValidatedInputResult(outcome, toolUseId),
      stageOpenPlanChunk: (raw, toolUseId) =>
        this.owner.planCapture.stageOpenPlanChunk(raw, toolUseId),
    })
  }

  private hasValidVerifiedSkills(
    activeSession: ReturnType<typeof query>,
    live?: ClaudeLiveSession,
  ): boolean {
    return (
      this.verifiedSkills?.session === activeSession &&
      this.verifiedSkills.version === (live?.skillCatalogVersion ?? 0)
    )
  }

  async verifySelectedSkills(
    activeSession: ReturnType<typeof query>,
    catalogVersion?: number,
  ): Promise<void> {
    if (!this.owner.input.promptEnvelope.skillInvocation) return
    if (this.blocksNativeSkill(this.owner.input.promptEnvelope))
      throw new AgentExecutionError('permission_blocked', CLAUDE_FROZEN_SKILL_MESSAGE, false)
    const selected = this.owner.input.promptEnvelope.skillInvocation.bindings.filter(
      (entry) => entry.agentId === 'claude',
    )
    const commands = await withDeadline(
      activeSession.supportedCommands(),
      Math.max(1, Math.min(10_000, this.owner.startupDeadline - Date.now())),
      this.owner.signal,
    )
    const current = nativeSkillCatalog(
      'claude',
      this.owner.input.cwd,
      this.owner.runtime.executablePath,
      commands.filter((entry) => selected.some((item) => item.name === entry.name)),
    )
    if (selected.some((entry) => !current.some((candidate) => candidate.id === entry.id))) {
      throw new AgentExecutionError(
        'protocol_error',
        'The native Skill catalog changed before this task was sent.',
        false,
      )
    }
    this.verifiedSkills = {
      session: activeSession,
      version: catalogVersion ?? this.owner.currentLiveSession()?.skillCatalogVersion ?? 0,
    }
  }

  startEvent(): NormalizedAgentEvent {
    this.sessionStarted = true
    return {
      agentId: 'claude',
      type: 'session.started',
      nativeSessionId: this.owner.resolvedSessionId,
    }
  }
  async *finishStartup(params: {
    readonly activeSession: ReturnType<typeof query>
    readonly reused: boolean
    readonly live?: ClaudeLiveSession | undefined
    readonly attemptedHookBlock?: boolean | undefined
    readonly onPromptError?: ((error: unknown) => void) | undefined
  }): AsyncGenerator<NormalizedAgentEvent, void, void> {
    const { activeSession, reused, live, attemptedHookBlock = false, onPromptError } = params
    if (this.bindingInput) {
      await withDeadline(
        activeSession.initializationResult(),
        Math.max(1, this.owner.startupDeadline - Date.now()),
        this.owner.signal,
      )
      this.owner.signal.throwIfAborted()
      yield this.startEvent()
      this.bindingInput.resolve(true)
    }
    if (this.speedInput) {
      if (reused) {
        this.speedDetail = live?.cachedSpeedDetail
      } else {
        this.speedDetail = await configureFastMode(
          activeSession,
          () => this.owner.currentActor(),
          this.owner.input,
          this.owner.signal,
          this.owner.queryMemory,
          this.owner.startupDeadline,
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
    if (this.skillInput) {
      if (!this.hasValidVerifiedSkills(activeSession, live)) {
        await this.verifySelectedSkills(activeSession, live?.skillCatalogVersion ?? 0)
      }
      this.skillInput.resolve(true)
    }
    let confirmedFull = false
    if (this.permissionInput) {
      if (!reused) {
        const modeTimeoutMs = Math.max(
          1,
          Math.min(PERMISSION_MODE_TIMEOUT_MS, this.owner.startupDeadline - Date.now()),
        )
        if (this.owner.policy.nativePlanning) {
          await confirmNativeExecutionMode(
            activeSession,
            this.owner.signal,
            modeTimeoutMs,
            'plan',
            this.owner.input.nativeSessionId,
          )
        } else if (usesNativeBypassPermissions(this.owner.policy)) {
          await confirmNativeExecutionMode(
            activeSession,
            this.owner.signal,
            modeTimeoutMs,
            'bypassPermissions',
            this.owner.input.nativeSessionId,
          )
          this.owner.signal.throwIfAborted()
          confirmedFull = true
        } else if (this.owner.policy.effectivePermissionMode === 'auto') {
          await confirmAutoMode(activeSession, this.owner.signal, modeTimeoutMs)
        } else {
          await confirmNativeExecutionMode(
            activeSession,
            this.owner.signal,
            modeTimeoutMs,
            this.owner.policy.workflow ? 'native_workflow' : 'native',
            this.owner.input.nativeSessionId,
          )
        }
      }
      if (!this.sessionStarted) yield this.startEvent()
      this.confirmPermissionInput?.(true)
    }
    if (this.recoveryInput) {
      if (reused) {
        if (live?.cachedEffectiveSettings) {
          this.owner.input.host?.recovery?.recordEffectiveSettings(live.cachedEffectiveSettings, {
            executorId: this.owner.currentExecutorId(),
            nativeSessionId: this.owner.resolvedSessionId,
          })
        }
        this.recoveryInput.resolve(true)
      } else {
        let settings: RunEffectiveExecutionSettings | undefined
        const recoveryController = new AbortController()
        try {
          settings = await withDeadline(
            readClaudeAppliedSettings({
              confirmedFull,
              session: activeSession,
              actor: this.owner.currentActor(),
              input: this.owner.input,
              signal: AbortSignal.any([this.owner.signal, recoveryController.signal]),
              memory: this.owner.queryMemory,
            }),
            Math.max(
              1,
              Math.min(FAST_MODE_CHECK_TIMEOUT_MS, this.owner.startupDeadline - Date.now()),
            ),
            this.owner.signal,
          )
          if (settings) {
            if (live) live.cachedEffectiveSettings = settings
            this.owner.input.host?.recovery?.recordEffectiveSettings(settings, {
              executorId: this.owner.currentExecutorId(),
              nativeSessionId: this.owner.resolvedSessionId,
            })
          }
          if (
            this.owner.input.host?.recovery?.expected &&
            (!settings ||
              JSON.stringify(settings) !==
                JSON.stringify(this.owner.input.host.recovery.expected.settings))
          ) {
            this.inputWithheldError = new NativeInputWithheldError(
              'The native execution settings could not be confirmed unchanged. The replacement input was withheld.',
            )
            this.nativeNotStarted = true
            this.owner.kernel.recordDispatch(
              'rejected',
              this.owner.resolvedSessionId,
              this.owner.currentExecutorId(),
            )
            throw this.inputWithheldError
          }
          this.recoveryInput.resolve(true)
        } catch (error) {
          if (
            this.owner.input.host?.recovery?.expected ||
            this.owner.signal.aborted ||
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
      if (!this.sessionStarted) yield this.startEvent()
      this.owner.signal.throwIfAborted()
      this.speedInput.resolve(true)
    }
    this.owner.kernel.markReadyToDispatch(this.owner.resolvedSessionId)
    if (reused && live) live.inbox.attachTurn(this.createRootPromptStream(), onPromptError)
  }

  queryOptions(
    live: ClaudeLiveSession | undefined,
    peerServer: ReturnType<typeof createClaudeTurnMcpServer>,
  ) {
    const { runPurpose } = this.owner.input
    return {
      canUseTool: live
        ? async (toolName, toolInput, options) => {
            try {
              if (live.successor) await live.awaitSuccessorMaterializationIfConsumed(options.signal)
            } catch {
              return {
                behavior: 'deny' as const,
                message: 'Claude turn handoff was not confirmed.',
              }
            }
            if (!live.owner || live.owner.isControlRevoked()) {
              return {
                behavior: 'deny' as const,
                message: 'No active Pact turn owns this Claude session.',
              }
            }
            return live.owner.canUseTool(toolName, toolInput, options)
          }
        : this.buildCanUseTool(),
      ...(runPurpose === 'incremental_triage'
        ? {
            tools: [],
            disallowedTools: [...CLAUDE_UNMANAGED_WORKTREE_DISALLOWED_TOOLS],
            strictMcpConfig: true,
            permissionMode: 'default' as const,
          }
        : {
            ...buildClaudeAllowedToolsOption({
              ...this.owner.policy,
              requestSessionTitle: Boolean(this.owner.input.promptEnvelope.requestSessionTitle),
              subagentDepth: this.owner.input.subagentDepth ?? 0,
              hasWorkflow: Boolean(this.owner.policy.workflow),
              hasSourceReader: this.owner.hasSourceReader,
              peerServer,
              leadServerName: PACT_MCP_SERVER_NAMES.lead,
              specialistReviewServerName: PACT_MCP_SERVER_NAMES.specialistReview,
            }),
            ...buildClaudeToolPermissionOptions({
              ...this.owner.policy,
              inputPermissionMode: this.owner.input.permissionMode,
            }),
          }),
      onElicitation: live
        ? async (request, options) => {
            try {
              if (live.successor) await live.awaitSuccessorMaterializationIfConsumed(options.signal)
            } catch {
              return { action: 'cancel' as const }
            }
            if (!live.owner || live.owner.isControlRevoked()) return { action: 'cancel' as const }
            return live.owner.onElicitation(request, options)
          }
        : this.buildOnElicitation(),
      systemPrompt: buildClaudeSystemPromptOption({
        runPurpose,
        workflow: this.owner.policy.workflow,
        authorization: this.owner.policy.authorization,
        leadReadOnly: this.owner.policy.effectiveReadOnly && this.owner.policy.isLeadRoot,
        isLeadRoot: this.owner.policy.isLeadRoot,
        hasSourceReader: this.owner.hasSourceReader,
        roleInstructions: this.owner.input.roleInstructions,
        compactRoster:
          this.owner.policy.isLeadRoot && this.owner.policy.delegateRoleAllowed
            ? this.owner.input.promptEnvelope.compactRoster
            : undefined,
      }),
      hooks: live
        ? wrapClaudeLiveSessionHooks(live, this.usesHookOnFailureBlock())
        : this.owner.planCapture.buildSdkHooks(),
      persistSession: this.owner.policy.persistSession,
      includePartialMessages: true,
      includeHookEvents: true,
      settingSources: ['user', 'project', 'local'],
      ...(this.owner.input.nativeSessionId ? { resume: this.owner.input.nativeSessionId } : {}),
      ...(!this.owner.input.nativeSessionId ? { sessionId: this.owner.resolvedSessionId } : {}),
      ...(this.owner.input.model ? { model: this.owner.input.model } : {}),
      ...runSettingsOptions(this.owner.input),
      ...(this.owner.policy.showReasoningSummaries
        ? { thinking: { type: 'adaptive' as const, display: 'summarized' as const } }
        : {}),
    } satisfies NonNullable<Parameters<typeof query>[0]['options']>
  }
}
