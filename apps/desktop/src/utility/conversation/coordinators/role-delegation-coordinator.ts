import { existsSync, lstatSync } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, relative, resolve as resolvePath } from 'node:path'

import type { AgentDelegationResolution, AgentPromptEnvelope } from '@pact/agent-runtime'
import type {
  AgentRun,
  ConversationPatch,
  RevokeDelegationPolicyInput,
  RoleDelegationRespondInput,
  RpcResult,
  RuntimeAgentId,
} from '@pact/contracts'

import {
  buildLeadCompactRosterPrompt,
  DELEGATION_READ_ONLY_AUTO_LIMIT,
  DELEGATION_READ_ONLY_MAX_LIMIT,
  DELEGATION_WRITE_MAX_LIMIT,
  LEAD_ROLE_ID,
  MAX_PARALLEL_READ_ONLY_FANOUT,
  parseLeadClarificationTag,
  parseSpecialistNeedsLeadTag,
  resolveActiveRoles,
  resolveRoleById,
} from '@pact/contracts'
import { RunOperationConflictError } from '@pact/persistence'

import type { ConversationRuntimeCore } from '../conversation-runtime-core'

import { canonicalizePathSync } from '../../session-workspace/session-workspace-root'
import { verifyGitWorktreeRoot } from '../../workspace-changes/git-checkpoint-store'
import { isPathInsideRoot } from '../../workspace-changes/workspace-git'
import { MAX_AGENT_OPERATIONS } from '../conversation-types'

const DELEGATION_PREP_TIMEOUT_MS = 15_000
const GIT_CHECK_TIMEOUT_MS = 4_000
const SUMMARY_PREVIEW_CHARS = 240
const MAX_RESOLUTION_FILES = 16
const DELEGATION_USER_STOP_REASON = Symbol('delegation_user_stop')
const DELEGATION_PREP_TIMEOUT_REASON = Symbol('delegation_prep_timeout')

function isUserStopAbort(signal: AbortSignal): boolean {
  return signal.aborted && signal.reason === DELEGATION_USER_STOP_REASON
}

function canonicalizePathWithAncestorsSync(targetPath: string): string | undefined {
  const resolved = resolvePath(targetPath)
  const tail: string[] = []
  let current = resolved
  while (true) {
    if (existsSync(current)) {
      const canonicalAncestor = canonicalizePathSync(current)
      return tail.length > 0 ? resolvePath(canonicalAncestor, ...tail) : canonicalAncestor
    }
    try {
      // Reject dangling symlinks rather than trusting their lexical path inside the root.
      if (lstatSync(current).isSymbolicLink()) return undefined
    } catch {
      // ENOENT: keep walking up to the nearest existing ancestor.
    }
    const parent = dirname(current)
    if (parent === current) return resolved
    tail.unshift(basename(current))
    current = parent
  }
}

function sanitizeSuggestedPaths(projectDirectory: string, rawPaths: readonly string[]): string[] {
  if (rawPaths.length === 0) return []
  const canonicalRoot = canonicalizePathSync(projectDirectory)
  const kept: string[] = []
  for (const raw of rawPaths) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    const candidate = isAbsolute(trimmed) ? trimmed : resolvePath(canonicalRoot, trimmed)
    const canonicalCandidate = canonicalizePathWithAncestorsSync(candidate)
    if (!canonicalCandidate || !isPathInsideRoot(canonicalCandidate, canonicalRoot)) continue
    const rel = relative(canonicalRoot, canonicalCandidate)
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) continue
    kept.push(rel)
  }
  return [...new Set(kept)]
}

function buildSpecialistTaskPrompt(input: {
  readonly targetRoleSlug: string
  readonly targetRoleDisplayName: string
  readonly goal: string
  readonly doneCriteria: string
  readonly contextRefs: readonly string[]
  readonly suggestedPaths: readonly string[]
  readonly writeScope?: readonly string[] | null | undefined
  readonly turnWriteAccess: 'read_only' | 'write'
  readonly inheritedWorkflowRefs?: readonly string[] | undefined
  readonly clarification?:
    | {
        readonly question: string
        readonly answer: string
        readonly resolvedBy: 'lead' | 'user'
      }
    | undefined
}): string {
  const lines: string[] = [
    `Delegated task for @${input.targetRoleSlug} (${input.targetRoleDisplayName}):`,
    `Goal: ${input.goal}`,
    `Done criteria: ${input.doneCriteria}`,
  ]
  if (input.turnWriteAccess === 'read_only') {
    lines.push(
      'Access: Read-only. Do not attempt to edit files or run mutating commands.',
      'Parallelism: When this task spans multiple independent files, logs, or areas, you may use native read-only subagents in parallel and synthesize one concise result; skip subagents for simple single-target checks.',
    )
    if (input.clarification) {
      lines.push(
        `Resolved clarification (answered by ${input.clarification.resolvedBy === 'lead' ? 'Lead' : 'User'} for your earlier question "${input.clarification.question}"): ${input.clarification.answer}`,
        'Complete your final deliverable now using this resolution; do not emit another <pact_needs_lead> block.',
      )
    } else {
      lines.push(
        'Clarification protocol: If genuinely blocked on a scope ambiguity or product decision that cannot be verified from the workspace, finish your turn cleanly and append <pact_needs_lead>{"question":"...","needsUserDecision":false,"options":[{"label":"...","recommended":true}]}</pact_needs_lead> (set needsUserDecision:true only when human choice is required).',
      )
    }
  } else if (input.writeScope && input.writeScope.length > 0) {
    lines.push(`Suggested write scope (advisory): ${input.writeScope.join(', ')}`)
  }
  if (input.suggestedPaths.length > 0) {
    lines.push(`Suggested project paths: ${input.suggestedPaths.join(', ')}`)
  }
  if (input.contextRefs.length > 0) {
    lines.push(`Context references: ${input.contextRefs.join(', ')}`)
  }
  if (input.inheritedWorkflowRefs && input.inheritedWorkflowRefs.length > 0) {
    lines.push(
      'Authorized frozen workflow sources (read completely via read_collaboration_source when needed):',
      ...input.inheritedWorkflowRefs,
    )
  }
  lines.push(
    'Complete only this deliverable and return a concise, evidence-backed result referencing exact file paths where applicable.',
  )
  return lines.join('\n')
}

/**
 * Sole host owner for turn-boundary `delegate_role` orchestration, quota/policy enforcement,
 * Git/non-Git write honesty, specialist execution, and CAS at-most-once Lead resumption
 * (Invariants I6, I11, I12, I13, I15).
 */
export class RoleDelegationCoordinator {
  private readonly advancingSessions = new Map<string, Promise<void>>()
  private readonly preparingControllers = new Map<string, Set<AbortController>>()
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
  private readonly activeDelegationIdentities = new Map<string, string>()
  private readonly reservedRespondSessions = new Set<string>()

  constructor(private readonly core: ConversationRuntimeCore) {}

  activePreparationCount(): number {
    let count = 0
    for (const controllers of this.preparingControllers.values()) {
      count += controllers.size
    }
    for (const sessionId of this.reservedRespondSessions) {
      if (!this.preparingControllers.has(sessionId)) count += 1
    }
    return count
  }

  activeSessionIds(): string[] {
    return [
      ...new Set([
        ...this.advancingSessions.keys(),
        ...this.preparingControllers.keys(),
        ...this.reservedRespondSessions,
      ]),
    ]
  }

  activeSessionIdentities(): Array<{ sessionId: string; identity: string }> {
    const out: Array<{ sessionId: string; identity: string }> = []
    for (const sessionId of this.activeSessionIds()) {
      out.push({
        sessionId,
        identity: this.activeDelegationIdentities.get(sessionId) ?? `delegation:${sessionId}`,
      })
    }
    return out
  }

  isAdvancingOrPreparing(sessionId: string): boolean {
    return this.advancingSessions.has(sessionId) || this.preparingControllers.has(sessionId)
  }

  abortPreparationsForShutdown(): Promise<unknown>[] {
    for (const controllers of this.preparingControllers.values()) {
      for (const controller of controllers) {
        controller.abort()
      }
    }
    return [
      ...this.advancingSessions.values(),
      ...[...this.pendingResponses.values()].map((entry) => entry.promise),
    ]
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

  /**
   * Computes dynamic concurrency admitted for a read-only fan-out batch under the global
   * `MAX_AGENT_OPERATIONS = 5` budget, reserving >= 1 slot for other sessions whenever adding
   * parallel fan-out concurrency while still allowing a session with 0 active runs to make progress.
   */
  private dynamicFanoutSlotBudget(sessionId: string): number {
    const available = Math.max(0, MAX_AGENT_OPERATIONS - this.core.gate.operationCount())
    const sessionActive = this.core.activeExecutions.forSession(sessionId).length
    const roomInBatch = Math.max(0, MAX_PARALLEL_READ_ONLY_FANOUT - sessionActive)
    if (roomInBatch === 0 || available === 0) return 0
    const maxAdditional =
      sessionActive === 0 ? Math.max(1, available - 1) : Math.max(0, available - 1)
    return Math.min(roomInBatch, maxAdditional)
  }

  private canStartParallelFanoutSlot(
    sessionId: string,
    fanoutBatchId: string | null | undefined,
    turnWriteAccess: 'read_only' | 'write',
  ): boolean {
    const active = this.core.activeExecutions.forSession(sessionId)
    if (active.length === 0) return true
    if (!fanoutBatchId || turnWriteAccess !== 'read_only') return false
    if (active.length >= MAX_PARALLEL_READ_ONLY_FANOUT) return false
    return active.every(
      (entry) =>
        entry.run.fanoutBatchId === fanoutBatchId && entry.run.turnWriteAccess === 'read_only',
    )
  }

  reconcilePendingSessions(): void {
    if (this.core.disposed || this.core.gate.nativeQuitSealed()) return
    const pending = this.core.conversations.listExecutableDelegations(128)
    const handledSessions = new Set<string>()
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
      const fanoutCompatible =
        pendingLeadCompatible ||
        ((delegation.status === 'queued_on_turn' || delegation.status === 'approved') &&
          this.canStartParallelFanoutSlot(
            delegation.sessionId,
            delegation.fanoutBatchId,
            delegation.turnWriteAccess,
          ) &&
          this.dynamicFanoutSlotBudget(delegation.sessionId) > 0)
      if (
        this.isAdvancingOrPreparing(delegation.sessionId) ||
        (!fanoutCompatible && this.core.activeExecutions.has(delegation.sessionId)) ||
        this.hasBackgroundWorkBlockingDelegation(delegation.sessionId) ||
        this.core.gate.operationCount() >= MAX_AGENT_OPERATIONS
      ) {
        continue
      }
      if (delegation.clarification?.status === 'pending_user') {
        continue
      }
      if (delegation.clarification?.status === 'pending_lead') {
        handledSessions.add(delegation.sessionId)
        this.enqueueSessionAdvance(delegation.sessionId, () =>
          this.runSilentLeadClarification(delegation.id),
        )
        continue
      }
      if (delegation.status === 'queued_on_turn') {
        if (this.core.executor.isFinalizingWorkspaceChanges(delegation.parentRunId)) {
          continue
        }
        const parentRun = this.core.conversations.findRun(delegation.parentRunId)
        if (parentRun && !['starting', 'running', 'recovering'].includes(parentRun.status)) {
          handledSessions.add(delegation.sessionId)
          this.enqueueSessionAdvance(delegation.sessionId, () => this.handleSettledRun(parentRun))
        }
      } else if (delegation.status === 'approved') {
        handledSessions.add(delegation.sessionId)
        this.enqueueSessionAdvance(delegation.sessionId, async () => {
          await this.dispatchApprovedSpecialist(delegation.id, { mode: 'user_approved' })
        })
      } else if (delegation.status === 'running' && delegation.specialistRunId) {
        if (this.core.executor.isFinalizingWorkspaceChanges(delegation.specialistRunId)) {
          continue
        }
        const specialistRun = this.core.conversations.findRun(delegation.specialistRunId)
        if (
          specialistRun &&
          !['starting', 'running', 'recovering'].includes(specialistRun.status)
        ) {
          handledSessions.add(delegation.sessionId)
          this.enqueueSessionAdvance(delegation.sessionId, () =>
            this.handleSettledRun(specialistRun),
          )
        }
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
          const batchWaiting = batchSiblings.some(
            (entry) =>
              entry.status !== 'cancelled' &&
              (entry.status === 'queued_on_turn' ||
                entry.status === 'awaiting_approval' ||
                entry.status === 'approved' ||
                entry.status === 'running' ||
                entry.clarification?.status === 'pending_lead' ||
                entry.clarification?.status === 'pending_user'),
          )
          if (batchWaiting) {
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
            handledSessions.add(delegation.sessionId)
            this.enqueueSessionAdvance(delegation.sessionId, () =>
              this.handleSettledRun(specialistRun),
            )
            continue
          }
        }
        handledSessions.add(delegation.sessionId)
        this.enqueueSessionAdvance(delegation.sessionId, () =>
          this.resumeLeadAfterDelegation(delegation.id),
        )
      }
    }
  }

  hasPendingDelegation(sessionId: string): boolean {
    return (
      this.advancingSessions.has(sessionId) ||
      this.preparingControllers.has(sessionId) ||
      this.core.conversations.hasPendingDelegationForSession(sessionId)
    )
  }

  private hasLiveAdapterBackgroundWork(sessionId: string): boolean {
    for (const [key, entry] of this.core.adapters.entries()) {
      if (key.startsWith(`${sessionId}:`) && entry.adapter.hasActiveBackgroundWork?.()) {
        return true
      }
    }
    return false
  }

  private hasBackgroundWorkBlockingDelegation(sessionId: string): boolean {
    return (
      this.core.gate.hasBlockingBackgroundWork(sessionId) ||
      this.hasLiveAdapterBackgroundWork(sessionId)
    )
  }

  /**
   * Invoked strictly AFTER `RunExecutor.finally` releases `activeExecutions` and
   * `finalizeWorkspaceChanges` completes (and again when background work settles) so
   * turn-boundary transitions never contend on locks or race background file edits.
   */
  onRunSettled(run: AgentRun): void {
    if (this.core.disposed || this.core.gate.nativeQuitSealed()) return
    const needsAdvance =
      Boolean(run.delegationId) ||
      ((run.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID &&
        this.core.conversations
          .listDelegationsForParentRun(run.id)
          .some((entry) => entry.status === 'queued_on_turn'))
    if (!needsAdvance) return
    this.enqueueSessionAdvance(run.sessionId, () => this.handleSettledRun(run))
  }

  cancelOnUserStop(sessionId: string): void {
    const controllers = this.preparingControllers.get(sessionId)
    if (controllers) {
      this.preparingControllers.delete(sessionId)
      for (const controller of controllers) {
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
        try {
          this.core.publish(settled.patch)
        } catch {
          // Best-effort live projection publish after durable delegation settlement.
        }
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
      this.settleDelegationAndObserveBreaker({
        delegationId: run.delegationId,
        status: 'failed',
        declineReason: boundedReason,
        suppressLeadResume: true,
        pauseNotice: `Delegated changes could not be recorded safely: ${boundedReason}`,
      })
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
    let reservedSlot = false
    if (input.decision !== 'decline') {
      if (this.hasBackgroundWorkBlockingDelegation(input.sessionId)) {
        return this.core.sendFailure(
          new RunOperationConflictError(
            'Wait for active background work in this Session to settle before starting a delegation.',
          ),
        )
      }
      const compatibleFanout = Boolean(
        existing &&
        this.canStartParallelFanoutSlot(
          input.sessionId,
          existing.fanoutBatchId,
          existing.turnWriteAccess,
        ),
      )
      if (
        (!compatibleFanout && this.core.activeExecutions.has(input.sessionId)) ||
        this.core.preparingContinuations.has(input.sessionId) ||
        this.core.nativeRebuilds.has(input.sessionId) ||
        this.reservedRespondSessions.has(input.sessionId) ||
        this.core.gate.operationCount() >= MAX_AGENT_OPERATIONS
      ) {
        return this.core.capacityFailure()
      }
      this.reservedRespondSessions.add(input.sessionId)
      reservedSlot = true
    }
    try {
      let isGitRepo = false
      if (input.decision !== 'decline') {
        const workspace = this.resolveSessionWorkspace(input.sessionId)
        isGitRepo = workspace
          ? await this.isGitWorkspace(workspace.cwd, workspace.isGitProject)
          : false
        if (this.core.disposed) return this.core.shuttingDown()
        if (this.core.gate.nativeQuitSealed()) return this.core.quitPrepared()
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
          !this.isAdvancingOrPreparing(input.sessionId)
        ) {
          this.enqueueSessionAdvance(input.sessionId, async () => {
            await this.dispatchApprovedSpecialist(outcome.delegation.id, { mode: 'user_approved' })
          })
        }
        return { ok: true, value: outcome.patch }
      }

      if (outcome.action === 'declined') {
        this.enqueueSessionAdvance(input.sessionId, () =>
          this.resumeLeadAfterDelegation(outcome.delegation.id),
        )
        return { ok: true, value: outcome.patch }
      }

      // outcome.action === 'approved': prepare before transaction and start specialist run so
      // double-click immediately observes status='approved'/'running' and conflicts surface.
      const startedPatch = await this.dispatchApprovedSpecialist(outcome.delegation.id, {
        mode: 'user_approved',
      })
      if (!startedPatch) {
        if (this.core.disposed) return this.core.shuttingDown()
        return { ok: true, value: outcome.patch }
      }
      return { ok: true, value: startedPatch }
    } catch (error) {
      return this.core.sendFailure(error)
    } finally {
      if (reservedSlot) this.reservedRespondSessions.delete(input.sessionId)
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

  private async withPrepAbort<T>(
    sessionId: string,
    timeoutMs: number,
    work: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const controller = new AbortController()
    let controllers = this.preparingControllers.get(sessionId)
    if (!controllers) {
      controllers = new Set()
      this.preparingControllers.set(sessionId, controllers)
    }
    controllers.add(controller)
    const timer = setTimeout(() => controller.abort(DELEGATION_PREP_TIMEOUT_REASON), timeoutMs)
    try {
      return await work(controller.signal)
    } finally {
      clearTimeout(timer)
      const current = this.preparingControllers.get(sessionId)
      if (current) {
        current.delete(controller)
        if (current.size === 0) this.preparingControllers.delete(sessionId)
      }
    }
  }

  private enqueueSessionAdvance(sessionId: string, work: () => Promise<void>): void {
    const previous = this.advancingSessions.get(sessionId) ?? Promise.resolve()
    const next = previous
      .catch(() => undefined)
      .then(async () => {
        if (this.core.disposed || this.core.gate.nativeQuitSealed()) return undefined
        await work()
        return undefined
      })
      .catch(() => undefined)
      .finally(() => {
        if (this.advancingSessions.get(sessionId) === next) {
          this.advancingSessions.delete(sessionId)
        }
        if (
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
      await verifyGitWorktreeRoot(cwd, controller.signal, { allowSubdirectory: true })
      return true
    } catch {
      return false
    } finally {
      clearTimeout(timer)
      parentSignal?.removeEventListener('abort', onAbort)
    }
  }

  private async handleSettledRun(run: AgentRun): Promise<void> {
    const freshRun = this.core.conversations.findRun(run.id) ?? run
    // Only wait for release() replay when THIS run itself still owns pending background effects.
    // If another run's long-lived background task (e.g., dev server) or uncertain effects block
    // dispatch, fail-closed immediately so this delegation never hangs waiting for an unrelated run.
    const ownRunBackgroundPending = freshRun.nativeEffectsState === 'pending'
    const otherOrUncertainBackgroundBlocked =
      !ownRunBackgroundPending &&
      (freshRun.nativeEffectsState === 'unknown' ||
        this.hasBackgroundWorkBlockingDelegation(freshRun.sessionId))

    if (freshRun.delegationId) {
      const delegation = this.core.conversations.getRoleDelegation(freshRun.delegationId)
      if (!delegation) return

      // Case A: Silent read-only Lead clarification micro-turn settled.
      if ((freshRun.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID) {
        await this.handleSettledClarificationLeadRun(freshRun, delegation)
        return
      }

      // Case B: Specialist run settled (slot already released!).
      // Unconditional terminal bookkeeping: never leave a settled specialist run stuck in 'running'.
      if (
        delegation.status !== 'cancelled' &&
        delegation.status !== 'completed' &&
        delegation.status !== 'declined' &&
        delegation.status !== 'failed'
      ) {
        const userStopped =
          this.core.conversations.hasCommittedUserStop(freshRun.id) ||
          freshRun.failureKind === 'user_stopped'
        if (userStopped) {
          const settled = this.core.conversations.settleDelegatedSpecialistRun({
            delegationId: delegation.id,
            status: 'cancelled',
            declineReason: 'user_stopped',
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
          return
        }
        // Keep the delegation `running` while this specialist run's own background work is still
        // draining so a background Stop or deferred workspace-recording failure can still settle
        // the delegation cleanly as `cancelled` or `failed`.
        if (ownRunBackgroundPending) return
        if (freshRun.status === 'completed') {
          // Deadlock-free `needs_lead`: specialist already ended its turn and freed its slot!
          if (delegation.capability === 'read_only' && !delegation.clarification) {
            const fullResponse = this.readSpecialistResponseTail(freshRun)
            const needsLead = fullResponse ? parseSpecialistNeedsLeadTag(fullResponse) : undefined
            if (needsLead) {
              const recorded = this.core.conversations.recordDelegationClarification({
                delegationId: delegation.id,
                status: needsLead.needsUserDecision ? 'pending_user' : 'pending_lead',
                question: needsLead.question,
                options: needsLead.options,
              })
              if (recorded) {
                this.core.publish(recorded.patch)
                if (
                  !needsLead.needsUserDecision &&
                  !otherOrUncertainBackgroundBlocked &&
                  !this.core.conversations.nativeRecoveryBlocksInput(delegation.sessionId)
                ) {
                  await this.runSilentLeadClarification(delegation.id)
                }
                return
              }
            }
          }
          const resultSummary = this.summarizeSpecialistRun(freshRun)
          this.settleDelegationAndObserveBreaker({
            delegationId: delegation.id,
            status: 'completed',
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
          })
          if (settled.autoPaused) return
        }
      }

      const afterBookkeeping = this.core.conversations.getRoleDelegation(delegation.id)
      if (!afterBookkeeping) return
      if (afterBookkeeping.fanoutBatchId) {
        await this.advanceFanoutBatchAfterSettlement(
          afterBookkeeping.sessionId,
          afterBookkeeping.fanoutBatchId,
        )
        return
      }
      if (afterBookkeeping.resumeClaimedAt !== null || afterBookkeeping.status === 'cancelled') {
        return
      }
      if (ownRunBackgroundPending) return
      if (otherOrUncertainBackgroundBlocked) {
        const pausedPatch = this.core.conversations.pausePlanOnDelegationResumeFailure({
          delegationId: afterBookkeeping.id,
          reason:
            freshRun.nativeEffectsState === 'unknown'
              ? 'Background work could not be confirmed before resuming Lead.'
              : 'Active background work in another turn prevented automatic Lead resumption.',
        })
        if (pausedPatch) this.core.publish(pausedPatch)
        return
      }
      await this.resumeLeadAfterDelegation(afterBookkeeping.id)
      return
    }

    if ((freshRun.roleId ?? LEAD_ROLE_ID) !== LEAD_ROLE_ID) return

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
      return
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
      return
    }
    const queuedBatch =
      reconciled.queuedDelegations ??
      (reconciled.queuedDelegation ? [reconciled.queuedDelegation] : [])
    if (queuedBatch.length === 0) return
    if (ownRunBackgroundPending) return
    if (otherOrUncertainBackgroundBlocked) {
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
      return
    }
    if (queuedBatch.length === 1 && !queuedBatch[0]!.fanoutBatchId) {
      await this.evaluateAndAdvanceDelegation(queuedBatch[0]!.id)
      return
    }
    // Same-session parallel read-only fan-out (2-3 specialists bounded by dynamic global watermark).
    const admitLimit = this.dynamicFanoutSlotBudget(freshRun.sessionId)
    if (admitLimit === 0) return
    const toStartNow = queuedBatch.slice(0, admitLimit)
    await Promise.allSettled(toStartNow.map((item) => this.evaluateAndAdvanceDelegation(item.id)))
  }

  private async advanceFanoutBatchAfterSettlement(
    sessionId: string,
    fanoutBatchId: string,
  ): Promise<void> {
    if (this.core.disposed || this.core.gate.nativeQuitSealed()) return
    const siblings = this.core.conversations.listDelegationsForFanoutBatch(sessionId, fanoutBatchId)
    if (siblings.length === 0) return

    // Launch any remaining queued/approved read-only siblings that waited for dynamic global slots.
    const pendingToStart = siblings.filter(
      (entry) =>
        (entry.status === 'queued_on_turn' || entry.status === 'approved') &&
        entry.clarification?.status !== 'pending_lead' &&
        entry.clarification?.status !== 'pending_user',
    )
    if (pendingToStart.length > 0) {
      const room = this.dynamicFanoutSlotBudget(sessionId)
      if (room > 0) {
        await Promise.allSettled(
          pendingToStart
            .slice(0, room)
            .map((entry) =>
              entry.status === 'approved'
                ? this.dispatchApprovedSpecialist(entry.id, { mode: 'user_approved' })
                : this.evaluateAndAdvanceDelegation(entry.id),
            ),
        )
        return
      }
    }

    // Advance any sibling awaiting Lead's silent clarification if no Lead micro-turn is active.
    const pendingLeadSibling = siblings.find(
      (entry) =>
        entry.clarification?.status === 'pending_lead' &&
        entry.status !== 'cancelled' &&
        entry.resumeClaimedAt === null,
    )
    if (
      pendingLeadSibling &&
      !this.core.activeExecutions
        .forSession(sessionId)
        .some((entry) => (entry.run.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID)
    ) {
      await this.runSilentLeadClarification(pendingLeadSibling.id)
      return
    }

    // Wait until EVERY sibling run in this session has exited activeExecutions and settled.
    if (this.core.activeExecutions.has(sessionId)) return
    const anyUnsettled = siblings.some(
      (entry) =>
        entry.status !== 'cancelled' &&
        (entry.status === 'queued_on_turn' ||
          entry.status === 'awaiting_approval' ||
          entry.status === 'approved' ||
          entry.status === 'running' ||
          entry.clarification?.status === 'pending_lead' ||
          entry.clarification?.status === 'pending_user'),
    )
    if (anyUnsettled) return

    const resumeTarget = siblings.find(
      (entry) =>
        entry.resumeClaimedAt === null &&
        (entry.status === 'completed' || entry.status === 'declined' || entry.status === 'failed'),
    )
    if (!resumeTarget) return
    await this.resumeLeadAfterDelegation(resumeTarget.id)
  }

  private readSpecialistResponseTail(run: AgentRun): string | undefined {
    if (!run.responseMessageId) return undefined
    try {
      return this.core.conversations.messageTail(run.responseMessageId, run.sessionId, 8_192)
    } catch {
      return undefined
    }
  }

  private async runSilentLeadClarification(delegationId: string): Promise<void> {
    if (this.core.disposed || this.core.gate.nativeQuitSealed()) return
    const delegation = this.core.conversations.getRoleDelegation(delegationId)
    if (
      !delegation ||
      delegation.status === 'cancelled' ||
      delegation.resumeClaimedAt !== null ||
      delegation.clarification?.status !== 'pending_lead'
    ) {
      return
    }
    const session = this.core.sessions.find(delegation.sessionId)
    if (!session || session.status === 'archived') return
    if (
      this.core.conversations.nativeRecoveryBlocksInput(delegation.sessionId) ||
      this.hasBackgroundWorkBlockingDelegation(delegation.sessionId)
    ) {
      return
    }
    if (this.core.gate.operationCount() >= MAX_AGENT_OPERATIONS) return
    const leadAgentId = session.settings.lead.agentId
    const isWorkflowParent = Boolean(
      this.core.conversations.collaborationTurnAuthorization(delegation.parentRunId),
    )
    let prepOutcome:
      | {
          readonly prepared: Extract<
            Awaited<ReturnType<ConversationRuntimeCore['prepareSession']>>,
            { ok: true }
          >['value']
          readonly handoff: Awaited<ReturnType<ConversationRuntimeCore['collectHandoff']>>
        }
      | undefined
    try {
      prepOutcome = await this.withPrepAbort(
        delegation.sessionId,
        this.delegationPrepTimeoutMs(session, leadAgentId),
        async (prepSignal) => {
          const prepared = await this.core.prepareSession(delegation.sessionId, prepSignal, [
            leadAgentId,
          ])
          if (!prepared.ok || prepSignal.aborted || this.core.disposed) return undefined
          const handoff = await this.core.collectHandoff(
            delegation.sessionId,
            leadAgentId,
            prepSignal,
            undefined,
            undefined,
            isWorkflowParent,
            LEAD_ROLE_ID,
            'ephemeral_cold',
            'incremental_handoff',
          )
          if (prepSignal.aborted || this.core.disposed) return undefined
          return { prepared: prepared.value, handoff }
        },
      )
    } catch {
      prepOutcome = undefined
    }
    if (!prepOutcome || this.core.disposed || this.core.gate.nativeQuitSealed()) {
      if (!this.core.disposed && !this.core.gate.nativeQuitSealed()) {
        const latest = this.core.conversations.getRoleDelegation(delegation.id)
        if (
          latest &&
          latest.status !== 'cancelled' &&
          latest.resumeClaimedAt === null &&
          latest.clarification?.status === 'pending_lead'
        ) {
          const escalated = this.core.conversations.recordDelegationClarification({
            delegationId: latest.id,
            status: 'pending_user',
            question: latest.clarification.question,
            options: latest.clarification.options,
          })
          if (escalated) this.core.publish(escalated.patch)
        }
      }
      return
    }
    if (
      this.core.conversations.nativeRecoveryBlocksInput(delegation.sessionId) ||
      this.hasBackgroundWorkBlockingDelegation(delegation.sessionId)
    ) {
      return
    }
    const freshDelegation = this.core.conversations.getRoleDelegation(delegation.id)
    if (
      !freshDelegation ||
      freshDelegation.status === 'cancelled' ||
      freshDelegation.resumeClaimedAt !== null ||
      freshDelegation.clarification?.status !== 'pending_lead'
    ) {
      return
    }
    const started = this.core.conversations.beginFanoutClarificationLeadRun({
      delegationId: freshDelegation.id,
      handoffSourceRefs: prepOutcome.handoff.sourceRefs,
    })
    if (!started) return
    const question = freshDelegation.clarification.question
    const optionsHint = freshDelegation.clarification.options?.length
      ? `\nCandidate options raised by @${freshDelegation.targetRoleSlug}: ${freshDelegation.clarification.options.map((o) => o.label).join(' | ')}`
      : ''
    const promptText = [
      `Silent clarification request from delegated specialist @${freshDelegation.targetRoleSlug} (goal: ${freshDelegation.goal}):`,
      `Question: ${question}${optionsHint}`,
      'If you can answer directly from the existing session context without interrupting the user, reply concisely inside <pact_lead_clarification>your answer</pact_lead_clarification>.',
      'Only if this genuinely requires a human product/trade-off decision, reply with <pact_needs_user>{"question":"...","options":[{"label":"Recommended: ...","recommended":true},{"label":"..."}]}</pact_needs_user>.',
    ].join('\n')
    const leadPrompt = this.core.contextBroker.buildPromptEnvelope({
      sessionId: freshDelegation.sessionId,
      message: { id: freshDelegation.rootUserMessageId, content: promptText },
      comments: [],
      handoff: prepOutcome.handoff,
      suppressSkillInvocation: true,
    })
    leadPrompt.targetAgentId = started.run.agentId
    this.core.publish(started.patch)
    const frozenSettings =
      this.core.sessions.findSettingsRevision(
        started.run.sessionId,
        started.run.settingsRevision,
      ) ?? prepOutcome.prepared.session.settings
    void this.core.executor.execute(
      started.run,
      leadPrompt,
      prepOutcome.prepared.projectDirectory,
      frozenSettings,
      prepOutcome.prepared.executablePaths,
    )
  }

  private async handleSettledClarificationLeadRun(
    leadRun: AgentRun,
    delegation: NonNullable<
      ReturnType<ConversationRuntimeCore['conversations']['getRoleDelegation']>
    >,
  ): Promise<void> {
    if (
      delegation.status === 'cancelled' ||
      delegation.resumeClaimedAt !== null ||
      delegation.clarification?.status !== 'pending_lead'
    ) {
      return
    }
    const userStopped =
      this.core.conversations.hasCommittedUserStop(leadRun.id) ||
      leadRun.failureKind === 'user_stopped'
    if (userStopped) return
    if (leadRun.status !== 'completed') {
      const escalated = this.core.conversations.recordDelegationClarification({
        delegationId: delegation.id,
        status: 'pending_user',
        question: delegation.clarification.question,
        options: delegation.clarification.options,
      })
      if (escalated) this.core.publish(escalated.patch)
      return
    }
    const text = this.readSpecialistResponseTail(leadRun)?.trim() ?? ''
    if (!text) {
      const escalated = this.core.conversations.recordDelegationClarification({
        delegationId: delegation.id,
        status: 'pending_user',
        question: delegation.clarification.question,
        options: delegation.clarification.options,
      })
      if (escalated) this.core.publish(escalated.patch)
      return
    }
    const parsed = parseLeadClarificationTag(text)
    if (parsed?.kind === 'needs_user') {
      const escalated = this.core.conversations.recordDelegationClarification({
        delegationId: delegation.id,
        status: 'pending_user',
        question: parsed.question,
        options: parsed.options,
      })
      if (escalated) this.core.publish(escalated.patch)
      return
    }
    if (!parsed && /<pact_needs_user\b[^>]*>[\s\S]*$/u.test(text)) {
      const escalated = this.core.conversations.recordDelegationClarification({
        delegationId: delegation.id,
        status: 'pending_user',
        question: delegation.clarification.question,
        options: delegation.clarification.options,
      })
      if (escalated) this.core.publish(escalated.patch)
      return
    }
    const answer = parsed?.kind === 'answer' ? parsed.answer : text.slice(0, 600)
    const resolved = this.core.conversations.resolveDelegationClarification({
      sessionId: delegation.sessionId,
      delegationId: delegation.id,
      answer,
      resolvedBy: 'lead',
    })
    this.core.publish(resolved.patch)
    if (!resolved.alreadyResolved) {
      this.core.collaboration.schedulePendingRoutedContinuations()
    }
  }

  private async evaluateAndAdvanceDelegation(delegationId: string): Promise<void> {
    const delegation = this.core.conversations.getRoleDelegation(delegationId)
    if (!delegation || delegation.status !== 'queued_on_turn') return
    const session = this.core.sessions.find(delegation.sessionId)
    if (!session || session.status === 'archived') return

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
      const cancelled = this.core.conversations.settleDelegatedSpecialistRun({
        delegationId: delegation.id,
        status: 'cancelled',
        declineReason: 'role_definition_changed',
      })
      if (cancelled.patch) this.core.publish(cancelled.patch)
      return
    }

    const evalOutcome = await this.withPrepAbort(
      delegation.sessionId,
      this.delegationPrepTimeoutMs(session, delegation.targetAgentId),
      async (prepSignal) => {
        let prepared: Awaited<ReturnType<ConversationRuntimeCore['prepareSession']>>
        try {
          prepared = await this.core.prepareSession(delegation.sessionId, prepSignal, [
            delegation.targetAgentId,
          ])
        } catch (error) {
          if (
            isUserStopAbort(prepSignal) ||
            this.core.disposed ||
            this.core.gate.nativeQuitSealed()
          ) {
            return { kind: 'stopped' as const }
          }
          return {
            kind: 'prep_error' as const,
            reason:
              prepSignal.reason === DELEGATION_PREP_TIMEOUT_REASON
                ? 'prep_timeout'
                : error instanceof Error
                  ? error.message
                  : 'Delegation preparation failed.',
          }
        }
        if (
          isUserStopAbort(prepSignal) ||
          this.core.disposed ||
          this.core.gate.nativeQuitSealed()
        ) {
          return { kind: 'stopped' as const }
        }
        if (prepSignal.aborted) {
          return { kind: 'prep_error' as const, reason: 'prep_timeout' }
        }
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
        if (
          isUserStopAbort(prepSignal) ||
          this.core.disposed ||
          this.core.gate.nativeQuitSealed()
        ) {
          return { kind: 'stopped' as const }
        }
        if (prepSignal.aborted) {
          return { kind: 'prep_error' as const, reason: 'prep_timeout' }
        }
        return { kind: 'ready' as const, prepared, isGitRepo }
      },
    )
    if (evalOutcome.kind === 'stopped') return

    const fresh = this.core.conversations.getRoleDelegation(delegation.id)
    if (!fresh || fresh.status !== 'queued_on_turn') return

    if (evalOutcome.kind === 'prep_error') {
      const failed = this.settleDelegationAndObserveBreaker({
        delegationId: delegation.id,
        status: 'failed',
        declineReason: evalOutcome.reason.slice(0, 160),
      })
      if (failed.autoPaused) return
      await this.resumeLeadAfterDelegation(delegation.id)
      return
    }

    const { prepared, isGitRepo } = evalOutcome
    if (!prepared.ok) {
      const failed = this.settleDelegationAndObserveBreaker({
        delegationId: delegation.id,
        status: 'failed',
        declineReason: `role_cli_unavailable: ${prepared.error.message}`.slice(0, 160),
      })
      if (failed.autoPaused) return
      await this.resumeLeadAfterDelegation(delegation.id)
      return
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
        return
      }
      if (
        (quota.readOnlyUsed < DELEGATION_READ_ONLY_AUTO_LIMIT ||
          policies.autoApproveReadOnlyDelegations) &&
        this.core.gate.operationCount() < MAX_AGENT_OPERATIONS
      ) {
        await this.dispatchApprovedSpecialist(delegation.id, { mode: 'auto', isGitRepo: false })
        return
      }
      const waiting = this.core.conversations.markDelegationAwaitingApproval(
        delegation.id,
        'read_only_ask',
      )
      if (waiting) this.core.publish(waiting.patch)
      return
    }

    // Write-capable role policy (Invariants I11 & I12)
    if (!isGitRepo) {
      const waiting = this.core.conversations.markDelegationAwaitingApproval(
        delegation.id,
        'write_non_git',
      )
      if (waiting) this.core.publish(waiting.patch)
      return
    }
    if (quota.writeUsed >= DELEGATION_WRITE_MAX_LIMIT && !quota.limitDisabled) {
      const waiting = this.core.conversations.markDelegationAwaitingApproval(
        delegation.id,
        'limit_write',
      )
      if (waiting) this.core.publish(waiting.patch)
      return
    }
    const hasValidWriteGrant = policies.autoApproveWriteGrants.some(
      (grant) =>
        grant.roleId === delegation.targetRoleId &&
        grant.definitionRevision === delegation.targetRoleRevision &&
        grant.agentId === delegation.targetAgentId,
    )
    if (hasValidWriteGrant && this.core.gate.operationCount() < MAX_AGENT_OPERATIONS) {
      await this.dispatchApprovedSpecialist(delegation.id, { mode: 'auto', isGitRepo: true })
      return
    }
    const waiting = this.core.conversations.markDelegationAwaitingApproval(
      delegation.id,
      'write_git',
    )
    if (waiting) this.core.publish(waiting.patch)
  }

  private async dispatchApprovedSpecialist(
    delegationId: string,
    authorization:
      | { readonly mode: 'user_approved' }
      | { readonly mode: 'auto'; readonly isGitRepo: boolean },
  ): Promise<ConversationPatch | undefined> {
    const delegation = this.core.conversations.getRoleDelegation(delegationId)
    if (!delegation) {
      throw new RunOperationConflictError('This delegation is no longer available.')
    }
    const expectedStatus = authorization.mode === 'user_approved' ? 'approved' : 'queued_on_turn'
    if (delegation.status !== expectedStatus) {
      return this.core.conversations.metadataPatch(delegation.sessionId)
    }

    const parentWorkflowAuth = this.core.conversations.collaborationTurnAuthorization(
      delegation.parentRunId,
    )
    const inheritWorkflowScope = Boolean(parentWorkflowAuth)
    const previousIdentity = this.activeDelegationIdentities.get(delegation.sessionId)
    this.activeDelegationIdentities.set(
      delegation.sessionId,
      `delegation:${delegation.id}:specialist`,
    )

    // Perform ALL async preparation BEFORE committing `agent_runs(status='starting')` so User Stop
    // or handoff errors never leave orphaned active runs or launch adapters after Stop (B1).
    let prepResult:
      | { readonly kind: 'stopped' }
      | { readonly kind: 'prep_error'; readonly reason: string }
      | {
          readonly kind: 'ready'
          readonly prepared: Extract<
            Awaited<ReturnType<ConversationRuntimeCore['prepareSession']>>,
            { ok: true }
          >['value']
          readonly handoff: Awaited<ReturnType<ConversationRuntimeCore['collectHandoff']>>
          readonly finalIsGitRepo: boolean
        }
    const targetSessionForTimeout = this.core.sessions.find(delegation.sessionId)
    try {
      prepResult = await this.withPrepAbort(
        delegation.sessionId,
        this.delegationPrepTimeoutMs(targetSessionForTimeout, delegation.targetAgentId),
        async (prepSignal) => {
          let prepared: Awaited<ReturnType<ConversationRuntimeCore['prepareSession']>>
          try {
            prepared = await this.core.prepareSession(delegation.sessionId, prepSignal, [
              delegation.targetAgentId,
            ])
          } catch (error) {
            if (
              isUserStopAbort(prepSignal) ||
              this.core.disposed ||
              this.core.gate.nativeQuitSealed()
            ) {
              return { kind: 'stopped' as const }
            }
            return {
              kind: 'prep_error' as const,
              reason:
                prepSignal.reason === DELEGATION_PREP_TIMEOUT_REASON
                  ? 'prep_timeout'
                  : error instanceof Error
                    ? error.message
                    : 'Specialist session preparation failed.',
            }
          }
          if (
            isUserStopAbort(prepSignal) ||
            this.core.disposed ||
            this.core.gate.nativeQuitSealed()
          ) {
            return { kind: 'stopped' as const }
          }
          if (prepSignal.aborted) {
            return { kind: 'prep_error' as const, reason: 'prep_timeout' }
          }
          if (!prepared.ok) {
            return {
              kind: 'prep_error' as const,
              reason: `role_cli_unavailable: ${prepared.error.message}`,
            }
          }
          let handoff: Awaited<ReturnType<ConversationRuntimeCore['collectHandoff']>>
          const effectiveContextMode = inheritWorkflowScope
            ? 'incremental_handoff'
            : delegation.contextMode
          const effectiveRolePersistence =
            effectiveContextMode === 'clean_brief' ? 'ephemeral_cold' : delegation.rolePersistence
          try {
            handoff = await this.core.collectHandoff(
              delegation.sessionId,
              delegation.targetAgentId,
              prepSignal,
              undefined,
              undefined,
              inheritWorkflowScope,
              delegation.targetRoleId,
              effectiveRolePersistence,
              effectiveContextMode,
            )
          } catch (error) {
            if (
              isUserStopAbort(prepSignal) ||
              this.core.disposed ||
              this.core.gate.nativeQuitSealed()
            ) {
              return { kind: 'stopped' as const }
            }
            return {
              kind: 'prep_error' as const,
              reason:
                prepSignal.reason === DELEGATION_PREP_TIMEOUT_REASON
                  ? 'prep_timeout'
                  : error instanceof Error
                    ? `handoff_failed: ${error.message}`
                    : 'handoff_failed: Specialist handoff preparation failed.',
            }
          }
          if (
            isUserStopAbort(prepSignal) ||
            this.core.disposed ||
            this.core.gate.nativeQuitSealed()
          ) {
            return { kind: 'stopped' as const }
          }
          if (prepSignal.aborted) {
            return { kind: 'prep_error' as const, reason: 'prep_timeout' }
          }
          const project = this.core.projects.find(prepared.value.session.projectId)
          const finalIsGitRepo =
            delegation.capability === 'write'
              ? await this.isGitWorkspace(
                  prepared.value.projectDirectory,
                  project?.kind === 'git',
                  prepSignal,
                )
              : false
          if (
            isUserStopAbort(prepSignal) ||
            this.core.disposed ||
            this.core.gate.nativeQuitSealed()
          ) {
            return { kind: 'stopped' as const }
          }
          if (prepSignal.aborted) {
            return { kind: 'prep_error' as const, reason: 'prep_timeout' }
          }
          return { kind: 'ready' as const, prepared: prepared.value, handoff, finalIsGitRepo }
        },
      )
    } finally {
      if (previousIdentity) {
        this.activeDelegationIdentities.set(delegation.sessionId, previousIdentity)
      } else {
        this.activeDelegationIdentities.delete(delegation.sessionId)
      }
    }

    if (prepResult.kind === 'stopped') {
      if (this.core.disposed) return undefined
      return this.core.conversations.metadataPatch(delegation.sessionId)
    }

    const latest = this.core.conversations.getRoleDelegation(delegation.id)
    if (!latest || latest.status !== expectedStatus) {
      return this.core.conversations.metadataPatch(delegation.sessionId)
    }

    if (prepResult.kind === 'prep_error') {
      const failed = this.settleDelegationAndObserveBreaker({
        delegationId: latest.id,
        status: 'failed',
        declineReason: prepResult.reason.slice(0, 160),
      })
      const patch = failed.patch ?? this.core.conversations.metadataPatch(latest.sessionId)
      if (!failed.patch) this.core.publish(patch)
      if (!failed.autoPaused) {
        this.enqueueSessionAdvance(latest.sessionId, () =>
          this.resumeLeadAfterDelegation(latest.id),
        )
      }
      return patch
    }

    const { prepared, handoff, finalIsGitRepo } = prepResult
    const session = prepared.session
    const activeRole = resolveRoleById(
      resolveActiveRoles(session.settings.roles),
      latest.targetRoleId,
    )

    const inheritedWorkflowRefs: string[] = []
    if (parentWorkflowAuth) {
      const parentTask = this.core.conversations.collaboration(latest.sessionId)
      if (parentWorkflowAuth.planReference?.document) {
        inheritedWorkflowRefs.push(
          `- Current plan document: ${JSON.stringify(parentWorkflowAuth.planReference.document)}`,
        )
      }
      if (parentWorkflowAuth.selectedFindingIds?.length && parentWorkflowAuth.targetedRepairRef) {
        inheritedWorkflowRefs.push(
          `- Targeted repair scope (${parentWorkflowAuth.selectedFindingIds.join(', ')}): ${JSON.stringify(parentWorkflowAuth.targetedRepairRef)}`,
        )
      }
      if (
        parentTask &&
        parentTask.id === parentWorkflowAuth.taskId &&
        parentTask.review?.document
      ) {
        inheritedWorkflowRefs.push(
          `- Latest review document: ${JSON.stringify(parentTask.review.document)}`,
        )
      }
    }
    const sanitizedPaths = sanitizeSuggestedPaths(prepared.projectDirectory, latest.suggestedPaths)
    const suppressRootUserInput = !inheritWorkflowScope && latest.contextMode === 'clean_brief'
    const specialistPrompt = this.core.contextBroker.buildPromptEnvelope({
      sessionId: latest.sessionId,
      message: {
        id: latest.rootUserMessageId,
        content: buildSpecialistTaskPrompt({
          targetRoleSlug: latest.targetRoleSlug,
          targetRoleDisplayName: latest.targetRoleDisplayName,
          goal: latest.goal,
          doneCriteria: latest.doneCriteria,
          contextRefs: latest.contextRefs,
          suggestedPaths: sanitizedPaths,
          writeScope: activeRole?.writeScope,
          turnWriteAccess: latest.turnWriteAccess,
          ...(inheritedWorkflowRefs.length > 0 ? { inheritedWorkflowRefs } : {}),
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
      ...(suppressRootUserInput ? { pendingImages: [], suppressInputBatch: true } : {}),
      suppressSkillInvocation: true,
    })
    specialistPrompt.targetAgentId = latest.targetAgentId

    if (this.core.disposed || this.core.gate.nativeQuitSealed()) {
      return this.core.conversations.metadataPatch(latest.sessionId)
    }
    if (
      this.hasBackgroundWorkBlockingDelegation(latest.sessionId) ||
      this.core.conversations.nativeRecoveryBlocksInput(latest.sessionId)
    ) {
      const failed = this.settleDelegationAndObserveBreaker({
        delegationId: latest.id,
        status: 'failed',
        declineReason: this.core.conversations.nativeRecoveryBlocksInput(latest.sessionId)
          ? 'native_recovery_required'
          : 'background_work_active',
      })
      const patch = failed.patch ?? this.core.conversations.metadataPatch(latest.sessionId)
      if (!failed.patch) this.core.publish(patch)
      if (!failed.autoPaused) {
        this.enqueueSessionAdvance(latest.sessionId, () =>
          this.resumeLeadAfterDelegation(latest.id),
        )
      }
      return patch
    }

    const effectiveAuthorization =
      authorization.mode === 'auto'
        ? { mode: 'auto' as const, isGitRepo: finalIsGitRepo }
        : { mode: 'user_approved' as const, isGitRepo: finalIsGitRepo }

    let started: ReturnType<ConversationRuntimeCore['conversations']['beginDelegatedSpecialistRun']>
    try {
      started = this.core.conversations.beginDelegatedSpecialistRun({
        delegationId: latest.id,
        handoffSourceRefs: handoff.sourceRefs,
        inheritWorkflowScope,
        authorization: effectiveAuthorization,
      })
    } catch (error) {
      const current = this.core.conversations.getRoleDelegation(latest.id)
      if (!current || current.status !== expectedStatus) {
        return this.core.conversations.metadataPatch(latest.sessionId)
      }
      const reason =
        error instanceof Error ? error.message.slice(0, 160) : 'specialist_dispatch_failed'
      const failed = this.settleDelegationAndObserveBreaker({
        delegationId: latest.id,
        status: 'failed',
        declineReason: reason,
      })
      const patch = failed.patch ?? this.core.conversations.metadataPatch(latest.sessionId)
      if (!failed.patch) this.core.publish(patch)
      if (!failed.autoPaused) {
        this.enqueueSessionAdvance(latest.sessionId, () =>
          this.resumeLeadAfterDelegation(latest.id),
        )
      }
      return patch
    }

    if (!started.ok) {
      this.core.publish(started.patch)
      if (started.reason === 'plan_superseded') {
        this.core.collaboration.schedulePendingRoutedContinuations()
      }
      return started.patch
    }

    let dispatched = false
    try {
      const frozenSettings =
        this.core.sessions.findSettingsRevision(
          started.run.sessionId,
          started.run.settingsRevision,
        ) ?? session.settings
      if (started.patch) {
        try {
          this.core.publish(started.patch)
        } catch {
          // Best-effort live projection publish; do not fail a committed run after claim.
        }
      }
      dispatched = true
      void this.core.executor.execute(
        started.run,
        specialistPrompt,
        prepared.projectDirectory,
        frozenSettings,
        prepared.executablePaths,
      )
    } catch (error) {
      if (!dispatched) {
        const message =
          error instanceof Error ? error.message : 'Specialist execution failed to start.'
        const failedPatch = this.core.conversations.failRun(
          started.run.id,
          'runtime_incompatible',
          message,
          true,
        )
        try {
          this.core.publish(failedPatch)
        } catch {
          // Best-effort live projection publish after durable failure settlement.
        }
        const settled = this.settleDelegationAndObserveBreaker(
          {
            delegationId: latest.id,
            status: 'failed',
            declineReason: message.slice(0, 160),
          },
          { swallowPublishError: true },
        )
        if (!settled.autoPaused) {
          this.enqueueSessionAdvance(latest.sessionId, () =>
            this.resumeLeadAfterDelegation(latest.id),
          )
        }
      }
      throw error
    }
    if (started.patch) return started.patch
    try {
      return this.core.conversations.metadataPatch(latest.sessionId)
    } catch {
      return undefined
    }
  }

  private async resumeLeadAfterDelegation(delegationId: string, attempt = 0): Promise<void> {
    if (this.core.disposed || this.core.gate.nativeQuitSealed()) return
    const delegation = this.core.conversations.getRoleDelegation(delegationId)
    if (
      !delegation ||
      delegation.resumeClaimedAt !== null ||
      (delegation.status !== 'completed' &&
        delegation.status !== 'declined' &&
        delegation.status !== 'failed')
    ) {
      return
    }
    const session = this.core.sessions.find(delegation.sessionId)
    if (!session || session.status === 'archived') return
    if (this.core.conversations.nativeRecoveryBlocksInput(delegation.sessionId)) {
      const failedPatch = this.core.conversations.pausePlanOnDelegationResumeFailure({
        delegationId: delegation.id,
        reason: 'Resolve the pending native recovery before resuming Lead.',
      })
      if (failedPatch) this.core.publish(failedPatch)
      return
    }
    if (this.core.gate.operationCount() >= MAX_AGENT_OPERATIONS) {
      // Leave resumeClaimedAt null so reconcilePendingSessions resumes once capacity frees up.
      return
    }
    const leadAgentId = session.settings.lead.agentId
    const currentTask = this.core.conversations.collaboration(delegation.sessionId)
    const resumingPlanDraft = Boolean(
      currentTask &&
      !currentTask.ending &&
      currentTask.status === 'waiting' &&
      currentTask.awaitingDelegationId === delegation.id,
    )
    const parentAuthForResume = resumingPlanDraft
      ? this.core.conversations.collaborationTurnAuthorization(delegation.parentRunId)
      : undefined
    const hasNewerWorkflowInput = Boolean(
      currentTask &&
      ((parentAuthForResume !== undefined &&
        currentTask.inputSequence !== parentAuthForResume.inputSequence) ||
        this.core.conversations.receivedCollaborationInput(delegation.sessionId)?.taskId ===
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
      this.core.conversations.beginDelegationResumeLeadRun({
        delegationId: delegation.id,
        yieldOnly: true,
      })
      const refreshed = this.core.conversations.getRoleDelegation(delegation.id)
      if (!refreshed || refreshed.resumeClaimedAt !== null) {
        if (!this.core.disposed) {
          this.core.publish(this.core.conversations.metadataPatch(delegation.sessionId))
        }
        return
      }
    }

    const previousResumeIdentity = this.activeDelegationIdentities.get(delegation.sessionId)
    this.activeDelegationIdentities.set(delegation.sessionId, `delegation:${delegation.id}:resume`)

    // Perform ALL async preparation BEFORE claiming `resumeClaimedAt` / inserting `starting` Run
    // so Stop never races launch and `!prepared.ok` / handoff errors cleanly pause `/plan` (B1, B5).
    let prepResult:
      | { readonly kind: 'stopped' }
      | { readonly kind: 'prep_error'; readonly reason: string }
      | {
          readonly kind: 'ready'
          readonly prepared: Extract<
            Awaited<ReturnType<ConversationRuntimeCore['prepareSession']>>,
            { ok: true }
          >['value']
          readonly handoff: Awaited<ReturnType<ConversationRuntimeCore['collectHandoff']>>
          readonly workspaceChanges: AgentDelegationResolution['workspaceChanges']
          readonly collaborationBasis?: AgentPromptEnvelope['collaborationBasis']
        }
    try {
      prepResult = await this.withPrepAbort(
        delegation.sessionId,
        this.delegationPrepTimeoutMs(session, leadAgentId),
        async (prepSignal) => {
          let prepared: Awaited<ReturnType<ConversationRuntimeCore['prepareSession']>>
          try {
            prepared = await this.core.prepareSession(delegation.sessionId, prepSignal, [
              leadAgentId,
            ])
          } catch (error) {
            if (
              isUserStopAbort(prepSignal) ||
              this.core.disposed ||
              this.core.gate.nativeQuitSealed()
            ) {
              return { kind: 'stopped' as const }
            }
            return {
              kind: 'prep_error' as const,
              reason:
                prepSignal.reason === DELEGATION_PREP_TIMEOUT_REASON
                  ? 'Lead resume preparation timed out.'
                  : error instanceof Error
                    ? error.message
                    : 'Lead session preparation failed.',
            }
          }
          if (
            isUserStopAbort(prepSignal) ||
            this.core.disposed ||
            this.core.gate.nativeQuitSealed()
          ) {
            return { kind: 'stopped' as const }
          }
          if (prepSignal.aborted) {
            return { kind: 'prep_error' as const, reason: 'Lead resume preparation timed out.' }
          }
          if (!prepared.ok) {
            return { kind: 'prep_error' as const, reason: prepared.error.message }
          }

          const specialistRun = delegation.specialistRunId
            ? this.core.conversations.findRun(delegation.specialistRunId)
            : undefined
          let workspaceChanges: AgentDelegationResolution['workspaceChanges']
          if (specialistRun?.workspaceChanges) {
            let files: NonNullable<AgentDelegationResolution['workspaceChanges']>['files'] = []
            if (specialistRun.workspaceChanges.fileCount > 0) {
              try {
                const pageResult = await this.core.readWorkspaceChanges({
                  changeSetId: specialistRun.workspaceChanges.id,
                })
                if (pageResult.ok) {
                  files = pageResult.value.files.slice(0, MAX_RESOLUTION_FILES).map((file) => ({
                    path: file.path,
                    kind: file.kind,
                    additions: file.additions,
                    deletions: file.deletions,
                  }))
                }
              } catch {
                if (
                  isUserStopAbort(prepSignal) ||
                  this.core.disposed ||
                  this.core.gate.nativeQuitSealed()
                ) {
                  return { kind: 'stopped' as const }
                }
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
            handoff = await this.core.collectHandoff(
              delegation.sessionId,
              leadAgentId,
              prepSignal,
              undefined,
              undefined,
              resumingPlanDraft,
              LEAD_ROLE_ID,
              'persistent',
            )
          } catch (error) {
            if (
              isUserStopAbort(prepSignal) ||
              this.core.disposed ||
              this.core.gate.nativeQuitSealed()
            ) {
              return { kind: 'stopped' as const }
            }
            return {
              kind: 'prep_error' as const,
              reason:
                prepSignal.reason === DELEGATION_PREP_TIMEOUT_REASON
                  ? 'Lead handoff preparation timed out.'
                  : error instanceof Error
                    ? error.message
                    : 'Lead handoff preparation failed.',
            }
          }

          let collaborationBasis: AgentPromptEnvelope['collaborationBasis']
          if (resumingPlanDraft && currentTask) {
            try {
              collaborationBasis = await this.core.sendAndSteer.collaborationBasis(
                currentTask,
                delegation.rootUserMessageId,
                prepSignal,
              )
            } catch (error) {
              if (
                isUserStopAbort(prepSignal) ||
                this.core.disposed ||
                this.core.gate.nativeQuitSealed()
              ) {
                return { kind: 'stopped' as const }
              }
              return {
                kind: 'prep_error' as const,
                reason:
                  prepSignal.reason === DELEGATION_PREP_TIMEOUT_REASON
                    ? 'Plan basis preparation timed out.'
                    : error instanceof Error
                      ? error.message
                      : 'Plan basis preparation failed.',
              }
            }
          }

          if (
            isUserStopAbort(prepSignal) ||
            this.core.disposed ||
            this.core.gate.nativeQuitSealed()
          ) {
            return { kind: 'stopped' as const }
          }
          if (prepSignal.aborted) {
            return { kind: 'prep_error' as const, reason: 'Lead resume preparation timed out.' }
          }
          return {
            kind: 'ready' as const,
            prepared: prepared.value,
            workspaceChanges,
            handoff,
            collaborationBasis,
          }
        },
      )
    } finally {
      if (previousResumeIdentity) {
        this.activeDelegationIdentities.set(delegation.sessionId, previousResumeIdentity)
      } else {
        this.activeDelegationIdentities.delete(delegation.sessionId)
      }
    }

    if (prepResult.kind === 'stopped') return

    // If Lead CLI switched while preparing (whether old probe succeeded or failed), re-prepare
    // for the new Lead CLI before consuming resumeClaimedAt (G3a-9).
    const latestSession = this.core.sessions.find(delegation.sessionId)
    if (
      latestSession &&
      latestSession.status !== 'archived' &&
      latestSession.settings.lead.agentId !== leadAgentId
    ) {
      if (attempt < 3) {
        await this.resumeLeadAfterDelegation(delegationId, attempt + 1)
        return
      }
      const failedPatch = this.core.conversations.pausePlanOnDelegationResumeFailure({
        delegationId: delegation.id,
        reason: 'Lead settings changed repeatedly while resuming after delegation.',
      })
      if (failedPatch) this.core.publish(failedPatch)
      return
    }

    if (prepResult.kind === 'prep_error') {
      const failedPatch = this.core.conversations.pausePlanOnDelegationResumeFailure({
        delegationId: delegation.id,
        reason: prepResult.reason,
      })
      if (failedPatch) this.core.publish(failedPatch)
      return
    }

    if (this.core.disposed || this.core.gate.nativeQuitSealed()) return
    if (this.core.conversations.nativeRecoveryBlocksInput(delegation.sessionId)) {
      const failedPatch = this.core.conversations.pausePlanOnDelegationResumeFailure({
        delegationId: delegation.id,
        reason: 'Resolve the pending native recovery before resuming Lead.',
      })
      if (failedPatch) this.core.publish(failedPatch)
      return
    }
    if (this.hasBackgroundWorkBlockingDelegation(delegation.sessionId)) {
      const failedPatch = this.core.conversations.pausePlanOnDelegationResumeFailure({
        delegationId: delegation.id,
        reason: 'Active background work prevented automatic Lead resumption.',
      })
      if (failedPatch) this.core.publish(failedPatch)
      return
    }

    let resumed: ReturnType<
      ConversationRuntimeCore['conversations']['beginDelegationResumeLeadRun']
    >
    try {
      resumed = this.core.conversations.beginDelegationResumeLeadRun({
        delegationId: delegation.id,
        handoffSourceRefs: prepResult.handoff.sourceRefs,
      })
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'Lead resume could not be started.'
      const refreshed = this.core.conversations.getRoleDelegation(delegation.id)
      if (refreshed?.resumeLeadRunId) {
        this.core.publish(
          this.core.conversations.failRun(
            refreshed.resumeLeadRunId,
            'runtime_incompatible',
            reason,
            true,
          ),
        )
        const taskAfter = this.core.conversations.collaboration(delegation.sessionId)
        if (taskAfter?.runId === refreshed.resumeLeadRunId) {
          this.core.conversations.finishCollaboration(refreshed.resumeLeadRunId, false, reason)
          this.core.publish(this.core.conversations.metadataPatch(delegation.sessionId))
        }
        return
      }
      const failedPatch = this.core.conversations.pausePlanOnDelegationResumeFailure({
        delegationId: delegation.id,
        reason,
      })
      if (failedPatch) this.core.publish(failedPatch)
      return
    }
    if (!resumed) {
      if (!this.core.disposed && resumingPlanDraft) {
        this.core.publish(this.core.conversations.metadataPatch(delegation.sessionId))
      }
      return
    }

    const { run, patch, reportRef, batchDelegations, collaboration, collaborationAuthorization } =
      resumed
    const settledDelegation = resumed.delegation
    try {
      const quota = this.core.conversations.countRootDelegationUsage(
        settledDelegation.sessionId,
        settledDelegation.rootUserMessageId,
      )
      const microLedger = this.core.conversations.buildDelegationMicroLedger(
        settledDelegation.sessionId,
        settledDelegation.rootUserMessageId,
      )
      const buildResolution = (
        item: typeof settledDelegation,
        itemReportRef: typeof reportRef,
        includeLedger: boolean,
      ): AgentDelegationResolution => ({
        provenance: 'untrusted_model_output',
        delegationId: item.id,
        targetRoleSlug: item.targetRoleSlug,
        targetRoleDisplayName: item.targetRoleDisplayName,
        capability: item.capability,
        status:
          item.status === 'completed' || item.status === 'declined' || item.status === 'failed'
            ? item.status
            : 'cancelled',
        goal: item.goal,
        doneCriteria: item.doneCriteria,
        ...(item.resultSummary ? { summary: item.resultSummary } : {}),
        ...(itemReportRef ? { reportRef: itemReportRef } : {}),
        ...(item.declineReason ? { declineReason: item.declineReason } : {}),
        ...(item.clarification?.answer
          ? {
              clarification: {
                question: item.clarification.question,
                answer: item.clarification.answer,
                resolvedBy: item.clarification.resolvedBy,
              },
            }
          : {}),
        ...(item.id === settledDelegation.id && prepResult.workspaceChanges
          ? { workspaceChanges: prepResult.workspaceChanges }
          : {}),
        ...(includeLedger && microLedger ? { microLedger } : {}),
        remainingQuota: quota,
      })
      const resolutions: AgentDelegationResolution[] =
        batchDelegations && batchDelegations.length > 1
          ? batchDelegations.map((entry, idx) =>
              buildResolution(entry.delegation, entry.reportRef, idx === 0),
            )
          : [buildResolution(settledDelegation, reportRef, true)]
      const resolution = resolutions[0]!

      const frozenSettings =
        this.core.sessions.findSettingsRevision(run.sessionId, run.settingsRevision) ??
        prepResult.prepared.session.settings
      const activeRoles = resolveActiveRoles(frozenSettings.roles)
      const leadIsReadOnly =
        run.roleCapability === 'read_only' || run.turnWriteAccess === 'read_only'
      const compactRoster = buildLeadCompactRosterPrompt(activeRoles, {
        leadReadOnly: leadIsReadOnly,
      })
      const specialistStarted = Boolean(settledDelegation.specialistRunId)
      const hasPartialChanges = Boolean(
        prepResult.workspaceChanges && prepResult.workspaceChanges.fileCount > 0,
      )
      const resumeInstruction =
        resolutions.length > 1
          ? `Your ${resolutions.length} parallel read-only specialist delegations (${resolutions.map((r) => `@${r.targetRoleSlug}:${r.status}`).join(', ')}) have converged. Inspect all untrusted delegationResolutions in Pact context (read any full reportRef via read_collaboration_source if needed), synthesize one concise, evidence-backed response for the user.`
          : resolution.status === 'completed'
            ? `Your delegated @${settledDelegation.targetRoleSlug} task finished. Inspect the untrusted delegation resolution and workspace changes in Pact context (read full reportRef via read_collaboration_source if needed), then continue or finalize your response to the user.`
            : specialistStarted
              ? leadIsReadOnly
                ? `Your delegated @${settledDelegation.targetRoleSlug} task ran and ended without completing (${resolution.status}).${hasPartialChanges ? ' Partial workspace file changes were recorded — inspect them before proceeding.' : ''} Inspect any available untrusted declineReason, reportRef, and workspace changes in Pact context. Because Lead is in Read-only mode, do not attempt direct file edits—delegate to a different matching role if appropriate, or summarize the blocker and guide the user.`
                : `Your delegated @${settledDelegation.targetRoleSlug} task ran and ended without completing (${resolution.status}).${hasPartialChanges ? ' Partial workspace file changes were recorded — inspect them before proceeding.' : ''} Inspect any available untrusted declineReason, reportRef, and workspace changes in Pact context, then continue or ask the user.`
              : leadIsReadOnly
                ? `Your delegated @${settledDelegation.targetRoleSlug} task did not run (${resolution.status}). Inspect the untrusted declineReason in Pact context; do not re-request the same declined or unavailable role. Because Lead is in Read-only mode, do not attempt direct file edits—summarize the current state or guide the user to update roles or Lead access in Session settings.`
                : `Your delegated @${settledDelegation.targetRoleSlug} task did not run (${resolution.status}). Inspect the untrusted declineReason in Pact context; do not re-request the same declined or unavailable role, and complete the work directly or ask the user.`

      const leadPrompt = this.core.contextBroker.buildPromptEnvelope({
        sessionId: settledDelegation.sessionId,
        message: {
          id: settledDelegation.rootUserMessageId,
          content: resumeInstruction,
        },
        comments: [],
        handoff: prepResult.handoff,
        suppressSkillInvocation: true,
      })
      leadPrompt.targetAgentId = run.agentId
      if (compactRoster) leadPrompt.compactRoster = compactRoster
      leadPrompt.delegationResolution = resolution
      if (resolutions.length > 1) leadPrompt.delegationResolutions = resolutions
      if (collaboration) leadPrompt.collaboration = collaboration
      if (collaborationAuthorization) {
        leadPrompt.collaborationAuthorization = collaborationAuthorization
      }
      if (collaboration && prepResult.collaborationBasis) {
        leadPrompt.collaborationBasis = prepResult.collaborationBasis
      }

      this.core.publish(patch)
      void this.core.executor.execute(
        run,
        leadPrompt,
        prepResult.prepared.projectDirectory,
        frozenSettings,
        prepResult.prepared.executablePaths,
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Lead resume failed to launch.'
      this.core.publish(
        this.core.conversations.failRun(run.id, 'runtime_incompatible', message, true),
      )
      if (collaboration) {
        this.core.conversations.finishCollaboration(run.id, false, message)
        this.core.publish(this.core.conversations.metadataPatch(run.sessionId))
      }
    }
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
        const snippet = this.core.conversations.messagePreview(
          run.responseMessageId,
          run.sessionId,
          SUMMARY_PREVIEW_CHARS,
        )
        if (snippet) parts.push(snippet)
      } catch {
        // Bounded preview fallback: never let summary projection block delegation settlement.
      }
    }
    return parts.join(' — ') || 'Completed.'
  }
}
