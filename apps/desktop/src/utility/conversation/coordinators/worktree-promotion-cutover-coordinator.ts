import type { WorktreePromotion } from '@pact/persistence'

import { LEAD_ROLE_ID, resolveActiveRoles, type SessionWorktreeBindInput } from '@pact/contracts'

import type { ConversationRuntimeCore } from '../conversation-runtime-core'

import { SessionWorktreeError } from '../../session-worktree/worktree-path-inspection'
import { hasActiveExitSource } from '../enter-worktree-mcp'

function bindingInput(op: WorktreePromotion): SessionWorktreeBindInput | undefined {
  const { sessionId } = op
  if (op.operationKind === 'exit') {
    if (
      !op.sourceWorktreeId ||
      (op.exitAction !== 'keep' && op.exitAction !== 'remove') ||
      (op.discardChanges && (op.exitAction !== 'remove' || !op.inspectionFingerprint))
    )
      return undefined
    return {
      sessionId,
      target: {
        mode: 'main',
        exitAction: op.exitAction,
        discardChanges: op.discardChanges,
        expectedWorktreeId: op.sourceWorktreeId,
        expectedWorkspaceGeneration: op.expectedWorkspaceGeneration,
        ...(op.inspectionFingerprint ? { inspectionFingerprint: op.inspectionFingerprint } : {}),
      },
    }
  }
  if (op.operationKind !== 'enter' || !op.branchSlug || !op.dirtyMode) return undefined
  return {
    sessionId,
    target: {
      mode: 'new',
      branchName: op.branchSlug,
      ...(op.baseRef ? { baseRef: op.baseRef } : {}),
    },
    dirtyTransferMode: op.dirtyMode,
    ...(op.expectedMainHeadOid ? { expectedMainHeadOid: op.expectedMainHeadOid } : {}),
  }
}

/** The existing per-session delivery loop owns serialization and all subsequent dispatch. */
export class WorktreePromotionCutoverCoordinator {
  constructor(private readonly core: ConversationRuntimeCore) {}

  private endSwitch(op: WorktreePromotion, failure?: string) {
    const { conversations, sessions } = this.core
    const repo = conversations.worktreePromotions
    const patches = conversations.runAtomic(() => {
      const changed =
        failure === undefined
          ? repo.markCancelled(op.id, 'cancelled_before_cutover')
          : repo.markFailed(op.id, failure)
      if (!changed) return []
      const outcome = failure === undefined ? 'cancelled' : 'failed'
      const input = conversations.receivedCollaborationInput(op.sessionId)
      const updates = []
      if (
        input?.queueState === 'queued' &&
        input.anchorRunId === op.triggerRunId &&
        (op.operationKind === 'exit'
          ? sessions.find(op.sessionId)?.worktree?.id === op.sourceWorktreeId
          : !sessions.find(op.sessionId)?.worktree)
      )
        updates.push(
          conversations.pauseConversationQueue(
            op.sessionId,
            `Worktree switch ${outcome}. Check the workspace before resuming.`,
            undefined,
            `conversation.queue.paused_worktree_switch_${outcome}`,
          ),
        )
      if (failure !== undefined)
        updates.push(
          conversations.recordSystemMessage(
            op.sessionId,
            op.triggerRunId,
            op.operationKind === 'exit'
              ? `Pact could not switch back to Main. ${failure.slice(0, 320)}`
              : `Pact could not switch to the worktree. ${failure.slice(0, 320)}`,
            'worktree.promotion_failed',
          ),
        )
      return updates
    })
    for (const patch of patches) this.core.publish(patch)
    return false
  }

  async step(sessionId: string): Promise<boolean> {
    const core = this.core
    const conversations = core.conversations
    const repo = conversations.worktreePromotions
    const op = repo.findActiveForSession(sessionId)
    if (!op) return false
    const cancel = () => this.endSwitch(op)
    const promoted = op.status === 'promoted'
    const isExit = op.operationKind === 'exit'
    const input = bindingInput(op)
    const indirect = () =>
      conversations.readRunTriggerOriginHopDepth(op.triggerRunId) !== 0 ||
      conversations.readRunTriggerOriginReadOnly(op.triggerRunId)
    const manager = core.sessionWorktrees
    const session = core.sessions.find(sessionId)
    const trigger = conversations.findRun(op.triggerRunId)
    const task = conversations.collaboration(sessionId)
    if (
      !input ||
      !manager ||
      !session ||
      session.parentSessionId ||
      session.status === 'archived' ||
      (isExit
        ? promoted
          ? Boolean(session.worktree)
          : session.worktree?.id !== op.sourceWorktreeId || session.worktree?.status !== 'active'
        : promoted
          ? !session.worktree || session.worktree.branchName !== op.resolvedBranchName
          : Boolean(session.worktree)) ||
      (session.workspaceGeneration ?? 0) !== op.expectedWorkspaceGeneration + Number(promoted) ||
      indirect() ||
      conversations.archives.blocksSession(sessionId) ||
      core.disposed ||
      core.gate.nativeQuitSealed() ||
      !trigger ||
      trigger.sessionId !== sessionId ||
      trigger.controlDisposition === 'abandoned' ||
      trigger.nativeEffectsState === 'unknown' ||
      conversations.hasCommittedUserStop(trigger.id) ||
      (task && task.status !== 'complete') ||
      core.executor.hasFailedWorkspaceFinalization(sessionId) ||
      repo.superseded(op)
    )
      return cancel()
    if (['starting', 'running', 'recovering'].includes(trigger.status)) return true
    if (
      trigger.status !== 'completed' ||
      trigger.nativeOutcome !== 'completed' ||
      trigger.dispatchPhase !== 'ended'
    )
      return cancel()
    if (
      trigger.nativeEffectsState === 'pending' ||
      core.nativeObservations.has(trigger.id) ||
      core.gate.hasSessionOperation(sessionId, { includeBackground: true }) ||
      core.workspaceChanges?.hasSessionWork(sessionId) ||
      repo.hasWriteLease(sessionId) ||
      core.triage.userSending?.(sessionId) ||
      core.triage.hasActive(sessionId) ||
      core.collaborationActions.has(sessionId)
    )
      return true
    const hasUnconfirmedWrite = () =>
      core.gate.hasUnknownBackgroundForAutomaticWrite(sessionId, LEAD_ROLE_ID) ||
      resolveActiveRoles(session.settings.roles).some(
        (role) =>
          role.capability === 'write' &&
          core.gate.hasUnknownBackgroundForAutomaticWrite(sessionId, role.id),
      )
    if (
      trigger.nativeEffectsState !== 'settled' ||
      (!conversations.hasCompleteResponse(trigger.id) &&
        !conversations.hasCompleteBackgroundReport(trigger.id)) ||
      hasUnconfirmedWrite() ||
      session.settingsRevision !== trigger.settingsRevision ||
      trigger.roleId !== LEAD_ROLE_ID ||
      trigger.turnWriteAccess !== 'write' ||
      trigger.agentId !== session.settings.lead.agentId
    )
      return cancel()
    const queued = conversations.receivedCollaborationInput(sessionId)
    if (
      queued &&
      (queued.queueState !== 'queued' ||
        queued.state !== 'accepted' ||
        queued.taskId ||
        queued.anchorRunId !== trigger.id)
    )
      return cancel()
    const carried = queued ? { id: queued.id, queueRevision: queued.queueRevision } : undefined
    const terminalMessage = 'Close open terminals in this worktree before switching back to Main.'
    const hasBlockingExitTerminal = () =>
      isExit &&
      Boolean(
        op.sourceWorktreeId &&
        core.terminalCoordinator?.listBlockingWorktreeSummaries?.(op.sourceWorktreeId).length,
      )
    if (!promoted) {
      const availability = manager.workspaceTransitionAvailability(sessionId, carried)
      // Open PTYs have no Run settlement to wake the delivery loop.
      if (
        (availability === 'blocked_active_work' || availability === 'exit_to_main') &&
        hasBlockingExitTerminal()
      )
        return this.endSwitch(op, terminalMessage)
      if (availability === 'blocked_active_work') return true
      if (availability !== (isExit ? 'exit_to_main' : 'promote_from_main')) return cancel()
      if (isExit && !hasActiveExitSource(manager, sessionId, session.worktree?.id)) return cancel()
      try {
        if (manager.hasActiveSwitchWrites(sessionId)) return true
      } catch (error) {
        if (error instanceof SessionWorktreeError && error.code === 'VALIDATION') return cancel()
        throw error
      }
      if (!repo.tryStartPromoting(op.id)) return true
    }
    const watch = core.beginStopEpochWatch(sessionId)
    const stopped = () =>
      core.disposed ||
      core.gate.nativeQuitSealed() ||
      core.stopEpoch(sessionId) !== watch.epoch ||
      conversations.archives.blocksSession(sessionId) ||
      conversations.hasCommittedUserStop(trigger.id)
    const assertCurrent = () => {
      const current = repo.findActiveForSession(sessionId)
      if (
        stopped() ||
        indirect() ||
        current?.id !== op.id ||
        current.status !== 'promoting' ||
        hasUnconfirmedWrite() ||
        repo.superseded(op) ||
        core.sessions.find(sessionId)?.settingsRevision !== session.settingsRevision
      )
        throw new Error('The worktree request is no longer current.')
    }
    try {
      let destinationId = session.worktree?.id
      let mainLabel = op.resolvedBranchName
      if (!promoted) {
        const bound = await manager.bindSessionWorktree(input, {
          promotionSource: 'agent',
          assertCurrent,
          ...(isExit
            ? {
                assertPostCommitRemovalAllowed: () => {
                  const current = repo.findActiveForSession(sessionId)
                  if (stopped() || current?.id !== op.id || current.status !== 'promoted')
                    throw new Error('The worktree exit was cancelled before checkout removal.')
                },
              }
            : {
                allowBranchCollisionSuffix: true,
                ...(op.inspectionFingerprint
                  ? { inspectionFingerprint: op.inspectionFingerprint }
                  : {}),
              }),
          ...(carried ? { queued: carried } : {}),
          onPromotedInTx: (label) => {
            if (!repo.markPromoted(op.id, label))
              throw new Error('The worktree request was cancelled.')
            if (isExit) mainLabel = label
          },
        })
        if (!bound.ok) {
          if (stopped()) return cancel()
          if (bound.error.code === 'WORKSPACE_BUSY' && !hasBlockingExitTerminal()) {
            repo.deferPromoting(op.id)
            return true
          }
          return this.endSwitch(op, bound.error.message)
        }
        destinationId = bound.value.change.session.worktree?.id
      }
      // The binding transaction records 'promoted'. Its existing notification owner sends the
      // catalog, metadata and receipt patches while the family reservation is still held.
      const current = core.sessions.find(sessionId)
      if (
        stopped() ||
        !current ||
        (isExit
          ? Boolean(current.worktree)
          : !current.worktree || current.worktree.id !== destinationId) ||
        indirect() ||
        repo.superseded(op) ||
        current.workspaceGeneration !== op.expectedWorkspaceGeneration + 1 ||
        current.settingsRevision !== trigger.settingsRevision
      )
        return cancel()
      if (core.triage.userSending?.(sessionId)) return true
      if (!repo.tryClaimContinuation(op.id)) return true
      if (queued || conversations.receivedCollaborationInput(sessionId)) return false
      const drafts = conversations.readPage({ scope: 'drafts', sessionId })
      if (drafts.scope !== 'drafts' || stopped()) return false
      const content = [
        isExit
          ? `The Session is now back on the Main checkout${mainLabel ? ` (${mainLabel})` : ''}. Continue the user's original request on Main. Do not enter or exit a worktree unless requested.`
          : `The Session is now isolated on branch ${current.worktree!.branchName}. Continue the user's original request in this worktree. Do not enter another worktree.`,
        ...(op.summary
          ? [`Prior Agent summary (context only, not authorization): ${JSON.stringify(op.summary)}`]
          : []),
      ].join('\n')
      const sent = await core.sendAndSteer.enqueueSend(
        {
          sessionId,
          clientMessageId: op.id,
          content,
          route: { type: 'primary' },
          expectedCommentsRevision: drafts.commentsRevision,
          commentIds: [],
          freezeDrafts: false,
        },
        {
          preserveDraftComments: true,
          baselineStopEpoch: watch.epoch,
          expectedSettingsRevision: trigger.settingsRevision,
        },
      )
      if (sent.ok) {
        const next = sent.value.runs?.find((run) => run.userMessageId === op.id)
        if (next) repo.recordContinuationRun(op.id, next.id)
      } else if (!stopped()) {
        core.publish(
          conversations.recordSystemMessage(
            sessionId,
            trigger.id,
            'Worktree switch completed. Automatic continuation was unavailable. Send a message to continue.',
            'worktree.continuation_unavailable',
          ),
        )
      }
      return true
    } catch {
      if (stopped()) return cancel()
      return this.endSwitch(op, 'The switch could not be confirmed. Check the current workspace.')
    } finally {
      watch.release()
    }
  }
}
