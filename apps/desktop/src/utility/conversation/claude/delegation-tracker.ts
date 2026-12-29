import { createHash } from 'node:crypto'

import type { AgentRunInput } from '@pact/agent-runtime'

import {
  MAX_READ_ONLY_DELEGATIONS_PER_TURN,
  delegateRoleInputSchema,
  type DelegateRoleInput,
} from '@pact/contracts'

import { enqueueDelegationAndSettle } from '../conversation-types'

export function digestDelegateRoleInput(args: DelegateRoleInput): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        roleSlug: args.roleSlug,
        goal: args.goal,
        doneCriteria: args.doneCriteria,
        brief: args.brief ?? null,
        contextRefs: args.contextRefs ?? [],
        suggestedPaths: args.suggestedPaths ?? [],
        deliveryMode: args.deliveryMode ?? 'with_batch',
        resumeDelegationId: args.resumeDelegationId ?? null,
      }),
    )
    .digest('hex')
}

export type StageDelegationResult =
  | { readonly ok: true; readonly stageToken: string }
  | {
      readonly ok: false
      readonly reason: 'duplicate_resume' | 'write_conflict' | 'capacity' | 'metadata_budget'
    }

// Per-turn foreground delegations. Hook receipts and message results may arrive out of order.
export class ClaudeDelegationTracker {
  private readonly validatedDelegations: Array<{
    args: DelegateRoleInput
    inputDigest: string
    capability: 'read_only' | 'write'
    stagingToken: string
    bytes: number
    toolUseId?: string | undefined
    resumeNativeSessionId?: string | undefined
  }> = []
  private readonly delegationCommits = new Map<
    string,
    {
      readonly capability: 'read_only' | 'write'
      readonly resumeNativeSessionId?: string | undefined
      state: 'committing' | 'committed'
    }
  >()
  private stagedDelegationBytes = 0
  private readonly pendingDelegationCommits: Promise<void>[] = []

  private readonly admittedForegroundDelegationCalls = new Map<
    string,
    { readonly inputDigest?: string | undefined; state: 'admitted' | 'staged' | 'rejected' }
  >()
  private readonly trackedPreToolUseDigests = new Set<string>()
  private readonly unkeyedRejectedDelegations: Array<{
    readonly toolUseId?: string | undefined
    readonly inputDigest?: string | undefined
  }> = []
  private readonly settledDelegationToolIds = new Set<string>()
  private nextDelegationStageSeq = 0

  constructor(private readonly host: { readonly input: AgentRunInput }) {}

  private hasActiveWriteDelegation(): boolean {
    if (this.validatedDelegations.some((entry) => entry.capability === 'write')) return true
    for (const commit of this.delegationCommits.values()) {
      if (commit.capability === 'write') return true
    }
    return false
  }

  private hasActiveResumeThread(nativeSessionId: string): boolean {
    if (
      this.validatedDelegations.some((entry) => entry.resumeNativeSessionId === nativeSessionId)
    ) {
      return true
    }
    for (const commit of this.delegationCommits.values()) {
      if (commit.resumeNativeSessionId === nativeSessionId) return true
    }
    return false
  }

  private settleDelegationCommit(commitKey: string, outcome: 'committed' | 'rollback'): void {
    const entry = this.delegationCommits.get(commitKey)
    if (!entry) return
    if (outcome === 'committed') {
      entry.state = 'committed'
      return
    }
    if (entry.state === 'committing') this.delegationCommits.delete(commitKey)
  }

  isDelegationSlotTaken(capability: 'read_only' | 'write' = 'read_only'): boolean {
    const total = this.delegationCommits.size + this.validatedDelegations.length
    if (this.hasActiveWriteDelegation()) return true
    if (capability === 'write') return total > 0
    return total >= MAX_READ_ONLY_DELEGATIONS_PER_TURN
  }

  private markDelegationToolSettled(toolUseId?: string): void {
    if (!toolUseId) return
    this.admittedForegroundDelegationCalls.delete(toolUseId)
    if (this.settledDelegationToolIds.size >= 64) {
      const oldest = this.settledDelegationToolIds.values().next().value
      if (oldest !== undefined) this.settledDelegationToolIds.delete(oldest)
    }
    this.settledDelegationToolIds.add(toolUseId)
  }

  recordAdmittedForegroundDelegationCall(toolUseId: string, rawInput: unknown): void {
    if (
      this.admittedForegroundDelegationCalls.size >= 32 &&
      !this.admittedForegroundDelegationCalls.has(toolUseId)
    ) {
      const oldest = this.admittedForegroundDelegationCalls.keys().next().value
      if (oldest !== undefined) this.admittedForegroundDelegationCalls.delete(oldest)
    }
    const parsed = delegateRoleInputSchema.safeParse(rawInput)
    const digest = parsed.success ? digestDelegateRoleInput(parsed.data) : undefined
    if (digest) {
      if (this.trackedPreToolUseDigests.size >= 32 && !this.trackedPreToolUseDigests.has(digest)) {
        const oldest = this.trackedPreToolUseDigests.values().next().value
        if (oldest !== undefined) this.trackedPreToolUseDigests.delete(oldest)
      }
      this.trackedPreToolUseDigests.add(digest)
    }
    this.admittedForegroundDelegationCalls.set(toolUseId, {
      ...(digest ? { inputDigest: digest } : {}),
      state: 'admitted',
    })
  }

  hasPendingOrCommittedForegroundDelegations(): boolean {
    return this.validatedDelegations.length > 0 || this.delegationCommits.size > 0
  }

  stageValidatedDelegation(
    args: DelegateRoleInput,
    toolUseId?: string,
    capability: 'read_only' | 'write' = 'read_only',
    resumeNativeSessionId?: string,
  ): StageDelegationResult {
    const total = this.delegationCommits.size + this.validatedDelegations.length
    if (this.hasActiveWriteDelegation() || (capability === 'write' && total > 0)) {
      return { ok: false, reason: 'write_conflict' }
    }
    if (resumeNativeSessionId && this.hasActiveResumeThread(resumeNativeSessionId)) {
      return { ok: false, reason: 'duplicate_resume' }
    }
    if (capability === 'read_only' && total >= MAX_READ_ONLY_DELEGATIONS_PER_TURN) {
      return { ok: false, reason: 'capacity' }
    }
    const serialized = JSON.stringify(args)
    const resumeBytes = resumeNativeSessionId
      ? Math.max(Buffer.byteLength(resumeNativeSessionId, 'utf8'), resumeNativeSessionId.length * 2)
      : 0
    const entryBytes =
      Math.max(Buffer.byteLength(serialized, 'utf8'), serialized.length * 2) + resumeBytes + 128
    if (this.stagedDelegationBytes + entryBytes > 256 * 1024) {
      return { ok: false, reason: 'metadata_budget' }
    }
    const inputDigest = digestDelegateRoleInput(args)
    let resolvedToolUseId = toolUseId
    if (resolvedToolUseId) {
      this.admittedForegroundDelegationCalls.set(resolvedToolUseId, {
        inputDigest,
        state: 'staged',
      })
    } else {
      const matchingAdmittedIds: string[] = []
      for (const [id, entry] of this.admittedForegroundDelegationCalls.entries()) {
        if (entry.state === 'admitted' && entry.inputDigest === inputDigest) {
          matchingAdmittedIds.push(id)
        }
      }
      if (matchingAdmittedIds.length === 1) {
        resolvedToolUseId = matchingAdmittedIds[0]!
        this.admittedForegroundDelegationCalls.set(resolvedToolUseId, {
          inputDigest,
          state: 'staged',
        })
      }
    }
    this.nextDelegationStageSeq += 1
    const stagingToken = `stage:${this.nextDelegationStageSeq}`
    this.validatedDelegations.push({
      args,
      inputDigest,
      capability,
      stagingToken,
      bytes: entryBytes,
      ...(resolvedToolUseId ? { toolUseId: resolvedToolUseId } : {}),
      ...(resumeNativeSessionId ? { resumeNativeSessionId } : {}),
    })
    this.stagedDelegationBytes += entryBytes
    return { ok: true, stageToken: stagingToken }
  }

  recordRejectedDelegationCall(toolUseId?: string, args?: DelegateRoleInput): void {
    const inputDigest = args ? digestDelegateRoleInput(args) : undefined
    if (toolUseId) {
      if (
        this.admittedForegroundDelegationCalls.size >= 32 &&
        !this.admittedForegroundDelegationCalls.has(toolUseId)
      ) {
        const oldest = this.admittedForegroundDelegationCalls.keys().next().value
        if (oldest !== undefined) this.admittedForegroundDelegationCalls.delete(oldest)
      }
      this.admittedForegroundDelegationCalls.set(toolUseId, {
        ...(inputDigest ? { inputDigest } : {}),
        state: 'rejected',
      })
      return
    }
    if (inputDigest) {
      const matchingAdmittedIds: string[] = []
      for (const [id, entry] of this.admittedForegroundDelegationCalls.entries()) {
        if (entry.state === 'admitted' && entry.inputDigest === inputDigest) {
          matchingAdmittedIds.push(id)
        }
      }
      if (matchingAdmittedIds.length === 1) {
        this.admittedForegroundDelegationCalls.set(matchingAdmittedIds[0]!, {
          inputDigest,
          state: 'rejected',
        })
        return
      }
    }
    if (this.unkeyedRejectedDelegations.length >= 32) {
      this.unkeyedRejectedDelegations.shift()
    }
    this.unkeyedRejectedDelegations.push(inputDigest ? { inputDigest } : {})
  }

  private consumeRejectedOrSettledDelegationCall(
    toolUseId: string | undefined,
    inputDigest: string | undefined,
    fallbackDigest?: string,
  ): {
    readonly status: 'duplicate' | 'retired_rejected' | 'normal' | 'deferred_unmatched'
    readonly effectiveDigest?: string | undefined
  } {
    if (toolUseId && this.settledDelegationToolIds.has(toolUseId)) {
      return { status: 'duplicate' }
    }
    const candidateDigests = [
      ...new Set(
        [inputDigest, fallbackDigest].filter(
          (digest): digest is string => typeof digest === 'string' && digest.length > 0,
        ),
      ),
    ]
    let effectiveDigest = candidateDigests[0]
    if (toolUseId) {
      const admitted = this.admittedForegroundDelegationCalls.get(toolUseId)
      effectiveDigest ??= admitted?.inputDigest
      if (admitted?.state === 'rejected') {
        this.markDelegationToolSettled(toolUseId)
        return { status: 'retired_rejected', effectiveDigest }
      }
      if (admitted?.state === 'staged') {
        this.markDelegationToolSettled(toolUseId)
        return { status: 'normal', effectiveDigest }
      }
    }
    for (const digest of candidateDigests) {
      const rejectedIdx = this.unkeyedRejectedDelegations.findIndex(
        (entry) => entry.inputDigest === digest,
      )
      if (rejectedIdx >= 0) {
        this.unkeyedRejectedDelegations.splice(rejectedIdx, 1)
        this.markDelegationToolSettled(toolUseId)
        return { status: 'retired_rejected', effectiveDigest: digest }
      }
    }
    // If `PreToolUse.updatedInput` rewrote args A -> B and an early error `tool_result` arrives
    // carrying only original message digest A while an unbound staged delegation exists under B,
    // keep `toolUseId` unsettled so the real `PostToolUseFailure` (carrying final input B) can
    // still match and release B's exclusive write slot cleanly.
    if (
      toolUseId &&
      fallbackDigest === undefined &&
      candidateDigests.length > 0 &&
      !this.admittedForegroundDelegationCalls.has(toolUseId) &&
      !this.validatedDelegations.some(
        (entry) =>
          entry.toolUseId === toolUseId ||
          (!entry.toolUseId && candidateDigests.includes(entry.inputDigest)),
      ) &&
      this.validatedDelegations.some((entry) => !entry.toolUseId)
    ) {
      return { status: 'deferred_unmatched', effectiveDigest }
    }
    this.markDelegationToolSettled(toolUseId)
    return { status: 'normal', effectiveDigest }
  }

  private reconcileUnboundDigestGroup(inputDigest: string): boolean {
    // Pigeonhole digest-group settlement for unkeyed calls: release any excess unbound staged
    // slots that can no longer be backed by remaining unsettled admitted/staged calls of the same
    // digest, recalculating write-slot occupancy via `removeValidatedDelegationAt`.
    let liveAdmittedForDigest = 0
    for (const entry of this.admittedForegroundDelegationCalls.values()) {
      if (
        entry.inputDigest === inputDigest &&
        (entry.state === 'admitted' || entry.state === 'staged')
      ) {
        liveAdmittedForDigest += 1
      }
    }
    let boundStagedForDigest = 0
    const unboundIndices: number[] = []
    for (let i = 0; i < this.validatedDelegations.length; i += 1) {
      const entry = this.validatedDelegations[i]!
      if (entry.inputDigest !== inputDigest) continue
      if (entry.toolUseId) boundStagedForDigest += 1
      else unboundIndices.push(i)
    }
    const remainingUnboundCandidates = Math.max(0, liveAdmittedForDigest - boundStagedForDigest)
    const excessUnbound = unboundIndices.length - remainingUnboundCandidates
    if (excessUnbound > 0) {
      for (let k = excessUnbound - 1; k >= 0; k -= 1) {
        this.removeValidatedDelegationAt(unboundIndices[k]!)
      }
      return true
    }
    return unboundIndices.length > 0 || boundStagedForDigest > 0 || liveAdmittedForDigest > 0
  }

  /**
   * Unified failure/error settlement for both Hook (`PostToolUse` error / `PostToolUseFailure`)
   * and message projection (`tool_result` error). Checks rejected/already-settled call tracking
   * first, reconciles unbound digest-group pigeonhole counts whenever a rejected candidate retires,
   * and refuses to speculatively evict an unkeyed accepted slot while a same-digest sibling lives.
   */
  handleDelegationCallFailure(
    toolUseId?: string,
    inputDigest?: string,
    fallbackDigest?: string,
  ): void {
    const consumed = this.consumeRejectedOrSettledDelegationCall(
      toolUseId,
      inputDigest,
      fallbackDigest,
    )
    if (consumed.status === 'duplicate' || consumed.status === 'deferred_unmatched') {
      return
    }
    const candidateDigests = [
      ...new Set(
        [consumed.effectiveDigest, inputDigest, fallbackDigest].filter(
          (digest): digest is string => typeof digest === 'string' && digest.length > 0,
        ),
      ),
    ]
    if (consumed.status === 'retired_rejected') {
      for (const digest of candidateDigests) {
        if (this.trackedPreToolUseDigests.has(digest)) {
          this.reconcileUnboundDigestGroup(digest)
        }
      }
      return
    }
    if (toolUseId) {
      const exactIdx = this.validatedDelegations.findIndex((entry) => entry.toolUseId === toolUseId)
      if (exactIdx >= 0) {
        this.removeValidatedDelegationAt(exactIdx)
        return
      }
    }
    for (const digest of candidateDigests) {
      if (this.reconcileUnboundDigestGroup(digest)) {
        return
      }
    }
    for (const digest of candidateDigests) {
      const before = this.validatedDelegations.length
      this.releaseValidatedDelegation(toolUseId, digest)
      if (this.validatedDelegations.length < before) return
    }
    if (candidateDigests.length === 0) {
      this.releaseValidatedDelegation(toolUseId, undefined)
    }
  }

  private removeValidatedDelegationAt(index: number): void {
    if (index < 0 || index >= this.validatedDelegations.length) return
    const [removed] = this.validatedDelegations.splice(index, 1)
    if (removed) {
      this.stagedDelegationBytes = Math.max(0, this.stagedDelegationBytes - removed.bytes)
    }
  }

  releaseValidatedDelegation(toolUseId?: string, inputDigest?: string): void {
    if (this.validatedDelegations.length === 0) return
    let index = -1
    if (toolUseId) {
      index = this.validatedDelegations.findIndex((entry) => entry.toolUseId === toolUseId)
      if (index < 0 && inputDigest) {
        const matches = this.validatedDelegations
          .map((entry, idx) => (!entry.toolUseId && entry.inputDigest === inputDigest ? idx : -1))
          .filter((idx) => idx >= 0)
        if (matches.length === 1) {
          index = matches[0]!
        }
      }
    } else if (inputDigest) {
      const matches = this.validatedDelegations
        .map((entry, idx) => (!entry.toolUseId && entry.inputDigest === inputDigest ? idx : -1))
        .filter((idx) => idx >= 0)
      if (matches.length === 1) {
        index = matches[0]!
      }
    }
    if (index >= 0) {
      this.removeValidatedDelegationAt(index)
    }
  }

  bindReceipt(id: string, stagingToken: string | undefined, hookDigest: string | undefined) {
    const matchingStaged =
      (stagingToken
        ? this.validatedDelegations.find((entry) => entry.stagingToken === stagingToken)
        : undefined) ??
      this.validatedDelegations.find((entry) => entry.toolUseId === id) ??
      (hookDigest
        ? this.validatedDelegations.find(
            (entry) => !entry.toolUseId && entry.inputDigest === hookDigest,
          )
        : undefined)
    if (matchingStaged && !matchingStaged.toolUseId) {
      matchingStaged.toolUseId = id
    }
    return matchingStaged && { args: matchingStaged.args, inputDigest: matchingStaged.inputDigest }
  }

  commitDelegationIfValidated(
    toolUseId: string,
    summary: {
      readonly roleSlug: string
      readonly goal: string
      readonly doneCriteria: string
      readonly inputDigest?: string | undefined
    },
    _confirmedByHook: boolean,
  ): void {
    // Pass 1: exact `toolUseId` match across ALL staged entries first so out-of-order completions
    // can never steal an earlier unbound sibling's entry.
    let index = this.validatedDelegations.findIndex((entry) => entry.toolUseId === toolUseId)
    // Pass 2: only when no exact `toolUseId` exists, match an unbound entry by full canonical
    // input digest (including brief/contextRefs/suggestedPaths).
    this.markDelegationToolSettled(toolUseId)
    if (index < 0 && summary.inputDigest) {
      index = this.validatedDelegations.findIndex(
        (entry) => !entry.toolUseId && entry.inputDigest === summary.inputDigest,
      )
    }
    // Single-call legacy fallback only when unambiguous and no full digest was available.
    if (
      index < 0 &&
      !summary.inputDigest &&
      this.validatedDelegations.length === 1 &&
      !this.validatedDelegations[0]!.toolUseId &&
      this.validatedDelegations[0]!.args.roleSlug === summary.roleSlug &&
      this.validatedDelegations[0]!.args.goal === summary.goal &&
      this.validatedDelegations[0]!.args.doneCriteria === summary.doneCriteria
    ) {
      index = 0
    }
    if (index < 0) return
    const staged = this.validatedDelegations[index]!
    const enqueue = this.host.input.host?.workflow?.enqueueDelegation
    if (typeof enqueue !== 'function') return
    this.validatedDelegations.splice(index, 1)
    this.stagedDelegationBytes = Math.max(0, this.stagedDelegationBytes - staged.bytes)
    const commitKey = staged.stagingToken
    this.delegationCommits.set(commitKey, {
      capability: staged.capability,
      ...(staged.resumeNativeSessionId
        ? { resumeNativeSessionId: staged.resumeNativeSessionId }
        : {}),
      state: 'committing',
    })
    const pending = enqueueDelegationAndSettle({
      agentId: 'claude',
      sessionId: this.host.input.sessionId,
      runId: this.host.input.runId,
      nativeCallId: `claude:${toolUseId.slice(0, 200)}`,
      args: staged.args,
      enqueue,
      hasEnqueued: this.host.input.host?.workflow?.hasEnqueuedDelegation,
      settle: (outcome) => this.settleDelegationCommit(commitKey, outcome),
    })
    this.pendingDelegationCommits.push(pending)
  }

  async flushPendingDelegationCommits(): Promise<void> {
    if (this.pendingDelegationCommits.length === 0) return
    await Promise.allSettled(this.pendingDelegationCommits.splice(0))
  }

  dispose(): void {
    this.validatedDelegations.length = 0
    this.stagedDelegationBytes = 0
    this.delegationCommits.clear()
    this.pendingDelegationCommits.length = 0
    this.admittedForegroundDelegationCalls.clear()
    this.trackedPreToolUseDigests.clear()
    this.unkeyedRejectedDelegations.length = 0
    this.settledDelegationToolIds.clear()
  }
}
