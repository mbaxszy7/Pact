import { randomUUID } from 'node:crypto'

import {
  RESULT_COALESCE_MS,
  freezeTriageInput,
  observedRevisions,
  parseTriageDecision,
  triageDue,
  type AgentAdapter,
  type AgentPromptEnvelope,
} from '@pact/agent-runtime'
import {
  failedTriageObservation,
  triageObservationKey,
  TRIAGE_LIMITS,
  type AgentRun,
  type ConversationSendInput,
  type DiagnosticEvent,
  type RunUsageMetrics,
} from '@pact/contracts'
import { RunOperationConflictError } from '@pact/persistence'

import type { ConversationRuntimeCore } from '../conversation-runtime-core'

import { recordDiagnostic } from '../../../diagnostics/utility-log'
import { adapterKeyForRun, adapterKeyForSlot, runAdapterSlotSuffix } from '../conversation-types'
import { buildLeadResumePromptPayload } from './role-delegation-prompt'

type Active = {
  wake: boolean
  key: string
  deferred?: boolean
  admitted?: boolean
  stage: Failure['stage']
  reason?: Failure['reason']
  drain?: Promise<void>
  detached?: boolean
  id: string
  completion: Promise<void>
  controller: AbortController
  adapter?: AgentAdapter
  batchId: string
}
type Failure = NonNullable<DiagnosticEvent['triageFailure']>

function reportFailure(
  sessionId: string,
  batchId: string,
  stage: Failure['stage'],
  reason: Failure['reason'],
) {
  recordDiagnostic({
    operation: 'delegation',
    sessionId,
    phase:
      reason === 'timeout'
        ? 'timeout'
        : reason === 'capacity_deferred'
          ? 'blocked'
          : reason === 'invalidated'
            ? 'interrupted'
            : 'failed',
    level: reason === 'capacity_deferred' || reason === 'invalidated' ? 'info' : 'warn',
    triageFailure: { batchId, stage, reason },
  })
}

type Alarm = { sessionId: string; timer: ReturnType<typeof setTimeout> }
export class IncrementalTriageCoordinator {
  private readonly active = new Map<string, Active>()
  private readonly alarms = new Map<string, Alarm>()
  // One deadline per Session. Only SQLite decides what is still pending on wake.
  private readonly resultAlarms = new Map<
    string,
    { batchId: string; due: number; timer: ReturnType<typeof setTimeout> }
  >()
  private readonly sending = new Map<string, number>()
  private timerDeferred = false
  private resultDeferred = false
  private readonly stalled = new Map<string, { sessionId: string; key: string; until: number }>()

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
    key: string,
    start: (owner: Active) => Promise<void>,
    wake = false,
  ) {
    const owner: Active = {
      wake,
      key,
      stage: 'prepare',
      id: randomUUID(),
      batchId,
      controller: new AbortController(),
      completion: Promise.resolve(),
    }
    owner.completion = Promise.resolve()
      .then(() => (owner.controller.signal.aborted ? undefined : start(owner)))
      .catch(() => {
        owner.reason ??= owner.controller.signal.aborted
          ? 'invalidated'
          : owner.stage === 'prepare'
            ? 'prepare_failed'
            : 'failed'
      })
      .finally(() => {
        if (this.active.get(sessionId) === owner) this.active.delete(sessionId)
        this.core.archiveAndQuit.nativeMetadataChanged()
        if (owner.reason) reportFailure(sessionId, batchId, owner.stage, owner.reason)
        if (this.core.disposed || this.core.gate.nativeQuitSealed()) return
        if (!owner.deferred) return
        // No durable attempt protects a refused preparation or reservation. Let
        // other candidates through without retrying the same ones in a loop.
        if (!owner.admitted && !owner.controller.signal.aborted) {
          const now = Date.now()
          for (const [id, failure] of this.stalled)
            if (failure.until <= now) this.stalled.delete(id)
          // Never evict a live refusal to make room for yet another no-progress scan.
          if (this.stalled.size >= TRIAGE_LIMITS.timers) return
          this.stalled.set(batchId, {
            sessionId,
            key: owner.key,
            until: now + TRIAGE_LIMITS.spacingMs,
          })
        }
        this.core.collaboration.schedulePendingRoutedContinuations()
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
      !input.conversationAttachments?.length &&
      !(drafts?.scope === 'drafts' && drafts.comments.length)
    )
      throw new RunOperationConflictError(
        'Write a message, add a Comment, or attach an image, terminal, or conversation before sending.',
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
      reportRef: first.reportRef,
      batchDelegations,
      leadIsReadOnly: run.turnWriteAccess === 'read_only',
    })
    prompt.delegationResolution = resolution
    prompt.delegationResolutions = resolutions
    prompt.triageNotes = this.core.conversations.triage.notes(run.id)
  }
  private clear(batchId: string) {
    clearTimeout(this.alarms.get(batchId)?.timer)
    if (this.alarms.delete(batchId) && this.timerDeferred) {
      this.timerDeferred = false
      if (!this.core.disposed && !this.core.gate.nativeQuitSealed())
        this.core.collaboration.schedulePendingRoutedContinuations()
    }
  }
  clearResultAlarm(sessionId: string) {
    clearTimeout(this.resultAlarms.get(sessionId)?.timer)
    if (this.resultAlarms.delete(sessionId) && this.resultDeferred) {
      this.resultDeferred = false
      if (!this.core.disposed && !this.core.gate.nativeQuitSealed())
        this.core.collaboration.schedulePendingRoutedContinuations()
    }
  }
  private coalesce(sessionId: string, batchId: string, settledAt: string) {
    const due = Date.parse(settledAt) + RESULT_COALESCE_MS
    const current = this.resultAlarms.get(sessionId)
    if (current && current.batchId === batchId && current.due === due && due > Date.now())
      return false
    this.clearResultAlarm(sessionId)
    if (!Number.isFinite(due)) return false
    const delay = due - Date.now()
    if (delay <= 0) return true
    if (this.resultAlarms.size >= TRIAGE_LIMITS.timers) {
      this.resultDeferred = true
      return false
    }
    const timer = setTimeout(
      () => {
        this.resultAlarms.delete(sessionId)
        this.resultDeferred = false
        if (!this.core.disposed && !this.core.gate.nativeQuitSealed())
          this.core.collaboration.schedulePendingRoutedContinuations()
      },
      Math.min(delay, RESULT_COALESCE_MS),
    )
    timer.unref()
    this.resultAlarms.set(sessionId, { batchId, due, timer })
    return false
  }
  stop(sessionId: string) {
    this.clearResultAlarm(sessionId)
    this.core.conversations.triage.stop(sessionId)
    this.active.get(sessionId)?.controller.abort()
    for (const [id, failure] of this.stalled)
      if (failure.sessionId === sessionId) this.stalled.delete(id)
    for (const [id, a] of this.alarms) if (a.sessionId === sessionId) this.clear(id)
  }
  dispose() {
    this.resultDeferred = false
    for (const id of this.resultAlarms.keys()) this.clearResultAlarm(id)
    this.timerDeferred = false
    this.stalled.clear()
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
  // Return only the due batch's anchor. Admission and slot ownership stay in the reconciler.
  observe(sessionId: string, batchId: string): string | undefined {
    if (this.core.disposed || this.core.gate.nativeQuitSealed()) return undefined
    const active = this.active.get(sessionId)
    const wake = this.core.conversations.triage.resultWake(sessionId)
    if (wake?.kind !== 'on_result') this.clearResultAlarm(sessionId)
    if (wake) {
      this.clear(batchId)
      if (active?.wake || (wake.kind === 'all_remaining' && active?.batchId === wake.batchId)) {
        active.deferred = true
        active.controller.abort()
      }
      if (wake.kind === 'on_result' && wake.batchId === batchId) {
        if (
          this.blocked(sessionId) ||
          this.core.delegations.isDelegationBreakerPaused({
            sessionId,
            fanoutBatchId: batchId,
            id: wake.taskId,
          })
        ) {
          this.clearResultAlarm(sessionId)
          return undefined
        }
        if (this.coalesce(sessionId, batchId, wake.settledAt)) return wake.taskId
      }
      return undefined
    }
    this.observeTriage(sessionId, batchId)
    return undefined
  }
  private observeTriage(sessionId: string, batchId: string) {
    const active = this.active.get(sessionId)
    const state = this.core.conversations.triage.snapshot(sessionId, batchId)
    if (
      this.core.conversations.triage.invalidateStale(sessionId, batchId, state) ||
      !state?.current ||
      !state.running ||
      !state.unsettled ||
      state.attempts.some((a) => a.phase === 'invalidated')
    ) {
      this.clear(batchId)
      this.stalled.delete(batchId)
      if (active?.batchId === batchId) active.controller.abort()
      return
    }
    if (
      this.alarms.has(batchId) ||
      this.blocked(sessionId) ||
      this.core.delegations.isDelegationBreakerPaused({
        sessionId,
        fanoutBatchId: batchId,
        id: state.originRunId,
      })
    )
      return
    const escalation = state.attempts.find(
      (a) =>
        a.phase === 'escalated' &&
        !a.leadRunId &&
        this.core.conversations.triage.hasPendingEscalation(sessionId, batchId),
    )
    if (!escalation && this.core.conversations.triage.hasPendingEscalation(sessionId)) return
    const newObserved = observedRevisions(state.triageDeliveries, state.intentRevision, sessionId)
    const observed = observedRevisions(
      state.triageDeliveries,
      state.intentRevision,
      sessionId,
      'cumulative',
    )
    const key = escalation?.id ?? triageObservationKey(observed)
    if (
      !escalation &&
      (state.attempts.length >= TRIAGE_LIMITS.batch ||
        !Object.keys(newObserved).length ||
        failedTriageObservation(state.attempts, key))
    )
      return
    const failed = this.stalled.get(batchId)
    if (failed?.key === key && failed.until > Date.now()) return
    this.stalled.delete(batchId)
    if (active) {
      if (!active.deferred && (active.batchId !== batchId || active.key !== key)) {
        active.deferred = true
        reportFailure(sessionId, batchId, 'admission', 'capacity_deferred')
      }
      return
    }
    if (state.attempts.some((a) => a.phase === 'analyzing')) return
    if (!escalation) {
      // A failed report remains pending. Anchor the next window to the first new arrival.
      const last = state.attempts.at(-1)
      const prior: Record<string, number> =
        last?.phase === 'failed' ? JSON.parse(last.observedJson) : {}
      const arrivals = state.rows.filter(
        (r) => newObserved[r.id] && prior[r.id] !== newObserved[r.id],
      )
      if (!arrivals.length) return
      const first = Math.min(...arrivals.map((r) => Date.parse(r.updatedAt)))
      const due = triageDue(
        first,
        state.attempts.map((a) => a.startedMs),
      )
      if (due === undefined) return
      if (due > Date.now()) {
        if (this.alarms.size >= TRIAGE_LIMITS.timers) {
          if (!this.timerDeferred)
            reportFailure(sessionId, batchId, 'admission', 'capacity_deferred')
          this.timerDeferred = true
          return
        }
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
    }
    if (
      this.size >= TRIAGE_LIMITS.global ||
      this.core.gate.availableSlots('background', sessionId) < 1
    ) {
      // Either owner can release first. The existing continuation scheduler coalesces simultaneous releases.
      let deferred = false
      for (const owner of this.active.values()) {
        if (!owner.deferred) deferred = true
        owner.deferred = true
      }
      if (deferred || !this.size)
        reportFailure(sessionId, batchId, 'admission', 'capacity_deferred')
      return
    }
    if (escalation) {
      if (
        this.core.gate.resolveSendAdmission(sessionId, { allowDelegatedReaders: true }).kind ===
        'immediate'
      ) {
        this.track(
          sessionId,
          batchId,
          key,
          (owner) => this.wake(sessionId, batchId, escalation.id, owner),
          true,
        )
      }
      return
    }
    this.track(sessionId, batchId, key, (owner) => this.analyze(sessionId, owner, state.agentId))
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
    const usage: RunUsageMetrics = {}
    let timedOut = false
    const timer = setTimeout(() => {
      if (signal.aborted) return
      timedOut = true
      owner.reason = 'timeout'
      controller.abort()
    }, TRIAGE_LIMITS.deadlineMs)
    let reservation: ReturnType<typeof core.tryReserveAdapterSlot>
    let decision: ReturnType<typeof parseTriageDecision>
    try {
      const prepared = await core.prepareSession(sessionId, signal)
      if (signal.aborted || this.blocked(sessionId)) return
      if (!prepared.ok) {
        owner.reason = 'prepare_failed'
        return
      }
      const { session, projectDirectory, executablePaths } = prepared.value
      if (session.settings.lead.agentId !== agentId || repo.resultWake(sessionId)) return
      owner.stage = 'admission'
      reservation = core.tryReserveAdapterSlot(adapterKeyForRun(slot), {
        agyExecutable: agentId === 'agy' ? executablePaths.agy : undefined,
        admissionClass: 'background',
      })
      if (!reservation) {
        owner.reason = 'capacity_deferred'
        return
      }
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
        newObserved: observedRevisions(state.triageDeliveries, state.intentRevision, sessionId),
        observed: observedRevisions(
          state.triageDeliveries,
          state.intentRevision,
          sessionId,
          'cumulative',
        ),
      }
      owner.stage = 'input'
      owner.key = triageObservationKey(basis.observed)
      const content = freezeTriageInput(basis)
      owner.stage = 'begin'
      owner.admitted = repo.begin(basis, id, session.settingsRevision, Date.now())
      if (!owner.admitted) return
      owner.stage = 'adapter'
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
      owner.stage = 'run'
      let answer = '',
        deltaBytes = 0,
        completed = false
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
          deltaBytes += Buffer.byteLength(e.text, 'utf8')
          if (deltaBytes > TRIAGE_LIMITS.outputBytes) owner.reason ??= 'oversized_output'
        }
        if (e.type === 'text.completed') {
          if (Buffer.byteLength(e.text, 'utf8') > TRIAGE_LIMITS.outputBytes)
            owner.reason ??= 'oversized_output'
          else answer = e.text
        }
        if (e.type === 'turn.completed') completed = e.outcome === 'completed'
        if (e.type === 'interaction.requested' || e.type === 'tool.started')
          owner.reason ??= 'tool_requested'
        if (owner.reason && !signal.aborted) {
          owner.stage = 'output'
          controller.abort()
        }
      }
      if (completed && !signal.aborted) {
        owner.stage = 'output'
        decision = parseTriageDecision(answer)
        if (!decision) owner.reason = 'invalid_output'
      }
    } finally {
      try {
        await (owner.drain ??= this.drain(adapterKeyForRun(slot), owner))
      } catch {
        owner.stage = 'drain'
        owner.reason = 'failed'
        decision = undefined
      } finally {
        clearTimeout(timer)
      }
      const authorized =
        (!signal.aborted || timedOut || owner.reason === 'oversized_output') &&
        core.stopEpoch(sessionId) === watch.epoch &&
        !core.disposed
      watch.release()
      reservation?.release(owner.admitted ? undefined : 'rollback')
      if (owner.admitted && !owner.detached) {
        const stage = owner.stage
        owner.stage = 'finish'
        const settled = repo.finish(
          id,
          timedOut ? undefined : decision,
          usage,
          authorized && !this.sending.has(sessionId),
        )
        owner.stage = stage
        if (settled?.phase === 'failed') owner.reason ??= decision ? 'invalid_output' : 'failed'
        if (settled?.phase === 'invalidated') owner.reason ??= 'invalidated'
        if (settled?.phase === 'escalated') owner.deferred = true
        if (settled && !core.disposed)
          core.publish(core.conversations.metadataPatch(sessionId, { fanoutBatchId: batchId }))
      }
    }
  }
  private async wake(sessionId: string, batchId: string, attemptId: string, owner: Active) {
    const { signal } = owner.controller
    const core = this.core
    const prepared = await core.prepareSession(sessionId, signal)
    if (!prepared.ok) {
      owner.reason = signal.aborted ? 'invalidated' : 'prepare_failed'
      return
    }
    owner.stage = 'wake'
    if (
      this.blocked(sessionId) ||
      signal.aborted ||
      core.gate.resolveSendAdmission(sessionId, { allowDelegatedReaders: true }).kind !==
        'immediate'
    )
      return
    const { session, projectDirectory, executablePaths } = prepared.value
    const agentId = session.settings.lead.agentId
    const state = core.conversations.triage.snapshot(sessionId, batchId)
    if (!state?.current || !state.unsettled || core.conversations.triage.resultWake(sessionId))
      return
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
      core.delegations.isDelegationBreakerPaused({
        sessionId,
        fanoutBatchId: batchId,
        id: state.originRunId,
      }) ||
      core.conversations.triage.resultWake(sessionId) ||
      core.activeExecutions
        .forSession(sessionId)
        .some(({ run }) => run.roleId === 'lead' || run.turnWriteAccess !== 'read_only') ||
      core.gate.resolveSendAdmission(sessionId, { allowDelegatedReaders: true }).kind !==
        'immediate'
    )
      return
    const origin = core.conversations.findRun(state.originRunId)
    const claim =
      origin?.turnWriteAccess === 'write' &&
      origin.roleCapability === 'write' &&
      session.settings.lead.capability === 'write'
        ? core.writes.reserve(sessionId)
        : undefined
    if (claim?.kind === 'recording_capacity') {
      owner.reason = 'capacity_deferred'
      return
    }
    const ticket = claim?.kind === 'acquired' ? claim.ticket : undefined
    let slot: ReturnType<typeof core.tryReserveAdapterSlot>
    let dispatched = false
    let run: AgentRun | undefined
    try {
      slot = core.tryReserveAdapterSlot(adapterKeyForSlot(sessionId, agentId), {
        admissionClass: 'background',
        agyExecutable: agentId === 'agy' ? executablePaths.agy : undefined,
      })
      if (!slot) {
        owner.reason = 'capacity_deferred'
        return
      }
      run = core.conversations.triage.escalate(sessionId, batchId, attemptId, {
        agentId,
        settingsRevision: session.settingsRevision,
        sourceRefs: handoff.sourceRefs,
        writeReserved: !!ticket,
      })
      if (!run) return
      owner.admitted = true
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
      if (run.turnWriteAccess === 'write') ticket?.bind(run)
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
