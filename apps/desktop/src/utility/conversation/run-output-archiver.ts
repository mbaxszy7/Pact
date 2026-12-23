import type { AgentPromptEnvelope } from '@pact/agent-runtime'
import type {
  AgentRun,
  CollaborationReviewObservation,
  ConversationPatch,
  NativeProbeResult,
  NormalizedAgentEvent,
} from '@pact/contracts'
import type { ConversationRepository } from '@pact/persistence'

import {
  LEAD_ROLE_ID,
  projectAssistantDisplay,
  CONVERSATION_MARKDOWN_BYTES,
  normalizedAgentEventSchema,
} from '@pact/contracts'
import { diagnosticEventSchema } from '@pact/contracts/diagnostics'

import { recordDiagnostic } from '../../diagnostics/utility-log'
import { AgentExecutionError, classifyAgentError } from './agent-execution-error'
import { AgentStreamBuffer, type StreamCommitClock } from './agent-stream-buffer'
import { NativeWorkingMemory, type NativeMemoryReservation } from './native-working-memory'

export function recordProtocolAnomaly(
  repo: Pick<ConversationRepository, 'messageTail' | 'hasCompleteResponse'>,
  run: AgentRun,
  prompt: AgentPromptEnvelope,
  nativeId?: string,
): void {
  if (run.status !== 'completed' || !run.responseMessageId) return
  const lead = (run.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID
  const audience = lead ? 'lead' : run.delegationId ? 'delegated' : 'direct'
  try {
    const tail = repo.messageTail(run.responseMessageId, run.sessionId, 8192)
    if (!tail) return
    const { anomaly, stripped } = projectAssistantDisplay(tail, { phase: 'complete', audience })
    if (!anomaly || !repo.hasCompleteResponse(run.id)) return
    if (
      lead &&
      run.delegationId &&
      anomaly.form === 'unexpected_audience' &&
      (anomaly.tag === 'needs_user' || anomaly.tag === 'lead_clarification')
    )
      return
    recordDiagnostic({
      operation: 'send',
      phase: 'completed',
      level: 'warn',
      scope: 'run',
      sessionId: run.sessionId,
      runId: run.id,
      agentId: run.agentId,
      protocolAnomaly: {
        ...anomaly,
        audience,
        displayHidden: stripped,
        resumed: Boolean(
          nativeId ||
          run.resumeFromRunId ||
          run.resumeFromDelegationId ||
          prompt.delegationResolution ||
          prompt.delegationResolutions?.length,
        ),
      },
    })
  } catch {
    // A diagnostic read cannot affect settlement or Lead resumption.
  }
}

const MAX_PENDING_ARCHIVE_ITEMS = 8

export interface CompletedNativeReceipt {
  readonly nativeTurnId: string
  readonly source: 'live_terminal' | 'stored_terminal'
  readonly executorId?: string | undefined
}

export interface RunOutputArchiverHost {
  readonly run: Pick<AgentRun, 'id' | 'sessionId' | 'agentId' | 'bindingGeneration'>
  readonly peerAssistanceAllowed: boolean
  isOwned(): boolean
  isDisposed(): boolean
  ownsCurrentControl(): boolean
  ownsAdmittedForegroundBatch(): boolean
  isRunEnded(): boolean
  applyStreamBatch(
    events: readonly Extract<
      NormalizedAgentEvent,
      { type: 'text.delta' | 'reasoning.summary.delta' }
    >[],
    archive: boolean,
  ): ConversationPatch
  applyEvent(event: NormalizedAgentEvent, archive: boolean): ConversationPatch
  completeAnswer(
    metadata: Omit<Extract<NormalizedAgentEvent, { type: 'text.completed' }>, 'text'>,
    parts: (signal: AbortSignal) => AsyncIterable<string>,
    signal: AbortSignal,
    archive: boolean,
  ): Promise<ConversationPatch>
  recordNativeEvidence(evidence: NativeProbeResult): ConversationPatch
  recordOutputFailure(failure: AgentExecutionError): ConversationPatch
  settleKnownNativeEnding(failure?: AgentExecutionError): ConversationPatch
  recordWorkflowPlan(plan: Extract<NormalizedAgentEvent, { type: 'collaboration.plan' }>): void
  recordWorkflowReview(review: CollaborationReviewObservation): void
  publish(patch: ConversationPatch, progress?: boolean): void
  observeNormalizedDelta(event: NormalizedAgentEvent, archived: boolean): void
  markInjectedCutoffs(options?: { onlyIfAccepted?: boolean }): void
  reconcileCompletedCollaboration(receipt: CompletedNativeReceipt): void
  observeUncertainEffects(): void
  onCodexTitleUpdated?(): void
  onSessionStartedOrTitleUpdated?(): void
}

/**
 * Single-writer output pipeline for one active/background Run.
 *
 * Eliminates the 4-channel concurrency race (`applyEvent`, `recordNativeEvidence`,
 * `recordArchivedEvent`, `handoffFrozenPrefix`) by unifying:
 * - Foreground & Archive `AgentStreamBuffer` ownership (strict foreground-before-archive flush)
 * - Bounded `NativeWorkingMemory` (128 MiB cap, max 8 queued archive jobs)
 * - Terminal-first receipt commit & idempotent post-terminal deduplication
 * - Body-lane quarantine on output failure (preserving live native control callbacks)
 * - Ordered `PublishLane` so SQLite commit order matches `ConversationPatch` emission order.
 */
export class RunOutputArchiver {
  readonly archiveController = new AbortController()
  readonly archiveMemory = new NativeWorkingMemory()
  readonly foregroundBuffer: AgentStreamBuffer

  private readonly commitClock: StreamCommitClock = { lastCommitAtMs: undefined }
  private archiveBufferValue: AgentStreamBuffer | undefined
  private archiveTailValue: Promise<void> | undefined
  private archivePendingValue = 0
  private outputFailureValue: AgentExecutionError | undefined
  private failureRecorded = false
  private failureEndingSettled = false
  private failureRecordingErrorValue: unknown
  private completedReceiptValue: CompletedNativeReceipt | undefined
  private reportedTitleValue = false
  private drainingPendingPublished = false
  private foregroundFrozenValue = false

  constructor(private readonly host: RunOutputArchiverHost) {
    this.foregroundBuffer = new AgentStreamBuffer(
      (events) => this.host.applyStreamBatch(events, !this.host.ownsAdmittedForegroundBatch()),
      (patch) => this.emitPublished(patch, true),
      (error) => {
        this.markAborted(error)
      },
      { leadingEdge: true, commitClock: this.commitClock },
    )
  }

  get sessionId(): string {
    return this.host.run.sessionId
  }

  get outputFailure(): AgentExecutionError | undefined {
    return this.outputFailureValue
  }

  get failureRecordingError(): unknown {
    return this.failureRecordingErrorValue
  }

  clearFailureRecordingError(): void {
    this.failureRecordingErrorValue = undefined
  }

  get archiveBuffer(): AgentStreamBuffer | undefined {
    return this.archiveBufferValue
  }

  get archiveTail(): Promise<void> | undefined {
    return this.archiveTailValue
  }

  get archivePending(): number {
    return this.archivePendingValue
  }

  get completedNativeReceipt(): CompletedNativeReceipt | undefined {
    return this.completedReceiptValue
  }

  get reportedTitle(): boolean {
    return this.reportedTitleValue
  }

  get foregroundFrozen(): boolean {
    return this.foregroundFrozenValue
  }

  /**
   * Synchronously commits any already-buffered foreground deltas and freezes
   * foreground transcript/reasoning mutations at the user Stop boundary.
   */
  freezeForeground(): boolean {
    if (this.foregroundFrozenValue) return true
    this.foregroundFrozenValue = true
    return this.foregroundBuffer.dispose()
  }

  flushForeground(): void {
    if (this.foregroundFrozenValue) return
    this.foregroundBuffer.flush()
  }

  private isFrozenPostStopSuppressed(type: NormalizedAgentEvent['type']): boolean {
    return (
      type === 'text.delta' ||
      type === 'reasoning.summary.delta' ||
      type === 'reasoning.summary.completed' ||
      type === 'tool.started' ||
      type === 'tool.completed' ||
      type === 'collaboration.plan' ||
      type === 'collaboration.review' ||
      type === 'peer.assistance.requested' ||
      type === 'session.title.updated' ||
      type === 'interaction.requested' ||
      type === 'run.compaction' ||
      type === 'run.steps.updated'
    )
  }

  private isExactForegroundStopAbort(
    error: unknown,
    foregroundSignal: AbortSignal | undefined,
  ): boolean {
    if (
      !this.foregroundFrozenValue ||
      !foregroundSignal?.aborted ||
      this.archiveController.signal.aborted ||
      this.outputFailureValue !== undefined
    ) {
      return false
    }
    if (error === foregroundSignal.reason) return true
    if (error instanceof Error && error.name === 'AbortError') {
      const cause: unknown = Reflect.get(error, 'cause')
      return cause === undefined || cause === foregroundSignal.reason
    }
    return false
  }

  private sealAnswer(
    snapshot: Extract<NormalizedAgentEvent, { type: 'text.completed' }>,
    signal: AbortSignal,
    archive: boolean,
  ) {
    // Keep the segment offset paired with the same immutable text across asynchronous sealing.
    const { text, ...metadata } = snapshot
    return this.host.completeAnswer(
      metadata,
      (bodySignal) => RunOutputArchiver.answerParts(text, bodySignal),
      signal,
      archive,
    )
  }

  static async *answerParts(text: string, signal: AbortSignal): AsyncIterable<string> {
    for (let offset = 0; offset < text.length;) {
      signal.throwIfAborted()
      let end = Math.min(text.length, offset + 8192)
      if (
        end < text.length &&
        text.charCodeAt(end - 1) >= 0xd800 &&
        text.charCodeAt(end - 1) <= 0xdbff &&
        text.charCodeAt(end) >= 0xdc00 &&
        text.charCodeAt(end) <= 0xdfff
      ) {
        end -= 1
      }
      yield text.slice(offset, end)
      offset = end
    }
  }

  /**
   * 1) Admit an event from either the foreground stream or the background archive lane.
   * For small synchronous archive facts when no large archive tail is pending, commits
   * synchronously in exact call order.
   */
  admitEvent(
    event: NormalizedAgentEvent,
    channel: 'foreground' | 'archive',
    foregroundSignal?: AbortSignal,
  ): Promise<void> {
    if (channel === 'archive') {
      this.admitArchiveEventSync(event)
      return Promise.resolve()
    }
    return this.admitForegroundEvent(event, foregroundSignal)
  }

  /**
   * Synchronous archive entry point matching `AgentRunInput['recordArchivedEvent']`.
   */
  admitArchiveEventSync(event: NormalizedAgentEvent): void {
    if (!this.host.isOwned()) return
    if (this.outputFailureValue) {
      if (event.type === 'turn.completed' && this.host.isRunEnded()) {
        this.emitFailureEndingOnce()
      }
      return
    }
    let fact: NormalizedAgentEvent
    try {
      fact = normalizedAgentEventSchema.parse(event)
    } catch (error: unknown) {
      this.markAborted(error)
      return
    }
    if (this.foregroundFrozenValue && this.isFrozenPostStopSuppressed(fact.type)) return
    this.host.observeNormalizedDelta(fact, true)
    const large =
      fact.type === 'text.completed' &&
      Buffer.byteLength(fact.text, 'utf8') > CONVERSATION_MARKDOWN_BYTES

    const applySmallSync = (): void => {
      if (
        !this.host.isOwned() ||
        this.archiveController.signal.aborted ||
        this.outputFailureValue
      ) {
        return
      }
      // Late facts preserve their answer, but never establish workflow acceptance.
      if (fact.type === 'run.compaction' || fact.type === 'run.steps.updated') {
        return
      }
      if (fact.type === 'collaboration.plan') {
        this.host.recordWorkflowPlan(fact)
        return
      }
      if (fact.type === 'collaboration.review') {
        this.host.recordWorkflowReview({
          verdict: fact.verdict,
          ...(fact.questions ? { questions: fact.questions } : {}),
          ...(fact.findings ? { findings: fact.findings } : {}),
          ...(fact.findingsMeta ? { findingsMeta: fact.findingsMeta } : {}),
        })
        return
      }
      if (fact.type === 'text.delta' || fact.type === 'reasoning.summary.delta') {
        this.archiveBufferValue ??= new AgentStreamBuffer(
          (events) => this.host.applyStreamBatch(events, true),
          (patch) => this.emitPublished(patch, true),
          (error) => {
            this.markAborted(error)
          },
          { commitClock: this.commitClock },
        )
        this.archiveBufferValue.push(fact)
        return
      }
      this.flush()
      if (this.outputFailureValue) {
        if (fact.type === 'turn.completed' && this.host.isRunEnded()) {
          this.emitFailureEndingOnce()
        }
        return
      }
      const patch = this.host.applyEvent(fact, true)
      this.emitPublished(patch, false)
      if (fact.type === 'session.started') {
        this.host.markInjectedCutoffs({ onlyIfAccepted: true })
      } else if (fact.type === 'turn.started' || fact.type === 'turn.completed') {
        this.host.markInjectedCutoffs()
      }
      if (
        fact.type === 'turn.completed' &&
        fact.outcome === 'completed' &&
        this.completedReceiptValue?.nativeTurnId === fact.turnId
      ) {
        this.host.reconcileCompletedCollaboration(this.completedReceiptValue)
      }
    }

    if (!large && !this.archiveTailValue) {
      // Small facts execute strictly synchronously so any body write failure latches
      // quarantine BEFORE a same-tick turn.completed can finalize an incomplete prefix.
      try {
        applySmallSync()
      } catch (error: unknown) {
        this.handleArchiveError(error)
      }
      return
    }

    const applyQueued = async (): Promise<void> => {
      if (
        !this.host.isOwned() ||
        this.archiveController.signal.aborted ||
        this.outputFailureValue
      ) {
        return
      }
      if (large && fact.type === 'text.completed') {
        this.flush()
        if (this.outputFailureValue) return
        const patch = await this.sealAnswer(fact, this.archiveController.signal, true)
        this.emitPublished(patch, false)
        return
      }
      applySmallSync()
    }
    if (this.archivePendingValue >= MAX_PENDING_ARCHIVE_ITEMS) {
      this.markAborted(
        new AgentExecutionError('protocol_error', 'Archived answer work is full.', false),
      )
      return
    }
    const text = 'text' in fact ? fact.text : ''
    const extraPayload =
      fact.type === 'collaboration.review' && (fact.findings || fact.questions)
        ? JSON.stringify({
            ...(fact.questions ? { questions: fact.questions } : {}),
            ...(fact.findings ? { findings: fact.findings } : {}),
            ...(fact.findingsMeta ? { findingsMeta: fact.findingsMeta } : {}),
          })
        : ''
    let reservation: NativeMemoryReservation
    try {
      reservation = this.archiveMemory.reserve(
        4096 +
          text.length * 10 +
          Buffer.byteLength(text, 'utf8') * 2 +
          extraPayload.length * 4 +
          Buffer.byteLength(extraPayload, 'utf8') * 2,
      )
    } catch (error: unknown) {
      this.markAborted(error)
      return
    }
    this.archivePendingValue += 1
    const task = (this.archiveTailValue ?? Promise.resolve())
      .then(applyQueued)
      .catch((error: unknown) => {
        this.handleArchiveError(error)
      })
      .finally(() => {
        reservation.release()
        this.archivePendingValue -= 1
        if (this.archiveTailValue === task) this.archiveTailValue = undefined
      })
    this.archiveTailValue = task
  }

  /**
   * 2) Terminal-first receipt admission: persists compact terminal metadata BEFORE flushing
   * buffered bodies or committing optional workflow metadata, and latches the completed
   * live receipt idempotently once.
   */
  admitTerminalReceipt(evidence: NativeProbeResult): void {
    const metadata: NativeProbeResult =
      evidence.kind === 'ended'
        ? {
            kind: evidence.kind,
            identity: evidence.identity,
            source: evidence.source,
            outcome: evidence.outcome,
            ...(evidence.planUnavailable || evidence.output?.planUnavailable
              ? { planUnavailable: true as const }
              : {}),
          }
        : evidence

    this.emitPublished(this.host.recordNativeEvidence(metadata), false)

    if (evidence.kind !== 'ended') return
    this.host.markInjectedCutoffs(
      evidence.outcome === 'interrupted' ? { onlyIfAccepted: true } : undefined,
    )

    this.flush()
    if (this.outputFailureValue) {
      if (!this.host.ownsCurrentControl()) {
        this.emitFailureEndingOnce()
      }
      return
    }

    if (
      evidence.output?.plan ||
      evidence.output?.retainedPlan ||
      evidence.output?.reviewResult ||
      evidence.output?.reviewVerdict
    ) {
      this.emitPublished(this.host.recordNativeEvidence(evidence), false)
    }

    if (
      !this.completedReceiptValue &&
      evidence.source === 'live_terminal' &&
      evidence.outcome === 'completed' &&
      evidence.output?.completeness === 'complete' &&
      evidence.identity.nativeTurnId &&
      evidence.identity.executorId
    ) {
      this.completedReceiptValue = {
        nativeTurnId: evidence.identity.nativeTurnId,
        source: evidence.source,
        executorId: evidence.identity.executorId,
      }
    }
  }

  /**
   * 3) Quarantines ONLY the body lane (keeping exact native control callbacks live),
   * discards buffered deltas, aborts pending archive streaming, and publishes output failure.
   */
  markAborted(error: unknown): AgentExecutionError {
    const failure = this.outputFailureValue ?? classifyAgentError(error)
    this.outputFailureValue = failure
    this.archiveController.abort()
    this.foregroundBuffer.discard()
    this.archiveBufferValue?.discard()
    if (!this.failureRecorded) {
      let patch: ConversationPatch | undefined
      try {
        patch = this.host.recordOutputFailure(failure)
        this.failureRecorded = true
      } catch (recordError: unknown) {
        if (this.failureRecordingErrorValue === undefined) {
          this.failureRecordingErrorValue = recordError
        }
      }
      if (patch) {
        try {
          this.emitPublished(patch, false)
        } catch {
          // Subscriber throw must not corrupt durability state of an already-committed failure record.
        }
      }
    }
    if (this.host.isRunEnded()) {
      this.emitFailureEndingOnce()
    }
    return failure
  }

  /**
   * Drains committed progress patches across BOTH foreground and archive buffers in strict
   * ascending `observation.sequence` order (optionally bounded to `< beforeSequence`).
   */
  publishPendingInOrder(beforeSequence?: number): void {
    if (this.drainingPendingPublished) return
    this.drainingPendingPublished = true
    try {
      while (true) {
        const fgSeq = this.foregroundBuffer.peekNextCommittedSequence()
        const archSeq = this.archiveBufferValue?.peekNextCommittedSequence()
        const fgEligible =
          fgSeq !== undefined && (beforeSequence === undefined || fgSeq < beforeSequence)
        const archEligible =
          archSeq !== undefined && (beforeSequence === undefined || archSeq < beforeSequence)
        if (!fgEligible && !archEligible) break
        if (fgEligible && (!archEligible || fgSeq <= archSeq)) {
          if (!this.foregroundBuffer.publishNextCommitted()) break
        } else if (archEligible && this.archiveBufferValue) {
          if (!this.archiveBufferValue.publishNextCommitted()) break
        }
      }
    } finally {
      this.drainingPendingPublished = false
    }
  }

  /**
   * Flushes buffered foreground deltas strictly before archive deltas at Steer, non-delta,
   * and terminal boundaries.
   */
  flush(): boolean {
    if (this.outputFailureValue) return false
    const fgOk = this.foregroundFrozenValue ? true : this.foregroundBuffer.flush()
    const archOk = this.archiveBufferValue ? this.archiveBufferValue.flush() : true
    if (!fgOk || !archOk) {
      this.markAborted(
        new AgentExecutionError(
          'protocol_error',
          'The current output could not be committed before its input boundary.',
          false,
        ),
      )
      return false
    }
    return true
  }

  /**
   * 4) Awaits any queued archive work until the archive tail empties.
   */
  async drain(): Promise<void> {
    while (this.archiveTailValue) {
      const current = this.archiveTailValue
      // oxlint-disable-next-line no-await-in-loop -- Archive tasks may chain onto archiveTail during drain.
      await current
    }
    if (this.failureRecordingErrorValue !== undefined) {
      throw this.failureRecordingErrorValue
    }
  }

  /**
   * 5) Finalizes both stream buffers in strict foreground-before-archive order.
   */
  dispose(): boolean {
    let ok = true
    if (!this.foregroundFrozenValue && !this.foregroundBuffer.dispose()) ok = false
    if (this.archiveBufferValue && !this.archiveBufferValue.dispose()) ok = false
    return ok && !this.outputFailureValue && this.failureRecordingErrorValue === undefined
  }

  private async admitForegroundEvent(
    event: NormalizedAgentEvent,
    foregroundSignal?: AbortSignal,
  ): Promise<void> {
    if (this.host.isDisposed()) return
    if (this.foregroundFrozenValue && this.isFrozenPostStopSuppressed(event.type)) return
    let fact: NormalizedAgentEvent
    try {
      fact = normalizedAgentEventSchema.parse(event)
    } catch (error: unknown) {
      if (
        event.type === 'text.delta' ||
        event.type === 'text.completed' ||
        event.type === 'reasoning.summary.delta' ||
        event.type === 'reasoning.summary.completed'
      ) {
        throw this.markAborted(error)
      }
      throw error
    }
    if (this.foregroundFrozenValue) {
      this.admitArchiveEventSync(fact)
      return
    }
    if (!this.host.ownsCurrentControl()) {
      this.admitArchiveEventSync(fact)
      return
    }
    this.host.observeNormalizedDelta(fact, false)
    if (this.outputFailureValue) throw this.outputFailureValue
    if (fact.type === 'session.title.updated' && this.reportedTitleValue) return

    if (fact.type === 'run.compaction') {
      return
    }
    if (fact.type === 'collaboration.plan') {
      this.foregroundBuffer.flush()
      this.host.recordWorkflowPlan(fact)
      return
    }
    if (fact.type === 'collaboration.review') {
      this.foregroundBuffer.flush()
      this.host.recordWorkflowReview({
        verdict: fact.verdict,
        ...(fact.questions ? { questions: fact.questions } : {}),
        ...(fact.findings ? { findings: fact.findings } : {}),
        ...(fact.findingsMeta ? { findingsMeta: fact.findingsMeta } : {}),
      })
      return
    }
    if (fact.type === 'peer.assistance.requested' && !this.host.peerAssistanceAllowed) {
      return
    }
    if (fact.type === 'text.delta' || fact.type === 'reasoning.summary.delta') {
      this.foregroundBuffer.push(fact)
      return
    }
    if (fact.type === 'run.steps.updated') {
      if (this.outputFailureValue) throw this.outputFailureValue
      const patch = this.host.applyEvent(fact, false)
      this.emitPublished(patch, true)
      return
    }

    this.flush()
    if (this.outputFailureValue) throw this.outputFailureValue

    if (
      fact.type === 'text.completed' &&
      Buffer.byteLength(fact.text, 'utf8') > CONVERSATION_MARKDOWN_BYTES
    ) {
      const combinedSignal = foregroundSignal
        ? AbortSignal.any([foregroundSignal, this.archiveController.signal])
        : this.archiveController.signal
      try {
        const patch = await this.sealAnswer(fact, combinedSignal, false)
        this.emitPublished(patch, false)
      } catch (error: unknown) {
        if (this.isExactForegroundStopAbort(error, foregroundSignal)) {
          // Hand off the already-admitted authoritative text.completed to independent archiveTail
          // so hidden archival persists it once without modifying the frozen visible prefix.
          this.admitArchiveEventSync(fact)
          return
        }
        throw this.markAborted(error)
      }
    } else {
      const appliedFact =
        fact.type === 'session.title.updated' && this.host.run.agentId === 'agy' && !fact.origin
          ? { ...fact, origin: 'turn_result' as const }
          : fact
      try {
        const patch = this.host.applyEvent(appliedFact, false)
        this.emitPublished(patch, false)
        if (appliedFact.type === 'session.started') {
          this.host.markInjectedCutoffs({ onlyIfAccepted: true })
        } else if (appliedFact.type === 'turn.started' || appliedFact.type === 'turn.completed') {
          this.host.markInjectedCutoffs()
        }
        if (appliedFact.type === 'session.title.updated' && appliedFact.origin === 'turn_result') {
          this.reportedTitleValue =
            patch.session.titleSource === 'agent' && patch.session.title === appliedFact.title
        }
      } catch (error: unknown) {
        // Failed optional metadata keeps the local title; the substantive Turn continues.
        if (appliedFact.type === 'session.title.updated' && appliedFact.origin === 'turn_result') {
          return
        }
        if (fact.type === 'text.completed' || fact.type === 'reasoning.summary.completed') {
          throw this.markAborted(error)
        }
        throw error
      }
    }

    if (fact.type === 'session.title.updated' && this.host.run.agentId === 'codex') {
      this.host.onCodexTitleUpdated?.()
    }
    if (fact.type === 'session.started' || fact.type === 'session.title.updated') {
      this.host.onSessionStartedOrTitleUpdated?.()
    }
  }

  private emitFailureEndingOnce(): void {
    if (this.failureEndingSettled || !this.outputFailureValue) return
    let patch: ConversationPatch | undefined
    try {
      patch = this.host.settleKnownNativeEnding(this.outputFailureValue)
      this.failureEndingSettled = true
    } catch (settleError: unknown) {
      if (this.failureRecordingErrorValue === undefined) {
        this.failureRecordingErrorValue = settleError
      }
    }
    if (patch) {
      try {
        this.emitPublished(patch, false)
      } catch {
        // Subscriber throw must not mask a committed failure ending.
      }
    }
  }

  /**
   * Delegates publication to the session-wide ordered host lane (`ConversationRuntimeCore.publish`),
   * which drains all earlier committed patches across every Run buffer in the Session for both
   * `progress` and durable patches.
   */
  private emitPublished(patch: ConversationPatch, progress: boolean): void {
    this.host.publish(patch, progress)
  }

  private handleArchiveError(error: unknown): void {
    this.markAborted(error)
    recordDiagnostic({
      operation: 'native_check',
      phase: 'failed',
      level: 'warn',
      scope: 'run',
      sessionId: this.host.run.sessionId,
      runId: this.host.run.id,
      agentId: this.host.run.agentId,
      runtimeBoundary: 'archive',
      code: classifyAgentError(error).kind,
      runtimeErrorType:
        diagnosticEventSchema.shape.runtimeErrorType.safeParse(
          error instanceof Error ? error.name : 'other',
        ).data ?? 'other',
    })
    this.host.observeUncertainEffects()
  }
}
