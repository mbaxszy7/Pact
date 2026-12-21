import { lstat } from 'node:fs/promises'

import type { SessionSettings } from '@pact/contracts'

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
import { RECORDING_RUNS } from '../../workspace-changes/workspace-changes'
import { collaborationReadOnly } from '../collaboration-prompt'
import { type DirectWriter, resolveSessionRoleConfig } from '../conversation-types'

type Target = { id: string; sessionId: string; parentRunId: string }
export class WorkspaceWriteLeaseCoordinator {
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
    )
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
      const owners = this.store.owners(identity.canonicalRoot, identity.checkoutId)
      if (owners.length > 64) return true
      return owners.some((o) => (!ignoreRun || o.runId !== ignoreRun) && overlaps(o, identity))
    } catch {
      return true
    }
  }
  canCoordinate(sessionId: string) {
    if (
      !this.occupied(sessionId) ||
      this.core.delegations.isAdvancingSession(sessionId) ||
      this.core.conversations.tasks.hasParkedQuestion(sessionId)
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
  private request(sessionId: string, target?: Target, recording?: boolean) {
    const loc = this.location(sessionId)
    if (!loc) throw new RunOperationConflictError('Workspace is unavailable.')
    const identity = workspaceIdentity(loc.cwd)
    if (this.hostBusy(identity)) return undefined
    const held = this.core.workspaceChanges?.recordingOwners?.()
    const live = (id: string) =>
      !!this.core.activeExecutions.getByRunId(id) ||
      this.core.nativeObservations.has(id) ||
      this.core.executor.isFinalizingWorkspaceChanges(id, true) ||
      !!held?.has(id)
    this.store.retireRecovered(identity, live)
    const others = held ? [...held].filter((id) => !this.store.owner(id)).length : 0
    return [
      {
        ...identity,
        sessionId,
        recording: recording ?? loc.git,
        ...(target ? { delegationId: target.id, parentRunId: target.parentRunId } : {}),
      },
      overlaps,
      RECORDING_RUNS - others,
      live,
    ] as const
  }
  checkoutId(sessionId: string) {
    const loc = this.location(sessionId)
    if (!loc) throw new RunOperationConflictError('Workspace is unavailable.')
    return workspaceIdentity(loc.cwd).checkoutId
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
    const args = this.request(target.sessionId, target, recording)
    return !!args && this.store.availability(...args).kind === 'available'
  }
  reserve(sessionId: string, target?: Target, recording?: boolean) {
    const args = this.request(sessionId, target, recording)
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
    if (owner.recording && this.core.workspaceChanges) {
      const verified = await verifyGitWorktreeRoot(identity.canonicalRoot, signal, {
        allowSubdirectory: true,
        requireCanonicalMatch: true,
      })
      this.store.commonDir(run.id, verified.gitCommonDir)
    }
    const issue = await this.core.workspaceChanges?.start(run, signal, owner.recording)
    if (issue && owner.recording && (run.delegationId || (run.roleId ?? 'lead') !== 'lead'))
      throw new RunOperationConflictError(
        'A protected Undo baseline could not be established. No native input was sent.',
      )
    if (issue)
      this.core.publish(this.core.conversations.recordWorkspaceRecordingUnavailable(run.id, issue))
  }
  discardBeforeDispatch(run: AgentRun) {
    // A foreground Stop is compatible with a proven unsent turn. Delivery
    // uncertainty or a transferred recorder must always go through settlement.
    if (
      run.turnWriteAccess !== 'write' ||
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
    if (source?.effectRunId) return undefined
    const owner = source ?? this.store.effectOwner(run.id)
    if (owner && run.nativeEffectsState === 'pending') return undefined
    const recordingId = owner?.runId ?? run.id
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
    if (
      (physicalState(run.nativeEffectsState) === 'settled' && this.store.release(recordingId)) ||
      freed
    )
      this.wake(run.sessionId)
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
