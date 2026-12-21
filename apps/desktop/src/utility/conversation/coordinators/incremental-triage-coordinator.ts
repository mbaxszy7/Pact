import { randomUUID } from 'node:crypto'

import {
  freezeTriageInput,
  observedRevisions,
  parseTriageDecision,
  triageDue,
  type AgentAdapter,
  type AgentPromptEnvelope,
} from '@pact/agent-runtime'
import {
  TRIAGE_LIMITS,
  type AgentRun,
  type ConversationSendInput,
  type RunUsageMetrics,
} from '@pact/contracts'
import { RunOperationConflictError } from '@pact/persistence'

import type { ConversationRuntimeCore } from '../conversation-runtime-core'

import { adapterKeyForRun, adapterKeyForSlot, runAdapterSlotSuffix } from '../conversation-types'
import { buildLeadResumePromptPayload } from './role-delegation-prompt'

type Active = {
  wake: boolean
  drain?: Promise<void>
  detached?: boolean
  id: string
  completion: Promise<void>
  controller: AbortController
  adapter?: AgentAdapter
  batchId: string
}
type Alarm = { sessionId: string; timer: ReturnType<typeof setTimeout> }
export class IncrementalTriageCoordinator {
  private readonly active = new Map<string, Active>()
  private readonly alarms = new Map<string, Alarm>()
  private readonly sending = new Map<string, number>()

  constructor(private readonly core: ConversationRuntimeCore) {}
  get size() {
    return this.active.size
  }
  activeSessions() {
    return [...this.active.keys()]
  }
  isWaking(sessionId: string) {
    return this.active.get(sessionId)?.wake === true
  }
  async settleShutdown(deadline?: number) {
    if (deadline === undefined || !this.active.size) {
      await this.awaitSettled()
      return true
    }
    for (const [key, entry] of this.core.adapters) {
      const owner = this.active.get(entry.sessionId)
      if (owner?.adapter === entry.adapter) owner.drain ??= this.drain(key, owner, deadline)
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const done = await Promise.race([
        this.awaitSettled().then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), Math.max(0, deadline - Date.now()))
        }),
      ])
      if (!done) for (const owner of this.active.values()) owner.detached = true
      return done
    } finally {
      clearTimeout(timer)
    }
  }
  hasActive(sessionId?: string) {
    return sessionId === undefined ? this.active.size > 0 : this.active.has(sessionId)
  }
  ownerId(sessionId: string) {
    return this.active.get(sessionId)?.id
  }
  async awaitSettled(sessionId?: string) {
    const owners = sessionId ? [this.active.get(sessionId)] : [...this.active.values()]
    await Promise.allSettled(owners.flatMap((owner) => (owner ? [owner.completion] : [])))
  }
  private track(
    sessionId: string,
    batchId: string,
    start: (owner: Active) => Promise<void>,
    wake = false,
  ) {
    const owner: Active = {
      wake,
      id: randomUUID(),
      batchId,
      controller: new AbortController(),
      completion: Promise.resolve(),
    }
    owner.completion = Promise.resolve()
      .then(() => (owner.controller.signal.aborted ? undefined : start(owner)))
      .finally(() => {
        if (this.active.get(sessionId) === owner) this.active.delete(sessionId)
        this.core.archiveAndQuit.nativeMetadataChanged()
      })
    this.active.set(sessionId, owner)
    this.core.archiveAndQuit.nativeMetadataChanged()
    void owner.completion.catch(() => undefined)
  }
  owns(adapter: AgentAdapter) {
    return [...this.active.values()].some((e) => e.adapter === adapter)
  }
  enterUser(sessionId: string) {
    this.sending.set(sessionId, (this.sending.get(sessionId) ?? 0) + 1)
    return () => {
      const left = (this.sending.get(sessionId) ?? 1) - 1
      if (left) this.sending.set(sessionId, left)
      else {
        this.sending.delete(sessionId)
        if (!this.core.disposed) this.core.collaboration.schedulePendingRoutedContinuations()
      }
    }
  }
  // Once the adapter owns the input, even an absent native receipt cannot prove non-delivery.
  yieldUnsent(input: ConversationSendInput, content: string): Promise<void> | undefined {
    const { sessionId } = input
    const execution = this.core.activeExecutions.getActiveLead(sessionId)
    if (
      !execution?.background ||
      execution.run.runPurpose !== 'delegation_synthesis' ||
      execution.run.collaboration ||
      execution.enteredNativeAdapter ||
      execution.deliveryPossible ||
      execution.stopRequested
    )
      return undefined
    const drafts =
      input.freezeDrafts === false
        ? undefined
        : this.core.conversations.readPage({ scope: 'drafts', sessionId })
    if (
      drafts &&
      (drafts.scope !== 'drafts' || drafts.commentsRevision !== input.expectedCommentsRevision)
    )
      throw new RunOperationConflictError('Comment drafts changed. Refresh and try again.')
    if (
      !content.trim() &&
      !input.imageIds?.length &&
      !input.terminalAttachments?.length &&
      !(drafts?.scope === 'drafts' && drafts.comments.length)
    )
      throw new RunOperationConflictError(
        'Write a message, add a Comment, or attach an image or terminal before sending.',
      )
    const result = this.core.conversations.revertUnstartedDelegationResumeLeadRun({
      sessionId,
      runId: execution.run.id,
      disposition: 'yield_user',
      reason: 'Ready reports joined a new user turn before dispatch.',
    })
    if (!result.reverted) return undefined
    execution.abortController.abort()
    if (result.patch) this.core.publish(result.patch)
    return execution.completion
  }
  userSending(sessionId: string) {
    return this.sending.has(sessionId)
  }
  private userPending(sessionId: string) {
    return (
      this.sending.has(sessionId) ||
      this.core.conversations.queueState(sessionId).input?.state === 'queued'
    )
  }
  attach(
    run: AgentRun,
    prompt: AgentPromptEnvelope,
    batchDelegations: NonNullable<
      ReturnType<ConversationRuntimeCore['conversations']['triage']['claimReady']>
    >,
  ) {
    if (run.delegationId || run.roleId !== 'lead' || run.collaboration) return
    const first = batchDelegations.find((item) => item.delegation.status !== 'cancelled')
    if (!first) return
    const { resolution, resolutions } = buildLeadResumePromptPayload({
      settledDelegation: first.delegation,
      batchDelegations,
      leadIsReadOnly: run.turnWriteAccess === 'read_only',
    })
    prompt.delegationResolution = resolution
    prompt.delegationResolutions = resolutions
    prompt.triageNotes = this.core.conversations.triage.notes(run.id)
  }
  private clear(batchId: string) {
    clearTimeout(this.alarms.get(batchId)?.timer)
    this.alarms.delete(batchId)
  }
  stop(sessionId: string) {
    this.core.conversations.triage.stop(sessionId)
    this.active.get(sessionId)?.controller.abort()
    for (const [id, a] of this.alarms) if (a.sessionId === sessionId) this.clear(id)
  }
  dispose() {
    for (const id of this.alarms.keys()) this.clear(id)
    for (const a of this.active.values()) a.controller.abort()
  }
  private blocked(id: string) {
    return (
      this.core.disposed ||
      this.core.gate.nativeQuitSealed() ||
      this.core.conversations.archives.blocksSession(id) ||
      this.userPending(id)
    )
  }
  observe(sessionId: string, batchId: string) {
    if (this.core.disposed || this.core.gate.nativeQuitSealed()) return
    const active = this.active.get(sessionId)
    const state = this.core.conversations.triage.snapshot(sessionId, batchId)
    if (
      this.core.conversations.triage.invalidateStale(sessionId, batchId, state) ||
      !state?.current ||
      !state.running ||
      !state.unsettled
    ) {
      this.clear(batchId)
      if (active?.batchId === batchId) active.controller.abort()
      return
    }
    if (
      active ||
      this.alarms.has(batchId) ||
      this.blocked(sessionId) ||
      this.core.conversations.isDelegationBatchBreakerPaused(sessionId, { fanoutBatchId: batchId })
    )
      return
    const escalation = state.attempts.find((a) => a.phase === 'escalated' && !a.leadRunId)
    if (escalation) {
      if (
        this.size < TRIAGE_LIMITS.global &&
        this.core.gate.availableSlots('background', sessionId) > 0 &&
        this.core.gate.resolveSendAdmission(sessionId, { allowDelegatedReaders: true }).kind ===
          'immediate'
      ) {
        this.track(
          sessionId,
          batchId,
          (owner) => this.wake(sessionId, batchId, escalation.id, owner.controller.signal),
          true,
        )
      }
      return
    }
    if (state.attempts.some((a) => ['failed', 'invalidated', 'analyzing'].includes(a.phase))) return
    const observed = observedRevisions(state.deliveries, state.intentRevision, sessionId)
    if (!Object.keys(observed).length || this.alarms.size >= 64) return
    const first = Math.min(
      ...state.rows.filter((r) => observed[r.id]).map((r) => Date.parse(r.updatedAt)),
    )
    const due = triageDue(
      first,
      state.attempts.map((a) => a.startedMs),
    )
    if (due === undefined) return
    if (due > Date.now()) {
      const timer = setTimeout(
        () => {
          this.clear(batchId)
          this.observe(sessionId, batchId)
        },
        Math.min(TRIAGE_LIMITS.spacingMs, due - Date.now()),
      )
      timer.unref()
      this.alarms.set(batchId, { sessionId, timer })
      return
    }
    if (
      this.size >= TRIAGE_LIMITS.global ||
      this.core.gate.availableSlots('background', sessionId) < 1
    )
      return
    this.track(sessionId, batchId, (owner) => this.analyze(sessionId, owner, state.agentId))
  }
  // This adapter belongs exclusively to one cold run. Keep both admission
  // reservations until the provider confirms shutdown, outside the global slot gate.
  private async drain(key: string, owner: Active, flushDeadlineAt?: number) {
    const slot = this.core.adapters.get(key)
    if (!slot || slot.adapter !== owner.adapter) return
    const adapter = slot.adapter
    slot.disposalState = { status: 'evicting', admissionClass: 'background' }
    await Promise.allSettled([
      Promise.resolve().then(() =>
        adapter.dispose(flushDeadlineAt === undefined ? undefined : { flushDeadlineAt }),
      ),
      Promise.resolve().then(() => slot.disposeExtra?.()),
    ])
    const released = adapter.whenPhysicallyReleased?.()
    if (released) await released
    while (adapter.hasActiveResources?.() || adapter.hasActiveBackgroundWork?.()) {
      // oxlint-disable-next-line no-await-in-loop -- Legacy observer-only providers have no physical-exit promise.
      await new Promise<void>((resolve) => setTimeout(resolve, 100))
    }
    if (this.core.adapters.get(key) === slot) this.core.adapters.delete(key)
  }
  private async analyze(sessionId: string, owner: Active, agentId: AgentRun['agentId']) {
    const { controller, batchId } = owner
    const { signal } = controller
    const core = this.core,
      repo = core.conversations.triage
    const watch = core.beginStopEpochWatch(sessionId)
    const id = owner.id
    const slot = {
      sessionId,
      id,
      agentId,
      roleId: 'lead',
      rolePersistence: 'ephemeral_cold' as const,
    }
    let started = false
    const usage: RunUsageMetrics = {}
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, TRIAGE_LIMITS.deadlineMs)
    let reservation: ReturnType<typeof core.tryReserveAdapterSlot>
    let decision: ReturnType<typeof parseTriageDecision>
    try {
      const prepared = await core.prepareSession(sessionId, signal)
      if (!prepared.ok || signal.aborted || this.blocked(sessionId)) return
      const { session, projectDirectory, executablePaths } = prepared.value
      if (session.settings.lead.agentId !== agentId) return
      reservation = core.tryReserveAdapterSlot(adapterKeyForRun(slot), {
        agyExecutable: agentId === 'agy' ? executablePaths.agy : undefined,
        admissionClass: 'background',
      })
      if (!reservation) return
      const state = repo.snapshot(sessionId, batchId)
      if (
        !state?.current ||
        signal.aborted ||
        this.blocked(sessionId) ||
        core.stopEpoch(sessionId) !== watch.epoch
      )
        return
      const basis = {
        ...state,
        observed: observedRevisions(state.deliveries, state.intentRevision, sessionId),
      }
      const content = freezeTriageInput(basis)
      started = repo.begin(basis, id, session.settingsRevision, Date.now())
      if (!started) return
      core.publish(core.conversations.metadataPatch(sessionId, { fanoutBatchId: batchId }))
      const adapter = await core.adapterFor(
        sessionId,
        agentId,
        executablePaths[agentId],
        signal,
        projectDirectory,
        (a) => {
          owner.adapter = a
        },
        runAdapterSlotSuffix(slot),
        reservation,
      )
      if (signal.aborted || this.blocked(sessionId) || core.stopEpoch(sessionId) !== watch.epoch)
        return
      let answer = '',
        deltaBytes = 0,
        completed = false,
        invalid = false
      for await (const e of adapter.run(
        {
          runId: id,
          sessionId,
          runPurpose: 'incremental_triage',
          roleId: 'lead',
          roleSlug: 'lead',
          roleCapability: 'read_only',
          rolePersistence: 'ephemeral_cold',
          strictFrozenReadOnly: true,
          persistNativeThread: false,
          subagentDepth: 1,
          permissionMode: 'ask',
          turnWriteAccess: 'read_only',
          peerAssistanceAllowed: false,
          backgroundOperation: true,
          cwd: projectDirectory,
          promptEnvelope: {
            version: 'pact-agent-prompt-v1',
            incrementalTriage: true,
            sessionId,
            message: { id, content },
            comments: [],
          },
          model: session.settings.lead.model,
          effort: session.settings.lead.effort,
        },
        signal,
      )) {
        if (e.type === 'run.usage.updated') Object.assign(usage, e.usage)
        if (e.type === 'text.delta') {
          deltaBytes += Buffer.byteLength(e.text)
          if (deltaBytes > 1024) controller.abort()
        }
        if (e.type === 'text.completed') {
          if (Buffer.byteLength(answer) + Buffer.byteLength(e.text) > 1024) invalid = true
          else if (!invalid) answer += e.text
        }
        if (e.type === 'turn.completed') completed = e.outcome === 'completed'
        if (e.type === 'interaction.requested' || e.type === 'tool.started') controller.abort()
      }
      if (completed && !invalid && !signal.aborted) decision = parseTriageDecision(answer)
    } finally {
      await (owner.drain ??= this.drain(adapterKeyForRun(slot), owner))
      clearTimeout(timer)
      const authorized =
        (!signal.aborted || timedOut) && core.stopEpoch(sessionId) === watch.epoch && !core.disposed
      watch.release()
      reservation?.release()
      this.active.delete(sessionId)
      if (started && !owner.detached) {
        const settled = repo.finish(
          id,
          timedOut ? undefined : decision,
          usage,
          authorized && !this.sending.has(sessionId),
        )
        if (settled && !core.disposed)
          core.publish(core.conversations.metadataPatch(sessionId, { fanoutBatchId: batchId }))
      }
    }
  }
  private async wake(sessionId: string, batchId: string, attemptId: string, signal: AbortSignal) {
    const core = this.core
    const prepared = await core.prepareSession(sessionId, signal)
    if (
      !prepared.ok ||
      this.blocked(sessionId) ||
      signal.aborted ||
      core.gate.resolveSendAdmission(sessionId, { allowDelegatedReaders: true }).kind !==
        'immediate'
    )
      return
    const { session, projectDirectory, executablePaths } = prepared.value
    const agentId = session.settings.lead.agentId
    const state = core.conversations.triage.snapshot(sessionId, batchId)
    if (!state?.current || !state.unsettled) return
    const handoff = await core.collectHandoff(
      sessionId,
      agentId,
      signal,
      undefined,
      undefined,
      false,
      'lead',
      'persistent',
      undefined,
      undefined,
      state.originRunId,
    )
    if (
      signal.aborted ||
      this.blocked(sessionId) ||
      core.activeExecutions
        .forSession(sessionId)
        .some(({ run }) => run.roleId === 'lead' || run.turnWriteAccess !== 'read_only') ||
      core.gate.resolveSendAdmission(sessionId, { allowDelegatedReaders: true }).kind !==
        'immediate'
    )
      return
    const claim =
      session.settings.lead.capability === 'read_only' ? undefined : core.writes.reserve(sessionId)
    if (claim?.kind === 'recording_capacity') return
    const ticket = claim?.kind === 'acquired' ? claim.ticket : undefined
    let slot: ReturnType<typeof core.tryReserveAdapterSlot>
    let dispatched = false
    let run: AgentRun | undefined
    try {
      slot = core.tryReserveAdapterSlot(adapterKeyForSlot(sessionId, agentId), {
        admissionClass: 'background',
        agyExecutable: agentId === 'agy' ? executablePaths.agy : undefined,
      })
      if (!slot) return
      run = core.conversations.triage.escalate(sessionId, batchId, attemptId, {
        agentId,
        settingsRevision: session.settingsRevision,
        sourceRefs: handoff.sourceRefs,
        writeReserved: !!ticket,
      })
      if (!run) return
      const prompt = core.contextBroker.buildPromptEnvelope({
        handoff,
        suppressSkillInvocation: true,
        sessionId,
        message: {
          id: run.userMessageId,
          content:
            'Check the urgent untrusted observation using read_task_result. Give one concise interim update on the blocker only. The full reports will follow after settlement.',
        },
        comments: [],
      })
      prompt.triageNotes = core.conversations.triage.notes(run.id)
      prompt.targetAgentId = agentId
      core.contextBroker.assertPromptFitsBudget(prompt, agentId)
      ticket?.bind(run)
      core.publish(core.conversations.runPatch(run.id))
      this.active.delete(sessionId)
      void core.executor.execute(
        run,
        prompt,
        projectDirectory,
        session.settings,
        executablePaths,
        slot,
      )
      dispatched = true
    } catch (error) {
      if (run && !core.disposed && !core.activeExecutions.getByRunId(run.id)) {
        core.publish(
          core.conversations.failRun(
            run.id,
            'runtime_incompatible',
            'The interim update could not start.',
            false,
          ),
        )
        core.writes.releaseUnstarted(run)
      }
      throw error
    } finally {
      // Until the atomic claim succeeds no other task can have waited on these
      // synchronous reservations. Only a real release should schedule another scan.
      ticket?.release('rollback')
      if (!dispatched) slot?.release(run ? undefined : 'rollback')
    }
  }
}
