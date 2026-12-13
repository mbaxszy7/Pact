import { lstat } from 'node:fs/promises'

import type {
  AgentRun,
  ConversationPatch,
  RevokeDelegationPolicyInput,
  RoleDelegationRespondInput,
  RpcResult,
  RuntimeAgentId,
} from '@pact/contracts'

import {
  classifySpecialistOutcome,
  DELEGATION_READ_ONLY_AUTO_LIMIT,
  DELEGATION_READ_ONLY_MAX_LIMIT,
  DELEGATION_WRITE_MAX_LIMIT,
  LEAD_ROLE_ID,
  parseSpecialistNeedsLeadTag,
  resolveActiveRoles,
  resolveRoleById,
  stripSpecialistOutcomeTag,
} from '@pact/contracts'
import { RunOperationConflictError } from '@pact/persistence'

import type { ConversationRuntimeCore } from '../conversation-runtime-core'

import { recordDiagnostic } from '../../../diagnostics/utility-log'
import { verifyGitWorktreeRoot } from '../../workspace-changes/git-checkpoint-store'
import { MAX_AGENT_OPERATIONS } from '../conversation-types'
import {
  DelegationBreakerPauseTracker,
  DelegationPrepSlotPool,
  evaluateRetryResumePreflight,
  findHeldFanoutBatchSibling,
  hasOwnFanoutBatchDrainingInCore,
  isConfirmedUnstartedTerminalRun,
  isDelegationBatchBreakerPaused,
  prepareSessionForDelegationSlot,
  reconcileReadOnlyRepoAuditOutcome,
  type PrepSlotHandle,
} from './delegation-prep-slots'
import { setBoundedMapEntry } from './read-only-dirty-check'
import { RoleDelegationExecution } from './role-delegation-execution'

export { categorizeSuggestedPaths, type CategorizedSuggestedPaths } from './role-delegation-prompt'

const DELEGATION_PREP_TIMEOUT_MS = 15_000
const LEAD_RESUME_AUTO_RETRY_DELAY_MS = 2_000
const GIT_CHECK_TIMEOUT_MS = 4_000
const SUMMARY_PREVIEW_CHARS = 240
const DELEGATION_USER_STOP_REASON = Symbol('delegation_user_stop')
const DELEGATION_BREAKER_PAUSE_REASON = Symbol('delegation_breaker_pause')
const DELEGATION_PREP_TIMEOUT_REASON = Symbol('delegation_prep_timeout')

function isUserStopAbort(signal: AbortSignal): boolean {
  return (
    signal.aborted &&
    (signal.reason === DELEGATION_USER_STOP_REASON ||
      signal.reason === DELEGATION_BREAKER_PAUSE_REASON)
  )
}

function isDelegationEntryUnsettled(entry: {
  readonly status: string
  readonly clarification?: { readonly status: string } | null | undefined
}): boolean {
  if (entry.status === 'cancelled') return false
  return (
    entry.status === 'queued_on_turn' ||
    entry.status === 'awaiting_approval' ||
    entry.status === 'approved' ||
    entry.status === 'running' ||
    entry.clarification?.status === 'pending_lead' ||
    entry.clarification?.status === 'pending_user'
  )
}

/**
 * Sole host owner for turn-boundary `delegate_role` orchestration, quota/policy enforcement,
 * Git/non-Git write honesty, specialist execution, and CAS at-most-once Lead resumption
 * (Invariants I6, I11, I12, I13, I15).
 */
export class RoleDelegationCoordinator {
  private readonly advancingSessions = new Map<string, Promise<void>>()
  private readonly advancingIdentities = new Map<string, Map<string, number>>()
  private readonly prepSlots: DelegationPrepSlotPool
  private readonly retryDelayControllers = new Map<string, Set<AbortController>>()
  private readonly pendingResponses = new Map<
    string,
    {
      readonly sessionId: string
      readonly decision: RoleDelegationRespondInput['decision']
      readonly expectedApprovalKind?: RoleDelegationRespondInput['expectedApprovalKind']
      readonly answer?: string
      readonly promise: Promise<RpcResult<ConversationPatch>>
    }
  >()
  private readonly dispatchingDelegationIds = new Set<string>()
  private readonly activeRetryResumes = new Set<string>()
  private readonly breakerPauses = new DelegationBreakerPauseTracker()
  private readonly fanoutContextCutoffs = new Map<
    string,
    { readonly messageThroughSequence: number; readonly activityThroughSequence: number }
  >()
  private readonly leadResumeAutoRetryDelayMs: number
  private readonly execution: RoleDelegationExecution

  constructor(
    private readonly core: ConversationRuntimeCore,
    options?: { readonly leadResumeAutoRetryDelayMs?: number | undefined },
  ) {
    this.leadResumeAutoRetryDelayMs =
      options?.leadResumeAutoRetryDelayMs ?? LEAD_RESUME_AUTO_RETRY_DELAY_MS
    this.prepSlots = new DelegationPrepSlotPool(
      {
        globalOperationCount: () => this.core.gate.operationCount(),
        activeExecutionsForSession: (sessionId) => this.core.activeExecutions.forSession(sessionId),
      },
      DELEGATION_PREP_TIMEOUT_REASON,
    )
    this.execution = new RoleDelegationExecution({
      core: this.core,
      breakerPauses: this.breakerPauses,
      dispatchingDelegationIds: this.dispatchingDelegationIds,
      prepTimeoutReason: DELEGATION_PREP_TIMEOUT_REASON,
      canStartParallelFanoutSlot: (sessionId, fanoutBatchId, turnWriteAccess) =>
        this.canStartParallelFanoutSlot(sessionId, fanoutBatchId, turnWriteAccess),
      getOrFreezeFanoutContextCutoff: (sessionId, fanoutBatchId) =>
        this.getOrFreezeFanoutContextCutoff(sessionId, fanoutBatchId),
      delegationPrepTimeoutMs: (session, targetAgentId) =>
        this.delegationPrepTimeoutMs(session, targetAgentId),
      hasBackgroundWorkBlockingDelegation: (sessionId, ignoreFanoutBatchId) =>
        this.hasBackgroundWorkBlockingDelegation(sessionId, ignoreFanoutBatchId),
      hasOwnFanoutBatchDraining: (sessionId, fanoutBatchId) =>
        this.hasOwnFanoutBatchDraining(sessionId, fanoutBatchId),
      isBreakerAutoPaused: (sessionId) => this.isBreakerAutoPaused(sessionId),
      isDelegationBreakerPaused: (delegation) => this.isDelegationBreakerPaused(delegation),
      isGitWorkspace: (cwd, isGitProject, parentSignal) =>
        this.isGitWorkspace(cwd, isGitProject, parentSignal),
      isPrepCancelled: (prepSignal) => this.isPrepCancelled(prepSignal),
      prepareSessionWithinSlot: (
        sessionId,
        agentId,
        prepSignal,
        timeoutReason,
        fallbackError,
        unavailablePrefix,
      ) =>
        this.prepareSessionWithinSlot(
          sessionId,
          agentId,
          prepSignal,
          timeoutReason,
          fallbackError,
          unavailablePrefix,
        ),
      publish: (patch) => this.core.publish(patch),
      readSpecialistResponseTail: (run) => this.readSpecialistResponseTail(run),
      recordDelegationDiagnostic: (input) => this.recordDelegationDiagnostic(input),
      recordResumeFailureAndPause: (
        delegation,
        reason,
        diagnosticReason,
        agentIdOverride,
        pauseOptions,
      ) =>
        this.recordResumeFailureAndPause(
          delegation,
          reason,
          diagnosticReason,
          agentIdOverride,
          pauseOptions,
        ),
      retryResumeKey: (sessionId, delegation) => this.retryResumeKey(sessionId, delegation),
      settlePreLaunchFailure: (input) => this.settlePreLaunchFailure(input),
      tryRevertUnstartedResumeLeadRun: (input) => this.tryRevertUnstartedResumeLeadRun(input),
      waitForResumeRetryDelay: (sessionId) => this.waitForResumeRetryDelay(sessionId),
      withPrepSlot: (sessionId, timeoutMs, slotOptions, work) =>
        this.withPrepSlot(sessionId, timeoutMs, slotOptions, work),
    })
  }

  activePreparationCount(): number {
    return this.prepSlots.activeCount()
  }

  activeSessionIds(): string[] {
    return [...new Set([...this.advancingSessions.keys(), ...this.prepSlots.sessionKeys()])]
  }

  activeSessionIdentities(): Array<{ sessionId: string; identity: string }> {
    const out: Array<{ sessionId: string; identity: string }> = []
    for (const sessionId of this.activeSessionIds()) {
      const unique = new Set<string>(this.prepSlots.identitiesForSession(sessionId) ?? [])
      const advancing = this.advancingIdentities.get(sessionId)
      if (advancing) {
        for (const identity of advancing.keys()) unique.add(identity)
      }
      if (unique.size > 0) {
        for (const identity of unique) {
          out.push({ sessionId, identity })
        }
      } else {
        out.push({ sessionId, identity: `delegation:${sessionId}` })
      }
    }
    return out
  }

  isAdvancingOrPreparing(sessionId: string): boolean {
    return this.advancingSessions.has(sessionId) || this.prepSlots.hasSession(sessionId)
  }

  abortPreparationsForShutdown(): Promise<unknown>[] {
    this.prepSlots.abortAll()
    for (const controllers of this.retryDelayControllers.values()) {
      for (const controller of controllers) {
        controller.abort()
      }
    }
    this.retryDelayControllers.clear()
    this.activeRetryResumes.clear()
    this.breakerPauses.clearAll()
    this.fanoutContextCutoffs.clear()
    return [
      ...this.advancingSessions.values(),
      ...[...this.pendingResponses.values()].map((entry) => entry.promise),
    ]
  }

  private canAdmitPrepSlot(
    sessionId: string,
    options?: {
      readonly fanoutBatchId?: string | null | undefined
      readonly turnWriteAccess?: 'read_only' | 'write' | undefined
    },
    availableOverride?: number,
  ): boolean {
    return this.prepSlots.canAdmit(sessionId, options, availableOverride)
  }

  private tryAcquirePrepSlot(
    sessionId: string,
    timeoutMs: number,
    options?: {
      readonly identity?: string | undefined
      readonly fanoutBatchId?: string | null | undefined
      readonly turnWriteAccess?: 'read_only' | 'write' | undefined
    },
  ): PrepSlotHandle | undefined {
    return this.prepSlots.tryAcquire(sessionId, timeoutMs, options)
  }

  private delegationPrepTimeoutMs(
    session: ReturnType<ConversationRuntimeCore['sessions']['find']>,
    targetAgentId: RuntimeAgentId,
  ): number {
    if (!session) return DELEGATION_PREP_TIMEOUT_MS
    return Math.max(
      DELEGATION_PREP_TIMEOUT_MS,
      this.core.sessionPreparationTimeoutMs(session.id, [targetAgentId]),
    )
  }

  private dynamicFanoutSlotBudget(sessionId: string): number {
    return this.prepSlots.dynamicFanoutSlotBudget(sessionId)
  }

  private canStartParallelFanoutSlot(
    sessionId: string,
    fanoutBatchId: string | null | undefined,
    turnWriteAccess: 'read_only' | 'write',
  ): boolean {
    return this.prepSlots.canStartParallelFanoutSlot(sessionId, fanoutBatchId, turnWriteAccess)
  }

  reconcilePendingSessions(): void {
    if (this.core.disposed || this.core.gate.nativeQuitSealed()) return
    const pending = this.core.conversations.listExecutableDelegations(128)
    if (pending.length > 0) this.core.recovery.preemptSilentNativeChecksForCapacity()
    const handledSessions = new Set<string>()
    let remainingGlobalSlots = Math.max(0, MAX_AGENT_OPERATIONS - this.core.gate.operationCount())
    for (const delegation of pending) {
      if (handledSessions.has(delegation.sessionId)) continue
      const activeInSession = this.core.activeExecutions.forSession(delegation.sessionId)
      const pendingLeadCompatible =
        delegation.clarification?.status === 'pending_lead' &&
        !activeInSession.some((entry) => (entry.run.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID) &&
        (activeInSession.length === 0 ||
          (Boolean(delegation.fanoutBatchId) &&
            activeInSession.every(
              (entry) =>
                entry.run.fanoutBatchId === delegation.fanoutBatchId &&
                entry.run.turnWriteAccess === 'read_only',
            )))
      const settledFanoutRunningCompatible =
        delegation.status === 'running' &&
        Boolean(delegation.fanoutBatchId) &&
        Boolean(delegation.specialistRunId) &&
        activeInSession.every(
          (entry) =>
            entry.run.id !== delegation.specialistRunId &&
            entry.run.fanoutBatchId === delegation.fanoutBatchId &&
            entry.run.turnWriteAccess === 'read_only',
        )
      const fanoutCompatible =
        pendingLeadCompatible ||
        settledFanoutRunningCompatible ||
        ((delegation.status === 'queued_on_turn' || delegation.status === 'approved') &&
          this.canStartParallelFanoutSlot(
            delegation.sessionId,
            delegation.fanoutBatchId,
            delegation.turnWriteAccess,
          ) &&
          this.dynamicFanoutSlotBudget(delegation.sessionId) > 0)
      if (
        delegation.status === 'queued_on_turn' &&
        !this.isAdvancingOrPreparing(delegation.sessionId) &&
        !this.core.executor.isFinalizingWorkspaceChanges(delegation.parentRunId)
      ) {
        const parentRun = this.core.conversations.findRun(delegation.parentRunId)
        if (
          parentRun &&
          (parentRun.nativeEffectsState === 'unknown' ||
            parentRun.controlDisposition === 'abandoned' ||
            ['interrupted', 'failed'].includes(parentRun.status))
        ) {
          handledSessions.add(delegation.sessionId)
          this.enqueueSessionAdvance(
            delegation.sessionId,
            this.delegationAdvanceIdentity(delegation, 'parent'),
            () => this.handleSettledRun(parentRun),
          )
          continue
        }
      }
      // Recover already-settled pending_lead clarification micro-turns BEFORE specialist terminal
      // replay so replaying specialist Run A while awaiting Lead clarification never settles the
      // delegation prematurely as `completed` (0 slots consumed).
      if (
        delegation.clarification?.status === 'pending_lead' &&
        !this.isAdvancingOrPreparing(delegation.sessionId)
      ) {
        const existingMicroTurn = this.core.conversations.findLatestFanoutClarificationLeadRun(
          delegation.sessionId,
          delegation.id,
        )
        if (existingMicroTurn) {
          if (
            !['starting', 'running', 'recovering'].includes(existingMicroTurn.status) &&
            existingMicroTurn.nativeEffectsState !== 'pending' &&
            !this.core.activeExecutions.getByRunId(existingMicroTurn.id) &&
            !this.core.nativeObservations.has(existingMicroTurn.id) &&
            !this.core.executor.isFinalizingWorkspaceChanges(existingMicroTurn.id)
          ) {
            handledSessions.add(delegation.sessionId)
            this.enqueueSessionAdvance(
              delegation.sessionId,
              this.delegationAdvanceIdentity(delegation, 'clarify'),
              () => this.handleSettledClarificationLeadRun(existingMicroTurn, delegation),
            )
          }
          continue
        }
      }
      // Do not launch new specialist or Lead clarification runs while the parent workflow task is
      // paused on restart; already-committed micro-turns above still consume their answer once.
      const restartPausedTask = this.core.conversations.collaboration(delegation.sessionId)
      if (
        restartPausedTask &&
        !restartPausedTask.ending &&
        restartPausedTask.status !== 'complete' &&
        restartPausedTask.automation === 'paused' &&
        restartPausedTask.pauseReason === 'restart' &&
        (restartPausedTask.runId === delegation.parentRunId ||
          restartPausedTask.awaitingDelegationId === delegation.id) &&
        (delegation.status === 'queued_on_turn' ||
          delegation.status === 'approved' ||
          delegation.clarification?.status === 'pending_lead')
      ) {
        continue
      }
      // Reconcile terminal specialist runs (including post-restart `unknown` native effects)
      // BEFORE global capacity and native-recovery admission gates so local delegation bookkeeping
      // settles cleanly and unblocks native-recovery abandon/retry actions (0 slots consumed).
      if (
        delegation.status === 'running' &&
        delegation.specialistRunId &&
        delegation.clarification?.status !== 'pending_lead' &&
        delegation.clarification?.status !== 'pending_user' &&
        !this.isAdvancingOrPreparing(delegation.sessionId) &&
        !this.core.activeExecutions.getByRunId(delegation.specialistRunId) &&
        !this.core.executor.isFinalizingWorkspaceChanges(delegation.specialistRunId)
      ) {
        const specialistRun = this.core.conversations.findRun(delegation.specialistRunId)
        if (
          specialistRun &&
          !['starting', 'running', 'recovering'].includes(specialistRun.status) &&
          specialistRun.nativeEffectsState !== 'pending'
        ) {
          handledSessions.add(delegation.sessionId)
          this.enqueueSessionAdvance(
            delegation.sessionId,
            this.delegationAdvanceIdentity(delegation, 'settle'),
            () => this.handleSettledRun(specialistRun),
          )
          continue
        }
      }
      // If a settled delegation's specialist run transitioned to `unknown` on restart before Lead
      // resumption was paused, convert it into a durable recoverable pause immediately (0 slots)
      // so `hasPendingDelegation` does not deadlock native recovery.
      if (
        (delegation.status === 'completed' ||
          delegation.status === 'declined' ||
          delegation.status === 'failed') &&
        delegation.resumeClaimedAt === null &&
        !this.isAdvancingOrPreparing(delegation.sessionId) &&
        !this.core.activeExecutions.has(delegation.sessionId)
      ) {
        const specialistRun = delegation.specialistRunId
          ? this.core.conversations.findRun(delegation.specialistRunId)
          : undefined
        if (
          specialistRun?.nativeEffectsState === 'unknown' &&
          specialistRun.controlDisposition !== 'abandoned'
        ) {
          const batchSettled =
            !delegation.fanoutBatchId ||
            (!this.core.conversations
              .listDelegationsForFanoutBatch(delegation.sessionId, delegation.fanoutBatchId)
              .some(isDelegationEntryUnsettled) &&
              !this.hasOwnFanoutBatchDraining(delegation.sessionId, delegation.fanoutBatchId))
          if (batchSettled) {
            handledSessions.add(delegation.sessionId)
            this.recordResumeFailureAndPause(
              delegation,
              'background_work_unconfirmed',
              'background_work_unconfirmed',
            )
            continue
          }
        }
      }
      if (
        this.isAdvancingOrPreparing(delegation.sessionId) ||
        (!fanoutCompatible && this.core.activeExecutions.has(delegation.sessionId)) ||
        this.hasBackgroundWorkBlockingDelegation(
          delegation.sessionId,
          fanoutCompatible ? delegation.fanoutBatchId : undefined,
        ) ||
        remainingGlobalSlots <= 0
      ) {
        continue
      }
      if (delegation.clarification?.status === 'pending_user') {
        continue
      }
      if (delegation.clarification?.status === 'pending_lead') {
        if (this.isDelegationBreakerPaused(delegation)) continue
        if (delegation.specialistRunId) {
          const specRun = this.core.conversations.findRun(delegation.specialistRunId)
          if (
            specRun?.nativeEffectsState === 'unknown' &&
            specRun.controlDisposition !== 'abandoned'
          ) {
            continue
          }
        }
        if (
          !this.canAdmitPrepSlot(
            delegation.sessionId,
            { fanoutBatchId: delegation.fanoutBatchId, turnWriteAccess: 'read_only' },
            remainingGlobalSlots,
          )
        ) {
          continue
        }
        handledSessions.add(delegation.sessionId)
        remainingGlobalSlots -= 1
        this.enqueueSessionAdvance(
          delegation.sessionId,
          this.delegationAdvanceIdentity(delegation, 'clarify'),
          () => this.runSilentLeadClarification(delegation.id),
        )
        continue
      }
      if (delegation.status === 'queued_on_turn') {
        if (this.isDelegationBreakerPaused(delegation)) continue
        if (this.core.executor.isFinalizingWorkspaceChanges(delegation.parentRunId)) {
          continue
        }
        const parentRun = this.core.conversations.findRun(delegation.parentRunId)
        if (parentRun && !['starting', 'running', 'recovering'].includes(parentRun.status)) {
          if (
            !this.canAdmitPrepSlot(
              delegation.sessionId,
              {
                fanoutBatchId: delegation.fanoutBatchId,
                turnWriteAccess: delegation.turnWriteAccess,
              },
              remainingGlobalSlots,
            )
          ) {
            continue
          }
          handledSessions.add(delegation.sessionId)
          remainingGlobalSlots -= 1
          this.enqueueSessionAdvance(
            delegation.sessionId,
            this.delegationAdvanceIdentity(delegation, 'evaluate'),
            () => this.handleSettledRun(parentRun),
          )
        }
      } else if (delegation.status === 'approved') {
        if (this.isDelegationBreakerPaused(delegation)) continue
        if (
          !this.canAdmitPrepSlot(
            delegation.sessionId,
            {
              fanoutBatchId: delegation.fanoutBatchId,
              turnWriteAccess: delegation.turnWriteAccess,
            },
            remainingGlobalSlots,
          )
        ) {
          continue
        }
        handledSessions.add(delegation.sessionId)
        remainingGlobalSlots -= 1
        this.enqueueSessionAdvance(
          delegation.sessionId,
          this.delegationAdvanceIdentity(delegation, 'dispatch'),
          async () => {
            const patch = await this.dispatchApprovedSpecialist(delegation.id, {
              mode: 'user_approved',
            })
            return patch !== undefined
          },
        )
      } else if (delegation.status === 'running' && delegation.specialistRunId) {
        // Non-pending terminal `running` specialists are already handled before global slot checks
        // above; skip still-running or background-draining (`pending`) specialists so queued
        // read-only fan-out siblings in the same batch are not starved of free slots.
        continue
      } else if (
        (delegation.status === 'completed' ||
          delegation.status === 'declined' ||
          delegation.status === 'failed') &&
        delegation.resumeClaimedAt === null
      ) {
        if (this.core.activeExecutions.has(delegation.sessionId)) {
          continue
        }
        if (delegation.fanoutBatchId) {
          const batchSiblings = this.core.conversations.listDelegationsForFanoutBatch(
            delegation.sessionId,
            delegation.fanoutBatchId,
          )
          if (batchSiblings.some(isDelegationEntryUnsettled)) {
            continue
          }
        }
        if (delegation.specialistRunId) {
          if (this.core.executor.isFinalizingWorkspaceChanges(delegation.specialistRunId)) {
            continue
          }
          const specialistRun = this.core.conversations.findRun(delegation.specialistRunId)
          if (specialistRun) {
            if (specialistRun.nativeEffectsState === 'pending') {
              continue
            }
            if (!this.canAdmitPrepSlot(delegation.sessionId, undefined, remainingGlobalSlots)) {
              continue
            }
            handledSessions.add(delegation.sessionId)
            remainingGlobalSlots -= 1
            this.enqueueSessionAdvance(
              delegation.sessionId,
              this.delegationAdvanceIdentity(delegation, 'resume'),
              () => this.handleSettledRun(specialistRun),
            )
            continue
          }
        }
        if (!this.canAdmitPrepSlot(delegation.sessionId, undefined, remainingGlobalSlots)) {
          continue
        }
        handledSessions.add(delegation.sessionId)
        remainingGlobalSlots -= 1
        this.enqueueSessionAdvance(
          delegation.sessionId,
          this.delegationAdvanceIdentity(delegation, 'resume'),
          () => this.resumeLeadAfterDelegation(delegation.id),
        )
      }
    }
  }

  hasPendingDelegation(sessionId: string, forNativeRecoveryRunId?: string): boolean {
    return (
      this.advancingSessions.has(sessionId) ||
      this.prepSlots.hasSession(sessionId) ||
      this.core.conversations.hasPendingDelegationForSession(
        sessionId,
        forNativeRecoveryRunId ? { forNativeRecoveryRunId } : undefined,
      )
    )
  }

  private recordDelegationDiagnostic(input: {
    readonly phase: 'started' | 'failed' | 'blocked'
    readonly level?: 'info' | 'warn' | undefined
    readonly sessionId: string
    readonly runId?: string | null | undefined
    readonly delegationId: string
    readonly agentId?: RuntimeAgentId | undefined
    readonly stage: 'evaluate' | 'dispatch' | 'settlement' | 'resume' | 'retry_resume'
    readonly reason?:
      | 'prep_timeout'
      | 'role_cli_unavailable'
      | 'role_definition_changed'
      | 'background_work_active'
      | 'background_work_unconfirmed'
      | 'native_recovery_required'
      | 'dispatch_failed'
      | 'handoff_failed'
      | 'settings_changed'
      | 'loop_breaker_paused'
      | 'resume_failed'
      | undefined
  }): void {
    if (this.core.disposed) return
    try {
      recordDiagnostic({
        operation: 'delegation',
        phase: input.phase,
        level: input.level ?? (input.phase === 'started' ? 'info' : 'warn'),
        scope: 'run',
        sessionId: input.sessionId,
        ...(input.runId ? { runId: input.runId } : {}),
        operationId: input.delegationId,
        ...(input.agentId ? { agentId: input.agentId } : {}),
        delegationStage: input.stage,
        ...(input.reason ? { delegationReason: input.reason } : {}),
      })
    } catch {
      // Diagnostics are best-effort and must never interfere with delegation state transitions.
    }
  }

  private breakerPauseSignature(sessionId: string): string | undefined {
    const state = this.core.loopBreakerState(sessionId)
    if (!state || state.status !== 'paused_for_user') return undefined
    return `${state.reason ?? ''}|${state.updatedAt ?? ''}|${state.roleSlug ?? ''}|${state.toolName ?? ''}|${state.repeatCount ?? 0}`
  }

  private captureBreakerPauseSnapshot(delegation: {
    readonly id: string
    readonly sessionId: string
    readonly fanoutBatchId?: string | null | undefined
  }): void {
    this.breakerPauses.captureSnapshot(
      this.retryResumeKey(delegation.sessionId, delegation),
      this.breakerPauseSignature(delegation.sessionId),
    )
  }

  private recordResumeFailureAndPause(
    delegation: {
      readonly id: string
      readonly sessionId: string
      readonly parentRunId: string
      readonly specialistRunId?: string | null | undefined
      readonly targetAgentId: RuntimeAgentId
      readonly fanoutBatchId?: string | null | undefined
    },
    reason: string,
    diagnosticReason:
      | 'prep_timeout'
      | 'role_cli_unavailable'
      | 'background_work_active'
      | 'background_work_unconfirmed'
      | 'native_recovery_required'
      | 'handoff_failed'
      | 'settings_changed'
      | 'loop_breaker_paused'
      | 'resume_failed',
    agentIdOverride?: RuntimeAgentId,
    options?: { readonly captureBreakerSignature?: boolean | undefined },
  ): void {
    if (
      diagnosticReason === 'loop_breaker_paused' &&
      options?.captureBreakerSignature !== false &&
      this.isBreakerAutoPaused(delegation.sessionId)
    ) {
      this.captureBreakerPauseSnapshot(delegation)
    }
    this.recordDelegationDiagnostic({
      phase: 'failed',
      level: 'warn',
      sessionId: delegation.sessionId,
      runId: delegation.specialistRunId ?? delegation.parentRunId,
      delegationId: delegation.id,
      agentId: agentIdOverride ?? delegation.targetAgentId,
      stage: 'resume',
      reason: diagnosticReason,
    })
    const failedPatch = this.core.conversations.pausePlanOnDelegationResumeFailure({
      delegationId: delegation.id,
      reason,
    })
    if (failedPatch && !this.core.disposed) {
      this.core.publish(failedPatch)
    }
  }

  private advanceAfterDelegationSettlement(
    delegation: {
      readonly id: string
      readonly sessionId: string
      readonly fanoutBatchId?: string | null | undefined
    },
    options?: { readonly viaQueue?: boolean | undefined },
  ): Promise<void> {
    const work = delegation.fanoutBatchId
      ? () =>
          this.advanceFanoutBatchAfterSettlement(delegation.sessionId, delegation.fanoutBatchId!)
      : () => this.resumeLeadAfterDelegation(delegation.id)
    if (options?.viaQueue) {
      this.enqueueSessionAdvance(
        delegation.sessionId,
        this.delegationAdvanceIdentity(delegation, 'resume'),
        work,
      )
      return Promise.resolve()
    }
    return work().then(() => undefined)
  }

  private isBreakerAutoPaused(sessionId: string): boolean {
    const state = this.core.loopBreakerState(sessionId)
    return Boolean(state && state.status === 'paused_for_user' && state.autoPauseEnabled)
  }

  private isDelegationBreakerPaused(delegation: {
    readonly id: string
    readonly sessionId: string
    readonly fanoutBatchId?: string | null | undefined
  }): boolean {
    return isDelegationBatchBreakerPaused(
      this.breakerPauses,
      delegation.sessionId,
      delegation,
      (sid) => this.isBreakerAutoPaused(sid),
      () =>
        this.core.conversations.isDelegationBatchBreakerPaused(delegation.sessionId, {
          fanoutBatchId: delegation.fanoutBatchId,
          delegationId: delegation.id,
        }),
    )
  }

  private cancelUnstartedFanoutSiblingsForBreaker(
    sessionId: string,
    fanoutBatchId: string,
    skipDelegationId?: string,
  ): void {
    const siblings = this.core.conversations.listDelegationsForFanoutBatch(sessionId, fanoutBatchId)
    for (const sibling of siblings) {
      const parkedPendingLead =
        sibling.status === 'running' &&
        sibling.clarification?.status === 'pending_lead' &&
        !this.core.activeExecutions
          .forSession(sessionId)
          .some((entry) => entry.run.delegationId === sibling.id)
      if (
        sibling.id !== skipDelegationId &&
        (sibling.status === 'queued_on_turn' ||
          sibling.status === 'awaiting_approval' ||
          sibling.status === 'approved' ||
          parkedPendingLead)
      ) {
        const cancelled = this.core.conversations.settleDelegatedSpecialistRun({
          delegationId: sibling.id,
          status: 'cancelled',
          declineReason: 'loop_breaker_paused',
        })
        if (cancelled.patch && !this.core.disposed) this.core.publish(cancelled.patch)
      }
    }
  }

  private async settlePreLaunchFailure(input: {
    readonly delegation: {
      readonly id: string
      readonly sessionId: string
      readonly parentRunId: string
      readonly specialistRunId?: string | null | undefined
      readonly targetAgentId: RuntimeAgentId
      readonly fanoutBatchId?: string | null | undefined
    }
    readonly stage: 'evaluate' | 'dispatch'
    readonly phase?: 'failed' | 'blocked'
    readonly runId?: string | null | undefined
    readonly diagnosticReason:
      | 'prep_timeout'
      | 'role_cli_unavailable'
      | 'background_work_active'
      | 'background_work_unconfirmed'
      | 'native_recovery_required'
      | 'dispatch_failed'
      | 'handoff_failed'
    readonly declineReason: string
    readonly viaQueue?: boolean
    readonly swallowPublishError?: boolean
    readonly publishFallbackPatch?: boolean
  }): Promise<ConversationPatch | undefined> {
    this.recordDelegationDiagnostic({
      phase: input.phase ?? 'failed',
      level: 'warn',
      sessionId: input.delegation.sessionId,
      runId: input.runId ?? input.delegation.parentRunId,
      delegationId: input.delegation.id,
      agentId: input.delegation.targetAgentId,
      stage: input.stage,
      reason: input.diagnosticReason,
    })
    const failed = this.settleDelegationAndObserveBreaker(
      {
        delegationId: input.delegation.id,
        status: 'failed',
        declineReason: input.declineReason.slice(0, 160),
      },
      input.swallowPublishError ? { swallowPublishError: true } : undefined,
    )
    let patch = failed.patch
    if (!patch && input.publishFallbackPatch) {
      patch = this.core.conversations.metadataPatch(input.delegation.sessionId)
      this.core.publish(patch)
    }
    if (failed.autoPaused) {
      if (input.viaQueue) {
        this.enqueueSessionAdvance(
          input.delegation.sessionId,
          this.delegationAdvanceIdentity(input.delegation, 'pause'),
          () => this.handleAutoPausedSettlement(input.delegation),
        )
      } else {
        await this.handleAutoPausedSettlement(input.delegation)
      }
    } else if (input.viaQueue) {
      void this.advanceAfterDelegationSettlement(input.delegation, { viaQueue: true })
    } else {
      await this.advanceAfterDelegationSettlement(input.delegation)
    }
    return patch
  }

  onAutoPauseSession(sessionId: string): boolean {
    if (this.core.disposed) return false
    const delegations = this.core.conversations.listDelegationsForSession(sessionId)
    const activeDelegation = delegations.find(
      (entry) =>
        isDelegationEntryUnsettled(entry) ||
        ((entry.status === 'completed' ||
          entry.status === 'failed' ||
          entry.status === 'declined') &&
          !entry.resumeLeadRunId &&
          !entry.resumeFailedAt &&
          this.core.conversations.getRoleDelegation(entry.id)?.resumeClaimedAt === null),
    )
    if (!activeDelegation) return false
    this.enqueueSessionAdvance(
      sessionId,
      this.delegationAdvanceIdentity(activeDelegation, 'pause'),
      () => this.handleAutoPausedSettlement(activeDelegation),
    )
    return true
  }

  private async handleAutoPausedSettlement(delegation: {
    readonly id: string
    readonly sessionId: string
    readonly parentRunId: string
    readonly specialistRunId?: string | null | undefined
    readonly targetAgentId: RuntimeAgentId
    readonly fanoutBatchId?: string | null | undefined
  }): Promise<void> {
    this.breakerPauses.markBatchPaused(this.retryResumeKey(delegation.sessionId, delegation))
    this.captureBreakerPauseSnapshot(delegation)
    this.prepSlots.abortSession(delegation.sessionId, DELEGATION_BREAKER_PAUSE_REASON)
    this.core.abortActiveExecutionsForAutoPause(delegation.sessionId)
    this.recordDelegationDiagnostic({
      phase: 'blocked',
      level: 'warn',
      sessionId: delegation.sessionId,
      runId: delegation.specialistRunId ?? delegation.parentRunId,
      delegationId: delegation.id,
      agentId: delegation.targetAgentId,
      stage: 'settlement',
      reason: 'loop_breaker_paused',
    })
    if (!delegation.fanoutBatchId) {
      this.recordResumeFailureAndPause(delegation, 'loop_breaker_paused', 'loop_breaker_paused')
      return
    }
    this.cancelUnstartedFanoutSiblingsForBreaker(
      delegation.sessionId,
      delegation.fanoutBatchId,
      delegation.id,
    )
    await this.advanceFanoutBatchAfterSettlement(delegation.sessionId, delegation.fanoutBatchId)
  }

  private isRunConfirmedUnstartedTerminal(run: AgentRun | undefined): boolean {
    return isConfirmedUnstartedTerminalRun(run, (runId) =>
      this.core.conversations.hasCommittedUserStop(runId),
    )
  }

  fanoutContextCutoff(
    sessionId: string,
    fanoutBatchId: string,
  ):
    | { readonly messageThroughSequence: number; readonly activityThroughSequence: number }
    | undefined {
    const key = `${sessionId}:${fanoutBatchId}`
    const cached = this.fanoutContextCutoffs.get(key)
    if (cached) return cached
    const persisted = this.core.conversations.readFanoutContextCutoff(sessionId, fanoutBatchId)
    if (persisted) {
      setBoundedMapEntry(this.fanoutContextCutoffs, 64, key, persisted)
      return persisted
    }
    const siblings = this.core.conversations.listDelegationsForFanoutBatch(sessionId, fanoutBatchId)
    if (siblings.some((entry) => Boolean(entry.specialistRunId))) {
      const conservative = this.core.conversations.readConservativeParentRunCutoff(
        sessionId,
        siblings[0]?.parentRunId,
      )
      setBoundedMapEntry(this.fanoutContextCutoffs, 64, key, conservative)
      return conservative
    }
    return undefined
  }

  getOrFreezeFanoutContextCutoff(
    sessionId: string,
    fanoutBatchId: string,
  ): { readonly messageThroughSequence: number; readonly activityThroughSequence: number } {
    const key = `${sessionId}:${fanoutBatchId}`
    const existing = this.fanoutContextCutoffs.get(key)
    if (existing) return existing
    const persisted = this.core.conversations.readFanoutContextCutoff(sessionId, fanoutBatchId)
    if (persisted) {
      setBoundedMapEntry(this.fanoutContextCutoffs, 64, key, persisted)
      return persisted
    }
    const siblings = this.core.conversations.listDelegationsForFanoutBatch(sessionId, fanoutBatchId)
    const parentRunId = siblings[0]?.parentRunId
    if (siblings.some((entry) => Boolean(entry.specialistRunId))) {
      const conservative = this.core.conversations.readConservativeParentRunCutoff(
        sessionId,
        parentRunId,
      )
      const saved = this.core.conversations.saveFanoutContextCutoff({
        sessionId,
        fanoutBatchId,
        parentRunId,
        ...conservative,
      })
      setBoundedMapEntry(this.fanoutContextCutoffs, 64, key, saved)
      return saved
    }
    const parentRun = parentRunId ? this.core.conversations.findRun(parentRunId) : undefined
    const agentId =
      parentRun?.agentId ?? this.core.sessions.find(sessionId)?.settings.lead.agentId ?? 'claude'
    const messageThroughSequence = this.core.conversations.handoffRange(
      sessionId,
      agentId,
      undefined,
      'ephemeral_cold',
    ).throughSequence
    const activityThroughSequence = this.core.conversations.latestActivitySequence(sessionId)
    const cutoff = this.core.conversations.saveFanoutContextCutoff({
      sessionId,
      fanoutBatchId,
      parentRunId,
      messageThroughSequence,
      activityThroughSequence,
    })
    setBoundedMapEntry(this.fanoutContextCutoffs, 64, key, cutoff)
    return cutoff
  }

  private hasOwnFanoutBatchDraining(sessionId: string, fanoutBatchId: string): boolean {
    return hasOwnFanoutBatchDrainingInCore(this.core, sessionId, fanoutBatchId)
  }

  private hasBackgroundWorkBlockingDelegation(
    sessionId: string,
    ignoreFanoutBatchId?: string | null,
  ): boolean {
    return this.core.gate.hasBlockingBackgroundWork(sessionId, { ignoreFanoutBatchId })
  }

  /**
   * Invoked strictly AFTER `RunExecutor.finally` releases `activeExecutions` and
   * `finalizeWorkspaceChanges` completes (and again when background work settles) so
   * turn-boundary transitions never contend on locks or race background file edits.
   */
  onRunSettled(run: AgentRun): void {
    if (this.core.disposed || this.core.gate.nativeQuitSealed()) return
    const freshRun = this.core.conversations.findRun(run.id) ?? run
    const isLead = (freshRun.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID
    const queuedForParent = isLead
      ? this.core.conversations
          .listDelegationsForParentRun(freshRun.id)
          .filter((entry) => entry.status === 'queued_on_turn')
      : []
    const needsAdvance =
      Boolean(freshRun.delegationId) ||
      (isLead &&
        (queuedForParent.length > 0 ||
          (this.isRunConfirmedUnstartedTerminal(freshRun) &&
            this.core.conversations.hasDelegationsForResumeLeadRun(freshRun.id))))
    if (!needsAdvance) return
    const identity = freshRun.fanoutBatchId
      ? `fanout:${freshRun.fanoutBatchId}`
      : freshRun.delegationId
        ? `delegation:${freshRun.delegationId}:settle`
        : queuedForParent[0]
          ? this.delegationAdvanceIdentity(queuedForParent[0], 'evaluate')
          : `run:${freshRun.id}:settle`
    this.enqueueSessionAdvance(freshRun.sessionId, identity, () => this.handleSettledRun(freshRun))
  }

  private retryResumeKey(
    sessionId: string,
    delegation: { readonly id: string; readonly fanoutBatchId?: string | null | undefined },
  ): string {
    return delegation.fanoutBatchId
      ? `${sessionId}:batch:${delegation.fanoutBatchId}`
      : `${sessionId}:delegation:${delegation.id}`
  }

  private isPrepCancelled(prepSignal: AbortSignal): boolean {
    return isUserStopAbort(prepSignal) || this.core.disposed || this.core.gate.nativeQuitSealed()
  }

  private prepareSessionWithinSlot(
    sessionId: string,
    agentId: RuntimeAgentId,
    prepSignal: AbortSignal,
    timeoutReason: string,
    fallbackError: string,
    unavailablePrefix = '',
  ) {
    return prepareSessionForDelegationSlot(this.core, {
      sessionId,
      agentId,
      prepSignal,
      isPrepCancelled: (s) => this.isPrepCancelled(s),
      timeoutSymbol: DELEGATION_PREP_TIMEOUT_REASON,
      timeoutReason,
      fallbackError,
      unavailablePrefix,
    })
  }

  private tryRevertUnstartedResumeLeadRun(input: {
    readonly sessionId: string
    readonly runId: string
    readonly delegationId?: string | undefined
    readonly reason: string
    readonly requireTerminal?: boolean | undefined
  }): boolean {
    const reverted = this.core.conversations.revertUnstartedDelegationResumeLeadRun(input)
    if (!reverted.reverted) return false
    this.core.publish(reverted.patch)
    return true
  }

  private resolveAndRecordReadOnlyRepoAudit(
    run: Pick<AgentRun, 'id' | 'sessionId'>,
    delegationId: string,
  ) {
    const memAudit = this.core.executor.consumeReadOnlyGitAudit(run.id)
    const currentRunPersisted = this.core.conversations.readPersistedRunAuditEvidence(run.id)
    const currentRunAudit = reconcileReadOnlyRepoAuditOutcome(memAudit, currentRunPersisted)
    if (currentRunAudit?.status === 'unavailable') {
      const auditPatch = this.core.conversations.recordReadOnlyGitAuditUnavailable({
        sessionId: run.sessionId,
        runId: run.id,
        reason: currentRunAudit.reason,
        stage: currentRunAudit.stage,
        delegationId,
      })
      if (auditPatch && !this.core.disposed) this.core.publish(auditPatch)
    }
    const cumulativePersisted = this.core.conversations.readPersistedRunAuditEvidence(
      run.id,
      delegationId,
    )
    const repoAudit = reconcileReadOnlyRepoAuditOutcome(memAudit, cumulativePersisted)
    return {
      repoAudit,
    }
  }

  cancelOnUserStop(sessionId: string): void {
    this.breakerPauses.clearSession(sessionId)
    this.prepSlots.abortSession(sessionId, DELEGATION_USER_STOP_REASON)
    const retryControllers = this.retryDelayControllers.get(sessionId)
    if (retryControllers) {
      this.retryDelayControllers.delete(sessionId)
      for (const controller of retryControllers) {
        controller.abort(DELEGATION_USER_STOP_REASON)
      }
    }
    const { cancelledIds } = this.core.conversations.cancelActiveDelegationsForStop(
      sessionId,
      'user_stopped',
    )
    if (cancelledIds.length > 0 && !this.core.disposed) {
      this.core.publish(this.core.conversations.metadataPatch(sessionId))
    }
  }

  cancelForRunStop(sessionId: string, runId: string): void {
    const { cancelledIds } = this.core.conversations.cancelDelegationsForRunStop(
      sessionId,
      runId,
      'user_stopped',
    )
    if (cancelledIds.length > 0 && !this.core.disposed) {
      this.core.publish(this.core.conversations.metadataPatch(sessionId))
    }
  }

  private settleDelegationAndObserveBreaker(
    input: Parameters<ConversationRuntimeCore['conversations']['settleDelegatedSpecialistRun']>[0],
    options?: { readonly swallowPublishError?: boolean | undefined },
  ): {
    readonly updated: boolean
    readonly autoPaused: boolean
    readonly patch: ConversationPatch | undefined
  } {
    const settled = this.core.conversations.settleDelegatedSpecialistRun(input)
    if (settled.patch) {
      if (options?.swallowPublishError) {
        this.core.publish(settled.patch)
      } else {
        this.core.publish(settled.patch)
      }
    }
    let autoPaused = false
    if (
      settled.updated &&
      settled.delegation &&
      (settled.delegation.status === 'completed' || settled.delegation.status === 'failed')
    ) {
      autoPaused = this.core.observeBreakerDelegationSettlement(
        settled.delegation.sessionId,
        settled.delegation.id,
        settled.delegation.targetRoleSlug,
        settled.delegation.status,
      )
    }
    return { updated: settled.updated, autoPaused, patch: settled.patch }
  }

  settleAfterWorkspaceRecordFailure(run: AgentRun, reason: string): void {
    if (this.core.disposed) return
    const boundedReason = reason.trim().slice(0, 160) || 'workspace_changes_record_failed'
    if (run.delegationId) {
      const { repoAudit } = this.resolveAndRecordReadOnlyRepoAudit(run, run.delegationId)
      const effectiveModified = repoAudit?.status === 'modified' ? repoAudit.diff : undefined
      const settled = this.settleDelegationAndObserveBreaker({
        delegationId: run.delegationId,
        status: 'failed',
        declineReason: boundedReason,
        suppressLeadResume: true,
        pauseNotice: `Delegated changes could not be recorded safely: ${boundedReason}`,
        ...(effectiveModified
          ? {
              repoModifiedPaths: effectiveModified.paths,
              repoModifiedPathHashes: effectiveModified.pathHashes,
              repoModifiedTotalCount: effectiveModified.totalCount,
            }
          : {}),
      })
      if (settled.autoPaused) {
        const failedDel = this.core.conversations.getRoleDelegation(run.delegationId)
        if (failedDel) {
          this.enqueueSessionAdvance(
            run.sessionId,
            this.delegationAdvanceIdentity(failedDel, 'pause'),
            async () => {
              await this.handleAutoPausedSettlement(failedDel)
              return true
            },
          )
        }
      }
      return
    }
    if ((run.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID) {
      const queuedList = this.core.conversations
        .listDelegationsForParentRun(run.id)
        .filter((entry) => entry.status === 'queued_on_turn')
      for (const queued of queuedList) {
        const settled = this.core.conversations.settleDelegatedSpecialistRun({
          delegationId: queued.id,
          status: 'cancelled',
          declineReason: boundedReason,
        })
        if (settled.patch) this.core.publish(settled.patch)
      }
    }
  }

  async respond(input: RoleDelegationRespondInput): Promise<RpcResult<ConversationPatch>> {
    const normalizedAnswer = input.answer?.trim().slice(0, 600)
    const inFlight = this.pendingResponses.get(input.delegationId)
    if (inFlight) {
      if (
        inFlight.sessionId === input.sessionId &&
        inFlight.decision === input.decision &&
        inFlight.expectedApprovalKind === input.expectedApprovalKind &&
        (input.decision !== 'answer_clarification' || inFlight.answer === normalizedAnswer)
      ) {
        return inFlight.promise
      }
      return {
        ok: false,
        error: {
          code: 'CONFLICT',
          message: 'Another decision for this delegation is already being processed.',
        },
      }
    }
    const promise = this.respondOnce(input).finally(() => {
      if (this.pendingResponses.get(input.delegationId)?.promise === promise) {
        this.pendingResponses.delete(input.delegationId)
      }
    })
    this.pendingResponses.set(input.delegationId, {
      sessionId: input.sessionId,
      decision: input.decision,
      expectedApprovalKind: input.expectedApprovalKind,
      ...(normalizedAnswer !== undefined ? { answer: normalizedAnswer } : {}),
      promise,
    })
    return promise
  }

  private async respondOnce(
    input: RoleDelegationRespondInput,
  ): Promise<RpcResult<ConversationPatch>> {
    if (this.core.disposed) return this.core.shuttingDown()
    if (this.core.gate.nativeQuitSealed()) return this.core.quitPrepared()
    if (this.core.conversations.archives.blocksSession(input.sessionId)) {
      return this.core.archiveBusy()
    }
    if (input.decision === 'answer_clarification') {
      try {
        const resolved = this.core.conversations.resolveDelegationClarification({
          sessionId: input.sessionId,
          delegationId: input.delegationId,
          answer: input.answer ?? '',
          resolvedBy: 'user',
        })
        this.core.publish(resolved.patch)
        if (!resolved.alreadyResolved) {
          this.core.collaboration.schedulePendingRoutedContinuations()
        }
        return { ok: true, value: resolved.patch }
      } catch (error) {
        return this.core.sendFailure(error)
      }
    }
    if (input.decision === 'retry_resume') {
      const preflight = evaluateRetryResumePreflight({
        core: this.core,
        sessionId: input.sessionId,
        delegationId: input.delegationId,
        activeRetryResumes: this.activeRetryResumes,
        breakerPauses: this.breakerPauses,
        isBreakerAutoPaused: (sid) => this.isBreakerAutoPaused(sid),
        breakerPauseSignature: (sid) => this.breakerPauseSignature(sid),
        retryResumeKey: (sid, del) => this.retryResumeKey(sid, del),
        isUnstartedTerminal: (r) => this.isRunConfirmedUnstartedTerminal(r),
      })
      if (preflight === 'idempotent_hit') {
        return { ok: true, value: this.core.conversations.metadataPatch(input.sessionId) }
      }
      if (preflight === 'breaker_conflict') {
        return this.core.sendFailure(
          new RunOperationConflictError(
            'Resolve the active loop-breaker alert before retrying Lead resumption.',
          ),
        )
      }
      if (
        !this.core.gate.activeBackgroundOwner(input.sessionId) &&
        !this.core.executor.isSessionFinalizingWorkspaceChanges(input.sessionId) &&
        this.core.executor.hasFailedWorkspaceFinalization(input.sessionId)
      ) {
        try {
          await this.core.executor.retryFailedWorkspaceFinalizations(input.sessionId)
        } catch {
          return this.core.sendFailure(
            new RunOperationConflictError(
              'Previous workspace changes or read-only audit could not be recorded. Try again when the workspace is ready.',
            ),
          )
        }
        if (this.core.disposed) return this.core.shuttingDown()
        if (this.core.gate.nativeQuitSealed()) return this.core.quitPrepared()
        if (this.core.conversations.archives.blocksSession(input.sessionId)) {
          return this.core.archiveBusy()
        }
      }
      if (this.hasBackgroundWorkBlockingDelegation(input.sessionId)) {
        return this.core.sendFailure(
          new RunOperationConflictError(
            'Wait for active background work in this Session to settle before resuming Lead.',
          ),
        )
      }
      if (
        this.core.activeExecutions.has(input.sessionId) ||
        this.isAdvancingOrPreparing(input.sessionId) ||
        this.core.preparingContinuations.has(input.sessionId)
      ) {
        return this.core.capacityFailure()
      }
      const slot = this.tryAcquirePrepSlot(input.sessionId, DELEGATION_PREP_TIMEOUT_MS, {
        identity: `delegation:${input.delegationId}:retry_resume`,
      })
      if (!slot) {
        return this.core.capacityFailure()
      }
      let transferredSlot = false
      try {
        const outcome = this.core.conversations.retryDelegationResume({
          sessionId: input.sessionId,
          delegationId: input.delegationId,
        })
        if (outcome.action === 'retried' && outcome.wasBreakerPause) {
          const pauseKey = this.retryResumeKey(input.sessionId, outcome.delegation)
          const recordedSig = this.breakerPauses.getSnapshot(pauseKey)
          const currentSig = this.breakerPauseSignature(input.sessionId)
          // Only clear and consume a breaker pause that strictly matches the recorded signature.
          if (recordedSig && currentSig && recordedSig === currentSig) {
            this.core.loopBreakerFor(input.sessionId).onUserAction('continue', Date.now())
            this.breakerPauses.deleteSnapshot(pauseKey)
          }
          this.breakerPauses.deleteBatchPaused(pauseKey)
        }
        this.core.publish(outcome.patch)
        if (outcome.action === 'retried' || outcome.action === 'already_pending') {
          this.recordDelegationDiagnostic({
            phase: 'started',
            level: 'info',
            sessionId: input.sessionId,
            runId: outcome.delegation.specialistRunId ?? outcome.delegation.parentRunId,
            delegationId: outcome.delegation.id,
            agentId: outcome.delegation.targetAgentId,
            stage: 'retry_resume',
          })
          const retryKey = this.retryResumeKey(input.sessionId, outcome.delegation)
          this.activeRetryResumes.add(retryKey)
          transferredSlot = true
          this.enqueueSessionAdvance(
            input.sessionId,
            this.delegationAdvanceIdentity(outcome.delegation, 'retry_resume'),
            async () => {
              try {
                return await this.resumeLeadAfterDelegation(outcome.delegation.id, 0, 0, slot, true)
              } finally {
                this.activeRetryResumes.delete(retryKey)
                slot.release()
              }
            },
          )
        }
        return { ok: true, value: outcome.patch }
      } catch (error) {
        return this.core.sendFailure(error)
      } finally {
        if (!transferredSlot) slot.release()
      }
    }
    // Handle idempotent replays before claiming capacity so ACK-lost retries return the existing
    // receipt instead of failing with AGENT_CAPACITY while the specialist is already running (G3a-1).
    const existing = this.core.conversations.getRoleDelegation(input.delegationId)
    if (existing && existing.sessionId === input.sessionId) {
      if (
        input.decision === 'decline' &&
        existing.status === 'declined' &&
        (input.expectedApprovalKind === undefined ||
          existing.approvalKind === null ||
          existing.approvalKind === input.expectedApprovalKind)
      ) {
        return { ok: true, value: this.core.conversations.metadataPatch(input.sessionId) }
      }
      if (
        input.decision !== 'decline' &&
        (existing.status === 'running' || existing.status === 'completed') &&
        (input.expectedApprovalKind === undefined ||
          existing.approvalKind === null ||
          existing.approvalKind === input.expectedApprovalKind)
      ) {
        return { ok: true, value: this.core.conversations.metadataPatch(input.sessionId) }
      }
    }
    let approvalSlot: PrepSlotHandle | undefined
    let transferredApprovalSlot = false
    if (input.decision !== 'decline') {
      if (
        !this.core.gate.activeBackgroundOwner(input.sessionId, {
          ignoreFanoutBatchId: existing?.fanoutBatchId,
        }) &&
        !this.core.executor.isSessionFinalizingWorkspaceChanges(input.sessionId) &&
        this.core.executor.hasFailedWorkspaceFinalization(input.sessionId)
      ) {
        try {
          await this.core.executor.retryFailedWorkspaceFinalizations(input.sessionId)
        } catch {
          return this.core.sendFailure(
            new RunOperationConflictError(
              'Previous workspace changes or read-only audit could not be recorded. Try again when the workspace is ready.',
            ),
          )
        }
        if (this.core.disposed) return this.core.shuttingDown()
        if (this.core.gate.nativeQuitSealed()) return this.core.quitPrepared()
        if (this.core.conversations.archives.blocksSession(input.sessionId)) {
          return this.core.archiveBusy()
        }
      }
      if (this.hasBackgroundWorkBlockingDelegation(input.sessionId, existing?.fanoutBatchId)) {
        return this.core.sendFailure(
          new RunOperationConflictError(
            'Wait for active background work in this Session to settle before starting a delegation.',
          ),
        )
      }
      if (this.core.preparingContinuations.has(input.sessionId)) {
        return this.core.capacityFailure()
      }
      approvalSlot = this.tryAcquirePrepSlot(
        input.sessionId,
        DELEGATION_PREP_TIMEOUT_MS,
        existing
          ? {
              identity: `delegation:${input.delegationId}:approval`,
              fanoutBatchId: existing.fanoutBatchId,
              turnWriteAccess: existing.turnWriteAccess,
            }
          : { identity: `delegation:${input.delegationId}:approval` },
      )
      if (!approvalSlot) {
        return this.core.capacityFailure()
      }
    }
    try {
      let isGitRepo = false
      if (input.decision !== 'decline') {
        const workspace = this.resolveSessionWorkspace(input.sessionId)
        isGitRepo = workspace
          ? await this.isGitWorkspace(workspace.cwd, workspace.isGitProject, approvalSlot?.signal)
          : false
        if (this.core.disposed) return this.core.shuttingDown()
        if (this.core.gate.nativeQuitSealed()) return this.core.quitPrepared()
        if (approvalSlot?.signal.aborted) {
          return { ok: true, value: this.core.conversations.metadataPatch(input.sessionId) }
        }
      }
      const outcome = this.core.conversations.recordDelegationDecision({
        sessionId: input.sessionId,
        delegationId: input.delegationId,
        decision: input.decision,
        isGitRepo,
        expectedApprovalKind: input.expectedApprovalKind,
      })
      this.core.publish(outcome.patch)

      if (
        outcome.action === 'already_started' ||
        outcome.action === 'already_declined' ||
        outcome.action === 'stale_cancelled' ||
        outcome.action === 'reclassified'
      ) {
        if (outcome.action === 'stale_cancelled') {
          this.core.collaboration.schedulePendingRoutedContinuations()
        }
        if (
          outcome.action === 'already_started' &&
          outcome.delegation.status === 'approved' &&
          !this.advancingSessions.has(input.sessionId)
        ) {
          const slotToHandOff = approvalSlot
          if (slotToHandOff) transferredApprovalSlot = true
          this.enqueueSessionAdvance(
            input.sessionId,
            this.delegationAdvanceIdentity(outcome.delegation, 'dispatch'),
            async () => {
              try {
                await this.dispatchApprovedSpecialist(outcome.delegation.id, {
                  mode: 'user_approved',
                  ...(slotToHandOff ? { inheritedSlot: slotToHandOff } : {}),
                })
              } finally {
                slotToHandOff?.release()
              }
            },
          )
        }
        return { ok: true, value: outcome.patch }
      }

      if (outcome.action === 'declined') {
        void this.advanceAfterDelegationSettlement(outcome.delegation, { viaQueue: true })
        return { ok: true, value: outcome.patch }
      }

      // outcome.action === 'approved': reuse the already-held global slot directly without releasing
      // between decision persistence and specialist execution registration.
      const startedPatch = await this.dispatchApprovedSpecialist(outcome.delegation.id, {
        mode: 'user_approved',
        ...(approvalSlot ? { inheritedSlot: approvalSlot } : {}),
      })
      if (!startedPatch) {
        if (this.core.disposed) return this.core.shuttingDown()
        return { ok: true, value: outcome.patch }
      }
      return { ok: true, value: startedPatch }
    } catch (error) {
      return this.core.sendFailure(error)
    } finally {
      if (!transferredApprovalSlot) approvalSlot?.release()
    }
  }

  revokePolicy(input: RevokeDelegationPolicyInput): RpcResult<ConversationPatch> {
    if (this.core.disposed) return this.core.shuttingDown()
    if (this.core.gate.nativeQuitSealed()) return this.core.quitPrepared()
    try {
      const patch = this.core.conversations.revokeDelegationPolicy(input)
      this.core.publish(patch)
      return { ok: true, value: patch }
    } catch (error) {
      return this.core.sendFailure(error)
    }
  }

  private withPrepSlot<T>(
    sessionId: string,
    timeoutMs: number,
    options: {
      readonly identity?: string | undefined
      readonly fanoutBatchId?: string | null | undefined
      readonly turnWriteAccess?: 'read_only' | 'write' | undefined
      readonly inheritedSlot?: PrepSlotHandle | undefined
    },
    work: (signal: AbortSignal, releaseSlot: () => void) => Promise<T>,
  ): Promise<{ readonly admitted: true; readonly value: T } | { readonly admitted: false }> {
    return this.prepSlots.withSlot(sessionId, timeoutMs, options, work)
  }

  private async waitForResumeRetryDelay(sessionId: string): Promise<boolean> {
    if (this.core.disposed || this.core.gate.nativeQuitSealed()) return false
    const delayMs = this.leadResumeAutoRetryDelayMs
    if (delayMs <= 0) return true
    const controller = new AbortController()
    let set = this.retryDelayControllers.get(sessionId)
    if (!set) {
      set = new Set()
      this.retryDelayControllers.set(sessionId, set)
    }
    set.add(controller)
    try {
      return await new Promise<boolean>((resolve) => {
        if (controller.signal.aborted) {
          resolve(false)
          return
        }
        const onAbort = () => {
          clearTimeout(timer)
          resolve(false)
        }
        const timer = setTimeout(() => {
          controller.signal.removeEventListener('abort', onAbort)
          resolve(!this.core.disposed && !this.core.gate.nativeQuitSealed())
        }, delayMs)
        controller.signal.addEventListener('abort', onAbort, { once: true })
      })
    } finally {
      const current = this.retryDelayControllers.get(sessionId)
      if (current) {
        current.delete(controller)
        if (current.size === 0) this.retryDelayControllers.delete(sessionId)
      }
    }
  }

  private delegationAdvanceIdentity(
    delegation: { readonly id: string; readonly fanoutBatchId?: string | null | undefined },
    stage: string,
  ): string {
    return delegation.fanoutBatchId
      ? `fanout:${delegation.fanoutBatchId}`
      : `delegation:${delegation.id}:${stage}`
  }

  private enqueueSessionAdvance(
    sessionId: string,
    identity: string,
    work: () => Promise<boolean | void>,
  ): void {
    let counts = this.advancingIdentities.get(sessionId)
    if (!counts) {
      counts = new Map()
      this.advancingIdentities.set(sessionId, counts)
    }
    counts.set(identity, (counts.get(identity) ?? 0) + 1)
    const previous = this.advancingSessions.get(sessionId) ?? Promise.resolve()
    let madeProgress = true
    const next = previous
      .catch(() => undefined)
      .then(async () => {
        if (this.core.disposed || this.core.gate.nativeQuitSealed()) {
          madeProgress = false
          return undefined
        }
        const outcome = await work()
        if (outcome === false) madeProgress = false
        return undefined
      })
      .catch(() => {
        // Never self-requeue immediately after an unhandled error; wait for an external event.
        madeProgress = false
        return undefined
      })
      .finally(() => {
        const activeCounts = this.advancingIdentities.get(sessionId)
        if (activeCounts) {
          const remaining = (activeCounts.get(identity) ?? 0) - 1
          if (remaining > 0) activeCounts.set(identity, remaining)
          else activeCounts.delete(identity)
          if (activeCounts.size === 0) this.advancingIdentities.delete(sessionId)
        }
        if (this.advancingSessions.get(sessionId) === next) {
          this.advancingSessions.delete(sessionId)
        }
        if (
          madeProgress &&
          !this.core.disposed &&
          !this.core.gate.nativeQuitSealed() &&
          !this.hasBackgroundWorkBlockingDelegation(sessionId) &&
          this.core.gate.operationCount() < MAX_AGENT_OPERATIONS
        ) {
          this.core.collaboration.schedulePendingRoutedContinuations()
        }
      })
    this.advancingSessions.set(sessionId, next)
  }

  private resolveSessionWorkspace(
    sessionId: string,
  ): { readonly cwd: string; readonly isGitProject: boolean } | undefined {
    const session = this.core.sessions.find(sessionId)
    if (!session || session.status === 'archived') return undefined
    const project = this.core.projects.find(session.projectId)
    if (!project) return undefined
    const resolved = this.core.resolveSessionWorkspaceRoot(session, project)
    return { cwd: resolved.effectiveCwd, isGitProject: project.kind === 'git' }
  }

  private async isGitWorkspace(
    cwd: string,
    isGitProject: boolean,
    parentSignal?: AbortSignal,
  ): Promise<boolean> {
    if (!isGitProject || parentSignal?.aborted) return false
    const controller = new AbortController()
    const onAbort = () => controller.abort(parentSignal?.reason)
    parentSignal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => controller.abort(), GIT_CHECK_TIMEOUT_MS)
    try {
      const dirStat = await lstat(cwd)
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return false
      await verifyGitWorktreeRoot(cwd, controller.signal, {
        allowSubdirectory: true,
        requireCanonicalMatch: true,
      })
      return true
    } catch {
      return false
    } finally {
      clearTimeout(timer)
      parentSignal?.removeEventListener('abort', onAbort)
    }
  }

  private async handleSettledRun(run: AgentRun): Promise<boolean> {
    const freshRun = this.core.conversations.findRun(run.id) ?? run
    if (this.core.executor.isFinalizingWorkspaceChanges(freshRun.id)) return false
    // Only wait for release() replay when THIS run itself still owns pending background effects.
    // If another run's long-lived background task (e.g., dev server) or uncertain effects block
    // dispatch, fail-closed immediately so this delegation never hangs waiting for an unrelated run.
    const ownRunBackgroundPending = freshRun.nativeEffectsState === 'pending'
    const otherOrUncertainBackgroundBlocked =
      !ownRunBackgroundPending &&
      (freshRun.nativeEffectsState === 'unknown' ||
        this.hasBackgroundWorkBlockingDelegation(freshRun.sessionId, freshRun.fanoutBatchId))

    if (freshRun.delegationId) {
      const delegation = this.core.conversations.getRoleDelegation(freshRun.delegationId)
      if (!delegation) return false

      // Case A: Silent read-only Lead clarification micro-turn settled.
      if ((freshRun.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID) {
        return await this.handleSettledClarificationLeadRun(freshRun, delegation)
      }

      // Case B: Specialist run settled (slot already released!).
      const resolvedAudit = !ownRunBackgroundPending
        ? this.resolveAndRecordReadOnlyRepoAudit(freshRun, delegation.id)
        : undefined
      const repoAudit = resolvedAudit?.repoAudit
      const repoDiff = repoAudit?.status === 'modified' ? repoAudit.diff : undefined
      if (delegation.status === 'cancelled' && !ownRunBackgroundPending && repoDiff?.paths.length) {
        const recorded = this.core.conversations.recordDelegationRepoModifiedPaths(
          delegation.id,
          repoDiff.paths,
          repoDiff.totalCount,
          freshRun.id,
          repoDiff.pathHashes,
        )
        if (recorded.patch && !this.core.disposed) this.core.publish(recorded.patch)
      }

      // Unconditional terminal bookkeeping: never leave a settled specialist run stuck in 'running'.
      if (
        delegation.status !== 'cancelled' &&
        delegation.status !== 'completed' &&
        delegation.status !== 'declined' &&
        delegation.status !== 'failed'
      ) {
        const repoEvidenceFields = repoDiff
          ? {
              repoModifiedPaths: repoDiff.paths,
              repoModifiedPathHashes: repoDiff.pathHashes,
              repoModifiedTotalCount: repoDiff.totalCount,
            }
          : {}
        const userStopped =
          this.core.conversations.hasCommittedUserStop(freshRun.id) ||
          freshRun.failureKind === 'user_stopped'
        if (userStopped) {
          const settled = this.core.conversations.settleDelegatedSpecialistRun({
            delegationId: delegation.id,
            status: 'cancelled',
            declineReason: 'user_stopped',
            expectedSpecialistRunId: freshRun.id,
            ...repoEvidenceFields,
          })
          if (settled.patch) this.core.publish(settled.patch)
          // If this was one stopped sibling in a parallel fan-out batch, let the Barrier check
          // whether remaining siblings have completed and can resume Lead.
          if (delegation.fanoutBatchId) {
            await this.advanceFanoutBatchAfterSettlement(
              delegation.sessionId,
              delegation.fanoutBatchId,
            )
          }
          return true
        }
        // Keep the delegation `running` while this specialist run's own background work is still
        // draining so a background Stop or deferred workspace-recording failure can still settle
        // the delegation cleanly as `cancelled` or `failed`.
        if (ownRunBackgroundPending) return false
        // A specialist run that already entered `pending_lead` or `pending_user` has NOT delivered
        // final output; replaying its completion callback must only merge late Layer-3 evidence and
        // delegate to clarification recovery (never settling as `completed` or consuming breaker).
        if (
          delegation.clarification?.status === 'pending_lead' ||
          delegation.clarification?.status === 'pending_user'
        ) {
          if (repoDiff?.paths.length || repoDiff?.pathHashes.length) {
            const recorded = this.core.conversations.recordDelegationRepoModifiedPaths(
              delegation.id,
              repoDiff.paths,
              repoDiff.totalCount,
              freshRun.id,
              repoDiff.pathHashes,
            )
            if (recorded.patch && !this.core.disposed) this.core.publish(recorded.patch)
          }
          if (
            delegation.clarification.status === 'pending_lead' &&
            !otherOrUncertainBackgroundBlocked &&
            !this.isBreakerAutoPaused(delegation.sessionId) &&
            !this.core.conversations.nativeRecoveryBlocksInput(delegation.sessionId, {
              ignoreFanoutBatchId: delegation.fanoutBatchId,
              allowUnconfirmedHistory: true,
            })
          ) {
            return await this.runSilentLeadClarification(delegation.id)
          }
          return false
        }
        if (freshRun.status === 'completed') {
          const fullResponse = this.readSpecialistResponseTail(freshRun)
          // Deadlock-free `needs_lead`: specialist already ended its turn and freed its slot!
          // If the batch is already breaker-paused (even after compaction cleared live alerts),
          // settle cleanly instead of parking in `pending_lead` where clarification cannot run.
          if (
            delegation.capability === 'read_only' &&
            !delegation.clarification &&
            !this.isDelegationBreakerPaused(delegation)
          ) {
            const needsLead = fullResponse ? parseSpecialistNeedsLeadTag(fullResponse) : undefined
            if (needsLead) {
              const recorded = this.core.conversations.recordDelegationClarification({
                delegationId: delegation.id,
                status: needsLead.needsUserDecision ? 'pending_user' : 'pending_lead',
                question: needsLead.question,
                options: needsLead.options,
                expectedSpecialistRunId: freshRun.id,
                ...repoEvidenceFields,
              })
              if (recorded) {
                this.core.publish(recorded.patch)
                if (recorded.evidenceUpdated) return false
                if (
                  !needsLead.needsUserDecision &&
                  !otherOrUncertainBackgroundBlocked &&
                  !this.isDelegationBreakerPaused(delegation) &&
                  !this.core.conversations.nativeRecoveryBlocksInput(delegation.sessionId, {
                    ignoreFanoutBatchId: delegation.fanoutBatchId,
                    allowUnconfirmedHistory: true,
                  })
                ) {
                  await this.runSilentLeadClarification(delegation.id)
                }
                return true
              }
            }
          }
          const classified = classifySpecialistOutcome({
            tailText: fullResponse,
          })
          const resultSummary = this.summarizeSpecialistRun(freshRun)
          this.settleDelegationAndObserveBreaker({
            delegationId: delegation.id,
            status: 'completed',
            outcomeKind: classified.outcomeKind,
            expectedSpecialistRunId: freshRun.id,
            ...repoEvidenceFields,
            resultSummary,
          })
        } else {
          const failureReason =
            freshRun.failureMessage?.trim().slice(0, 140) ||
            freshRun.failureKind ||
            'specialist_execution_failed'
          const settled = this.settleDelegationAndObserveBreaker({
            delegationId: delegation.id,
            status: 'failed',
            declineReason: failureReason,
            expectedSpecialistRunId: freshRun.id,
            ...repoEvidenceFields,
          })
          if (settled.autoPaused) {
            await this.handleAutoPausedSettlement(delegation)
            return true
          }
        }
      }

      const afterBookkeeping = this.core.conversations.getRoleDelegation(delegation.id)
      if (!afterBookkeeping) return false
      if (afterBookkeeping.fanoutBatchId) {
        return await this.advanceFanoutBatchAfterSettlement(
          afterBookkeeping.sessionId,
          afterBookkeeping.fanoutBatchId,
        )
      }
      if (afterBookkeeping.resumeClaimedAt !== null || afterBookkeeping.status === 'cancelled') {
        return false
      }
      if (ownRunBackgroundPending) return false
      if (otherOrUncertainBackgroundBlocked) {
        const unconfirmed = freshRun.nativeEffectsState === 'unknown'
        this.recordResumeFailureAndPause(
          afterBookkeeping,
          unconfirmed ? 'background_work_unconfirmed' : 'background_work_active',
          unconfirmed ? 'background_work_unconfirmed' : 'background_work_active',
        )
        return true
      }
      return await this.resumeLeadAfterDelegation(afterBookkeeping.id)
    }

    if ((freshRun.roleId ?? LEAD_ROLE_ID) !== LEAD_ROLE_ID) return false

    // If a Lead resume Run ended before native dispatch (e.g. NativeCapacityError in RunExecutor),
    // revert the unstarted `resumeLeadRunId` link so explicit retry remains available.
    if (
      this.isRunConfirmedUnstartedTerminal(freshRun) &&
      this.core.conversations.hasDelegationsForResumeLeadRun(freshRun.id) &&
      this.tryRevertUnstartedResumeLeadRun({
        sessionId: freshRun.sessionId,
        runId: freshRun.id,
        reason:
          freshRun.failureMessage?.trim() ||
          'Lead resumption could not be dispatched to the native agent.',
        requireTerminal: true,
      })
    ) {
      return true
    }

    const userStopped =
      this.core.conversations.hasCommittedUserStop(freshRun.id) ||
      freshRun.failureKind === 'user_stopped'
    if (freshRun.status !== 'completed' || userStopped) {
      const queuedList = this.core.conversations
        .listDelegationsForParentRun(freshRun.id)
        .filter((entry) => entry.status === 'queued_on_turn')
      for (const queued of queuedList) {
        const settled = this.core.conversations.settleDelegatedSpecialistRun({
          delegationId: queued.id,
          status: 'cancelled',
          declineReason: userStopped ? 'user_stopped' : 'lead_turn_not_completed',
        })
        if (settled.patch) this.core.publish(settled.patch)
      }
      return queuedList.length > 0
    }

    const planOrDecisionSettled =
      this.core.conversations.workflowPlanSettled(freshRun.id) ||
      this.core.conversations.workflowPlanCaptureFailed(freshRun.id) ||
      this.core.conversations.workflowPlanHasUnansweredInput(freshRun.id) ||
      Boolean(this.core.conversations.workflowInputResult(freshRun.id))
    const reconciled = this.core.conversations.reconcileLeadTurnDelegations(freshRun.id, {
      planSubmitted: planOrDecisionSettled,
    })
    if (reconciled.supersededDelegationId) {
      this.core.publish(this.core.conversations.metadataPatch(freshRun.sessionId))
      return true
    }
    const queuedBatch =
      reconciled.queuedDelegations ??
      (reconciled.queuedDelegation ? [reconciled.queuedDelegation] : [])
    if (queuedBatch.length === 0) return false
    if (ownRunBackgroundPending) return false
    const batchId = queuedBatch[0]?.fanoutBatchId ?? freshRun.fanoutBatchId
    const parentBackgroundBlocked =
      freshRun.nativeEffectsState === 'unknown' ||
      this.hasBackgroundWorkBlockingDelegation(freshRun.sessionId, batchId)
    if (parentBackgroundBlocked) {
      for (const item of queuedBatch) {
        const settled = this.core.conversations.settleDelegatedSpecialistRun({
          delegationId: item.id,
          status: 'cancelled',
          declineReason:
            freshRun.nativeEffectsState === 'unknown'
              ? 'background_effects_uncertain'
              : 'background_work_active',
        })
        if (settled.patch) this.core.publish(settled.patch)
      }
      return true
    }
    if (queuedBatch.length === 1 && !queuedBatch[0]!.fanoutBatchId) {
      return await this.evaluateAndAdvanceDelegation(queuedBatch[0]!.id)
    }
    // Same-session parallel read-only fan-out (2-4 specialists bounded by dynamic global watermark).
    // Freeze the pre-batch context boundary ONCE before any sibling starts so delayed members
    // never see earlier siblings' tool activities or answers.
    if (batchId) {
      this.getOrFreezeFanoutContextCutoff(freshRun.sessionId, batchId)
    }
    const admitLimit = this.dynamicFanoutSlotBudget(freshRun.sessionId)
    if (admitLimit === 0) return false
    const toStartNow = queuedBatch.slice(0, admitLimit)
    const results = await Promise.allSettled(
      toStartNow.map((item) => this.evaluateAndAdvanceDelegation(item.id)),
    )
    let anyProgressed = false
    const rejections: Promise<unknown>[] = []
    for (let i = 0; i < results.length; i += 1) {
      const outcome = results[i]!
      if (outcome.status === 'fulfilled') {
        if (outcome.value) anyProgressed = true
      } else {
        const item = toStartNow[i]!
        const message =
          outcome.reason instanceof Error
            ? outcome.reason.message
            : 'Parallel delegation failed before launch.'
        anyProgressed = true
        rejections.push(
          this.settlePreLaunchFailure({
            delegation: item,
            stage: 'evaluate',
            diagnosticReason: 'dispatch_failed',
            declineReason: message,
            swallowPublishError: true,
          }).catch(() => undefined),
        )
      }
    }
    if (rejections.length > 0) await Promise.all(rejections)
    return anyProgressed
  }

  private async advanceFanoutBatchAfterSettlement(
    sessionId: string,
    fanoutBatchId: string,
  ): Promise<boolean> {
    if (this.core.disposed || this.core.gate.nativeQuitSealed()) return false
    let siblings = this.core.conversations.listDelegationsForFanoutBatch(sessionId, fanoutBatchId)
    if (siblings.length === 0) return false

    // Launch any remaining queued/approved read-only siblings that waited for dynamic global slots
    // (unless LoopBreaker actually auto-paused this session/batch).
    const activeBreakerPause = this.isBreakerAutoPaused(sessionId)
    const batchPauseKey = `${sessionId}:batch:${fanoutBatchId}`
    const batchWasBreakerPaused = this.breakerPauses.isBatchPaused(batchPauseKey)
    const persistedBreakerPaused = this.core.conversations.isDelegationBatchBreakerPaused(
      sessionId,
      { fanoutBatchId },
    )
    const breakerPaused = activeBreakerPause || batchWasBreakerPaused || persistedBreakerPaused
    if (breakerPaused) {
      this.breakerPauses.markBatchPaused(batchPauseKey)
      this.cancelUnstartedFanoutSiblingsForBreaker(sessionId, fanoutBatchId)
      siblings = this.core.conversations.listDelegationsForFanoutBatch(sessionId, fanoutBatchId)
    }
    const pendingToStart = breakerPaused
      ? []
      : siblings.filter(
          (entry) =>
            (entry.status === 'queued_on_turn' || entry.status === 'approved') &&
            entry.clarification?.status !== 'pending_lead' &&
            entry.clarification?.status !== 'pending_user',
        )
    if (pendingToStart.length > 0) {
      const room = this.dynamicFanoutSlotBudget(sessionId)
      if (room > 0) {
        const chosen = pendingToStart.slice(0, room)
        const settledBatch = await Promise.allSettled(
          chosen.map((entry) =>
            entry.status === 'approved'
              ? this.dispatchApprovedSpecialist(entry.id, { mode: 'user_approved' })
              : this.evaluateAndAdvanceDelegation(entry.id),
          ),
        )
        let anySucceeded = false
        const rejections: Promise<unknown>[] = []
        for (let i = 0; i < settledBatch.length; i += 1) {
          const item = settledBatch[i]!
          if (item.status === 'fulfilled') {
            if (item.value) anySucceeded = true
          } else {
            const target = chosen[i]!
            const message =
              item.reason instanceof Error
                ? item.reason.message
                : 'Parallel delegation failed before launch.'
            anySucceeded = true
            rejections.push(
              this.settlePreLaunchFailure({
                delegation: target,
                stage: target.status === 'approved' ? 'dispatch' : 'evaluate',
                diagnosticReason: 'dispatch_failed',
                declineReason: message,
                swallowPublishError: true,
              }).catch(() => undefined),
            )
          }
        }
        if (rejections.length > 0) await Promise.all(rejections)
        if (this.core.disposed || this.core.gate.nativeQuitSealed()) return false
        siblings = this.core.conversations.listDelegationsForFanoutBatch(sessionId, fanoutBatchId)
        if (!anySucceeded) return false
      } else {
        return false
      }
    }

    // Advance any sibling awaiting Lead's silent clarification if no Lead micro-turn is active,
    // the batch has no blocking unconfirmed/pending prior attempt, and the batch is not LoopBreaker-paused.
    const pendingLeadSibling = breakerPaused
      ? undefined
      : siblings.find(
          (entry) =>
            entry.clarification?.status === 'pending_lead' &&
            entry.status !== 'cancelled' &&
            entry.resumeClaimedAt === null &&
            !this.execution.hasUnsettledBatchEffectsForClarification(entry),
        )
    if (
      pendingLeadSibling &&
      !this.core.activeExecutions
        .forSession(sessionId)
        .some((entry) => (entry.run.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID)
    ) {
      return await this.runSilentLeadClarification(pendingLeadSibling.id)
    }

    // Wait until EVERY sibling run in this session has exited activeExecutions and settled.
    if (this.core.activeExecutions.has(sessionId)) return false
    if (siblings.some(isDelegationEntryUnsettled)) return false
    if (this.hasOwnFanoutBatchDraining(sessionId, fanoutBatchId)) return false

    const resumeTarget = siblings.find(
      (entry) =>
        entry.resumeClaimedAt === null &&
        (entry.status === 'completed' || entry.status === 'declined' || entry.status === 'failed'),
    )
    if (!resumeTarget) return false
    if (findHeldFanoutBatchSibling(siblings)) {
      this.core.conversations.beginDelegationResumeLeadRun({
        delegationId: resumeTarget.id,
        yieldOnly: true,
      })
      this.core.publish(this.core.conversations.metadataPatch(sessionId))
      return true
    }
    if (breakerPaused) {
      this.recordResumeFailureAndPause(
        resumeTarget,
        'loop_breaker_paused',
        'loop_breaker_paused',
        undefined,
        // Never bind a fresh unrelated breaker pause to an earlier persisted batch pause;
        // genuine auto-pause signatures are already captured inside handleAutoPausedSettlement.
        {
          captureBreakerSignature:
            activeBreakerPause && !persistedBreakerPaused && !batchWasBreakerPaused,
        },
      )
      return true
    }
    this.fanoutContextCutoffs.delete(`${sessionId}:${fanoutBatchId}`)
    return await this.resumeLeadAfterDelegation(resumeTarget.id)
  }

  private readSpecialistResponseTail(run: AgentRun): string | undefined {
    if (!run.responseMessageId) return undefined
    try {
      return this.core.conversations.messageTail(run.responseMessageId, run.sessionId, 8_192)
    } catch {
      return undefined
    }
  }

  private runSilentLeadClarification(delegationId: string): Promise<boolean> {
    return this.execution.runSilentLeadClarification(delegationId)
  }

  private handleSettledClarificationLeadRun(
    leadRun: AgentRun,
    delegation: NonNullable<
      ReturnType<ConversationRuntimeCore['conversations']['getRoleDelegation']>
    >,
  ): Promise<boolean> {
    return this.execution.handleSettledClarificationLeadRun(leadRun, delegation)
  }

  private async evaluateAndAdvanceDelegation(delegationId: string): Promise<boolean> {
    const delegation = this.core.conversations.getRoleDelegation(delegationId)
    if (!delegation || delegation.status !== 'queued_on_turn') return false
    if (this.isDelegationBreakerPaused(delegation)) return false
    const session = this.core.sessions.find(delegation.sessionId)
    if (!session || session.status === 'archived') return false

    const activeRole = resolveRoleById(
      resolveActiveRoles(session.settings.roles),
      delegation.targetRoleId,
    )
    if (
      !activeRole ||
      activeRole.definitionRevision !== delegation.targetRoleRevision ||
      activeRole.agentId !== delegation.targetAgentId ||
      activeRole.capability !== delegation.capability
    ) {
      this.recordDelegationDiagnostic({
        phase: 'failed',
        level: 'warn',
        sessionId: delegation.sessionId,
        runId: delegation.parentRunId,
        delegationId: delegation.id,
        agentId: delegation.targetAgentId,
        stage: 'evaluate',
        reason: 'role_definition_changed',
      })
      const failed = this.core.conversations.settleDelegatedSpecialistRun({
        delegationId: delegation.id,
        status: 'failed',
        declineReason: 'role_definition_changed',
      })
      if (failed.patch) this.core.publish(failed.patch)
      await this.advanceAfterDelegationSettlement(delegation)
      return true
    }

    const evalSlot = this.tryAcquirePrepSlot(
      delegation.sessionId,
      this.delegationPrepTimeoutMs(session, delegation.targetAgentId),
      {
        identity: `delegation:${delegation.id}:evaluate`,
        fanoutBatchId: delegation.fanoutBatchId,
        turnWriteAccess: delegation.turnWriteAccess,
      },
    )
    if (!evalSlot) {
      // Capacity saturated: leave queued_on_turn for reconciliation when capacity frees.
      return false
    }
    try {
      const prepSignal = evalSlot.signal
      let evalOutcome:
        | { readonly kind: 'stopped' }
        | { readonly kind: 'prep_error'; readonly reason: string }
        | {
            readonly kind: 'ready'
            readonly prepared: Awaited<ReturnType<ConversationRuntimeCore['prepareSession']>>
            readonly isGitRepo: boolean
          }
      let prepared: Awaited<ReturnType<ConversationRuntimeCore['prepareSession']>> | undefined
      let prepErrorReason: string | undefined
      try {
        prepared = await this.core.prepareSession(delegation.sessionId, prepSignal, [
          delegation.targetAgentId,
        ])
      } catch (error) {
        if (this.isPrepCancelled(prepSignal)) {
          evalOutcome = { kind: 'stopped' }
        } else {
          prepErrorReason =
            prepSignal.reason === DELEGATION_PREP_TIMEOUT_REASON
              ? 'prep_timeout'
              : error instanceof Error
                ? error.message
                : 'Delegation preparation failed.'
          evalOutcome = { kind: 'prep_error', reason: prepErrorReason }
        }
      }
      if (prepErrorReason !== undefined) {
        evalOutcome = { kind: 'prep_error', reason: prepErrorReason }
      } else if (!prepared || this.isPrepCancelled(prepSignal)) {
        evalOutcome = { kind: 'stopped' }
      } else if (prepSignal.aborted) {
        evalOutcome = { kind: 'prep_error', reason: 'prep_timeout' }
      } else {
        const project = prepared.ok
          ? this.core.projects.find(prepared.value.session.projectId)
          : undefined
        const isGitRepo =
          prepared.ok && delegation.capability === 'write'
            ? await this.isGitWorkspace(
                prepared.value.projectDirectory,
                project?.kind === 'git',
                prepSignal,
              )
            : false
        if (this.isPrepCancelled(prepSignal)) {
          evalOutcome = { kind: 'stopped' }
        } else if (prepSignal.aborted) {
          evalOutcome = { kind: 'prep_error', reason: 'prep_timeout' }
        } else {
          evalOutcome = { kind: 'ready', prepared, isGitRepo }
        }
      }
      if (evalOutcome.kind === 'stopped') return false

      const fresh = this.core.conversations.getRoleDelegation(delegation.id)
      if (!fresh || fresh.status !== 'queued_on_turn') return false

      if (evalOutcome.kind === 'prep_error') {
        evalSlot.release()
        await this.settlePreLaunchFailure({
          delegation,
          stage: 'evaluate',
          diagnosticReason:
            evalOutcome.reason === 'prep_timeout' ? 'prep_timeout' : 'dispatch_failed',
          declineReason: evalOutcome.reason,
        })
        return true
      }

      const { prepared: readyPrepared, isGitRepo } = evalOutcome
      if (!readyPrepared.ok) {
        evalSlot.release()
        await this.settlePreLaunchFailure({
          delegation,
          stage: 'evaluate',
          diagnosticReason: 'role_cli_unavailable',
          declineReason: `role_cli_unavailable: ${readyPrepared.error.message}`,
        })
        return true
      }

      const quota = this.core.conversations.countRootDelegationUsage(
        delegation.sessionId,
        delegation.rootUserMessageId,
      )
      const policies = this.core.sessions.readDelegationPolicy(delegation.sessionId)

      if (delegation.capability === 'read_only') {
        if (quota.readOnlyUsed >= DELEGATION_READ_ONLY_MAX_LIMIT && !quota.limitDisabled) {
          const waiting = this.core.conversations.markDelegationAwaitingApproval(
            delegation.id,
            'limit_read_only',
          )
          if (waiting) this.core.publish(waiting.patch)
          return true
        }
        if (
          quota.readOnlyUsed < DELEGATION_READ_ONLY_AUTO_LIMIT ||
          policies.autoApproveReadOnlyDelegations
        ) {
          // Hand off our already-acquired global slot directly to dispatch without any release gap.
          const patch = await this.dispatchApprovedSpecialist(delegation.id, {
            mode: 'auto',
            isGitRepo: false,
            inheritedSlot: evalSlot,
          })
          return patch !== undefined
        }
        const waiting = this.core.conversations.markDelegationAwaitingApproval(
          delegation.id,
          'read_only_ask',
        )
        if (waiting) this.core.publish(waiting.patch)
        return true
      }

      // Write-capable role policy (Invariants I11 & I12)
      if (!isGitRepo) {
        const waiting = this.core.conversations.markDelegationAwaitingApproval(
          delegation.id,
          'write_non_git',
        )
        if (waiting) this.core.publish(waiting.patch)
        return true
      }
      if (quota.writeUsed >= DELEGATION_WRITE_MAX_LIMIT && !quota.limitDisabled) {
        const waiting = this.core.conversations.markDelegationAwaitingApproval(
          delegation.id,
          'limit_write',
        )
        if (waiting) this.core.publish(waiting.patch)
        return true
      }
      const hasValidWriteGrant = policies.autoApproveWriteGrants.some(
        (grant) =>
          grant.roleId === delegation.targetRoleId &&
          grant.definitionRevision === delegation.targetRoleRevision &&
          grant.agentId === delegation.targetAgentId,
      )
      if (hasValidWriteGrant) {
        const patch = await this.dispatchApprovedSpecialist(delegation.id, {
          mode: 'auto',
          isGitRepo: true,
          inheritedSlot: evalSlot,
        })
        return patch !== undefined
      }
      const waiting = this.core.conversations.markDelegationAwaitingApproval(
        delegation.id,
        'write_git',
      )
      if (waiting) this.core.publish(waiting.patch)
      return true
    } finally {
      evalSlot.release()
    }
  }

  private dispatchApprovedSpecialist(
    delegationId: string,
    authorization:
      | { readonly mode: 'user_approved'; readonly inheritedSlot?: PrepSlotHandle | undefined }
      | {
          readonly mode: 'auto'
          readonly isGitRepo: boolean
          readonly inheritedSlot?: PrepSlotHandle | undefined
        },
  ): Promise<ConversationPatch | undefined> {
    return this.execution.dispatchApprovedSpecialist(delegationId, authorization)
  }

  private resumeLeadAfterDelegation(
    delegationId: string,
    attempt = 0,
    prepRetryCount = 0,
    inheritedSlot?: PrepSlotHandle,
    manualRetry = false,
  ): Promise<boolean> {
    return this.execution.resumeLeadAfterDelegation(
      delegationId,
      attempt,
      prepRetryCount,
      inheritedSlot,
      manualRetry,
    )
  }

  private summarizeSpecialistRun(run: AgentRun): string {
    const parts: string[] = []
    if (run.workspaceChanges && run.workspaceChanges.fileCount > 0) {
      parts.push(
        `${run.workspaceChanges.fileCount} file${run.workspaceChanges.fileCount === 1 ? '' : 's'} edited (+${run.workspaceChanges.additions}/-${run.workspaceChanges.deletions})`,
      )
    }
    if (run.responseMessageId) {
      try {
        const rawSnippet = this.core.conversations.messagePreview(
          run.responseMessageId,
          run.sessionId,
          SUMMARY_PREVIEW_CHARS,
        )
        const snippet = rawSnippet ? stripSpecialistOutcomeTag(rawSnippet).trim() : ''
        if (snippet) parts.push(snippet)
      } catch {
        // Bounded preview fallback: never let summary projection block delegation settlement.
      }
    }
    return parts.join(' — ') || 'Completed.'
  }
}
