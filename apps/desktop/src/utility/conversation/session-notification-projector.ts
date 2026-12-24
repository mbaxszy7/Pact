import type {
  SessionNotificationDelegationPromptFact,
  SessionNotificationDirectFanoutFact,
  SessionNotificationResumeFailureFact,
} from '@pact/persistence'

import {
  decodeDelegationResumeFailure,
  type ConversationPatch,
  type LoopBreakerState,
  type RuntimeAgentId,
  type SessionNotificationCategory,
  type SessionNotificationEvent,
} from '@pact/contracts'

export interface SessionNotificationObserveContext {
  readonly hasExecutableDelegationWork?: boolean | undefined
  readonly awaitingUserPrompts?: readonly SessionNotificationDelegationPromptFact[] | undefined
  readonly resumeFailure?: SessionNotificationResumeFailureFact | undefined
  readonly delegatedParentRunIds?: ReadonlySet<string> | undefined
  readonly pendingRevertResumeRunIds?: ReadonlySet<string> | undefined
  readonly latestRunIsInternalSubRun?: boolean | undefined
  readonly directFanoutBatches?:
    | ReadonlyMap<string, SessionNotificationDirectFanoutFact>
    | undefined
  readonly pendingDirectFanoutBatchIds?: ReadonlySet<string> | undefined
  readonly abortedDirectFanoutBatchIds?: ReadonlySet<string> | undefined
  readonly loopBreaker?: LoopBreakerState | undefined
}

interface DeferredRunOutcome {
  readonly runId: string
  readonly category: 'completed' | 'failure'
  readonly agentId: RuntimeAgentId
}

interface SessionNotificationState {
  initialized: boolean
  status: ConversationPatch['session']['status'] | undefined
  activity: ConversationPatch['session']['activity']['state'] | undefined
  pendingInteractionIds: Set<string>
  runStates: Map<string, ConversationPatch['runs'][number]['status']>
  userStoppedRunId: string | undefined
  collaborationNeedsId: string | undefined
  collaborationFailureId: string | undefined
  collaborationCompletedId: string | undefined
  collaborationCompletedRunId: string | undefined
  delegationNeedsId: string | undefined
  delegationNeedsKeys: Set<string>
  delegationFailureId: string | undefined
  loopBreakerId: string | undefined
  deferredRunOutcome: DeferredRunOutcome | undefined
  needsId: string | undefined
  lastSeenAt: number
}

const MAX_TRACKED_SESSIONS = 256
const MAX_TRACKED_BYTES = 512 * 1024
const MAX_TRACKED_RUNS = 64
const TRACKED_SESSION_TTL_MS = 24 * 60 * 60 * 1000
const TERMINAL_STATUSES = new Set<ConversationPatch['session']['status']>([
  'draft',
  'idle',
  'completed',
  'paused',
  'archived',
])

const COLLABORATION_WORKING_STATUSES = new Set<ConversationPatch['session']['status']>([
  'discussing',
  'building',
  'reviewing',
])

const NEEDS_STATUSES = new Set<ConversationPatch['session']['status']>([
  'plan_ready',
  'waiting_for_user',
])

function latestRun(patch: ConversationPatch) {
  if (patch.latestRunId) return patch.runs.find((run) => run.id === patch.latestRunId)
  return patch.runs.at(-1)
}

function isRunCompletionSettled(run: ConversationPatch['runs'][number]): boolean {
  return (
    run.status === 'completed' &&
    run.steerSummary?.settled !== false &&
    run.nativeEffectsState !== 'pending' &&
    run.nativeEffectsState !== 'unknown'
  )
}

function isAbnormalRunStatus(
  status: ConversationPatch['runs'][number]['status'] | undefined,
): boolean {
  return status === 'failed' || status === 'interrupted'
}

function isRunAbnormalFailure(run: ConversationPatch['runs'][number]): boolean {
  return isAbnormalRunStatus(run.status) && run.failureKind !== 'user_stopped'
}

function isAbnormalActivity(
  activity: ConversationPatch['session']['activity']['state'] | undefined,
): boolean {
  return activity === 'error' || activity === 'interrupted'
}

export function isInternalSubRun(
  run: Pick<ConversationPatch['runs'][number], 'delegationId' | 'runPurpose'>,
): boolean {
  return (
    Boolean(run.delegationId) ||
    run.runPurpose === 'delegated_specialist' ||
    run.runPurpose === 'delegation_clarification' ||
    run.runPurpose === 'incremental_triage'
  )
}

function isDirectFanoutRun(
  run: Pick<ConversationPatch['runs'][number], 'delegationId' | 'runPurpose' | 'fanoutBatchId'>,
): boolean {
  return !isInternalSubRun(run) && Boolean(run.fanoutBatchId)
}

function deriveFallbackDirectFanoutBatches(
  runs: ConversationPatch['runs'],
): Map<string, SessionNotificationDirectFanoutFact> {
  const grouped = new Map<string, Array<ConversationPatch['runs'][number]>>()
  for (const run of runs) {
    if (!isDirectFanoutRun(run) || !run.fanoutBatchId) continue
    const list = grouped.get(run.fanoutBatchId) ?? []
    list.push(run)
    grouped.set(run.fanoutBatchId, list)
  }
  const out = new Map<string, SessionNotificationDirectFanoutFact>()
  for (const [batchId, members] of grouped) {
    const distinctAgents = new Set<RuntimeAgentId>(members.map((member) => member.agentId))
    out.set(batchId, {
      batchId,
      hasUnsettledMember: members.some(
        (member) =>
          member.status === 'starting' ||
          member.status === 'running' ||
          member.status === 'recovering' ||
          member.nativeEffectsState === 'pending' ||
          member.nativeEffectsState === 'unknown' ||
          member.steerSummary?.settled === false,
      ),
      hasAbnormalFailure: members.some(
        (member) =>
          isAbnormalRunStatus(member.status) &&
          member.failureKind !== 'user_stopped' &&
          member.failureKind !== 'lead_cancelled',
      ),
      allUserStopped: members.every(
        (member) =>
          member.failureKind === 'user_stopped' || member.failureKind === 'lead_cancelled',
      ),
      hasUserStoppedMember: members.some(
        (member) =>
          member.failureKind === 'user_stopped' || member.failureKind === 'lead_cancelled',
      ),
      hasCompletedMember: members.some((member) => member.status === 'completed'),
      agentId: distinctAgents.size === 1 ? members[0]!.agentId : undefined,
    })
  }
  return out
}

function delegationNeedsId(promptKey: string): string {
  return `delegation-needs:${promptKey}`
}

function delegationFailureId(key: string): string {
  return `delegation-failure:${key}`
}

function loopBreakerNotificationId(sessionId: string, updatedAt: string | undefined): string {
  return `loop-breaker:${sessionId}:${updatedAt ?? 'paused'}`
}

function hasRoutedContinuation(patch: ConversationPatch): boolean {
  if (patch.pendingRoutedContinuation !== undefined) return patch.pendingRoutedContinuation
  return patch.messages.some(
    (change) => change.message.role === 'user' && Boolean(change.message.pendingAgentId),
  )
}

function priority(category: SessionNotificationCategory): number {
  return category === 'needs_input' ? 3 : category === 'failure' ? 2 : 1
}

function notificationTitle(patch: ConversationPatch): string {
  return patch.session.title.slice(0, 120) || 'Session'
}

function collaborationNeedsId(
  notification: NonNullable<ConversationPatch['collaborationNotification']>,
): string {
  return `collab-needs:${notification.taskId}:${notification.revision}`
}

function collaborationFailureId(
  notification: NonNullable<ConversationPatch['collaborationNotification']>,
  sessionId: string,
): string {
  // Match the ordinary Run failure identity so the same terminal fact can only
  // produce one notification even if both projections arrive in separate Patches.
  return `failure:${sessionId}:${notification.runId}`
}

function collaborationCompletedId(
  notification: NonNullable<ConversationPatch['collaborationNotification']>,
): string {
  return `collab-completed:${notification.taskId}:${notification.runId}`
}

function raise(
  patch: ConversationPatch,
  id: string,
  category: SessionNotificationCategory,
  agentId: ConversationPatch['session']['activity']['agentId'],
): SessionNotificationEvent {
  const placeholder = patch.session.titlePlaceholderKind
  return {
    kind: 'raise',
    id,
    sessionId: patch.sessionId,
    sessionTitle: notificationTitle(patch),
    ...(placeholder ? { sessionTitlePlaceholderKind: placeholder } : {}),
    ...(agentId ? { agentId } : {}),
    category,
    priority: priority(category),
    createdAt: new Date().toISOString(),
  }
}

/**
 * Projects durable Conversation transitions into compact notification events.
 * It intentionally observes only non-progress Patches and suppresses the first
 * observation of a Session, so startup, history reads and re-subscriptions do
 * not replay old completions.
 */
export class SessionNotificationProjector {
  private readonly sessions = new Map<string, SessionNotificationState>()

  observe(
    patch: ConversationPatch,
    progress: boolean,
    context?: SessionNotificationObserveContext,
  ): SessionNotificationEvent[] {
    if (progress) return []
    this.pruneSessions()
    const awaitingUserPrompts = context?.awaitingUserPrompts ?? []
    const resumeFailure = context?.resumeFailure
    const isLoopBreakerResumeFailure = Boolean(
      resumeFailure &&
      decodeDelegationResumeFailure(resumeFailure.reason).code === 'loop_breaker_paused',
    )
    const delegatedParentRunIds = context?.delegatedParentRunIds
    const pendingRevertResumeRunIds = context?.pendingRevertResumeRunIds
    const hasExecutableDelegationWork = Boolean(context?.hasExecutableDelegationWork)
    const pendingDirectFanoutBatchIds = context?.pendingDirectFanoutBatchIds
    const abortedDirectFanoutBatchIds = context?.abortedDirectFanoutBatchIds
    const directFanoutBatches =
      context?.directFanoutBatches ?? deriveFallbackDirectFanoutBatches(patch.runs)
    const loopBreaker = context?.loopBreaker ?? patch.loopBreaker
    const loopBreakerPaused = loopBreaker?.status === 'paused_for_user'
    const previous = this.sessions.get(patch.sessionId)
    if (!previous) {
      this.makeRoom()
      const pendingInteractionIds = new Set(
        (patch.pendingNativeInteractions ?? []).map((interaction) => interaction.request.id),
      )
      const collaboration = patch.collaborationNotification
      const collaborationNeeds = collaboration?.state === 'needs_user'
      const collaborationFailure = collaboration?.state === 'failure'
      const collaborationContinues =
        collaboration?.state === 'working' || collaboration?.state === 'auto_continue'
      const initialDelegationNeedsId =
        awaitingUserPrompts.length > 0
          ? delegationNeedsId(awaitingUserPrompts[0]!.promptKey)
          : undefined
      const initialDelegationNeedsKeys = new Set(
        awaitingUserPrompts.map((prompt) => prompt.promptKey),
      )
      const initialLoopBreakerId = loopBreakerPaused
        ? loopBreakerNotificationId(patch.sessionId, loopBreaker?.updatedAt)
        : undefined
      const initialDelegationFailureId =
        resumeFailure && !isLoopBreakerResumeFailure
          ? delegationFailureId(resumeFailure.key)
          : undefined
      const sessionNeedsPrompt =
        NEEDS_STATUSES.has(patch.session.status) ||
        patch.session.activity.state === 'waiting_for_user'
      const needsId =
        sessionNeedsPrompt &&
        pendingInteractionIds.size === 0 &&
        !collaborationNeeds &&
        !collaborationFailure &&
        !collaborationContinues &&
        !initialDelegationNeedsId &&
        !initialLoopBreakerId
          ? `needs:${patch.sessionId}:${patch.session.updatedAt}`
          : undefined
      const userStoppedRun = patch.runs.findLast((run) => run.failureKind === 'user_stopped')
      const events: SessionNotificationEvent[] = []
      // On first observation of a Session, only live native prompts raise immediately;
      // historical settled failure, completion, delegation prompts, breaker pause and
      // plan-ready states are recorded as baseline.
      for (const interaction of patch.pendingNativeInteractions ?? []) {
        events.push(
          raise(
            patch,
            `native:${patch.sessionId}:${interaction.request.id}`,
            'needs_input',
            interaction.agentId,
          ),
        )
      }
      const collaborationNeedsEventId =
        collaboration?.state === 'needs_user' ? collaborationNeedsId(collaboration) : undefined
      const collaborationFailureEventId =
        collaboration?.state === 'failure'
          ? collaborationFailureId(collaboration, patch.sessionId)
          : undefined
      const initialRunStates = new Map<string, ConversationPatch['runs'][number]['status']>()
      for (const run of patch.runs) {
        if (isDirectFanoutRun(run)) continue
        const initialStatus =
          !isInternalSubRun(run) && run.status === 'completed' && !isRunCompletionSettled(run)
            ? 'running'
            : run.status
        initialRunStates.set(run.id, initialStatus)
      }
      for (const [batchId, batchFact] of directFanoutBatches) {
        const patchHasUnsettledSteer = patch.runs.some(
          (run) =>
            !isInternalSubRun(run) &&
            run.fanoutBatchId === batchId &&
            run.steerSummary?.settled === false,
        )
        const batchPending =
          Boolean(pendingDirectFanoutBatchIds?.has(batchId)) ||
          batchFact.hasUnsettledMember ||
          patchHasUnsettledSteer
        initialRunStates.set(
          `fanout:${batchId}`,
          batchPending
            ? 'running'
            : batchFact.allUserStopped ||
                batchFact.hasUserStoppedMember ||
                abortedDirectFanoutBatchIds?.has(batchId)
              ? 'interrupted'
              : batchFact.hasAbnormalFailure
                ? 'failed'
                : 'completed',
        )
      }
      this.sessions.set(patch.sessionId, {
        initialized: true,
        status: patch.session.status,
        activity: patch.session.activity.state,
        pendingInteractionIds,
        runStates: initialRunStates,
        userStoppedRunId: userStoppedRun?.id,
        collaborationNeedsId: collaborationNeedsEventId,
        collaborationFailureId: collaborationFailureEventId,
        collaborationCompletedId:
          collaboration?.state === 'complete' ? collaborationCompletedId(collaboration) : undefined,
        collaborationCompletedRunId:
          collaboration?.state === 'complete' ? collaboration.runId : undefined,
        delegationNeedsId: initialDelegationNeedsId,
        delegationNeedsKeys: initialDelegationNeedsKeys,
        delegationFailureId: initialDelegationFailureId,
        loopBreakerId: initialLoopBreakerId,
        deferredRunOutcome: undefined,
        needsId,
        lastSeenAt: Date.now(),
      })
      this.enforceBudget()
      return events
    }

    const events: SessionNotificationEvent[] = []
    const nextPending = new Set(
      (patch.pendingNativeInteractions ?? []).map((interaction) => interaction.request.id),
    )
    if (patch.pendingNativeInteractions) {
      for (const id of previous.pendingInteractionIds) {
        if (nextPending.has(id)) continue
        events.push({
          kind: 'revoke',
          id: `native:${patch.sessionId}:${id}`,
          sessionId: patch.sessionId,
        })
      }
      for (const interaction of patch.pendingNativeInteractions) {
        const id = interaction.request.id
        if (previous.pendingInteractionIds.has(id)) continue
        events.push(
          raise(patch, `native:${patch.sessionId}:${id}`, 'needs_input', interaction.agentId),
        )
      }
    }

    const collaboration = patch.collaborationNotification
    const collaborationNeeds = collaboration?.state === 'needs_user'
    const collaborationFailure = collaboration?.state === 'failure'
    const collaborationComplete = collaboration?.state === 'complete'
    const collaborationContinues =
      collaboration?.state === 'working' || collaboration?.state === 'auto_continue'
    let emittedCollaborationFailure = false
    if (collaborationNeeds && collaboration) {
      const id = collaborationNeedsId(collaboration)
      if (previous.collaborationNeedsId !== id) {
        if (previous.collaborationNeedsId)
          events.push({
            kind: 'revoke',
            id: previous.collaborationNeedsId,
            sessionId: patch.sessionId,
          })
        events.push(
          raise(patch, id, 'needs_input', collaboration.agentId ?? patch.session.activity.agentId),
        )
        previous.collaborationNeedsId = id
      }
    } else if (previous.collaborationNeedsId) {
      events.push({
        kind: 'revoke',
        id: previous.collaborationNeedsId,
        sessionId: patch.sessionId,
      })
      previous.collaborationNeedsId = undefined
    }
    if (collaborationFailure && collaboration) {
      const id = collaborationFailureId(collaboration, patch.sessionId)
      if (previous.collaborationFailureId !== id) {
        events.push(
          raise(patch, id, 'failure', collaboration.agentId ?? patch.session.activity.agentId),
        )
        previous.collaborationFailureId = id
      }
      emittedCollaborationFailure = true
    }
    if (collaborationComplete && collaboration) {
      const id = collaborationCompletedId(collaboration)
      if (previous.collaborationCompletedId !== id) {
        events.push(
          raise(patch, id, 'completed', collaboration.agentId ?? patch.session.activity.agentId),
        )
        previous.collaborationCompletedId = id
      }
      previous.collaborationCompletedRunId = collaboration.runId
    }

    const nextPromptKeys = new Set(awaitingUserPrompts.map((prompt) => prompt.promptKey))
    if (awaitingUserPrompts.length === 0) {
      if (previous.delegationNeedsId) {
        events.push({
          kind: 'revoke',
          id: previous.delegationNeedsId,
          sessionId: patch.sessionId,
        })
        previous.delegationNeedsId = undefined
      }
      previous.delegationNeedsKeys.clear()
    } else {
      const hasOverlap = [...nextPromptKeys].some((key) => previous.delegationNeedsKeys.has(key))
      if (!previous.delegationNeedsId || !hasOverlap) {
        if (previous.delegationNeedsId) {
          events.push({
            kind: 'revoke',
            id: previous.delegationNeedsId,
            sessionId: patch.sessionId,
          })
        }
        const primaryPrompt = awaitingUserPrompts[0]!
        const id = delegationNeedsId(primaryPrompt.promptKey)
        events.push(raise(patch, id, 'needs_input', primaryPrompt.agentId))
        previous.delegationNeedsId = id
      }
      previous.delegationNeedsKeys = nextPromptKeys
    }

    const status = patch.session.status
    const activity = patch.session.activity.state
    const run = latestRun(patch)

    if (loopBreakerPaused) {
      const id = loopBreakerNotificationId(patch.sessionId, loopBreaker?.updatedAt)
      if (previous.loopBreakerId !== id) {
        if (previous.loopBreakerId) {
          events.push({
            kind: 'revoke',
            id: previous.loopBreakerId,
            sessionId: patch.sessionId,
          })
        }
        events.push(raise(patch, id, 'needs_input', patch.session.activity.agentId ?? run?.agentId))
        previous.loopBreakerId = id
      }
    } else if (previous.loopBreakerId) {
      events.push({
        kind: 'revoke',
        id: previous.loopBreakerId,
        sessionId: patch.sessionId,
      })
      previous.loopBreakerId = undefined
    }

    const delegationNeedsActive = Boolean(previous.delegationNeedsId)
    const loopBreakerActive = Boolean(previous.loopBreakerId)
    const sessionNeedsPrompt = NEEDS_STATUSES.has(status) || activity === 'waiting_for_user'
    let emittedNeeds = false

    if (collaborationNeeds || nextPending.size > 0 || delegationNeedsActive || loopBreakerActive) {
      if (previous.needsId) {
        events.push({ kind: 'revoke', id: previous.needsId, sessionId: patch.sessionId })
        previous.needsId = undefined
      }
      emittedNeeds = true
    } else if (collaborationFailure || collaborationContinues || collaborationComplete) {
      if (previous.needsId) {
        events.push({ kind: 'revoke', id: previous.needsId, sessionId: patch.sessionId })
        previous.needsId = undefined
      }
    } else if (
      sessionNeedsPrompt &&
      (previous.status !== status || previous.activity !== activity)
    ) {
      const id = `needs:${patch.sessionId}:${patch.session.updatedAt}`
      if (previous.needsId && previous.needsId !== id)
        events.push({ kind: 'revoke', id: previous.needsId, sessionId: patch.sessionId })
      events.push(raise(patch, id, 'needs_input', patch.session.activity.agentId))
      previous.needsId = id
      emittedNeeds = true
    } else if (!sessionNeedsPrompt && previous.needsId) {
      events.push({ kind: 'revoke', id: previous.needsId, sessionId: patch.sessionId })
      previous.needsId = undefined
    }

    const stoppedRunInPatch = patch.runs.findLast(
      (changedRun) => changedRun.failureKind === 'user_stopped',
    )
    if (stoppedRunInPatch) {
      previous.userStoppedRunId = stoppedRunInPatch.id
    } else if (patch.latestRunId && patch.latestRunId !== previous.userStoppedRunId) {
      previous.userStoppedRunId = undefined
    }
    const awaitingUser =
      sessionNeedsPrompt ||
      nextPending.size > 0 ||
      collaborationNeeds ||
      delegationNeedsActive ||
      loopBreakerActive
    const routedPending = hasRoutedContinuation(patch)
    const userStopped =
      Boolean(stoppedRunInPatch) ||
      (run !== undefined && run.id === previous.userStoppedRunId) ||
      (patch.latestRunId !== undefined && patch.latestRunId === previous.userStoppedRunId)
    const hasActiveRun =
      activity === 'agent_working' ||
      activity === 'recovering' ||
      patch.runs.some(
        (changedRun) =>
          changedRun.status === 'starting' ||
          changedRun.status === 'running' ||
          changedRun.status === 'recovering',
      )
    const hasPendingDirectFanout = (pendingDirectFanoutBatchIds?.size ?? 0) > 0
    const working = hasActiveRun || hasExecutableDelegationWork || hasPendingDirectFanout
    const latestRunInPatch = patch.latestRunId
      ? patch.runs.find((changedRun) => changedRun.id === patch.latestRunId)
      : undefined
    const latestRunIsInternal = latestRunInPatch
      ? isInternalSubRun(latestRunInPatch)
      : Boolean(context?.latestRunIsInternalSubRun)
    const hasDirectFanoutInObservation = directFanoutBatches.size > 0

    let emittedFailure = emittedCollaborationFailure
    if (
      !resumeFailure ||
      collaborationFailure ||
      isLoopBreakerResumeFailure ||
      working ||
      awaitingUser
    ) {
      if (previous.delegationFailureId) {
        events.push({
          kind: 'revoke',
          id: previous.delegationFailureId,
          sessionId: patch.sessionId,
        })
        previous.delegationFailureId = undefined
      }
    } else {
      const id = delegationFailureId(resumeFailure.key)
      if (previous.delegationFailureId !== id) {
        if (previous.delegationFailureId) {
          events.push({
            kind: 'revoke',
            id: previous.delegationFailureId,
            sessionId: patch.sessionId,
          })
        }
        events.push(raise(patch, id, 'failure', resumeFailure.agentId))
        previous.delegationFailureId = id
      }
      emittedFailure = true
    }

    if (!emittedFailure && !awaitingUser && !userStopped && !working) {
      for (const changedRun of patch.runs) {
        if (isInternalSubRun(changedRun) || isDirectFanoutRun(changedRun)) continue
        if (pendingRevertResumeRunIds?.has(changedRun.id)) continue
        const failureId = `failure:${patch.sessionId}:${changedRun.id}`
        if (
          !isRunAbnormalFailure(changedRun) ||
          isAbnormalRunStatus(previous.runStates.get(changedRun.id)) ||
          previous.collaborationFailureId === failureId
        ) {
          continue
        }
        events.push(raise(patch, failureId, 'failure', changedRun.agentId))
        emittedFailure = true
      }
      if (
        !emittedFailure &&
        patch.runs.length === 0 &&
        !latestRunIsInternal &&
        !hasDirectFanoutInObservation &&
        !(patch.latestRunId && pendingRevertResumeRunIds?.has(patch.latestRunId)) &&
        !previous.delegationFailureId &&
        isAbnormalActivity(activity) &&
        !isAbnormalActivity(previous.activity)
      ) {
        const fallbackRunId = patch.latestRunId ?? patch.session.updatedAt
        const failureId = `failure:${patch.sessionId}:${fallbackRunId}`
        if (previous.collaborationFailureId !== failureId) {
          events.push(raise(patch, failureId, 'failure', patch.session.activity.agentId))
          emittedFailure = true
        }
      }
    }

    const canEmitCompletion =
      !emittedFailure &&
      !awaitingUser &&
      !working &&
      !collaborationFailure &&
      !collaborationContinues &&
      !routedPending &&
      !isAbnormalActivity(activity) &&
      status !== 'archived' &&
      !COLLABORATION_WORKING_STATUSES.has(status)

    let emittedCompleted = false
    if (canEmitCompletion) {
      for (const changedRun of patch.runs) {
        if (isInternalSubRun(changedRun) || isDirectFanoutRun(changedRun)) continue
        if (delegatedParentRunIds?.has(changedRun.id)) continue
        if (
          !isRunCompletionSettled(changedRun) ||
          changedRun.id === previous.collaborationCompletedRunId ||
          previous.runStates.get(changedRun.id) === 'completed'
        )
          continue
        events.push(
          raise(
            patch,
            `completed:${patch.sessionId}:${changedRun.id}`,
            'completed',
            changedRun.agentId,
          ),
        )
        emittedCompleted = true
      }
    }

    // Flush a non-delegating ordinary run whose completion/failure was deferred while an unrelated
    // background read-only delegation finished (without requiring the run to reappear in patch.runs).
    if (
      previous.deferredRunOutcome &&
      !working &&
      !awaitingUser &&
      !emittedFailure &&
      !emittedCompleted
    ) {
      const deferred = previous.deferredRunOutcome
      if (deferred.category === 'failure' && !userStopped && !collaborationFailure) {
        const failureId = `failure:${patch.sessionId}:${deferred.runId}`
        if (
          !isAbnormalRunStatus(previous.runStates.get(deferred.runId)) &&
          previous.collaborationFailureId !== failureId
        ) {
          events.push(raise(patch, failureId, 'failure', deferred.agentId))
          emittedFailure = true
        }
        previous.runStates.set(deferred.runId, 'failed')
        previous.deferredRunOutcome = undefined
      } else if (deferred.category === 'completed' && canEmitCompletion) {
        if (
          deferred.runId !== previous.collaborationCompletedRunId &&
          previous.runStates.get(deferred.runId) !== 'completed'
        ) {
          events.push(
            raise(
              patch,
              `completed:${patch.sessionId}:${deferred.runId}`,
              'completed',
              deferred.agentId,
            ),
          )
          emittedCompleted = true
        }
        previous.runStates.set(deferred.runId, 'completed')
        previous.deferredRunOutcome = undefined
      }
    }

    if (
      !emittedCompleted &&
      !emittedFailure &&
      !emittedNeeds &&
      canEmitCompletion &&
      patch.runs.length === 0 &&
      !latestRunIsInternal &&
      !hasDirectFanoutInObservation &&
      !(patch.latestRunId && delegatedParentRunIds?.has(patch.latestRunId)) &&
      (!collaborationComplete ||
        (patch.latestRunId !== undefined &&
          patch.latestRunId !== previous.collaborationCompletedRunId)) &&
      ((activity === 'completed' && previous.activity !== 'completed') ||
        (status === 'completed' && previous.status !== 'completed'))
    ) {
      events.push(
        raise(
          patch,
          `completed:${patch.sessionId}:${patch.latestRunId ?? patch.session.updatedAt}`,
          'completed',
          patch.session.activity.agentId,
        ),
      )
      emittedCompleted = true
    }

    for (const [batchId, batchFact] of directFanoutBatches) {
      const fanoutKey = `fanout:${batchId}`
      const priorBatchStatus = previous.runStates.get(fanoutKey)
      const alreadyTerminal =
        priorBatchStatus === 'completed' ||
        priorBatchStatus === 'failed' ||
        priorBatchStatus === 'interrupted'
      const patchHasUnsettledSteer = patch.runs.some(
        (changedRun) =>
          !isInternalSubRun(changedRun) &&
          changedRun.fanoutBatchId === batchId &&
          changedRun.steerSummary?.settled === false,
      )
      const batchPending =
        Boolean(pendingDirectFanoutBatchIds?.has(batchId)) ||
        batchFact.hasUnsettledMember ||
        patchHasUnsettledSteer
      let nextBatchStatus: ConversationPatch['runs'][number]['status']
      if (batchPending) {
        nextBatchStatus = 'running'
      } else if (alreadyTerminal) {
        nextBatchStatus = priorBatchStatus
      } else if (
        batchFact.allUserStopped ||
        batchFact.hasUserStoppedMember ||
        abortedDirectFanoutBatchIds?.has(batchId) ||
        userStopped
      ) {
        nextBatchStatus = 'interrupted'
      } else if (!awaitingUser && !working) {
        if (batchFact.hasAbnormalFailure) {
          events.push(
            raise(patch, `failure:${patch.sessionId}:${fanoutKey}`, 'failure', batchFact.agentId),
          )
          emittedFailure = true
          nextBatchStatus = 'failed'
        } else if (batchFact.hasCompletedMember && canEmitCompletion) {
          events.push(
            raise(
              patch,
              `completed:${patch.sessionId}:${fanoutKey}`,
              'completed',
              batchFact.agentId,
            ),
          )
          emittedCompleted = true
          nextBatchStatus = 'completed'
        } else {
          nextBatchStatus = 'running'
        }
      } else {
        nextBatchStatus = 'running'
      }
      const existed = previous.runStates.has(fanoutKey)
      previous.runStates.delete(fanoutKey)
      previous.runStates.set(fanoutKey, nextBatchStatus)
      if (!existed) this.trimRunStates(previous)
    }

    if (emittedCompleted || emittedFailure || userStopped) {
      previous.deferredRunOutcome = undefined
    }
    previous.status = status
    previous.activity = activity
    previous.pendingInteractionIds = nextPending
    previous.lastSeenAt = Date.now()
    for (const changedRun of patch.runs) {
      if (isDirectFanoutRun(changedRun)) continue
      if (
        !isInternalSubRun(changedRun) &&
        (changedRun.status === 'starting' ||
          changedRun.status === 'running' ||
          changedRun.status === 'recovering')
      ) {
        previous.deferredRunOutcome = undefined
      }
      let nextStatus: ConversationPatch['runs'][number]['status']
      if (isInternalSubRun(changedRun) || pendingRevertResumeRunIds?.has(changedRun.id)) {
        nextStatus = changedRun.status
      } else if (
        isRunCompletionSettled(changedRun) &&
        (delegatedParentRunIds?.has(changedRun.id) ||
          (changedRun.runPurpose === 'delegation_synthesis' && hasExecutableDelegationWork))
      ) {
        nextStatus = 'completed'
      } else {
        const deferCompleted =
          changedRun.status === 'completed' &&
          (!isRunCompletionSettled(changedRun) ||
            (!canEmitCompletion &&
              !collaborationContinues &&
              !routedPending &&
              changedRun.id !== previous.collaborationCompletedRunId))
        const deferFailure =
          isRunAbnormalFailure(changedRun) && !emittedFailure && (awaitingUser || working)
        if (
          deferCompleted &&
          isRunCompletionSettled(changedRun) &&
          working &&
          !collaborationFailure &&
          !userStopped
        ) {
          previous.deferredRunOutcome = {
            runId: changedRun.id,
            category: 'completed',
            agentId: changedRun.agentId,
          }
        } else if (deferFailure && working && !userStopped) {
          previous.deferredRunOutcome = {
            runId: changedRun.id,
            category: 'failure',
            agentId: changedRun.agentId,
          }
        } else if (
          previous.deferredRunOutcome?.runId === changedRun.id &&
          (changedRun.failureKind === 'user_stopped' || changedRun.failureKind === 'lead_cancelled')
        ) {
          previous.deferredRunOutcome = undefined
        }
        nextStatus = deferCompleted || deferFailure ? 'running' : changedRun.status
      }
      const existed = previous.runStates.has(changedRun.id)
      previous.runStates.delete(changedRun.id)
      previous.runStates.set(changedRun.id, nextStatus)
      if (!existed) this.trimRunStates(previous)
    }
    this.trimRunStates(previous)
    this.enforceBudget()
    return events
  }

  private trackedBytes(): number {
    let bytes = 0
    for (const state of this.sessions.values()) {
      bytes +=
        512 +
        state.pendingInteractionIds.size * 40 +
        (state.userStoppedRunId ? 40 : 0) +
        (state.collaborationNeedsId ? 80 : 0) +
        (state.collaborationFailureId ? 80 : 0) +
        (state.collaborationCompletedId ? 80 : 0) +
        (state.collaborationCompletedRunId ? 80 : 0) +
        (state.delegationNeedsId ? 96 : 0) +
        state.delegationNeedsKeys.size * 76 +
        (state.delegationFailureId ? 96 : 0) +
        (state.loopBreakerId ? 80 : 0) +
        (state.deferredRunOutcome ? 48 : 0) +
        state.runStates.size * 48
    }
    return bytes
  }

  private pruneSessions(): void {
    const now = Date.now()
    for (const [sessionId, state] of this.sessions) {
      if (now - state.lastSeenAt > TRACKED_SESSION_TTL_MS) this.sessions.delete(sessionId)
    }
  }

  private makeRoom(): void {
    while (this.sessions.size >= MAX_TRACKED_SESSIONS) {
      const candidate = [...this.sessions.entries()]
        .filter(([, state]) => (state.status ? TERMINAL_STATUSES.has(state.status) : false))
        .toSorted((left, right) => left[1].lastSeenAt - right[1].lastSeenAt)[0]
      if (!candidate) {
        const oldest = [...this.sessions.entries()].toSorted(
          (left, right) => left[1].lastSeenAt - right[1].lastSeenAt,
        )[0]
        if (!oldest) return
        this.sessions.delete(oldest[0])
        continue
      }
      this.sessions.delete(candidate[0])
    }
  }

  /**
   * Run history, not revocation or first-event state, is the first budget casualty.
   * Trimming the oldest run facts preserves pending interaction and route identities.
   */
  private enforceBudget(): void {
    while (this.sessions.size > 0 && this.trackedBytes() > MAX_TRACKED_BYTES) {
      const largest = [...this.sessions.entries()]
        .filter(([, state]) => state.runStates.size > 0)
        .toSorted((left, right) => right[1].runStates.size - left[1].runStates.size)[0]
      if (largest) {
        const oldest = largest[1].runStates.keys().next().value
        if (oldest !== undefined) {
          largest[1].runStates.delete(oldest)
          continue
        }
      }
      const oldest = [...this.sessions.entries()].toSorted(
        (left, right) => left[1].lastSeenAt - right[1].lastSeenAt,
      )[0]
      if (!oldest) return
      this.sessions.delete(oldest[0])
    }
  }

  private trimRunStates(state: SessionNotificationState): void {
    while (state.runStates.size > MAX_TRACKED_RUNS) {
      const oldest = state.runStates.keys().next().value
      if (oldest === undefined) return
      state.runStates.delete(oldest)
    }
  }

  forgetSession(sessionId: string): SessionNotificationEvent[] {
    const state = this.sessions.get(sessionId)
    if (!state) return []
    this.sessions.delete(sessionId)
    const revokedIds = new Set<string>()
    for (const id of state.pendingInteractionIds) {
      revokedIds.add(`native:${sessionId}:${id}`)
    }
    if (state.collaborationNeedsId) revokedIds.add(state.collaborationNeedsId)
    if (state.delegationNeedsId) revokedIds.add(state.delegationNeedsId)
    if (state.loopBreakerId) revokedIds.add(state.loopBreakerId)
    if (state.needsId) revokedIds.add(state.needsId)
    if (state.collaborationFailureId) revokedIds.add(state.collaborationFailureId)
    if (state.delegationFailureId) revokedIds.add(state.delegationFailureId)
    if (state.collaborationCompletedId) revokedIds.add(state.collaborationCompletedId)
    for (const [runId, status] of state.runStates) {
      if (status === 'failed' || status === 'interrupted') {
        revokedIds.add(`failure:${sessionId}:${runId}`)
      } else if (status === 'completed') {
        revokedIds.add(`completed:${sessionId}:${runId}`)
      }
    }
    return [...revokedIds].map((id) => ({ kind: 'revoke', id, sessionId }))
  }

  dispose(): void {
    this.sessions.clear()
  }
}
