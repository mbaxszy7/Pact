import type {
  AgentAdapter,
  ExpectedBackgroundHandoff,
  LiveBackgroundHandoffProjectionState,
  LiveBackgroundTurn,
} from '@pact/agent-runtime'
import type {
  AgentRun,
  BackgroundStopTarget,
  ConversationSendInput,
  LeadDeliveryState,
  LeadSwitchBlockReason,
  NativeAgentContext,
  RpcResult,
  RuntimeAgentId,
  SessionActivity,
  SessionIssues,
  SessionStatus,
} from '@pact/contracts'

import {
  availableOperationSlots,
  resolveInteractiveLeadState,
  workspaceEffect,
} from '@pact/agent-runtime'
import {
  AGENTS,
  BUILTIN_ADVISOR_ROLE_ID,
  type CollaborationTask,
  type SessionRole,
  activeQueuedStopTarget,
  buildLeadCompactRosterPrompt,
  canAutoDispatchWhenQueueDisabled,
  collaborationReceivedMetadataSchema,
  delegationPermissionMode,
  isConcurrentReadDelegation,
  isDelegatedReader,
  synthesisParticipant,
  isWorkspaceWriter,
  LEAD_ROLE_ID,
  parseComposerCommandPrefix,
  resolveActiveRoles,
} from '@pact/contracts'

import type { ConversationRuntimeCore } from './conversation-runtime-core'

import { recordDiagnostic } from '../../diagnostics/utility-log'
import { canonicalizePathSync } from '../session-workspace/session-workspace-root'
import { workspaceIdentity, overlaps, rootsOverlap } from '../session-workspace/workspace-identity'
import { admissionActor } from './active-execution-registry'
import { countOperations, independentDiscoveries } from './adapter-capacity'
import { resolveClaudeInChromeLaunch } from './claude/chrome-default'
import {
  isWindowsCodexSandboxPolicyMessage,
  WINDOWS_CODEX_SANDBOX_POLICY_FAILURE_MESSAGE,
} from './codex/types'
import {
  adapterKeyForSlot,
  BACKGROUND_INPUT_REASON,
  resolveSessionRoleConfig,
  type AdmissionClass,
  type NativeObservation,
  type SendOptions,
} from './conversation-types'
import { effectiveRoleInstructions } from './coordinators/role-delegation-prompt'

export interface SessionOperationOptions {
  readonly allowDelegatedReaders?: boolean | undefined
  readonly includeBackground?: boolean
  readonly ignoreFork?: object
  readonly allowUnresolvedArchive?: boolean
  readonly ignoreWorkspaceSwitch?: boolean
  readonly delegationScope?: 'any_pending' | 'in_flight_only'
}

type SendQueueReason =
  | 'write_lease'
  | 'active_execution'
  | 'live_background'
  | 'pending_delegation'
  | 'workflow_running'
  | 'stop_in_progress'
  | 'session_operation'

type SendBlockReason = 'session_unavailable' | 'native_recovery_required'

export type SendAdmission =
  | { readonly kind: 'immediate' }
  | {
      readonly kind: 'handoff'
      readonly target: ExpectedBackgroundHandoff
      readonly successorTurn?: LiveBackgroundTurn | undefined
    }
  | { readonly kind: 'queue'; readonly reason: SendQueueReason }
  | { readonly kind: 'blocked'; readonly reason: SendBlockReason }

interface BackgroundSendProjection {
  readonly state: LiveBackgroundHandoffProjectionState
  readonly writableClaudeHandoff?: boolean
}

interface LiveSendTarget {
  readonly allowSuccessor?: boolean | undefined
  readonly sessionId: string
  readonly targetAgentId: RuntimeAgentId
  readonly targetRoleId: string | undefined
  readonly allowSupersedeUnstartedWrite?: boolean | undefined
}

interface PreparedSendTarget extends LiveSendTarget {
  readonly targetRoleId: string
  readonly controller: AbortController
  readonly adapter: AgentAdapter | undefined
  readonly cwd: string
}

function isTemporaryReader(run: AgentRun): boolean {
  return (
    isDelegatedReader(run) ||
    Boolean(
      run.delegationId &&
      run.roleId === LEAD_ROLE_ID &&
      run.rolePersistence === 'ephemeral_cold' &&
      run.turnWriteAccess === 'read_only' &&
      !run.collaboration,
    )
  )
}

function handoffTarget(run: AgentRun): ExpectedBackgroundHandoff | undefined {
  if (!run.executorId || !run.nativeSessionId) return undefined
  return {
    runId: run.id,
    executorId: run.executorId,
    nativeSessionId: run.nativeSessionId,
    bindingGeneration: run.bindingGeneration ?? 1,
  }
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

type DelegationBackgroundAdmission =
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
 * background-work blocking and quit-sealing.
 *
 * Shared directly by `send`, `sessionIssues`, `actOnCollaboration`,
 * `forkSession`, `archive`, and `quit` so predicates never drift across callers.
 */
export class ConversationAdmissionGate {
  private readonly sandboxPolicyFailedBatches = new Map<string, string>()
  constructor(private readonly core: ConversationRuntimeCore) {}

  dispose(): void {
    this.sandboxPolicyFailedBatches.clear()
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
      this.core.conversations.hasCommittedStop(runId)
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

  hasBusyNativeContext(sessionId: string, ordinaryLead = false): boolean {
    return this.core.conversations
      .nativeContexts(sessionId)
      .some(
        ({ continuationState, roleId }) =>
          (continuationState === 'responding' || continuationState === 'waiting_user') &&
          !(ordinaryLead && roleId !== LEAD_ROLE_ID && this.core.writes.canCoordinate(sessionId)),
      )
  }

  operationCount() {
    return countOperations(this.core)
  }
  backgroundOperationCount(): number {
    let count = (this.core.triage?.size ?? 0) + independentDiscoveries(this.core)
    for (const execution of this.core.activeExecutions.values()) {
      if (execution.background ?? Boolean(execution.run.delegationId)) {
        count += 1
      }
    }
    count += this.delegations?.backgroundPreparationCount() ?? 0
    for (const owner of this.core.nativeChecks.values()) {
      if (owner.silent) {
        count += 1
      }
    }
    return count
  }

  // Automatic work shares one ceiling across specialist, resume and silent check preparation.
  availableSlots(admissionClass: AdmissionClass = 'foreground', sessionId?: string): number {
    return availableOperationSlots(
      admissionClass,
      this.operationCount(),
      admissionClass === 'background' ? this.backgroundOperationCount() : 0,
      sessionId
        ? {
            total: countOperations(this.core, sessionId),
            leadActive: !!this.core.activeExecutions.getActiveLead(sessionId),
          }
        : undefined,
    )
  }

  private readerAuditsOnly(sessionId: string) {
    const audits = this.optionalExecutor
      ?.finalizingAuditSnapshots()
      .filter((item) => item.sessionId === sessionId)
    return (
      !!audits?.length &&
      audits.every((item) => {
        const run = this.core.conversations.findRun(item.runId)
        return !!run && isDelegatedReader(run) && !run.collaboration
      })
    )
  }
  initialFinalizer(sessionId: string) {
    if (this.readerAuditsOnly(sessionId)) return undefined
    return this.core.executor.finalizingWorkspaceRunForSession(sessionId)
  }
  hasWorkspaceFinalizationBarrier(
    sessionId: string,
    ignoreFanoutBatchId?: string | null,
    allowReaderAudit = false,
  ): boolean {
    return (
      (!(allowReaderAudit && this.readerAuditsOnly(sessionId)) &&
        Boolean(
          this.optionalExecutor?.isSessionFinalizingWorkspaceChanges(
            sessionId,
            ignoreFanoutBatchId,
          ),
        )) ||
      Boolean(this.optionalExecutor?.hasFailedWorkspaceFinalization(sessionId))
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
    resendFreshFromRunId?: string,
  ): { readonly supersedesUnstartedWrite: boolean; readonly waitingForWork: boolean } {
    const supersedesUnstartedWrite =
      !resendFreshFromRunId && this.canSupersedeUnstartedWrite({ ...input, content })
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

  backgroundBlocksForeground(run?: AgentRun) {
    return Boolean(run && !this.liveReaderIds(run.sessionId).includes(run.id))
  }

  hasForegroundStop(sessionId: string) {
    return this.core.activeExecutions
      .forSession(sessionId)
      .some((entry) => entry.stopRequested && !isDelegatedReader(entry.run))
  }

  maySendBesideReaders(sessionId: string): boolean {
    if (this.delegations?.isAdvancingSession(sessionId)) return false
    const active = this.core.activeExecutions.forSession(sessionId)
    const state = resolveInteractiveLeadState(active.map((entry) => entry.run))
    if (
      active.length &&
      (!state.onlyDelegatedReaders || active.some((entry) => entry.run.status === 'recovering'))
    )
      return false
    const task = this.core.conversations.collaboration(sessionId)
    if (task && task.status !== 'complete') return false
    const tasks = this.core.conversations.tasks
    // Stop commits cancellation before the execution finishes draining.
    return (
      (state.onlyDelegatedReaders || tasks.hasReaders(sessionId)) &&
      !tasks.blocksReaderOverlap(sessionId)
    )
  }

  private sessionOperationReason(
    sessionId: string,
    {
      allowDelegatedReaders = false,
      allowSupersedeUnstartedWrite = false,
      includeBackground = false,
      ignoreFork,
      allowUnresolvedArchive = false,
      ignoreWorkspaceSwitch = false,
      delegationScope = 'any_pending',
    }: SessionOperationOptions & { readonly allowSupersedeUnstartedWrite?: boolean | undefined },
    ownPreparation?: AbortController,
  ): SendQueueReason | undefined {
    const coordinating = allowDelegatedReaders && this.core.writes.canCoordinate(sessionId)
    const readers = allowDelegatedReaders && (this.maySendBesideReaders(sessionId) || coordinating)
    if (!readers && this.core.activeExecutions.hasAnyExecution(sessionId)) return 'active_execution'
    if (
      (!ignoreWorkspaceSwitch &&
        this.core.sessionWorktrees?.isSessionWorkspaceBusy(sessionId, undefined, coordinating)) ||
      this.core.conversations.archives.blocksSession(sessionId, allowUnresolvedArchive) ||
      [...this.core.nativeForks.values()].some(
        (owner) =>
          owner !== ignoreFork &&
          (owner.sessionId === sessionId || owner.sourceSessionId === sessionId),
      ) ||
      this.optionalSendAndSteer?.hasDirectFanout(sessionId) ||
      this.core.preparingContinuations.has(sessionId) ||
      (!coordinating &&
        this.hasWorkspaceFinalizationBarrier(sessionId, undefined, allowDelegatedReaders)) ||
      this.core.routingOpenInputs.has(sessionId) ||
      [...this.core.preparingSends.values()].some(
        (entry) =>
          entry.input.sessionId === sessionId &&
          (!ownPreparation || entry.controller !== ownPreparation),
      )
    )
      return 'session_operation'
    if (
      delegationScope !== 'in_flight_only' &&
      allowDelegatedReaders &&
      this.core.conversations.tasks.hasNonReaderPending(sessionId, !allowSupersedeUnstartedWrite)
    )
      return 'pending_delegation'
    if (
      !readers &&
      (delegationScope === 'in_flight_only'
        ? this.delegations?.isAdvancingOrPreparing(sessionId)
        : this.delegations?.hasPendingDelegation(sessionId)) &&
      !(
        allowDelegatedReaders &&
        !this.core.conversations.tasks.hasParkedQuestion(sessionId) &&
        (this.core.conversations.triage?.ready(sessionId) ||
          this.core.conversations.tasks.hasReadySingleReader(sessionId))
      )
    )
      return 'pending_delegation'
    if (includeBackground && readers) {
      const liveReaderIds = this.liveReaderIds(sessionId)
      if (liveReaderIds.length && !this.backgroundBlockedExcept(sessionId, { liveReaderIds }))
        return undefined
    }
    if (
      includeBackground &&
      (this.activeBackgroundOwner(sessionId) ||
        [...this.core.adapters.entries()].some(
          ([key, entry]) =>
            key.startsWith(`${sessionId}:`) &&
            !this.core.triage.owns(entry.adapter) &&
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

  // Keep Stop attached to the exact predecessor while its successor prepares handoff.
  isPreparingHandoff(run: AgentRun): boolean {
    const nextId = this.core.nativeObservations.get(run.id)?.handoffToRunId
    if (!nextId || this.core.activeExecutions.getActiveLead(run.sessionId)?.run.id !== nextId)
      return false
    const from = handoffTarget(run)
    return (
      !!from &&
      this.core.conversations.writes.isPreparingClaudeHandoff(run.sessionId, from, nextId, false)
    )
  }

  isCurrentBackground(run: AgentRun): boolean {
    return (
      (run.dispatchPhase === 'ended' ||
        (run.dispatchPhase === 'rejected' && run.nativeEffectsReason === 'background_inherited')) &&
      ['pending', 'unknown'].includes(run.nativeEffectsState ?? '') &&
      (this.core.conversations.isCurrentBackgroundCursor(run.id) || this.isPreparingHandoff(run))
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
      if (ignoreBatch && run.fanoutBatchId === ignoreBatch && run.nativeEffectsState === 'pending')
        continue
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
    const owners = this.listLiveBackgroundOwners(sessionId, options)
    // Prefer the persistent Lead as the queue anchor. Handoff admission below
    // still requires unique native ownership and the current binding.
    return (
      owners.find(
        ({ run }) =>
          (run.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID && run.rolePersistence !== 'ephemeral_cold',
      ) ?? owners[0]
    )
  }

  pendingClaudeLeadBackground(sessionId: string) {
    const live = this.activeBackgroundOwner(sessionId, { includeEndingForeground: true })
    if (
      !live ||
      live.run.agentId !== 'claude' ||
      live.stopping ||
      live.stopUnconfirmed ||
      live.work !== 'stoppable'
    )
      return undefined
    const target = handoffTarget(live.run)
    return target && this.core.conversations.writes.liveClaudeLead(sessionId, target)
      ? live.run
      : undefined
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

  private canSendWithReadyFanout(
    sessionId: string,
    allowSupersedeUnstartedWrite: boolean,
  ): boolean {
    return (
      !this.delegations?.isAdvancingOrPreparing(sessionId) &&
      this.hasReadyFanoutForHandoff(sessionId, allowSupersedeUnstartedWrite)
    )
  }

  // Synthesis checks readiness inside the advance it is about to yield. Only actual sends wait for its release.
  private hasReadyFanoutForHandoff(
    sessionId: string,
    allowSupersedeUnstartedWrite: boolean,
  ): boolean {
    const tasks = this.core.conversations.tasks
    return (
      !tasks.hasParkedQuestion(sessionId) &&
      !tasks.hasBlockingUnstartedWake(sessionId) &&
      !tasks.blocksReaderOverlap(sessionId) &&
      !tasks.hasNonReaderPending(sessionId, !allowSupersedeUnstartedWrite) &&
      Boolean(this.core.conversations.triage?.ready(sessionId))
    )
  }

  resolveImmediateLiveBackgroundHandoff(
    params: LiveSendTarget | PreparedSendTarget,
  ): (ExpectedBackgroundHandoff & { successorTurn?: LiveBackgroundTurn }) | undefined {
    const prepared = 'controller' in params ? params : undefined
    const allowSupersede = Boolean(params.allowSupersedeUnstartedWrite)
    const allowDelegatedReaders =
      params.targetRoleId === LEAD_ROLE_ID &&
      (this.maySendBesideReaders(params.sessionId) ||
        this.canSendWithReadyFanout(params.sessionId, allowSupersede) ||
        (params.targetAgentId === 'claude' && !!this.liveWriterId(params.sessionId)) ||
        this.core.activeExecutions
          .forSession(params.sessionId)
          .some((e) => isDelegatedReader(e.run)) ||
        this.liveReaderIds(params.sessionId).length > 0)
    const reason = this.sessionOperationReason(
      params.sessionId,
      { allowDelegatedReaders, allowSupersedeUnstartedWrite: allowSupersede },
      prepared?.controller,
    )
    if (
      reason &&
      !(
        reason === 'pending_delegation' &&
        params.allowSupersedeUnstartedWrite &&
        !this.core.conversations.tasks.hasBlockingUnstartedWake(params.sessionId) &&
        this.hasOnlySupersedeableUnstartedWrites(params.sessionId)
      )
    )
      return undefined
    return this.resolveHandoffTarget(params)
  }

  private coordinationOwners(sessionId: string) {
    const readers = new Set(this.liveReaderIds(sessionId))
    return this.listLiveBackgroundOwners(sessionId, { includeEndingForeground: true }).filter(
      ({ run }) => !readers.has(run.id),
    )
  }
  private buildHandoffCandidate(
    params: LiveSendTarget | PreparedSendTarget,
    authorizationParent?: AgentRun,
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
    )
    if (role.roleId !== LEAD_ROLE_ID && role.roleCapability === 'read_only') return undefined
    const owners = this.coordinationOwners(params.sessionId)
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
      binding.executorId !== run.executorId ||
      (binding.bindingGeneration ?? 1) !== (run.bindingGeneration ?? 1) ||
      this.isBindingContinuationBlockingSend(binding) ||
      (prepared && prepared.adapter !== owner.adapter)
    )
      return undefined
    const cwd = this.core.resolveSessionWorkspaceRoot(session, project).effectiveCwd
    if (prepared && prepared.cwd !== cwd) return undefined
    const target = handoffTarget(run)!
    const capability =
      authorizationParent?.roleCapability === 'read_only' ? 'read_only' : role.roleCapability
    const side = Boolean(session.parentSessionId)
    const mainLead = !side && role.roleId === LEAD_ROLE_ID
    const access =
      mainLead &&
      capability === 'write' &&
      run.agentId === 'claude' &&
      owner.adapter.canAcceptTurnWithLiveBackground &&
      owner.adapter.backgroundWriteCapable
        ? this.core.writes.leadHandoffAccess(session.id, target, cwd)
        : undefined
    if (access?.kind === 'deferred') return undefined
    const readOnly = access
      ? Boolean(authorizationParent) || access.kind === 'coordinate_read_only'
      : run.turnWriteAccess === 'read_only' ||
        capability === 'read_only' ||
        authorizationParent?.turnWriteAccess === 'read_only' ||
        (side && this.core.writes.sessionWriteBlocked(session.id))
    return {
      owner,
      run,
      turn: {
        ...target,
        // Ordinary sends freeze the input batch. Resume grants the same root batch.
        hasSourceReader: true,
        requestSessionTitle:
          (session.titleSource === 'placeholder' || session.titleSource === 'local') &&
          !this.core.conversations.forkOperation(session.id),
        roleCapability: capability,
        taskControls: !authorizationParent && mainLead,
        codeTrail: !authorizationParent && mainLead,
        skillProposals: Boolean(
          !authorizationParent &&
          mainLead &&
          !readOnly &&
          capability === 'write' &&
          this.core.pactSkills,
        ),
        requireBlockingReadOnlyHook: readOnly && mainLead && capability === 'write',
        turnWriteAccess: readOnly ? 'read_only' : 'write',
        roleInstructions:
          effectiveRoleInstructions(
            role.instructions,
            capability === 'read_only' && !side,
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
        model: role.model ?? undefined,
        effort: role.effort ?? undefined,
        permissionMode: authorizationParent
          ? delegationPermissionMode(role.permissionMode, authorizationParent.permissionMode)
          : role.permissionMode,
        speed: role.speed,
      },
    }
  }

  private resolveHandoffTarget(
    params: LiveSendTarget | PreparedSendTarget,
    authorizationParent?: AgentRun,
  ): (ExpectedBackgroundHandoff & { successorTurn?: LiveBackgroundTurn }) | undefined {
    const candidate = this.buildHandoffCandidate(params, authorizationParent)
    if (!candidate) return undefined
    const target = handoffTarget(candidate.run)!
    if (candidate.owner.adapter.canAcceptTurnWithLiveBackground?.(candidate.turn)) return target
    if (
      params.allowSuccessor &&
      !authorizationParent &&
      this.canSubmitSuccessor(candidate.run, candidate.owner, candidate.turn)
    )
      return { ...target, successorTurn: candidate.turn }
    return undefined
  }

  private canSubmitSuccessor(run: AgentRun, owner: NativeObservation, turn: LiveBackgroundTurn) {
    const session = this.core.sessions.find(run.sessionId)
    return (
      !!session &&
      !session.parentSessionId &&
      !run.delegationId &&
      !run.collaboration &&
      !run.forkSourceRunId &&
      run.agentId === 'claude' &&
      run.roleId === LEAD_ROLE_ID &&
      ((run.runPurpose ?? 'ordinary') === 'ordinary' ||
        run.runPurpose === 'delegation_synthesis') &&
      run.rolePersistence === 'persistent' &&
      run.status === 'completed' &&
      run.dispatchPhase === 'ended' &&
      run.nativeEffectsState === 'pending' &&
      !this.hasWorkspaceFinalizationBarrier(run.sessionId) &&
      !this.core.conversations.tasks.hasBlockingUnstartedWake(run.sessionId) &&
      owner.adapter.canAcceptPostTerminalSuccessor?.(turn) === true
    )
  }

  projectBackgroundSend(
    sessionId: string,
    allowSupersedeUnstartedWrite = true,
  ): BackgroundSendProjection {
    const session = this.core.sessions.find(sessionId)
    if (
      session &&
      ((session.settings.lead.agentId === 'codex' && this.core.writes.canCoordinate(sessionId)) ||
        (this.liveReaderIds(sessionId).length && this.maySendBesideReaders(sessionId)))
    ) {
      const admission = this.resolveSendAdmission(sessionId, { allowDelegatedReaders: true })
      if (admission.kind === 'immediate') return { state: 'available' }
      if (
        session.settings.lead.agentId !== 'claude' ||
        !this.pendingClaudeLeadBackground(sessionId)
      )
        return { state: 'unavailable' }
    }
    if (this.core.conversations.tasks.blocksReaderOverlap(sessionId))
      return { state: 'unavailable' }
    const opReason = this.sessionOperationReason(sessionId, {
      allowDelegatedReaders:
        this.maySendBesideReaders(sessionId) ||
        this.canSendWithReadyFanout(sessionId, allowSupersedeUnstartedWrite) ||
        (session?.settings.lead.agentId === 'claude' && !!this.liveWriterId(sessionId)) ||
        this.liveReaderIds(sessionId).length > 0,
      allowSupersedeUnstartedWrite,
    })
    if (
      !session ||
      (opReason &&
        !(
          opReason === 'pending_delegation' &&
          allowSupersedeUnstartedWrite &&
          !this.core.conversations.tasks.hasBlockingUnstartedWake(sessionId) &&
          this.hasOnlySupersedeableUnstartedWrites(sessionId)
        )) ||
      this.sendBlock(sessionId, 'live_background_queue')
    ) {
      return { state: 'unavailable' }
    }
    const candidate = this.buildHandoffCandidate({
      sessionId,
      targetAgentId: session.settings.lead.agentId,
      targetRoleId: LEAD_ROLE_ID,
    })
    if (!candidate) return { state: 'unavailable' }
    const { owner, turn } = candidate
    return {
      state:
        owner.adapter.canAcceptTurnWithLiveBackground?.(turn) ||
        (this.canSubmitSuccessor(candidate.run, owner, turn) &&
          this.core.conversations.queueState(sessionId).enabled)
          ? 'available'
          : (owner.adapter.projectTurnWithLiveBackground?.(turn) ?? 'unavailable'),
      writableClaudeHandoff:
        session.settings.lead.agentId === 'claude' && turn.turnWriteAccess === 'write',
    }
  }

  projectImmediateSendWithLiveBackground(sessionId: string): LiveBackgroundHandoffProjectionState {
    // A bare handoff probe has no superseding user instruction.
    return this.projectBackgroundSend(sessionId, false).state
  }

  canProjectImmediateSendWithLiveBackground(sessionId: string): boolean {
    return this.projectImmediateSendWithLiveBackground(sessionId) !== 'unavailable'
  }

  projectLeadDelivery(
    sessionId: string,
    projection: Pick<SessionIssues, 'inputGate' | 'agents'>,
    backgroundSend?: BackgroundSendProjection,
  ): LeadDeliveryState {
    const { inputGate, agents } = projection
    if (
      inputGate !== 'open' ||
      this.hasForegroundStop(sessionId) ||
      agents.some((issue) => issue.phase === 'background_stopping') ||
      this.listLiveBackgroundOwners(sessionId, { includeEndingForeground: true }).some(
        (owner) => owner.stopping || owner.stopUnconfirmed,
      )
    )
      return 'blocked'
    if (
      agents.some(
        ({ phase }) =>
          phase === 'checking' || phase === 'background_check' || phase === 'background_checking',
      )
    )
      return 'checking'
    const admission = this.resolveSendAdmission(sessionId, {
      allowDelegatedReaders: true,
      supersedesUnstartedWrite: true,
      liveBackgroundProjection: !!this.activeBackgroundOwner(sessionId, {
        includeEndingForeground: true,
      }),
    })
    if (admission.kind === 'blocked') return 'blocked'
    if (admission.kind === 'queue') {
      if (
        admission.reason !== 'live_background' &&
        !(
          admission.reason === 'pending_delegation' &&
          !this.core.conversations.tasks.hasBlockingUnstartedWake(sessionId) &&
          this.hasOnlySupersedeableUnstartedWrites(sessionId) &&
          this.hasBlockingBackgroundWork(sessionId, {
            allowDelegatedReaders: true,
            liveReaderIds: this.liveReaderIds(sessionId),
          })
        )
      )
        return 'queue'
      const send = backgroundSend ?? this.projectBackgroundSend(sessionId)
      if (send.state === 'unavailable') return 'queue'
      if (send.writableClaudeHandoff) return 'immediate'
    }
    return this.core.writes.sessionWriteBlocked(sessionId) ? 'coordinate_read_only' : 'immediate'
  }

  // A finished foreground turn can still own background work. Only ignore
  // the exact, live cold reader, never an unobserved or handed-off process.
  liveReaderIds(sessionId: string) {
    return this.listLiveBackgroundOwners(sessionId, { includeEndingForeground: true })
      .filter(
        ({ run, owner, stopping, stopUnconfirmed }) =>
          !!run.executorId &&
          this.core.adapterOwnsExecutor(owner.adapter, run.executorId) &&
          !stopping &&
          !stopUnconfirmed &&
          isDelegatedReader(run) &&
          workspaceEffect(run) === 'proven_read_only' &&
          run.status === 'completed' &&
          run.dispatchPhase === 'ended' &&
          run.nativeOutcome === 'completed' &&
          run.nativeEffectsState === 'pending' &&
          run.controlDisposition !== 'abandoned',
      )
      .map(({ run }) => run.id)
  }

  sendBlock(
    sessionId: string,
    mode: 'interactive_send' | 'live_background_queue',
    liveReaderIds?: readonly string[],
  ): Extract<SendAdmission, { kind: 'blocked' }> | undefined {
    if (this.core.conversations.archives.blocksSession(sessionId)) {
      return { kind: 'blocked', reason: 'session_unavailable' }
    }
    // An owned cold foreground turn also receives follow-ups through the queue.
    // Once it drains, admission must recheck pending effects before immediate delivery.
    const recoveryMode = this.core.activeExecutions.hasAnyExecution(sessionId)
      ? 'live_background_queue'
      : mode
    if (
      this.core.conversations.nativeRecoveryBlocksInput(sessionId, recoveryMode, { liveReaderIds })
    )
      return { kind: 'blocked', reason: 'native_recovery_required' }
    return undefined
  }

  resolveEnqueueSendAdmission(input: ConversationSendInput, options: SendOptions): SendAdmission {
    return this.resolveSendAdmission(input.sessionId, {
      ...options,
      directWriter: !!options.writerTarget,
      allowSuccessor: !!options.receivedInputId,
      supersedesUnstartedWrite: this.canSupersedeUnstartedWrite(input, options),
    })
  }

  queuedTarget(args: {
    input: ConversationSendInput
    task: CollaborationTask | undefined
    actor: RuntimeAgentId
    leadAgentId: RuntimeAgentId
    roles: readonly SessionRole[]
    explicit: SessionRole | undefined
    advisor: SessionRole | undefined
    plan: boolean
    review: boolean
  }) {
    const { input, task, actor, leadAgentId, roles, explicit, advisor, plan, review } = args
    const replyId =
      input.replyToDecision && this.core.conversations.findRun(input.replyToDecision.runId)?.roleId
    function roleId() {
      if (replyId) return replyId
      if (plan) return LEAD_ROLE_ID
      if (explicit) return explicit.id
      if (review) return advisor?.id ?? BUILTIN_ADVISOR_ROLE_ID
      if (task?.kind === 'review' && !task.lastCodeActor)
        return task.reviewerRoleId ?? BUILTIN_ADVISOR_ROLE_ID
      if (actor === leadAgentId) return LEAD_ROLE_ID
      return undefined
    }
    let id = roleId()
    if (!id) {
      const prior =
        task?.codeRunId && task.lastCodeActor === actor
          ? this.core.conversations.findRun(task.codeRunId)?.roleId
          : undefined
      const eligible = roles.filter((r) => r.agentId === actor)
      id = (
        eligible.find((r) => r.id === prior) ??
        eligible.find((r) => r.id === BUILTIN_ADVISOR_ROLE_ID) ??
        eligible[0]
      )?.id
    }
    return { id, slug: id === LEAD_ROLE_ID ? id : roles.find((r) => r.id === id)?.slug }
  }
  queueAnchor(
    sessionId: string,
    prior: AgentRun | undefined,
    taskRunId?: string,
    ordinaryLead = false,
  ) {
    const active = this.core.activeExecutions.foregroundForSession(sessionId)?.run
    if (
      ordinaryLead &&
      !taskRunId &&
      active &&
      isTemporaryReader(active) &&
      this.core.activeExecutions.forSession(sessionId).every((e) => isTemporaryReader(e.run))
    ) {
      const lead = this.pendingClaudeLeadBackground(sessionId)
      if (lead && (!prior || prior.id === lead.id)) return lead
    }
    return (
      active ??
      prior ??
      this.core.executor.finalizingWorkspaceRunForSession(sessionId) ??
      (taskRunId ? this.core.conversations.findRun(taskRunId) : undefined) ??
      AGENTS.map((agentId) => this.core.conversations.latestAgentRun(sessionId, agentId))
        .filter((run): run is AgentRun => Boolean(run))
        .toSorted((left, right) => right.createdAt.localeCompare(left.createdAt))[0]
    )
  }
  canFallbackQueue(options: SendOptions, decision: Extract<SendAdmission, { kind: 'queue' }>) {
    return (
      (options.expectedBackgroundHandoff ||
        decision.reason === 'write_lease' ||
        (options.allowDelegatedReaders && decision.reason === 'live_background')) &&
      !options.receivedInputId &&
      !options.sourceMessageId &&
      !options.collaborationActionReceiptId &&
      !options.collaboration &&
      !options.originCrossSession &&
      !options.resendFreshFromRunId
    )
  }
  resolveSendAdmission(
    sessionId: string,
    options: {
      readonly directWriter?: boolean
      readonly liveBackgroundProjection?: boolean
      readonly allowDelegatedReaders?: boolean | undefined
      readonly allowSuccessor?: boolean | undefined
      readonly expectedBackgroundHandoff?: ExpectedBackgroundHandoff | undefined
      readonly prepared?: PreparedSendTarget
      readonly supersedesUnstartedWrite?: boolean | undefined
      readonly observedStop?: boolean | undefined
      readonly initial?: {
        readonly workflowRunning: boolean
        readonly observedStop: boolean
        readonly anchorRunId?: string | undefined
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
    const liveReaderIds =
      options.allowDelegatedReaders &&
      !expected &&
      (!prepared || prepared.targetRoleId === LEAD_ROLE_ID)
        ? this.liveReaderIds(sessionId)
        : []
    const blocked = this.sendBlock(
      sessionId,
      expected || initial?.liveBackground || options.liveBackgroundProjection
        ? 'live_background_queue'
        : 'interactive_send',
      liveReaderIds,
    )
    if (blocked) return blocked
    if (initial?.observedStop || observedStop) return { kind: 'queue', reason: 'stop_in_progress' }
    if (initial?.workflowRunning) return { kind: 'queue', reason: 'workflow_running' }
    if (
      options.directWriter &&
      !this.core.activeExecutions.hasAnyExecution(sessionId) &&
      this.core.writes.directBlocked(sessionId)
    )
      return { kind: 'queue', reason: 'write_lease' }
    const coordinating =
      options.allowDelegatedReaders &&
      (!prepared || prepared.targetRoleId === LEAD_ROLE_ID) &&
      this.core.writes.canCoordinate(sessionId)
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
        const live = this.resolveImmediateLiveBackgroundHandoff({
          ...target,
          allowSuccessor: options.allowSuccessor,
        })
        if (live && matchesBackgroundRun(run, live))
          return { kind: 'handoff', target: expected, successorTurn: live.successorTurn }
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

    const allowDelegatedReaders =
      options.allowDelegatedReaders &&
      (!expected || coordinating) &&
      (!prepared || prepared.targetRoleId === LEAD_ROLE_ID)
    const allowSupersedeUnstartedWrite = prepared
      ? this.hasPreparingMainInstruction(sessionId)
      : Boolean(supersedesUnstartedWrite)
    const operation = this.sessionOperationReason(
      sessionId,
      { includeBackground: false, allowDelegatedReaders, allowSupersedeUnstartedWrite },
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
    if (coordinating && !expected) {
      const lead = this.coordinationOwners(sessionId).find(
        ({ run }) => (run.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID,
      )
      if (lead) {
        const targetAgentId = this.core.sessions.find(sessionId)?.settings.lead.agentId
        const candidate =
          targetAgentId &&
          this.buildHandoffCandidate(
            prepared ?? { sessionId, targetAgentId, targetRoleId: LEAD_ROLE_ID },
          )
        if (
          !candidate ||
          candidate.run.id !== lead.run.id ||
          candidate.owner.adapter.canAcceptTurnWithLiveBackground ||
          (targetAgentId === 'codex' &&
            !candidate.owner.adapter.canCoordinateWithLiveBackground?.({
              ...candidate.turn,
              turnWriteAccess: 'read_only',
            }))
        )
          return { kind: 'queue', reason: 'live_background' }
      }
      return { kind: 'immediate' }
    }
    if (
      expected ||
      (initial?.liveBackground && !liveReaderIds.length) ||
      this.backgroundBlockedExcept(sessionId, { allowDelegatedReaders, liveReaderIds })
    ) {
      return { kind: 'queue', reason: 'live_background' }
    }
    return initial?.anchorUnsettled &&
      !(initial.anchorRunId && liveReaderIds.includes(initial.anchorRunId))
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
      this.core.conversations.hasCommittedStop(run.id) ||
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
      this.core.activeExecutions.foregroundForSession(sessionId)?.run.id ??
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
        : reason === 'write_lease' ||
            reason === 'session_operation' ||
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
    // A durable cursor alone cannot establish that the original executor is still live.
    const live = expectedHandoff && this.pendingClaudeLeadBackground(sessionId)
    return (
      this.core.conversations.bindingWriteGate(sessionId, targetRoleId, {
        expectedHandoff:
          live && expectedHandoff && matchesBackgroundRun(live, expectedHandoff)
            ? expectedHandoff
            : undefined,
      }).kind !== 'clear'
    )
  }

  liveWriterId(sessionId: string) {
    const writer = this.core.activeExecutions
      .forSession(sessionId)
      .find((entry) => isWorkspaceWriter(entry.run))
    if (!writer || writer.stopRequested || writer.abortController.signal.aborted) return undefined
    const run = this.core.conversations.findRun(writer.run.id)
    if (
      !run ||
      !['starting', 'running'].includes(run.status) ||
      run.nativeEffectsState === 'unknown' ||
      run.controlDisposition === 'abandoned'
    )
      return undefined
    const observer = this.core.nativeObservations.get(run.id)
    if (
      run.nativeEffectsState === 'pending' &&
      (!observer ||
        observer.adapter !== writer.adapter ||
        observer.observationController.signal.aborted ||
        observer.backgroundStopUnconfirmed)
    )
      return undefined
    const lease = this.core.conversations.writes.owner(run.id)
    return lease?.sessionId === sessionId && !lease.effectRunId ? run.id : undefined
  }
  synthesisPeers(sessionId: string, batchId?: string | null) {
    if (!batchId) return undefined
    const session = this.core.sessions.find(sessionId)
    const task = this.core.conversations.collaboration(sessionId)
    if (!session || session.parentSessionId || (task && task.status !== 'complete'))
      return undefined
    const activeReaderIds: string[] = []
    let liveSynthesisId: string | undefined
    for (const entry of this.core.activeExecutions.forSession(sessionId)) {
      const kind = synthesisParticipant(admissionActor(entry), sessionId, batchId)
      const run = this.core.conversations.findRun(entry.run.id)
      if (
        !kind ||
        !run ||
        this.core.conversations.hasCommittedStop(run.id) ||
        synthesisParticipant(admissionActor({ ...entry, run }), sessionId, batchId) !== kind
      )
        return undefined
      const owner = this.core.nativeObservations.get(run.id)
      if (
        owner?.backgroundStop ||
        owner?.backgroundStopUnconfirmed ||
        owner?.observationController.signal.aborted ||
        (run.nativeEffectsState === 'pending' && (!owner || owner.adapter !== entry.adapter))
      )
        return undefined
      if (kind === 'reader') activeReaderIds.push(run.id)
      else {
        if (liveSynthesisId) return undefined
        liveSynthesisId = run.id
      }
    }
    return { activeReaderIds, liveSynthesisId }
  }
  // A synthesis is never a card member. Check its journaled batch while its
  // execution, checkout finalizer or native observer is still holding the session.
  private hasBatchSynthesisOwner(sessionId: string, batchId: string) {
    const active = this.core.activeExecutions.getActiveLead(sessionId)
    if (active?.synthesisFanoutBatchId === batchId) return true
    const matches = (id: string) => {
      const run = this.core.conversations.findRun(id)
      return (
        run?.sessionId === sessionId &&
        run.runPurpose === 'delegation_synthesis' &&
        run.controlDisposition !== 'abandoned' &&
        this.core.conversations.delegationResumeFacts(id).synthesisFanoutBatchId === batchId
      )
    }
    if (
      this.optionalExecutor
        ?.finalizingAuditSnapshots()
        .some((entry) => entry.sessionId === sessionId && matches(entry.runId))
    )
      return true
    for (const [id, owner] of this.core.nativeObservations)
      if (owner.sessionId === sessionId && matches(id)) return true
    return false
  }
  hasPendingLeadSendReservation(sessionId: string): boolean {
    if (
      this.core.triage.userSending(sessionId) ||
      [...this.core.preparingSends.values()].some(
        ({ input, options, transferredToRun }) =>
          input.sessionId === sessionId &&
          !transferredToRun &&
          options.allowDelegatedReaders &&
          !options.collaboration,
      )
    )
      return true
    const raw = this.core.conversations.receivedCollaborationInput(sessionId)
    if (raw?.queueState !== 'dispatching') return false
    try {
      return Boolean(
        collaborationReceivedMetadataSchema.safeParse(JSON.parse(raw.metadataJson)).data
          ?.claudeSuccessor,
      )
    } catch {
      return false
    }
  }

  private hasAutoDispatchableLiveLeadQueue(
    sessionId: string,
    liveRun: AgentRun,
    fanoutBatchId?: string | null,
  ): boolean {
    if (!fanoutBatchId) return false
    const queue = this.core.conversations.queueState(sessionId)
    if (queue.input?.state !== 'queued') return false
    const raw = this.core.conversations.receivedCollaborationInput(sessionId)
    if (
      raw?.state !== 'accepted' ||
      raw.taskId ||
      raw.actor !== 'claude' ||
      raw.anchorRunId !== liveRun.id
    )
      return false
    try {
      const { inputId, digest } = raw
      const metadata = collaborationReceivedMetadataSchema.safeParse(
        JSON.parse(raw.metadataJson),
      ).data
      if (
        !metadata ||
        (metadata.targetRoleId ?? LEAD_ROLE_ID) !== LEAD_ROLE_ID ||
        metadata.workflowCommand ||
        metadata.originCrossSession ||
        metadata.replyToDecision ||
        metadata.writeLeaseWait ||
        metadata.allowFinalizationWait ||
        metadata.replaceTask ||
        metadata.parallelTargets?.length ||
        metadata.route?.type === 'all' ||
        activeQueuedStopTarget(metadata, inputId, digest)
      )
        return false
      const allowDirect =
        queue.enabled || canAutoDispatchWhenQueueDisabled(metadata, inputId, digest)
      const allowSuccessor =
        queue.enabled ||
        canAutoDispatchWhenQueueDisabled(metadata, inputId, digest, { postTerminalSuccessor: true })
      if (!allowDirect && !allowSuccessor) return false
      // Dispatch waits for synthesis when the anchor has no completed output.
      if (
        !this.hasReadyFanoutForHandoff(sessionId, false) ||
        (!this.core.conversations.hasCompleteResponse(liveRun.id) &&
          !this.core.conversations.hasCompleteBackgroundReport(liveRun.id))
      )
        return false
      const input = this.core.conversations.readReceivedInput(sessionId)
      if (!input || input.state !== 'accepted') return false
      const prefix = parseComposerCommandPrefix(input.content, input.metadata.skills)
      if (prefix.error || prefix.pact || prefix.btw || prefix.roleSlug) return false
      const target = this.resolveHandoffTarget({
        sessionId,
        targetAgentId: 'claude',
        targetRoleId: LEAD_ROLE_ID,
        allowSuccessor,
      })
      return Boolean(
        target &&
        matchesBackgroundRun(liveRun, target) &&
        (target.successorTurn ? allowSuccessor : allowDirect),
      )
    } catch {
      return false
    }
  }

  deferAutoResume(sessionId: string, synthesisFanoutBatchId?: string | null) {
    return (
      this.hasPendingLeadSendReservation(sessionId) ||
      (this.core.activeExecutions.hasAnyExecution(sessionId) &&
        (Boolean(this.core.activeExecutions.getActiveLead(sessionId)) ||
          !this.synthesisPeers(sessionId, synthesisFanoutBatchId)?.activeReaderIds.length)) ||
      this.liveReaderIds(sessionId).length > 0
    )
  }
  delegationBackgroundAdmission(
    row: DelegationTarget,
    phase: 'read' | 'resume' | 'resume_prep' = 'read',
  ): DelegationBackgroundAdmission {
    const { sessionId, parentRunId } = row
    const wait = { kind: 'deferred', reason: 'background_work_active' } as const
    const ignoreFanoutBatchId = phase === 'read' ? row.fanoutBatchId : undefined
    const parent = this.core.conversations.findRun(parentRunId)
    const batchId =
      isConcurrentReadDelegation(row) && !parent?.collaboration ? row.fanoutBatchId : undefined
    const activeLead = this.core.activeExecutions.getActiveLead(sessionId)
    const synthesis = phase === 'read' && activeLead?.run.runPurpose === 'delegation_synthesis'
    const admittedSynthesis = synthesis
      ? this.synthesisPeers(sessionId, batchId)?.liveSynthesisId
      : undefined
    if (synthesis && !admittedSynthesis) return wait
    const writer =
      admittedSynthesis ??
      (phase === 'read' && isConcurrentReadDelegation(row)
        ? this.liveWriterId(sessionId)
        : undefined)
    if (phase !== 'read' && this.deferAutoResume(sessionId, batchId)) return wait
    if (
      row.capability === 'write' &&
      phase === 'read' &&
      parent &&
      this.core.writes.protects(parent)
    )
      return wait
    if (!parent || parent.nativeEffectsState === 'unknown')
      return { kind: 'blocked', reason: 'background_work_unconfirmed' }
    if (phase === 'read' && row.capability === 'write' && parent.nativeEffectsState === 'pending') {
      return this.writeBackgroundBlocked(sessionId, parent.id) ? wait : { kind: 'clear' }
    }
    const pending = parent.nativeEffectsState === 'pending'
    const handedOff =
      parent.nativeEffectsState === 'settled' &&
      parent.nativeEffectsReason === 'background_handed_off'
    if (!pending) {
      // A finalizer can still have a live observer. Its release wakes the scheduler.
      if (
        this.optionalExecutor?.isSessionFinalizingWorkspaceChanges(
          sessionId,
          ignoreFanoutBatchId,
        ) &&
        !this.optionalExecutor.hasFailedWorkspaceFinalization(sessionId)
      )
        return wait
      if (
        (handedOff || phase !== 'read') &&
        (activeLead || this.hasPreparingMainInstruction(sessionId))
      )
        return wait
    }
    const owners =
      pending || handedOff
        ? this.listLiveBackgroundOwners(sessionId, pending ? undefined : { ignoreFanoutBatchId })
        : []
    const live = owners.length === 1 ? owners[0] : undefined
    const background = live && handoffTarget(live.run)
    if (pending) {
      if (
        !live ||
        live.run.id !== parentRunId ||
        parent.agentId !== 'claude' ||
        parent.roleId !== LEAD_ROLE_ID ||
        parent.rolePersistence !== 'persistent' ||
        parent.delegationId ||
        parent.collaboration ||
        parent.forkSourceRunId ||
        parent.sessionId !== sessionId ||
        parent.status !== 'completed' ||
        parent.dispatchPhase !== 'ended' ||
        parent.nativeOutcome !== 'completed' ||
        parent.controlDisposition !== 'retained' ||
        !parent.executorId ||
        !parent.nativeSessionId ||
        !parent.bindingGeneration ||
        !this.core.conversations.ownsBackgroundControl(parentRunId)
      )
        return wait
    } else if (
      !live ||
      !background ||
      !this.core.conversations.ordinaryHandedOffLiveOwner(sessionId, parentRunId, background)
    ) {
      if (
        owners.some(({ run }) => {
          const target = handoffTarget(run)
          return (
            target &&
            this.core.conversations.isDrainingHandedOffSuccessor(sessionId, parentRunId, target)
          )
        })
      )
        return wait
      const liveReaderIds =
        phase === 'read' && row.capability === 'write' ? this.liveReaderIds(sessionId) : []
      if (!this.backgroundBlockedExcept(sessionId, { ignoreFanoutBatchId, liveReaderIds }, writer))
        return { kind: 'clear' }
      if (
        activeLead ||
        this.hasPreparingMainInstruction(sessionId) ||
        (phase === 'read' && batchId && this.hasBatchSynthesisOwner(sessionId, batchId))
      )
        return wait
      const drainingRunIds = this.drainingTransientRunIds(sessionId, ignoreFanoutBatchId)
      if (
        drainingRunIds.length > 0 &&
        !this.backgroundBlockedExcept(
          sessionId,
          { ignoreFanoutBatchId, liveReaderIds, ignoreRunIds: drainingRunIds },
          writer,
        )
      ) {
        return wait
      }
      return { kind: 'blocked', reason: 'background_work_active' }
    }
    const session = this.core.sessions.find(sessionId)
    const task = this.core.conversations.collaboration(sessionId)
    if (
      !background ||
      !isConcurrentReadDelegation(row) ||
      !session ||
      session.parentSessionId ||
      session.settings.lead.agentId !== 'claude' ||
      (task && task.status !== 'complete') ||
      !live.work ||
      live.stopping ||
      live.stopUnconfirmed ||
      this.core.conversations.hasCommittedStop(parentRunId) ||
      (live.run.id !== parentRunId && this.core.conversations.hasCommittedStop(live.run.id)) ||
      this.backgroundBlockedExcept(sessionId, { ignoreFanoutBatchId }, live.run.id)
    )
      return wait
    if (phase !== 'read') {
      if (this.hasAutoDispatchableLiveLeadQueue(sessionId, live.run, row.fanoutBatchId)) {
        this.core.collaboration.wakeSession(sessionId)
        return wait
      }
      if (live.owner.adapter.isBackgroundWakeRunning?.(live.run.id, background.executorId))
        return wait
    }
    if (phase === 'read' || phase === 'resume_prep')
      return { kind: 'concurrent_read', parentRunId, background }
    // The parent caps authority even when a later Lead owns the live binding.
    const resolved = this.resolveHandoffTarget(
      { sessionId, targetAgentId: 'claude', targetRoleId: LEAD_ROLE_ID },
      parent,
    )
    return resolved && matchesBackgroundRun(live.run, resolved)
      ? { kind: 'handoff', target: resolved }
      : wait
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
  writeBackgroundBlocked(sessionId: string, provenReader?: string) {
    return this.backgroundBlockedExcept(
      sessionId,
      { liveReaderIds: this.liveReaderIds(sessionId) },
      provenReader,
    )
  }
  hasBlockingBackgroundWork(
    sessionId: string,
    options?: {
      readonly ignoreFanoutBatchId?: string | null | undefined
      readonly allowDelegatedReaders?: boolean
      readonly liveReaderIds?: readonly string[] | undefined
    },
  ): boolean {
    return this.backgroundBlockedExcept(sessionId, options)
  }

  private drainingTransientRunIds(
    sessionId: string,
    ignoreFanoutBatchId?: string | null,
  ): string[] {
    return this.listLiveBackgroundOwners(sessionId, {
      ignoreFanoutBatchId,
      includeEndingForeground: true,
    })
      .filter(
        ({ run, owner, work, stopping, stopUnconfirmed }) =>
          !!run.executorId &&
          this.core.adapterOwnsExecutor(owner.adapter, run.executorId) &&
          !stopping &&
          !stopUnconfirmed &&
          !work &&
          run.nativeEffectsState === 'pending' &&
          run.dispatchPhase === 'ended' &&
          run.controlDisposition !== 'abandoned' &&
          owner.adapter.isPostTerminalDraining?.(run.id, run.executorId) === true,
      )
      .map(({ run }) => run.id)
  }

  private backgroundBlockedExcept(
    sessionId: string,
    options?: {
      readonly ignoreFanoutBatchId?: string | null | undefined
      readonly allowDelegatedReaders?: boolean | undefined
      readonly liveReaderIds?: readonly string[] | undefined
      readonly ignoreRunIds?: readonly string[] | undefined
    },
    admittedParentId?: string,
  ): boolean {
    const ignoreBatch = options?.ignoreFanoutBatchId ?? null
    const exemptRunIds = new Set([
      ...(options?.liveReaderIds ?? []),
      ...(options?.ignoreRunIds ?? []),
    ])
    const activeExecutions = this.core.activeExecutions.forSession(sessionId)
    if (
      activeExecutions.some(
        (entry) =>
          entry.stopRequested &&
          !(options?.allowDelegatedReaders && isDelegatedReader(entry.run)) &&
          (!ignoreBatch || entry.run.fanoutBatchId !== ignoreBatch),
      )
    ) {
      return true
    }
    if (
      this.listLiveBackgroundOwners(sessionId, {
        ...options,
        includeEndingForeground: true,
      }).some(({ run }) => run.id !== admittedParentId && !exemptRunIds.has(run.id)) ||
      this.hasWorkspaceFinalizationBarrier(sessionId, ignoreBatch, options?.allowDelegatedReaders)
    ) {
      return true
    }
    const activeRunIds = new Set([
      ...activeExecutions.map((entry) => entry.run.id),
      ...exemptRunIds,
    ])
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
      if (
        !run ||
        run.id === admittedParentId ||
        exemptRunIds.has(run.id) ||
        !this.isCurrentBackground(run)
      )
        return false
      if (run.nativeEffectsState === 'pending') return true
      return isLiveForRun(run.id)
    })
    if (hasBlockedContext) return true
    const unsettledCold = this.core.conversations.unsettledColdNativeRun(
      sessionId,
      undefined,
      ignoreBatch,
      [...activeRunIds],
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

  ownedBackground(run: AgentRun): NativeObservation | undefined {
    const owner = this.core.nativeObservations.get(run.id)
    const live = isLiveBackgroundObservation(owner, run.id, run.executorId)
    return live &&
      this.isCurrentBackground(run) &&
      (this.core.conversations.ownsBackgroundControl(run.id) || this.isPreparingHandoff(run))
      ? owner
      : undefined
  }

  private checkingAdapter(key: string) {
    // A run-specific check appends its run ID. A sibling role shares the CLI prefix only.
    return [...this.core.nativeChecks.keys()].some(
      (check) => check === key || check.slice(0, check.lastIndexOf(':')) === key,
    )
  }

  leadCapabilityDowngradeBlocked(sessionId: string): boolean {
    const core = this.core
    if (core.activeExecutions.getActiveLead(sessionId)) return true
    for (const [runId, owner] of core.nativeObservations) {
      if (
        owner.sessionId === sessionId &&
        (core.conversations.findRun(runId)?.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID
      )
        return true
    }
    const lead = core.sessions.find(sessionId)?.settings.lead
    if (!lead) return true
    const key = adapterKeyForSlot(sessionId, lead.agentId)
    return (
      !this.checkingAdapter(key) &&
      Boolean(core.adapters.get(key)?.adapter.hasActiveBackgroundWork?.())
    )
  }

  // Observations own their archiver until archiveTail has physically drained.
  // These fences apply to changes of ownership, independently of Send admission.
  nativeOwnerBlock(sessionId: string, includeChecks = true): LeadSwitchBlockReason | null {
    const core = this.core
    if (core.activeExecutions.hasAnyExecution(sessionId)) return 'active_lead_run'
    if (
      (includeChecks &&
        [...core.nativeChecks.keys()].some((key) => key.startsWith(`${sessionId}:`))) ||
      [...core.nativeObservations.values()].some((owner) => owner.sessionId === sessionId) ||
      [...core.adapters].some(
        ([key, entry]) =>
          entry.sessionId === sessionId &&
          !core.triage.owns(entry.adapter) &&
          (includeChecks || !this.checkingAdapter(key)) &&
          entry.adapter.hasActiveBackgroundWork?.(),
      ) ||
      core.interactions.pendingNativeInteractions(sessionId).length ||
      core.conversations.writes.occupiedSession(sessionId) ||
      this.hasWorkspaceFinalizationBarrier(sessionId)
    )
      return 'pending_permission_or_recovery'
    if (!this.optionalExecutor?.finalizingAuditSnapshots().some((entry) => entry.readOnlyAudit))
      return null
    const session = core.sessions.find(sessionId)
    const project = session && core.projects.find(session.projectId)
    if (
      session &&
      project &&
      this.optionalExecutor.hasOverlappingReadOnlyAudit(
        core.resolveSessionWorkspaceRoot(session, project).effectiveCwd,
      )
    )
      return 'pending_permission_or_recovery'
    return null
  }

  private hasWorkspaceWork(sessionId: string) {
    const changes = this.core.workspaceChanges
    return (
      changes?.hasSessionWork?.(sessionId) ??
      changes?.hasPendingFinalization({ kind: 'session', sessionId })
    )
  }

  roleReplacementBlock(sessionId: string, includeChecks = true): LeadSwitchBlockReason | null {
    if (this.core.triage.hasActive(sessionId)) return 'active_lead_run'
    if (
      this.core.disposed ||
      this.nativeQuitSealed() ||
      this.core.sessionWorktrees?.isSessionWorkspaceBusy(sessionId) ||
      this.hasWorkspaceWork(sessionId) ||
      this.core.forkPreparations.has(sessionId) ||
      [...this.core.nativeForks.values()].some(
        (owner) => owner.sourceSessionId === sessionId || owner.sessionId === sessionId,
      )
    )
      return 'active_native_rebuild'
    return this.nativeOwnerBlock(sessionId, includeChecks)
  }

  hasForkConflict(
    sessionId: string,
    options: SessionOperationOptions & { afterLockedRestore?: boolean },
  ): boolean {
    if (this.hasSessionOperation(sessionId, options)) return true
    if (!options.includeBackground) return false
    // Restore-and-Fork retains its own write reservation through the locked commit.
    return Boolean(
      (!options.afterLockedRestore && this.hasWorkspaceWork(sessionId)) ||
      this.nativeOwnerBlock(sessionId),
    )
  }

  forkBlocked(sessionId: string): boolean {
    return (
      this.core.triage.isWaking(sessionId) ||
      Boolean(this.core.sessions.find(sessionId)?.worktree) ||
      this.hasForkConflict(sessionId, { includeBackground: true }) ||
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
      this.core.triage.activeSessions().some(belongs) ||
      (this.delegations?.activeSessionIds().some(belongs) ?? false) ||
      [...this.core.activeExecutions.values()].some((entry) => belongs(entry.run.sessionId)) ||
      [...this.core.nativeObservations.values()].some((owner) => belongs(owner.sessionId)) ||
      [...this.core.nativeChecks.keys()].some((key) => belongs(key.split(':')[0]!)) ||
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

  hasActiveWriteLeaseInRoot(canonicalRoot: string): boolean {
    const target = workspaceIdentity(canonicalRoot)
    const leases = this.core.conversations.writes.owners(target.canonicalRoot, target.checkoutId)
    return leases.length > 64 || leases.some((owner) => overlaps(owner, target))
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
    if (this.hasActiveWriteLeaseInRoot(targetRoot)) return true
    const sessionOverlapsTarget = (sessionId: string): boolean => {
      const session = this.core.sessions.find(sessionId)
      const project = session ? this.core.projects.find(session.projectId) : undefined
      if (!session || !project) return true
      const effectiveCwd = this.core.resolveSessionWorkspaceRoot(session, project).effectiveCwd
      return rootsOverlap(canonicalizePathSync(effectiveCwd), targetRoot)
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
      this.core.triage.activeSessions().some(sessionOverlapsTarget) ||
      (this.delegations?.activeSessionIds().some(sessionOverlapsTarget) ?? false) ||
      [...this.core.activeExecutions.values()].some((entry) =>
        sessionOverlapsTarget(entry.run.sessionId),
      ) ||
      [...this.core.nativeObservations.values()].some((owner) =>
        sessionOverlapsTarget(owner.sessionId),
      ) ||
      [...this.core.nativeChecks.keys()].some((key) => sessionOverlapsTarget(key.split(':')[0]!)) ||
      [...this.core.forkPreparations.keys()].some(sessionOverlapsTarget) ||
      [...this.core.nativeForks.values()].some(
        (owner) =>
          owner !== ignoredForkOwner &&
          sessionOverlapsTarget(owner.sessionId ?? owner.sourceSessionId),
      ) ||
      [...this.core.adapters.values()].some(
        (entry) =>
          Boolean(entry.adapter.hasActiveBackgroundWork?.()) &&
          (rootsOverlap(canonicalizePathSync(entry.cwd), targetRoot) ||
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
        (owner) => owner.sourceSessionId === sessionId || owner.sessionId === sessionId,
      )
    )
  }

  hasActiveWorkspaceWrites(projectId?: string): boolean {
    const owner = this.core.workspaceChanges ?? this.core.pactSkills?.workspaceChanges
    return owner?.hasActiveWriteOps(projectId) ?? false
  }

  /** Presentation only: use real app-wide owners, never the truncated tray groups. */
  canPresentUpdateNotice(): boolean {
    if (
      this.core.disposed ||
      !this.core.sessions.nativeInitialized() ||
      this.core.nativeQuitPreparation?.sealed ||
      this.core.triage.hasActive() ||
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
      this.core.universalDiscovery ||
      this.core.skillDocumentOwner?.sessionId ||
      this.core.skillProposalRead?.sessionId ||
      this.core.skillDiscoveries.size ||
      this.hasActiveWorkspaceWrites() ||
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
}
