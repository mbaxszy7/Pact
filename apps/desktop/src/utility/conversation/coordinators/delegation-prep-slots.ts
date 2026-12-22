import type { AgentRun, RuntimeAgentId, RoleDelegationDeclineCode } from '@pact/contracts'

import {
  holdsFanoutBatch,
  decodeDelegationResumeFailure,
  isConfirmedUnstartedRunFields,
  isDelegationResult,
  canJoinFanout,
  fanoutParticipant,
  isOrdinaryLeadActor,
  isDelegatedReader,
  isWorkspaceWriter,
  synthesisParticipant,
  type ExecutionActor,
  type FanoutParticipant,
  MAX_DELEGATED_READ_ONLY_CONCURRENCY,
} from '@pact/contracts'

import type { ConversationRuntimeCore } from '../conversation-runtime-core'

import { admissionActor } from '../active-execution-registry'
import { type AdmissionClass } from '../conversation-types'

interface PrepSlotEntry {
  readonly lead: boolean
  readonly controller: AbortController
  readonly identity: string
  readonly delegationId?: string | undefined
  readonly fanoutBatchId?: string | null | undefined
  readonly turnWriteAccess?: 'read_only' | 'write' | undefined
  readonly admissionClass: AdmissionClass
  released: boolean
  timer?: ReturnType<typeof setTimeout> | undefined
}

export interface PrepSlotHandle {
  readonly signal: AbortSignal
  readonly setTimeoutMs: (timeoutMs: number) => void
  readonly release: () => void
}

export interface PrepSlotOptions {
  readonly synthesisFanoutBatchId?: string | null | undefined
  readonly identity?: string | undefined
  readonly delegationId?: string | undefined
  readonly fanoutBatchId?: string | null | undefined
  readonly turnWriteAccess?: 'read_only' | 'write' | undefined
  readonly admissionClass?: AdmissionClass | undefined
  readonly lead?: boolean
  readonly inheritedSlot?: PrepSlotHandle | undefined
}

export interface PrepSlotAdmissionHost {
  readonly availableSlots: (admissionClass: AdmissionClass, sessionId: string) => number
  readonly activeExecutionsForSession: (sessionId: string) => ReadonlyArray<{
    readonly run: ExecutionActor
    readonly synthesisFanoutBatchId?: string | undefined
    readonly stopRequested?: boolean | undefined
    readonly isSideChat?: boolean | undefined
    readonly abortController?: AbortController
  }>
  readonly onSlotReleased?: () => void
}

function preparingParticipant(options?: PrepSlotOptions): FanoutParticipant {
  if (!options?.fanoutBatchId || options.turnWriteAccess !== 'read_only')
    return { actor: 'exclusive' }
  return {
    fanoutBatchId: options.fanoutBatchId,
    actor: options.lead ? 'clarification' : 'specialist',
  }
}

export class DelegationPrepSlotPool {
  private readonly preparingSlots = new Map<string, Set<PrepSlotEntry>>()

  constructor(
    private readonly host: PrepSlotAdmissionHost,
    private readonly timeoutReason: symbol,
  ) {}

  activeCount(sessionId?: string): number {
    if (sessionId) return this.preparingSlots.get(sessionId)?.size ?? 0
    let count = 0
    for (const slots of this.preparingSlots.values()) {
      count += slots.size
    }
    return count
  }

  backgroundCount(): number {
    let count = 0
    for (const slots of this.preparingSlots.values()) {
      for (const slot of slots) {
        if (slot.admissionClass === 'background') count += 1
      }
    }
    return count
  }

  hasSession(sessionId: string): boolean {
    return this.preparingSlots.has(sessionId)
  }

  sessionKeys(): IterableIterator<string> {
    return this.preparingSlots.keys()
  }

  identitiesForSession(sessionId: string): string[] | undefined {
    const slots = this.preparingSlots.get(sessionId)
    if (!slots || slots.size === 0) return undefined
    return [...slots].map((slot) => slot.identity).toSorted()
  }

  abortAll(): void {
    for (const slots of this.preparingSlots.values()) {
      for (const slot of slots) {
        if (slot.timer) clearTimeout(slot.timer)
        slot.timer = undefined
        slot.released = true
        slot.controller.abort()
      }
    }
    this.preparingSlots.clear()
  }

  abortSession(sessionId: string, reason: symbol): void {
    const slots = this.preparingSlots.get(sessionId)
    if (!slots) return
    // Abort in-flight preparation signals immediately while keeping PrepSlotEntry counted
    // until each holder's `finally` exits so capacity cannot be oversubscribed mid-I/O.
    for (const slot of slots) {
      if (slot.timer) clearTimeout(slot.timer)
      slot.timer = undefined
      slot.controller.abort(reason)
    }
  }

  abortDelegation(sessionId: string, delegationId: string, reason: symbol): void {
    const slots = this.preparingSlots.get(sessionId)
    if (!slots) return
    for (const slot of slots) {
      if (slot.delegationId !== delegationId) continue
      if (slot.timer) clearTimeout(slot.timer)
      slot.timer = undefined
      slot.controller.abort(reason)
    }
  }

  private participants(
    sessionId: string,
    includePreparing: boolean,
    reader = false,
    writer = false,
    batchId?: string | null,
  ): FanoutParticipant[] {
    const active = this.host.activeExecutionsForSession(sessionId)
    const besideSynthesis =
      reader && batchId && active.some(({ run }) => run.runPurpose === 'delegation_synthesis')
    if (
      besideSynthesis &&
      active.some((entry) => !synthesisParticipant(admissionActor(entry), sessionId, batchId))
    )
      return [{ actor: 'exclusive' }]
    const participants = active
      .filter(({ run }) =>
        reader
          ? !isOrdinaryLeadActor(run) &&
            !isWorkspaceWriter(run) &&
            !(besideSynthesis && run.runPurpose === 'delegation_synthesis')
          : !writer || !isDelegatedReader(run),
      )
      .map(({ run }) => fanoutParticipant(run))
    if (includePreparing) {
      for (const slot of this.preparingSlots.get(sessionId) ?? [])
        participants.push(preparingParticipant(slot))
    }
    return participants
  }

  canAdmit(sessionId: string, options?: PrepSlotOptions, availableOverride?: number): boolean {
    const available = Math.min(
      availableOverride ?? Infinity,
      this.host.availableSlots(options?.admissionClass ?? 'background', sessionId),
    )
    const synthesisBatch = options?.synthesisFanoutBatchId
    if (options?.lead && synthesisBatch) {
      const active = this.host.activeExecutionsForSession(sessionId)
      return (
        available > 0 &&
        !this.hasSession(sessionId) &&
        active.length <= MAX_DELEGATED_READ_ONLY_CONCURRENCY &&
        active.every(
          (entry) =>
            synthesisParticipant(admissionActor(entry), sessionId, synthesisBatch) === 'reader',
        )
      )
    }
    return (
      available > 0 &&
      canJoinFanout(
        this.participants(
          sessionId,
          true,
          !options?.lead && options?.turnWriteAccess === 'read_only',
          !options?.lead && options?.turnWriteAccess === 'write',
          options?.fanoutBatchId,
        ),
        preparingParticipant(options),
      )
    )
  }

  tryAcquire(
    sessionId: string,
    timeoutMs: number,
    options?: PrepSlotOptions,
  ): PrepSlotHandle | undefined {
    if (!this.canAdmit(sessionId, options)) return undefined
    const admissionClass: AdmissionClass = options?.admissionClass ?? 'background'
    const controller = new AbortController()
    const entry: PrepSlotEntry = {
      lead: options?.lead === true,
      controller,
      identity: options?.identity ?? `delegation:${sessionId}`,
      ...(options?.delegationId ? { delegationId: options.delegationId } : {}),
      fanoutBatchId: options?.fanoutBatchId ?? null,
      turnWriteAccess: options?.turnWriteAccess,
      admissionClass,
      released: false,
    }
    let slots = this.preparingSlots.get(sessionId)
    if (!slots) {
      slots = new Set()
      this.preparingSlots.set(sessionId, slots)
    }
    slots.add(entry)
    const setTimeoutMs = (nextMs: number): void => {
      if (entry.released || controller.signal.aborted) return
      if (entry.timer) clearTimeout(entry.timer)
      entry.timer = setTimeout(() => controller.abort(this.timeoutReason), nextMs)
    }
    const release = (): void => {
      if (entry.released) return
      entry.released = true
      if (entry.timer) {
        clearTimeout(entry.timer)
        entry.timer = undefined
      }
      const current = this.preparingSlots.get(sessionId)
      if (current) {
        current.delete(entry)
        if (current.size === 0) this.preparingSlots.delete(sessionId)
      }
      this.host.onSlotReleased?.()
    }
    setTimeoutMs(timeoutMs)
    return { signal: controller.signal, setTimeoutMs, release }
  }

  async withSlot<T>(
    sessionId: string,
    timeoutMs: number,
    options: PrepSlotOptions,
    work: (signal: AbortSignal, releaseSlot: () => void) => Promise<T>,
  ): Promise<{ readonly admitted: true; readonly value: T } | { readonly admitted: false }> {
    if (options.inheritedSlot) {
      options.inheritedSlot.setTimeoutMs(timeoutMs)
      const value = await work(options.inheritedSlot.signal, options.inheritedSlot.release)
      return { admitted: true, value }
    }
    const slot = this.tryAcquire(sessionId, timeoutMs, options)
    if (!slot) return { admitted: false }
    try {
      const value = await work(slot.signal, slot.release)
      return { admitted: true, value }
    } finally {
      slot.release()
    }
  }

  dynamicFanoutSlotBudget(sessionId: string): number {
    const bgAvailable = this.host.availableSlots('background', sessionId)
    const sessionActive = this.participants(sessionId, true).filter(
      (entry) => entry.actor === 'specialist',
    ).length
    const roomInBatch = Math.max(0, MAX_DELEGATED_READ_ONLY_CONCURRENCY - sessionActive)
    return Math.min(roomInBatch, bgAvailable)
  }

  canStartParallelFanoutSlot(
    sessionId: string,
    fanoutBatchId: string | null | undefined,
    turnWriteAccess: 'read_only' | 'write',
  ): boolean {
    return canJoinFanout(
      this.participants(
        sessionId,
        false,
        turnWriteAccess === 'read_only',
        turnWriteAccess === 'write',
        fanoutBatchId,
      ),
      preparingParticipant({ fanoutBatchId, turnWriteAccess }),
    )
  }
}

/**
 * Bounded per-batch/per-delegation loop-breaker pause tracker (<= 64 entries) that preserves
 * exact pause signatures and compaction-resistant batch pause latches until explicit retry or stop.
 */
export class DelegationBreakerPauseTracker {
  private readonly snapshots = new Map<string, string>()
  private readonly pausedBatches = new Set<string>()

  clearAll(): void {
    this.snapshots.clear()
    this.pausedBatches.clear()
  }

  clearSession(sessionId: string): void {
    const prefix = `${sessionId}:`
    for (const key of this.snapshots.keys()) {
      if (key.startsWith(prefix)) this.snapshots.delete(key)
    }
    for (const key of this.pausedBatches) {
      if (key.startsWith(prefix)) this.pausedBatches.delete(key)
    }
  }

  captureSnapshot(pauseKey: string, signature: string | undefined): void {
    if (!signature || this.snapshots.has(pauseKey)) return
    if (this.snapshots.size >= 64) {
      const oldest = this.snapshots.keys().next().value
      if (oldest !== undefined) this.snapshots.delete(oldest)
    }
    this.snapshots.set(pauseKey, signature)
  }

  getSnapshot(pauseKey: string): string | undefined {
    return this.snapshots.get(pauseKey)
  }

  deleteSnapshot(pauseKey: string): void {
    this.snapshots.delete(pauseKey)
  }

  markBatchPaused(pauseKey: string): void {
    if (this.pausedBatches.has(pauseKey)) return
    if (this.pausedBatches.size >= 64) {
      const oldest = this.pausedBatches.values().next().value
      if (oldest !== undefined) this.pausedBatches.delete(oldest)
    }
    this.pausedBatches.add(pauseKey)
  }

  isBatchPaused(pauseKey: string): boolean {
    return this.pausedBatches.has(pauseKey)
  }

  deleteBatchPaused(pauseKey: string): void {
    this.pausedBatches.delete(pauseKey)
  }
}

export function hasOwnFanoutBatchDrainingInCore(
  core: ConversationRuntimeCore,
  sessionId: string,
  fanoutBatchId: string,
  activeReaderIds: readonly string[] = [],
): boolean {
  const siblings = core.conversations.listDelegationsForFanoutBatch(sessionId, fanoutBatchId)
  for (const sibling of siblings) {
    if (!sibling.specialistRunId || activeReaderIds.includes(sibling.specialistRunId)) continue
    if (core.executor.isFinalizingWorkspaceChanges(sibling.specialistRunId)) return true
    const specialistRun = core.conversations.findRun(sibling.specialistRunId)
    if (!specialistRun || specialistRun.nativeEffectsState === 'unknown') continue
    if (specialistRun.nativeEffectsState === 'pending') return true
    const slotKey = core.adapterSlotKeyForRun(specialistRun)
    if (
      core.adapters
        .get(slotKey)
        ?.adapter.hasActiveBackgroundWork?.(specialistRun.id, specialistRun.executorId)
    ) {
      return true
    }
  }
  for (const [obsRunId, owner] of core.nativeObservations.entries()) {
    if (owner.sessionId !== sessionId || activeReaderIds.includes(obsRunId)) continue
    const obsRun = core.conversations.findRun(obsRunId)
    if (
      !obsRun ||
      obsRun.fanoutBatchId !== fanoutBatchId ||
      obsRun.nativeEffectsState === 'unknown'
    ) {
      continue
    }
    if (
      obsRun.nativeEffectsState === 'pending' ||
      (owner.adapter.hasLiveBackgroundWork
        ? owner.adapter.hasLiveBackgroundWork(obsRunId, obsRun.executorId)
        : owner.adapter.hasActiveBackgroundWork?.(obsRunId, obsRun.executorId))
    ) {
      return true
    }
  }
  return false
}

export interface DelegationPreparationFailure {
  readonly kind: 'prep_error'
  readonly code: Extract<
    RoleDelegationDeclineCode,
    'prep_timeout' | 'role_cli_unavailable' | 'dispatch_failed' | 'handoff_failed'
  >
  readonly detail?: string | undefined
}

export async function prepareSessionForDelegationSlot(
  core: ConversationRuntimeCore,
  input: {
    readonly sessionId: string
    readonly agentId: RuntimeAgentId
    readonly prepSignal: AbortSignal
    readonly isPrepCancelled: (signal: AbortSignal) => boolean
    readonly timeoutSymbol: symbol
    readonly timeoutReason: string
    readonly fallbackError: string
  },
): Promise<
  | { readonly kind: 'cancelled' }
  | DelegationPreparationFailure
  | {
      readonly kind: 'ok'
      readonly value: Extract<
        Awaited<ReturnType<ConversationRuntimeCore['prepareSession']>>,
        { readonly ok: true }
      >['value']
    }
> {
  let prepared: Awaited<ReturnType<ConversationRuntimeCore['prepareSession']>>
  try {
    prepared = await core.prepareSession(input.sessionId, input.prepSignal, [input.agentId])
  } catch (error) {
    if (input.isPrepCancelled(input.prepSignal)) return { kind: 'cancelled' }
    return {
      kind: 'prep_error',
      code: input.prepSignal.reason === input.timeoutSymbol ? 'prep_timeout' : 'dispatch_failed',
      detail:
        input.prepSignal.reason === input.timeoutSymbol
          ? input.timeoutReason
          : error instanceof Error
            ? error.message
            : input.fallbackError,
    }
  }
  if (input.isPrepCancelled(input.prepSignal)) return { kind: 'cancelled' }
  if (input.prepSignal.aborted)
    return { kind: 'prep_error', code: 'prep_timeout', detail: input.timeoutReason }
  if (!prepared.ok) {
    return {
      kind: 'prep_error',
      code: prepared.error.code === 'TIMEOUT' ? 'prep_timeout' : 'role_cli_unavailable',
      detail: prepared.error.message,
    }
  }
  return { kind: 'ok', value: prepared.value }
}

export function evaluateRetryResumePreflight(input: {
  readonly core: ConversationRuntimeCore
  readonly sessionId: string
  readonly delegationId: string
  readonly activeRetryResumes: ReadonlySet<string>
  readonly breakerPauses: DelegationBreakerPauseTracker
  readonly isBreakerAutoPaused: (sessionId: string) => boolean
  readonly breakerPauseSignature: (sessionId: string) => string | undefined
  readonly retryResumeKey: (
    sessionId: string,
    delegation: { readonly id: string; readonly fanoutBatchId?: string | null | undefined },
  ) => string
  readonly isUnstartedTerminal: (run: AgentRun | undefined) => boolean
}): 'proceed' | 'idempotent_hit' | 'breaker_conflict' {
  const existingDelegation = input.core.conversations.getRoleDelegation(input.delegationId)
  if (!existingDelegation || existingDelegation.sessionId !== input.sessionId) return 'proceed'
  const siblings = existingDelegation.fanoutBatchId
    ? input.core.conversations.listDelegationsForFanoutBatch(
        input.sessionId,
        existingDelegation.fanoutBatchId,
      )
    : [existingDelegation]
  const linked = existingDelegation.resumeLeadRunId
  const hasLiveOrDispatchedResumeLead =
    linked && !input.isUnstartedTerminal(input.core.conversations.findRun(linked))
  const pauseKey = input.retryResumeKey(input.sessionId, existingDelegation)
  if (input.activeRetryResumes.has(input.delegationId) || hasLiveOrDispatchedResumeLead) {
    return 'idempotent_hit'
  }
  if (input.isBreakerAutoPaused(input.sessionId)) {
    const wasBreakerPause = siblings.some(
      (sibling) =>
        isDelegationResult(sibling) &&
        sibling.resumeFailedAt !== null &&
        sibling.resumeLeadRunId === null &&
        decodeDelegationResumeFailure(sibling.resumeFailureReason).code === 'loop_breaker_paused',
    )
    const recordedSig = input.breakerPauses.getSnapshot(pauseKey)
    const currentSig = input.breakerPauseSignature(input.sessionId)
    if (!wasBreakerPause || !recordedSig || !currentSig || recordedSig !== currentSig) {
      return 'breaker_conflict'
    }
  }
  return 'proceed'
}

export function isConfirmedUnstartedTerminalRun(
  run:
    | {
        readonly id: string
        readonly status: string
        readonly nativeTurnId?: string | null | undefined
        readonly nativeOutcome?: string | null | undefined
        readonly failureKind?: string | null | undefined
        readonly dispatchPhase?: string | null | undefined
        readonly nativeEffectsState?: string | null | undefined
        readonly nativeEffectsReason?: string | null | undefined
      }
    | undefined,
  hasCommittedUserStop: (runId: string) => boolean,
): boolean {
  if (!run) return false
  return isConfirmedUnstartedRunFields(run, true) && !hasCommittedUserStop(run.id)
}

export function isDelegationBatchBreakerPaused(
  breakerPauses: DelegationBreakerPauseTracker,
  sessionId: string,
  delegation: { readonly id: string; readonly fanoutBatchId?: string | null | undefined },
  isSessionBreakerPaused: (sessionId: string) => boolean,
  isPersistedBatchBreakerPaused?: () => boolean,
): boolean {
  if (isSessionBreakerPaused(sessionId)) return true
  const pauseKey = delegation.fanoutBatchId
    ? `${sessionId}:batch:${delegation.fanoutBatchId}`
    : `${sessionId}:delegation:${delegation.id}`
  if (breakerPauses.isBatchPaused(pauseKey)) return true
  if (isPersistedBatchBreakerPaused?.()) {
    breakerPauses.markBatchPaused(pauseKey)
    return true
  }
  return false
}

export function findHeldFanoutBatchSibling<
  T extends {
    readonly status: string
    readonly capability: string
    readonly resumeFailedAt?: string | null | undefined
    readonly resumeLeadRunId?: string | null | undefined
  },
>(siblings: readonly T[]): T | undefined {
  return siblings.find((entry) => isDelegationResult(entry) && holdsFanoutBatch(entry))
}

export type ReconciledReadOnlyAudit =
  | { readonly status: 'clean' }
  | {
      readonly status: 'modified'
      readonly diff: {
        readonly paths: readonly string[]
        readonly pathHashes: readonly string[]
        readonly totalCount: number
        readonly auditGapReason?: string | undefined
      }
    }
  | {
      readonly status: 'unavailable'
      readonly reason: string
      readonly stage: 'baseline' | 'final'
    }

export function reconcileReadOnlyRepoAuditOutcome(
  memAudit: ReconciledReadOnlyAudit | undefined,
  persisted: {
    readonly gitAuditRequired: boolean
    readonly hasAuditGap?: boolean | undefined
    readonly gitAuditResult?:
      | { readonly status: 'clean' }
      | {
          readonly status: 'modified'
          readonly paths: readonly string[]
          readonly pathHashes: readonly string[]
          readonly totalCount: number
          readonly auditGapReason?: string | undefined
        }
      | {
          readonly status: 'unavailable'
          readonly reason: string
          readonly stage: 'baseline' | 'final'
        }
      | undefined
  },
): ReconciledReadOnlyAudit | undefined {
  if (persisted.gitAuditResult?.status === 'modified') {
    const r = persisted.gitAuditResult
    const gapReason =
      r.auditGapReason ??
      (memAudit?.status === 'modified' ? memAudit.diff.auditGapReason : undefined)
    return {
      status: 'modified',
      diff: {
        paths: r.paths,
        pathHashes: r.pathHashes,
        totalCount: r.totalCount,
        ...(gapReason ? { auditGapReason: gapReason } : {}),
      },
    }
  }
  if (memAudit?.status === 'modified' || memAudit?.status === 'unavailable') return memAudit
  if (persisted.hasAuditGap) {
    if (persisted.gitAuditResult?.status === 'unavailable') {
      return {
        status: 'unavailable',
        reason: persisted.gitAuditResult.reason,
        stage: persisted.gitAuditResult.stage,
      }
    }
    return {
      status: 'unavailable',
      reason: 'audit_interrupted_before_completion',
      stage: 'final',
    }
  }
  if (memAudit) return memAudit
  if (persisted.gitAuditResult) {
    const r = persisted.gitAuditResult
    return r.status === 'unavailable'
      ? { status: 'unavailable', reason: r.reason, stage: r.stage }
      : { status: 'clean' }
  }
  if (persisted.gitAuditRequired) {
    return {
      status: 'unavailable',
      reason: 'audit_interrupted_before_completion',
      stage: 'final',
    }
  }
  return undefined
}
