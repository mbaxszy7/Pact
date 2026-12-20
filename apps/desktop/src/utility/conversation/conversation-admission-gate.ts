import type {
  AgentAdapter,
  ExpectedBackgroundHandoff,
  LiveBackgroundHandoffProjectionState,
  LiveBackgroundTurn,
} from '@pact/agent-runtime'
import type {
  AgentRun,
  BackgroundStopTarget,
  ConversationPage,
  ConversationPatch,
  ConversationSendInput,
  NativeAgentContext,
  RpcResult,
  RuntimeAgentId,
  SessionActivity,
  SessionCatalogPushEvent,
  SessionIssues,
  SessionStatus,
} from '@pact/contracts'

import {
  AGENTS,
  buildLeadCompactRosterPrompt,
  delegationPermissionMode,
  isConcurrentReadDelegation,
  LEAD_ROLE_ID,
  parseComposerCommandPrefix,
  resolveActiveRoles,
} from '@pact/contracts'
import { projectSessionIssues } from '@pact/persistence'

import type { ConversationRuntimeCore } from './conversation-runtime-core'

import { recordDiagnostic } from '../../diagnostics/utility-log'
import { canonicalizePathSync, pathsOverlap } from '../session-workspace/session-workspace-root'
import { isCodexArchivedSessionRejection } from './agent-execution-error'
import { resolveClaudeInChromeLaunch } from './claude/chrome-default'
import {
  isWindowsCodexSandboxPolicyMessage,
  WINDOWS_CODEX_SANDBOX_POLICY_FAILURE_MESSAGE,
} from './codex/types'
import {
  BACKGROUND_INPUT_REASON,
  MAX_AGENT_OPERATIONS,
  MAX_BACKGROUND_READ_ONLY_OPERATIONS,
  resolveSessionRoleConfig,
  type AdmissionClass,
  type NativeObservation,
  type SendOptions,
} from './conversation-types'
import { effectiveRoleInstructions } from './coordinators/role-delegation-prompt'
import { safeNativePermissionText } from './native-permission-wait'
import { presentSessionIssues } from './session-issues'

export interface SessionOperationOptions {
  readonly includeBackground?: boolean
  readonly ignoreFork?: object
  readonly allowUnresolvedArchive?: boolean
  readonly ignoreWorkspaceSwitch?: boolean
  readonly delegationScope?: 'any_pending' | 'in_flight_only'
}

export type SendQueueReason =
  | 'active_execution'
  | 'live_background'
  | 'pending_delegation'
  | 'workflow_running'
  | 'stop_in_progress'
  | 'session_operation'

export type SendBlockReason = 'session_unavailable' | 'native_recovery_required'

export type SendAdmission =
  | { readonly kind: 'immediate' }
  | { readonly kind: 'handoff'; readonly target: ExpectedBackgroundHandoff }
  | { readonly kind: 'queue'; readonly reason: SendQueueReason }
  | { readonly kind: 'blocked'; readonly reason: SendBlockReason }

interface LiveSendTarget {
  readonly sessionId: string
  readonly targetAgentId: RuntimeAgentId
  readonly targetRoleId: string
  readonly allowSupersedeUnstartedWrite?: boolean | undefined
}

interface PreparedSendTarget extends LiveSendTarget {
  readonly controller: AbortController
  readonly adapter: AgentAdapter | undefined
  readonly cwd: string
}

function matchesBackgroundRun(run: AgentRun, target: ExpectedBackgroundHandoff): boolean {
  return (
    run.id === target.runId &&
    run.executorId === target.executorId &&
    run.nativeSessionId === target.nativeSessionId &&
    (run.bindingGeneration ?? 1) === target.bindingGeneration
  )
}

export function applyLiveBackgroundSessionActivity<
  T extends { readonly status: SessionStatus; readonly activity: SessionActivity },
>(session: T, liveAgentId: RuntimeAgentId | undefined): T {
  if (
    !liveAgentId ||
    session.status === 'archived' ||
    (session.activity.state !== 'idle' && session.activity.state !== 'completed')
  ) {
    return session
  }
  return { ...session, activity: { state: 'agent_working', agentId: liveAgentId } }
}

export function decorateSessionCatalogPushEvent<
  T extends {
    readonly kind: string
    readonly change?: {
      readonly session: {
        readonly id: string
        readonly status: SessionStatus
        readonly activity: SessionActivity
      }
      readonly resolvedSideChat?:
        | {
            readonly id: string
            readonly status: SessionStatus
            readonly activity: SessionActivity
          }
        | undefined
    }
    readonly mutation?: {
      readonly session?:
        | {
            readonly id: string
            readonly status: SessionStatus
            readonly activity: SessionActivity
          }
        | undefined
    }
  },
>(event: T, liveAgentForSession: (sessionId: string) => RuntimeAgentId | undefined): T {
  if (event.kind === 'session-change' && event.change) {
    const decoratedSession = applyLiveBackgroundSessionActivity(
      event.change.session,
      liveAgentForSession(event.change.session.id),
    )
    const decoratedSideChat = event.change.resolvedSideChat
      ? applyLiveBackgroundSessionActivity(
          event.change.resolvedSideChat,
          liveAgentForSession(event.change.resolvedSideChat.id),
        )
      : undefined
    return decoratedSession === event.change.session &&
      decoratedSideChat === event.change.resolvedSideChat
      ? event
      : {
          ...event,
          change: {
            ...event.change,
            session: decoratedSession,
            ...(decoratedSideChat ? { resolvedSideChat: decoratedSideChat } : {}),
          },
        }
  }
  if (event.kind === 'group-mutation' && event.mutation?.session) {
    const decorated = applyLiveBackgroundSessionActivity(
      event.mutation.session,
      liveAgentForSession(event.mutation.session.id),
    )
    return decorated === event.mutation.session
      ? event
      : { ...event, mutation: { ...event.mutation, session: decorated } }
  }
  return event
}

export type DelegationBackgroundAdmission =
  | { readonly kind: 'clear' }
  | {
      readonly kind: 'concurrent_read'
      readonly parentRunId: string
      readonly background: ExpectedBackgroundHandoff
    }
  | { readonly kind: 'handoff'; readonly target: ExpectedBackgroundHandoff }
  | { readonly kind: 'deferred'; readonly reason: 'background_work_active' }
  | {
      readonly kind: 'blocked'
      readonly reason: 'background_work_active' | 'background_work_unconfirmed'
    }

type DelegationTarget = Parameters<typeof isConcurrentReadDelegation>[0] & {
  readonly sessionId: string
  readonly parentRunId: string
  readonly fanoutBatchId?: string | null | undefined
}

function isLiveBackgroundObservation(
  owner: NativeObservation | undefined,
  runId: string,
  executorId?: string,
): boolean {
  return Boolean(
    owner &&
    (owner.adapter.hasLiveBackgroundWork
      ? owner.adapter.hasLiveBackgroundWork(runId, executorId)
      : owner.adapter.hasActiveBackgroundWork?.(runId, executorId)),
  )
}

/**
 * Single authoritative source of truth for Conversation admission, capacity,
 * background-work blocking, quit-sealing, and `sessionIssues` projection.
 *
 * Shared directly by `send`, `sessionIssues`, `actOnCollaboration`, `syncSideChatToMain`,
 * `forkSession`, `archive`, and `quit` so predicates never drift across callers.
 */
export class ConversationAdmissionGate {
  private readonly sandboxPolicyFailedBatches = new Map<string, string>()
  private readonly projectedLiveBackgroundQueuedHint = new Map<string, boolean>()
  private readonly preparingRunIds = new Map<string, string>()

  constructor(private readonly core: ConversationRuntimeCore) {}

  clearSession(sessionId: string): void {
    this.projectedLiveBackgroundQueuedHint.delete(sessionId)
    for (const [runId, ownerSessionId] of this.preparingRunIds) {
      if (ownerSessionId === sessionId) {
        this.preparingRunIds.delete(runId)
      }
    }
  }

  dispose(): void {
    this.preparingRunIds.clear()
    this.projectedLiveBackgroundQueuedHint.clear()
    this.sandboxPolicyFailedBatches.clear()
  }

  setRunPreparing(sessionId: string, runId: string, active: boolean): void {
    const had = this.preparingRunIds.has(runId)
    if (active === had) return
    if (active) {
      while (this.preparingRunIds.size >= 32) {
        const oldest = this.preparingRunIds.keys().next().value
        if (!oldest) break
        this.preparingRunIds.delete(oldest)
      }
      this.preparingRunIds.set(runId, sessionId)
    } else {
      this.preparingRunIds.delete(runId)
    }
    if (!this.core.disposed) {
      try {
        this.core.publish(
          this.core.conversations.metadataPatch(sessionId, { extraRunIds: [runId] }),
          true,
        )
      } catch {
        // Transient live preparing indicator is best-effort.
      }
    }
  }

  private decorateRun(run: AgentRun | undefined): void {
    if (run && this.preparingRunIds.has(run.id)) {
      run.preparing = true
    }
  }

  private decorateRuns(runs: AgentRun[] | undefined): void {
    if (!runs?.length || this.preparingRunIds.size === 0) return
    for (const run of runs) {
      this.decorateRun(run)
    }
  }

  decorateLivePage(page: Extract<ConversationPage, { scope: 'messages' }>): void {
    page.header.session = this.decorateSessionActivity(page.header.session)
    this.decorateRuns(page.runs)
    this.decorateRun(page.header.latestRun)
  }

  decorateLivePatch(patch: ConversationPatch): void {
    if (this.core.nativeObservations.size > 0) {
      patch.session = this.decorateSessionActivity(patch.session)
    }
    this.decorateRuns(patch.runs)
  }

  private recordProjectedLiveBackgroundQueuedHint(sessionId: string, queuedHint: boolean): void {
    this.projectedLiveBackgroundQueuedHint.delete(sessionId)
    while (this.projectedLiveBackgroundQueuedHint.size >= 256) {
      const oldest = this.projectedLiveBackgroundQueuedHint.keys().next().value
      if (oldest === undefined) break
      this.projectedLiveBackgroundQueuedHint.delete(oldest)
    }
    this.projectedLiveBackgroundQueuedHint.set(sessionId, queuedHint)
  }

  liveBackgroundProjectionChanged(sessionId: string): boolean {
    const lastQueuedHint = this.projectedLiveBackgroundQueuedHint.get(sessionId)
    if (lastQueuedHint === undefined || !this.activeBackgroundOwner(sessionId)) return false
    return lastQueuedHint !== !this.canProjectImmediateSendWithLiveBackground(sessionId)
  }

  publishIfLiveBackgroundProjectionChanged(sessionId: string): void {
    if (this.core.disposed || this.core.listeners.size === 0) return
    try {
      if (this.liveBackgroundProjectionChanged(sessionId)) {
        this.core.publish(this.core.conversations.metadataPatch(sessionId))
      }
    } catch {
      // Metadata refresh must not interrupt continuation scheduling.
    }
  }

  recordBatchSandboxPolicyFailure(
    sessionId: string,
    fanoutBatchId: string | null | undefined,
    agentId: RuntimeAgentId,
    failureKind: string | null | undefined,
    failureMessage: string | null | undefined,
  ): boolean {
    if (
      !fanoutBatchId ||
      failureKind !== 'runtime_incompatible' ||
      !isWindowsCodexSandboxPolicyMessage(failureMessage ?? undefined)
    ) {
      return false
    }
    const key = `${sessionId}:${fanoutBatchId}:${agentId}`
    this.sandboxPolicyFailedBatches.delete(key)
    while (this.sandboxPolicyFailedBatches.size >= 32) {
      const oldest = this.sandboxPolicyFailedBatches.keys().next().value
      if (oldest === undefined) break
      this.sandboxPolicyFailedBatches.delete(oldest)
    }
    this.sandboxPolicyFailedBatches.set(key, WINDOWS_CODEX_SANDBOX_POLICY_FAILURE_MESSAGE)
    return true
  }

  recordBatchSandboxPolicyFailureForRun(
    run: Pick<AgentRun, 'sessionId' | 'fanoutBatchId' | 'agentId' | 'turnWriteAccess'>,
    failureKind: string | null | undefined,
    failureMessage: string | null | undefined,
  ): boolean {
    if (run.turnWriteAccess !== 'read_only') return false
    return this.recordBatchSandboxPolicyFailure(
      run.sessionId,
      run.fanoutBatchId,
      run.agentId,
      failureKind,
      failureMessage,
    )
  }

  recordSettledBatchSandboxFailure(runId: string): boolean {
    const settled = this.core.conversations.findRun(runId)
    if (
      !settled ||
      (settled.status !== 'failed' && settled.status !== 'interrupted') ||
      this.core.conversations.hasCommittedUserStop(runId)
    ) {
      return false
    }
    return this.recordBatchSandboxPolicyFailureForRun(
      settled,
      settled.failureKind,
      settled.failureMessage,
    )
  }

  batchSandboxPolicyFailure(
    sessionId: string,
    fanoutBatchId: string | null | undefined,
    agentId: RuntimeAgentId,
  ): string | undefined {
    return fanoutBatchId
      ? this.sandboxPolicyFailedBatches.get(`${sessionId}:${fanoutBatchId}:${agentId}`)
      : undefined
  }

  failReadOnlyRunIfBatchSandboxBlocked(
    run: Pick<AgentRun, 'id' | 'sessionId' | 'fanoutBatchId' | 'agentId' | 'turnWriteAccess'>,
  ): boolean {
    if (run.turnWriteAccess !== 'read_only') return false
    const message = this.batchSandboxPolicyFailure(run.sessionId, run.fanoutBatchId, run.agentId)
    if (!message) return false
    this.core.publish(
      this.core.conversations.failRun(run.id, 'runtime_incompatible', message, false),
    )
    this.core.publish(this.core.conversations.recordNativeEffects(run.id, 'not_dispatched'))
    return true
  }

  decorateSessionActivity<
    T extends {
      readonly id: string
      readonly status: SessionStatus
      readonly activity: SessionActivity
    },
  >(session: T): T {
    if (
      session.status === 'archived' ||
      (session.activity.state !== 'idle' && session.activity.state !== 'completed')
    ) {
      return session
    }
    return applyLiveBackgroundSessionActivity(
      session,
      this.liveBackgroundAgentForSession(session.id),
    )
  }

  decorateCatalogPush(event: SessionCatalogPushEvent): SessionCatalogPushEvent {
    return decorateSessionCatalogPushEvent(event, (id) => this.liveBackgroundAgentForSession(id))
  }

  async refreshClaudeChromeForLiveBackgroundSend(
    sessionId: string,
    agentId: RuntimeAgentId | undefined,
    isolated: boolean,
    signal?: AbortSignal,
  ): Promise<'confirmed' | 'unconfirmed' | 'not_applicable'> {
    if (agentId !== 'claude' || isolated || !this.activeBackgroundOwner(sessionId)) {
      return 'not_applicable'
    }
    const session = this.core.sessions.find(sessionId)
    const project = session ? this.core.projects.find(session.projectId) : undefined
    if (!session || !project || session.status === 'archived') return 'not_applicable'
    const cwd = this.core.resolveSessionWorkspaceRoot(session, project).effectiveCwd
    const resolution = await resolveClaudeInChromeLaunch({ allowChrome: true, cwd, signal })
    return resolution.confirmed ? 'confirmed' : 'unconfirmed'
  }

  private get optionalExecutor(): ConversationRuntimeCore['executor'] | undefined {
    return this.core.executor
  }

  private get optionalSendAndSteer(): ConversationRuntimeCore['sendAndSteer'] | undefined {
    return this.core.sendAndSteer
  }

  private get delegations(): ConversationRuntimeCore['delegations'] | undefined {
    return this.core.delegations
  }

  operationCount(): number {
    return (
      this.core.activeExecutions.size +
      this.core.preparingSends.size +
      this.core.preparingContinuations.size +
      this.core.routingOpenInputs.size +
      this.core.directFanoutPrepCount +
      this.core.nativeChecks.size +
      this.core.nativeForks.size +
      (this.delegations?.activePreparationCount() ?? 0) +
      [...this.core.skillDiscoveries.values()].filter(
        (owner) => ![...owner.readers].some((reader) => reader.reserved),
      ).length
    )
  }

  backgroundReadOnlyOperationCount(): number {
    let count = 0
    for (const execution of this.core.activeExecutions.values()) {
      if (execution.run.delegationId && execution.run.turnWriteAccess === 'read_only') {
        count += 1
      }
    }
    count += this.delegations?.backgroundReadOnlyPreparationCount() ?? 0
    for (const owner of this.core.nativeChecks.values()) {
      if (owner.silent) {
        count += 1
      }
    }
    return count
  }

  /**
   * Unified 8/6/2 admission budget:
   * - `foreground`: up to `MAX_AGENT_OPERATIONS` (8) total operations.
   * - `background_read_only`: bounded by `min(8 - totalUsed, 6 - backgroundUsed)` so automatic
   *   read-only delegations and silent checks always preserve at least 2 foreground slots.
   */
  availableSlots(admissionClass: AdmissionClass = 'foreground'): number {
    const totalUsed = this.operationCount()
    if (admissionClass === 'foreground') {
      return Math.max(0, MAX_AGENT_OPERATIONS - totalUsed)
    }
    const backgroundUsed = this.backgroundReadOnlyOperationCount()
    return Math.max(
      0,
      Math.min(
        MAX_AGENT_OPERATIONS - totalUsed,
        MAX_BACKGROUND_READ_ONLY_OPERATIONS - backgroundUsed,
      ),
    )
  }

  private hasWorkspaceFinalizationBarrier(
    sessionId: string,
    ignoreFanoutBatchId?: string | null,
  ): boolean {
    return (
      Boolean(
        this.optionalExecutor?.isSessionFinalizingWorkspaceChanges(sessionId, ignoreFanoutBatchId),
      ) || Boolean(this.optionalExecutor?.hasFailedWorkspaceFinalization(sessionId))
    )
  }

  canSupersedeUnstartedWrite(
    input: Pick<
      ConversationSendInput,
      'sessionId' | 'content' | 'skills' | 'askOnly' | 'replyToDecision' | 'resendFreshFromRunId'
    >,
    options: Pick<
      SendOptions,
      | 'receivedInputId'
      | 'sourceMessageId'
      | 'collaboration'
      | 'collaborationActionReceiptId'
      | 'originSideChat'
      | 'originCrossSession'
      | 'resendFreshFromRunId'
    > = {},
  ): boolean {
    if (
      input.askOnly ||
      input.replyToDecision ||
      options.receivedInputId ||
      options.sourceMessageId ||
      options.collaboration ||
      options.collaborationActionReceiptId ||
      options.originSideChat ||
      options.originCrossSession ||
      input.resendFreshFromRunId ||
      options.resendFreshFromRunId
    ) {
      return false
    }
    const session = this.core.sessions.find(input.sessionId)
    if (!session || session.parentSessionId) return false
    const pact = parseComposerCommandPrefix(input.content, input.skills).pact
    if (pact) {
      const task = this.core.conversations.collaboration(input.sessionId)
      const unfinished = task?.status === 'complete' ? undefined : task
      if (this.core.conversations.isInTaskReviewCommand(unfinished, pact)) return false
    }
    return true
  }

  private hasOnlySupersedeableUnstartedWrites(sessionId: string): boolean {
    return (
      !this.delegations?.isAdvancingOrPreparing(sessionId) &&
      !this.core.conversations.hasPendingDelegationForSession(sessionId, {
        excludeUnstartedWrites: true,
      })
    )
  }

  canSupersedeIdleUnstartedWrite(sessionId: string): boolean {
    return (
      this.hasOnlySupersedeableUnstartedWrites(sessionId) &&
      !this.hasBlockingBackgroundWork(sessionId)
    )
  }

  resolveSendSupersessionState(
    input: Pick<
      ConversationSendInput,
      'sessionId' | 'content' | 'skills' | 'askOnly' | 'replyToDecision' | 'resendFreshFromRunId'
    >,
    content: string,
    waitingForWork: boolean,
    blockedByTaskOrBackground: boolean,
    originSideChat?: SendOptions['originSideChat'],
    resendFreshFromRunId?: string,
  ): { readonly supersedesUnstartedWrite: boolean; readonly waitingForWork: boolean } {
    const supersedesUnstartedWrite =
      !originSideChat &&
      !resendFreshFromRunId &&
      this.canSupersedeUnstartedWrite({ ...input, content })
    const bypass =
      waitingForWork &&
      supersedesUnstartedWrite &&
      !blockedByTaskOrBackground &&
      this.sessionOperationReason(input.sessionId, {}) === 'pending_delegation' &&
      this.canSupersedeIdleUnstartedWrite(input.sessionId)
    return { supersedesUnstartedWrite, waitingForWork: bypass ? false : waitingForWork }
  }

  // The existing preparingSends reservation owns this fence. Failure and abort
  // remove the reservation and wake the reconciler without changing SQLite.
  hasPreparingMainInstruction(sessionId: string): boolean {
    for (const { input, options } of this.core.preparingSends.values()) {
      if (input.sessionId !== sessionId) continue
      if (this.canSupersedeUnstartedWrite(input, options)) return true
    }
    return false
  }

  hasSessionOperation(sessionId: string, options: SessionOperationOptions = {}): boolean {
    return this.sessionOperationReason(sessionId, options) !== undefined
  }

  private sessionOperationReason(
    sessionId: string,
    {
      includeBackground = false,
      ignoreFork,
      allowUnresolvedArchive = false,
      ignoreWorkspaceSwitch = false,
      delegationScope = 'any_pending',
    }: SessionOperationOptions,
    ownPreparation?: AbortController,
  ): SendQueueReason | undefined {
    if (this.core.activeExecutions.has(sessionId)) return 'active_execution'
    if (
      (!ignoreWorkspaceSwitch && this.core.sessionWorktrees?.isSessionWorkspaceBusy(sessionId)) ||
      this.core.conversations.archives.blocksSession(sessionId, allowUnresolvedArchive) ||
      [...this.core.nativeForks.values()].some(
        (owner) =>
          owner !== ignoreFork &&
          (owner.sessionId === sessionId || owner.sourceSessionId === sessionId),
      ) ||
      this.optionalSendAndSteer?.hasDirectFanout(sessionId) ||
      this.core.preparingContinuations.has(sessionId) ||
      this.hasWorkspaceFinalizationBarrier(sessionId) ||
      this.core.routingOpenInputs.has(sessionId) ||
      [...this.core.preparingSends.values()].some(
        (entry) =>
          entry.input.sessionId === sessionId &&
          (!ownPreparation || entry.controller !== ownPreparation),
      )
    )
      return 'session_operation'
    if (
      delegationScope === 'in_flight_only'
        ? this.delegations?.isAdvancingOrPreparing(sessionId)
        : this.delegations?.hasPendingDelegation(sessionId)
    )
      return 'pending_delegation'
    if (
      includeBackground &&
      (this.activeBackgroundOwner(sessionId) ||
        [...this.core.adapters.entries()].some(
          ([key, entry]) =>
            key.startsWith(`${sessionId}:`) &&
            (entry.adapter.hasLiveBackgroundWork?.() ?? entry.adapter.hasActiveBackgroundWork?.()),
        ))
    )
      return 'live_background'
    return undefined
  }

  /**
   * Returns true only when a persistent role's binding continuation state genuinely
   * prevents explicit interactive Send (decoupling non-missing post-restart/disconnected recovery_required).
   */
  isBindingContinuationBlockingSend(
    binding: Pick<NativeAgentContext, 'continuationState' | 'state' | 'recoveryAction'> | undefined,
  ): boolean {
    if (!binding || binding.continuationState === 'ready') return false
    return binding.continuationState !== 'recovery_required'
  }

  isCurrentBackground(run: AgentRun): boolean {
    return (
      run.dispatchPhase === 'ended' &&
      ['pending', 'unknown'].includes(run.nativeEffectsState ?? '') &&
      this.core.conversations.isCurrentBackgroundCursor(run.id)
    )
  }

  /**
   * Lists all live background execution owners currently holding native execution authority
   * for this session (scoped strictly by sessionId, runId, generation, and cursor).
   */
  listLiveBackgroundOwners(
    sessionId: string,
    options?: {
      readonly ignoreFanoutBatchId?: string | null | undefined
      readonly includeEndingForeground?: boolean | undefined
    },
  ): Array<{
    readonly run: AgentRun
    readonly owner: NativeObservation
    readonly work: 'working' | 'stoppable' | undefined
    readonly stopping: boolean
    readonly stopUnconfirmed: boolean
  }> {
    const ignoreBatch = options?.ignoreFanoutBatchId ?? null
    const activeRunIds = new Set(
      this.core.activeExecutions.forSession(sessionId).map((entry) => entry.run.id),
    )
    const owners: Array<{
      readonly run: AgentRun
      readonly owner: NativeObservation
      readonly work: 'working' | 'stoppable' | undefined
      readonly stopping: boolean
      readonly stopUnconfirmed: boolean
    }> = []
    for (const [obsRunId, owner] of this.core.nativeObservations.entries()) {
      if (owner.sessionId !== sessionId) continue
      const inForeground = activeRunIds.has(obsRunId)
      if (inForeground && !options?.includeEndingForeground) continue
      const run = this.core.conversations.findRun(obsRunId)
      if (!run || !isLiveBackgroundObservation(owner, obsRunId, run.executorId)) continue
      if (
        inForeground &&
        !(run.dispatchPhase === 'ended' && run.nativeEffectsState === 'pending')
      ) {
        continue
      }
      if (ignoreBatch && run.fanoutBatchId === ignoreBatch) continue
      const work = run.executorId
        ? owner.adapter.backgroundWork?.(run.id, run.executorId)
        : undefined
      owners.push({
        run,
        owner,
        work,
        stopping: Boolean(owner.backgroundStop),
        stopUnconfirmed: Boolean(owner.backgroundStopUnconfirmed),
      })
    }
    return owners
  }

  /**
   * Returns the live background execution owner currently holding native execution authority
   * for this session (scoped strictly by sessionId, runId, generation, and cursor).
   */
  activeBackgroundOwner(
    sessionId: string,
    options?: {
      readonly ignoreFanoutBatchId?: string | null | undefined
      readonly includeEndingForeground?: boolean | undefined
    },
  ) {
    return this.listLiveBackgroundOwners(sessionId, options)[0]
  }

  async resolveImmediateLiveBackgroundHandoffFresh(
    params: LiveSendTarget & {
      readonly originalRun: AgentRun
      readonly hasWorkflowTask: boolean
      readonly hasPactCommand: boolean
      readonly isParallelFanout: boolean
      readonly isCleanBrief: boolean
      readonly isAskOnly: boolean
      readonly isReplyToDecision: boolean
      readonly observedStop: boolean
    },
  ): Promise<ExpectedBackgroundHandoff | undefined> {
    if (
      params.hasWorkflowTask ||
      params.hasPactCommand ||
      params.isParallelFanout ||
      params.isCleanBrief ||
      params.isAskOnly ||
      params.isReplyToDecision ||
      params.observedStop
    )
      return undefined
    const chromeState = await this.refreshClaudeChromeForLiveBackgroundSend(
      params.sessionId,
      params.targetAgentId,
      false,
    )
    if (chromeState === 'unconfirmed') return undefined
    const target = this.resolveImmediateLiveBackgroundHandoff(params)
    return target && matchesBackgroundRun(params.originalRun, target) ? target : undefined
  }

  resolveImmediateLiveBackgroundHandoff(
    params: LiveSendTarget | PreparedSendTarget,
  ): ExpectedBackgroundHandoff | undefined {
    const prepared = 'controller' in params ? params : undefined
    const reason = prepared
      ? this.sessionOperationReason(params.sessionId, {}, prepared.controller)
      : this.sessionOperationReason(params.sessionId, {})
    if (
      reason &&
      !(
        reason === 'pending_delegation' &&
        params.allowSupersedeUnstartedWrite &&
        this.hasOnlySupersedeableUnstartedWrites(params.sessionId)
      )
    )
      return undefined
    return this.resolveHandoffTarget(params)
  }

  private buildHandoffCandidate(
    params: LiveSendTarget | PreparedSendTarget,
    resumeParent?: AgentRun,
  ):
    | {
        readonly owner: NativeObservation
        readonly run: AgentRun
        readonly turn: LiveBackgroundTurn
      }
    | undefined {
    const prepared = 'controller' in params ? params : undefined
    const session = this.core.sessions.find(params.sessionId)
    const project = session ? this.core.projects.find(session.projectId) : undefined
    if (!session || !project || session.status === 'archived') return undefined
    const task = this.core.conversations.collaboration(params.sessionId)
    if (task && task.status !== 'complete') return undefined
    const role = resolveSessionRoleConfig(
      session.settings,
      params.targetAgentId,
      params.targetRoleId,
      {
        allowLegacyFallback: true,
      },
    )
    if (role.roleId !== LEAD_ROLE_ID && role.roleCapability === 'read_only') return undefined
    const owners = this.listLiveBackgroundOwners(params.sessionId, {
      includeEndingForeground: true,
    })
    if (owners.length !== 1) return undefined
    const { run, owner, stopping, stopUnconfirmed } = owners[0]!
    const binding = this.core.conversations.nativeContext(
      params.sessionId,
      params.targetAgentId,
      role.roleId,
    )
    if (
      stopping ||
      stopUnconfirmed ||
      !run.executorId ||
      !run.nativeSessionId ||
      run.agentId !== params.targetAgentId ||
      (run.roleId ?? LEAD_ROLE_ID) !== role.roleId ||
      binding?.nativeSessionId !== run.nativeSessionId ||
      (binding.bindingGeneration ?? 1) !== (run.bindingGeneration ?? 1) ||
      this.isBindingContinuationBlockingSend(binding) ||
      (prepared && prepared.adapter !== owner.adapter)
    )
      return undefined
    const cwd = this.core.resolveSessionWorkspaceRoot(session, project).effectiveCwd
    if (prepared && prepared.cwd !== cwd) return undefined
    const readOnly =
      role.roleCapability === 'read_only' ||
      resumeParent?.roleCapability === 'read_only' ||
      resumeParent?.turnWriteAccess === 'read_only'
    const capability =
      resumeParent?.roleCapability === 'read_only' ? 'read_only' : role.roleCapability
    const side = Boolean(session.parentSessionId)
    return {
      owner,
      run,
      turn: {
        runId: run.id,
        executorId: run.executorId,
        bindingGeneration: run.bindingGeneration ?? 1,
        // Ordinary sends freeze the input batch. Resume grants the same root batch.
        hasSourceReader: true,
        requestSessionTitle:
          (session.titleSource === 'placeholder' || session.titleSource === 'local') &&
          !this.core.conversations.forkOperation(session.id),
        roleCapability: capability,
        turnWriteAccess: readOnly ? 'read_only' : 'write',
        roleInstructions:
          effectiveRoleInstructions(
            role.instructions,
            readOnly && !side,
            role.roleId !== LEAD_ROLE_ID,
          ) || undefined,
        compactRoster:
          role.roleId === LEAD_ROLE_ID && !side
            ? buildLeadCompactRosterPrompt(resolveActiveRoles(session.settings.roles), {
                leadReadOnly: capability === 'read_only',
                readOnlyOnly: false,
              })
            : undefined,
        sessionId: params.sessionId,
        roleId: role.roleId,
        cwd,
        nativeSessionId: run.nativeSessionId,
        model: role.model ?? undefined,
        effort: role.effort ?? undefined,
        permissionMode: resumeParent
          ? delegationPermissionMode(role.permissionMode, resumeParent.permissionMode)
          : session.parentSessionId && role.roleCapability === 'read_only'
            ? 'ask'
            : role.permissionMode,
        speed: role.speed,
      },
    }
  }

  private resolveHandoffTarget(
    params: LiveSendTarget | PreparedSendTarget,
    resumeParent?: AgentRun,
  ): ExpectedBackgroundHandoff | undefined {
    const candidate = this.buildHandoffCandidate(params, resumeParent)
    if (!candidate || !candidate.owner.adapter.canAcceptTurnWithLiveBackground?.(candidate.turn)) {
      return undefined
    }
    return {
      runId: candidate.run.id,
      executorId: candidate.run.executorId!,
      nativeSessionId: candidate.run.nativeSessionId!,
      bindingGeneration: candidate.run.bindingGeneration ?? 1,
    }
  }

  projectImmediateSendWithLiveBackground(sessionId: string): LiveBackgroundHandoffProjectionState {
    const session = this.core.sessions.find(sessionId)
    const opReason = this.sessionOperationReason(sessionId, {})
    if (
      !session ||
      (opReason &&
        !(
          opReason === 'pending_delegation' && this.hasOnlySupersedeableUnstartedWrites(sessionId)
        )) ||
      this.sendBlock(sessionId, 'live_background_queue')
    ) {
      return 'unavailable'
    }
    const candidate = this.buildHandoffCandidate({
      sessionId,
      targetAgentId: session.settings.lead.agentId,
      targetRoleId: LEAD_ROLE_ID,
    })
    if (!candidate) return 'unavailable'
    if (candidate.owner.adapter.canAcceptTurnWithLiveBackground?.(candidate.turn)) {
      return 'available'
    }
    return candidate.owner.adapter.projectTurnWithLiveBackground?.(candidate.turn) ?? 'unavailable'
  }

  canProjectImmediateSendWithLiveBackground(sessionId: string): boolean {
    return this.projectImmediateSendWithLiveBackground(sessionId) !== 'unavailable'
  }

  sendBlock(
    sessionId: string,
    mode: 'interactive_send' | 'live_background_queue',
  ): Extract<SendAdmission, { kind: 'blocked' }> | undefined {
    if (this.core.conversations.archives.blocksSession(sessionId)) {
      return { kind: 'blocked', reason: 'session_unavailable' }
    }
    // An owned cold foreground turn also receives follow-ups through the queue.
    // Once it drains, admission must recheck pending effects before immediate delivery.
    const recoveryMode = this.core.activeExecutions.has(sessionId) ? 'live_background_queue' : mode
    if (this.core.conversations.nativeRecoveryBlocksInput(sessionId, recoveryMode))
      return { kind: 'blocked', reason: 'native_recovery_required' }
    return undefined
  }

  resolveEnqueueSendAdmission(input: ConversationSendInput, options: SendOptions): SendAdmission {
    return this.resolveSendAdmission(input.sessionId, {
      ...options,
      supersedesUnstartedWrite: this.canSupersedeUnstartedWrite(input, options),
    })
  }

  resolveSendAdmission(
    sessionId: string,
    options: {
      readonly expectedBackgroundHandoff?: ExpectedBackgroundHandoff | undefined
      readonly prepared?: PreparedSendTarget
      readonly supersedesUnstartedWrite?: boolean | undefined
      readonly observedStop?: boolean | undefined
      readonly initial?: {
        readonly workflowRunning: boolean
        readonly observedStop: boolean
        readonly anchorUnsettled: boolean
        readonly liveBackground: boolean
      }
    },
  ): SendAdmission {
    const {
      expectedBackgroundHandoff: expected,
      prepared,
      supersedesUnstartedWrite,
      observedStop,
      initial,
    } = options
    const blocked = this.sendBlock(
      sessionId,
      expected || initial?.liveBackground ? 'live_background_queue' : 'interactive_send',
    )
    if (blocked) return blocked
    if (initial?.observedStop || observedStop) return { kind: 'queue', reason: 'stop_in_progress' }
    if (initial?.workflowRunning) return { kind: 'queue', reason: 'workflow_running' }
    if (expected) {
      // The initial target just came from the fresh resolver. Later boundaries must
      // validate that exact target, even if a replacement uses the same adapter.
      if (initial) return { kind: 'handoff', target: expected }
      const run = this.core.conversations.findRun(expected.runId)
      if (run?.sessionId === sessionId && matchesBackgroundRun(run, expected)) {
        const allowSupersedeUnstartedWrite = prepared
          ? this.hasPreparingMainInstruction(sessionId)
          : Boolean(supersedesUnstartedWrite)
        const target = prepared
          ? { ...prepared, allowSupersedeUnstartedWrite }
          : {
              sessionId,
              targetAgentId: run.agentId,
              targetRoleId: run.roleId ?? LEAD_ROLE_ID,
              allowSupersedeUnstartedWrite,
            }
        const live = this.resolveImmediateLiveBackgroundHandoff(target)
        if (live && matchesBackgroundRun(run, live)) return { kind: 'handoff', target: expected }
        if (
          this.canStartAfterBackgroundDrain(
            run,
            expected,
            target,
            prepared?.controller,
            allowSupersedeUnstartedWrite,
          )
        ) {
          return this.sendBlock(sessionId, 'interactive_send') ?? { kind: 'immediate' }
        }
      }
    }

    const operation = this.sessionOperationReason(
      sessionId,
      { includeBackground: false },
      prepared?.controller,
    )
    if (operation) {
      // A pending or late unstarted write can be revoked atomically by a superseding main-chat
      // instruction. A live handoff always uses the stricter M1A recheck and falls back to queue.
      if (
        operation === 'pending_delegation' &&
        !expected &&
        (prepared
          ? this.hasPreparingMainInstruction(sessionId)
          : Boolean(supersedesUnstartedWrite)) &&
        this.canSupersedeIdleUnstartedWrite(sessionId)
      )
        return { kind: 'immediate' }
      return { kind: 'queue', reason: operation }
    }
    if (expected || initial?.liveBackground || this.hasBlockingBackgroundWork(sessionId)) {
      return { kind: 'queue', reason: 'live_background' }
    }
    return initial?.anchorUnsettled
      ? { kind: 'queue', reason: 'session_operation' }
      : { kind: 'immediate' }
  }

  private canStartAfterBackgroundDrain(
    run: AgentRun,
    expected: ExpectedBackgroundHandoff,
    target: LiveSendTarget,
    ownPreparation?: AbortController,
    allowSupersedeUnstartedWrite = false,
  ): boolean {
    const drainOp = this.sessionOperationReason(
      run.sessionId,
      { includeBackground: false },
      ownPreparation,
    )
    if (
      run.status !== 'completed' ||
      run.dispatchPhase !== 'ended' ||
      run.nativeOutcome !== 'completed' ||
      run.nativeEffectsState !== 'settled' ||
      run.nativeEffectsReason === 'stopped_by_user' ||
      run.nativeEffectsReason === 'background_handed_off' ||
      this.core.conversations.hasCommittedUserStop(run.id) ||
      this.hasBlockingBackgroundWork(run.sessionId) ||
      (drainOp &&
        !(
          drainOp === 'pending_delegation' &&
          allowSupersedeUnstartedWrite &&
          this.hasOnlySupersedeableUnstartedWrites(run.sessionId)
        ))
    )
      return false
    const binding = this.core.conversations.nativeContext(
      run.sessionId,
      target.targetAgentId,
      target.targetRoleId,
    )
    return (
      binding?.lastRunId === run.id &&
      binding.nativeSessionId === expected.nativeSessionId &&
      (binding.bindingGeneration ?? 1) === expected.bindingGeneration
    )
  }

  rejectSend(
    sessionId: string,
    admission: Extract<SendAdmission, { kind: 'queue' | 'blocked' }>,
  ): RpcResult<never> {
    const { reason } = admission
    const blockingRunId =
      this.core.activeExecutions.get(sessionId)?.run.id ??
      this.activeBackgroundOwner(sessionId, { includeEndingForeground: true })?.run.id ??
      (reason === 'native_recovery_required'
        ? this.core.conversations.unacknowledgedNativeRun(sessionId)?.id
        : undefined)
    if (reason === 'native_recovery_required') {
      recordDiagnostic({
        operation: 'send',
        phase: 'blocked',
        level: 'warn',
        scope: 'request',
        sessionId,
        code: 'NATIVE_CONTEXT_RECOVERY_REQUIRED',
        admissionDecision: admission.kind,
        blockingReason: reason,
        ...(blockingRunId ? { blockingRunId } : {}),
      })
      return this.core.nativeRecoveryRequired()
    }
    const conflictReason =
      reason === 'session_unavailable'
        ? 'archive_blocked'
        : reason === 'session_operation' ||
            reason === 'workflow_running' ||
            reason === 'stop_in_progress'
          ? 'session_operation'
          : reason
    recordDiagnostic({
      operation: 'send',
      phase: 'blocked',
      level: 'warn',
      scope: 'request',
      sessionId,
      code: 'CONFLICT',
      conflictReason,
      admissionDecision: admission.kind,
      blockingReason: reason,
      ...(blockingRunId ? { blockingRunId } : {}),
    })
    if (reason === 'session_unavailable') return this.core.archiveBusy()
    return {
      ok: false,
      error: {
        code: 'CONFLICT',
        message:
          reason === 'live_background'
            ? BACKGROUND_INPUT_REASON
            : 'This Session already has an active operation.',
      },
    }
  }

  private collectAnchorLineageRunIds(
    sessionId: string,
    anchor: AgentRun,
    isWorkflowTask: boolean,
  ): Set<string> {
    const ids = new Set<string>([anchor.id])
    if (isWorkflowTask) return ids
    const queue: AgentRun[] = [anchor]
    if (anchor.delegationId) {
      const del = this.core.conversations.getRoleDelegation(anchor.delegationId)
      if (del && del.sessionId === sessionId) {
        for (const linkedId of [del.parentRunId, del.resumeLeadRunId]) {
          if (!linkedId || ids.has(linkedId)) continue
          ids.add(linkedId)
          const linked = this.core.conversations.findRun(linkedId)
          if (linked && linked.sessionId === sessionId) queue.push(linked)
        }
      }
    }
    for (let hops = 0; hops < 32 && queue.length > 0; hops += 1) {
      const current = queue.shift()!
      if (current.status !== 'completed' || current.nativeOutcome !== 'completed') continue
      for (const del of this.core.conversations.listDelegationsForParentRun(current.id)) {
        const nextId = del.resumeLeadRunId
        if (!nextId || ids.has(nextId)) continue
        ids.add(nextId)
        const nextRun = this.core.conversations.findRun(nextId)
        if (nextRun && nextRun.sessionId === sessionId) queue.push(nextRun)
      }
    }
    return ids
  }

  queuedAnchorDependsOnRun(
    sessionId: string,
    anchorRunId: string,
    isWorkflowTask: boolean,
    targetRunId: string,
  ): boolean {
    if (anchorRunId === targetRunId) return true
    const anchor = this.core.conversations.findRun(anchorRunId)
    if (!anchor || anchor.sessionId !== sessionId) return false
    return this.collectAnchorLineageRunIds(sessionId, anchor, isWorkflowTask).has(targetRunId)
  }

  /**
   * Shared validator for composite "Stop background & send now" used both BEFORE calling
   * `stopBackgroundWork` and again during `dispatchReceivedInput`. Accepts any Run in the
   * queued anchor's causal delegation/resume lineage (bounded BFS across `parentRunId` and
   * `resumeLeadRunId`), or a sibling Run in the same parallel fan-out batch once the original
   * anchor settled cleanly.
   */
  queuedStopTargetMatchesAnchor(
    sessionId: string,
    anchorRun: AgentRun,
    target: BackgroundStopTarget,
    isWorkflowTask = false,
  ): boolean {
    const targetRun =
      target.runId === anchorRun.id ? anchorRun : this.core.conversations.findRun(target.runId)
    if (
      !targetRun ||
      targetRun.sessionId !== sessionId ||
      (targetRun.bindingGeneration ?? 1) !== target.bindingGeneration ||
      targetRun.nativeSessionId !== target.nativeSessionId ||
      targetRun.executorId !== target.executorId
    ) {
      return false
    }
    if (this.collectAnchorLineageRunIds(sessionId, anchorRun, isWorkflowTask).has(targetRun.id)) {
      return true
    }
    return Boolean(
      anchorRun.fanoutBatchId &&
      targetRun.fanoutBatchId === anchorRun.fanoutBatchId &&
      anchorRun.status === 'completed' &&
      (anchorRun.nativeEffectsState === 'settled' ||
        anchorRun.nativeEffectsState === 'not_dispatched'),
    )
  }

  /**
   * Dispatch-time settlement verifier for a composite Stop-and-Send target: requires BOTH
   * identity match with `anchorRun` AND confirmed settlement of the actual stopped `targetRun`.
   */
  classifyQueuedStopTargetForDispatch(
    sessionId: string,
    anchorRun: AgentRun,
    target: BackgroundStopTarget,
    isWorkflowTask = false,
  ): 'mismatch' | 'pending' | 'unknown' | 'settled' {
    if (!this.queuedStopTargetMatchesAnchor(sessionId, anchorRun, target, isWorkflowTask)) {
      return 'mismatch'
    }
    const targetRun = this.core.conversations.findRun(target.runId)
    if (!targetRun || targetRun.sessionId !== sessionId) return 'mismatch'
    if (targetRun.nativeEffectsState === 'unknown') return 'unknown'
    if (
      ['starting', 'running', 'recovering'].includes(targetRun.status) ||
      targetRun.nativeEffectsState === 'pending' ||
      !['ended', 'not_sent', 'rejected'].includes(targetRun.dispatchPhase ?? 'not_sent')
    ) {
      return 'pending'
    }
    if (
      targetRun.nativeEffectsState === 'settled' ||
      targetRun.nativeEffectsState === 'not_dispatched'
    ) {
      return 'settled'
    }
    return 'unknown'
  }

  /** An automatic write must account for every risk on its target binding. */
  hasUnknownBackgroundForAutomaticWrite(
    sessionId: string,
    targetRoleId: string,
    expectedHandoff?: ExpectedBackgroundHandoff,
  ): boolean {
    return (
      this.core.conversations.bindingWriteGate(sessionId, targetRoleId, { expectedHandoff })
        .kind !== 'clear'
    )
  }

  delegationBackgroundAdmission(
    row: DelegationTarget,
    phase: 'read' | 'resume' | 'resume_prep' = 'read',
  ): DelegationBackgroundAdmission {
    const { sessionId, parentRunId } = row
    const ignoreFanoutBatchId = phase === 'read' ? row.fanoutBatchId : undefined
    const parent = this.core.conversations.findRun(parentRunId)
    if (!parent || parent.nativeEffectsState === 'unknown')
      return { kind: 'blocked', reason: 'background_work_unconfirmed' }
    if (parent.nativeEffectsState !== 'pending') {
      if (
        !this.backgroundBlockedExcept(sessionId, {
          ignoreFanoutBatchId,
          ignoreInFlightWorkspaceFinalization: true,
        }) &&
        Boolean(
          this.optionalExecutor?.isSessionFinalizingWorkspaceChanges(
            sessionId,
            ignoreFanoutBatchId,
          ),
        )
      ) {
        return { kind: 'deferred', reason: 'background_work_active' }
      }
      return this.hasBlockingBackgroundWork(sessionId, { ignoreFanoutBatchId })
        ? { kind: 'blocked', reason: 'background_work_active' }
        : { kind: 'clear' }
    }
    const wait = { kind: 'deferred', reason: 'background_work_active' } as const
    if (
      !isConcurrentReadDelegation(row) ||
      parent.agentId !== 'claude' ||
      parent.roleId !== LEAD_ROLE_ID ||
      parent.rolePersistence !== 'persistent' ||
      parent.delegationId ||
      parent.collaboration ||
      parent.sessionId !== sessionId ||
      parent.status !== 'completed' ||
      parent.dispatchPhase !== 'ended' ||
      parent.nativeOutcome !== 'completed' ||
      parent.controlDisposition !== 'retained' ||
      !parent.executorId ||
      !parent.nativeSessionId ||
      !parent.bindingGeneration ||
      this.core.conversations.hasCommittedUserStop(parentRunId) ||
      !this.core.conversations.ownsBackgroundControl(parentRunId)
    )
      return wait
    const session = this.core.sessions.find(sessionId)
    const task = this.core.conversations.collaboration(sessionId)
    if (
      !session ||
      session.parentSessionId ||
      session.settings.lead.agentId !== 'claude' ||
      (task && task.status !== 'complete')
    )
      return wait
    const owners = this.listLiveBackgroundOwners(sessionId)
    const live = owners[0]
    if (
      owners.length !== 1 ||
      !live ||
      live.run.id !== parentRunId ||
      !live.work ||
      live.stopping ||
      live.stopUnconfirmed ||
      live.owner.adapter.isBackgroundWakeRunning?.(parentRunId, parent.executorId) ||
      this.backgroundBlockedExcept(sessionId, { ignoreFanoutBatchId }, parentRunId)
    )
      return wait
    if (phase === 'read' || phase === 'resume_prep')
      return {
        kind: 'concurrent_read',
        parentRunId,
        background: {
          runId: parentRunId,
          executorId: parent.executorId,
          nativeSessionId: parent.nativeSessionId,
          bindingGeneration: parent.bindingGeneration,
        },
      }
    const target = this.resolveHandoffTarget(
      {
        sessionId,
        targetAgentId: 'claude',
        targetRoleId: LEAD_ROLE_ID,
      },
      parent,
    )
    return target && matchesBackgroundRun(parent, target) ? { kind: 'handoff', target } : wait
  }

  delegationBackgroundBlocked(
    row: DelegationTarget,
    phase: 'read' | 'resume' | 'resume_prep' = 'read',
  ): boolean {
    const { kind } = this.delegationBackgroundAdmission(row, phase)
    return kind === 'blocked' || kind === 'deferred'
  }

  /**
   * Single-writer execution gate: blocks launching an overlapping native actor when foreground
   * Stop, live background work, or pending unsettled effects are active. Historical dead
   * `unknown` runs with zero live owners never block explicit user Send or read-only delegations.
   */
  hasBlockingBackgroundWork(
    sessionId: string,
    options?: { readonly ignoreFanoutBatchId?: string | null | undefined },
  ): boolean {
    return this.backgroundBlockedExcept(sessionId, options)
  }

  private backgroundBlockedExcept(
    sessionId: string,
    options?: {
      readonly ignoreFanoutBatchId?: string | null | undefined
      readonly ignoreInFlightWorkspaceFinalization?: boolean | undefined
    },
    admittedParentId?: string,
  ): boolean {
    const ignoreBatch = options?.ignoreFanoutBatchId ?? null
    const activeExecutions = this.core.activeExecutions.forSession(sessionId)
    if (
      activeExecutions.some(
        (entry) =>
          entry.cancelledByUser && (!ignoreBatch || entry.run.fanoutBatchId !== ignoreBatch),
      )
    ) {
      return true
    }
    const hasWorkspaceBarrier = options?.ignoreInFlightWorkspaceFinalization
      ? Boolean(this.optionalExecutor?.hasFailedWorkspaceFinalization(sessionId))
      : this.hasWorkspaceFinalizationBarrier(sessionId, ignoreBatch)
    if (
      this.listLiveBackgroundOwners(sessionId, options).some(
        ({ run }) => run.id !== admittedParentId,
      ) ||
      hasWorkspaceBarrier
    ) {
      return true
    }
    const activeRunIds = new Set(activeExecutions.map((entry) => entry.run.id))
    const contexts = this.core.conversations.nativeContexts(sessionId)
    const isLiveForRun = (runId: string): boolean => {
      const owner = this.core.nativeObservations.get(runId)
      return (
        !!owner &&
        isLiveBackgroundObservation(
          owner,
          runId,
          this.core.conversations.findRun(runId)?.executorId,
        )
      )
    }
    const hasBlockedContext = contexts.some((binding) => {
      const latest = this.core.conversations.latestAgentRun(
        sessionId,
        binding.agentId,
        binding.bindingGeneration,
        binding.roleId,
      )
      if (
        latest &&
        !activeRunIds.has(latest.id) &&
        ['not_sent', 'rejected'].includes(latest.dispatchPhase ?? '') &&
        (latest.nativeEffectsState === 'pending' || isLiveForRun(latest.id))
      ) {
        return true
      }
      const run = binding.lastRunId && this.core.conversations.findRun(binding.lastRunId)
      if (!run || run.id === admittedParentId || !this.isCurrentBackground(run)) return false
      if (run.nativeEffectsState === 'pending') return true
      return isLiveForRun(run.id)
    })
    if (hasBlockedContext) return true
    const unsettledCold = this.core.conversations.unsettledColdNativeRun(
      sessionId,
      undefined,
      ignoreBatch,
    )
    if (unsettledCold && !activeRunIds.has(unsettledCold.id)) {
      if (unsettledCold.nativeEffectsState === 'pending' || isLiveForRun(unsettledCold.id)) {
        return true
      }
    }
    return AGENTS.some((agentId) => {
      if (contexts.some((binding) => binding.agentId === agentId)) return false
      const latest =
        this.core.conversations.unacknowledgedNativeRun(sessionId, agentId) ??
        this.core.conversations.latestAgentRun(sessionId, agentId)
      if (!latest || activeRunIds.has(latest.id)) return false
      if (
        ignoreBatch &&
        latest.fanoutBatchId === ignoreBatch &&
        latest.nativeEffectsState === 'pending' &&
        !['not_sent', 'rejected'].includes(latest.dispatchPhase ?? '')
      ) {
        return false
      }
      return (
        latest.nativeEffectsState === 'pending' ||
        (['not_sent', 'rejected'].includes(latest.dispatchPhase ?? '') && isLiveForRun(latest.id))
      )
    })
  }

  liveBackgroundAgentForSession(sessionId: string): RuntimeAgentId | undefined {
    if (this.core.interactions.pendingNativeInteractions(sessionId).length > 0) return undefined
    for (const [runId, owner] of this.core.nativeObservations.entries()) {
      if (owner.sessionId !== sessionId || owner.backgroundStopUnconfirmed) continue
      const run = this.core.conversations.findRun(runId)
      if (
        !run ||
        run.nativeEffectsState !== 'pending' ||
        !run.executorId ||
        !this.ownedBackground(run)
      ) {
        continue
      }
      const work = owner.adapter.backgroundWork?.(run.id, run.executorId)
      if (work === 'working' || work === 'stoppable') {
        return run.agentId
      }
    }
    return undefined
  }

  liveBackgroundSessionIds(): Set<string> {
    const active = new Set<string>()
    for (const owner of this.core.nativeObservations.values()) {
      if (active.has(owner.sessionId)) continue
      if (this.liveBackgroundAgentForSession(owner.sessionId) !== undefined) {
        active.add(owner.sessionId)
      }
    }
    return active
  }

  /**
   * Projects live background side-chat state without mutating persisted recovery flags:
   * distinguishes live background work (`background_working`) from independent attention issues
   * (approvals, unconfirmed stops, errors, or other broken bindings).
   */
  liveBackgroundSideChatProjection(parentSessionId?: string): {
    readonly liveBackgroundIds: Set<string>
    readonly clearBackgroundAttentionIds: Set<string>
  } {
    const liveBackgroundIds = new Set<string>()
    const clearBackgroundAttentionIds = new Set<string>()
    for (const sessionId of this.liveBackgroundSessionIds()) {
      const session = this.core.sessions.find(sessionId)
      if (
        !session?.parentSessionId ||
        session.status === 'archived' ||
        (session.activity.state !== 'idle' && session.activity.state !== 'completed')
      ) {
        continue
      }
      if (parentSessionId && session.parentSessionId !== parentSessionId) continue
      liveBackgroundIds.add(sessionId)
      if (this.core.interactions.pendingNativeInteractions(sessionId).length > 0) continue
      const issues = this.sessionIssues(
        sessionId,
        this.core.conversations.nativeContexts(sessionId),
        false,
      )
      const hasIndependentAttention = issues.agents.some(
        (issue) => issue.phase !== 'resolved' && issue.phase !== 'background_working',
      )
      if (!hasIndependentAttention) {
        clearBackgroundAttentionIds.add(sessionId)
      }
    }
    return { liveBackgroundIds, clearBackgroundAttentionIds }
  }

  ownedBackground(run: AgentRun): NativeObservation | undefined {
    const owner = this.core.nativeObservations.get(run.id)
    const live = isLiveBackgroundObservation(owner, run.id, run.executorId)
    return live &&
      this.isCurrentBackground(run) &&
      this.core.conversations.ownsBackgroundControl(run.id)
      ? owner
      : undefined
  }

  forkBlocked(sessionId: string): boolean {
    return (
      Boolean(this.core.sessions.find(sessionId)?.worktree) ||
      this.hasSessionOperation(sessionId, { includeBackground: true }) ||
      this.core.conversations.sessionHasNativeWork(sessionId) ||
      this.core.conversations.sourceHasPendingFork(sessionId) ||
      this.core.conversations.forkOperation(sessionId)?.ready === false
    )
  }

  isQuitSealed(): boolean {
    return this.nativeQuitSealed()
  }

  isTerminalQuitSealed(): boolean {
    return (
      this.core.disposed ||
      Boolean(this.core.nativeQuitPreparation && !this.core.nativeQuitPreparation.expired)
    )
  }

  nativeQuitSealed(): boolean {
    return this.core.nativeQuitPreparation?.sealed === true
  }

  projectHasNativeWork(projectId: string, ignoredForkOwner?: object): boolean {
    if (this.core.conversations.projectHasNativeWork(projectId)) return true
    const belongs = (sessionId: string): boolean =>
      this.core.sessions.find(sessionId)?.projectId === projectId
    return (
      [...this.core.preparingSends.values()].some((entry) => belongs(entry.input.sessionId)) ||
      [...this.core.preparingContinuations.values()].some((entry) => belongs(entry.sessionId)) ||
      (this.delegations?.activeSessionIds().some(belongs) ?? false) ||
      [...this.core.activeExecutions.values()].some((entry) => belongs(entry.run.sessionId)) ||
      [...this.core.forkPreparations.keys()].some(belongs) ||
      [...this.core.nativeForks.values()].some(
        (owner) =>
          owner !== ignoredForkOwner &&
          (belongs(owner.sourceSessionId) || (owner.sessionId ? belongs(owner.sessionId) : false)),
      ) ||
      [...this.core.adapters.values()].some(
        (entry) => belongs(entry.sessionId) && entry.adapter.hasActiveBackgroundWork?.(),
      )
    )
  }

  /**
   * Checkout-scoped native work predicate replacing coarse `projectId` busy gating.
   * Checks durable unsettled work across all Projects plus live in-memory runtime owners,
   * matching by canonical `effectiveCwd` overlap (`pathsOverlap`) and failing closed when
   * SQLite results exceed the bounded window or reference missing session/project records.
   */
  workspaceRootHasNativeWork(
    projectId: string,
    targetCanonicalRoot: string,
    ignoredForkOwner?: object,
  ): boolean {
    if (!targetCanonicalRoot) {
      return this.projectHasNativeWork(projectId, ignoredForkOwner)
    }
    const targetRoot = canonicalizePathSync(targetCanonicalRoot)
    const sessionOverlapsTarget = (sessionId: string): boolean => {
      const session = this.core.sessions.find(sessionId)
      const project = session ? this.core.projects.find(session.projectId) : undefined
      if (!session || !project) return true
      const effectiveCwd = this.core.resolveSessionWorkspaceRoot(session, project).effectiveCwd
      return pathsOverlap(canonicalizePathSync(effectiveCwd), targetRoot)
    }

    // Scan durable unsettled work in bounded indexed keyset pages (up to 64 × 128 = 8,192
    // distinct sessions) so >128 historical-unknown sessions in unrelated checkouts never trigger
    // a global fail-closed Undo cliff while overlapping checkouts stay strictly protected.
    let cursor: string | undefined
    for (let pageIndex = 0; pageIndex < 64; pageIndex += 1) {
      const page = this.core.conversations.listSessionIdsWithNativeWorkPage(128, cursor)
      if (page.sessionIds.some(sessionOverlapsTarget)) {
        return true
      }
      if (!page.nextCursor) {
        cursor = undefined
        break
      }
      cursor = page.nextCursor
    }
    if (cursor !== undefined) {
      return true
    }

    return (
      [...this.core.preparingSends.values()].some((entry) =>
        sessionOverlapsTarget(entry.input.sessionId),
      ) ||
      [...this.core.preparingContinuations.values()].some((entry) =>
        sessionOverlapsTarget(entry.sessionId),
      ) ||
      (this.delegations?.activeSessionIds().some(sessionOverlapsTarget) ?? false) ||
      [...this.core.activeExecutions.values()].some((entry) =>
        sessionOverlapsTarget(entry.run.sessionId),
      ) ||
      [...this.core.forkPreparations.keys()].some(sessionOverlapsTarget) ||
      [...this.core.nativeForks.values()].some(
        (owner) =>
          owner !== ignoredForkOwner &&
          sessionOverlapsTarget(owner.sessionId ?? owner.sourceSessionId),
      ) ||
      [...this.core.adapters.values()].some(
        (entry) =>
          Boolean(entry.adapter.hasActiveBackgroundWork?.()) &&
          (pathsOverlap(canonicalizePathSync(entry.cwd), targetRoot) ||
            sessionOverlapsTarget(entry.sessionId)),
      ) ||
      Boolean(this.optionalExecutor?.hasOverlappingReadOnlyAudit(targetRoot))
    )
  }

  nativeLogicalPreparation(sessionId: string): boolean {
    return (
      [...this.core.preparingSends.values()].some((owner) => owner.input.sessionId === sessionId) ||
      this.core.preparingContinuations.has(sessionId) ||
      Boolean(this.delegations?.isAdvancingOrPreparing(sessionId)) ||
      this.core.routingOpenInputs.has(sessionId) ||
      [...this.core.nativeChecks.keys()].some((key) => key.startsWith(`${sessionId}:`)) ||
      this.core.forkPreparations.has(sessionId) ||
      [...this.core.nativeForks.values()].some(
        (owner) => (owner.sessionId ?? owner.sourceSessionId) === sessionId,
      )
    )
  }

  /** Presentation only: use real app-wide owners, never the truncated tray groups. */
  canPresentUpdateNotice(): boolean {
    if (
      this.core.disposed ||
      !this.core.sessions.nativeInitialized() ||
      this.core.nativeQuitPreparation?.sealed ||
      this.core.activeExecutions.size ||
      (this.optionalSendAndSteer?.activeDirectFanoutCount() ?? 0) ||
      (this.optionalExecutor?.finalizingAuditSnapshots().length ?? 0) ||
      this.core.preparingSends.size ||
      this.core.preparingContinuations.size ||
      (this.delegations?.activeSessionIds().length ?? 0) ||
      this.core.routingOpenInputs.size ||
      this.core.nativeChecks.size ||
      this.core.forkPreparations.size ||
      this.core.nativeForks.size ||
      this.core.titleEnrichments.size ||
      this.core.nativeTitleSyncs.size ||
      this.core.skillDiscoveries.size ||
      this.core.workspaceChanges?.pendingSessionIds().length
    ) {
      return false
    }
    try {
      const live = this.core.archiveAndQuit.liveNativeRows()
      return (
        live.running.length === 0 &&
        live.attention.length === 0 &&
        this.core.conversations.pendingRoutedContinuations().length === 0 &&
        this.core.conversations.pendingCollaborationInputs().length === 0 &&
        this.core.conversations.nativeQuitUnsettled([]).count === 0
      )
    } catch {
      return false
    }
  }

  sessionIssues(
    sessionId: string,
    contexts: NonNullable<ConversationPatch['nativeContexts']>,
    recordProjection = true,
  ): SessionIssues {
    if (this.core.conversations.forkOperation(sessionId)?.ready === false) {
      if (recordProjection) this.projectedLiveBackgroundQueuedHint.delete(sessionId)
      return { sessionId, inputGate: 'read_only', agents: [] }
    }
    if (
      [...this.core.nativeForks.values()].some(
        (owner) => owner.sourceSessionId === sessionId && owner.sessionId !== sessionId,
      )
    ) {
      if (recordProjection) this.projectedLiveBackgroundQueuedHint.delete(sessionId)
      return { sessionId, inputGate: 'send_blocked', agents: [] }
    }
    const session = this.core.sessions.find(sessionId)
    const activeRoles = session ? resolveActiveRoles(session.settings.roles) : []
    const activeRoleIds = session
      ? [LEAD_ROLE_ID, ...activeRoles.map((role) => role.id)]
      : undefined
    const roleDisplayNames = session
      ? new Map<string, string>([
          [LEAD_ROLE_ID, 'Lead'],
          ...session.settings.roles.map((role) => [role.id, role.displayName] as const),
        ])
      : undefined
    const rebuildOperations = this.core.conversations.rebuildOperations(sessionId)
    const runById = new Map<string, AgentRun>()
    const addRun = (candidate: AgentRun | undefined): void => {
      if (candidate && !runById.has(candidate.id)) runById.set(candidate.id, candidate)
    }
    const roleTargets = new Map<string, RuntimeAgentId>()
    if (session) {
      roleTargets.set(LEAD_ROLE_ID, session.settings.lead.agentId)
      for (const role of session.settings.roles) {
        if (!role.retiredAt) roleTargets.set(role.id, role.agentId)
      }
    }
    for (const ctx of contexts) {
      if (ctx.roleId) roleTargets.set(ctx.roleId, ctx.agentId)
    }
    for (const entry of rebuildOperations) {
      if (entry.roleId) roleTargets.set(entry.roleId, entry.agentId)
    }
    // Short-circuit per-role / per-agent unacknowledged queries when the session has zero
    // unacknowledged runs (since role/agent predicates only narrow this exact query).
    const anyUnacknowledged = this.core.conversations.unacknowledgedNativeRun(sessionId)
    addRun(anyUnacknowledged)
    for (const [roleId, agentId] of roleTargets) {
      const context = contexts.find((item) => (item.roleId ?? LEAD_ROLE_ID) === roleId)
      if (anyUnacknowledged) {
        addRun(this.core.conversations.unacknowledgedNativeRun(sessionId, agentId, roleId))
      }
      addRun(
        this.core.conversations.latestAgentRun(
          sessionId,
          agentId,
          context?.bindingGeneration,
          roleId,
        ),
      )
    }
    for (const agentId of AGENTS) {
      const context = contexts.find((item) => item.agentId === agentId)
      if (anyUnacknowledged) {
        addRun(this.core.conversations.unacknowledgedNativeRun(sessionId, agentId))
      }
      addRun(this.core.conversations.latestAgentRun(sessionId, agentId, context?.bindingGeneration))
    }
    const liveBackgroundOwners = this.listLiveBackgroundOwners(sessionId)
    const liveBackgroundRunIds = new Set<string>()
    const priorityRunIds = new Set<string>()
    for (const entry of liveBackgroundOwners) {
      addRun(entry.run)
      liveBackgroundRunIds.add(entry.run.id)
    }
    const queuedAnchorRunId =
      this.core.conversations.receivedCollaborationInput(sessionId)?.anchorRunId
    if (queuedAnchorRunId) {
      const anchorRun = this.core.conversations.findRun(queuedAnchorRunId)
      if (anchorRun && anchorRun.sessionId === sessionId) {
        addRun(anchorRun)
        priorityRunIds.add(anchorRun.id)
      }
    }
    addRun(this.core.conversations.unsettledColdNativeRun(sessionId))
    const activeSessionExecutions = this.core.activeExecutions.forSession(sessionId)
    for (const activeExecution of activeSessionExecutions) {
      addRun(this.core.conversations.findRun(activeExecution.run.id) ?? activeExecution.run)
    }
    const runs: Array<AgentRun | undefined> = [...runById.values()]
    const cursors = contexts.map((context) =>
      context.lastRunId ? this.core.conversations.findRun(context.lastRunId) : undefined,
    )
    const incomplete = [...runs, ...cursors].flatMap((run) => {
      if (run?.dispatchPhase !== 'ended') return []
      if (run.status === 'interrupted' && run.failureKind === 'user_stopped') {
        return this.core.conversations.hasOutputUnavailable(run.id) ? [run.id] : []
      }
      return !this.core.conversations.hasCompleteResponse(run.id) &&
        !this.core.conversations.hasCompleteBackgroundReport(run.id)
        ? [run.id]
        : []
    })
    const stoppingRunId = activeSessionExecutions.find((entry) => entry.cancelledByUser)?.run.id
    const projection = activeRoleIds
      ? projectSessionIssues(sessionId, contexts, runs, cursors, incomplete, rebuildOperations, {
          isArchivedRejection: isCodexArchivedSessionRejection,
          sanitize: safeNativePermissionText,
          activeRoleIds,
          roleDisplayNames,
          ...(stoppingRunId ? { stoppingRunId } : {}),
          ...(liveBackgroundRunIds.size > 0 ? { liveBackgroundRunIds } : {}),
          ...(priorityRunIds.size > 0 ? { priorityRunIds } : {}),
        })
      : presentSessionIssues(
          sessionId,
          contexts,
          runs,
          cursors,
          incomplete,
          rebuildOperations,
          stoppingRunId,
          {
            ...(liveBackgroundRunIds.size > 0 ? { liveBackgroundRunIds } : {}),
            ...(priorityRunIds.size > 0 ? { priorityRunIds } : {}),
          },
        )
    let projectedQueuedHint: boolean | undefined
    for (const issue of projection.agents) {
      const run = [...runs, ...cursors].find((candidate) => candidate?.id === issue.runId)
      const currentBackground = run && this.isCurrentBackground(run)
      const owner = currentBackground ? this.ownedBackground(run) : undefined
      if (issue.phase === 'background_check' && owner && run?.executorId && run.nativeSessionId) {
        const work = owner.adapter.backgroundWork?.(run.id, run.executorId)
        if (owner.backgroundStop) {
          issue.phase = 'background_stopping'
          issue.backgroundStartedAt = run.createdAt
          issue.title = 'Stopping…'
          issue.titleKey = 'conversation.issue.background_stopping.title'
          issue.reason = ''
          delete issue.reasonKey
          issue.action = 'none'
        } else if (owner.backgroundStopUnconfirmed) {
          issue.backgroundStartedAt = run.createdAt
          issue.title = 'Stop not confirmed'
          issue.titleKey = 'conversation.issue.background_stop_unconfirmed.title'
          issue.reason = work
            ? 'Stop was not confirmed. The native session still reports background work.'
            : 'Pact could not confirm that Stop ended the background work.'
          issue.reasonKey = work
            ? 'conversation.issue.background_stop_unconfirmed_active.reason'
            : 'conversation.issue.background_stop_unconfirmed.reason'
          issue.action = 'none'
        } else if (run.nativeEffectsState === 'pending' && work) {
          issue.phase = 'background_working'
          issue.backgroundStartedAt = run.createdAt
          issue.title =
            issue.resultDisposition === 'incomplete'
              ? 'Response incomplete. Background work continues.'
              : 'Working in background…'
          issue.titleKey =
            issue.resultDisposition === 'incomplete'
              ? 'conversation.issue.background_working_incomplete.title'
              : 'conversation.issue.background_working.title'
          issue.reason = ''
          delete issue.reasonKey
          issue.action = 'none'
          if (work === 'stoppable' && owner.adapter.stopBackgroundWork) {
            issue.backgroundStop = {
              runId: run.id,
              executorId: run.executorId,
              nativeSessionId: run.nativeSessionId,
              bindingGeneration: run.bindingGeneration ?? 1,
            }
            const queuedHint = !this.canProjectImmediateSendWithLiveBackground(sessionId)
            projectedQueuedHint = queuedHint
            const bgRoles = this.core.conversations.listLiveBackgroundDelegationRoles(sessionId)
            if (bgRoles.waitingWriteRoleSlugs.length > 0) {
              issue.waitingWriteRoleSlugs = bgRoles.waitingWriteRoleSlugs
              const rolesLabel = bgRoles.waitingWriteRoleSlugs.map((slug) => `@${slug}`).join(', ')
              issue.reason = queuedHint
                ? `Waiting to start ${rolesLabel}; new messages will queue until it finishes.`
                : `Waiting to start ${rolesLabel}; a new message cancels the waiting ${rolesLabel}.`
              issue.reasonKey = queuedHint
                ? 'conversation.background.strip_hint_waiting_write_queued'
                : 'conversation.background.strip_hint_waiting_write'
              issue.reasonParams = { roles: rolesLabel }
            } else if (queuedHint) {
              issue.reason =
                'Results will summarize when done; new messages will queue until it finishes.'
              issue.reasonKey = 'conversation.background.strip_hint_queued'
            }
            if (bgRoles.runningReadOnlyRoleSlugs.length > 0) {
              issue.runningReadOnlyRoleSlugs = bgRoles.runningReadOnlyRoleSlugs
            }
          } else {
            issue.reason = 'The provider has not exposed a Stop target for this work.'
            issue.reasonKey = 'conversation.issue.background_working_unstoppable.reason'
            issue.action = 'none'
          }
        }
      }
      if (
        activeSessionExecutions.some((entry) => entry.run.id === issue.runId) &&
        issue.action !== 'none'
      ) {
        issue.action = 'none'
      }
    }
    for (const activeEntry of activeSessionExecutions) {
      const activeRun = this.core.conversations.findRun(activeEntry.run.id)
      const activeOwner = activeRun ? this.core.nativeObservations.get(activeRun.id) : undefined
      if (!activeRun || !activeOwner || !activeRun.executorId || !activeRun.nativeSessionId) {
        continue
      }
      if (
        projection.agents.some(
          (issue) =>
            issue.runId === activeRun.id &&
            (issue.phase === 'background_working' || issue.phase === 'background_stopping'),
        )
      ) {
        continue
      }
      const work = activeOwner.adapter.backgroundWork?.(activeRun.id, activeRun.executorId)
      if (!work) continue
      const roleId = activeRun.roleId ?? LEAD_ROLE_ID
      const roleDisplayName = roleId !== LEAD_ROLE_ID ? roleDisplayNames?.get(roleId) : undefined
      const activeQueuedHint =
        work === 'stoppable' &&
        !activeOwner.backgroundStop &&
        !this.canProjectImmediateSendWithLiveBackground(sessionId)
      if (work === 'stoppable' && !activeOwner.backgroundStop) {
        projectedQueuedHint = activeQueuedHint
      }
      const activeBgRoles =
        work === 'stoppable' && !activeOwner.backgroundStop
          ? this.core.conversations.listLiveBackgroundDelegationRoles(sessionId)
          : { waitingWriteRoleSlugs: [], runningReadOnlyRoleSlugs: [] }
      const activeRolesLabel = activeBgRoles.waitingWriteRoleSlugs
        .map((slug) => `@${slug}`)
        .join(', ')
      projection.agents.push({
        agentId: activeRun.agentId,
        ...(roleId !== LEAD_ROLE_ID ? { roleId } : {}),
        ...(roleDisplayName ? { roleDisplayName } : {}),
        generation: activeRun.bindingGeneration ?? 1,
        nativeSessionId: activeRun.nativeSessionId,
        runId: activeRun.id,
        phase: activeOwner.backgroundStop ? 'background_stopping' : 'background_working',
        backgroundStartedAt: activeRun.createdAt,
        title: activeOwner.backgroundStop ? 'Stopping…' : 'Working in background…',
        titleKey: activeOwner.backgroundStop
          ? 'conversation.issue.background_stopping.title'
          : 'conversation.issue.background_working.title',
        reason:
          work !== 'stoppable' && !activeOwner.backgroundStop
            ? 'The provider has not exposed a Stop target for this work.'
            : activeBgRoles.waitingWriteRoleSlugs.length > 0
              ? activeQueuedHint
                ? `Waiting to start ${activeRolesLabel}; new messages will queue until it finishes.`
                : `Waiting to start ${activeRolesLabel}; a new message cancels the waiting ${activeRolesLabel}.`
              : activeQueuedHint
                ? 'Results will summarize when done; new messages will queue until it finishes.'
                : '',
        ...(work !== 'stoppable' && !activeOwner.backgroundStop
          ? { reasonKey: 'conversation.issue.background_working_unstoppable.reason' }
          : activeBgRoles.waitingWriteRoleSlugs.length > 0
            ? {
                reasonKey: activeQueuedHint
                  ? 'conversation.background.strip_hint_waiting_write_queued'
                  : 'conversation.background.strip_hint_waiting_write',
                reasonParams: { roles: activeRolesLabel },
              }
            : activeQueuedHint
              ? { reasonKey: 'conversation.background.strip_hint_queued' }
              : {}),
        ...(activeBgRoles.waitingWriteRoleSlugs.length > 0
          ? { waitingWriteRoleSlugs: activeBgRoles.waitingWriteRoleSlugs }
          : {}),
        ...(activeBgRoles.runningReadOnlyRoleSlugs.length > 0
          ? { runningReadOnlyRoleSlugs: activeBgRoles.runningReadOnlyRoleSlugs }
          : {}),
        inputDisposition: 'submitted',
        resultDisposition: 'pending',
        action: 'none',
        ...(work === 'stoppable' &&
        !activeOwner.backgroundStop &&
        activeOwner.adapter.stopBackgroundWork
          ? {
              backgroundStop: {
                runId: activeRun.id,
                executorId: activeRun.executorId,
                nativeSessionId: activeRun.nativeSessionId,
                bindingGeneration: activeRun.bindingGeneration ?? 1,
              },
            }
          : {}),
      })
    }
    const stoppingExecution = activeSessionExecutions.find((entry) => entry.cancelledByUser)
    if (stoppingExecution) {
      if (projection.inputGate === 'open') projection.inputGate = 'send_blocked'
      projection.stoppingAgentId = stoppingExecution.run.agentId
    } else if (projection.inputGate === 'send_blocked') {
      const hasNonBackgroundBlock = projection.agents.some(
        (issue) =>
          issue.phase !== 'background_working' &&
          issue.phase !== 'background_stopping' &&
          issue.phase !== 'background_check' &&
          issue.phase !== 'resolved',
      )
      if (!hasNonBackgroundBlock) {
        projection.inputGate = 'open'
      }
    }
    if (recordProjection) {
      if (projectedQueuedHint !== undefined) {
        this.recordProjectedLiveBackgroundQueuedHint(sessionId, projectedQueuedHint)
      } else {
        this.projectedLiveBackgroundQueuedHint.delete(sessionId)
      }
    }
    return projection
  }

  /**
   * Walks completed delegation-resume Lead hops from `anchorRun` (bounded to 32 hops)
   * so queued Stop/dispatch checks evaluate the actual active Lead continuation cursor.
   */
  resolveEffectiveAnchorRun(anchorRun: AgentRun, isWorkflowTask: boolean): AgentRun {
    let effective = anchorRun
    if (isWorkflowTask) return effective
    const visited = new Set<string>([effective.id])
    for (let hop = 0; hop < 32; hop += 1) {
      if (effective.status !== 'completed' || effective.nativeOutcome !== 'completed') break
      const nextResumeId = this.core.conversations
        .listDelegationsForParentRun(effective.id)
        .find((entry) => Boolean(entry.resumeLeadRunId))?.resumeLeadRunId
      if (!nextResumeId || visited.has(nextResumeId)) break
      const nextLead = this.core.conversations.findRun(nextResumeId)
      if (!nextLead || nextLead.sessionId !== effective.sessionId) break
      visited.add(nextLead.id)
      effective = nextLead
    }
    return effective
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
      pending.push(...this.core.executor.finalizingPromisesForCheckout(matchesCheckout))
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
}
