import { orderReadySessions } from '@pact/agent-runtime'
import { isDelegatedReader } from '@pact/contracts'
import {
  LEAD_ROLE_ID,
  isConcurrentReadDelegation,
  isDelegationResult,
  isDelegationEntryUnsettled,
  type AgentRun,
  type RuntimeAgentId,
} from '@pact/contracts'

import type { ConversationRuntimeCore } from '../conversation-runtime-core'
import type { PrepSlotHandle } from './delegation-prep-slots'

import { MAX_AGENT_OPERATIONS, type AdmissionClass } from '../conversation-types'

type ExecutableDelegationCandidate = ReturnType<
  ConversationRuntimeCore['conversations']['listExecutableDelegationCandidates']
>['items'][number]

function parseCandidateClarificationStatus(
  clarificationJson: string | null,
): 'pending_lead' | 'pending_user' | 'answered' | undefined {
  if (!clarificationJson) return undefined
  try {
    const parsed: unknown = JSON.parse(clarificationJson)
    if (parsed && typeof parsed === 'object') {
      const status = Reflect.get(parsed, 'status')
      if (status === 'pending_lead' || status === 'pending_user' || status === 'answered') {
        return status
      }
    }
  } catch {
    return undefined
  }
  return undefined
}

function compareScanCursor(
  left: { readonly createdAt: string; readonly id: string },
  right: { readonly createdAt: string; readonly id: string },
): number {
  if (left.createdAt !== right.createdAt) return left.createdAt < right.createdAt ? -1 : 1
  if (left.id !== right.id) return left.id < right.id ? -1 : 1
  return 0
}

export interface DelegationReconcilerHost {
  readonly core: ConversationRuntimeCore
  readonly lastRefilledSessionId: string | undefined
  setLastRefilledSessionId(sessionId: string): void
  readonly scanCursor: { readonly createdAt: string; readonly id: string } | undefined
  setScanCursor(cursor: { readonly createdAt: string; readonly id: string } | undefined): void
  readonly scanCycleOrigin: { readonly createdAt: string; readonly id: string } | undefined
  setScanCycleOrigin(cursor: { readonly createdAt: string; readonly id: string } | undefined): void
  readonly scanCycleWrapped: boolean
  setScanCycleWrapped(wrapped: boolean): void
  verifyParentTurnForFanoutDispatch(
    sessionId: string,
    parentRunId: string,
  ): 'ready' | 'wait' | 'superseded'
  isAdvancingSession(sessionId: string): boolean
  isAdvancingOrPreparing(sessionId: string): boolean
  hasActivePreparationForDelegation(delegationId: string): boolean
  hasActivePreparationForBatch(sessionId: string, fanoutBatchId: string): boolean
  isDispatchingDelegation(delegationId: string): boolean
  isDelegationBreakerPaused(delegation: {
    readonly id: string
    readonly sessionId: string
    readonly fanoutBatchId?: string | null | undefined
  }): boolean
  hasUnsettledBatchEffectsForClarification(delegation: {
    readonly id: string
    readonly sessionId: string
    readonly fanoutBatchId?: string | null | undefined
  }): boolean
  hasOwnFanoutBatchDraining(sessionId: string, fanoutBatchId: string): boolean
  canStartParallelFanoutSlot(
    sessionId: string,
    fanoutBatchId: string | null | undefined,
    turnWriteAccess: 'read_only' | 'write',
  ): boolean
  tryAcquireReconcilerSlot(
    sessionId: string,
    candidate: ExecutableDelegationCandidate,
    stage: 'clarify' | 'evaluate' | 'dispatch' | 'resume',
    admissionClass: AdmissionClass,
  ): PrepSlotHandle | undefined
  getOrFreezeFanoutContextCutoff(sessionId: string, fanoutBatchId: string): unknown
  delegationAdvanceIdentity(
    delegation: { readonly id: string; readonly fanoutBatchId?: string | null | undefined },
    stage: string,
  ): string
  enqueueSessionAdvance(
    sessionId: string,
    identity: string,
    work: () => Promise<boolean | void>,
    options?: { readonly inheritedSlot?: PrepSlotHandle | undefined },
  ): void
  launchDelegationPreparation(
    delegation: {
      readonly id: string
      readonly sessionId: string
      readonly parentRunId: string
      readonly targetAgentId: RuntimeAgentId
      readonly fanoutBatchId?: string | null | undefined
      readonly turnWriteAccess: 'read_only' | 'write'
    },
    mode: 'evaluate' | 'dispatch',
  ): boolean
  evaluateAndAdvanceDelegation(
    delegationId: string,
    inheritedSlot?: PrepSlotHandle,
  ): Promise<'progressed' | 'stopped' | 'deferred'>
  advanceFanoutBatchAfterSettlement(
    sessionId: string,
    fanoutBatchId: string,
    inheritedSlot?: PrepSlotHandle,
  ): Promise<boolean>
  handleSettledRun(run: AgentRun): Promise<boolean>
  handleSettledClarificationLeadRun(
    leadRun: AgentRun,
    delegation: NonNullable<
      ReturnType<ConversationRuntimeCore['conversations']['getRoleDelegation']>
    >,
  ): Promise<boolean>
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
    diagnosticReason: 'background_work_unconfirmed' | 'background_work_active',
  ): void
  runSilentLeadClarification(delegationId: string, inheritedSlot?: PrepSlotHandle): Promise<boolean>
  dispatchApprovedSpecialist(
    delegationId: string,
    authorization: {
      readonly mode: 'user_approved'
      readonly inheritedSlot?: PrepSlotHandle | undefined
    },
  ): Promise<unknown>
  resumeLeadAfterDelegation(delegationId: string, inheritedSlot?: PrepSlotHandle): Promise<boolean>
}

/**
 * Bounded keyset-paginated scan + fair round-robin multi-session refill scheduler.
 * Runs zero-slot local bookkeeping transitions first, then rotates eligible sessions
 * launching at most one new preparation per session per pass under unified 12/8/4 admission.
 */
export function reconcilePendingDelegationSessions(host: DelegationReconcilerHost): void {
  const { core } = host
  if (core.disposed || core.gate.nativeQuitSealed()) return

  const allCandidates: ExecutableDelegationCandidate[] = []
  const seenCandidateIds = new Set<string>()
  const cycleOrigin = host.scanCycleOrigin ?? host.scanCursor
  let cursor = host.scanCursor
  let wrappedInCycle = host.scanCycleWrapped
  let reachedCycleOrigin = false
  let hasMoreAfterWindow = false
  const maxPages = 8
  for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
    const page = core.conversations.listExecutableDelegationCandidates({
      limit: 128,
      ...(cursor ? { after: cursor } : {}),
    })
    for (const item of page.items) {
      if (!seenCandidateIds.has(item.id)) {
        seenCandidateIds.add(item.id)
        allCandidates.push(item)
      }
    }
    if (page.nextCursor) {
      cursor = page.nextCursor
      if (wrappedInCycle && cycleOrigin && compareScanCursor(cursor, cycleOrigin) >= 0) {
        reachedCycleOrigin = true
        break
      }
      if (pageIndex === maxPages - 1) hasMoreAfterWindow = true
      continue
    }
    // Reached end of table: wrap to head once if we started mid-table so head sessions aren't starved.
    if (cycleOrigin && !wrappedInCycle) {
      wrappedInCycle = true
      cursor = undefined
      continue
    }
    cursor = undefined
    reachedCycleOrigin = true
    break
  }
  host.setScanCursor(hasMoreAfterWindow && !reachedCycleOrigin ? cursor : undefined)
  if (allCandidates.length === 0) {
    host.setScanCycleOrigin(undefined)
    host.setScanCycleWrapped(false)
    return
  }
  core.recovery.preemptSilentNativeChecksForCapacity()

  // One synchronous scan, at most maxPages * 128 entries. Retain only IDs and
  // verdicts; never keep full workflow documents or runs between wake-ups.
  const restartHolds = new Map<
    string,
    { runId?: string | null | undefined; delegationId?: string | null | undefined } | null
  >()
  const observed = new Set<string>()
  const earlyAnchors = new Set<string>()
  const pendingLeadIds = new Set<string>()
  const checkedParents = new Set<string>()
  const bookkeepingSessions = new Set<string>()
  const launchableBySession = new Map<string, ExecutableDelegationCandidate[]>()
  const batchSettledCache = new Map<string, boolean>()
  const parentTurnVerdicts = new Map<string, 'ready' | 'wait' | 'superseded'>()
  const isBatchSettled = (sessionId: string, fanoutBatchId: string): boolean => {
    const cacheKey = `${sessionId}:${fanoutBatchId}`
    const cached = batchSettledCache.get(cacheKey)
    if (cached !== undefined) return cached
    const unsettled = core.conversations
      .listDelegationsForFanoutBatch(sessionId, fanoutBatchId)
      .some(isDelegationEntryUnsettled)
    const settled = !unsettled && !host.hasOwnFanoutBatchDraining(sessionId, fanoutBatchId)
    batchSettledCache.set(cacheKey, settled)
    return settled
  }
  const verifyParentTurn = (
    sessionId: string,
    parentRunId: string,
  ): 'ready' | 'wait' | 'superseded' => {
    const cached = parentTurnVerdicts.get(parentRunId)
    if (cached !== undefined) return cached
    const verdict = host.verifyParentTurnForFanoutDispatch(sessionId, parentRunId)
    parentTurnVerdicts.set(parentRunId, verdict)
    return verdict
  }

  // Pass 1: Zero-slot local bookkeeping transitions & collect launchable candidates per session.
  for (const candidate of allCandidates) {
    if (core.conversations.archives.blocksSession(candidate.sessionId)) continue
    if (
      candidate.fanoutBatchId &&
      candidate.resumeClaimedAt === null &&
      isConcurrentReadDelegation(candidate) &&
      isDelegationResult(candidate) &&
      !observed.has(candidate.fanoutBatchId)
    ) {
      observed.add(candidate.fanoutBatchId)
      const anchor = core.triage?.observe(candidate.sessionId, candidate.fanoutBatchId)
      if (anchor) earlyAnchors.add(anchor)
    }
    const clarificationStatus = parseCandidateClarificationStatus(candidate.clarificationJson)
    if (
      candidate.capability === 'write' &&
      (candidate.status === 'queued_on_turn' || candidate.status === 'approved')
    ) {
      const parent = core.conversations.findRun(candidate.parentRunId)
      if (
        parent?.status === 'completed' &&
        parent.controlDisposition !== 'abandoned' &&
        core.writes.protects(parent)
      ) {
        core.writes.waiting(candidate)
        continue
      }
    }

    if (
      candidate.status === 'queued_on_turn' &&
      !checkedParents.has(candidate.parentRunId) &&
      !bookkeepingSessions.has(candidate.sessionId) &&
      !host.isAdvancingOrPreparing(candidate.sessionId) &&
      !core.executor.isFinalizingWorkspaceChanges(candidate.parentRunId)
    ) {
      checkedParents.add(candidate.parentRunId)
      const parentRun = core.conversations.findRun(candidate.parentRunId)
      if (
        parentRun &&
        (parentRun.nativeEffectsState === 'unknown' ||
          parentRun.controlDisposition === 'abandoned' ||
          ['interrupted', 'failed'].includes(parentRun.status))
      ) {
        bookkeepingSessions.add(candidate.sessionId)
        host.enqueueSessionAdvance(
          candidate.sessionId,
          host.delegationAdvanceIdentity(candidate, 'parent'),
          () => host.handleSettledRun(parentRun),
        )
        continue
      }
    }

    if (
      clarificationStatus === 'pending_lead' &&
      !bookkeepingSessions.has(candidate.sessionId) &&
      !host.isAdvancingOrPreparing(candidate.sessionId)
    ) {
      const existingMicroTurn = core.conversations.findLatestFanoutClarificationLeadRun(
        candidate.sessionId,
        candidate.id,
      )
      if (existingMicroTurn) {
        if (
          !['starting', 'running', 'recovering'].includes(existingMicroTurn.status) &&
          existingMicroTurn.nativeEffectsState !== 'pending' &&
          !core.activeExecutions.getByRunId(existingMicroTurn.id) &&
          !core.nativeObservations.has(existingMicroTurn.id) &&
          !core.executor.isFinalizingWorkspaceChanges(existingMicroTurn.id)
        ) {
          const fullRecord = core.conversations.getRoleDelegation(candidate.id)
          if (fullRecord) {
            bookkeepingSessions.add(candidate.sessionId)
            host.enqueueSessionAdvance(
              candidate.sessionId,
              host.delegationAdvanceIdentity(candidate, 'clarify'),
              () => host.handleSettledClarificationLeadRun(existingMicroTurn, fullRecord),
            )
          }
        }
        continue
      }
    }

    if (
      candidate.status === 'queued_on_turn' ||
      candidate.status === 'approved' ||
      clarificationStatus === 'pending_lead'
    ) {
      let hold = restartHolds.get(candidate.sessionId)
      if (hold === undefined) {
        const task = core.conversations.collaboration(candidate.sessionId)
        hold =
          task &&
          !task.ending &&
          task.status !== 'complete' &&
          task.automation === 'paused' &&
          task.pauseReason === 'restart'
            ? { runId: task.runId, delegationId: task.awaitingDelegationId }
            : null
        restartHolds.set(candidate.sessionId, hold)
      }
      if (hold && (hold.runId === candidate.parentRunId || hold.delegationId === candidate.id))
        continue
    }

    if (
      candidate.status === 'running' &&
      candidate.specialistRunId &&
      clarificationStatus !== 'pending_lead' &&
      clarificationStatus !== 'pending_user' &&
      !bookkeepingSessions.has(candidate.sessionId) &&
      !host.isAdvancingSession(candidate.sessionId) &&
      !core.activeExecutions.getByRunId(candidate.specialistRunId) &&
      !core.executor.isFinalizingWorkspaceChanges(candidate.specialistRunId)
    ) {
      const specialistRun = core.conversations.findRun(candidate.specialistRunId)
      if (
        specialistRun &&
        !['starting', 'running', 'recovering'].includes(specialistRun.status) &&
        specialistRun.nativeEffectsState !== 'pending'
      ) {
        bookkeepingSessions.add(candidate.sessionId)
        host.enqueueSessionAdvance(
          candidate.sessionId,
          host.delegationAdvanceIdentity(candidate, 'settle'),
          () => host.handleSettledRun(specialistRun),
        )
        continue
      }
    }

    if (
      clarificationStatus === 'pending_lead' &&
      !bookkeepingSessions.has(candidate.sessionId) &&
      !host.isAdvancingOrPreparing(candidate.sessionId) &&
      !core.gate.deferAutoResume(candidate.sessionId)
    ) {
      const clarifyBg = core.gate.delegationBackgroundAdmission(candidate, 'read')
      if (clarifyBg.kind === 'blocked' && clarifyBg.reason === 'background_work_unconfirmed') {
        const converged = core.conversations.cancelUnstartedDelegationsForParentRun(
          candidate.parentRunId,
          'background_effects_uncertain',
        )
        if (converged) {
          core.publish(converged)
          bookkeepingSessions.add(candidate.sessionId)
        }
        continue
      }
    }

    if (
      isDelegationResult(candidate) &&
      candidate.resumeClaimedAt === null &&
      !bookkeepingSessions.has(candidate.sessionId) &&
      !host.isAdvancingOrPreparing(candidate.sessionId) &&
      !core.activeExecutions.hasAnyExecution(candidate.sessionId)
    ) {
      const specialistRun = candidate.specialistRunId
        ? core.conversations.findRun(candidate.specialistRunId)
        : undefined
      if (
        specialistRun?.nativeEffectsState === 'unknown' &&
        specialistRun.controlDisposition !== 'abandoned'
      ) {
        const batchSettled =
          !candidate.fanoutBatchId || isBatchSettled(candidate.sessionId, candidate.fanoutBatchId)
        if (batchSettled) {
          bookkeepingSessions.add(candidate.sessionId)
          host.recordResumeFailureAndPause(
            candidate,
            'background_work_unconfirmed',
            'background_work_unconfirmed',
          )
          continue
        }
      }
      const resumeBg = core.gate.delegationBackgroundAdmission(candidate, 'resume_prep')
      if (
        resumeBg.kind === 'blocked' &&
        (!candidate.fanoutBatchId ||
          (!host.hasActivePreparationForBatch(candidate.sessionId, candidate.fanoutBatchId) &&
            isBatchSettled(candidate.sessionId, candidate.fanoutBatchId))) &&
        (!candidate.specialistRunId ||
          (!core.executor.isFinalizingWorkspaceChanges(candidate.specialistRunId) &&
            specialistRun?.nativeEffectsState !== 'pending'))
      ) {
        bookkeepingSessions.add(candidate.sessionId)
        host.recordResumeFailureAndPause(candidate, resumeBg.reason, resumeBg.reason)
        continue
      }
    }

    if (clarificationStatus === 'pending_user') continue
    if (candidate.status === 'running' && clarificationStatus !== 'pending_lead') continue
    if (
      host.hasActivePreparationForDelegation(candidate.id) ||
      host.isDispatchingDelegation(candidate.id)
    ) {
      continue
    }

    if (clarificationStatus === 'pending_lead') pendingLeadIds.add(candidate.id)
    const list = launchableBySession.get(candidate.sessionId)
    if (list) list.push(candidate)
    else launchableBySession.set(candidate.sessionId, [candidate])
  }

  if (launchableBySession.size === 0) {
    if (
      hasMoreAfterWindow &&
      !reachedCycleOrigin &&
      bookkeepingSessions.size === 0 &&
      core.gate.availableSlots('background') > 0
    ) {
      host.setScanCycleOrigin(cycleOrigin)
      host.setScanCycleWrapped(wrappedInCycle)
      core.collaboration.schedulePendingRoutedContinuations()
    } else {
      host.setScanCycleOrigin(undefined)
      host.setScanCycleWrapped(false)
    }
    return
  }

  // Reserve a clarification slot before a due result can take the exclusive Lead slot.
  if (pendingLeadIds.size)
    for (const candidates of launchableBySession.values())
      candidates.sort((a, b) => Number(pendingLeadIds.has(b.id)) - Number(pendingLeadIds.has(a.id)))
  // Pass 2: Fair round-robin refill across eligible sessions (1 launch per session per pass).
  const sessionOrder = orderReadySessions(
    [...launchableBySession.keys()],
    host.lastRefilledSessionId,
  )

  const sessionCursors = new Map<string, number>()
  const exclusiveScheduledSessions = new Set<string>(bookkeepingSessions)
  const maxRounds = MAX_AGENT_OPERATIONS * 2
  let anyProgress = false

  for (let round = 0; round < maxRounds; round += 1) {
    if (core.gate.availableSlots('background') <= 0) {
      break
    }
    let roundProgress = false
    for (const sessionId of sessionOrder) {
      if (exclusiveScheduledSessions.has(sessionId) || host.isAdvancingSession(sessionId)) {
        continue
      }
      const candidates = launchableBySession.get(sessionId)
      if (!candidates) continue
      let idx = sessionCursors.get(sessionId) ?? 0
      while (idx < candidates.length) {
        const candidate = candidates[idx]!
        idx += 1
        if (
          host.hasActivePreparationForDelegation(candidate.id) ||
          host.isDispatchingDelegation(candidate.id)
        ) {
          continue
        }
        const clarificationStatus = parseCandidateClarificationStatus(candidate.clarificationJson)
        const activeInSession = core.activeExecutions.forSession(sessionId)
        const pendingLeadCompatible =
          clarificationStatus === 'pending_lead' &&
          !activeInSession.some((entry) => (entry.run.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID) &&
          (activeInSession.length === 0 ||
            (Boolean(candidate.fanoutBatchId) &&
              activeInSession.every(
                (entry) =>
                  entry.run.fanoutBatchId === candidate.fanoutBatchId &&
                  entry.run.turnWriteAccess === 'read_only',
              )))

        if (clarificationStatus === 'pending_lead') {
          if (!pendingLeadCompatible || host.isDelegationBreakerPaused(candidate)) continue
          const clarifyBg = core.gate.delegationBackgroundAdmission(candidate, 'read')
          if (
            clarifyBg.kind === 'blocked' ||
            clarifyBg.kind === 'deferred' ||
            host.isAdvancingOrPreparing(sessionId) ||
            host.hasUnsettledBatchEffectsForClarification(candidate)
          ) {
            continue
          }
          if (candidate.specialistRunId) {
            const specRun = core.conversations.findRun(candidate.specialistRunId)
            if (
              specRun?.nativeEffectsState === 'unknown' &&
              specRun.controlDisposition !== 'abandoned'
            ) {
              continue
            }
          }
          const slot = host.tryAcquireReconcilerSlot(sessionId, candidate, 'clarify', 'background')
          if (!slot) continue
          exclusiveScheduledSessions.add(sessionId)
          host.enqueueSessionAdvance(
            sessionId,
            host.delegationAdvanceIdentity(candidate, 'clarify'),
            () => host.runSilentLeadClarification(candidate.id, slot),
            { inheritedSlot: slot },
          )
          host.setLastRefilledSessionId(sessionId)
          roundProgress = true
          break
        }

        if (candidate.status === 'queued_on_turn' || candidate.status === 'approved') {
          if (candidate.capability === 'write' && core.gate.hasPreparingMainInstruction(sessionId))
            continue
          if (host.isDelegationBreakerPaused(candidate)) continue
          const isQueued = candidate.status === 'queued_on_turn'
          if (isQueued) {
            const parentVerdict = verifyParentTurn(sessionId, candidate.parentRunId)
            if (parentVerdict !== 'ready') continue
          } else {
            if (core.executor.isFinalizingWorkspaceChanges(candidate.parentRunId)) continue
          }
          const isParallelReadOnly =
            Boolean(candidate.fanoutBatchId) && candidate.turnWriteAccess === 'read_only'
          if (core.gate.delegationBackgroundBlocked(candidate)) continue
          if (isParallelReadOnly && candidate.fanoutBatchId) {
            if (
              !host.canStartParallelFanoutSlot(
                sessionId,
                candidate.fanoutBatchId,
                candidate.turnWriteAccess,
              )
            ) {
              continue
            }
            host.getOrFreezeFanoutContextCutoff(sessionId, candidate.fanoutBatchId)
            if (host.launchDelegationPreparation(candidate, isQueued ? 'evaluate' : 'dispatch')) {
              host.setLastRefilledSessionId(sessionId)
              roundProgress = true
              break
            }
            continue
          }
          const writer = candidate.capability === 'write'
          const liveWriter = writer ? undefined : core.gate.liveWriterId(sessionId)
          if (
            activeInSession.some(({ run }) =>
              writer ? !isDelegatedReader(run) : run.id !== liveWriter,
            ) ||
            host.isAdvancingOrPreparing(sessionId)
          )
            continue
          // Only probe the checkout here. Claim the fair preparation slot synchronously,
          // then reserve checkout and recorder at the final SQLite launch boundary.
          if (writer) {
            const task = core.conversations.getRoleDelegation(candidate.id)
            if (!task) continue
            if (
              !core.writes.canPrepare(
                task,
                task.approvalPrompt?.baseKind === 'write_non_git' ? false : undefined,
              )
            ) {
              core.writes.waiting(task)
              continue
            }
          }
          const admissionClass: AdmissionClass = 'background'
          const slot = host.tryAcquireReconcilerSlot(
            sessionId,
            candidate,
            isQueued ? 'evaluate' : 'dispatch',
            admissionClass,
          )
          if (!slot) continue
          exclusiveScheduledSessions.add(sessionId)
          if (isQueued) {
            host.enqueueSessionAdvance(
              sessionId,
              host.delegationAdvanceIdentity(candidate, 'evaluate'),
              async () =>
                (await host.evaluateAndAdvanceDelegation(candidate.id, slot)) !== 'deferred',
              { inheritedSlot: slot },
            )
          } else {
            host.enqueueSessionAdvance(
              sessionId,
              host.delegationAdvanceIdentity(candidate, 'dispatch'),
              async () => {
                const patch = await host.dispatchApprovedSpecialist(candidate.id, {
                  mode: 'user_approved',
                  inheritedSlot: slot,
                })
                return patch !== undefined
              },
              { inheritedSlot: slot },
            )
          }
          host.setLastRefilledSessionId(sessionId)
          roundProgress = true
          break
        }

        if (isDelegationResult(candidate) && candidate.resumeClaimedAt === null) {
          const resumeBg = core.gate.delegationBackgroundAdmission(candidate, 'resume_prep')
          if (
            core.gate.deferAutoResume(
              sessionId,
              isConcurrentReadDelegation(candidate) ? candidate.fanoutBatchId : undefined,
            ) ||
            host.isAdvancingOrPreparing(sessionId) ||
            resumeBg.kind === 'blocked' ||
            resumeBg.kind === 'deferred'
          ) {
            continue
          }
          if (candidate.fanoutBatchId) {
            if (host.hasActivePreparationForBatch(sessionId, candidate.fanoutBatchId)) {
              continue
            }
            if (
              !earlyAnchors.has(candidate.id) &&
              !isBatchSettled(sessionId, candidate.fanoutBatchId)
            ) {
              continue
            }
          }
          if (candidate.specialistRunId) {
            if (core.executor.isFinalizingWorkspaceChanges(candidate.specialistRunId)) {
              continue
            }
            const specialistRun = core.conversations.findRun(candidate.specialistRunId)
            if (specialistRun?.nativeEffectsState === 'pending') continue
          }
          const slot = host.tryAcquireReconcilerSlot(sessionId, candidate, 'resume', 'background')
          if (!slot) continue
          exclusiveScheduledSessions.add(sessionId)
          host.enqueueSessionAdvance(
            sessionId,
            host.delegationAdvanceIdentity(candidate, 'resume'),
            () =>
              candidate.fanoutBatchId
                ? host.advanceFanoutBatchAfterSettlement(sessionId, candidate.fanoutBatchId, slot)
                : host.resumeLeadAfterDelegation(candidate.id, slot),
            { inheritedSlot: slot },
          )
          host.setLastRefilledSessionId(sessionId)
          roundProgress = true
          break
        }
      }
      sessionCursors.set(sessionId, idx)
    }
    if (roundProgress) anyProgress = true
    else break
  }
  if (
    hasMoreAfterWindow &&
    !reachedCycleOrigin &&
    !anyProgress &&
    bookkeepingSessions.size === 0 &&
    core.gate.availableSlots('background') > 0
  ) {
    host.setScanCycleOrigin(cycleOrigin)
    host.setScanCycleWrapped(wrappedInCycle)
    core.collaboration.schedulePendingRoutedContinuations()
  } else {
    host.setScanCycleOrigin(undefined)
    host.setScanCycleWrapped(false)
  }
}
