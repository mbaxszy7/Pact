import type { AgentAdapter, ExpectedBackgroundHandoff } from '@pact/agent-runtime'
import type {
  AgentRun,
  AgentSpeed,
  BackgroundStopTarget,
  ConversationPatch,
  NativeAgentContext,
  RuntimeAgentId,
  SessionActivity,
  SessionCatalogPushEvent,
  SessionIssues,
  SessionPermissionMode,
  SessionStatus,
} from '@pact/contracts'

import { AGENTS, LEAD_ROLE_ID, resolveActiveRoles } from '@pact/contracts'
import { projectSessionIssues } from '@pact/persistence'

import type { ConversationRuntimeCore } from './conversation-runtime-core'

import { canonicalizePathSync, pathsOverlap } from '../session-workspace/session-workspace-root'
import { isCodexArchivedSessionRejection } from './agent-execution-error'
import { resolveClaudeInChromeLaunch } from './claude/chrome-default'
import {
  isWindowsCodexSandboxPolicyMessage,
  WINDOWS_CODEX_SANDBOX_POLICY_FAILURE_MESSAGE,
} from './codex/types'
import {
  MAX_AGENT_OPERATIONS,
  MAX_BACKGROUND_READ_ONLY_OPERATIONS,
  resolveSessionRoleConfig,
  type AdmissionClass,
  type NativeObservation,
} from './conversation-types'
import { safeNativePermissionText } from './native-permission-wait'
import { presentSessionIssues } from './session-issues'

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

function isLiveBackgroundObservation(owner: NativeObservation | undefined, runId: string): boolean {
  return Boolean(
    owner &&
    (owner.adapter.hasLiveBackgroundWork
      ? owner.adapter.hasLiveBackgroundWork(runId)
      : owner.adapter.hasActiveBackgroundWork?.(runId)),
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

  constructor(private readonly core: ConversationRuntimeCore) {}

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
  ): Promise<'confirmed' | 'unconfirmed' | 'not_applicable'> {
    if (agentId !== 'claude' || isolated || !this.activeBackgroundOwner(sessionId)) {
      return 'not_applicable'
    }
    const session = this.core.sessions.find(sessionId)
    const project = session ? this.core.projects.find(session.projectId) : undefined
    if (!session || !project || session.status === 'archived') return 'not_applicable'
    const cwd = this.core.resolveSessionWorkspaceRoot(session, project).effectiveCwd
    const resolution = await resolveClaudeInChromeLaunch({ allowChrome: true, cwd })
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

  hasSessionOperation(
    sessionId: string,
    includeBackground = false,
    ignoreFork?: object,
    allowUnresolvedArchive = false,
    ignoreWorkspaceSwitch = false,
    forNativeRecoveryRunId?: string,
  ): boolean {
    return (
      (!ignoreWorkspaceSwitch &&
        Boolean(this.core.sessionWorktrees?.isSessionWorkspaceBusy(sessionId))) ||
      this.core.conversations.archives.blocksSession(sessionId, allowUnresolvedArchive) ||
      [...this.core.nativeForks.values()].some(
        (owner) =>
          owner !== ignoreFork &&
          (owner.sessionId === sessionId || owner.sourceSessionId === sessionId),
      ) ||
      this.core.activeExecutions.has(sessionId) ||
      Boolean(this.optionalSendAndSteer?.hasDirectFanout(sessionId)) ||
      this.core.preparingContinuations.has(sessionId) ||
      this.hasWorkspaceFinalizationBarrier(sessionId) ||
      Boolean(
        allowUnresolvedArchive
          ? this.delegations?.isAdvancingOrPreparing(sessionId)
          : this.delegations?.hasPendingDelegation(sessionId, forNativeRecoveryRunId),
      ) ||
      this.core.routingOpenInputs.has(sessionId) ||
      (includeBackground &&
        (Boolean(this.activeBackgroundOwner(sessionId)) ||
          this.hasWorkspaceFinalizationBarrier(sessionId) ||
          [...this.core.adapters.entries()].some(
            ([key, entry]) =>
              key.startsWith(`${sessionId}:`) &&
              Boolean(
                entry.adapter.hasLiveBackgroundWork?.() ??
                entry.adapter.hasActiveBackgroundWork?.(),
              ),
          ))) ||
      [...this.core.preparingSends.values()].some((entry) => entry.input.sessionId === sessionId)
    )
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
      if (!isLiveBackgroundObservation(owner, obsRunId)) continue
      const run = this.core.conversations.findRun(obsRunId)
      if (!run) continue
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

  /**
   * Returns true when an ordinary Send can execute immediately in the SAME live persistent
   * session while keeping existing background tasks running untouched (decoupled background/send).
   */
  /**
   * Resolves the exact live background owner eligible for in-process handoff, or `undefined` when
   * handoff cannot safely accept this Turn. Shared by admission checks and execution dispatch.
   */
  resolveLiveBackgroundHandoff(params: {
    readonly sessionId: string
    readonly targetAgentId: RuntimeAgentId
    readonly targetRoleId: string
    readonly cwd: string
    readonly nativeSessionId?: string | undefined
    readonly model?: string | undefined
    readonly effort?: string | undefined
    readonly permissionMode: SessionPermissionMode
    readonly speed: AgentSpeed
    readonly adapter?: AgentAdapter | undefined
  }): ExpectedBackgroundHandoff | undefined {
    const owners = this.listLiveBackgroundOwners(params.sessionId, {
      includeEndingForeground: true,
    })
    if (owners.length !== 1) return undefined
    const bg = owners[0]!
    const adapter = params.adapter ?? bg.owner.adapter
    if (
      bg.stopping ||
      bg.stopUnconfirmed ||
      !bg.run.executorId ||
      !bg.run.nativeSessionId ||
      bg.run.agentId !== params.targetAgentId ||
      (bg.run.roleId ?? LEAD_ROLE_ID) !== params.targetRoleId ||
      !adapter.canAcceptTurnWithLiveBackground
    ) {
      return undefined
    }
    const accepted = adapter.canAcceptTurnWithLiveBackground({
      sessionId: params.sessionId,
      roleId: params.targetRoleId,
      cwd: params.cwd,
      nativeSessionId: params.nativeSessionId ?? bg.run.nativeSessionId,
      model: params.model,
      effort: params.effort,
      permissionMode: params.permissionMode,
      speed: params.speed,
    })
    if (!accepted) return undefined
    return {
      runId: bg.run.id,
      executorId: bg.run.executorId,
      nativeSessionId: bg.run.nativeSessionId,
      bindingGeneration: bg.run.bindingGeneration ?? 1,
    }
  }

  async canAcceptImmediateSendWithLiveBackgroundFresh(params: {
    readonly sessionId: string
    readonly targetAgentId: RuntimeAgentId
    readonly targetRoleId: string
    readonly hasWorkflowTask: boolean
    readonly hasPactCommand: boolean
    readonly isParallelFanout: boolean
    readonly isCleanBrief: boolean
    readonly isAskOnly: boolean
    readonly isReplyToDecision: boolean
    readonly observedStop: boolean
  }): Promise<boolean> {
    if (
      params.hasWorkflowTask ||
      params.hasPactCommand ||
      params.isParallelFanout ||
      params.isCleanBrief ||
      params.isAskOnly ||
      params.isReplyToDecision ||
      params.observedStop
    ) {
      return false
    }
    const chromeState = await this.refreshClaudeChromeForLiveBackgroundSend(
      params.sessionId,
      params.targetAgentId,
      false,
    )
    if (chromeState === 'unconfirmed') return false
    return this.canAcceptImmediateSendWithLiveBackground(params)
  }

  canAcceptImmediateSendWithLiveBackground(params: {
    readonly sessionId: string
    readonly targetAgentId: RuntimeAgentId
    readonly targetRoleId: string
    readonly hasWorkflowTask: boolean
    readonly hasPactCommand: boolean
    readonly isParallelFanout: boolean
    readonly isCleanBrief: boolean
    readonly isAskOnly: boolean
    readonly isReplyToDecision: boolean
    readonly observedStop: boolean
  }): boolean {
    if (
      params.hasWorkflowTask ||
      params.hasPactCommand ||
      params.isParallelFanout ||
      params.isCleanBrief ||
      params.isAskOnly ||
      params.isReplyToDecision ||
      params.observedStop
    ) {
      return false
    }
    if (this.core.activeExecutions.has(params.sessionId)) return false
    if (this.hasSessionOperation(params.sessionId, false, undefined, true)) return false
    const session = this.core.sessions.find(params.sessionId)
    const project = session ? this.core.projects.find(session.projectId) : undefined
    if (!session || !project || session.status === 'archived') return false
    const roleConfig = resolveSessionRoleConfig(
      session.settings,
      params.targetAgentId,
      params.targetRoleId,
      { allowLegacyFallback: true },
    )
    if (roleConfig.roleId !== LEAD_ROLE_ID && roleConfig.roleCapability === 'read_only') {
      return false
    }
    const effectiveCwd = this.core.resolveSessionWorkspaceRoot(session, project).effectiveCwd
    const nativeContext = this.core.conversations.nativeContext(
      params.sessionId,
      params.targetAgentId,
      roleConfig.roleId,
    )
    return Boolean(
      this.resolveLiveBackgroundHandoff({
        sessionId: params.sessionId,
        targetAgentId: params.targetAgentId,
        targetRoleId: roleConfig.roleId,
        cwd: effectiveCwd,
        nativeSessionId: nativeContext?.nativeSessionId,
        model: roleConfig.model ?? undefined,
        effort: roleConfig.effort ?? undefined,
        permissionMode:
          session.parentSessionId && roleConfig.roleCapability === 'read_only'
            ? 'ask'
            : roleConfig.permissionMode,
        speed: roleConfig.speed,
      }),
    )
  }

  private canProjectImmediateSendWithLiveBackground(sessionId: string): boolean {
    const session = this.core.sessions.find(sessionId)
    if (!session) return false
    const activeTask = this.core.conversations.collaboration(sessionId)
    const hasActiveWorkflow = Boolean(activeTask && activeTask.status !== 'complete')
    return this.canAcceptImmediateSendWithLiveBackground({
      sessionId,
      targetAgentId: session.settings.lead.agentId,
      targetRoleId: LEAD_ROLE_ID,
      hasWorkflowTask: hasActiveWorkflow,
      hasPactCommand: false,
      isParallelFanout: false,
      isCleanBrief: false,
      isAskOnly: false,
      isReplyToDecision: false,
      observedStop: false,
    })
  }

  /**
   * Shared validator for composite "Stop background & send now" used both BEFORE calling
   * `stopBackgroundWork` and again during `dispatchReceivedInput`. Accepts either an exact
   * match on the effective queued anchor OR a sibling Run in the same parallel fan-out batch
   * when the original anchor already settled cleanly.
   */
  queuedStopTargetMatchesAnchor(
    sessionId: string,
    effectiveAnchor: AgentRun,
    target: BackgroundStopTarget,
  ): boolean {
    if (
      target.runId === effectiveAnchor.id &&
      (effectiveAnchor.bindingGeneration ?? 1) === target.bindingGeneration &&
      effectiveAnchor.nativeSessionId === target.nativeSessionId &&
      effectiveAnchor.executorId === target.executorId
    ) {
      return true
    }
    if (!effectiveAnchor.fanoutBatchId) return false
    const targetRun = this.core.conversations.findRun(target.runId)
    return Boolean(
      targetRun &&
      targetRun.sessionId === sessionId &&
      targetRun.fanoutBatchId === effectiveAnchor.fanoutBatchId &&
      (targetRun.bindingGeneration ?? 1) === target.bindingGeneration &&
      targetRun.nativeSessionId === target.nativeSessionId &&
      targetRun.executorId === target.executorId &&
      effectiveAnchor.status === 'completed' &&
      (effectiveAnchor.nativeEffectsState === 'settled' ||
        effectiveAnchor.nativeEffectsState === 'not_dispatched'),
    )
  }

  /**
   * Dispatch-time settlement verifier for a composite Stop-and-Send target: requires BOTH
   * identity match with `effectiveAnchor` AND confirmed settlement of the actual stopped `targetRun`.
   */
  classifyQueuedStopTargetForDispatch(
    sessionId: string,
    effectiveAnchor: AgentRun,
    target: BackgroundStopTarget,
  ): 'mismatch' | 'pending' | 'unknown' | 'settled' {
    if (!this.queuedStopTargetMatchesAnchor(sessionId, effectiveAnchor, target)) {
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

  /** True when a persistent binding (optionally scoped to targetRoleId) still has unsettled work. */
  hasUnknownBackgroundForAutomaticWrite(sessionId: string, targetRoleId?: string): boolean {
    return this.core.conversations.hasUnsettledPersistentBindingWork(sessionId, targetRoleId)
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
    if (
      this.activeBackgroundOwner(sessionId, options) ||
      this.hasWorkspaceFinalizationBarrier(sessionId, ignoreBatch)
    ) {
      return true
    }
    const activeRunIds = new Set(activeExecutions.map((entry) => entry.run.id))
    const contexts = this.core.conversations.nativeContexts(sessionId)
    const isLiveForRun = (runId: string): boolean => {
      const owner = this.core.nativeObservations.get(runId)
      if (!owner) return false
      return Boolean(
        owner.adapter.hasLiveBackgroundWork
          ? owner.adapter.hasLiveBackgroundWork(runId)
          : owner.adapter.hasActiveBackgroundWork?.(runId),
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
        ['not_sent', 'rejected'].includes(latest.dispatchPhase ?? '') &&
        (latest.nativeEffectsState === 'pending' || isLiveForRun(latest.id))
      ) {
        return true
      }
      const run = binding.lastRunId && this.core.conversations.findRun(binding.lastRunId)
      if (!run || !this.isCurrentBackground(run)) return false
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
    const live = owner
      ? Boolean(
          owner.adapter.hasLiveBackgroundWork
            ? owner.adapter.hasLiveBackgroundWork(run.id)
            : owner.adapter.hasActiveBackgroundWork?.(run.id),
        )
      : false
    return live &&
      this.isCurrentBackground(run) &&
      this.core.conversations.ownsBackgroundControl(run.id)
      ? owner
      : undefined
  }

  forkBlocked(sessionId: string): boolean {
    return (
      Boolean(this.core.sessions.find(sessionId)?.worktree) ||
      this.hasSessionOperation(sessionId, true) ||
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
  ): SessionIssues {
    if (this.core.conversations.forkOperation(sessionId)?.ready === false) {
      return { sessionId, inputGate: 'read_only', agents: [] }
    }
    if (
      [...this.core.nativeForks.values()].some(
        (owner) => owner.sourceSessionId === sessionId && owner.sessionId !== sessionId,
      )
    ) {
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
            if (!this.canProjectImmediateSendWithLiveBackground(sessionId)) {
              issue.reason =
                'Results will summarize when done; new messages will queue until it finishes.'
              issue.reasonKey = 'conversation.background.strip_hint_queued'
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
          work !== 'stoppable' && activeOwner.adapter.stopBackgroundWork
            ? 'The provider has not exposed a Stop target for this work.'
            : activeQueuedHint
              ? 'Results will summarize when done; new messages will queue until it finishes.'
              : '',
        ...(work !== 'stoppable' && !activeOwner.backgroundStop
          ? { reasonKey: 'conversation.issue.background_working_unstoppable.reason' }
          : activeQueuedHint
            ? { reasonKey: 'conversation.background.strip_hint_queued' }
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
    return projection
  }

  /**
   * Walks completed delegation-resume Lead hops from `anchorRun` (bounded to 32 hops)
   * so queued Stop/dispatch checks evaluate the actual active Lead continuation cursor.
   */
  resolveEffectiveAnchorRun(anchorRun: AgentRun, isWorkflowTask: boolean): AgentRun {
    let effective = anchorRun
    if (
      isWorkflowTask ||
      effective.status !== 'completed' ||
      effective.nativeOutcome !== 'completed' ||
      this.core.conversations.hasCompleteResponse(effective.id) ||
      this.core.conversations.hasCompleteBackgroundReport(effective.id)
    ) {
      return effective
    }
    let cursorRunId = effective.id
    for (let hop = 0; hop < 32; hop += 1) {
      const delegation = this.core.conversations.listDelegationsForParentRun(cursorRunId)[0]
      if (!delegation?.resumeLeadRunId) break
      const nextLead = this.core.conversations.findRun(delegation.resumeLeadRunId)
      if (!nextLead) break
      effective = nextLead
      cursorRunId = nextLead.id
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
        const executorId = savedRun.executorId ?? owner.adapter.executorId
        if (executorId && owner.adapter.backgroundWork?.(runId, executorId)) continue
        if (
          savedRun.nativeEffectsState === 'unknown' &&
          owner.adapter.hasActiveBackgroundWork?.(runId)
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
