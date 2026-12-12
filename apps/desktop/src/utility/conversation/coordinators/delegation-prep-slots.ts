import type { AgentRun, RuntimeAgentId } from '@pact/contracts'

import {
  decodeDelegationResumeFailure,
  isConfirmedUnstartedRunFields,
  MAX_PARALLEL_READ_ONLY_FANOUT,
} from '@pact/contracts'

import type { ConversationRuntimeCore } from '../conversation-runtime-core'

import { MAX_AGENT_OPERATIONS } from '../conversation-types'

interface PrepSlotEntry {
  readonly controller: AbortController
  readonly identity: string
  readonly fanoutBatchId?: string | null | undefined
  readonly turnWriteAccess?: 'read_only' | 'write' | undefined
  released: boolean
  timer?: ReturnType<typeof setTimeout> | undefined
}

export interface PrepSlotHandle {
  readonly signal: AbortSignal
  readonly setTimeoutMs: (timeoutMs: number) => void
  readonly release: () => void
}

export interface PrepSlotAdmissionHost {
  readonly globalOperationCount: () => number
  readonly activeExecutionsForSession: (sessionId: string) => ReadonlyArray<{
    readonly run: {
      readonly fanoutBatchId?: string | null | undefined
      readonly turnWriteAccess?: 'read_only' | 'write' | undefined
    }
  }>
}

/**
 * Unified synchronous global slot admission pool shared by delegation evaluation,
 * auto/manual specialist dispatch, silent Lead clarification, and Lead resumption.
 */
export class DelegationPrepSlotPool {
  private readonly preparingSlots = new Map<string, Set<PrepSlotEntry>>()

  constructor(
    private readonly host: PrepSlotAdmissionHost,
    private readonly timeoutReason: symbol,
  ) {}

  activeCount(): number {
    let count = 0
    for (const slots of this.preparingSlots.values()) {
      count += slots.size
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

  sessionOperationCount(sessionId: string): number {
    return (
      this.host.activeExecutionsForSession(sessionId).length +
      (this.preparingSlots.get(sessionId)?.size ?? 0)
    )
  }

  canAdmit(
    sessionId: string,
    options?: {
      readonly fanoutBatchId?: string | null | undefined
      readonly turnWriteAccess?: 'read_only' | 'write' | undefined
    },
    availableOverride?: number,
  ): boolean {
    const available = availableOverride ?? MAX_AGENT_OPERATIONS - this.host.globalOperationCount()
    if (available <= 0) return false
    const activeExecs = this.host.activeExecutionsForSession(sessionId)
    const activePreps = this.preparingSlots.get(sessionId)
    const sessionOps = activeExecs.length + (activePreps?.size ?? 0)
    if (sessionOps > 0) {
      if (!options?.fanoutBatchId || options.turnWriteAccess !== 'read_only') return false
      if (sessionOps >= MAX_PARALLEL_READ_ONLY_FANOUT) return false
      if (available < 2) return false
      const execCompatible = activeExecs.every(
        (entry) =>
          entry.run.fanoutBatchId === options.fanoutBatchId &&
          entry.run.turnWriteAccess === 'read_only',
      )
      if (!execCompatible) return false
      if (activePreps) {
        for (const prep of activePreps) {
          if (
            prep.fanoutBatchId !== options.fanoutBatchId ||
            prep.turnWriteAccess !== 'read_only'
          ) {
            return false
          }
        }
      }
    }
    return true
  }

  tryAcquire(
    sessionId: string,
    timeoutMs: number,
    options?: {
      readonly identity?: string | undefined
      readonly fanoutBatchId?: string | null | undefined
      readonly turnWriteAccess?: 'read_only' | 'write' | undefined
    },
  ): PrepSlotHandle | undefined {
    if (!this.canAdmit(sessionId, options)) return undefined
    const controller = new AbortController()
    const entry: PrepSlotEntry = {
      controller,
      identity: options?.identity ?? `delegation:${sessionId}`,
      fanoutBatchId: options?.fanoutBatchId ?? null,
      turnWriteAccess: options?.turnWriteAccess,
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
      if (!current) return
      current.delete(entry)
      if (current.size === 0) this.preparingSlots.delete(sessionId)
    }
    setTimeoutMs(timeoutMs)
    return { signal: controller.signal, setTimeoutMs, release }
  }

  async withSlot<T>(
    sessionId: string,
    timeoutMs: number,
    options: {
      readonly identity?: string | undefined
      readonly fanoutBatchId?: string | null | undefined
      readonly turnWriteAccess?: 'read_only' | 'write' | undefined
      readonly inheritedSlot?: PrepSlotHandle | undefined
    },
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
    const available = Math.max(0, MAX_AGENT_OPERATIONS - this.host.globalOperationCount())
    const sessionActive = this.sessionOperationCount(sessionId)
    const roomInBatch = Math.max(0, MAX_PARALLEL_READ_ONLY_FANOUT - sessionActive)
    if (roomInBatch === 0 || available === 0) return 0
    const maxAdditional =
      sessionActive === 0 ? Math.max(1, available - 1) : Math.max(0, available - 1)
    return Math.min(roomInBatch, maxAdditional)
  }

  canStartParallelFanoutSlot(
    sessionId: string,
    fanoutBatchId: string | null | undefined,
    turnWriteAccess: 'read_only' | 'write',
  ): boolean {
    const active = this.host.activeExecutionsForSession(sessionId)
    if (active.length === 0) return true
    if (!fanoutBatchId || turnWriteAccess !== 'read_only') return false
    if (active.length >= MAX_PARALLEL_READ_ONLY_FANOUT) return false
    return active.every(
      (entry) =>
        entry.run.fanoutBatchId === fanoutBatchId && entry.run.turnWriteAccess === 'read_only',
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
): boolean {
  const siblings = core.conversations.listDelegationsForFanoutBatch(sessionId, fanoutBatchId)
  for (const sibling of siblings) {
    if (!sibling.specialistRunId) continue
    if (core.executor.isFinalizingWorkspaceChanges(sibling.specialistRunId)) return true
    const specialistRun = core.conversations.findRun(sibling.specialistRunId)
    if (!specialistRun || specialistRun.nativeEffectsState === 'unknown') continue
    if (specialistRun.nativeEffectsState === 'pending') return true
    const slotKey = core.adapterSlotKeyForRun(specialistRun)
    if (core.adapters.get(slotKey)?.adapter.hasActiveBackgroundWork?.(specialistRun.id)) {
      return true
    }
  }
  for (const [obsRunId, owner] of core.nativeObservations.entries()) {
    if (owner.sessionId !== sessionId) continue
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
      owner.adapter.hasActiveBackgroundWork?.(obsRunId)
    ) {
      return true
    }
  }
  return false
}

export function hasLiveAdapterBackgroundWorkInCore(
  core: ConversationRuntimeCore,
  sessionId: string,
  ignoreFanoutBatchId?: string | null,
): boolean {
  let ignorableFanoutSlotKeys: Set<string> | undefined
  if (ignoreFanoutBatchId) {
    const siblings = core.conversations.listDelegationsForFanoutBatch(
      sessionId,
      ignoreFanoutBatchId,
    )
    for (const sibling of siblings) {
      if (!sibling.specialistRunId) continue
      const specialistRun = core.conversations.findRun(sibling.specialistRunId)
      if (!specialistRun || specialistRun.nativeEffectsState === 'unknown') continue
      ignorableFanoutSlotKeys ??= new Set()
      ignorableFanoutSlotKeys.add(core.adapterSlotKeyForRun(specialistRun))
    }
    for (const active of core.activeExecutions.forSession(sessionId)) {
      if (active.run.fanoutBatchId !== ignoreFanoutBatchId) continue
      if (active.run.nativeEffectsState === 'unknown') continue
      ignorableFanoutSlotKeys ??= new Set()
      ignorableFanoutSlotKeys.add(core.adapterSlotKeyForRun(active.run))
    }
    for (const [obsRunId, owner] of core.nativeObservations.entries()) {
      if (owner.sessionId !== sessionId) continue
      const obsRun = core.conversations.findRun(obsRunId)
      if (
        !obsRun ||
        obsRun.fanoutBatchId !== ignoreFanoutBatchId ||
        obsRun.nativeEffectsState === 'unknown'
      ) {
        continue
      }
      ignorableFanoutSlotKeys ??= new Set()
      ignorableFanoutSlotKeys.add(core.adapterSlotKeyForRun(obsRun))
    }
  }
  for (const [key, entry] of core.adapters.entries()) {
    if (!key.startsWith(`${sessionId}:`)) continue
    if (ignorableFanoutSlotKeys?.has(key)) continue
    if (entry.adapter.hasActiveBackgroundWork?.()) return true
  }
  return false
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
    readonly unavailablePrefix?: string | undefined
  },
): Promise<
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'prep_error'; readonly reason: string }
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
      reason:
        input.prepSignal.reason === input.timeoutSymbol
          ? input.timeoutReason
          : error instanceof Error
            ? error.message
            : input.fallbackError,
    }
  }
  if (input.isPrepCancelled(input.prepSignal)) return { kind: 'cancelled' }
  if (input.prepSignal.aborted) return { kind: 'prep_error', reason: input.timeoutReason }
  if (!prepared.ok) {
    return {
      kind: 'prep_error',
      reason: `${input.unavailablePrefix ?? ''}${prepared.error.message}`,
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
  const hasLiveOrDispatchedResumeLead = siblings.some((sibling) => {
    if (typeof sibling.resumeLeadRunId !== 'string' || sibling.resumeLeadRunId.length === 0) {
      return false
    }
    const linkedRun = input.core.conversations.findRun(sibling.resumeLeadRunId)
    return !input.isUnstartedTerminal(linkedRun)
  })
  const pauseKey = input.retryResumeKey(input.sessionId, existingDelegation)
  if (input.activeRetryResumes.has(pauseKey) || hasLiveOrDispatchedResumeLead) {
    return 'idempotent_hit'
  }
  if (input.isBreakerAutoPaused(input.sessionId)) {
    const wasBreakerPause = siblings.some(
      (sibling) =>
        (sibling.status === 'completed' ||
          sibling.status === 'declined' ||
          sibling.status === 'failed') &&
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
    readonly resumeFailedAt?: string | null | undefined
    readonly resumeLeadRunId?: string | null | undefined
  },
>(siblings: readonly T[]): T | undefined {
  return siblings.find(
    (entry) =>
      (entry.status === 'completed' || entry.status === 'declined' || entry.status === 'failed') &&
      entry.resumeFailedAt !== null &&
      entry.resumeFailedAt !== undefined &&
      (entry.resumeLeadRunId === null || entry.resumeLeadRunId === undefined),
  )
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
