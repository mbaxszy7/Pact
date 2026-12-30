import type { AgentAdapter } from '@pact/agent-runtime'
import type {
  AgentRun,
  ConversationPage,
  ConversationPatch,
  ConversationQueueState,
  RuntimeAgentId,
  SessionActivity,
  SessionCatalogPushEvent,
  SessionIssue,
  SessionIssues,
  SessionStatus,
} from '@pact/contracts'

import {
  AGENTS,
  isConfirmedUnstartedRunFields,
  isDelegatedReader,
  isStopFailure,
  LEAD_ROLE_ID,
  resolveActiveRoles,
} from '@pact/contracts'
import { projectSessionIssues, takePromptChange } from '@pact/persistence'

import type { ConversationRuntimeCore } from './conversation-runtime-core'
import type { NativeObservation } from './conversation-types'

import { isCodexArchivedSessionRejection } from './agent-execution-error'
import {
  applyLiveBackgroundSessionActivity,
  decorateSessionCatalogPushEvent,
} from './conversation-admission-gate'
import { safeNativePermissionText } from './native-permission-wait'
import { presentSessionIssues } from './session-issues'
import {
  isInternalSubRun,
  type SessionNotificationObserveContext,
} from './session-notification-projector'

function projectedBackgroundWork(adapter: AgentAdapter, run: AgentRun) {
  if (!run.executorId) return undefined
  return typeof adapter.projectedBackgroundWork === 'function'
    ? adapter.projectedBackgroundWork(run.id, run.executorId)
    : adapter.backgroundWork?.(run.id, run.executorId)
}

function resolveBackgroundStartedAt(adapter: AgentAdapter, run: AgentRun): string {
  if (run.agentId !== 'claude' || !run.executorId) return run.createdAt
  return adapter.backgroundWorkStartedAt?.(run.id, run.executorId) ?? run.createdAt
}

function isPendingNonBackgroundDrain(run: AgentRun, stopRequested = false): boolean {
  if (run.nativeEffectsState === 'unknown') return false
  if (run.status === 'interrupted' && isStopFailure(run.failureKind)) return true
  // A pre-executor cursor cannot prove that background work has drained.
  if (run.status === 'completed' || run.status === 'failed')
    return Boolean(run.executorId) && (stopRequested || run.nativeEffectsState === 'pending')
  return stopRequested
}

type PreparingReason = 'dispatch' | 'occupied_wait'

/** Runtime-only message, catalog and issue projections share the same live observations. */
export class ConversationLiveProjection {
  private readonly projectedLiveBackgroundQueuedHint = new Map<string, boolean>()
  private readonly preparingRunIds = new Map<
    string,
    { sessionId: string; reasons: Set<PreparingReason> }
  >()

  constructor(private readonly core: ConversationRuntimeCore) {}

  clearSession(sessionId: string): void {
    this.projectedLiveBackgroundQueuedHint.delete(sessionId)
    for (const [runId, entry] of this.preparingRunIds) {
      if (entry.sessionId === sessionId) {
        this.preparingRunIds.delete(runId)
      }
    }
  }

  dispose(): void {
    this.preparingRunIds.clear()
    this.projectedLiveBackgroundQueuedHint.clear()
  }

  hasPreparingReason(runId: string, reason: PreparingReason): boolean {
    return Boolean(this.preparingRunIds.get(runId)?.reasons.has(reason))
  }

  setRunPreparing(
    sessionId: string,
    runId: string,
    preparing: boolean,
    reason: PreparingReason,
    options?: { readonly publish?: boolean },
  ): void {
    const entry = this.preparingRunIds.get(runId)
    if (entry && entry.sessionId !== sessionId) return
    if (!preparing) {
      if (entry?.reasons.delete(reason) && entry.reasons.size === 0) {
        this.clearRunPreparing(sessionId, runId, options)
      }
      return
    }
    if (this.core.disposed) return
    if (entry) {
      entry.reasons.add(reason)
      return
    }
    while (this.preparingRunIds.size >= 32) {
      const oldest = this.preparingRunIds.keys().next().value
      if (!oldest) break
      this.preparingRunIds.delete(oldest)
    }
    this.preparingRunIds.set(runId, { sessionId, reasons: new Set([reason]) })
    if (options?.publish !== false) {
      this.publishPreparingChange(sessionId, runId)
    }
  }

  clearRunPreparing(
    sessionId: string,
    runId: string,
    options?: { readonly publish?: boolean },
  ): void {
    if (this.preparingRunIds.get(runId)?.sessionId !== sessionId) return
    this.preparingRunIds.delete(runId)
    if (options?.publish !== false) {
      this.publishPreparingChange(sessionId, runId)
    }
  }

  private publishPreparingChange(sessionId: string, runId: string): void {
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
    if (
      run &&
      this.preparingRunIds.has(run.id) &&
      (run.status === 'starting' || run.status === 'running' || run.status === 'recovering')
    ) {
      run.preparing = true
    }
  }

  private decorateRuns(runs: AgentRun[] | undefined): void {
    if (!runs?.length || this.preparingRunIds.size === 0) return
    for (const run of runs) {
      this.decorateRun(run)
    }
  }

  private decorateQueueState(
    queue: ConversationQueueState | undefined,
  ): ConversationQueueState | undefined {
    if (!queue?.input || queue.input.state !== 'queued') return queue
    if (!this.core.preparingSends.has(queue.input.id)) return queue
    return { ...queue, input: { ...queue.input, state: 'dispatching' } }
  }

  decorateLivePage(
    page: Extract<ConversationPage, { scope: 'messages' }>,
    sessionId: string,
  ): void {
    page.header.pendingNativeInteractions =
      this.core.interactions.pendingNativeInteractions(sessionId)
    page.header.forkBlocked = this.core.gate.forkBlocked(sessionId)
    page.header.writerActiveReadOnly = this.core.writes.sessionWriteBlocked(page.header.session.id)
    page.header.workspaceMutationBlocked = this.core.writes.workspaceMutationBlocked(
      page.header.session.id,
    )
    page.header.activeWriteLease = this.core.writes.describeActiveBlocker(page.header.session.id)
    page.header.session = this.decorateSessionActivity(page.header.session)
    const projectedQueue = this.decorateQueueState(page.header.queue)
    if (projectedQueue) page.header.queue = projectedQueue
    this.decorateRuns(page.runs)
    this.decorateRun(page.header.latestRun)
    page.header.sessionIssues = this.sessionIssues(sessionId, page.header.nativeContexts ?? [])
    const breakerState = this.core.loopBreakerState(sessionId)
    if (breakerState) page.header.loopBreaker = breakerState
  }

  decorateLivePatch(patch: ConversationPatch): void {
    if (this.core.nativeObservations.size > 0) {
      patch.session = this.decorateSessionActivity(patch.session)
    }
    const projectedQueue = this.decorateQueueState(patch.queue)
    if (projectedQueue) patch.queue = projectedQueue
    this.decorateRuns(patch.runs)
  }

  publishSessionPromptCatalogRefresh(sessionId: string): void {
    if (this.core.disposed) return
    try {
      const change = this.core.sessions.change(sessionId)
      if (!change.session.parentSessionId) {
        this.core.publishSessionCatalogPush({ kind: 'session-change', change })
      }
    } catch {
      // A failed catalog projection must not interrupt a committed send or recovery.
    }
  }

  decorateMetadata(patch: ConversationPatch): void {
    if (takePromptChange(patch)) this.publishSessionPromptCatalogRefresh(patch.sessionId)
    patch.forkBlocked = this.core.gate.forkBlocked(patch.sessionId)
    const projectedQueue = this.decorateQueueState(patch.queue)
    if (projectedQueue) patch.queue = projectedQueue
    if (patch.nativeContexts !== undefined) {
      patch.sessionIssues = this.sessionIssues(patch.sessionId, patch.nativeContexts)
    }
    const collaboration = this.core.conversations.collaboration(patch.sessionId)
    const notification = collaboration
      ? this.core.collaboration.collaborationNotification(collaboration)
      : undefined
    if (notification) patch.collaborationNotification = notification
    patch.pendingNativeInteractions = this.core.interactions.pendingNativeInteractions(
      patch.sessionId,
    )
    patch.pendingRoutedContinuation = this.core.conversations.hasPendingRoutedContinuation(
      patch.sessionId,
    )
    if (patch.loopBreaker === undefined) {
      const breakerState = this.core.loopBreakerState(patch.sessionId)
      if (breakerState) patch.loopBreaker = breakerState
    }
  }

  notificationObserveContext(patch: ConversationPatch): SessionNotificationObserveContext {
    const candidateParentRunIds: string[] = []
    const candidateUnstartedResumeRunIds: string[] = []
    const directFanoutBatchIds: string[] = []
    for (const run of patch.runs) {
      if (isInternalSubRun(run)) continue
      if ((run.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID && run.status === 'completed') {
        candidateParentRunIds.push(run.id)
      }
      if (run.runPurpose === 'delegation_synthesis' && isConfirmedUnstartedRunFields(run, true)) {
        candidateUnstartedResumeRunIds.push(run.id)
      }
      if (run.fanoutBatchId) {
        directFanoutBatchIds.push(run.fanoutBatchId)
      }
    }
    if (patch.runs.length === 0 && patch.latestRunId) {
      candidateParentRunIds.push(patch.latestRunId)
    }
    const checkLatestRunId =
      patch.latestRunId && !patch.runs.some((run) => run.id === patch.latestRunId)
        ? patch.latestRunId
        : undefined
    const facts = this.core.conversations.readSessionNotificationFacts(patch.sessionId, {
      ...(candidateParentRunIds.length > 0 ? { candidateParentRunIds } : {}),
      ...(candidateUnstartedResumeRunIds.length > 0 ? { candidateUnstartedResumeRunIds } : {}),
      ...(checkLatestRunId ? { checkLatestRunId } : {}),
      ...(directFanoutBatchIds.length > 0 ? { directFanoutBatchIds } : {}),
    })
    return {
      ...facts,
      pendingDirectFanoutBatchIds: this.core.sendAndSteer.pendingDirectFanoutBatchIds(
        patch.sessionId,
      ),
      abortedDirectFanoutBatchIds: this.core.sendAndSteer.abortedDirectFanoutBatchIds(
        patch.sessionId,
      ),
      loopBreaker: patch.loopBreaker ?? this.core.loopBreakerState(patch.sessionId),
    }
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

  private liveBackgroundProjectionChanged(sessionId: string): boolean {
    const lastQueuedHint = this.projectedLiveBackgroundQueuedHint.get(sessionId)
    if (lastQueuedHint === undefined || !this.core.gate.activeBackgroundOwner(sessionId))
      return false
    return (
      lastQueuedHint !== (this.core.gate.projectBackgroundSend(sessionId).state === 'unavailable')
    )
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

  private decorateSessionActivity<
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

  liveBackgroundAgentForSession(sessionId: string): RuntimeAgentId | undefined {
    if (this.core.interactions.pendingNativeInteractions(sessionId).length > 0) return undefined
    for (const [runId, owner] of this.core.nativeObservations.entries()) {
      if (owner.sessionId !== sessionId || owner.backgroundStopUnconfirmed) continue
      const run = this.core.conversations.findRun(runId)
      if (
        !run ||
        run.nativeEffectsState !== 'pending' ||
        !run.executorId ||
        !this.core.gate.ownedBackground(run)
      ) {
        continue
      }
      const work = projectedBackgroundWork(owner.adapter, run)
      if (work === 'working' || work === 'stoppable') {
        return run.agentId
      }
    }
    return undefined
  }

  private liveBackgroundSessionIds(): Set<string> {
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

  sessionIssues(
    sessionId: string,
    contexts: NonNullable<ConversationPatch['nativeContexts']>,
    recordProjection = true,
  ): SessionIssues {
    if (this.core.conversations.forkOperation(sessionId)?.ready === false) {
      if (recordProjection) this.projectedLiveBackgroundQueuedHint.delete(sessionId)
      return { sessionId, inputGate: 'read_only', leadDelivery: 'blocked', agents: [] }
    }
    if (
      [...this.core.nativeForks.values()].some(
        (owner) => owner.sourceSessionId === sessionId && owner.sessionId !== sessionId,
      )
    ) {
      if (recordProjection) this.projectedLiveBackgroundQueuedHint.delete(sessionId)
      return { sessionId, inputGate: 'send_blocked', leadDelivery: 'blocked', agents: [] }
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
      if (context?.nativeSessionId) {
        addRun(this.core.conversations.unsupersededWriteIssueRun(sessionId, agentId, roleId))
      }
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
    const liveBackgroundOwners = this.core.gate.listLiveBackgroundOwners(sessionId)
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
    const settlingRunIds = new Set<string>()
    for (const activeExecution of activeSessionExecutions) {
      const run = this.core.conversations.findRun(activeExecution.run.id) ?? activeExecution.run
      addRun(run)
      if (isPendingNonBackgroundDrain(run, activeExecution.stopRequested))
        settlingRunIds.add(run.id)
    }
    // Effects can settle after foreground removal, including during a synchronous work-change patch.
    for (const [id, owner] of this.core.nativeObservations) {
      if (owner.sessionId !== sessionId) continue
      const run = runById.get(id) ?? this.core.conversations.findRun(id)
      if (!run || run.sessionId !== sessionId) continue
      addRun(run)
      const foregroundDrain = Boolean(run.executorId) && settlingRunIds.has(id)
      if (
        (!foregroundDrain && !isPendingNonBackgroundDrain(run)) ||
        owner.backgroundStopUnconfirmed ||
        owner.backgroundStop ||
        projectedBackgroundWork(owner.adapter, run)
      ) {
        settlingRunIds.delete(id)
      } else {
        settlingRunIds.add(id)
      }
    }
    const runs: Array<AgentRun | undefined> = [...runById.values()]
    const cursors = contexts.map((context) =>
      context.lastRunId ? this.core.conversations.findRun(context.lastRunId) : undefined,
    )
    const incomplete = [...runs, ...cursors].flatMap((run) => {
      if (run?.dispatchPhase !== 'ended' || run.nativeOutcome === 'failed') return []
      if (
        run.nativeOutcome === 'interrupted' ||
        (run.status === 'interrupted' && isStopFailure(run.failureKind))
      ) {
        return this.core.conversations.hasOutputUnavailable(run.id) ||
          (!isStopFailure(run.failureKind) &&
            this.core.conversations.hasIncompleteVisibleOutputForSessionIssue(run.id))
          ? [run.id]
          : []
      }
      return run.nativeOutcome === 'completed' &&
        !this.core.conversations.hasCompleteOutputForSessionIssue(run.id)
        ? [run.id]
        : []
    })
    const stoppingExecution = activeSessionExecutions.find(
      (entry) => entry.stopRequested && !isDelegatedReader(entry.run),
    )
    const stoppingRunId = stoppingExecution?.run.id
    const projection = activeRoleIds
      ? projectSessionIssues(sessionId, contexts, runs, cursors, incomplete, rebuildOperations, {
          isArchivedRejection: isCodexArchivedSessionRejection,
          sanitize: safeNativePermissionText,
          activeRoleIds,
          roleDisplayNames,
          ...(stoppingRunId ? { stoppingRunId } : {}),
          drainingStopRunIds: settlingRunIds,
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
            drainingStopRunIds: settlingRunIds,
            ...(liveBackgroundRunIds.size > 0 ? { liveBackgroundRunIds } : {}),
            ...(priorityRunIds.size > 0 ? { priorityRunIds } : {}),
          },
        )
    // The strip and Lead delivery share one handoff decision per projection.
    let backgroundSend: ReturnType<typeof this.core.gate.projectBackgroundSend> | undefined
    let backgroundRoles:
      | ReturnType<typeof this.core.conversations.listLiveBackgroundDelegationRoles>
      | undefined
    const decorateBackgroundIssue = (
      issue: SessionIssue,
      run: AgentRun,
      owner: NativeObservation,
      work: ReturnType<typeof projectedBackgroundWork>,
    ) => {
      issue.backgroundStartedAt = resolveBackgroundStartedAt(owner.adapter, run)
      issue.action = 'none'
      issue.reason = ''
      delete issue.reasonKey
      if (owner.backgroundStop) {
        issue.phase = 'background_stopping'
        issue.title = 'Stopping…'
        issue.titleKey = 'conversation.issue.background_stopping.title'
        return
      }
      issue.phase = 'background_working'
      const isIncomplete = issue.resultDisposition === 'incomplete'
      issue.title = isIncomplete
        ? 'Response incomplete. Background work continues.'
        : 'Working in background…'
      issue.titleKey = isIncomplete
        ? 'conversation.issue.background_working_incomplete.title'
        : 'conversation.issue.background_working.title'
      if (work !== 'stoppable' || run.nativeEffectsState !== 'pending') {
        issue.reason = 'The provider has not exposed a Stop target for this work.'
        issue.reasonKey = 'conversation.issue.background_working_unstoppable.reason'
        return
      }
      if (owner.adapter.stopBackgroundWork && run.executorId && run.nativeSessionId) {
        issue.backgroundStop = {
          runId: run.id,
          executorId: run.executorId,
          nativeSessionId: run.nativeSessionId,
          bindingGeneration: run.bindingGeneration ?? 1,
        }
      }
      backgroundSend ??= this.core.gate.projectBackgroundSend(sessionId)
      const queuedHint = backgroundSend.state === 'unavailable'
      backgroundRoles ??= this.core.conversations.listLiveBackgroundDelegationRoles(sessionId)
      const { waitingWriteRoleSlugs, runningReadOnlyRoleSlugs } = backgroundRoles
      if (waitingWriteRoleSlugs.length) {
        issue.waitingWriteRoleSlugs = waitingWriteRoleSlugs
        const roles = waitingWriteRoleSlugs.map((slug) => '@' + slug).join(', ')
        issue.reason = queuedHint
          ? `Waiting to start ${roles}; new messages will queue until it finishes.`
          : `Waiting to start ${roles}; a new message cancels the waiting ${roles}.`
        issue.reasonKey = queuedHint
          ? 'conversation.background.strip_hint_waiting_write_queued'
          : 'conversation.background.strip_hint_waiting_write'
        issue.reasonParams = { roles }
      } else if (queuedHint) {
        issue.reason =
          'Results will summarize when done; new messages will queue until it finishes.'
        issue.reasonKey = 'conversation.background.strip_hint_queued'
      }
      if (runningReadOnlyRoleSlugs.length) issue.runningReadOnlyRoleSlugs = runningReadOnlyRoleSlugs
    }
    for (const issue of projection.agents) {
      const run = [...runs, ...cursors].find((candidate) => candidate?.id === issue.runId)
      const currentBackground = run && this.core.gate.isCurrentBackground(run)
      const owner = currentBackground ? this.core.gate.ownedBackground(run) : undefined
      if (issue.phase === 'background_check' && owner && run?.executorId && run.nativeSessionId) {
        const work = projectedBackgroundWork(owner.adapter, run)
        if (!owner.backgroundStop && owner.backgroundStopUnconfirmed) {
          issue.backgroundStartedAt = resolveBackgroundStartedAt(owner.adapter, run)
          issue.title = 'Stop not confirmed'
          issue.titleKey = 'conversation.issue.background_stop_unconfirmed.title'
          issue.reason = work
            ? 'Stop was not confirmed. The native session still reports background work.'
            : 'Pact could not confirm that Stop ended the background work.'
          issue.reasonKey = work
            ? 'conversation.issue.background_stop_unconfirmed_active.reason'
            : 'conversation.issue.background_stop_unconfirmed.reason'
          issue.action = 'none'
        } else if (
          owner.backgroundStop ||
          (work && (run.nativeEffectsState === 'pending' || liveBackgroundRunIds.has(run.id)))
        ) {
          decorateBackgroundIssue(
            issue,
            run,
            owner,
            owner.adapter.stopBackgroundWork ? work : 'working',
          )
        }
      }
      if (
        activeSessionExecutions.some((entry) => entry.run.id === issue.runId) &&
        issue.action !== 'none'
      ) {
        issue.action = 'none'
      }
    }
    const overlayCandidates: Array<{ run: AgentRun; owner: NativeObservation }> = []
    for (const activeEntry of activeSessionExecutions) {
      const activeRun = this.core.conversations.findRun(activeEntry.run.id)
      const activeOwner = activeRun ? this.core.nativeObservations.get(activeRun.id) : undefined
      if (activeRun && activeOwner) overlayCandidates.push({ run: activeRun, owner: activeOwner })
    }
    for (const entry of liveBackgroundOwners) {
      if (
        this.core.gate.isPreparingHandoff(entry.run) &&
        !overlayCandidates.some((candidate) => candidate.run.id === entry.run.id)
      ) {
        overlayCandidates.push({ run: entry.run, owner: entry.owner })
      }
    }
    for (const { run: activeRun, owner: activeOwner } of overlayCandidates) {
      if (!activeRun.executorId || !activeRun.nativeSessionId) {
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
      if (
        activeOwner.backgroundStopUnconfirmed ||
        (!activeOwner.backgroundStop &&
          (Boolean(activeRun.delegationId) ||
            activeRun.rolePersistence === 'ephemeral_cold' ||
            settlingRunIds.has(activeRun.id)))
      )
        continue
      const work = projectedBackgroundWork(activeOwner.adapter, activeRun)
      if (!work && !activeOwner.backgroundStop) continue
      const roleId = activeRun.roleId ?? LEAD_ROLE_ID
      const roleDisplayName = roleId !== LEAD_ROLE_ID ? roleDisplayNames?.get(roleId) : undefined
      const issue: SessionIssue = {
        agentId: activeRun.agentId,
        ...(roleId !== LEAD_ROLE_ID ? { roleId } : {}),
        ...(roleDisplayName ? { roleDisplayName } : {}),
        generation: activeRun.bindingGeneration ?? 1,
        nativeSessionId: activeRun.nativeSessionId,
        runId: activeRun.id,
        phase: 'background_working',
        title: '',
        reason: '',
        inputDisposition: 'submitted',
        resultDisposition: 'pending',
        action: 'none',
      }
      decorateBackgroundIssue(issue, activeRun, activeOwner, work)
      projection.agents.push(issue)
    }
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
    projection.leadDelivery = this.core.gate.projectLeadDelivery?.(
      sessionId,
      projection,
      backgroundSend,
    )
    if (recordProjection) {
      if (backgroundSend) {
        this.recordProjectedLiveBackgroundQueuedHint(
          sessionId,
          backgroundSend.state === 'unavailable',
        )
      } else {
        this.projectedLiveBackgroundQueuedHint.delete(sessionId)
      }
    }
    return projection
  }
}
