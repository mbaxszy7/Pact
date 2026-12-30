import { randomUUID } from 'node:crypto'

import type { AgentAdapter, AgentPromptEnvelope, LiveBackgroundTurn } from '@pact/agent-runtime'
import type { AgentRun } from '@pact/contracts'

import { LEAD_ROLE_ID } from '@pact/contracts'
import {
  RunOperationConflictError,
  type BeginRunInput,
  type BeginRunResult,
} from '@pact/persistence'

import type { ConversationRuntimeCore } from '../conversation-runtime-core'
import type { ConsumedClaudeDelivery } from '../conversation-types'
import type { InheritedWrite } from './workspace-write-lease-coordinator'

import { FrozenSourceReader } from '../frozen-source-reader'

export function failConsumedSuccessor(
  core: ConversationRuntimeCore,
  adapter: AgentAdapter,
  runId: string,
): void {
  adapter.closeUnattachedSuccessor?.(runId)
  if (core.disposed) return
  const repo = core.conversations
  try {
    core.publish(repo.observationUnavailable(runId, 'Claude successor attachment failed.'))
  } finally {
    try {
      core.publish(repo.recordNativeEffects(runId, 'unknown', 'successor_attach_failed'))
    } finally {
      core.workspaceChanges?.observeUncertainEffects(runId)
      void core.executor
        .finalizeWorkspaceChanges(runId)
        .finally(() => core.writes.retire(runId))
        .catch(() => undefined)
    }
  }
}

export async function submitClaudeSuccessor(
  core: ConversationRuntimeCore,
  begin: BeginRunInput,
  prompt: AgentPromptEnvelope,
  turn: LiveBackgroundTurn,
  adapter: AgentAdapter,
  signal: AbortSignal,
  inherited: InheritedWrite | undefined,
  bind?: (run: AgentRun) => void,
): Promise<{ started: BeginRunResult; delivery: ConsumedClaudeDelivery }> {
  const repo = core.conversations
  const { sessionId, receivedInputId: id, expectedReceivedQueueRevision: revision } = begin
  const old = repo.findRun(turn.runId)
  const owner = core.nativeObservations.get(turn.runId)
  const queued = repo.readReceivedInput(sessionId)
  if (
    !old ||
    !owner ||
    owner.adapter !== adapter ||
    !id ||
    revision === undefined ||
    !queued ||
    queued.id !== id ||
    queued.inputId !== begin.expectedReceivedBodyInputId ||
    !adapter.submitPostTerminalSuccessor ||
    turn.turnWriteAccess !== begin.turnWriteAccess ||
    core.nativeObservations.size >= 40
  )
    throw new RunOperationConflictError('The Claude successor owner changed.')
  const runId = randomUUID()
  const preview: AgentRun = {
    ...old,
    id: runId,
    userMessageId: id,
    runPurpose: 'ordinary',
    roleCapability: turn.roleCapability,
    turnWriteAccess: turn.turnWriteAccess,
    permissionMode: turn.permissionMode,
    model: turn.model ?? null,
    effort: turn.effort ?? null,
    speed: turn.speed,
    delegationId: undefined,
    fanoutBatchId: undefined,
    collaboration: undefined,
    forkSourceRunId: undefined,
    settingsRevision: begin.settingsRevision,
    status: 'starting',
    dispatchPhase: 'not_sent',
  }
  const from = {
    runId: turn.runId,
    nativeSessionId: turn.nativeSessionId,
    bindingGeneration: turn.bindingGeneration,
    executorId: turn.executorId,
  }
  let started: BeginRunResult | undefined
  let possible = false
  const transition = (
    phase: 'prepared' | 'possibly_sent' | 'consumption_observed',
    disposition?: 'paused' | 'unknown',
  ) => {
    const patch = repo.transitionClaudeSuccessor(
      sessionId,
      id,
      revision,
      {
        targetRunId: turn.runId,
        nativeSessionId: turn.nativeSessionId,
        executorId: turn.executorId,
        bindingGeneration: turn.bindingGeneration,
        settingsRevision: begin.settingsRevision,
        bodyInputId: queued.inputId,
        digest: queued.digest,
        reservedRunId: runId,
        phase,
      },
      disposition,
    )
    if (phase === 'possibly_sent') {
      possible = true
      // The public queue is already dispatching. Do not re-enter Stop between this write and yield.
      return
    }
    try {
      core.publish(patch)
    } catch {
      /* Durable receipt is authoritative. */
    }
  }
  signal.throwIfAborted()
  transition('prepared')
  let reader: FrozenSourceReader | undefined
  try {
    const broker = core.contextBroker
    if (queued.inputBatchRef)
      prompt.inputBatchRef = {
        id: queued.inputBatchRef.id,
        revision: queued.inputBatchRef.commentsRevision,
        memberCount: queued.inputBatchRef.memberCount,
      }
    prompt.targetAgentId = 'claude'
    prompt.contextMode = preview.contextMode
    if (turn.requestSessionTitle) prompt.requestSessionTitle = true
    if (queued.metadata.supersededDelegations)
      prompt.supersededDelegations = queued.metadata.supersededDelegations
    broker.inlineCurrentComments(prompt, { sessionId, runId, batchId: prompt.inputBatchRef?.id })
    const cutoffs = broker.authorizedCutoffsForEnvelope(preview, prompt, false)
    const injectedCutoffIds = broker.attachCutoffSupplement(
      sessionId,
      'claude',
      turn.bindingGeneration,
      prompt,
      cutoffs,
      {
        roleId: LEAD_ROLE_ID,
        ephemeralCold: false,
        isSideChat: false,
        isCleanBrief: false,
      },
    )
    const access = broker.historyAccess(preview, prompt, true)
    prompt.hasSessionHistory = !!access.history
    const workspaceSyncThroughSeq = broker.prepareDelivery(preview, prompt, signal, access)
    if (broker.needsSourceGrant(prompt, cutoffs)) {
      prompt.sourceGrant = { runId, grant: randomUUID() }
      reader = new FrozenSourceReader(
        prompt.sourceGrant,
        sessionId,
        repo,
        () =>
          !signal.aborted && !core.disposed && core.nativeObservations.get(turn.runId) === owner,
        () => prompt.inputBatchRef?.id,
        {
          agentId: 'claude',
          signal,
          authorizedCutoffIds: cutoffs,
          originalBatchId: prompt.inputBatchRef?.id,
          history: access.history,
          allowSessionSearch: access.allowSessionSearch,
          maxSearchSequence: access.maxSearchSequence,
        },
      )
    }
    const assertCurrent = () => {
      if (
        core.disposed ||
        core.gate.nativeQuitSealed() ||
        core.nativeObservations.get(turn.runId) !== owner ||
        owner.observationController.signal.aborted ||
        owner.backgroundStopUnconfirmed ||
        owner.backgroundReportRecordingError ||
        owner.archiver.outputFailure ||
        owner.archiver.failureRecordingError ||
        core.sessions.find(sessionId)?.settingsRevision !== begin.settingsRevision ||
        core.conversations.archives.blocksSession(sessionId) ||
        core.conversations.tasks.hasBlockingUnstartedWake(sessionId) ||
        core.gate.hasWorkspaceFinalizationBarrier(sessionId, undefined, true)
      )
        throw new RunOperationConflictError('The Claude successor is no longer authorized.')
    }
    await adapter.submitPostTerminalSuccessor({
      turn,
      runId,
      promptEnvelope: prompt,
      sourceReader: reader,
      signal,
      beforeYield: () => {
        signal.throwIfAborted()
        assertCurrent()
        if (
          owner.backgroundStop ||
          core.conversations.nativeRecoveryBlocksInput(sessionId, 'live_background_queue') ||
          core.gate.hasBusyNativeContext(sessionId, true)
        )
          throw new RunOperationConflictError('Claude successor admission changed before delivery.')
        transition('possibly_sent')
      },
      recalled: () => {
        possible = false
      },
      stopAfterAttach: () => {
        if (!core.recovery.stop({ sessionId, runId }).ok)
          throw new Error('Claude successor Stop could not be established.')
      },
      materialize: async (handoffSignal) => {
        transition('consumption_observed')
        assertCurrent()
        owner.handoffToRunId = runId
        const commit = (transfer: () => void) => {
          handoffSignal.throwIfAborted()
          assertCurrent()
          started = repo.materializeClaudeSuccessor(begin, runId, (run) => {
            transfer()
            bind?.(run)
          })
        }
        if (inherited) {
          const boundary = await core.writes.prepareHandoff(
            preview,
            from,
            inherited,
            handoffSignal,
            commit,
          )
          try {
            boundary.commit()
          } catch (error) {
            await boundary.discard?.()
            throw error
          }
        } else commit(() => repo.writes.inheritClaudeBackground(from, sessionId, runId))
      },
    })
    if (!started)
      throw new RunOperationConflictError('Claude successor consumption was not confirmed.')
    return {
      started,
      delivery: { historyAccess: access, injectedCutoffIds, workspaceSyncThroughSeq },
    }
  } catch (error) {
    if (!started) {
      if (owner.handoffToRunId === runId) delete owner.handoffToRunId
      transition('prepared', possible ? 'unknown' : 'paused')
    } else failConsumedSuccessor(core, adapter, runId)
    throw error
  } finally {
    reader?.retire()
    if (!started && !core.disposed) core.collaboration.schedulePendingRoutedContinuations(sessionId)
  }
}
