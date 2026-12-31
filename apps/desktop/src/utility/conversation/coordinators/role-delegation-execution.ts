import { randomUUID } from 'node:crypto'

import type { AgentDelegationResolution, AgentPromptEnvelope } from '@pact/agent-runtime'
import type { AgentRun, ConversationPatch, RuntimeAgentId } from '@pact/contracts'

import { deliveryGuidance } from '@pact/agent-runtime'
import {
  buildLeadCompactRosterPrompt,
  classifySpecialistOutcome,
  isConfirmedUnstartedRunFields,
  isConcurrentReadDelegation,
  parseSpecialistNeedsLeadTag,
  isDelegationResult,
  parseLeadClarificationTag,
  LEAD_ROLE_ID,
  resolveActiveRoles,
  resolveRoleById,
  resolveRoleExecutionPolicy,
} from '@pact/contracts'
import { RunOperationConflictError } from '@pact/persistence'

import type { ConversationRuntimeCore } from '../conversation-runtime-core'

import { ClaudeHandoffUnavailableError } from '../agent-execution-error'
import { WINDOWS_CODEX_SANDBOX_POLICY_FAILURE_MESSAGE } from '../codex/types'
import {
  hasPendingIsolatedAdapterForNativeSession,
  recordResumeRejection,
  MAX_AGENT_OPERATIONS,
  MAX_BACKGROUND_READ_ONLY_OPERATIONS,
  runAdapterKey,
  type AdmissionClass,
} from '../conversation-types'
import { loadCollaborationBasis } from './collaboration-and-handoff-coordinator'
import {
  hasOwnFanoutBatchDrainingInCore,
  type DelegationBreakerPauseTracker,
  type prepareSessionForDelegationSlot,
  type DelegationPreparationFailure,
  type PrepSlotHandle,
  type PrepSlotOptions,
} from './delegation-prep-slots'
import {
  buildClarificationLeadPrompt,
  buildLeadResumePromptPayload,
  buildSpecialistTaskPrompt,
  categorizeSuggestedPaths,
} from './role-delegation-prompt'

// A failed read is not an empty answer. Both settlement and retry inspect the sealed output.
export function terminalSpecialistOutcome(core: ConversationRuntimeCore, run: AgentRun) {
  if (run.status !== 'completed' || !run.delegationId || run.roleId === LEAD_ROLE_ID)
    return undefined
  let tailText: string | undefined
  try {
    if (run.responseMessageId) {
      tailText = core.conversations.messageTail(run.responseMessageId, run.sessionId, 8192)
      if (tailText === undefined) return undefined
    }
  } catch {
    return undefined
  }
  const needsLead =
    run.roleCapability === 'read_only' && tailText
      ? parseSpecialistNeedsLeadTag(tailText)
      : undefined
  const classified = classifySpecialistOutcome({ tailText })
  return {
    needsLead,
    classified,
    outcomeKind: needsLead ? ('blocked' as const) : classified.outcomeKind,
    outcomeCode: run.roleCapability === 'write' ? classified.outcomeCode : undefined,
    outcomeReason: needsLead?.question ?? classified.reason,
  }
}

const MAX_RESOLUTION_FILES = 16

const unverifiedWorkspace: DelegationPreparationFailure = {
  kind: 'prep_error',
  code: 'dispatch_failed',
  detail: 'Git checkout verification failed. No specialist input was sent.',
}

export interface RoleDelegationExecutionHost {
  observeBlockedDelegationSettlement(
    delegation: NonNullable<
      ReturnType<ConversationRuntimeCore['conversations']['getRoleDelegation']>
    >,
  ): void
  readonly core: ConversationRuntimeCore
  readonly settleDelegatedSpecialistRun: ConversationRuntimeCore['conversations']['settleDelegatedSpecialistRun']
  readonly breakerPauses: DelegationBreakerPauseTracker
  readonly dispatchingDelegationIds: Set<string>
  readonly prepTimeoutReason: symbol
  canStartParallelFanoutSlot(
    sessionId: string,
    fanoutBatchId: string | null | undefined,
    turnWriteAccess: 'read_only' | 'write',
  ): boolean
  advanceFanoutBatchAfterSettlement(sessionId: string, fanoutBatchId: string): Promise<boolean>
  getOrFreezeFanoutContextCutoff(
    sessionId: string,
    fanoutBatchId: string,
  ): { readonly messageThroughSequence: number; readonly activityThroughSequence: number }
  delegationPrepTimeoutMs(
    session: ReturnType<ConversationRuntimeCore['sessions']['find']>,
    targetAgentId: RuntimeAgentId,
  ): number
  hasOwnFanoutBatchDraining(sessionId: string, fanoutBatchId: string): boolean
  isBreakerAutoPaused(sessionId: string): boolean
  isDelegationBreakerPaused(delegation: {
    readonly id: string
    readonly sessionId: string
    readonly fanoutBatchId?: string | null | undefined
  }): boolean
  isPrepCancelled(prepSignal: AbortSignal): boolean
  prepareSessionWithinSlot(
    sessionId: string,
    agentId: RuntimeAgentId,
    prepSignal: AbortSignal,
    timeoutReason: string,
    fallbackError: string,
  ): ReturnType<typeof prepareSessionForDelegationSlot>
  publish(patch: ConversationPatch | undefined): ConversationPatch | undefined
  readClarificationTail(run: AgentRun): string | undefined
  recordDelegationDiagnostic(input: {
    readonly phase: 'started' | 'failed' | 'blocked'
    readonly level?: 'info' | 'warn' | undefined
    readonly sessionId: string
    readonly runId?: string | null | undefined
    readonly delegationId: string
    readonly agentId?: RuntimeAgentId | undefined
    readonly stage:
      | 'admit'
      | 'evaluate'
      | 'dispatch'
      | 'skip'
      | 'settlement'
      | 'resume'
      | 'retry_resume'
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
      | 'capacity_deferred'
      | 'approval_required'
      | 'user_skipped_queued'
      | undefined
  }): void
  recordResumeFailureAndPause(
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
    options?: {
      readonly captureBreakerSignature?: boolean | undefined
      deliveryResults?: readonly import('@pact/contracts').DeliveryRevision[] | undefined
    },
  ): void
  retryResumeKey(
    sessionId: string,
    delegation: { readonly id: string; readonly fanoutBatchId?: string | null | undefined },
  ): string
  settlePreLaunchFailure(input: {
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
    readonly declineReason?: string | undefined
    readonly viaQueue?: boolean
    readonly swallowPublishError?: boolean
    readonly publishFallbackPatch?: boolean
  }): Promise<ConversationPatch | undefined>
  tryRevertUnstartedResumeLeadRun(
    input: Parameters<
      ConversationRuntimeCore['conversations']['revertUnstartedDelegationResumeLeadRun']
    >[0],
  ): boolean
  cancelSiblingPreparation(sessionId: string, delegationId: string): void
  waitForResumeRetryDelay(sessionId: string): Promise<boolean>
  withPrepSlot<T>(
    sessionId: string,
    timeoutMs: number,
    options: PrepSlotOptions,
    work: (signal: AbortSignal, releaseSlot: () => void) => Promise<T>,
  ): Promise<{ readonly admitted: true; readonly value: T } | { readonly admitted: false }>
}

export class RoleDelegationExecution {
  constructor(private readonly host: RoleDelegationExecutionHost) {}

  /**
   * Evaluates whether a delegation (and its full parallel fanout batch, including earlier
   * superseded clarification attempts) has unsettled native effects that block silent Lead
   * clarification. Distinguishes healthy in-flight parallel read-only siblings (`activeExecutions`)
   * from pending/unknown runs on the target delegation or any `unknown` run anywhere in the batch.
   */
  hasUnsettledBatchEffectsForClarification(delegation: {
    readonly id: string
    readonly sessionId: string
    readonly fanoutBatchId?: string | null | undefined
    readonly specialistRunId?: string | null | undefined
  }): boolean {
    const siblings = delegation.fanoutBatchId
      ? this.host.core.conversations.listDelegationsForFanoutBatch(
          delegation.sessionId,
          delegation.fanoutBatchId,
        )
      : []
    const delegationIds = siblings.length > 0 ? siblings.map((entry) => entry.id) : [delegation.id]
    const runIds = [
      ...new Set(
        [delegation.specialistRunId, ...siblings.map((entry) => entry.specialistRunId)].filter(
          (id): id is string => Boolean(id),
        ),
      ),
    ]
    const unsettled = this.host.core.conversations.listUnsettledRunsForDelegationBatch(
      delegation.sessionId,
      {
        ...(delegation.fanoutBatchId ? { fanoutBatchId: delegation.fanoutBatchId } : {}),
        delegationIds,
        ...(runIds.length > 0 ? { runIds } : {}),
      },
    )
    if (unsettled.length === 0) return false
    for (const entry of unsettled) {
      // Any `unknown` anywhere in the batch (including superseded earlier attempts) blocks auto clarification.
      if (entry.nativeEffectsState === 'unknown') return true
      // Pending effects on the target delegation itself always block.
      const run = this.host.core.conversations.findRun(entry.id)
      if (!run || run.delegationId === delegation.id) return true
      // A sibling read-only run actively running in this process is allowed in parallel;
      // anything without an active read-only execution owner (e.g. post-restart pending or live bg) blocks.
      const activeSibling = this.host.core.activeExecutions.getByRunId(entry.id)
      if (!activeSibling || activeSibling.run.turnWriteAccess !== 'read_only') return true
    }
    return false
  }

  private isClarificationParentSuperseded(delegation: {
    readonly sessionId: string
    readonly parentRunId: string
  }): boolean {
    const parentRun = this.host.core.conversations.findRun(delegation.parentRunId)
    if (
      !parentRun ||
      parentRun.status === 'failed' ||
      parentRun.status === 'interrupted' ||
      parentRun.controlDisposition === 'abandoned' ||
      parentRun.nativeEffectsState === 'unknown' ||
      this.host.core.conversations.hasCommittedUserStop(parentRun.id)
    ) {
      return true
    }
    const leadContext = this.host.core.conversations
      .nativeContexts(delegation.sessionId)
      .find((ctx) => (ctx.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID)
    if (
      leadContext &&
      (leadContext.agentId !== parentRun.agentId || leadContext.continuationState === 'rebuilding')
    ) {
      return true
    }
    return false
  }

  private async cancelClarificationForReason(
    delegation: {
      readonly id: string
      readonly sessionId: string
      readonly parentRunId: string
      readonly fanoutBatchId?: string | null | undefined
    },
    declineCode: 'loop_breaker_paused' | 'turn_superseded',
    cancelUnstartedSiblings = false,
  ): Promise<boolean> {
    if (cancelUnstartedSiblings) {
      const siblingPatch = this.host.core.conversations.cancelUnstartedDelegationsForParentRun(
        delegation.parentRunId,
        declineCode,
      )
      if (siblingPatch) this.host.publish(siblingPatch)
    }
    const settled = this.host.settleDelegatedSpecialistRun({
      delegationId: delegation.id,
      status: 'cancelled',
      declineCode,
    })
    if (settled.patch) this.host.publish(settled.patch)
    if (delegation.fanoutBatchId) {
      await this.host.advanceFanoutBatchAfterSettlement(
        delegation.sessionId,
        delegation.fanoutBatchId,
      )
    }
    return settled.updated
  }

  private finishUnansweredClarification(
    delegation: NonNullable<
      ReturnType<ConversationRuntimeCore['conversations']['getRoleDelegation']>
    >,
  ): boolean {
    if (!delegation.specialistRunId || delegation.clarification?.status !== 'pending_lead')
      return false
    const settled = this.host.settleDelegatedSpecialistRun({
      delegationId: delegation.id,
      expectedSpecialistRunId: delegation.specialistRunId,
      status: 'completed',
      outcomeKind: 'blocked',
      outcomeReason: delegation.clarification.question,
      unansweredLead: true,
      resultSummary: delegation.clarification.question,
    })
    if (settled.patch) this.host.publish(settled.patch)
    if (settled.updated) this.host.core.collaboration.schedulePendingRoutedContinuations()
    return settled.updated
  }

  async runSilentLeadClarification(
    delegationId: string,
    inheritedSlot?: PrepSlotHandle,
  ): Promise<boolean> {
    if (this.host.core.disposed || this.host.core.gate.nativeQuitSealed()) return false
    const delegation = this.host.core.conversations.getRoleDelegation(delegationId)
    if (
      !delegation ||
      delegation.status === 'cancelled' ||
      delegation.resumeClaimedAt !== null ||
      delegation.clarification?.status !== 'pending_lead'
    ) {
      return false
    }
    // Recover any already-created clarification Lead micro-turn before attempting a new one.
    const existingMicroTurn = this.host.core.conversations.findLatestFanoutClarificationLeadRun(
      delegation.sessionId,
      delegation.id,
    )
    if (existingMicroTurn) {
      return await this.handleSettledClarificationLeadRun(existingMicroTurn, delegation)
    }
    const session = this.host.core.sessions.find(delegation.sessionId)
    if (!session || session.status === 'archived') return false
    if (this.host.isDelegationBreakerPaused(delegation)) {
      return await this.cancelClarificationForReason(delegation, 'loop_breaker_paused')
    }
    if (this.isClarificationParentSuperseded(delegation)) {
      return await this.cancelClarificationForReason(delegation, 'turn_superseded', true)
    }
    if (this.hasUnsettledBatchEffectsForClarification(delegation)) {
      return false
    }
    if (this.host.core.gate.hasPendingLeadSendReservation(delegation.sessionId)) return false
    const initial = this.host.core.gate.delegationBackgroundAdmission(delegation)
    if (
      initial.kind === 'blocked' ||
      initial.kind === 'deferred' ||
      this.host.core.conversations.nativeRecoveryBlocksInput(
        delegation.sessionId,
        'delegated_read_only',
        {
          ignoreFanoutBatchId: delegation.fanoutBatchId,
          parentRunId: delegation.parentRunId,
          expectedHandoff: initial.kind === 'concurrent_read' ? initial.background : undefined,
        },
      )
    ) {
      return false
    }
    const isWorkflowParent = Boolean(
      this.host.core.conversations.collaborationTurnAuthorization(delegation.parentRunId),
    )
    let prepFailed = false
    let admitted = false
    let settleAfterSlot: 'breaker_paused' | 'superseded' | undefined
    try {
      for (let cliAttempt = 0; cliAttempt < 2; cliAttempt += 1) {
        const currentSession = this.host.core.sessions.find(delegation.sessionId)
        if (!currentSession || currentSession.status === 'archived') return false
        const leadAgentId = currentSession.settings.lead.agentId
        // oxlint-disable-next-line no-await-in-loop -- Bounded 2-attempt re-prep only if Lead CLI switches mid-preparation without superseding parent authorization.
        const slotResult = await this.host.withPrepSlot(
          delegation.sessionId,
          this.host.delegationPrepTimeoutMs(currentSession, leadAgentId),
          {
            identity: `delegation:${delegation.id}:clarification`,
            lead: true,
            delegationId: delegation.id,
            fanoutBatchId: delegation.fanoutBatchId,
            turnWriteAccess: 'read_only',
            admissionClass: 'background',
            inheritedSlot,
          },
          async (prepSignal, releaseSlot) => {
            const prepared = await this.host.core.prepareSession(delegation.sessionId, prepSignal, [
              leadAgentId,
            ])
            if (!prepared.ok || prepSignal.aborted || this.host.core.disposed)
              return 'prep_failed' as const
            const fanoutCutoff = delegation.fanoutBatchId
              ? this.host.getOrFreezeFanoutContextCutoff(
                  delegation.sessionId,
                  delegation.fanoutBatchId,
                )
              : undefined
            const handoff = await this.host.core.collectHandoff(
              delegation.sessionId,
              leadAgentId,
              prepSignal,
              undefined,
              fanoutCutoff?.messageThroughSequence,
              isWorkflowParent,
              LEAD_ROLE_ID,
              'ephemeral_cold',
              'incremental_handoff',
              fanoutCutoff?.activityThroughSequence,
            )
            if (prepSignal.aborted || this.host.core.disposed) return 'prep_failed' as const
            if (this.host.core.gate.nativeQuitSealed()) return 'done' as const
            if (this.host.isDelegationBreakerPaused(delegation)) return 'breaker_paused' as const
            if (this.host.core.gate.hasPendingLeadSendReservation(delegation.sessionId))
              return 'deferred' as const
            const admission = this.host.core.gate.delegationBackgroundAdmission(delegation)
            if (
              this.host.core.conversations.nativeRecoveryBlocksInput(
                delegation.sessionId,
                'delegated_read_only',
                {
                  ignoreFanoutBatchId: delegation.fanoutBatchId,
                  parentRunId: delegation.parentRunId,
                  expectedHandoff:
                    admission.kind === 'concurrent_read' ? admission.background : undefined,
                },
              ) ||
              admission.kind === 'blocked' ||
              admission.kind === 'deferred'
            ) {
              return 'deferred' as const
            }
            const freshDelegation = this.host.core.conversations.getRoleDelegation(delegation.id)
            if (
              !freshDelegation ||
              freshDelegation.status === 'cancelled' ||
              freshDelegation.resumeClaimedAt !== null ||
              freshDelegation.clarification?.status !== 'pending_lead'
            ) {
              return 'done' as const
            }
            if (this.host.isDelegationBreakerPaused(freshDelegation))
              return 'breaker_paused' as const
            if (this.isClarificationParentSuperseded(freshDelegation)) return 'superseded' as const
            if (this.hasUnsettledBatchEffectsForClarification(freshDelegation)) {
              return 'deferred' as const
            }
            const latestSession = this.host.core.sessions.find(freshDelegation.sessionId)
            if (!latestSession || latestSession.status === 'archived') {
              return 'done' as const
            }
            if (
              latestSession.settings.lead.agentId !== leadAgentId ||
              prepared.value.session.settings.lead.agentId !== leadAgentId
            ) {
              return this.isClarificationParentSuperseded(freshDelegation)
                ? ('superseded' as const)
                : ('cli_switched' as const)
            }

            const preallocatedRunId = randomUUID()
            const adapterKey = runAdapterKey(
              freshDelegation.sessionId,
              leadAgentId,
              freshDelegation.fanoutBatchId,
              preallocatedRunId,
              {
                roleId: LEAD_ROLE_ID,
                rolePersistence: 'ephemeral_cold',
                turnWriteAccess: 'read_only',
              },
            )
            const adapterReservation = this.host.core.tryReserveAdapterSlot(adapterKey, {
              agyExecutable: leadAgentId === 'agy' ? prepared.value.executablePaths.agy : undefined,
              admissionClass: 'background',
            })
            if (!adapterReservation) {
              return 'deferred' as const
            }
            let started: ReturnType<
              ConversationRuntimeCore['conversations']['beginFanoutClarificationLeadRun']
            >
            try {
              started = this.host.core.conversations.beginFanoutClarificationLeadRun({
                delegationId: freshDelegation.id,
                runId: preallocatedRunId,
                expectedBackground:
                  admission.kind === 'concurrent_read' ? admission.background : undefined,
                expectedLeadAgentId: leadAgentId,
                expectedSettingsRevision: latestSession.settingsRevision,
                handoffSourceRefs: handoff.sourceRefs,
              })
            } catch (error) {
              adapterReservation.release()
              throw error
            }
            if (!started) {
              adapterReservation.release()
              const afterDelegation = this.host.core.conversations.getRoleDelegation(
                freshDelegation.id,
              )
              if (afterDelegation?.status === 'cancelled') {
                this.host.publish(
                  this.host.core.conversations.metadataPatch(freshDelegation.sessionId, {
                    fanoutBatchId: freshDelegation.fanoutBatchId ?? undefined,
                  }),
                )
                return 'superseded' as const
              }
              if (this.isClarificationParentSuperseded(freshDelegation)) {
                return 'superseded' as const
              }
              const afterSession = this.host.core.sessions.find(freshDelegation.sessionId)
              if (
                afterSession &&
                afterSession.status !== 'archived' &&
                afterSession.settings.lead.agentId !== leadAgentId
              ) {
                return 'cli_switched' as const
              }
              return 'deferred' as const
            }
            let dispatched = false
            try {
              const promptText = buildClarificationLeadPrompt({
                targetRoleSlug: freshDelegation.targetRoleSlug,
                goal: freshDelegation.goal,
                question: freshDelegation.clarification.question,
                options: freshDelegation.clarification.options,
              })
              const leadPrompt = this.host.core.contextBroker.buildPromptEnvelope({
                sessionId: freshDelegation.sessionId,
                message: { id: freshDelegation.rootUserMessageId, content: promptText },
                comments: [],
                handoff,
                suppressSkillInvocation: true,
              })
              leadPrompt.targetAgentId = started.run.agentId
              this.host.publish(started.patch)
              const frozenSettings =
                this.host.core.sessions.findSettingsRevision(
                  started.run.sessionId,
                  started.run.settingsRevision,
                ) ?? prepared.value.session.settings
              // Synchronous handoff from prep slot to activeExecutions (zero capacity gap).
              releaseSlot()
              void this.host.core.executor.execute(
                started.run,
                leadPrompt,
                prepared.value.projectDirectory,
                frozenSettings,
                prepared.value.executablePaths,
                adapterReservation,
              )
              dispatched = true
              return 'done' as const
            } catch (error) {
              if (!dispatched) {
                adapterReservation.release()
                const message =
                  error instanceof Error
                    ? error.message
                    : 'Silent Lead clarification failed to launch.'
                const failedPatch = this.host.core.conversations.failRun(
                  started.run.id,
                  'runtime_incompatible',
                  message,
                  false,
                )
                this.host.publish(failedPatch)
                this.host.publish(
                  this.host.core.conversations.recordNativeEffects(
                    started.run.id,
                    'not_dispatched',
                    'clarification_launch_failed',
                  ),
                )
              }
              return 'prep_failed' as const
            }
          },
        )
        admitted = slotResult.admitted
        if (!slotResult.admitted) return false
        if (slotResult.value === 'cli_switched') {
          if (cliAttempt === 0) continue
          return false
        }
        if (slotResult.value === 'breaker_paused' || slotResult.value === 'superseded') {
          settleAfterSlot = slotResult.value
          break
        }
        if (slotResult.value === 'deferred') return false
        if (slotResult.value === 'prep_failed') prepFailed = true
        break
      }
    } catch {
      prepFailed = true
    }
    if (settleAfterSlot && !this.host.core.disposed && !this.host.core.gate.nativeQuitSealed()) {
      const latest = this.host.core.conversations.getRoleDelegation(delegation.id)
      if (
        latest &&
        latest.status !== 'cancelled' &&
        latest.resumeClaimedAt === null &&
        latest.clarification?.status === 'pending_lead'
      ) {
        return await this.cancelClarificationForReason(
          latest,
          settleAfterSlot === 'breaker_paused' ? 'loop_breaker_paused' : 'turn_superseded',
          settleAfterSlot === 'superseded',
        )
      }
      if (delegation.fanoutBatchId) {
        await this.host.advanceFanoutBatchAfterSettlement(
          delegation.sessionId,
          delegation.fanoutBatchId,
        )
      }
      return true
    }
    if (prepFailed && !this.host.core.disposed && !this.host.core.gate.nativeQuitSealed()) {
      const latest = this.host.core.conversations.getRoleDelegation(delegation.id)
      if (
        latest &&
        latest.status !== 'cancelled' &&
        latest.resumeClaimedAt === null &&
        latest.clarification?.status === 'pending_lead'
      ) {
        if (this.host.isDelegationBreakerPaused(latest)) {
          return await this.cancelClarificationForReason(latest, 'loop_breaker_paused')
        }
        if (this.isClarificationParentSuperseded(latest)) {
          return await this.cancelClarificationForReason(latest, 'turn_superseded', true)
        }
        return this.finishUnansweredClarification(latest)
      }
    }
    return admitted
  }

  async handleSettledClarificationLeadRun(
    leadRun: AgentRun,
    delegation: NonNullable<
      ReturnType<ConversationRuntimeCore['conversations']['getRoleDelegation']>
    >,
  ): Promise<boolean> {
    const freshLeadRun = this.host.core.conversations.findRun(leadRun.id) ?? leadRun
    const freshDelegation = this.host.core.conversations.getRoleDelegation(delegation.id)
    if (
      !freshDelegation ||
      freshDelegation.status === 'cancelled' ||
      freshDelegation.resumeClaimedAt !== null ||
      freshDelegation.clarification?.status !== 'pending_lead'
    ) {
      return false
    }
    const microTurnUnresolvedUnknown =
      freshLeadRun.nativeEffectsState === 'unknown' &&
      freshLeadRun.controlDisposition !== 'abandoned'
    const microTurnHasLiveOwner = Boolean(
      this.host.core.activeExecutions.getByRunId(freshLeadRun.id) ||
      this.host.core.nativeObservations.has(freshLeadRun.id) ||
      this.host.core.executor.isFinalizingWorkspaceChanges(freshLeadRun.id),
    )
    if (
      ['starting', 'running', 'recovering'].includes(freshLeadRun.status) ||
      freshLeadRun.nativeEffectsState === 'pending' ||
      microTurnHasLiveOwner
    ) {
      return false
    }
    const breakerPaused = this.host.isDelegationBreakerPaused(freshDelegation)
    const userStopped =
      this.host.core.conversations.hasCommittedUserStop(freshLeadRun.id) ||
      (!breakerPaused && freshLeadRun.failureKind === 'user_stopped')
    if (userStopped) return false
    if (breakerPaused) {
      await this.cancelClarificationForReason(freshDelegation, 'loop_breaker_paused')
      return true
    }
    if (this.isClarificationParentSuperseded(freshDelegation)) {
      return this.cancelClarificationForReason(freshDelegation, 'turn_superseded', true)
    }
    // Lost-owner recovery retains the original question and unknown Run. A
    // known failure or malformed response is not a request for a human decision.
    const classified = microTurnUnresolvedUnknown
      ? {
          kind: 'needs_user' as const,
          question: freshDelegation.clarification.question,
          options: freshDelegation.clarification.options,
        }
      : freshLeadRun.status === 'completed'
        ? parseLeadClarificationTag(this.host.readClarificationTail(freshLeadRun) ?? '')
        : undefined
    if (!classified) return this.finishUnansweredClarification(freshDelegation)
    if (classified.kind === 'needs_user') {
      const escalated = this.host.core.conversations.recordDelegationClarification({
        delegationId: freshDelegation.id,
        status: 'pending_user',
        question: classified.question,
        options: classified.options,
      })
      if (escalated) this.host.publish(escalated.patch)
      return Boolean(escalated)
    }
    const resolved = this.host.core.conversations.resolveDelegationClarification({
      sessionId: freshDelegation.sessionId,
      delegationId: freshDelegation.id,
      answer: classified.answer,
      resolvedBy: 'lead',
    })
    this.host.publish(resolved.patch)
    if (resolved.delegation.status === 'cancelled') return true
    if (this.host.isDelegationBreakerPaused(resolved.delegation)) {
      await this.cancelClarificationForReason(resolved.delegation, 'loop_breaker_paused')
      return true
    }
    if (!resolved.alreadyResolved && resolved.delegation.status === 'approved') {
      this.host.core.collaboration.schedulePendingRoutedContinuations()
    }
    return !resolved.alreadyResolved
  }

  async dispatchApprovedSpecialist(
    delegationId: string,
    authorization: {
      readonly mode: 'user_approved' | 'auto'
      readonly inheritedSlot?: PrepSlotHandle | undefined
    },
  ): Promise<ConversationPatch | undefined> {
    const delegation = this.host.core.conversations.getRoleDelegation(delegationId)
    if (!delegation) {
      throw new RunOperationConflictError('This delegation is no longer available.')
    }
    const deferWrite = () =>
      delegation.capability === 'write' &&
      this.host.core.gate.hasPreparingMainInstruction(delegation.sessionId)
    if (deferWrite()) return undefined
    const expectedStatus = authorization.mode === 'user_approved' ? 'approved' : 'queued_on_turn'
    if (delegation.status !== expectedStatus) {
      return this.host.core.conversations.metadataPatch(delegation.sessionId)
    }
    if (this.host.dispatchingDelegationIds.has(delegationId)) {
      return this.host.core.conversations.metadataPatch(delegation.sessionId)
    }
    const writeGate = () =>
      this.host.core.conversations.bindingWriteGate(delegation.sessionId, delegation.targetRoleId)
    // Settle blocked writes before launch so reconciliation cannot retry the same conflict.
    const prepareApproval = (isGitRepo: boolean) => {
      try {
        return this.host.core.conversations.prepareDelegationApproval(delegationId, isGitRepo)
      } catch (error) {
        if (!(error instanceof RunOperationConflictError)) throw error
        return error
      }
    }
    if (delegation.capability === 'write' && writeGate().kind === 'unconfirmed') {
      const loc = this.host.core.writes.location(delegation.sessionId)
      const review = prepareApproval(!!loc?.git)
      if (review instanceof RunOperationConflictError)
        return this.host.settlePreLaunchFailure({
          delegation,
          stage: 'evaluate',
          phase: 'blocked',
          diagnosticReason: 'background_work_unconfirmed',
          declineReason: review.message,
          viaQueue: true,
          publishFallbackPatch: true,
        })
      if (review) {
        const published = this.host.publish(review.patch)
        if (review.blocked) this.host.observeBlockedDelegationSettlement(review.delegation)
        return published
      }
    }
    const writes = this.host.core.writes
    let ticket: ReturnType<typeof writes.reserveSend>
    if (
      delegation.capability === 'write' &&
      !writes.canPrepare(
        delegation,
        delegation.approvalPrompt?.baseKind === 'write_non_git' ? false : undefined,
      )
    ) {
      writes.waiting(delegation)
      return undefined
    }
    this.host.dispatchingDelegationIds.add(delegationId)

    // Perform ALL async preparation AND the synchronous slot handoff into `activeExecutions`
    // inside the unified global slot without gap; Layer-3 Git snapshots are owned per `run.id`
    // by `RunExecutor`.
    let dispatchResult:
      | {
          readonly kind: 'blocked_settled'
          readonly delegation: typeof delegation
          readonly patch: ConversationPatch | undefined
        }
      | { readonly kind: 'stopped' }
      | { readonly kind: 'deferred' }
      | DelegationPreparationFailure
      | {
          readonly kind: 'blocked'
          readonly delegation: typeof delegation
          readonly declineReason?: string | undefined
          readonly blockReason:
            | 'native_recovery_required'
            | 'background_work_active'
            | 'background_work_unconfirmed'
        }
      | {
          readonly kind: 'dispatch_error'
          readonly delegation: typeof delegation
          readonly reason: string
        }
      | { readonly kind: 'patch'; readonly patch: ConversationPatch | undefined }
    const targetSessionForTimeout = this.host.core.sessions.find(delegation.sessionId)
    try {
      const slotOutcome = await this.host.withPrepSlot(
        delegation.sessionId,
        this.host.delegationPrepTimeoutMs(targetSessionForTimeout, delegation.targetAgentId),
        {
          identity: `delegation:${delegation.id}:specialist`,
          delegationId: delegation.id,
          fanoutBatchId: delegation.fanoutBatchId,
          turnWriteAccess: delegation.turnWriteAccess,
          admissionClass: 'background',
          inheritedSlot: authorization.inheritedSlot,
        },
        async (prepSignal, releaseSlot) => {
          const prepStep = await this.host.prepareSessionWithinSlot(
            delegation.sessionId,
            delegation.targetAgentId,
            prepSignal,
            'Specialist session preparation timed out.',
            'Specialist session preparation failed.',
          )
          if (prepStep.kind === 'cancelled') return { kind: 'stopped' as const }
          if (prepStep.kind === 'prep_error') return prepStep
          const prepared = { ok: true as const, value: prepStep.value }
          // Ask before building a handoff or reserving an adapter. The start transaction
          // checks the same policy again after async work, with a fresh Git observation.
          if (authorization.mode === 'auto' && delegation.capability === 'write') {
            const gitProbe = await writes.probeGitWorkspace(
              delegation.sessionId,
              prepSignal,
              prepared.value.projectDirectory,
            )
            if (this.host.isPrepCancelled(prepSignal)) return { kind: 'stopped' as const }
            if (gitProbe === 'indeterminate' && !prepSignal.aborted) return unverifiedWorkspace
            if (prepSignal.aborted)
              return { kind: 'prep_error' as const, code: 'prep_timeout' as const }
            if (deferWrite() || writeGate().kind === 'active') return { kind: 'deferred' as const }
            if (this.host.core.conversations.writes.evidence(delegation.parentRunId)?.delivery) {
              try {
                await this.host.core.freshness.revalidate(
                  delegation.parentRunId,
                  prepared.value.projectDirectory,
                  prepSignal,
                )
              } catch (error) {
                if (this.host.isPrepCancelled(prepSignal)) return { kind: 'stopped' as const }
                if (prepSignal.aborted) return { kind: 'prep_error', code: 'prep_timeout' } as const
                return {
                  kind: 'prep_error',
                  code: 'dispatch_failed',
                  detail:
                    error instanceof Error
                      ? error.message
                      : 'Workspace review revalidation failed.',
                } as const
              }
              if (this.host.isPrepCancelled(prepSignal)) return { kind: 'stopped' as const }
              if (prepSignal.aborted) return { kind: 'prep_error', code: 'prep_timeout' } as const
              if (deferWrite()) return { kind: 'deferred' as const }
            }
            const waiting = prepareApproval(gitProbe === 'git')
            if (waiting instanceof RunOperationConflictError) {
              // The writer may have changed while freshness was being rechecked.
              const { kind } = writeGate()
              if (kind === 'active') return { kind: 'deferred' as const }
              if (kind === 'unconfirmed')
                return {
                  kind: 'blocked',
                  delegation,
                  blockReason: 'background_work_unconfirmed',
                  declineReason: waiting.message,
                } as const
              return {
                kind: 'prep_error',
                code: 'dispatch_failed',
                detail: waiting.message,
              } as const
            }
            if (waiting?.blocked)
              return {
                kind: 'blocked_settled' as const,
                delegation: waiting.delegation,
                patch: this.host.core.publish(waiting.patch),
              }
            if (waiting) {
              this.host.recordDelegationDiagnostic({
                phase: 'blocked',
                level: 'info',
                sessionId: delegation.sessionId,
                runId: delegation.parentRunId,
                delegationId: delegation.id,
                agentId: delegation.targetAgentId,
                stage: 'evaluate',
                reason: 'approval_required',
              })
              return { kind: 'patch' as const, patch: this.host.core.publish(waiting.patch) }
            }
          }
          const parentAuth = this.host.core.conversations.collaborationTurnAuthorization(
            delegation.parentRunId,
          )
          const parentRunForFreeze = this.host.core.conversations.findRun(delegation.parentRunId)
          const parentStrictFrozenResume =
            parentRunForFreeze?.runPurpose === 'delegation_synthesis' &&
            this.host.core.conversations.delegationResumeFacts(delegation.parentRunId)
              .strictFrozenResume
          const isSideChatSession = Boolean(prepared.value.session.parentSessionId)
          const isStrictFrozen =
            isSideChatSession ||
            parentStrictFrozenResume ||
            parentAuth?.replyIntentBasis?.kind === 'ask_only' ||
            Boolean(
              parentAuth && !['implement', 'repair', 'collaborate'].includes(parentAuth.stage),
            )
          const executionPolicy = resolveRoleExecutionPolicy({
            roleId: delegation.targetRoleId,
            capability: delegation.capability,
            turnWriteAccess: delegation.turnWriteAccess,
            invocation: {
              kind: 'delegated',
              resumeDelegationId:
                delegation.resumeFromDelegationId ?? delegation.resumeFromRunId ?? undefined,
            },
            isSideChat: isSideChatSession,
            strictFrozenReadOnly: isStrictFrozen,
            collaborationStage: parentAuth?.stage,
          })
          if (!executionPolicy.ok) {
            return {
              kind: 'prep_error' as const,
              code: 'dispatch_failed' as const,
              detail: executionPolicy.message,
            }
          }
          const effectiveRolePersistence = executionPolicy.rolePersistence
          const cutoff = delegation.fanoutBatchId
            ? this.host.getOrFreezeFanoutContextCutoff(
                delegation.sessionId,
                delegation.fanoutBatchId,
              )
            : undefined
          let handoff: Awaited<ReturnType<ConversationRuntimeCore['collectHandoff']>>
          try {
            handoff = await this.host.core.collectHandoff(
              delegation.sessionId,
              delegation.targetAgentId,
              prepSignal,
              undefined,
              cutoff?.messageThroughSequence,
              Boolean(parentAuth),
              delegation.targetRoleId,
              effectiveRolePersistence,
              executionPolicy.contextMode,
              cutoff?.activityThroughSequence,
            )
          } catch (error) {
            if (this.host.isPrepCancelled(prepSignal)) return { kind: 'stopped' as const }
            return {
              kind: 'prep_error' as const,
              code: prepSignal.aborted ? ('prep_timeout' as const) : ('handoff_failed' as const),
              detail: error instanceof Error ? error.message : undefined,
            }
          }
          if (this.host.isPrepCancelled(prepSignal)) return { kind: 'stopped' as const }
          if (prepSignal.aborted) {
            return { kind: 'prep_error' as const, code: 'prep_timeout' as const }
          }
          const finalProbe =
            delegation.capability === 'write'
              ? await writes.probeGitWorkspace(
                  delegation.sessionId,
                  prepSignal,
                  prepared.value.projectDirectory,
                )
              : 'non_git'
          const finalIsGitRepo = finalProbe === 'git'
          if (this.host.isPrepCancelled(prepSignal)) return { kind: 'stopped' as const }
          if (finalProbe === 'indeterminate' && !prepSignal.aborted) return unverifiedWorkspace
          if (prepSignal.aborted) {
            return { kind: 'prep_error' as const, code: 'prep_timeout' as const }
          }

          // Synchronous verification & slot handoff — ZERO `await` from here until `execute()` + `releaseSlot()`.
          const latest = this.host.core.conversations.getRoleDelegation(delegation.id)
          if (!latest || latest.status !== expectedStatus) {
            return {
              kind: 'patch' as const,
              patch: this.host.core.conversations.metadataPatch(delegation.sessionId),
            }
          }
          if (deferWrite()) return { kind: 'deferred' as const }
          const admission = this.host.core.gate.delegationBackgroundAdmission(latest)
          if (admission.kind === 'deferred') return { kind: 'deferred' as const }
          if (latest.turnWriteAccess === 'write') {
            const gate = this.host.core.conversations.bindingWriteGate(
              latest.sessionId,
              latest.targetRoleId,
            )
            if (gate.kind === 'active') return { kind: 'deferred' as const }
            // Recheck changed risk before recovery and the final claim.
            if (gate.kind === 'unconfirmed') {
              const waiting = prepareApproval(finalIsGitRepo)
              if (waiting instanceof RunOperationConflictError)
                return {
                  kind: 'blocked',
                  delegation: latest,
                  blockReason: 'background_work_unconfirmed',
                  declineReason: waiting.message,
                } as const
              if (waiting) {
                const patch = this.host.core.publish(waiting.patch)
                return waiting.blocked
                  ? { kind: 'blocked_settled' as const, delegation: waiting.delegation, patch }
                  : { kind: 'patch' as const, patch }
              }
            }
          }
          const liveWriterId =
            latest.capability === 'read_only'
              ? this.host.core.gate.liveWriterId(latest.sessionId)
              : undefined
          const liveReaderIds =
            latest.capability === 'write' ? this.host.core.gate.liveReaderIds(latest.sessionId) : []
          const peers =
            latest.fanoutBatchId &&
            isConcurrentReadDelegation(latest) &&
            this.host.core.activeExecutions.getActiveLead(latest.sessionId)?.run.runPurpose ===
              'delegation_synthesis'
              ? this.host.core.gate.synthesisPeers(latest.sessionId, latest.fanoutBatchId)
              : undefined
          const recoveryBlocked = this.host.core.conversations.nativeRecoveryBlocksInput(
            latest.sessionId,
            latest.turnWriteAccess === 'read_only' ? 'delegated_read_only' : 'delegated_write',
            {
              ...peers,
              liveReaderIds,
              liveWriterId,
              approvedDelegationId: latest.status === 'approved' ? latest.id : undefined,
              parentRunId: latest.parentRunId,
              fanoutBatchId: latest.fanoutBatchId,
              expectedHandoff:
                admission.kind === 'concurrent_read' ? admission.background : undefined,
            },
          )
          if (recoveryBlocked)
            return {
              kind: 'blocked',
              delegation: latest,
              blockReason: 'native_recovery_required',
            } as const
          if (admission.kind === 'blocked')
            return { kind: 'blocked', delegation: latest, blockReason: admission.reason } as const
          const specialistAdmissionClass: AdmissionClass = 'background'
          if (
            this.host.core.gate.operationCount() > MAX_AGENT_OPERATIONS ||
            this.host.core.gate.backgroundOperationCount() > MAX_BACKGROUND_READ_ONLY_OPERATIONS ||
            !this.host.canStartParallelFanoutSlot(
              latest.sessionId,
              latest.fanoutBatchId,
              latest.turnWriteAccess,
            )
          ) {
            return { kind: 'deferred' as const }
          }

          const session = prepared.value.session
          const activeRole = resolveRoleById(
            resolveActiveRoles(session.settings.roles),
            latest.targetRoleId,
          )
          if (this.host.isDelegationBreakerPaused(latest)) return { kind: 'deferred' as const }
          let specialistPrompt: ReturnType<
            ConversationRuntimeCore['contextBroker']['buildPromptEnvelope']
          >
          try {
            const categorizedPaths = categorizeSuggestedPaths(
              prepared.value.projectDirectory,
              latest.suggestedPaths,
              { allowTmpdir: !isStrictFrozen },
            )
            specialistPrompt = this.host.core.contextBroker.buildPromptEnvelope({
              sessionId: latest.sessionId,
              message: {
                id: latest.rootUserMessageId,
                content: buildSpecialistTaskPrompt({
                  targetRoleSlug: latest.targetRoleSlug,
                  targetRoleDisplayName: latest.targetRoleDisplayName,
                  goal: latest.goal,
                  doneCriteria: latest.doneCriteria,
                  brief: latest.brief,
                  contextRefs: latest.contextRefs,
                  suggestedPaths: categorizedPaths.workspacePaths,
                  tmpPaths: categorizedPaths.tmpPaths,
                  writeScope: activeRole?.writeScope,
                  turnWriteAccess: latest.turnWriteAccess,
                  strictFrozenReadOnly: isStrictFrozen,
                  ...(latest.resumeFromDelegationId || latest.resumeFromRunId
                    ? { resumedFromDelegation: true }
                    : {}),
                  ...(latest.clarification?.status === 'answered' &&
                  latest.clarification.answer &&
                  latest.clarification.resolvedBy
                    ? {
                        clarification: {
                          question: latest.clarification.question,
                          answer: latest.clarification.answer,
                          resolvedBy: latest.clarification.resolvedBy,
                        },
                      }
                    : {}),
                }),
              },
              comments: [],
              handoff,
              pendingImages: [],
              suppressInputBatch: true,
              suppressSkillInvocation: true,
            })
            specialistPrompt.targetAgentId = latest.targetAgentId
          } catch (error) {
            const reason =
              error instanceof Error ? error.message.slice(0, 160) : 'specialist_prompt_failed'
            return { kind: 'dispatch_error' as const, delegation: latest, reason }
          }

          const effectiveAuthorization =
            authorization.mode === 'auto'
              ? { mode: 'auto' as const, isGitRepo: finalIsGitRepo }
              : { mode: 'user_approved' as const, isGitRepo: finalIsGitRepo }

          if (latest.capability === 'read_only' && latest.fanoutBatchId) {
            const batchSandboxError = this.host.core.gate.batchSandboxPolicyFailure(
              latest.sessionId,
              latest.fanoutBatchId,
              latest.targetAgentId,
            )
            if (batchSandboxError) {
              return {
                kind: 'dispatch_error' as const,
                delegation: latest,
                reason: batchSandboxError,
              }
            }
          }

          if (latest.resumeFromDelegationId || latest.resumeFromRunId) {
            const sourceRunId =
              latest.resumeFromRunId ??
              (latest.resumeFromDelegationId
                ? this.host.core.conversations.getRoleDelegation(latest.resumeFromDelegationId)
                    ?.specialistRunId
                : undefined)
            const sourceNativeSessionId = sourceRunId
              ? this.host.core.conversations.findRun(sourceRunId)?.nativeSessionId
              : undefined
            if (
              hasPendingIsolatedAdapterForNativeSession(
                this.host.core.adapters,
                latest.sessionId,
                latest.targetAgentId,
                sourceNativeSessionId,
              )
            ) {
              recordResumeRejection(
                { sessionId: latest.sessionId, agentId: latest.targetAgentId },
                'delegated',
                'adapter_cleanup_pending',
              )
              return { kind: 'deferred' as const }
            }
          }

          const preallocatedRunId = randomUUID()
          const adapterKey = runAdapterKey(
            latest.sessionId,
            latest.targetAgentId,
            latest.fanoutBatchId,
            preallocatedRunId,
            {
              delegationId: latest.id,
              roleId: latest.targetRoleId,
              roleCapability: latest.capability,
              turnWriteAccess: latest.turnWriteAccess,
              rolePersistence: effectiveRolePersistence,
            },
          )
          const adapterReservation = this.host.core.tryReserveAdapterSlot(adapterKey, {
            agyExecutable:
              latest.targetAgentId === 'agy' ? prepared.value.executablePaths.agy : undefined,
            admissionClass: specialistAdmissionClass,
          })
          if (!adapterReservation) {
            this.host.recordDelegationDiagnostic({
              phase: 'blocked',
              level: 'info',
              sessionId: latest.sessionId,
              runId: latest.parentRunId,
              delegationId: latest.id,
              agentId: latest.targetAgentId,
              stage: 'admit',
              reason: 'capacity_deferred',
            })
            return { kind: 'deferred' as const }
          }

          let started: ReturnType<
            ConversationRuntimeCore['conversations']['beginDelegatedSpecialistRun']
          >
          try {
            if (latest.capability === 'write') {
              const claim = writes.reserve(latest.sessionId, latest, finalIsGitRepo)
              if (claim.kind !== 'acquired') {
                adapterReservation.release()
                writes.waiting(latest)
                return { kind: 'deferred' as const }
              }
              ticket = claim.ticket
            }
            started = this.host.core.conversations.beginDelegatedSpecialistRun({
              delegationId: latest.id,
              runId: preallocatedRunId,
              ...peers,
              liveReaderIds,
              liveWriterId,
              authorization: effectiveAuthorization,
              expectedBackground:
                admission.kind === 'concurrent_read' ? admission.background : undefined,
            })
          } catch (error) {
            adapterReservation.release()
            const current = this.host.core.conversations.getRoleDelegation(latest.id)
            if (!current || current.status !== expectedStatus) {
              return {
                kind: 'patch' as const,
                patch: this.host.core.conversations.metadataPatch(latest.sessionId, {
                  fanoutBatchId: latest.fanoutBatchId ?? undefined,
                }),
              }
            }
            const reason = error instanceof Error ? error.message : 'specialist_dispatch_failed'
            if (current.turnWriteAccess === 'write') {
              const { kind } = writeGate()
              if (kind === 'active') return { kind: 'deferred' as const }
              if (kind === 'unconfirmed')
                return {
                  kind: 'blocked',
                  delegation: latest,
                  blockReason: 'background_work_unconfirmed',
                  declineReason: reason,
                } as const
            }
            // A pending background reader can coexist with a writer that failed its claim.
            if (
              (current.capability !== 'write' &&
                this.host.core.conversations.findRun(latest.parentRunId)?.nativeEffectsState ===
                  'pending') ||
              this.host.core.gate.delegationBackgroundAdmission(current, 'read').kind === 'deferred'
            ) {
              return { kind: 'deferred' as const }
            }
            return {
              kind: 'dispatch_error' as const,
              delegation: latest,
              reason: reason.slice(0, 160),
            }
          }

          if (!started.ok) {
            ticket?.release('rollback')
            ticket = undefined
            adapterReservation.release()
            const published = this.host.core.publish(started.patch)
            if (started.reason === 'dispatch_failed')
              return {
                kind: 'blocked_settled' as const,
                delegation: started.delegation,
                patch: published,
              }
            if (started.reason === 'plan_superseded') {
              this.host.core.collaboration.schedulePendingRoutedContinuations()
            }
            return { kind: 'patch' as const, patch: published }
          }

          let published: ConversationPatch | undefined
          let dispatched = false
          let premarkedPreparing = false
          try {
            const frozenSettings =
              this.host.core.sessions.findSettingsRevision(
                started.run.sessionId,
                started.run.settingsRevision,
              ) ?? session.settings
            ticket?.bind(started.run)
            specialistPrompt.delegatedWorkflowSources = started.delegatedWorkflowSources
            this.host.core.liveProjection.setRunPreparing(
              started.run.sessionId,
              started.run.id,
              true,
              'dispatch',
              { publish: false },
            )
            premarkedPreparing = true
            published = this.host.publish(started.patch)
            releaseSlot()
            void this.host.core.executor.execute(
              started.run,
              specialistPrompt,
              prepared.value.projectDirectory,
              { ...frozenSettings, roles: [started.executionRole] },
              prepared.value.executablePaths,
              adapterReservation,
            )
            premarkedPreparing = false
            dispatched = true
          } catch (error) {
            if (premarkedPreparing) {
              this.host.core.liveProjection.clearRunPreparing(
                started.run.sessionId,
                started.run.id,
                { publish: false },
              )
              premarkedPreparing = false
            }
            if (!dispatched) {
              adapterReservation.release()
              const message =
                error instanceof Error ? error.message : 'Specialist execution failed to start.'
              const failedPatch = this.host.core.conversations.failRun(
                started.run.id,
                'runtime_incompatible',
                message,
                false,
              )
              const effects = this.host.core.conversations.recordNativeEffects(
                started.run.id,
                'not_dispatched',
                'specialist_launch_failed',
              )
              writes.releaseUnstarted(started.run)
              this.host.publish(failedPatch)
              this.host.publish(effects)
              void this.host.settlePreLaunchFailure({
                delegation: latest,
                stage: 'dispatch',
                runId: started.run.id,
                diagnosticReason: 'dispatch_failed',
                declineReason: message,
                viaQueue: true,
                swallowPublishError: true,
              })
            }
            throw error
          }
          if (started.patch) return { kind: 'patch' as const, patch: published }
          try {
            return {
              kind: 'patch' as const,
              patch: this.host.core.conversations.metadataPatch(latest.sessionId),
            }
          } catch {
            return { kind: 'patch' as const, patch: undefined }
          }
        },
      )
      dispatchResult = slotOutcome.admitted ? slotOutcome.value : { kind: 'deferred' }
    } finally {
      ticket?.release()
      this.host.dispatchingDelegationIds.delete(delegationId)
    }

    if (dispatchResult.kind === 'deferred') return undefined
    if (dispatchResult.kind === 'stopped') {
      if (this.host.core.disposed) return undefined
      return this.host.core.conversations.metadataPatch(delegation.sessionId)
    }

    if (dispatchResult.kind === 'blocked_settled') {
      this.host.observeBlockedDelegationSettlement(dispatchResult.delegation)
      return dispatchResult.patch
    }
    if (dispatchResult.kind === 'patch') {
      return dispatchResult.patch
    }

    if (dispatchResult.kind === 'blocked') {
      return this.host.settlePreLaunchFailure({
        delegation: dispatchResult.delegation,
        stage: 'dispatch',
        phase: 'blocked',
        diagnosticReason: dispatchResult.blockReason,
        declineReason: dispatchResult.declineReason,
        viaQueue: true,
        publishFallbackPatch: true,
      })
    }

    if (dispatchResult.kind === 'dispatch_error') {
      return this.host.settlePreLaunchFailure({
        delegation: dispatchResult.delegation,
        stage: 'dispatch',
        diagnosticReason: 'dispatch_failed',
        declineReason: dispatchResult.reason,
        viaQueue: true,
        publishFallbackPatch: true,
      })
    }

    const latest = this.host.core.conversations.getRoleDelegation(delegation.id)
    if (!latest || latest.status !== expectedStatus) {
      return this.host.core.conversations.metadataPatch(delegation.sessionId)
    }

    return this.host.settlePreLaunchFailure({
      delegation: latest,
      stage: 'dispatch',
      diagnosticReason: dispatchResult.code,
      declineReason: dispatchResult.detail,
      viaQueue: true,
      publishFallbackPatch: true,
    })
  }

  private evaluateBatchResumeEffectsState(
    delegation: NonNullable<
      ReturnType<ConversationRuntimeCore['conversations']['getRoleDelegation']>
    >,
    resumingPlanDraft: boolean,
    manualRetry: boolean,
    expectedHandoff?: import('@pact/agent-runtime').ExpectedBackgroundHandoff,
  ): 'clear' | 'pending' | 'unknown' | 'native_recovery_required' {
    const activeReaderIds =
      !resumingPlanDraft && !expectedHandoff && isConcurrentReadDelegation(delegation)
        ? (this.host.core.gate.synthesisPeers(delegation.sessionId, delegation.fanoutBatchId)
            ?.activeReaderIds ?? [])
        : []
    if (
      delegation.fanoutBatchId &&
      hasOwnFanoutBatchDrainingInCore(
        this.host.core,
        delegation.sessionId,
        delegation.fanoutBatchId,
        activeReaderIds,
      )
    )
      return 'pending'
    const members = delegation.fanoutBatchId
      ? this.host.core.conversations.listDelegationsForFanoutBatch(
          delegation.sessionId,
          delegation.fanoutBatchId,
        )
      : [delegation]
    const currentRunIds = members
      .map((member) => member.specialistRunId)
      .filter((id): id is string => Boolean(id))
    for (const runId of currentRunIds) {
      if (!activeReaderIds.includes(runId) && this.host.core.nativeObservations.has(runId))
        return 'pending'
    }
    const unsettledRuns = this.host.core.conversations.listUnsettledRunsForDelegationBatch(
      delegation.sessionId,
      {
        ...(delegation.fanoutBatchId ? { fanoutBatchId: delegation.fanoutBatchId } : {}),
        delegationIds: members.map((member) => member.id),
        runIds: currentRunIds,
      },
    )
    let hasUnknown = false
    for (const unsettled of unsettledRuns) {
      if (unsettled.nativeEffectsState === 'pending' && activeReaderIds.includes(unsettled.id))
        continue
      if (
        unsettled.nativeEffectsState === 'pending' ||
        this.host.core.nativeObservations.has(unsettled.id)
      ) {
        return 'pending'
      }
      if (unsettled.nativeEffectsState === 'unknown') {
        hasUnknown = true
      }
    }
    if (hasUnknown && (!manualRetry || expectedHandoff || activeReaderIds.length)) return 'unknown'
    const session = this.host.core.sessions.find(delegation.sessionId)
    const parentRun = this.host.core.conversations.findRun(delegation.parentRunId)
    const currentTask = this.host.core.conversations.collaboration(delegation.sessionId)
    const resumedLeadIsReadOnly = Boolean(
      session?.settings.lead.capability === 'read_only' ||
      parentRun?.turnWriteAccess === 'read_only' ||
      parentRun?.roleCapability === 'read_only' ||
      resumingPlanDraft ||
      (currentTask &&
        !currentTask.ending &&
        currentTask.status !== 'complete' &&
        !currentTask.openMode),
    )
    if (!manualRetry || expectedHandoff || activeReaderIds.length) {
      if (
        !resumedLeadIsReadOnly &&
        this.host.core.gate.hasUnknownBackgroundForAutomaticWrite(
          delegation.sessionId,
          LEAD_ROLE_ID,
          expectedHandoff,
        )
      ) {
        return expectedHandoff ? 'pending' : 'unknown'
      }
    }
    const isManualRecovery = manualRetry && !expectedHandoff && !activeReaderIds.length
    if (
      this.host.core.conversations.nativeRecoveryBlocksInput(
        delegation.sessionId,
        isManualRecovery ? 'interactive_send' : 'delegation_lead_resume',
        isManualRecovery
          ? undefined
          : {
              parentRunId: delegation.parentRunId,
              fanoutBatchId: delegation.fanoutBatchId,
              expectedHandoff,
              readOnlyLead: resumedLeadIsReadOnly,
              activeReaderIds,
            },
      )
    )
      return 'native_recovery_required'
    return 'clear'
  }

  failUnstartedFanoutSiblingsForSandboxPolicy(
    delegation: {
      readonly id: string
      readonly sessionId: string
      readonly fanoutBatchId?: string | null | undefined
      readonly targetAgentId: RuntimeAgentId
    },
    run: Pick<AgentRun, 'failureKind' | 'failureMessage'>,
  ): void {
    if (
      !this.host.core.gate.recordBatchSandboxPolicyFailure(
        delegation.sessionId,
        delegation.fanoutBatchId,
        delegation.targetAgentId,
        run.failureKind,
        run.failureMessage,
      )
    ) {
      return
    }
    const siblings = this.host.core.conversations.listDelegationsForFanoutBatch(
      delegation.sessionId,
      delegation.fanoutBatchId!,
    )
    for (const sibling of siblings) {
      if (
        sibling.id === delegation.id ||
        sibling.targetAgentId !== delegation.targetAgentId ||
        sibling.capability !== 'read_only' ||
        (sibling.status !== 'queued_on_turn' &&
          sibling.status !== 'approved' &&
          sibling.status !== 'awaiting_approval')
      ) {
        continue
      }
      this.host.cancelSiblingPreparation(delegation.sessionId, sibling.id)
      const settled = this.host.settleDelegatedSpecialistRun({
        delegationId: sibling.id,
        status: 'failed',
        declineCode: 'windows_codex_sandbox_blocked',
        declineReason: WINDOWS_CODEX_SANDBOX_POLICY_FAILURE_MESSAGE,
      })
      if (settled.patch && !this.host.core.disposed) this.host.core.publish(settled.patch)
    }
  }

  async resumeLeadAfterDelegation(
    delegationId: string,
    attempt = 0,
    prepRetryCount = 0,
    inheritedSlot?: PrepSlotHandle,
    manualRetry = false,
    deliveryResults?: readonly import('@pact/contracts').DeliveryRevision[],
  ): Promise<boolean> {
    if (this.host.core.disposed || this.host.core.gate.nativeQuitSealed()) return false
    const delegation = this.host.core.conversations.getRoleDelegation(delegationId)
    if (!delegation || delegation.resumeClaimedAt !== null || !isDelegationResult(delegation)) {
      return false
    }
    const session = this.host.core.sessions.find(delegation.sessionId)
    if (!session || session.status === 'archived') return false
    const resultRevision = this.host.core.conversations.getResultDelivery(
      delegation.id,
    )?.resultRevision
    const leadAgentId = session.settings.lead.agentId
    if (this.host.isBreakerAutoPaused(delegation.sessionId)) {
      this.host.recordResumeFailureAndPause(
        delegation,
        'loop_breaker_paused',
        'loop_breaker_paused',
        leadAgentId,
      )
      return true
    }
    const synthesisFanoutBatchId = isConcurrentReadDelegation(delegation)
      ? delegation.fanoutBatchId
      : undefined
    const currentTask = this.host.core.conversations.collaboration(delegation.sessionId)
    const batchIds = delegation.fanoutBatchId
      ? this.host.core.conversations
          .listDelegationsForFanoutBatch(delegation.sessionId, delegation.fanoutBatchId)
          .map((entry) => entry.id)
      : [delegation.id]
    const resumingPlanDraft = Boolean(
      currentTask &&
      !currentTask.ending &&
      currentTask.status === 'waiting' &&
      currentTask.awaitingDelegationId &&
      batchIds.includes(currentTask.awaitingDelegationId),
    )
    const restoreManualRetryIfDeferred = (): void => {
      if (!manualRetry || this.host.core.disposed) return
      const latest = this.host.core.conversations.getRoleDelegation(delegationId)
      if (
        latest &&
        isDelegationResult(latest) &&
        latest.resumeClaimedAt === null &&
        !latest.resumeLeadRunId &&
        !latest.resumeFailedAt &&
        !this.host.core.conversations.hasCommittedUserStop(latest.parentRunId)
      ) {
        this.host.recordResumeFailureAndPause(
          latest,
          'background_work_active',
          'background_work_active',
          leadAgentId,
        )
      }
    }
    // Check live ownership first. Refresh the Chrome cache in the reserved preparation
    // slot before evaluating the full reuse signature at the synchronous claim boundary.
    if (this.host.core.gate.deferAutoResume(delegation.sessionId, synthesisFanoutBatchId)) {
      restoreManualRetryIfDeferred()
      return false
    }
    const preAdmission = this.host.core.gate.delegationBackgroundAdmission(
      delegation,
      'resume_prep',
    )
    if (preAdmission.kind === 'deferred') {
      restoreManualRetryIfDeferred()
      return false
    }
    const preEffectsState = this.evaluateBatchResumeEffectsState(
      delegation,
      resumingPlanDraft,
      manualRetry,
      preAdmission.kind === 'concurrent_read' ? preAdmission.background : undefined,
    )
    if (preEffectsState === 'pending') return false
    if (preEffectsState !== 'clear') {
      const reason = preEffectsState === 'unknown' ? 'background_work_unconfirmed' : preEffectsState
      this.host.recordResumeFailureAndPause(delegation, reason, reason, leadAgentId)
      return true
    }
    const parentAuthForResume = resumingPlanDraft
      ? this.host.core.conversations.collaborationTurnAuthorization(delegation.parentRunId)
      : undefined
    const hasNewerWorkflowInput = Boolean(
      currentTask &&
      ((parentAuthForResume !== undefined &&
        currentTask.inputSequence !== parentAuthForResume.inputSequence) ||
        this.host.core.conversations.receivedCollaborationInput(delegation.sessionId)?.taskId ===
          currentTask.id),
    )
    if (
      resumingPlanDraft &&
      currentTask &&
      (currentTask.reviewerRebindRequired ||
        (!currentTask.openMode && currentTask.automation === 'paused') ||
        hasNewerWorkflowInput)
    ) {
      // Yield cleanly via yieldOnly=true (never inserts an orphaned starting run!) before reading
      // unmaterialized latestUserMessageId in loadCollaborationBasis (S2-F4, S4-F1, V2-F1/V3-F1).
      this.host.core.conversations.beginDelegationResumeLeadRun({
        delegationId: delegation.id,
        yieldOnly: true,
      })
      const refreshed = this.host.core.conversations.getRoleDelegation(delegation.id)
      if (!refreshed || refreshed.resumeClaimedAt !== null) {
        if (!this.host.core.disposed) {
          this.host.core.publish(this.host.core.conversations.metadataPatch(delegation.sessionId))
        }
        return true
      }
    }

    // Perform ALL async preparation AND the synchronous `beginDelegationResumeLeadRun` + `execute()`
    // handoff inside one continuous global slot so capacity is never exceeded or dropped between prep and run.
    let resumeOutcome:
      | { readonly kind: 'done' }
      | { readonly kind: 'deferred' }
      | { readonly kind: 'cli_switched'; readonly nextLeadAgentId: RuntimeAgentId }
      | DelegationPreparationFailure
    const slotResult = await this.host.withPrepSlot(
      delegation.sessionId,
      this.host.delegationPrepTimeoutMs(session, leadAgentId),
      {
        identity: `delegation:${delegation.id}:resume`,
        lead: true,
        synthesisFanoutBatchId,
        admissionClass: manualRetry ? 'foreground' : 'background',
        inheritedSlot,
      },
      async (prepSignal, releaseSlot) => {
        const prepStep = await this.host.prepareSessionWithinSlot(
          delegation.sessionId,
          leadAgentId,
          prepSignal,
          'dispatch_not_started',
          'dispatch_not_started',
        )
        if (prepStep.kind === 'cancelled') return { kind: 'done' as const }
        if (prepStep.kind === 'prep_error') return prepStep
        const prepared = { ok: true as const, value: prepStep.value }

        if (
          !manualRetry &&
          preAdmission.kind === 'concurrent_read' &&
          (await this.host.core.gate.refreshClaudeChromeForLiveBackgroundSend(
            delegation.sessionId,
            leadAgentId,
            false,
            prepSignal,
          )) === 'unconfirmed'
        )
          return { kind: 'deferred' as const }

        const specialistRun = delegation.specialistRunId
          ? this.host.core.conversations.findRun(delegation.specialistRunId)
          : undefined
        let workspaceChanges: AgentDelegationResolution['workspaceChanges']
        if (specialistRun?.workspaceChanges) {
          let files: NonNullable<AgentDelegationResolution['workspaceChanges']>['files'] = []
          if (specialistRun.workspaceChanges.fileCount > 0) {
            try {
              const pageResult = await this.host.core.readWorkspaceChanges({
                changeSetId: specialistRun.workspaceChanges.id,
              })
              if (this.host.isPrepCancelled(prepSignal)) return { kind: 'done' as const }
              if (pageResult.ok) {
                files = pageResult.value.files.slice(0, MAX_RESOLUTION_FILES).map((file) => ({
                  path: file.path,
                  kind: file.kind,
                  additions: file.additions,
                  deletions: file.deletions,
                }))
              }
            } catch {
              if (this.host.isPrepCancelled(prepSignal)) return { kind: 'done' as const }
              // Non-fatal: resolution still carries file counts even if diff page read failed.
            }
          }
          workspaceChanges = {
            fileCount: specialistRun.workspaceChanges.fileCount,
            additions: specialistRun.workspaceChanges.additions,
            deletions: specialistRun.workspaceChanges.deletions,
            files,
          }
        }

        let handoff: Awaited<ReturnType<ConversationRuntimeCore['collectHandoff']>>
        try {
          handoff = await this.host.core.collectHandoff(
            delegation.sessionId,
            leadAgentId,
            prepSignal,
            undefined,
            undefined,
            resumingPlanDraft,
            LEAD_ROLE_ID,
            'persistent',
            undefined,
            undefined,
            delegation.parentRunId,
          )
        } catch (error) {
          if (this.host.isPrepCancelled(prepSignal)) return { kind: 'done' as const }
          return {
            kind: 'prep_error' as const,
            code:
              prepSignal.reason === this.host.prepTimeoutReason
                ? ('prep_timeout' as const)
                : ('handoff_failed' as const),
            detail:
              prepSignal.reason === this.host.prepTimeoutReason
                ? 'dispatch_not_started'
                : error instanceof Error
                  ? error.message
                  : 'dispatch_not_started',
          }
        }

        let collaborationBasis: AgentPromptEnvelope['collaborationBasis']
        if (resumingPlanDraft && currentTask) {
          try {
            collaborationBasis = await loadCollaborationBasis(
              this.host.core.conversations,
              this.host.core.images,
              currentTask,
              delegation.rootUserMessageId,
              prepSignal,
            )
          } catch (error) {
            if (this.host.isPrepCancelled(prepSignal)) return { kind: 'done' as const }
            return {
              kind: 'prep_error' as const,
              code:
                prepSignal.reason === this.host.prepTimeoutReason
                  ? ('prep_timeout' as const)
                  : ('handoff_failed' as const),
              detail:
                prepSignal.reason === this.host.prepTimeoutReason
                  ? 'dispatch_not_started'
                  : error instanceof Error
                    ? error.message
                    : 'dispatch_not_started',
            }
          }
        }

        if (this.host.isPrepCancelled(prepSignal)) return { kind: 'done' as const }
        if (prepSignal.aborted) {
          return {
            kind: 'prep_error' as const,
            code: 'prep_timeout' as const,
            detail: 'dispatch_not_started',
          }
        }

        // Synchronous verification, transaction commit & slot handoff into `activeExecutions`.
        const latestSession = this.host.core.sessions.find(delegation.sessionId)
        if (
          latestSession &&
          latestSession.status !== 'archived' &&
          latestSession.settings.lead.agentId !== leadAgentId
        ) {
          return {
            kind: 'cli_switched' as const,
            nextLeadAgentId: latestSession.settings.lead.agentId,
          }
        }
        const admission = this.host.core.gate.delegationBackgroundAdmission(delegation, 'resume')
        if (admission.kind === 'deferred') return { kind: 'deferred' as const }
        const expectedHandoff = admission.kind === 'handoff' ? admission.target : undefined
        if (admission.kind === 'blocked') {
          this.host.recordResumeFailureAndPause(delegation, admission.reason, admission.reason)
          return { kind: 'done' as const }
        }
        const commitEffectsState = this.evaluateBatchResumeEffectsState(
          delegation,
          resumingPlanDraft,
          manualRetry,
          expectedHandoff,
        )
        if (commitEffectsState === 'pending') {
          return { kind: 'deferred' as const }
        }
        if (commitEffectsState !== 'clear') {
          const reason =
            commitEffectsState === 'unknown' ? 'background_work_unconfirmed' : commitEffectsState
          this.host.recordResumeFailureAndPause(delegation, reason, reason)
          return { kind: 'done' as const }
        }
        // Re-check LoopBreaker auto-pause synchronously right before committing the Lead Run so
        // enabling auto-pause during prepareSession/collectHandoff or an earlier batch pause
        // cleared by a sibling compaction cannot bypass the final gate.
        const resumePauseKey = this.host.retryResumeKey(delegation.sessionId, delegation)
        if (this.host.isDelegationBreakerPaused(delegation)) {
          const alreadyTracked = this.host.breakerPauses.isBatchPaused(resumePauseKey)
          this.host.breakerPauses.markBatchPaused(resumePauseKey)
          this.host.recordResumeFailureAndPause(
            delegation,
            'loop_breaker_paused',
            'loop_breaker_paused',
            undefined,
            { captureBreakerSignature: !alreadyTracked },
          )
          return { kind: 'done' as const }
        }

        if (
          this.host.core.gate.deferAutoResume(delegation.sessionId, synthesisFanoutBatchId) ||
          (!manualRetry &&
            deliveryResults &&
            this.host.core.conversations.queueState(delegation.sessionId).input?.state === 'queued')
        )
          return { kind: 'deferred' as const }
        const leadAdapterKey = runAdapterKey(delegation.sessionId, leadAgentId, null, '')
        const leadAdapterReservation = this.host.core.tryReserveAdapterSlot(leadAdapterKey, {
          agyExecutable: leadAgentId === 'agy' ? prepared.value.executablePaths.agy : undefined,
          admissionClass: manualRetry ? 'foreground' : 'background',
        })
        if (!leadAdapterReservation) {
          return { kind: 'deferred' as const }
        }

        let resumed: ReturnType<
          ConversationRuntimeCore['conversations']['beginDelegationResumeLeadRun']
        >
        const writes = this.host.core.writes
        let ticket: ReturnType<typeof writes.reserveSend>
        let boundRun: AgentRun | undefined
        try {
          prepSignal.throwIfAborted()
          if (
            !expectedHandoff &&
            !resumingPlanDraft &&
            latestSession?.settings.lead.capability !== 'read_only'
          ) {
            const claim = writes.reserve(delegation.sessionId)
            if (claim.kind === 'acquired') ticket = claim.ticket
          }
          // Preparation can outlive a competing claim. Never revert another Lead's link.
          const current = this.host.core.conversations.getRoleDelegation(delegation.id)
          if (!current || current.resumeClaimedAt || current.resumeLeadRunId) {
            leadAdapterReservation.release()
            return { kind: 'done' as const }
          }
          resumed = this.host.core.conversations.beginDelegationResumeLeadRun({
            activeReaderIds: this.host.core.gate.synthesisPeers(
              delegation.sessionId,
              synthesisFanoutBatchId,
            )?.activeReaderIds,
            deliveryResults,
            expectedResultRevision: resultRevision,
            delegationId: delegation.id,
            handoffSourceRefs: handoff.sourceRefs,
            handoffThroughSequence: handoff.throughSequence,
            expectedHandoff,
            writerActiveReadOnly: !ticket,
            bindWriteLease: (run) => {
              prepSignal.throwIfAborted()
              if (
                !ticket ||
                writes.location(run.sessionId)?.cwd !== prepared.value.projectDirectory
              )
                throw new RunOperationConflictError(
                  'The synthesis checkout changed during preparation.',
                )
              ticket.verifyCheckout()
              ticket.bind(run)
              boundRun = run
            },
            trigger:
              manualRetry && !expectedHandoff
                ? 'manual_retry'
                : !manualRetry && deliveryResults
                  ? 'on_result'
                  : 'automatic',
          })
        } catch (error) {
          leadAdapterReservation.release()
          const reason = error instanceof Error ? error.message : 'dispatch_not_started'
          const refreshed = this.host.core.conversations.getRoleDelegation(delegation.id)
          if (refreshed?.resumeLeadRunId) {
            if (
              this.host.tryRevertUnstartedResumeLeadRun({
                sessionId: delegation.sessionId,
                runId: refreshed.resumeLeadRunId,
                delegationId: delegation.id,
                reason,
              })
            ) {
              return { kind: 'done' as const }
            }
            this.host.core.publish(
              this.host.core.conversations.failRun(
                refreshed.resumeLeadRunId,
                'runtime_incompatible',
                reason,
                true,
              ),
            )
            const taskAfter = this.host.core.conversations.collaboration(delegation.sessionId)
            if (taskAfter?.runId === refreshed.resumeLeadRunId) {
              this.host.core.conversations.finishCollaboration(
                refreshed.resumeLeadRunId,
                false,
                reason,
              )
              this.host.core.publish(
                this.host.core.conversations.metadataPatch(delegation.sessionId),
              )
            }
            return { kind: 'done' as const }
          }
          if (expectedHandoff && error instanceof RunOperationConflictError) {
            return { kind: 'deferred' as const }
          }
          this.host.recordResumeFailureAndPause(delegation, reason, 'resume_failed', undefined, {
            deliveryResults,
          })
          return { kind: 'done' as const }
        } finally {
          ticket?.release('rollback')
          if (!resumed && boundRun) writes.releaseUnstarted(boundRun)
        }
        if (!resumed) {
          leadAdapterReservation.release()
          if (!this.host.core.disposed && resumingPlanDraft) {
            this.host.core.publish(this.host.core.conversations.metadataPatch(delegation.sessionId))
          }
          return { kind: 'done' as const }
        }

        const {
          run,
          patch,
          reportRef,
          batchDelegations,
          collaboration,
          collaborationAuthorization,
        } = resumed
        const settledDelegation = resumed.delegation
        let handedOffToExecutor = false
        try {
          const microLedger =
            this.host.core.conversations.buildDelegationMicroLedger(settledDelegation)
          const frozenSettings =
            this.host.core.sessions.findSettingsRevision(run.sessionId, run.settingsRevision) ??
            prepared.value.session.settings
          const activeRoles = resolveActiveRoles(frozenSettings.roles)
          const leadIsReadOnly = run.roleCapability === 'read_only'
          const isPlanningStage =
            (collaborationAuthorization?.stage ?? collaboration?.stage) === 'plan'
          const compactRoster = buildLeadCompactRosterPrompt(activeRoles, {
            leadReadOnly: leadIsReadOnly,
            readOnlyOnly: isPlanningStage || (!expectedHandoff && resumed.strictFrozenResume),
            readOnlyOnlyReason: isPlanningStage ? 'planning' : 'restricted_turn',
          })
          const isResumeThreadUnavailable = (item: typeof settledDelegation): boolean => {
            if (!(item.resumeFromDelegationId || item.resumeFromRunId)) return false
            if (item.status !== 'failed' || !item.specialistRunId) return false
            const itemRun = this.host.core.conversations.findRun(item.specialistRunId)
            if (!itemRun) return false
            return (
              (itemRun.failureKind === 'context_resume_failed' ||
                itemRun.failureKind === 'native_session_occupied') &&
              isConfirmedUnstartedRunFields(itemRun, true) &&
              !this.host.core.conversations.hasCommittedUserStop(itemRun.id)
            )
          }
          const withResumeStatus = (item: typeof settledDelegation) => ({
            ...item,
            resumeThreadUnavailable: isResumeThreadUnavailable(item),
            workspaceChangedDuringReview:
              item.specialistRunId && item.capability === 'read_only'
                ? this.host.core.conversations.readPersistedRunAuditEvidence(
                    item.specialistRunId,
                    item.id,
                  ).workspaceChangedDuringReview
                : undefined,
          })
          const { resolutions, resolution, resumeInstruction } = buildLeadResumePromptPayload({
            batchProgress: resumed.batchProgress,
            settledDelegation: withResumeStatus(settledDelegation),
            delegationOutcome: resumed.delegationOutcome,
            reportRef,
            batchDelegations: batchDelegations?.map((entry) => ({
              delegation: withResumeStatus(entry.delegation),
              reportRef: entry.reportRef,
            })),
            workspaceChanges,
            microLedger,
            leadIsReadOnly,
          })

          const leadPrompt = this.host.core.contextBroker.buildPromptEnvelope({
            sessionId: settledDelegation.sessionId,
            message: {
              id: settledDelegation.rootUserMessageId,
              content: [deliveryGuidance(resumed.intentChanged), resumeInstruction]
                .filter(Boolean)
                .join('\n'),
            },
            comments: [],
            handoff,
            suppressSkillInvocation: true,
          })
          leadPrompt.targetAgentId = run.agentId
          leadPrompt.delegationBatchProgress = resumed.batchProgress
          leadPrompt.triageNotes = this.host.core.conversations.triage.notes(run.id)
          if (compactRoster) leadPrompt.compactRoster = compactRoster
          leadPrompt.delegationResolution = resolution
          if (resolutions.length > 1 || resolution.outcomeCode)
            leadPrompt.delegationResolutions = resolutions
          if (collaboration) leadPrompt.collaboration = collaboration
          if (collaborationAuthorization) {
            leadPrompt.collaborationAuthorization = collaborationAuthorization
          }
          if (collaboration && collaborationBasis) {
            leadPrompt.collaborationBasis = collaborationBasis
          }

          let premarkedPreparing = false
          try {
            this.host.core.liveProjection.setRunPreparing(run.sessionId, run.id, true, 'dispatch', {
              publish: false,
            })
            premarkedPreparing = true
            this.host.publish(patch)
            prepSignal.throwIfAborted()
            releaseSlot()
            void this.host.core.executor.execute(
              run,
              leadPrompt,
              prepared.value.projectDirectory,
              frozenSettings,
              prepared.value.executablePaths,
              leadAdapterReservation,
              undefined,
              expectedHandoff,
            )
            premarkedPreparing = false
            handedOffToExecutor = true
          } catch (error) {
            if (premarkedPreparing) {
              this.host.core.liveProjection.clearRunPreparing(run.sessionId, run.id, {
                publish: false,
              })
              premarkedPreparing = false
            }
            throw error
          }
        } catch (error) {
          if (!handedOffToExecutor) leadAdapterReservation.release()
          const message = error instanceof Error ? error.message : 'dispatch_not_started'
          if (
            !handedOffToExecutor &&
            this.host.tryRevertUnstartedResumeLeadRun({
              sessionId: run.sessionId,
              runId: run.id,
              delegationId: settledDelegation.id,
              reason: message,
              disposition:
                expectedHandoff && error instanceof ClaudeHandoffUnavailableError
                  ? 'defer_handoff'
                  : 'manual_retry',
            })
          ) {
            return { kind: 'done' as const }
          }
          try {
            this.host.publish(
              this.host.core.conversations.failRun(run.id, 'runtime_incompatible', message, false),
            )
            if (collaboration) {
              this.host.core.conversations.finishCollaboration(run.id, false, message)
              this.host.publish(this.host.core.conversations.metadataPatch(run.sessionId))
            }
          } catch {
            // Best-effort durable failure settlement when revert is ineligible.
          }
        } finally {
          if (!handedOffToExecutor && boundRun) writes.releaseUnstarted(boundRun)
        }
        return { kind: 'done' as const }
      },
    )
    resumeOutcome = slotResult.admitted ? slotResult.value : { kind: 'deferred' }

    if (resumeOutcome.kind === 'deferred') {
      restoreManualRetryIfDeferred()
      return false
    }
    if (resumeOutcome.kind === 'done') return true

    // Release any inherited slot before recursing/sleeping on CLI switch or transient prep error.
    inheritedSlot?.release()

    // Retry cleanly if Lead CLI switched mid-prep (either detected in-slot or during a failed prep).
    const latestSession = this.host.core.sessions.find(delegation.sessionId)
    const switchedLeadAgentId =
      resumeOutcome.kind === 'cli_switched'
        ? resumeOutcome.nextLeadAgentId
        : latestSession &&
            latestSession.status !== 'archived' &&
            latestSession.settings.lead.agentId !== leadAgentId
          ? latestSession.settings.lead.agentId
          : undefined
    if (switchedLeadAgentId) {
      if (attempt < 3) {
        return await this.resumeLeadAfterDelegation(
          delegationId,
          attempt + 1,
          prepRetryCount,
          undefined,
          manualRetry,
          deliveryResults,
        )
      }
      this.host.recordResumeFailureAndPause(
        delegation,
        'dispatch_not_started',
        'settings_changed',
        switchedLeadAgentId,
        { deliveryResults },
      )
      return true
    }
    if (resumeOutcome.kind !== 'prep_error') return true

    const diagnosticReason =
      resumeOutcome.code === 'prep_timeout' || resumeOutcome.code === 'handoff_failed'
        ? resumeOutcome.code
        : 'resume_failed'
    if (
      prepRetryCount === 0 &&
      !this.host.core.disposed &&
      !this.host.core.gate.nativeQuitSealed()
    ) {
      const current = this.host.core.conversations.getRoleDelegation(delegation.id)
      const retryBg = current
        ? this.host.core.gate.delegationBackgroundAdmission(current, 'resume_prep')
        : undefined
      if (retryBg?.kind === 'deferred') return false
      const retryExpectedHandoff =
        retryBg?.kind === 'concurrent_read'
          ? retryBg.background
          : retryBg?.kind === 'handoff'
            ? retryBg.target
            : undefined
      const canRetry =
        current &&
        current.resumeClaimedAt === null &&
        !current.resumeLeadRunId &&
        isDelegationResult(current) &&
        !this.host.core.activeExecutions.hasAnyExecution(delegation.sessionId) &&
        retryBg !== undefined &&
        retryBg.kind !== 'blocked' &&
        this.evaluateBatchResumeEffectsState(
          current,
          resumingPlanDraft,
          manualRetry,
          retryExpectedHandoff,
        ) === 'clear' &&
        !this.host.isDelegationBreakerPaused(current)
      if (canRetry) {
        this.host.recordDelegationDiagnostic({
          phase: 'started',
          level: 'info',
          sessionId: delegation.sessionId,
          runId: delegation.specialistRunId ?? delegation.parentRunId,
          delegationId: delegation.id,
          agentId: leadAgentId,
          stage: 'retry_resume',
          reason: diagnosticReason,
        })
        const waited = await this.host.waitForResumeRetryDelay(delegation.sessionId)
        if (!waited) return false
        return await this.resumeLeadAfterDelegation(
          delegationId,
          attempt,
          prepRetryCount + 1,
          undefined,
          manualRetry,
          deliveryResults,
        )
      }
    }
    this.host.recordResumeFailureAndPause(
      delegation,
      resumeOutcome.code === 'role_cli_unavailable' && resumeOutcome.detail
        ? `dispatch_not_started: ${resumeOutcome.detail}`
        : 'dispatch_not_started',
      diagnosticReason,
      leadAgentId,
      { deliveryResults },
    )
    return true
  }
}
