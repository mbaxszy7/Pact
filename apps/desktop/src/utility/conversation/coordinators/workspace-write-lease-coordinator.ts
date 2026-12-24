import { lstat } from 'node:fs/promises'

import type {
  ActiveWorkspaceWriteLease,
  ExpectedBackgroundHandoff,
  SessionSettings,
  WorkspaceChangeSet,
} from '@pact/contracts'

import { physicalState, protectsWorkspace, workspaceEffect } from '@pact/agent-runtime'
import {
  isDelegatedReader,
  isWorkspaceWriter,
  type AgentRun,
  type WorkspaceIdentity,
} from '@pact/contracts'
import { RunOperationConflictError } from '@pact/persistence'

import type { ConversationRuntimeCore } from '../conversation-runtime-core'

import {
  gitCheckout,
  workspaceIdentity,
  overlaps,
} from '../../session-workspace/workspace-identity'
export { workspaceIdentity, overlaps } from '../../session-workspace/workspace-identity'
import { verifyGitWorktreeRoot } from '../../workspace-changes/git-checkpoint-store'
import {
  NON_GIT_UNAVAILABLE_REASON,
  RECORDING_RUNS,
} from '../../workspace-changes/workspace-changes'
import { collaborationReadOnly } from '../collaboration-prompt'
import { type DirectWriter, resolveSessionRoleConfig } from '../conversation-types'

type Target = { id: string; sessionId: string; parentRunId: string }
export type LeadHandoffAccess =
  | { kind: 'deferred' | 'coordinate_read_only' | 'acquire_write' }
  | {
      kind: 'inherit_write'
      token: string
      recorderId: string
      checkout: WorkspaceIdentity
      recording: boolean
    }
export type InheritedWrite = Extract<LeadHandoffAccess, { kind: 'inherit_write' }>

export class WorkspaceWriteLeaseCoordinator {
  private readonly lastBroadcastOwnerTitle = new Map<string, string>()
  constructor(private readonly core: ConversationRuntimeCore) {}
  private get store() {
    return this.core.conversations.writes
  }
  location(id: string) {
    const session = this.core.sessions.find(id)
    const project = session && this.core.projects.find(session.projectId)
    if (!session || !project) return undefined
    const cwd = this.core.resolveSessionWorkspaceRoot(session, project).effectiveCwd
    return { cwd, git: project.kind === 'git' }
  }
  async probeGitWorkspace(
    sessionId: string,
    parentSignal?: AbortSignal,
    expectedCwd?: string,
  ): Promise<'git' | 'non_git' | 'indeterminate'> {
    const location = this.location(sessionId)
    if (!location || (expectedCwd && location.cwd !== expectedCwd) || parentSignal?.aborted)
      return 'indeterminate'
    // Directory projects require non-Git approval even if a .git marker appeared later.
    if (!location.git) return 'non_git'
    const { cwd } = location
    const controller = new AbortController()
    const onAbort = () => controller.abort(parentSignal?.reason)
    parentSignal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => controller.abort(), 4_000)
    try {
      if (!(await lstat(cwd)).isDirectory()) return 'indeterminate'
      controller.signal.throwIfAborted()
      if (!gitCheckout(cwd)) return 'non_git'
      await verifyGitWorktreeRoot(cwd, controller.signal, {
        allowSubdirectory: true,
        requireCanonicalMatch: true,
      })
      return 'git'
    } catch {
      return 'indeterminate'
    } finally {
      clearTimeout(timer)
      parentSignal?.removeEventListener('abort', onAbort)
    }
  }

  recover() {
    this.store?.recover(
      workspaceIdentity,
      this.core.workspaceChanges?.recordingOwners?.(),
      (root) => gitCheckout(root)?.root,
      overlaps,
    )
  }
  private adapter(run: AgentRun) {
    return (
      this.core.nativeObservations.get(run.id)?.adapter ??
      this.core.activeExecutions.getByRunId(run.id)?.adapter ??
      this.core.adapters.get(this.core.adapterSlotKeyForRun(run))?.adapter
    )
  }
  private readonly live = (id: string) => {
    if (
      this.core.activeExecutions.getByRunId(id) ||
      this.core.nativeObservations.has(id) ||
      this.core.executor.isFinalizingWorkspaceChanges(id, true) ||
      this.core.workspaceChanges?.recordingOwners?.().has(id)
    )
      return true
    const run = this.core.conversations.findRun(id)
    return !!run && !!this.adapter(run)?.hasActiveBackgroundWork?.(id, run.executorId)
  }
  // The execution and the finalizer can drain in either order, including after a handoff.
  retire(runId: string) {
    if (this.core.disposed) return
    const row = this.store.owner(runId) ?? this.store.effectOwner(runId)
    if (row && this.store.retire(row, this.live)) this.wake(row.sessionId)
  }
  private hostBusy(identity: WorkspaceIdentity) {
    return (
      this.core.workspaceChanges?.mutationActive?.(identity.canonicalRoot, identity.checkoutId) ||
      this.core.sessionWorktrees?.hasActiveOperationOverlappingRoot?.(identity.canonicalRoot)
    )
  }
  occupied(sessionId: string, ignoreRun?: string) {
    try {
      const location = this.location(sessionId)
      if (!location) return false
      const identity = workspaceIdentity(location.cwd)
      if (this.hostBusy(identity)) return true
      const owners = this.store.retireRecovered(identity, this.live)
      if (owners.length > 64) return true
      return owners.some((o) => (!ignoreRun || o.runId !== ignoreRun) && overlaps(o, identity))
    } catch {
      return true
    }
  }
  describeActiveBlocker(sessionId: string): ActiveWorkspaceWriteLease | null {
    try {
      const session = this.core.sessions.find(sessionId)
      if (!session || session.status === 'archived' || session.parentSessionId) {
        return null
      }
      const location = this.location(sessionId)
      if (!location) return null
      const identity = workspaceIdentity(location.cwd)
      const owners = this.store
        .retireRecovered(identity, this.live)
        .filter((o) => Boolean(o.runId) && overlaps(o, identity))
      if (owners.length === 0 || owners.length > 64) return null
      const external = owners.find((o) => o.sessionId !== sessionId)
      if (external) {
        const other = this.core.sessions.find(external.sessionId)
        return {
          scope: 'other_session',
          sessionId: external.sessionId,
          sessionTitle: (other?.title ?? '').trim().slice(0, 300),
        }
      }
      const own = owners[0]!
      const ownerRunId =
        own.effectRunId && own.effectRunId !== 'unconfirmed' ? own.effectRunId : own.runId
      const ownerRun = ownerRunId ? this.core.conversations.findRun(ownerRunId) : undefined
      if (ownerRun && (ownerRun.roleId ?? 'lead') !== 'lead') {
        return {
          scope: 'current_session',
          ...(ownerRun.roleSlug ? { roleSlug: ownerRun.roleSlug } : {}),
        }
      }
      if (
        ownerRun &&
        !this.core.activeExecutions.getByRunId(ownerRun.id) &&
        this.core.nativeObservations.has(ownerRun.id)
      ) {
        const obs = this.core.nativeObservations.get(ownerRun.id)
        if (
          !ownerRun.executorId ||
          obs?.adapter.backgroundWriteCapable?.(ownerRun.id, ownerRun.executorId) !== true
        ) {
          return { scope: 'current_session' }
        }
      }
      return null
    } catch {
      return null
    }
  }
  notifySessionTitleIfLeaseOwner(session: { id: string; title: string }): void {
    if (this.core.disposed || this.core.interestedSessionIds.size === 0) return
    const targets = [...this.core.interestedSessionIds].filter((id) => id !== session.id)
    if (targets.length === 0) return
    const ownerLeases = this.store
      .owners()
      .filter((o) => Boolean(o.runId) && o.sessionId === session.id)
    if (ownerLeases.length === 0) return
    if (this.lastBroadcastOwnerTitle.get(session.id) === session.title) return
    this.lastBroadcastOwnerTitle.set(session.id, session.title)
    for (const id of targets) {
      if (!this.core.sessions.find(id)) continue
      try {
        const loc = this.location(id)
        if (!loc) continue
        const identity = workspaceIdentity(loc.cwd)
        if (!ownerLeases.some((o) => overlaps(o, identity))) continue
      } catch {
        continue
      }
      this.core.publish(this.core.conversations.metadataPatch(id))
    }
  }
  canCoordinate(sessionId: string) {
    if (
      !this.occupied(sessionId) ||
      this.core.delegations.isAdvancingSession(sessionId) ||
      this.core.conversations.tasks.hasParkedQuestion(sessionId) ||
      this.core.conversations.tasks.hasUnstartedWake(sessionId)
    )
      return false
    const task = this.core.conversations.collaboration(sessionId)
    return (
      (!task || task.status === 'complete') &&
      this.core.activeExecutions
        .forSession(sessionId)
        .every(
          (e) =>
            e.run.status !== 'recovering' && (isWorkspaceWriter(e.run) || isDelegatedReader(e.run)),
        )
    )
  }
  protects(parent: AgentRun) {
    return protectsWorkspace(
      workspaceEffect(parent, !!this.store.effectOwner(parent.id)),
      physicalState(parent.nativeEffectsState),
    )
  }
  deferBackgroundWriter(parent: AgentRun) {
    if (parent.collaboration || parent.controlDisposition === 'abandoned') return false
    const writer = this.core.conversations
      .listDelegationsForParentRun(parent.id)
      .find((row) => row.capability === 'write' && row.status === 'queued_on_turn')
    if (!writer) return false
    if (
      !this.protects(parent) &&
      !this.core.gate.writeBackgroundBlocked(
        parent.sessionId,
        parent.nativeEffectsState === 'pending' ? parent.id : undefined,
      )
    )
      return false
    this.waiting(writer)
    return true
  }
  waiting(row: { id: string; sessionId: string }) {
    if (this.store.wait(row.id))
      this.core.publish(this.core.conversations.metadataPatch(row.sessionId))
  }
  private request(sessionId: string, recording?: boolean) {
    const loc = this.location(sessionId)
    if (!loc) throw new RunOperationConflictError('Workspace is unavailable.')
    const identity = workspaceIdentity(loc.cwd)
    if (this.hostBusy(identity)) return undefined
    const held = this.core.workspaceChanges?.recordingOwners?.()
    const others = held ? [...held].filter((id) => !this.store.owner(id)).length : 0
    return [
      {
        ...identity,
        sessionId,
        recording: recording ?? loc.git,
      },
      overlaps,
      RECORDING_RUNS - others,
      this.live,
    ] as const
  }
  checkoutId(sessionId: string) {
    const loc = this.location(sessionId)
    if (!loc) throw new RunOperationConflictError('Workspace is unavailable.')
    return workspaceIdentity(loc.cwd).checkoutId
  }
  leadHandoffAccess(
    sessionId: string,
    target: ExpectedBackgroundHandoff,
    cwd: string,
  ): LeadHandoffAccess {
    const wait = { kind: 'deferred' } as const
    const repo = this.core.conversations
    const session = this.core.sessions.find(sessionId)
    const owner = this.core.nativeObservations.get(target.runId)
    if (
      !session ||
      session.status === 'archived' ||
      session.settings.lead.agentId !== 'claude' ||
      session.settings.lead.capability === 'read_only' ||
      !this.store.liveClaudeLead(sessionId, target) ||
      this.core.executor.hasFailedWorkspaceFinalization(sessionId) ||
      repo.archives.blocksSession(sessionId) ||
      !owner ||
      owner.backgroundStop ||
      owner.backgroundStopUnconfirmed ||
      owner.observationController.signal.aborted ||
      this.location(sessionId)?.cwd !== cwd
    )
      return wait
    const writable = owner.adapter.backgroundWriteCapable?.(target.runId, target.executorId)
    const checkout = workspaceIdentity(cwd)
    if (writable === undefined || this.hostBusy(checkout)) return wait
    const rows = this.store.retireRecovered(checkout, this.live)
    const conflicts = rows.filter((row) => overlaps(row, checkout))
    if (rows.length > 64 || conflicts.length > 1) return wait
    const lease = conflicts[0]
    if (
      lease &&
      (lease.priorRunId || lease.token.startsWith('legacy:') || lease.effectRunId === 'unconfirmed')
    )
      return wait
    if (!writable) return { kind: 'coordinate_read_only' }
    if (!lease) {
      if (this.store.owner(target.runId) || this.store.effectOwner(target.runId)) return wait
      return { kind: 'acquire_write' }
    }
    if ((lease.effectRunId ?? lease.runId) !== target.runId) return { kind: 'coordinate_read_only' }
    if (
      !lease.runId ||
      lease.sessionId !== sessionId ||
      lease.checkoutId !== checkout.checkoutId ||
      lease.canonicalRoot !== checkout.canonicalRoot ||
      (lease.recording && !this.core.workspaceChanges?.recordingOwners?.().has(lease.runId))
    )
      return wait
    return {
      kind: 'inherit_write',
      token: lease.token,
      recorderId: lease.runId,
      checkout,
      recording: lease.recording,
    }
  }
  directWriter(
    session: ReturnType<ConversationRuntimeCore['sessions']['find']>,
    agentId: AgentRun['agentId'] | undefined,
    roleId?: string,
  ): DirectWriter | undefined {
    if (!agentId || !session || session.parentSessionId) return undefined
    const { settings, id: sessionId } = session
    const role = resolveSessionRoleConfig(settings, agentId, roleId)
    if (role.roleId === 'lead' || role.roleCapability !== 'write') return undefined
    const target = settings.roles.find((r) => r.id === role.roleId && !r.retiredAt)!
    return {
      sessionId,
      roleId: target.id,
      agentId,
      wait: {
        checkoutId: this.checkoutId(sessionId),
        definitionRevision: target.definitionRevision,
      },
    }
  }
  verifyDirectWriter(
    writer: DirectWriter | undefined,
    roleId: string | undefined,
    agentId: AgentRun['agentId'],
  ) {
    if (!writer) return undefined
    const { sessionId } = writer
    const session = this.core.sessions.find(sessionId)
    const live = session?.settings.roles.find((r) => r.id === writer.roleId && !r.retiredAt)
    if (
      !live ||
      roleId !== writer.roleId ||
      agentId !== writer.agentId ||
      live.agentId !== agentId ||
      live.capability !== 'write' ||
      live.definitionRevision !== writer.wait.definitionRevision ||
      this.checkoutId(sessionId) !== writer.wait.checkoutId
    )
      throw new RunOperationConflictError(
        'The selected writer or checkout changed. Your draft was preserved.',
      )
    return writer.wait
  }
  directBlocked(sessionId: string) {
    const args = this.request(sessionId)
    return !args || this.store.availability(...args).kind !== 'available'
  }
  canPrepare(target: Target, recording?: boolean) {
    const args = this.request(target.sessionId, recording)
    return !!args && this.store.availability(...args).kind === 'available'
  }
  reserve(sessionId: string, target?: Target, recording?: boolean) {
    const args = this.request(sessionId, recording)
    if (!args) return { kind: 'occupied' } as const
    const claim = this.store.acquire(...args)
    if (claim.kind !== 'acquired') return claim
    const { token } = claim
    return {
      kind: 'acquired',
      ticket: {
        verifyCheckout: () => {
          if (this.checkoutId(sessionId) !== args[0].checkoutId)
            throw new RunOperationConflictError('The queued checkout changed during preparation.')
          return args[0].checkoutId
        },
        bind: (run: AgentRun) => {
          this.store.bind(token, sessionId, run.id, args[0].recording)
          if (this.core.interestedSessionIds.size) queueMicrotask(() => this.wake())
        },
        release: (mode?: 'rollback') => {
          // Specialist reservations never span an await. No waiter can arrive
          // between their synchronous acquisition and rollback.
          if (
            this.store.abandonPreparation(token) &&
            mode !== 'rollback' &&
            !target &&
            this.store.hasWaitingWriter()
          )
            this.wake(sessionId)
        },
      },
    } as const
  }
  reserveSend(sessionId: string, requested: 'read_only' | 'write', ordinaryLead: boolean) {
    if (requested === 'read_only') return undefined
    const claim = this.reserve(sessionId)
    if (claim.kind === 'acquired') return claim.ticket
    if (claim.kind === 'recording_capacity')
      throw new RunOperationConflictError(
        'All Git recording slots are occupied. Your draft was preserved.',
      )
    if (!ordinaryLead)
      throw new RunOperationConflictError('This checkout is occupied. Your draft was preserved.')
    return undefined
  }
  releaseUnstarted(run: AgentRun) {
    if (!this.core.workspaceChanges?.recordingOwners?.().has(run.id) && this.store.release(run.id))
      this.wake(run.sessionId)
  }
  wake(sessionId?: string) {
    if (this.core.disposed) return
    const activeOwners = this.store.owners().filter((o) => Boolean(o.runId))
    const activeSessionIds = new Set(activeOwners.map((o) => o.sessionId))
    for (const id of this.lastBroadcastOwnerTitle.keys()) {
      if (!activeSessionIds.has(id)) this.lastBroadcastOwnerTitle.delete(id)
    }
    for (const ownerSessionId of activeSessionIds) {
      const ownerSession = this.core.sessions.find(ownerSessionId)
      if (ownerSession) this.lastBroadcastOwnerTitle.set(ownerSessionId, ownerSession.title)
    }
    this.core.collaboration.schedulePendingRoutedContinuations()
    for (const id of new Set([
      ...(sessionId ? [sessionId] : []),
      ...this.core.interestedSessionIds,
    ])) {
      if (this.core.sessions.find(id)) this.core.publish(this.core.conversations.metadataPatch(id))
    }
  }
  async start(run: AgentRun, cwd: string, signal: AbortSignal) {
    const identity = workspaceIdentity(cwd)
    if (!this.store.owner(run.id)) {
      if (run.runPurpose === 'delegation_synthesis')
        throw new RunOperationConflictError('The synthesis write reservation is no longer held.')
      const ticket = this.reserveSend(run.sessionId, 'write', false)!
      try {
        ticket.bind(run)
      } finally {
        ticket.release()
      }
    }
    const owner = this.store.owner(run.id)
    if (
      !owner ||
      owner.canonicalRoot !== identity.canonicalRoot ||
      owner.checkoutId !== identity.checkoutId ||
      this.hostBusy(identity)
    )
      throw new RunOperationConflictError('The reserved checkout changed before dispatch.')
    const issue = await this.core.workspaceChanges?.start(
      run,
      signal,
      owner.recording,
      owner.recording
        ? {
            onVerifiedRoot: (verified) => {
              this.store.commonDir(run.id, verified.gitCommonDir)
            },
            rethrowRootVerificationError: true,
          }
        : undefined,
    )
    if (issue && owner.recording && (run.delegationId || (run.roleId ?? 'lead') !== 'lead'))
      throw new RunOperationConflictError(
        'A protected Undo baseline could not be established. No native input was sent.',
      )
    if (issue)
      this.core.publish(this.core.conversations.recordWorkspaceRecordingUnavailable(run.id, issue))
  }
  async prepareHandoff(
    run: AgentRun,
    from: ExpectedBackgroundHandoff,
    lease: InheritedWrite,
    signal: AbortSignal,
  ) {
    const { checkout, recorderId, recording } = lease
    const workspace = this.core.workspaceChanges
    const repo = this.core.conversations
    if (recording && !workspace) throw new RunOperationConflictError('No active Git recorder.')
    const boundary = await workspace?.prepareHandoffBoundary(recorderId, run, recording, signal)
    return {
      ...(boundary?.discard ? { discard: boundary.discard } : {}),
      commit: () => {
        signal.throwIfAborted()
        const previous = this.core.nativeObservations.get(from.runId)
        const current = this.core.nativeObservations.get(run.id)
        const location = this.location(run.sessionId)
        const identity = location && workspaceIdentity(location.cwd)
        const rows = this.store.owners(checkout.canonicalRoot, checkout.checkoutId)
        if (
          !previous ||
          previous.handoffToRunId !== run.id ||
          !current ||
          !repo.ownsNativeControl(run.id) ||
          previous.adapter !== current.adapter ||
          previous.backgroundStop ||
          previous.backgroundStopUnconfirmed ||
          previous.observationController.signal.aborted ||
          previous.backgroundReportRecordingError ||
          previous.archiver.outputFailure ||
          previous.archiver.failureRecordingError ||
          current.observationController.signal.aborted ||
          this.core.disposed ||
          repo.archives.blocksSession(run.sessionId) ||
          this.hostBusy(checkout) ||
          !identity ||
          location?.git !== recording ||
          checkout.checkoutId !== identity.checkoutId ||
          checkout.canonicalRoot !== identity.canonicalRoot ||
          rows.length > 64 ||
          rows.some((row) => row.token !== lease.token && overlaps(row, checkout))
        )
          throw new RunOperationConflictError('The background workspace changed before handoff.')
        const commit = (persist: () => WorkspaceChangeSet | undefined) =>
          this.store.inheritClaudeWrite(lease, from, run.sessionId, run.id, () => {
            const summary = persist()
            if (summary?.fileCount) repo.recordWorkspaceChanges(summary)
            if (workspace && !recording)
              repo.recordWorkspaceRecordingUnavailable(run.id, NON_GIT_UNAVAILABLE_REASON)
          })
        if (boundary) boundary.commit(commit)
        else commit(() => undefined)
      },
    }
  }
  prepareReadOnlyHandoff(run: AgentRun, from: ExpectedBackgroundHandoff, signal: AbortSignal) {
    const repo = this.core.conversations
    return Promise.resolve({
      commit: () => {
        signal.throwIfAborted()
        const previous = this.core.nativeObservations.get(from.runId)
        const current = this.core.nativeObservations.get(run.id)
        if (
          !previous ||
          previous.handoffToRunId !== run.id ||
          !current ||
          !repo.ownsNativeControl(run.id) ||
          previous.adapter !== current.adapter ||
          previous.backgroundStop ||
          previous.backgroundStopUnconfirmed ||
          previous.observationController.signal.aborted ||
          previous.backgroundReportRecordingError ||
          previous.archiver.outputFailure ||
          previous.archiver.failureRecordingError ||
          current.observationController.signal.aborted ||
          this.core.disposed ||
          repo.archives.blocksSession(run.sessionId)
        )
          throw new RunOperationConflictError('The background owner changed before handoff.')
        this.store.inheritClaudeBackground(from, run.sessionId, run.id)
      },
    })
  }
  discardBeforeDispatch(run: AgentRun) {
    // A foreground Stop is compatible with a proven unsent turn. Delivery
    // uncertainty or a transferred recorder must always go through settlement.
    if (
      run.turnWriteAccess !== 'write' ||
      run.nativeEffectsReason === 'background_inherited' ||
      (run.status !== 'failed' && run.status !== 'interrupted') ||
      run.failureKind === 'unknown_delivery' ||
      run.nativeTurnId ||
      run.nativeOutcome ||
      (run.dispatchPhase !== 'not_sent' && run.dispatchPhase !== 'rejected') ||
      !(
        run.nativeEffectsState === 'not_dispatched' ||
        (run.nativeEffectsState === 'settled' &&
          (run.nativeEffectsReason === 'native_turn_not_started' ||
            run.nativeEffectsReason === 'workflow_input_withheld'))
      )
    )
      return
    const owner = this.store.owner(run.id)
    if (owner && !owner.effectRunId && !this.store.effectOwner(run.id))
      this.core.workspaceChanges?.discardUnstarted?.(run.id)
  }
  async finish(run: AgentRun) {
    const source = this.store.owner(run.id)
    if (!source && run.nativeEffectsReason === 'background_handed_off') return undefined
    if (source?.effectRunId) return undefined
    const owner = source ?? this.store.effectOwner(run.id)
    if (owner && run.nativeEffectsState === 'pending') return undefined
    const recordingId = owner?.runId ?? run.id
    // A timed-out transport may still own a retiring process after the observer detached.
    // The executor's finalization barrier keeps the checkout and recorder pinned until close.
    if (owner) {
      const pool = this.core.adapters.get(this.core.adapterSlotKeyForRun(run))?.connectionPool
      const exit =
        pool && run.executorId
          ? pool.whenPhysicallyReleased(run.executorId)
          : this.adapter(run)?.whenPhysicallyReleased?.()
      if (exit) {
        await exit
        if (this.core.disposed && !this.core.drainingForClose) return undefined
      }
    }
    const summary = await this.core.workspaceChanges?.finish(recordingId)
    if (!owner) return summary
    if (this.core.workspaceChanges?.recordingOwners?.().has(recordingId)) return summary
    const freed = this.store.recordingSettled(recordingId)
    const origin = recordingId === run.id ? run : this.core.conversations.findRun(recordingId)
    if (
      origin?.delegationId &&
      this.core.conversations.getRoleDelegation(origin.delegationId)?.status === 'cancelled'
    ) {
      this.store.partial(recordingId, owner)
    } else if (
      origin?.status === 'completed' &&
      run.nativeEffectsState === 'settled' &&
      (summary?.fileCount || origin.delegationId) &&
      this.store.previousPartial(owner.checkoutId)
    ) {
      // A Lead that only coordinates can pass the hint to the next delegated writer.
      // Expire it across nested scopes without deleting the cancellation receipt.
      this.store.save({ runId: recordingId, checkoutId: owner.checkoutId, partialPaths: '[]' })
    }
    if (freed) this.wake(run.sessionId)
    return summary
  }
}

export function preStartIsReadOnly(
  core: ConversationRuntimeCore,
  run: AgentRun,
  settings: SessionSettings,
) {
  const role = resolveSessionRoleConfig(settings, run.agentId, run.roleId, {
    allowLegacyFallback: true,
  })
  return (
    run.turnWriteAccess === 'read_only' ||
    (run.roleCapability ?? role.roleCapability) === 'read_only' ||
    collaborationReadOnly(
      core.conversations.collaboration(run.sessionId, run.id, false),
      core.conversations.collaborationTurnAuthorization(run.id),
    )
  )
}
