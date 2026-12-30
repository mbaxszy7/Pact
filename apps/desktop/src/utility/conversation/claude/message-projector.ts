import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'

import type { NormalizedAgentEvent, RunProgressStepStatus } from '@pact/contracts'

import { canonicalToolKey, type AgentRunInput } from '@pact/agent-runtime'
import {
  collaborationInputResultSchema,
  collaborationPlanRetentionInputSchema,
  collaborationReviewObservationSchema,
  delegateRoleInputSchema,
  isLeadProgressEligible,
  PACT_SKILL_WRITE_TOOL_NAMES,
  PACT_SKILL_READ_TOOL_NAMES,
  resolvePactMcpServerName,
  nativeBackgroundReportIdentitySchema,
  normalizeRunProgressStepStatus,
  normalizeRunProgressSteps,
  sessionTitleInputSchema,
} from '@pact/contracts'

import type { ClaudeAnswerAssembler } from '../claude-answer-assembler'
import type { NativeMemoryReservation, NativeWorkingMemory } from '../native-working-memory'
import type { TurnResourceScope } from '../turn-resource-scope'
import type {
  ClaudeAdapterRuntime,
  ClaudeNativeWork,
  ClaudeNativeWorkObservation,
  ClaudeRecordableEvidence,
  ClaudeSteeringInput,
} from './types'

import { recordDiagnostic } from '../../../diagnostics/utility-log'
import { AgentExecutionError, classifyAgentError } from '../agent-execution-error'
import { mergeWorkflowInput, readWorkflowReview } from '../collaboration-answer'
import { nativeEffectsUncertain } from '../native-file-changes'
import { freezeNativeJsonFrame } from '../native-json-encoder'
import { extractClaudeAssistantUsage, extractClaudeResultUsage } from '../usage-metrics-normalizer'
import {
  clampActivityText,
  completedText,
  describeTool,
  fastModeDisabledDetail,
  isRequestUuid,
} from './permissions-and-settings'
import {
  digestDelegateRoleInput,
  type ClaudePlanCaptureCoordinator,
} from './plan-capture-coordinator'
import { readBoundedRunId } from './types'

export interface ClaudeMessageProjectorHost {
  readonly runtime: ClaudeAdapterRuntime
  readonly input: AgentRunInput
  readonly signal: AbortSignal
  readonly resolvedSessionId: string
  readonly nativeExecutorId: string
  readonly queryMemory: NativeWorkingMemory
  readonly sessionScope: TurnResourceScope
  readonly answer: ClaudeAnswerAssembler
  readonly nativeWork: ClaudeNativeWork
  readonly planCapture: ClaudePlanCaptureCoordinator
  readonly steeredInputs: ReadonlyMap<string, ClaudeSteeringInput>
  readonly showReasoningSummaries: boolean
  readonly nativePlanning: boolean
  readonly nativeRetention: boolean
  readonly nativeOpenPlanPublish: boolean
  readonly nativeReview: boolean
  readonly nativeInputResult: boolean
  readonly delegateRoleAllowed: boolean
  readonly titleToolName: string
  readonly reviewToolName: string
  readonly inputResultToolName: string
  readonly retentionToolName: string
  readonly publishPlanToolName: string
  readonly delegateRoleToolName: string
  readonly isSessionStarted: () => boolean
  readonly isTurnStarted: () => boolean
  readonly markTurnAccepted: () => void
  readonly isTerminalKnown: () => boolean
  readonly getTerminalOutcome: () => 'completed' | 'failed' | 'interrupted' | undefined
  readonly isCurrentRequestMatched: () => boolean
  readonly setCurrentRequestMatched: (matched: boolean) => void
  readonly isForegroundReleased: () => boolean
  readonly isInterruptRequested: () => boolean
  readonly isWakeInterruptRequested: () => boolean
  readonly isBackgroundStopPending?: () => boolean
  readonly getProjectionFailure: () => AgentExecutionError | undefined
  readonly getSpeedDetail: () => string | undefined
  readonly backgroundWork: () => 'working' | 'stoppable' | undefined
  readonly unfinishedSteering: () => boolean
  readonly recordEnding: (outcome: 'completed' | 'failed' | 'interrupted') => void
  readonly failProjection: (error: unknown, deferForegroundFailure?: boolean) => void
  readonly onObservedBackgroundActivity: () => void
  readonly onNativeWorkObserved: (
    observation: ClaudeNativeWorkObservation,
    message: SDKMessage,
  ) => void
  readonly onPostTerminalWakeSignal: (
    trigger:
      | 'session_state'
      | 'stream_event'
      | 'assistant_text'
      | 'assistant_tool'
      | 'assistant_other',
  ) => void
  readonly onPostTerminalSessionIdle: () => void
  readonly onPostTerminalWakeResult: (result: {
    readonly emptyLifecycle: boolean
    readonly originRunId?: string | undefined
  }) => void
  readonly onPostTerminalToolOverflow: () => void
  readonly onWakeAttributionContradicted?: (() => void) | undefined
  readonly recordEvidence?: ((fact: ClaudeRecordableEvidence) => void) | undefined
  readonly onNativeQueueCancellationSupported: (supported: boolean) => void
  readonly onSkillCatalogChanged: () => void
  readonly onSteeredInputConsumed: (entry: ClaudeSteeringInput) => void
}

/**
 * Cohesive SDK frame projector and post-terminal background-report admitter for
 * a single `ClaudeTurnSession`. Owns bounded reasoning, tool, title, and deferred
 * steering-result state while delegating Turn lifecycle mutations back to the session.
 */
export class ClaudeMessageProjector {
  private readonly reasoningBlocks = new Map<
    number,
    { activityId: string; text: string; bytes: number; emitted: boolean }
  >()
  private reasoningBytes = 0
  private readonly tools = new Map<
    string,
    { toolName: string; title: string; detail?: string | undefined }
  >()
  private readonly titleCalls = new Map<string, string>()
  private titleRecorded = false
  private readonly progressTasks = new Map<
    string,
    { subject?: string | undefined; activeForm?: string | undefined; status: RunProgressStepStatus }
  >()
  private readonly suppressedProgressToolUseIds = new Set<string>()
  private readonly pendingTaskMutations = new Map<
    string,
    | { readonly kind: 'create'; readonly tempKey: string }
    | {
        readonly kind: 'update'
        readonly taskId: string
        readonly previous:
          | {
              subject?: string | undefined
              activeForm?: string | undefined
              status: RunProgressStepStatus
            }
          | undefined
      }
  >()
  private lastProgressStepsJson: string | undefined

  private assistantMessageId: string
  private nativeResultAssistantText = false
  private nativeResultNumber = 0
  private resolvedModel: string | null
  private lastSpeedState: string | undefined
  private lastAssistantContextUsed: number | undefined
  private knownContextWindow: number | undefined

  private foreignBackgroundInput = false
  private observedBackgroundActivity = false
  private nativeMessageIdentityUnconfirmed = false

  private readonly deferredResultMemory: NativeMemoryReservation
  private deferredResult: SDKMessage | undefined
  private deferredEnding: 'completed' | 'failed' | 'interrupted' | undefined
  private deferredResultHasText = false

  constructor(private readonly host: ClaudeMessageProjectorHost) {
    this.assistantMessageId = host.input.runId
    this.resolvedModel = host.input.model
    this.deferredResultMemory = host.sessionScope.trackReservation(
      'deferred_result_mem',
      host.queryMemory.reserve(0),
    )
  }

  get outstandingToolCount(): number {
    return this.tools.size
  }

  clearDeferredResult(): void {
    this.deferredResult = undefined
    this.deferredEnding = undefined
  }

  discardProjectionState(): void {
    this.reasoningBlocks.clear()
    this.reasoningBytes = 0
    this.tools.clear()
    this.progressTasks.clear()
    this.suppressedProgressToolUseIds.clear()
    this.pendingTaskMutations.clear()
    this.lastProgressStepsJson = undefined
    this.deferredResult = undefined
    this.deferredResultMemory.resize(0)
  }

  private isLeadTopLevelMessage(parentToolUseId: string | null | undefined): boolean {
    return parentToolUseId == null && isLeadProgressEligible(this.host.input)
  }

  private rememberSuppressedProgressTool(toolUseId: string): void {
    if (!toolUseId || toolUseId.length > 1024) return
    if (
      !this.suppressedProgressToolUseIds.has(toolUseId) &&
      this.suppressedProgressToolUseIds.size >= 128
    ) {
      const oldest = this.suppressedProgressToolUseIds.values().next().value
      if (oldest !== undefined) this.suppressedProgressToolUseIds.delete(oldest)
    }
    this.suppressedProgressToolUseIds.add(toolUseId)
  }

  private setProgressTaskBounded(
    key: string,
    entry: {
      subject?: string | undefined
      activeForm?: string | undefined
      status: RunProgressStepStatus
    },
  ): void {
    if (!this.progressTasks.has(key) && this.progressTasks.size >= 64) {
      let evictKey: string | undefined
      for (const [k, v] of this.progressTasks) {
        if (v.status === 'completed' || v.status === 'skipped') {
          evictKey = k
          break
        }
      }
      evictKey ??= this.progressTasks.keys().next().value
      if (evictKey !== undefined) this.progressTasks.delete(evictKey)
    }
    this.progressTasks.set(key, entry)
  }

  private rememberPendingTaskMutation(
    toolUseId: string,
    mutation:
      | { readonly kind: 'create'; readonly tempKey: string }
      | {
          readonly kind: 'update'
          readonly taskId: string
          readonly previous:
            | {
                subject?: string | undefined
                activeForm?: string | undefined
                status: RunProgressStepStatus
              }
            | undefined
        },
  ): void {
    if (!this.pendingTaskMutations.has(toolUseId) && this.pendingTaskMutations.size >= 64) {
      const oldest = this.pendingTaskMutations.keys().next().value
      if (oldest !== undefined) this.pendingTaskMutations.delete(oldest)
    }
    this.pendingTaskMutations.set(toolUseId, mutation)
  }

  private *emitProgressStepsIfChanged(): Generator<NormalizedAgentEvent> {
    const steps = normalizeRunProgressSteps(
      [...this.progressTasks.values()].map((entry) => ({
        title:
          entry.status === 'in_progress'
            ? (entry.activeForm ?? entry.subject ?? '')
            : (entry.subject ?? entry.activeForm ?? ''),
        status: entry.status,
      })),
    )
    const serialized = JSON.stringify(steps)
    if (serialized === this.lastProgressStepsJson) return
    this.lastProgressStepsJson = serialized
    yield {
      agentId: 'claude',
      type: 'run.steps.updated',
      turnId: this.host.input.runId,
      steps,
    }
  }

  *flushDeferredOnEof(): Generator<NormalizedAgentEvent> {
    if (this.deferredResult && !this.host.unfinishedSteering()) {
      this.nativeResultAssistantText = this.deferredResultHasText
      yield* this.projectMessage(this.deferredResult)
    } else if (this.deferredEnding && !this.host.unfinishedSteering()) {
      this.host.recordEnding(this.deferredEnding)
    }
  }

  hasAttributableBackgroundWakeEvidence(): boolean {
    return (
      this.host.nativeWork.observedReportableTask &&
      !this.nativeMessageIdentityUnconfirmed &&
      !this.foreignBackgroundInput
    )
  }

  hasForeignBackgroundInput(): boolean {
    return this.foreignBackgroundInput || this.nativeMessageIdentityUnconfirmed
  }

  private isPactSkillCall(name: string) {
    const input = this.host.input
    if (!input.host?.sessionControl?.readPactSkill) return false
    const tier = resolvePactMcpServerName({
      ...input,
      hasReviewTool: this.host.nativeReview || this.host.nativeInputResult,
    })
    return [...PACT_SKILL_READ_TOOL_NAMES, ...PACT_SKILL_WRITE_TOOL_NAMES].some(
      (tool) => name === `mcp__${tier}__${tool}`,
    )
  }

  private *projectPostTerminalToolUses(
    message: Extract<SDKMessage, { type: 'assistant' }>,
  ): Generator<NormalizedAgentEvent> {
    if (this.host.getProjectionFailure() || !this.host.nativeWork.observedReportableTask) return
    for (const block of message.message.content) {
      if (block.type !== 'tool_use') continue
      if (
        this.isPactSkillCall(block.name) ||
        block.name === 'mcp__pact_lead__present_code_trail' ||
        block.name === this.host.titleToolName ||
        block.name === this.host.reviewToolName ||
        block.name === this.host.inputResultToolName ||
        block.name === this.host.retentionToolName ||
        block.name === this.host.publishPlanToolName ||
        block.name === this.host.delegateRoleToolName ||
        block.name === 'ExitPlanMode' ||
        block.name === 'TodoWrite' ||
        block.name === 'TaskCreate' ||
        block.name === 'TaskUpdate' ||
        block.name === 'TaskGet' ||
        block.name === 'TaskList'
      ) {
        continue
      }
      if (!block.id || block.id.length > 1024) continue
      if (!this.tools.has(block.id) && this.tools.size >= 64) {
        this.host.onPostTerminalToolOverflow()
        break
      }
      const activity = describeTool(block.name, block.input, this.host.input.cwd)
      this.tools.set(block.id, { toolName: block.name, ...activity })
      yield {
        agentId: 'claude',
        type: 'tool.started',
        turnId: this.host.input.runId,
        toolCallId: block.id,
        toolName: block.name,
        title: activity.title,
        ...(activity.detail ? { detail: activity.detail } : {}),
        ...(block.input !== undefined
          ? { argSignature: canonicalToolKey(block.name, block.input) }
          : {}),
      }
    }
  }

  private recordEvidence(fact: ClaudeRecordableEvidence): void {
    if (this.host.recordEvidence) {
      this.host.recordEvidence(fact)
      return
    }
    this.host.runtime.recordEvidence(this.host.input, this.host.resolvedSessionId, fact, {
      includeTurnId: fact.kind === 'missing' ? false : this.host.isTurnStarted(),
    })
  }

  isSuccessorEcho(message: SDKMessage, runId: string): boolean {
    const attribution = this.inspectPostTerminalAttribution(message, runId)
    if (attribution.kind !== 'successor_echo') return false
    if (
      Reflect.get(message, 'session_id') !== this.host.resolvedSessionId ||
      this.foreignBackgroundInput ||
      this.nativeMessageIdentityUnconfirmed
    )
      throw new Error('Claude successor identity is unconfirmed.')
    return true
  }

  private inspectPostTerminalAttribution(
    message: SDKMessage,
    pendingSuccessorRunId?: string,
  ):
    | { readonly kind: 'successor_echo'; readonly runId: string }
    | { readonly kind: 'own_echo' }
    | { readonly kind: 'foreign_input' }
    | { readonly kind: 'wake_compatible'; readonly originRunId?: string | undefined } {
    const echoed: unknown = Reflect.get(message, 'user_message_uuid')
    const echoes: unknown = Reflect.get(message, 'user_message_uuids')
    if (echoed !== undefined || echoes !== undefined) {
      const ownsInput = (id: unknown): boolean =>
        typeof id === 'string' &&
        (id === pendingSuccessorRunId ||
          id === this.host.input.runId ||
          this.host.steeredInputs.get(id)?.finished === true)
      const isForeignOrMalformed =
        (echoed !== undefined && !ownsInput(echoed)) ||
        (echoes !== undefined &&
          (!Array.isArray(echoes) ||
            echoes.length > 64 ||
            echoes.some((id: unknown) => !ownsInput(id))))
      if (
        pendingSuccessorRunId &&
        (echoed === pendingSuccessorRunId ||
          (Array.isArray(echoes) && echoes.includes(pendingSuccessorRunId)))
      ) {
        if (isForeignOrMalformed) throw new Error('Ambiguous Claude successor echo.')
        return { kind: 'successor_echo', runId: pendingSuccessorRunId }
      }
      return isForeignOrMalformed ? { kind: 'foreign_input' } : { kind: 'own_echo' }
    }
    const origin: unknown = Reflect.get(message, 'origin')
    if (origin === undefined) {
      return { kind: 'wake_compatible' }
    }
    if (origin === null || typeof origin !== 'object') {
      return { kind: 'foreign_input' }
    }
    if (Reflect.get(origin, 'kind') !== 'task-notification') {
      return { kind: 'foreign_input' }
    }
    if (Reflect.get(origin, 'subkind') !== undefined) {
      return { kind: 'foreign_input' }
    }
    const rawRunId: unknown = Reflect.get(origin, 'runId')
    if (rawRunId !== undefined) {
      if (typeof rawRunId !== 'string' || rawRunId.length === 0 || rawRunId.length > 256) {
        return { kind: 'foreign_input' }
      }
      return { kind: 'wake_compatible', originRunId: rawRunId }
    }
    return { kind: 'wake_compatible' }
  }

  private observePostTerminalRequestAttribution(message: SDKMessage): boolean {
    // A native synthetic background update has no client request echo and carries either no origin
    // or a task-notification origin for an observed background task instance. Any explicit foreign
    // request echo or non-task-notification origin permanently revokes wake attribution, while a
    // verified own-turn/completed-steer echo skips background reporting without poisoning wakes.
    const attribution = this.inspectPostTerminalAttribution(message)
    if (attribution.kind === 'foreign_input') {
      this.foreignBackgroundInput = true
      this.host.onWakeAttributionContradicted?.()
      return true
    }
    if (attribution.kind !== 'wake_compatible') {
      return true
    }
    if (
      attribution.originRunId !== undefined &&
      !this.host.nativeWork.hasObservedRunId(attribution.originRunId)
    ) {
      return true
    }
    return false
  }

  async backgroundReport(message: SDKMessage): Promise<void> {
    if (this.host.getTerminalOutcome() !== 'completed') return
    if (this.observePostTerminalRequestAttribution(message)) return
    const recordBackgroundReport = this.host.input.host?.effects?.recordBackgroundReport
    if (
      !this.host.nativeWork.observedReportableTask ||
      this.nativeMessageIdentityUnconfirmed ||
      this.foreignBackgroundInput ||
      !recordBackgroundReport
    )
      return
    if (
      message.type !== 'assistant' ||
      message.session_id !== this.host.resolvedSessionId ||
      message.parent_tool_use_id !== null ||
      message.resume_reason ||
      message.aborted ||
      message.error ||
      this.host.answer.hasNativeMessage(message.message.id) ||
      !isRequestUuid(message.uuid)
    )
      return
    const identity = nativeBackgroundReportIdentitySchema.parse({
      agentId: 'claude',
      runId: this.host.input.runId,
      nativeSessionId: this.host.resolvedSessionId,
      nativeTurnId: this.host.input.runId,
      bindingGeneration: this.host.input.bindingGeneration ?? 1,
      executorId: this.host.nativeExecutorId,
      frameId: message.uuid,
      nativeMessageId: message.message.id,
    })
    let reservation: NativeMemoryReservation | undefined
    try {
      let text: string
      try {
        let chars = 0,
          bytes = 0,
          blocks = 0,
          hasText = false
        // Measurement borrows the SDK's blocks. No joined text or duplicate
        // block array exists until this same Query admits the full workspace.
        for (const block of message.message.content) {
          if (block.type !== 'text') continue
          if (typeof block.text !== 'string')
            throw new AgentExecutionError(
              'protocol_error',
              'The native background update has an invalid text block.',
              false,
            )
          chars += block.text.length
          bytes += Buffer.byteLength(block.text)
          blocks++
          hasText ||= /\S/u.test(block.text)
        }
        if (!hasText) return
        reservation = this.host.queryMemory.reserve(4096 + chars * 10 + bytes * 2 + blocks * 16)
        const parts: string[] = []
        for (const block of message.message.content)
          if (block.type === 'text') parts.push(block.text)
        text = parts.join('')
      } catch (error) {
        const recordUnavailable = this.host.input.host?.effects?.recordBackgroundReportUnavailable
        if (!recordUnavailable) throw error
        recordUnavailable(identity)
        recordDiagnostic({
          operation: 'native_check',
          phase: 'failed',
          level: 'warn',
          scope: 'run',
          sessionId: this.host.input.sessionId,
          runId: this.host.input.runId,
          agentId: this.host.runtime.id,
          runtimeBoundary: 'archive',
          code: classifyAgentError(error).kind,
        })
        return
      }
      // The consumer borrows this admitted text through its complete seal;
      // persistence failures retain their existing observation error path.
      await recordBackgroundReport({ ...identity, text })
    } finally {
      reservation?.release()
    }
  }

  *projectMessage(message: SDKMessage): Generator<NormalizedAgentEvent> {
    const providerSessionId = Reflect.get(message, 'session_id')
    if (
      typeof providerSessionId === 'string' &&
      providerSessionId &&
      providerSessionId !== this.host.resolvedSessionId
    ) {
      throw new AgentExecutionError(
        'protocol_error',
        'Claude Code returned an unexpected Session ID.',
        false,
      )
    }
    if (this.host.isTerminalKnown()) {
      this.observePostTerminalRequestAttribution(message)
    }
    const workObservation = this.host.nativeWork.observe(
      message,
      this.host.isBackgroundStopPending?.(),
    )
    if (
      providerSessionId === this.host.resolvedSessionId &&
      workObservation.reportableBackgroundObserved
    ) {
      this.host.nativeWork.observedReportableTask = true
    }
    if (!this.observedBackgroundActivity && this.host.nativeWork.pending) {
      this.observedBackgroundActivity = true
      this.host.onObservedBackgroundActivity()
      nativeEffectsUncertain(
        this.host.input,
        'Native hooks or background work may modify files beyond the available operation evidence.',
      )
    }
    if (message.type === 'system' || this.host.isTerminalKnown())
      this.host.onNativeWorkObserved(workObservation, message)
    if (this.host.isTerminalKnown()) {
      if (
        this.host.nativeWork.observedReportableTask &&
        providerSessionId === this.host.resolvedSessionId &&
        message.type === 'system' &&
        message.subtype === 'task_notification' &&
        !message.ambient &&
        !message.skip_transcript &&
        message.task_id &&
        message.task_id.length <= 1024 &&
        ['completed', 'failed', 'stopped'].includes(message.status)
      ) {
        const parsedRun = readBoundedRunId(message)
        yield {
          agentId: 'claude',
          type: 'tool.completed',
          turnId: this.host.input.runId,
          toolCallId: parsedRun.value
            ? `background-task:${message.task_id}:${parsedRun.value}`
            : `background-task:${message.task_id}`,
          toolName: 'background_task',
          title: 'background_task',
          outcome:
            message.status === 'completed'
              ? 'completed'
              : message.status === 'stopped'
                ? 'interrupted'
                : 'failed',
        }
      }
    }
    if (message.type === 'system' && message.subtype === 'init')
      this.host.onNativeQueueCancellationSupported(
        Array.isArray(message.capabilities) &&
          message.capabilities.length <= 256 &&
          message.capabilities.includes('interrupt_cancel_queued_v1'),
      )
    if (message.type === 'system' && message.subtype === 'commands_changed') {
      this.host.onSkillCatalogChanged()
    }
    if (
      message.type === 'system' &&
      !this.host.isTerminalKnown() &&
      this.host.isCurrentRequestMatched()
    ) {
      const subtype = Reflect.get(message, 'subtype')
      if (subtype === 'status' && Reflect.get(message, 'status') === 'compacting') {
        yield {
          agentId: 'claude',
          type: 'run.compaction',
          turnId: this.host.input.runId,
          phase: 'started',
        }
      } else if (subtype === 'compact_boundary') {
        yield {
          agentId: 'claude',
          type: 'run.compaction',
          turnId: this.host.input.runId,
          phase: 'completed',
        }
      }
    }
    if (this.host.isTerminalKnown()) {
      if (
        message.type === 'system' &&
        message.subtype === 'session_state_changed' &&
        providerSessionId === this.host.resolvedSessionId &&
        !this.foreignBackgroundInput &&
        !this.nativeMessageIdentityUnconfirmed
      ) {
        if (message.state === 'running' || message.state === 'requires_action') {
          this.host.onPostTerminalWakeSignal('session_state')
        } else if (message.state === 'idle') {
          this.host.onPostTerminalSessionIdle()
        }
      }
      if (message.type === 'stream_event') {
        if (
          providerSessionId === this.host.resolvedSessionId &&
          message.parent_tool_use_id === null &&
          !this.foreignBackgroundInput &&
          !this.nativeMessageIdentityUnconfirmed
        ) {
          this.host.onPostTerminalWakeSignal('stream_event')
        }
        return
      }
      if (message.type === 'assistant') {
        if (
          providerSessionId === this.host.resolvedSessionId &&
          message.parent_tool_use_id === null &&
          !message.resume_reason &&
          !message.aborted &&
          !message.error &&
          !this.foreignBackgroundInput &&
          !this.nativeMessageIdentityUnconfirmed &&
          !this.host.answer.hasNativeMessage(message.message.id)
        ) {
          const attribution = this.inspectPostTerminalAttribution(message)
          if (attribution.kind === 'foreign_input') {
            this.foreignBackgroundInput = true
            this.host.onWakeAttributionContradicted?.()
            return
          }
          if (
            attribution.kind !== 'wake_compatible' ||
            (attribution.originRunId !== undefined &&
              !this.host.nativeWork.hasObservedRunId(attribution.originRunId))
          ) {
            return
          }
          const contentBlocks = Array.isArray(message.message.content)
            ? message.message.content
            : []
          const hasToolUse = contentBlocks.some(
            (block) =>
              block !== null &&
              typeof block === 'object' &&
              Reflect.get(block, 'type') === 'tool_use',
          )
          const hasVisibleText = contentBlocks.some((block) => {
            if (block === null || typeof block !== 'object') return false
            if (Reflect.get(block, 'type') !== 'text') return false
            const text = Reflect.get(block, 'text')
            return typeof text === 'string' && text.trim().length > 0
          })
          this.host.onPostTerminalWakeSignal(
            hasToolUse ? 'assistant_tool' : hasVisibleText ? 'assistant_text' : 'assistant_other',
          )
          yield* this.projectPostTerminalToolUses(message)
        }
        return
      }
      if (message.type === 'result') {
        if (
          (providerSessionId && providerSessionId !== this.host.resolvedSessionId) ||
          this.foreignBackgroundInput ||
          this.nativeMessageIdentityUnconfirmed
        ) {
          return
        }
        const attribution = this.inspectPostTerminalAttribution(message)
        if (attribution.kind === 'foreign_input') {
          this.foreignBackgroundInput = true
          this.host.onWakeAttributionContradicted?.()
          return
        }
        if (attribution.kind !== 'wake_compatible') {
          return
        }
        if (
          attribution.originRunId !== undefined &&
          !this.host.nativeWork.hasObservedRunId(attribution.originRunId)
        ) {
          return
        }
        this.host.onPostTerminalWakeResult({
          emptyLifecycle: isEmptyTaskNotificationLifecycleResult(message),
          originRunId: attribution.originRunId,
        })
        return
      }
    }
    const echoed = Reflect.get(message, 'user_message_uuid')
    const echoes = Reflect.get(message, 'user_message_uuids')
    const explicit = typeof echoed === 'string' || Array.isArray(echoes)
    const inputIds = new Set(
      [
        typeof echoed === 'string' ? echoed : undefined,
        ...(Array.isArray(echoes) && echoes.length <= 64 ? echoes : []),
      ].filter((value): value is string => typeof value === 'string'),
    )
    for (const entry of this.host.steeredInputs.values()) {
      if (!entry.yielded || !inputIds.has(entry.request.inputId)) continue
      if (!entry.consumed && !entry.cancelled) {
        this.host.onSteeredInputConsumed(entry)
      }
      if (message.type === 'result') entry.finished = true
    }
    const matched =
      inputIds.has(this.host.input.runId) ||
      [...this.host.steeredInputs.values()].some(
        (entry) => entry.yielded && inputIds.has(entry.request.inputId),
      )
    if (explicit && !this.host.isTerminalKnown()) {
      if (this.host.isCurrentRequestMatched() && !matched)
        this.recordEvidence({
          kind: 'no_evidence',
          reason:
            'The live native stream changed request identity without a matching terminal receipt.',
        })
      this.host.setCurrentRequestMatched(matched)
    }
    if (
      message.type === 'system' &&
      message.subtype === 'session_state_changed' &&
      this.host.isCurrentRequestMatched() &&
      !this.host.isTerminalKnown()
    ) {
      if (message.state === 'requires_action')
        this.recordEvidence({
          kind: 'waiting_user',
          source: 'live_runtime',
        })
      else if (message.state === 'running')
        this.recordEvidence({
          kind: 'running',
          source: 'live_runtime',
        })
    }
    if (
      ['assistant', 'stream_event', 'result'].includes(message.type) &&
      !this.host.isCurrentRequestMatched()
    )
      return
    if (message.type === 'system' || message.type === 'result') {
      const state = Reflect.get(message, 'fast_mode_state')
      const reason = Reflect.get(message, 'fast_mode_disabled_reason')
      if (state === 'on' || state === 'off' || state === 'cooldown') {
        const detail =
          state === 'cooldown'
            ? 'Fast is cooling down after a native rate limit. Continuing at standard speed.'
            : state === 'off'
              ? (this.host.getSpeedDetail() ?? fastModeDisabledDetail(reason))
              : undefined
        const identity = JSON.stringify([state, detail])
        if (identity !== this.lastSpeedState) {
          this.lastSpeedState = identity
          yield {
            agentId: 'claude',
            type: 'run.speed.resolved',
            requested: this.host.input.speed ?? 'native',
            speed: state === 'on' ? 'fast' : 'standard',
            ...(detail ? { detail } : {}),
          }
        }
      }
    }
    // SDK initialization alone does not prove this prompt was accepted.
    const acceptedTurn =
      (message.type === 'assistant' && !message.error) ||
      message.type === 'stream_event' ||
      message.type === 'result'
    if (!this.host.isTurnStarted() && this.host.isSessionStarted() && acceptedTurn) {
      this.host.markTurnAccepted()
      yield { agentId: 'claude', type: 'turn.started', turnId: this.host.input.runId }
    }

    const nativeMessageId =
      message.type === 'assistant' && message.parent_tool_use_id === null
        ? message.message.id
        : message.type === 'stream_event' &&
            !message.parent_tool_use_id &&
            message.event.type === 'message_start'
          ? message.event.message.id
          : undefined
    if (nativeMessageId !== undefined) {
      if (
        !this.host.isTerminalKnown() &&
        this.host.nativeWork.hasWakeCandidate &&
        !this.host.answer.hasNativeMessage(nativeMessageId)
      ) {
        // Inherited wake triggers remain attributable until their matching result.
        this.host.nativeWork.clearForegroundWakeCandidates()
        this.host.onNativeWorkObserved(workObservation, message)
      }
      try {
        this.host.answer.observeNativeMessage(nativeMessageId)
      } catch (error) {
        this.nativeMessageIdentityUnconfirmed = true
        this.host.onWakeAttributionContradicted?.()
        this.host.failProjection(error)
      }
    }

    if (!this.host.getProjectionFailure()) {
      try {
        if (message.type === 'assistant' && message.parent_tool_use_id === null) {
          const model = message.message.model
          if (model && model !== this.resolvedModel) {
            this.resolvedModel = model
            yield { agentId: 'claude', type: 'run.model.resolved', model }
          }
          const assistantUsage = extractClaudeAssistantUsage(
            message.message.usage,
            this.knownContextWindow,
          )
          if (assistantUsage) {
            if (assistantUsage.contextUsedTokens !== undefined) {
              this.lastAssistantContextUsed = assistantUsage.contextUsedTokens
            }
            yield {
              agentId: 'claude',
              type: 'run.usage.updated',
              turnId: this.host.input.runId,
              usage: assistantUsage,
            }
          }
        }

        if (message.type === 'stream_event' && !message.parent_tool_use_id) {
          yield* this.projectStreamEvent(message)
        }

        if (message.type === 'assistant' && !message.parent_tool_use_id) {
          yield* this.projectAssistantToolUses(message)
        }

        if (
          message.type === 'user' &&
          !message.parent_tool_use_id &&
          Array.isArray(message.message.content)
        ) {
          yield* this.projectUserToolResults(message)
        }

        if (message.type === 'assistant' && !message.parent_tool_use_id) {
          const completed = completedText(message)
          if (completed) this.nativeResultAssistantText = true
          const update = this.host.answer.frame(
            message.message.id,
            message.uuid,
            completed,
            message.message.content.filter((block) => block.type === 'text').length,
          )
          if (update.completed !== undefined)
            yield {
              agentId: 'claude',
              type: 'text.completed',
              turnId: this.host.input.runId,
              outputId: this.host.answer.outputId,
              ...update.completed,
            }
          if (update.delta)
            yield {
              agentId: 'claude',
              type: 'text.delta',
              turnId: this.host.input.runId,
              outputId: this.host.answer.outputId,
              text: update.delta,
            }
        }
      } catch (error) {
        this.host.failProjection(error)
        return
      }
    }

    if (message.type === 'result') {
      yield* this.projectResultMessage(message, matched)
    }
  }

  private *projectStreamEvent(
    message: Extract<SDKMessage, { type: 'stream_event' }>,
  ): Generator<NormalizedAgentEvent> {
    const update = this.host.answer.stream(message.event)
    if (update.completed !== undefined)
      yield {
        agentId: 'claude',
        type: 'text.completed',
        turnId: this.host.input.runId,
        outputId: this.host.answer.outputId,
        ...update.completed,
      }
    if (update.delta) {
      this.nativeResultAssistantText = true
      yield {
        agentId: 'claude',
        type: 'text.delta',
        turnId: this.host.input.runId,
        outputId: this.host.answer.outputId,
        text: update.delta,
      }
    }
    const event = message.event
    if (event.type === 'message_start') {
      this.assistantMessageId = event.message.id
      const model = event.message.model
      if (typeof model === 'string' && model && model !== this.resolvedModel) {
        this.resolvedModel = model
        yield { agentId: 'claude', type: 'run.model.resolved', model }
      }
    }
    if (this.host.showReasoningSummaries && event.type === 'content_block_start') {
      const block = event.content_block
      if (block.type === 'thinking') {
        if (!this.reasoningBlocks.has(event.index) && this.reasoningBlocks.size >= 64)
          throw new AgentExecutionError(
            'response_too_large',
            'Claude reasoning activity exceeded the bounded item owner.',
            false,
          )
        const activityId = `${this.assistantMessageId}:reasoning:${event.index}`
        const text = block.thinking ?? ''
        const bytes = Buffer.byteLength(text, 'utf8')
        this.reasoningBytes += bytes - (this.reasoningBlocks.get(event.index)?.bytes ?? 0)
        if (this.reasoningBytes > 2 * 1024 * 1024)
          throw new AgentExecutionError(
            'response_too_large',
            'Claude reasoning activity exceeded its 2 MiB owner budget.',
            false,
          )
        const emitted = Boolean(text.trim())
        this.reasoningBlocks.set(event.index, { activityId, text, bytes, emitted })
        if (emitted) {
          yield {
            agentId: 'claude',
            type: 'reasoning.summary.delta',
            turnId: this.host.input.runId,
            activityId,
            text,
          }
        }
      }
    }
    if (
      this.host.showReasoningSummaries &&
      event.type === 'content_block_delta' &&
      event.delta.type === 'thinking_delta'
    ) {
      const current = this.reasoningBlocks.get(event.index)
      if (!current && this.reasoningBlocks.size >= 64)
        throw new AgentExecutionError(
          'response_too_large',
          'Claude reasoning activity exceeded the bounded item owner.',
          false,
        )
      const activityId =
        current?.activityId ?? `${this.assistantMessageId}:reasoning:${event.index}`
      const text = event.delta.thinking
      const deltaBytes = Buffer.byteLength(text, 'utf8')
      this.reasoningBytes += deltaBytes
      if (this.reasoningBytes > 2 * 1024 * 1024)
        throw new AgentExecutionError(
          'response_too_large',
          'Claude reasoning activity exceeded its 2 MiB owner budget.',
          false,
        )
      const reasoning = {
        activityId,
        text: `${current?.text ?? ''}${text}`,
        bytes: (current?.bytes ?? 0) + deltaBytes,
        emitted: current?.emitted ?? false,
      }
      this.reasoningBlocks.set(event.index, reasoning)
      if (!reasoning.emitted && text.trim()) {
        reasoning.emitted = true
        yield {
          agentId: 'claude',
          type: 'reasoning.summary.delta',
          turnId: this.host.input.runId,
          activityId,
          text: reasoning.text,
        }
      } else if (reasoning.emitted && text) {
        yield {
          agentId: 'claude',
          type: 'reasoning.summary.delta',
          turnId: this.host.input.runId,
          activityId,
          text,
        }
      }
    }
    if (this.host.showReasoningSummaries && event.type === 'content_block_stop') {
      const reasoning = this.reasoningBlocks.get(event.index)
      if (reasoning) {
        this.reasoningBlocks.delete(event.index)
        this.reasoningBytes -= reasoning.bytes
        if (reasoning.text.trim()) {
          yield {
            agentId: 'claude',
            type: 'reasoning.summary.completed',
            turnId: this.host.input.runId,
            activityId: reasoning.activityId,
            text: reasoning.text,
          }
        }
      }
    }
  }

  private *projectAssistantToolUses(
    message: Extract<SDKMessage, { type: 'assistant' }>,
  ): Generator<NormalizedAgentEvent> {
    const planCapture = this.host.planCapture
    for (const block of message.message.content) {
      if (block.type !== 'tool_use') continue
      if (this.isPactSkillCall(block.name)) {
        this.rememberSuppressedProgressTool(block.id)
        continue
      }
      if (this.host.nativePlanning && ['Write', 'Edit'].includes(block.name)) {
        if (
          !planCapture.nativePlan ||
          (block.input &&
            typeof block.input === 'object' &&
            Reflect.get(block.input, 'file_path') === planCapture.nativePlan.binding.path)
        )
          planCapture.blockRetention()
      }
      if (this.host.nativePlanning && block.name === 'AskUserQuestion')
        planCapture.invalidateRetentionForQuestion()
      if (block.name === this.host.retentionToolName && this.host.nativeRetention) {
        const call = planCapture.retentionCall(block.id)
        if (call.observed) call.invalid = true
        call.observed = true
        if (!collaborationPlanRetentionInputSchema.safeParse(block.input).success)
          call.invalid = true
        if (call.invalid && planCapture.planPublication.retained?.nativeId === block.id)
          planCapture.captureUnavailable()
        continue
      }
      if (
        block.name === this.host.titleToolName &&
        this.host.input.promptEnvelope.requestSessionTitle &&
        (this.host.input.subagentDepth ?? 0) === 0
      ) {
        if (
          !this.titleRecorded &&
          this.titleCalls.size === 0 &&
          block.id.length > 0 &&
          block.id.length <= 256
        ) {
          const title = sessionTitleInputSchema.safeParse(block.input)
          if (title.success) this.titleCalls.set(block.id, title.data.title)
        }
        continue
      }
      if (block.name === 'mcp__pact_lead__present_code_trail') continue
      if (block.name === this.host.reviewToolName && this.host.nativeReview) {
        const verdict = readWorkflowReview(block.input)
        if (
          !block.id ||
          block.id.length > 1024 ||
          (!planCapture.workflowCalls.has(block.id) && planCapture.workflowCalls.size >= 64)
        ) {
          planCapture.workflowProjectionFailed = true
          throw new AgentExecutionError(
            'response_too_large',
            'Native review submission activity exceeded its bounded owner.',
            false,
          )
        }
        if (verdict) {
          const prior = planCapture.workflowCalls.get(block.id)
          if (prior?.kind === 'review' && prior.confirmed) {
            // PostToolUse already registered the MCP-handler-confirmed receipt (e.g. after
            // PreToolUse.updatedInput); a late queued assistant tool_use candidate must not
            // overwrite or falsely conflict with the confirmed receipt.
            continue
          }
          const nextBytes = Buffer.from(JSON.stringify(verdict), 'utf8')
          const conflict =
            prior !== undefined &&
            (prior.kind !== 'review' || prior.conflict || !prior.bytes.equals(nextBytes))
          planCapture.rememberWorkflowCall(block.id, {
            kind: 'review',
            bytes: conflict
              ? Buffer.from(JSON.stringify({ verdict: 'incomplete' }), 'utf8')
              : nextBytes,
            confirmed: false,
            conflict,
          })
        }
        continue
      }
      if (block.name === this.host.inputResultToolName && this.host.nativeInputResult) {
        if (
          !block.id ||
          block.id.length > 1024 ||
          (!planCapture.workflowCalls.has(block.id) && planCapture.workflowCalls.size >= 64)
        ) {
          planCapture.workflowProjectionFailed = true
          throw new AgentExecutionError(
            'response_too_large',
            'Native input-result activity exceeded its bounded owner.',
            false,
          )
        }
        const parsed = collaborationInputResultSchema.safeParse(block.input)
        if (parsed.success) {
          const prior = planCapture.workflowCalls.get(block.id)
          const outcome =
            prior && prior.kind !== 'input'
              ? { outcome: 'incomplete' as const }
              : mergeWorkflowInput(prior?.value, parsed.data)
          if (outcome.outcome === 'incomplete') planCapture.captureInputResult(outcome)
          planCapture.rememberWorkflowCall(block.id, { kind: 'input', value: outcome })
        }
        continue
      }
      if (this.host.nativeOpenPlanPublish && block.name === this.host.publishPlanToolName) {
        if (
          !block.id ||
          block.id.length > 1024 ||
          (!planCapture.planCalls.has(block.id) && planCapture.planCalls.size >= 64)
        ) {
          planCapture.workflowProjectionFailed = true
          throw new AgentExecutionError(
            'response_too_large',
            'Native plan submission activity exceeded its bounded owner.',
            false,
          )
        }
        planCapture.planCalls.add(block.id)
        continue
      }
      if (
        !this.host.isTerminalKnown() &&
        this.host.delegateRoleAllowed &&
        block.name === this.host.delegateRoleToolName
      ) {
        if (
          !block.id ||
          block.id.length > 1024 ||
          (!planCapture.workflowCalls.has(block.id) && planCapture.workflowCalls.size >= 64)
        ) {
          planCapture.workflowProjectionFailed = true
          throw new AgentExecutionError(
            'response_too_large',
            'Native delegation activity exceeded its bounded owner.',
            false,
          )
        }
        const parsed = delegateRoleInputSchema.safeParse(block.input)
        if (parsed.success) {
          const prior = planCapture.workflowCalls.get(block.id)
          if (!(prior?.kind === 'delegate_role' && prior.confirmed)) {
            planCapture.rememberWorkflowCall(block.id, {
              kind: 'delegate_role',
              roleSlug: parsed.data.roleSlug,
              goal: parsed.data.goal,
              doneCriteria: parsed.data.doneCriteria,
              inputDigest: digestDelegateRoleInput(parsed.data),
              confirmed: false,
            })
          }
        }
        continue
      }
      if (this.host.nativePlanning && block.name === 'ExitPlanMode') {
        if (
          !block.id ||
          block.id.length > 1024 ||
          (!planCapture.planCalls.has(block.id) && planCapture.planCalls.size >= 64)
        ) {
          planCapture.workflowProjectionFailed = true
          throw new AgentExecutionError(
            'response_too_large',
            'Native plan submission activity exceeded its bounded owner.',
            false,
          )
        }
        planCapture.planCalls.add(block.id)
        continue
      }
      if (
        this.isLeadTopLevelMessage(message.parent_tool_use_id) &&
        (block.name === 'TodoWrite' ||
          block.name === 'TaskCreate' ||
          block.name === 'TaskUpdate' ||
          block.name === 'TaskGet' ||
          block.name === 'TaskList')
      ) {
        this.rememberSuppressedProgressTool(block.id)
        if (block.name === 'TodoWrite' && block.input && typeof block.input === 'object') {
          const todos = Reflect.get(block.input, 'todos')
          if (Array.isArray(todos)) {
            const nextEntries: Array<{
              subject?: string | undefined
              activeForm?: string | undefined
              status: RunProgressStepStatus
            }> = []
            for (const todo of todos) {
              if (!todo || typeof todo !== 'object') continue
              const status =
                normalizeRunProgressStepStatus(Reflect.get(todo, 'status')) ?? 'pending'
              const rawActiveForm = Reflect.get(todo, 'activeForm')
              const rawContent = Reflect.get(todo, 'content')
              const subject =
                typeof rawContent === 'string' && rawContent.trim() ? rawContent : undefined
              const activeForm =
                typeof rawActiveForm === 'string' && rawActiveForm.trim()
                  ? rawActiveForm
                  : undefined
              if (subject || activeForm) {
                nextEntries.push({ subject, activeForm, status })
              }
            }
            if (todos.length === 0 || nextEntries.length > 0) {
              this.progressTasks.clear()
              this.pendingTaskMutations.clear()
              for (const [index, entry] of nextEntries.entries()) {
                this.setProgressTaskBounded(`todo:${index}`, entry)
              }
              yield* this.emitProgressStepsIfChanged()
            }
          }
        } else if (block.name === 'TaskCreate' && block.input && typeof block.input === 'object') {
          const rawSubject = Reflect.get(block.input, 'subject')
          const rawActiveForm = Reflect.get(block.input, 'activeForm')
          const subject =
            typeof rawSubject === 'string' && rawSubject.trim() ? rawSubject : undefined
          const activeForm =
            typeof rawActiveForm === 'string' && rawActiveForm.trim() ? rawActiveForm : undefined
          if (subject || activeForm) {
            const tempKey = `pending:${block.id}`
            this.setProgressTaskBounded(tempKey, { subject, activeForm, status: 'pending' })
            this.rememberPendingTaskMutation(block.id, { kind: 'create', tempKey })
            yield* this.emitProgressStepsIfChanged()
          }
        } else if (block.name === 'TaskUpdate' && block.input && typeof block.input === 'object') {
          const rawTaskId = Reflect.get(block.input, 'taskId')
          const taskId =
            typeof rawTaskId === 'string' || typeof rawTaskId === 'number'
              ? String(rawTaskId).trim()
              : ''
          if (taskId) {
            const previous = this.progressTasks.get(taskId)
            this.rememberPendingTaskMutation(block.id, {
              kind: 'update',
              taskId,
              previous: previous ? { ...previous } : undefined,
            })
            const rawStatus = Reflect.get(block.input, 'status')
            if (typeof rawStatus === 'string' && rawStatus.trim().toLowerCase() === 'deleted') {
              this.progressTasks.delete(taskId)
            } else {
              const nextStatus =
                normalizeRunProgressStepStatus(rawStatus) ?? previous?.status ?? 'pending'
              const rawSubject = Reflect.get(block.input, 'subject')
              const rawActiveForm = Reflect.get(block.input, 'activeForm')
              const subject =
                typeof rawSubject === 'string' && rawSubject.trim() ? rawSubject : previous?.subject
              const activeForm =
                typeof rawActiveForm === 'string' && rawActiveForm.trim()
                  ? rawActiveForm
                  : previous?.activeForm
              if (subject || activeForm || previous || rawStatus !== undefined) {
                this.setProgressTaskBounded(taskId, { subject, activeForm, status: nextStatus })
              }
            }
            yield* this.emitProgressStepsIfChanged()
          }
        }
        continue
      }
      const activity = describeTool(block.name, block.input, this.host.input.cwd)
      if (block.name === 'Skill' && block.input && typeof block.input === 'object') {
        const name = Reflect.get(block.input, 'skill')
        const selected = this.host.input.promptEnvelope.skillInvocation?.bindings.find(
          (entry) => entry.agentId === 'claude' && entry.name === name,
        )
        if (
          selected &&
          (Reflect.get(block.input, 'args') ?? '') !==
            this.host.input.promptEnvelope.skillInvocation!.arguments
        )
          activity.title += ' · Arguments differ from request'
      }
      if (!this.tools.has(block.id) && this.tools.size >= 64)
        throw new AgentExecutionError(
          'response_too_large',
          'Claude outstanding tool activity exceeded the bounded item owner.',
          false,
        )
      this.tools.set(block.id, { toolName: block.name, ...activity })
      yield {
        agentId: 'claude',
        type: 'tool.started',
        turnId: this.host.input.runId,
        toolCallId: block.id,
        toolName: block.name,
        title: activity.title,
        ...(activity.detail ? { detail: activity.detail } : {}),
        ...(block.input !== undefined
          ? { argSignature: canonicalToolKey(block.name, block.input) }
          : {}),
      }
    }
  }

  private *projectUserToolResults(
    message: Extract<SDKMessage, { type: 'user' }>,
  ): Generator<NormalizedAgentEvent> {
    const planCapture = this.host.planCapture
    const content = message.message.content
    if (!Array.isArray(content)) return
    for (const block of content) {
      if (block.type !== 'tool_result') continue
      if (this.host.isTerminalKnown() && !this.tools.has(block.tool_use_id)) continue
      if (this.suppressedProgressToolUseIds.delete(block.tool_use_id)) {
        const mutation = this.pendingTaskMutations.get(block.tool_use_id)
        if (mutation) {
          this.pendingTaskMutations.delete(block.tool_use_id)
          if (mutation.kind === 'create') {
            if (block.is_error) {
              if (this.progressTasks.delete(mutation.tempKey)) {
                yield* this.emitProgressStepsIfChanged()
              }
            } else {
              const resolvedId = extractClaudeCreatedTaskId(message, block.content)
              const tempEntry = resolvedId ? this.progressTasks.get(mutation.tempKey) : undefined
              if (resolvedId && tempEntry) {
                const existingResolved = this.progressTasks.get(resolvedId)
                const merged = existingResolved
                  ? {
                      subject: existingResolved.subject ?? tempEntry.subject,
                      activeForm: existingResolved.activeForm ?? tempEntry.activeForm,
                      status: existingResolved.status,
                    }
                  : tempEntry
                const rekeyed = new Map<
                  string,
                  {
                    subject?: string | undefined
                    activeForm?: string | undefined
                    status: RunProgressStepStatus
                  }
                >()
                for (const [k, v] of this.progressTasks) {
                  if (k === mutation.tempKey) {
                    rekeyed.set(resolvedId, merged)
                  } else if (k === resolvedId) {
                    continue
                  } else {
                    rekeyed.set(k, v)
                  }
                }
                this.progressTasks.clear()
                for (const [k, v] of rekeyed) this.progressTasks.set(k, v)
                yield* this.emitProgressStepsIfChanged()
              }
            }
          } else if (mutation.kind === 'update' && block.is_error) {
            if (mutation.previous) {
              this.setProgressTaskBounded(mutation.taskId, mutation.previous)
            } else {
              this.progressTasks.delete(mutation.taskId)
            }
            yield* this.emitProgressStepsIfChanged()
          }
        }
        continue
      }
      const retention = planCapture.retentionCalls.get(block.tool_use_id)
      if (retention) {
        if (block.is_error || !this.host.isCurrentRequestMatched() || this.host.isTerminalKnown())
          retention.invalid = true
        else if (retention.succeeded) retention.invalid = true
        else retention.succeeded = true
        if (
          retention.invalid &&
          planCapture.planPublication.retained?.nativeId === block.tool_use_id
        )
          planCapture.captureUnavailable()
        continue
      }
      const title = this.titleCalls.get(block.tool_use_id)
      if (title) {
        if (!block.is_error && !this.titleRecorded) {
          this.titleRecorded = true
          yield {
            agentId: 'claude',
            type: 'session.title.updated',
            title,
            origin: 'turn_result',
          }
        }
        this.titleCalls.delete(block.tool_use_id)
        continue
      }
      const submission = planCapture.workflowCalls.get(block.tool_use_id)
      if (submission) {
        planCapture.workflowCalls.delete(block.tool_use_id)
        if (
          !block.is_error &&
          this.host.isCurrentRequestMatched() &&
          !this.host.isTerminalKnown()
        ) {
          if (submission.kind === 'review') {
            if (submission.conflict) {
              planCapture.captureReviewConflict()
            } else {
              planCapture.captureReview(
                collaborationReviewObservationSchema.parse(
                  JSON.parse(submission.bytes.toString('utf8')),
                ),
              )
            }
          } else if (submission.kind === 'delegate_role') {
            planCapture.commitDelegationIfValidated(
              block.tool_use_id,
              submission,
              submission.confirmed,
            )
          } else {
            const verifiedOutcome =
              planCapture.consumeValidatedInputResult(block.tool_use_id) ?? submission.value
            planCapture.captureInputResult(verifiedOutcome)
          }
        } else if (submission.kind === 'delegate_role') {
          planCapture.handleDelegationCallFailure(block.tool_use_id, submission.inputDigest)
        } else if (submission.kind === 'input') {
          planCapture.discardValidatedInputResult(block.tool_use_id)
        }
        continue
      }
      if (planCapture.planCalls.delete(block.tool_use_id)) {
        if (this.host.nativeOpenPlanPublish) {
          if (
            !block.is_error &&
            this.host.isCurrentRequestMatched() &&
            !this.host.isTerminalKnown()
          ) {
            const finalized =
              planCapture.commitOpenPlanChunk(block.tool_use_id) ??
              (!planCapture.hasStagedOpenPlanChunks() &&
              planCapture.openPlanPublish.completedMarkdown
                ? {
                    markdown: planCapture.openPlanPublish.completedMarkdown,
                    finalToolUseId:
                      planCapture.openPlanPublish.completedFinalToolUseId ?? block.tool_use_id,
                  }
                : undefined)
            if (finalized && !planCapture.planPublication.plan) {
              planCapture.capturePlan({
                nativeId: finalized.finalToolUseId,
                text: finalized.markdown,
              })
            }
          } else {
            planCapture.discardOpenPlanChunk(block.tool_use_id)
          }
        }
        continue
      }
      const activity = this.tools.get(block.tool_use_id) ?? {
        toolName: 'tool',
        title: 'Used a tool',
      }
      this.tools.delete(block.tool_use_id)
      yield {
        agentId: 'claude',
        type: 'tool.completed',
        turnId: this.host.input.runId,
        toolCallId: block.tool_use_id,
        toolName: activity.toolName,
        title:
          activity.toolName === 'Skill'
            ? clampActivityText(
                `${activity.title} · ${block.is_error ? 'Invocation failed' : 'Loaded'}`,
                160,
              )
            : clampActivityText(activity.title, 160),
        ...(activity.detail ? { detail: activity.detail } : {}),
        outcome: block.is_error
          ? this.host.isInterruptRequested() ||
            this.host.isWakeInterruptRequested() ||
            this.host.signal.aborted
            ? 'interrupted'
            : 'failed'
          : 'completed',
      }
    }
  }

  private *projectResultMessage(
    message: Extract<SDKMessage, { type: 'result' }>,
    matched: boolean,
  ): Generator<NormalizedAgentEvent> {
    const planCapture = this.host.planCapture
    if (!matched) {
      this.recordEvidence({
        kind: 'no_evidence',
        reason: 'A native result did not identify this exact user request.',
      })
      return
    }
    if (this.host.input.consumedSuccessor) {
      const origin: unknown = Reflect.get(message, 'origin')
      if (
        origin &&
        typeof origin === 'object' &&
        Reflect.get(origin, 'kind') === 'task-notification'
      ) {
        const { value } = readBoundedRunId(origin)
        if (value) this.host.nativeWork.consumeAbsorbedWake(value)
      }
    }
    this.nativeResultNumber += 1
    const outcome =
      message.terminal_reason === 'aborted_streaming' || message.terminal_reason === 'aborted_tools'
        ? 'interrupted'
        : message.subtype === 'success' && !message.is_error
          ? 'completed'
          : 'failed'
    let terminalProjectionFailure: { error: unknown } | undefined
    if (!this.host.getProjectionFailure()) {
      try {
        const completed = this.host.answer.finish(outcome !== 'completed')
        if (completed !== undefined)
          yield {
            agentId: 'claude',
            type: 'text.completed',
            turnId: this.host.input.runId,
            outputId: this.host.answer.outputId,
            ...completed,
          }
      } catch (error) {
        try {
          this.host.failProjection(error, true)
        } catch (publicationError) {
          terminalProjectionFailure = { error: publicationError }
          try {
            recordDiagnostic({
              operation: 'send',
              scope: 'run',
              phase: 'failed',
              level: 'error',
              runtimeBoundary: 'projection',
              failureSource: 'classified_error',
              code: classifyAgentError(publicationError).kind,
              sessionId: this.host.input.sessionId,
              runId: this.host.input.runId,
              agentId: 'claude',
            })
          } catch {
            // Optional diagnostics cannot interrupt the native control drain.
          }
        }
      }
    }
    if (this.host.unfinishedSteering()) {
      this.deferredEnding = outcome
      const projectionFailure = this.host.getProjectionFailure()
      if (projectionFailure) {
        if (!this.host.isForegroundReleased())
          throw terminalProjectionFailure ? terminalProjectionFailure.error : projectionFailure
        return
      }
      try {
        this.deferredResultMemory.resize(4096 + freezeNativeJsonFrame(message) * 6)
        this.deferredResult = message
        if (
          !this.nativeResultAssistantText &&
          message.subtype === 'success' &&
          !message.is_error &&
          message.result
        ) {
          const snapshot = this.host.answer.complete(
            `${this.host.input.runId}:result:${this.nativeResultNumber}`,
            message.result,
          )
          if (snapshot !== undefined)
            yield {
              agentId: 'claude',
              type: 'text.completed',
              turnId: this.host.input.runId,
              outputId: this.host.answer.outputId,
              ...snapshot,
            }
          this.nativeResultAssistantText = true
        }
        this.deferredResultHasText = this.nativeResultAssistantText
        this.nativeResultAssistantText = false
      } catch (error) {
        this.host.failProjection(error)
        return
      }
      return
    }
    this.deferredResult = undefined
    this.deferredEnding = undefined
    this.deferredResultMemory.resize(0)
    this.host.recordEnding(outcome)
    const projectionFailure = this.host.getProjectionFailure()
    if (projectionFailure) {
      if (!this.host.isForegroundReleased())
        throw terminalProjectionFailure ? terminalProjectionFailure.error : projectionFailure
      return
    }
    const resultUsage = extractClaudeResultUsage(
      message,
      this.resolvedModel,
      this.lastAssistantContextUsed,
    )
    if (resultUsage) {
      if (resultUsage.contextWindowTokens !== undefined) {
        this.knownContextWindow = resultUsage.contextWindowTokens
      }
      yield {
        agentId: 'claude',
        type: 'run.usage.updated',
        turnId: this.host.input.runId,
        usage: resultUsage,
      }
    }
    if (message.subtype !== 'success' || message.is_error) {
      const snapshot = this.host.answer.snapshot
      this.recordEvidence({
        kind: 'ended',
        source: 'live_terminal',
        outcome,
        ...(snapshot.text ||
        (outcome === 'completed' && (planCapture.planPublication.plan || planCapture.reviewResult))
          ? {
              output: {
                outputId: this.host.answer.outputId,
                ...snapshot,
                completeness: 'partial' as const,
              },
            }
          : {}),
      })
      const detail =
        'errors' in message && message.errors.length > 0
          ? message.errors.join('\n')
          : 'Claude Code could not complete the Run.'
      if (
        !this.host.isForegroundReleased() &&
        !(this.host.isInterruptRequested() && outcome === 'interrupted')
      )
        throw classifyAgentError(new Error(detail))
      yield { agentId: 'claude', type: 'turn.completed', turnId: this.host.input.runId, outcome }
      return
    }
    planCapture.nativePlan?.finish()
    if (planCapture.nativePlan?.unavailable) planCapture.captureUnavailable()
    let finalSnapshot: ClaudeAnswerAssembler['snapshot'] | undefined
    try {
      if (!this.nativeResultAssistantText && message.result) {
        const resultSnapshot = this.host.answer.complete(
          `${this.host.input.runId}:result:${this.nativeResultNumber}`,
          message.result,
        )
        if (resultSnapshot !== undefined)
          yield {
            agentId: 'claude',
            type: 'text.completed',
            turnId: this.host.input.runId,
            outputId: this.host.answer.outputId,
            ...resultSnapshot,
          }
      }
      finalSnapshot =
        this.host.answer.finalize() ??
        (planCapture.planPublication.plan && !this.host.answer.text ? { text: '' } : undefined)
    } catch (error) {
      this.host.failProjection(error)
      return
    }
    const snapshot = finalSnapshot ?? this.host.answer.snapshot
    this.recordEvidence({
      kind: 'ended',
      source: 'live_terminal',
      outcome,
      ...(planCapture.planPublication.unavailable ? { planUnavailable: true as const } : {}),
      ...(snapshot.text ||
      (outcome === 'completed' && (planCapture.planPublication.plan || planCapture.reviewResult))
        ? {
            output: {
              outputId: this.host.answer.outputId,
              ...snapshot,
              completeness: outcome === 'completed' ? ('complete' as const) : ('partial' as const),
              ...(outcome === 'completed' && planCapture.planPublication.plan
                ? { plan: planCapture.planPublication.plan }
                : {}),
              ...(planCapture.planPublication.unavailable
                ? { planUnavailable: true as const }
                : {}),
              ...(outcome === 'completed' && planCapture.reviewResult
                ? { reviewResult: planCapture.reviewResult }
                : {}),
              ...(outcome === 'completed' && planCapture.inputResult
                ? { inputResult: planCapture.inputResult }
                : {}),
            },
          }
        : {}),
    })
    if (finalSnapshot !== undefined)
      yield {
        agentId: 'claude',
        type: 'text.completed',
        turnId: this.host.input.runId,
        outputId: this.host.answer.outputId,
        ...finalSnapshot,
      }
    if (outcome === 'completed') {
      if (planCapture.planPublication.plan)
        yield {
          agentId: 'claude',
          type: 'collaboration.plan',
          turnId: this.host.input.runId,
          ...planCapture.planPublication.plan,
        }
      if (planCapture.reviewResult)
        yield {
          agentId: 'claude',
          type: 'collaboration.review',
          turnId: this.host.input.runId,
          ...planCapture.reviewResult,
        }
    }
    yield {
      agentId: 'claude',
      type: 'turn.completed',
      turnId: this.host.input.runId,
      outcome,
    }
  }
}

function readTaskIdFromRecord(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined
  const task = Reflect.get(value, 'task')
  if (task && typeof task === 'object') {
    const nested = Reflect.get(task, 'id') ?? Reflect.get(task, 'taskId')
    if (typeof nested === 'string' || typeof nested === 'number') {
      const cleaned = String(nested).trim()
      if (cleaned) return cleaned
    }
  }
  const direct = Reflect.get(value, 'taskId') ?? Reflect.get(value, 'id')
  if (typeof direct === 'string' || typeof direct === 'number') {
    const cleaned = String(direct).trim()
    if (cleaned) return cleaned
  }
  return undefined
}

function extractClaudeCreatedTaskId(message: unknown, content: unknown): string | undefined {
  if (message && typeof message === 'object') {
    const fromToolUseResult = readTaskIdFromRecord(Reflect.get(message, 'tool_use_result'))
    if (fromToolUseResult) return fromToolUseResult
  }
  let text = ''
  if (typeof content === 'string') {
    text = content
  } else if (Array.isArray(content)) {
    text = content
      .map((entry: unknown) =>
        entry && typeof entry === 'object' && Reflect.get(entry, 'type') === 'text'
          ? String(Reflect.get(entry, 'text') ?? '')
          : '',
      )
      .join('\n')
  }
  const trimmed = text.trim()
  if (!trimmed) return undefined
  if (trimmed.startsWith('{')) {
    try {
      const fromJson = readTaskIdFromRecord(JSON.parse(trimmed))
      if (fromJson) return fromJson
    } catch {
      // fall through to bounded text match
    }
  }
  const match = /\bTask\s*#([A-Za-z0-9_-]{1,64})\b/iu.exec(trimmed)
  return match?.[1]
}

function isEmptyTaskNotificationLifecycleResult(
  message: Extract<SDKMessage, { type: 'result' }>,
): boolean {
  const origin: unknown = Reflect.get(message, 'origin')
  const originKind =
    origin !== null && typeof origin === 'object' ? Reflect.get(origin, 'kind') : undefined
  const numTurns: unknown = Reflect.get(message, 'num_turns')
  const resultText: unknown = Reflect.get(message, 'result')
  return (
    (originKind === 'task-notification' || originKind === undefined) &&
    message.subtype === 'success' &&
    numTurns === 0 &&
    !message.is_error &&
    (resultText === undefined || resultText === '')
  )
}
