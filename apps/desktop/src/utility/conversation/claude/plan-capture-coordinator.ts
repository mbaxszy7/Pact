import type { HookCallbackMatcher, HookEvent } from '@anthropic-ai/claude-agent-sdk'

import { createHash } from 'node:crypto'
import { resolve as resolvePath } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import type {
  CollaborationInputObservation,
  CollaborationRetainedPlan,
  CollaborationTask,
  CollaborationTurnAuthorization,
  DelegateRoleInput,
} from '@pact/contracts'
import type { DiagnosticEvent } from '@pact/contracts/diagnostics'

import { resolveReadOnlyModeFlags, type AgentRunInput } from '@pact/agent-runtime'
import { LEAD_ROLE_ID, isTaskTool } from '@pact/contracts'
import {
  COLLABORATION_PLAN_CHUNK_BYTES,
  COLLABORATION_PUBLISHED_PLAN_MAX_BYTES,
  MAX_READ_ONLY_DELEGATIONS_PER_TURN,
  PACT_MCP_SERVER_NAMES,
  collaborationInputOutcomeAllowed,
  collaborationPlanRetentionInputSchema,
  collaborationPublishPlanInputSchema,
  collaborationReviewObservationSchema,
  delegateRoleInputSchema,
  isPactSkillWriteTool,
  isPactSkillReadTool,
} from '@pact/contracts'

import type { NativePermissionWait } from '../native-permission-wait'
import type { NativeWorkingMemory, NativeMemoryReservation } from '../native-working-memory'
import type {
  ClaudeAdapterRuntime,
  ClaudeRecordableEvidence,
  PlanCaptureFailure,
  PlanCaptureFailureCode,
  PlanSubmissionRejection,
} from './types'

import { recordDiagnostic } from '../../../diagnostics/utility-log'
import {
  classifyAgentError,
  NativeCapacityError,
  AgentExecutionError,
} from '../agent-execution-error'
import {
  ClaudeNativePlan,
  ClaudePlanPublication,
  claudePlanInputFingerprint,
  claudePlanSubmissionFingerprint,
} from '../claude-native-plan'
import { trailPortFor } from '../code-trail-mcp'
import { mergeWorkflowInput, readWorkflowReview } from '../collaboration-answer'
import {
  collaborationToolAllowed,
  isClaudeReadOnlyTool,
  isClaudeRoleReadOnlyDisallowedTool,
  validateReadOnlyClaudeAgentInput,
} from '../collaboration-prompt'
import { enqueueDelegationAndSettle } from '../conversation-types'
import { workspaceRelativePath } from '../native-file-changes'
import {
  isDelegatedSkillTurn,
  hasPactSkillWriteTools,
  hasPactSkillTools,
} from '../pact-skills/skill-mcp'
import { normalizeSessionControlArgs, parseCodeTrailAdmission } from './admitted-tool-arguments'
import { denyUnmanagedWorktree, isRequestUuid } from './permissions-and-settings'

export interface ClaudePlanCaptureHost {
  readonly runtime: ClaudeAdapterRuntime
  readonly input: AgentRunInput
  readonly resolvedSessionId: string
  readonly workflow: CollaborationTask | undefined
  readonly authorization: CollaborationTurnAuthorization | undefined
  readonly nativePlanning: boolean
  readonly nativeRetention: boolean
  readonly nativeOpenPlanPublish: boolean
  readonly nativeReview: boolean
  readonly nativeInputResult: boolean
  readonly readOnlyStage: boolean
  readonly strictFrozenReadOnly?: boolean | undefined
  readonly roleReadOnly?: boolean | undefined
  readonly effectiveReadOnly: boolean
  readonly allowLeadInteractiveQuestions: boolean
  readonly allowReadOnlySubagents: boolean
  readonly allowHookOnFailureBlock?: (() => boolean) | undefined
  readonly delegateRoleAllowed: boolean
  readonly sessionControlReadAllowed?: boolean | undefined
  readonly sessionControlReadParentAllowed?: boolean | undefined
  readonly sessionControlEnterWorktreeAllowed?: boolean | undefined
  readonly sessionControlExitWorktreeAllowed?: boolean | undefined
  readonly sessionControlCreateOrMessageAllowed?: boolean | undefined
  readonly sessionControlOrganizeAllowed?: boolean | undefined
  readonly sessionControlProposeLeadHandoffAllowed?: boolean | undefined
  readonly peerServerName: string
  readonly titleToolName: string
  readonly reviewToolName: string
  readonly inputResultToolName: string
  readonly retentionToolName: string
  readonly publishPlanToolName: string
  readonly delegateRoleToolName: string
  readonly queryMemory: NativeWorkingMemory
  readonly permissionWait: NativePermissionWait
  readonly signal: AbortSignal
  readonly observationSignal: AbortSignal
  readonly isTerminalOrReleased: () => boolean
  readonly isPostTerminalWakeDelegationAllowed?: (() => boolean) | undefined
  readonly onPostTerminalControlCallback?: (() => void) | undefined
  readonly getProjectionFailure: () => AgentExecutionError | undefined
  readonly setProjectionFailure: (failure: AgentExecutionError) => void
  readonly failProjection: (error: unknown, deferForegroundFailure?: boolean) => void
  readonly recordEvidence?: ((fact: ClaudeRecordableEvidence) => void) | undefined
}

export interface ClaudeRetentionCallState {
  promptId?: string
  observed: boolean
  succeeded: boolean
  invalid: boolean
  preObserved: boolean
  postObserved: boolean
}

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

export type ClaudeWorkflowCallEntry =
  | { kind: 'review'; bytes: Buffer; confirmed: boolean; conflict: boolean }
  | { kind: 'input'; value: import('@pact/contracts').CollaborationInputObservation }
  | {
      kind: 'delegate_role'
      roleSlug: string
      goal: string
      doneCriteria: string
      inputDigest?: string | undefined
      confirmed: boolean
    }

function workflowCallEntryBytes(key: string, value: ClaudeWorkflowCallEntry): number {
  const keyBytes = Math.max(Buffer.byteLength(key, 'utf8'), key.length * 2)
  if (value.kind === 'review') {
    return value.bytes.byteLength + keyBytes
  }
  const encoded = JSON.stringify(value)
  return Buffer.byteLength(encoded) + encoded.length * 2 + keyBytes
}

export type StageDelegationResult =
  | { readonly ok: true; readonly stageToken: string }
  | {
      readonly ok: false
      readonly reason: 'duplicate_resume' | 'write_conflict' | 'capacity' | 'metadata_budget'
    }

/**
 * Deep module owning Claude native plan capture, plan retention authentication,
 * workflow review/input-result correlation, SDK PreToolUse/PostToolUse/PostToolUseFailure hooks,
 * and terminal full-root plan verification on query exit.
 */
export class ClaudePlanCaptureCoordinator {
  readonly planPublication = new ClaudePlanPublication()
  readonly openPlanPublish: {
    chunks: Buffer[]
    byteLength: number
    completedMarkdown?: string
    completedFinalToolUseId?: string
  } = { chunks: [], byteLength: 0 }
  readonly planExitIds = new Set<string>()
  readonly retentionCalls = new Map<string, ClaudeRetentionCallState>()
  readonly workflowCalls = new Map<string, ClaudeWorkflowCallEntry>()
  readonly planCalls = new Set<string>()

  private readonly planMemory: NativeMemoryReservation
  private readonly metadataMemory: NativeMemoryReservation
  private readonly planProofMemory: NativeMemoryReservation
  private readonly planDiagnosticKeys = new Set<string>()

  workflowProjectionFailed = false
  nativePlan: ClaudeNativePlan | undefined
  private planBindingTask: Promise<ClaudeNativePlan | undefined> | undefined
  private planBindingReads = 0
  retentionBlocked = false
  terminalPlanIntent:
    | {
        id: string
        promptId: string
        inputFingerprint: string
        permissionMatched: boolean
        invalid: boolean
      }
    | undefined
  planCaptureFailure: PlanCaptureFailure | undefined
  reviewResult: import('@pact/contracts').CollaborationReviewObservation | undefined
  reviewConflict = false
  inputResult: import('@pact/contracts').CollaborationInputObservation | undefined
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
  private readonly validatedInputResults = new Map<string, CollaborationInputObservation>()
  private readonly admittedSessionControlCalls = new Map<
    string,
    { readonly toolName: string; readonly normalizedInput: unknown }
  >()
  private readonly admittedWakeDelegationCalls = new Map<string, string>()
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
  private readonly stagedOpenPlanChunks: Array<{
    readonly toolUseId?: string | undefined
    readonly offset: number
    readonly chunk: Buffer
    readonly final: boolean
    confirmed: boolean
  }> = []

  constructor(private readonly host: ClaudePlanCaptureHost) {
    this.planMemory = host.queryMemory.reserve(0)
    this.metadataMemory = host.queryMemory.reserve(0)
    this.planProofMemory = host.queryMemory.reserve(0)
  }

  initializeMetadataBudget(): void {
    this.metadataMemory.resize(
      this.host.nativePlanning ||
        this.host.nativeReview ||
        this.host.nativeInputResult ||
        this.host.nativeOpenPlanPublish ||
        this.host.delegateRoleAllowed
        ? 256 * 1024
        : 0,
    )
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

  private recordAdmittedForegroundDelegationCall(toolUseId: string, rawInput: unknown): void {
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

  recordValidatedDelegation(
    args: DelegateRoleInput,
    toolUseId?: string,
    capability: 'read_only' | 'write' = 'read_only',
    resumeNativeSessionId?: string,
  ): string | false {
    const result = this.stageValidatedDelegation(args, toolUseId, capability, resumeNativeSessionId)
    return result.ok ? result.stageToken : false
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

  clearPendingWakeDelegations(): void {
    this.admittedWakeDelegationCalls.clear()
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

  recordValidatedInputResult(outcome: CollaborationInputObservation, toolUseId?: string): void {
    if (!toolUseId) return
    if (this.validatedInputResults.size >= 64 && !this.validatedInputResults.has(toolUseId)) {
      return
    }
    this.validatedInputResults.set(toolUseId, outcome)
  }

  consumeValidatedInputResult(toolUseId: string): CollaborationInputObservation | undefined {
    const keyed = this.validatedInputResults.get(toolUseId)
    if (keyed) {
      this.validatedInputResults.delete(toolUseId)
      return keyed
    }
    return undefined
  }

  private recordAdmittedSessionControlCall(
    toolUseId: string,
    toolName: string,
    rawInput: unknown,
  ): boolean {
    if (
      this.admittedSessionControlCalls.size >= 64 &&
      !this.admittedSessionControlCalls.has(toolUseId)
    ) {
      // Refuse new admission at capacity rather than evicting a still-active call.
      return false
    }
    this.admittedSessionControlCalls.set(toolUseId, {
      toolName,
      normalizedInput: normalizeSessionControlArgs(toolName, rawInput),
    })
    return true
  }

  clearAdmittedSessionControlCalls(): void {
    this.admittedSessionControlCalls.clear()
  }

  private recordAdmittedWakeDelegationCall(toolUseId: string, args: DelegateRoleInput): boolean {
    if (
      this.admittedWakeDelegationCalls.size >= 16 &&
      !this.admittedWakeDelegationCalls.has(toolUseId)
    ) {
      return false
    }
    this.admittedWakeDelegationCalls.set(toolUseId, digestDelegateRoleInput(args))
    return true
  }

  consumeAdmittedWakeDelegationCall(
    toolUseId: string | undefined,
    args: DelegateRoleInput,
  ): string | undefined {
    const digest = digestDelegateRoleInput(args)
    if (toolUseId !== undefined) {
      const admittedDigest = this.admittedWakeDelegationCalls.get(toolUseId)
      if (!admittedDigest || admittedDigest !== digest) {
        return undefined
      }
      this.admittedWakeDelegationCalls.delete(toolUseId)
      return toolUseId
    }
    let matchedId: string | undefined
    for (const [id, entryDigest] of this.admittedWakeDelegationCalls) {
      if (entryDigest === digest) {
        if (matchedId !== undefined) return undefined
        matchedId = id
      }
    }
    if (matchedId !== undefined) {
      this.admittedWakeDelegationCalls.delete(matchedId)
    }
    return matchedId
  }

  consumeAdmittedSessionControlCall(
    toolUseId: string | undefined,
    toolName: string,
    rawInput: unknown,
  ): string | undefined {
    const normalized = normalizeSessionControlArgs(toolName, rawInput)
    if (toolUseId !== undefined) {
      const admitted = this.admittedSessionControlCalls.get(toolUseId)
      if (
        !admitted ||
        admitted.toolName !== toolName ||
        !isDeepStrictEqual(admitted.normalizedInput, normalized)
      ) {
        return undefined
      }
      this.admittedSessionControlCalls.delete(toolUseId)
      return toolUseId
    }
    // Without toolUseId, require a strictly unique active match to avoid cross-call attribution.
    let matchedId: string | undefined
    for (const [id, entry] of this.admittedSessionControlCalls) {
      if (entry.toolName === toolName && isDeepStrictEqual(entry.normalizedInput, normalized)) {
        if (matchedId !== undefined) return undefined
        matchedId = id
      }
    }
    if (matchedId !== undefined) {
      this.admittedSessionControlCalls.delete(matchedId)
    }
    return matchedId
  }

  discardValidatedInputResult(toolUseId: string): void {
    this.validatedInputResults.delete(toolUseId)
  }

  hasStagedOpenPlanChunks(): boolean {
    return this.stagedOpenPlanChunks.length > 0
  }

  stageOpenPlanChunk(
    raw: unknown,
    toolUseId?: string,
  ):
    | { readonly ok: true; readonly final: boolean; readonly byteLength: number }
    | { readonly ok: false; readonly error: string } {
    if (
      this.openPlanPublish.completedMarkdown !== undefined ||
      this.stagedOpenPlanChunks.some((entry) => entry.final)
    ) {
      return {
        ok: false,
        error: 'A published Plan has already been finalized in this root turn.',
      }
    }
    if (this.stagedOpenPlanChunks.length >= 64) {
      return { ok: false, error: 'Too many pending publish_plan chunks in flight.' }
    }
    const parsed = collaborationPublishPlanInputSchema.safeParse(raw)
    if (!parsed.success) {
      return {
        ok: false,
        error: parsed.error.issues[0]?.message ?? 'Invalid publish_plan arguments.',
      }
    }
    const stagedBytes = this.stagedOpenPlanChunks.reduce(
      (total, entry) => total + entry.chunk.byteLength,
      0,
    )
    const expectedOffset = this.openPlanPublish.byteLength + stagedBytes
    const offset = parsed.data.offset ?? expectedOffset
    if (offset !== expectedOffset) {
      return { ok: false, error: `Expected Plan byte offset ${expectedOffset}, got ${offset}.` }
    }
    const chunk = Buffer.from(parsed.data.text, 'utf8')
    const nextByteLength = expectedOffset + chunk.byteLength
    if (chunk.byteLength > COLLABORATION_PLAN_CHUNK_BYTES) {
      return { ok: false, error: 'Plan chunk exceeds 48 KiB.' }
    }
    if (nextByteLength > COLLABORATION_PUBLISHED_PLAN_MAX_BYTES) {
      return { ok: false, error: 'Published Plan exceeds the 2 MiB size limit.' }
    }
    const final = parsed.data.complete ?? true
    if (chunk.byteLength === 0 && !final) {
      return { ok: false, error: 'Non-final plan chunks must contain non-empty text.' }
    }
    if (final) {
      const candidateMarkdown = Buffer.concat([
        ...this.openPlanPublish.chunks,
        ...this.stagedOpenPlanChunks.map((entry) => entry.chunk),
        chunk,
      ]).toString('utf8')
      if (!candidateMarkdown.trim()) {
        return { ok: false, error: 'Provide non-empty plan text.' }
      }
    }
    this.stagedOpenPlanChunks.push({
      ...(toolUseId ? { toolUseId } : {}),
      offset,
      chunk,
      final,
      confirmed: false,
    })
    return { ok: true, final, byteLength: nextByteLength }
  }

  commitOpenPlanChunk(
    toolUseId: string,
  ): { readonly markdown: string; readonly finalToolUseId: string } | undefined {
    if (this.openPlanPublish.completedMarkdown !== undefined) return undefined
    let entry = this.stagedOpenPlanChunks.find((candidate) => candidate.toolUseId === toolUseId)
    if (!entry) {
      entry = this.stagedOpenPlanChunks.find(
        (candidate) => candidate.toolUseId === undefined && !candidate.confirmed,
      )
    }
    if (!entry) return undefined
    entry.confirmed = true
    while (this.stagedOpenPlanChunks.length > 0) {
      const head = this.stagedOpenPlanChunks[0]!
      if (!head.confirmed || head.offset !== this.openPlanPublish.byteLength) break
      this.stagedOpenPlanChunks.shift()
      this.openPlanPublish.chunks.push(head.chunk)
      this.openPlanPublish.byteLength += head.chunk.byteLength
      if (head.final) {
        const markdown = Buffer.concat(this.openPlanPublish.chunks).toString('utf8')
        if (!markdown.trim()) {
          this.openPlanPublish.chunks.pop()
          this.openPlanPublish.byteLength = head.offset
          return undefined
        }
        const finalToolUseId = head.toolUseId ?? toolUseId
        this.openPlanPublish.completedMarkdown = markdown
        this.openPlanPublish.completedFinalToolUseId = finalToolUseId
        this.openPlanPublish.chunks = []
        this.stagedOpenPlanChunks.length = 0
        return { markdown, finalToolUseId }
      }
    }
    return undefined
  }

  discardOpenPlanChunk(toolUseId: string): void {
    let index = this.stagedOpenPlanChunks.findIndex((entry) => entry.toolUseId === toolUseId)
    if (index === -1) {
      index = this.stagedOpenPlanChunks.findIndex((entry) => entry.toolUseId === undefined)
    }
    if (index === -1) return
    // Remove the failed chunk and invalidate any later staged chunks whose offsets depended on it.
    this.stagedOpenPlanChunks.splice(index)
  }

  confirmDelegationToolReceipt(hook: {
    tool_use_id: string
    tool_input: unknown
    tool_response?: unknown
  }): void {
    const id = hook.tool_use_id
    if (!id || id.length > 1024) return
    const parsedHookInput = delegateRoleInputSchema.safeParse(hook.tool_input)
    const hookDigest = parsedHookInput.success
      ? digestDelegateRoleInput(parsedHookInput.data)
      : undefined
    const response = hook.tool_response
    const isErrorResponse =
      response !== null &&
      response !== undefined &&
      typeof response === 'object' &&
      (Reflect.get(response, 'isError') === true || Reflect.get(response, 'is_error') === true)
    if (isErrorResponse) {
      this.workflowCalls.delete(id)
      this.handleDelegationCallFailure(id, hookDigest)
      return
    }
    const structured: unknown =
      response && typeof response === 'object' ? Reflect.get(response, 'structuredContent') : null
    const rawReceipt: unknown =
      structured && typeof structured === 'object'
        ? Reflect.get(structured, 'pactDelegation')
        : null
    const rawStagingToken =
      rawReceipt && typeof rawReceipt === 'object' ? Reflect.get(rawReceipt, 'stagingToken') : null
    const stagingToken =
      typeof rawStagingToken === 'string' && rawStagingToken ? rawStagingToken : undefined
    let confirmedSummary:
      | {
          readonly roleSlug: string
          readonly goal: string
          readonly doneCriteria: string
          readonly inputDigest?: string | undefined
        }
      | undefined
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
    if (rawReceipt !== null && rawReceipt !== undefined) {
      const receiptOk =
        typeof rawReceipt === 'object' &&
        Reflect.get(rawReceipt, 'ok') === true &&
        Reflect.get(rawReceipt, 'staged') === true
      if (!receiptOk) {
        this.workflowCalls.delete(id)
        this.handleDelegationCallFailure(id, hookDigest)
        return
      }
      const sourceArgs =
        matchingStaged?.args ??
        delegateRoleInputSchema.safeParse(Reflect.get(rawReceipt, 'args') ?? hook.tool_input).data
      if (!sourceArgs) {
        this.workflowCalls.delete(id)
        this.handleDelegationCallFailure(id, hookDigest)
        return
      }
      confirmedSummary = {
        roleSlug: sourceArgs.roleSlug,
        goal: sourceArgs.goal,
        doneCriteria: sourceArgs.doneCriteria,
        inputDigest: matchingStaged?.inputDigest ?? digestDelegateRoleInput(sourceArgs),
      }
    } else {
      // Claude SDK 0.3.319 may pass plain rendered content in PostToolUse without structuredContent.
      // Preserve handler-validated staging instead of discarding it when the call succeeded.
      if (!matchingStaged) {
        return
      }
      confirmedSummary = {
        roleSlug: matchingStaged.args.roleSlug,
        goal: matchingStaged.args.goal,
        doneCriteria: matchingStaged.args.doneCriteria,
        inputDigest: matchingStaged.inputDigest,
      }
    }
    if (!this.workflowCalls.has(id) && this.workflowCalls.size >= 64) {
      this.workflowProjectionFailed = true
      this.host.failProjection(
        new AgentExecutionError(
          'response_too_large',
          'Native delegation activity exceeded its bounded owner.',
          false,
        ),
      )
      return
    }
    try {
      this.rememberWorkflowCall(id, {
        kind: 'delegate_role',
        roleSlug: confirmedSummary.roleSlug,
        goal: confirmedSummary.goal,
        doneCriteria: confirmedSummary.doneCriteria,
        ...(confirmedSummary.inputDigest ? { inputDigest: confirmedSummary.inputDigest } : {}),
        confirmed: true,
      })
    } catch (error) {
      this.host.failProjection(error)
    }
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

  invalidateTerminalPlanIntent(): void {
    if (this.terminalPlanIntent) this.terminalPlanIntent.invalid = true
  }

  private retentionMetadataBytes(): number {
    return [...this.retentionCalls].reduce((total, [key, value]) => {
      const encoded = JSON.stringify(value)
      return (
        total +
        Buffer.byteLength(key) +
        key.length * 2 +
        Buffer.byteLength(encoded) +
        encoded.length * 2
      )
    }, 0)
  }

  retentionCall(id: string): ClaudeRetentionCallState {
    if (!id || id.length > 1024) {
      this.workflowProjectionFailed = true
      throw new Error('The native plan retention identity exceeds its bound.')
    }
    const existing = this.retentionCalls.get(id)
    if (existing) return existing
    if (
      this.retentionCalls.size >= 64 ||
      this.retentionMetadataBytes() + Buffer.byteLength(id) + id.length * 2 + 1024 > 64 * 1024
    ) {
      this.workflowProjectionFailed = true
      throw new AgentExecutionError(
        'response_too_large',
        'Native plan retention activity exceeded its bounded owner.',
        false,
      )
    }
    const entry: ClaudeRetentionCallState = {
      observed: false,
      succeeded: false,
      invalid: false,
      preObserved: false,
      postObserved: false,
    }
    this.retentionCalls.set(id, entry)
    return entry
  }

  logPlan(
    planStage: NonNullable<DiagnosticEvent['planStage']>,
    planReason: NonNullable<DiagnosticEvent['planReason']>,
    planCapture?: DiagnosticEvent['planCapture'],
  ): void {
    const key =
      planStage === 'capture'
        ? `${planStage}/${planReason}/${planCapture?.tool ?? ''}/${planCapture?.phase ?? ''}`
        : `${planStage}/${planReason}`
    if (this.planDiagnosticKeys.has(key) || this.planDiagnosticKeys.size >= 64) return
    this.planDiagnosticKeys.add(key)
    recordDiagnostic({
      operation: 'claude_plan',
      scope: 'run',
      phase: ['captured', 'submitted', 'retained'].includes(planReason) ? 'completed' : 'blocked',
      level: ['captured', 'submitted', 'retained'].includes(planReason) ? 'info' : 'warn',
      sessionId: this.host.input.sessionId,
      runId: this.host.input.runId,
      agentId: 'claude',
      planStage,
      planReason,
      ...(planCapture ? { planCapture } : {}),
    })
  }

  private rememberPlanFailure(
    code: PlanCaptureFailureCode,
    hook: { tool_use_id: string; tool_name: string },
    phase: PlanCaptureFailure['phase'],
  ): void {
    this.planCaptureFailure = {
      code,
      ...(typeof hook.tool_use_id === 'string' &&
      hook.tool_use_id.length > 0 &&
      hook.tool_use_id.length <= 1024
        ? { operationId: hook.tool_use_id }
        : {}),
      tool:
        hook.tool_name === 'Write' ? 'Write' : hook.tool_name === 'Edit' ? 'Edit' : 'ExitPlanMode',
      phase,
    }
    this.logPlan('capture', code, { code, tool: this.planCaptureFailure.tool, phase })
  }

  rejectPlanSubmission(reason: PlanSubmissionRejection['reason']): PlanSubmissionRejection {
    const latestCapture = this.planCaptureFailure
      ? {
          code: this.planCaptureFailure.code,
          tool: this.planCaptureFailure.tool,
          phase: this.planCaptureFailure.phase,
        }
      : undefined
    this.logPlan('submission', reason, latestCapture)
    return { reason, ...(latestCapture ? { latestCapture } : {}) }
  }

  rememberWorkflowCall(id: string, entry: ClaudeWorkflowCallEntry): void {
    let bytes = 0
    for (const [key, value] of this.workflowCalls) {
      if (key === id) continue
      bytes += workflowCallEntryBytes(key, value)
    }
    bytes += workflowCallEntryBytes(id, entry)
    if (bytes > 64 * 1024) {
      this.workflowProjectionFailed = true
      throw new AgentExecutionError(
        'response_too_large',
        'Pending question metadata exceeded its bounded owner.',
        false,
      )
    }
    this.workflowCalls.set(id, entry)
  }

  refreshCachedPlan(): void {
    const known = this.host.runtime.nativeEvidence.get(this.host.input.runId)
    if (known?.kind !== 'ended') return
    const { planUnavailable: _unavailable, ...terminal } = known
    this.host.runtime.nativeEvidence.set(this.host.input.runId, {
      ...terminal,
      ...(this.planPublication.unavailable ? { planUnavailable: true as const } : {}),
      ...(known.output ? { output: this.planPublication.project(known.output) } : {}),
    })
  }

  capturePlan(plan: { nativeId: string; text: string }): void {
    try {
      this.retentionBlocked = true
      this.planMemory.resize(4096 + Buffer.byteLength(plan.text) * 4 + plan.text.length * 2)
      this.host.input.host?.workflow?.recordPlan?.(plan)
      this.planPublication.publish(plan)
      this.refreshCachedPlan()
      this.logPlan('capture', 'captured')
      this.planCaptureFailure = undefined
    } catch (error) {
      this.planPublication.invalidate()
      this.refreshCachedPlan()
      this.workflowProjectionFailed = true
      this.host.failProjection(error)
    }
  }

  captureUnavailable(retentionOnly = false, pending = false): void {
    const invalidatesSubmittedPlan = Boolean(this.planPublication.plan)
    const notify = !this.planPublication.unavailable
    this.planPublication.invalidate(pending)
    this.refreshCachedPlan()
    if (notify) {
      try {
        this.host.input.host?.workflow?.recordPlanUnavailable?.()
      } catch (error) {
        if (!retentionOnly || invalidatesSubmittedPlan) {
          this.workflowProjectionFailed = true
          this.host.failProjection(error)
        }
      }
    }
  }

  blockRetention(): void {
    this.retentionBlocked = true
    for (const call of this.retentionCalls.values()) call.invalid = true
    if (this.retentionCalls.size || this.planPublication.retained) this.captureUnavailable(true)
  }

  invalidateRetentionForQuestion(): void {
    this.retentionBlocked = true
    for (const call of this.retentionCalls.values()) call.invalid = true
    if (this.retentionCalls.size || this.planPublication.retained) this.captureUnavailable(true)
  }

  captureReview(verdict: import('@pact/contracts').CollaborationReviewObservation): void {
    try {
      if (this.reviewConflict) {
        this.reviewResult = { verdict: 'incomplete' }
        this.host.input.host?.workflow?.recordReview?.(this.reviewResult)
        return
      }
      if (
        this.reviewResult !== undefined &&
        JSON.stringify(this.reviewResult) !== JSON.stringify(verdict)
      ) {
        this.reviewConflict = true
        this.reviewResult = { verdict: 'incomplete' }
        this.host.input.host?.workflow?.recordReview?.(this.reviewResult)
        return
      }
      this.reviewResult = verdict
      this.host.input.host?.workflow?.recordReview?.(this.reviewResult)
    } catch (error) {
      this.workflowProjectionFailed = true
      this.host.failProjection(error)
    }
  }

  captureReviewConflict(): void {
    try {
      this.reviewConflict = true
      this.reviewResult = { verdict: 'incomplete' }
      this.host.input.host?.workflow?.recordReview?.(this.reviewResult)
    } catch (error) {
      this.workflowProjectionFailed = true
      this.host.failProjection(error)
    }
  }

  /**
   * Aligns staged `submit_review` call state with the MCP handler's confirmed `pactReview`
   * observation on `PostToolUse` (protecting against `PreToolUse.updatedInput` mutations).
   */
  confirmReviewToolReceipt(hook: {
    tool_use_id: string
    tool_input: unknown
    tool_response?: unknown
  }): void {
    const id = hook.tool_use_id
    if (!id || id.length > 1024) return
    const response = hook.tool_response
    const isErrorResponse =
      response !== null &&
      response !== undefined &&
      typeof response === 'object' &&
      (Reflect.get(response, 'isError') === true || Reflect.get(response, 'is_error') === true)
    const structured: unknown =
      response && typeof response === 'object' ? Reflect.get(response, 'structuredContent') : null
    const rawReceipt: unknown =
      structured && typeof structured === 'object' ? Reflect.get(structured, 'pactReview') : null
    const parsedReceipt =
      !isErrorResponse && rawReceipt !== null && rawReceipt !== undefined
        ? collaborationReviewObservationSchema.safeParse(rawReceipt)
        : undefined
    const confirmed = isErrorResponse
      ? undefined
      : parsedReceipt?.success
        ? parsedReceipt.data
        : readWorkflowReview(hook.tool_input)
    if (!confirmed) {
      this.workflowCalls.delete(id)
      return
    }
    const prior = this.workflowCalls.get(id)
    if (!prior && this.workflowCalls.size >= 64) {
      this.workflowProjectionFailed = true
      this.host.failProjection(
        new AgentExecutionError(
          'response_too_large',
          'Native review submission activity exceeded its bounded owner.',
          false,
        ),
      )
      return
    }
    const nextEntry: ClaudeWorkflowCallEntry = {
      kind: 'review',
      bytes: Buffer.from(JSON.stringify(confirmed), 'utf8'),
      confirmed: true,
      conflict: prior?.kind === 'review' ? prior.conflict : prior !== undefined,
    }
    try {
      this.rememberWorkflowCall(id, nextEntry)
    } catch (error) {
      this.host.failProjection(error)
    }
  }

  captureInputResult(outcome: import('@pact/contracts').CollaborationInputObservation): void {
    if (
      !this.host.workflow ||
      !collaborationInputOutcomeAllowed(
        this.host.workflow,
        this.host.authorization,
        outcome.outcome,
      )
    )
      return
    try {
      this.inputResult = mergeWorkflowInput(this.inputResult, outcome)
      this.host.input.host?.workflow?.recordInputResult?.(outcome)
    } catch (error) {
      this.workflowProjectionFailed = true
      this.host.failProjection(error)
    }
  }

  private async nativePlanForHook(
    hook: {
      session_id: string
      prompt_id?: string
      agent_id?: string
      tool_use_id: string
      tool_name: string
      tool_input: unknown
    },
    failed: (code: PlanCaptureFailureCode) => void,
  ): Promise<ClaudeNativePlan | undefined> {
    if (
      this.host.signal.aborted ||
      hook.agent_id ||
      hook.session_id !== this.host.resolvedSessionId
    )
      return undefined
    if (!this.planBindingTask) {
      if (this.planBindingReads >= 64)
        throw new Error('Native plan binding reads exceeded the root budget.')
      this.planBindingReads++
      this.planBindingTask = (async () => {
        const source = await this.host.runtime.nativeForkFiles
          .readAnswer(
            {
              cwd: this.host.input.cwd,
              nativeSessionId: hook.session_id,
              nativeTurnId: this.host.input.runId,
              planHook: {
                id: hook.tool_use_id,
                inputFingerprint: claudePlanInputFingerprint(hook.tool_name, hook.tool_input),
              },
              planCheckpoint: this.host.input.host?.workflow?.getPlanCheckpoint?.(hook.session_id),
            },
            this.host.signal,
          )
          .catch((error: unknown) => {
            const code = error && typeof error === 'object' ? Reflect.get(error, 'code') : undefined
            failed(
              code === 'CLAUDE_PLAN_OPERATION_MISSING'
                ? 'history_operation_missing'
                : code === 'CLAUDE_PLAN_OPERATION_DUPLICATE'
                  ? 'history_operation_duplicate'
                  : 'history_lookup_failed',
            )
            throw error
          })
        if (!source.planBinding || !source.planState) {
          failed('history_binding_missing')
          throw new Error('The current native root has no authenticated plan attachment.')
        }
        this.planProofMemory.resize(256 * 1024)
        this.host.signal.throwIfAborted()
        this.nativePlan = ClaudeNativePlan.restore(source.planBinding, source.planState, (bytes) =>
          this.planMemory.resize(bytes),
        )
        return this.nativePlan
      })()
    }
    const reading = this.planBindingTask
    try {
      const artifact = await reading
      if (artifact && artifact.binding.promptId !== hook.prompt_id) failed('hook_prompt_mismatch')
      return artifact?.binding.promptId === hook.prompt_id ? artifact : undefined
    } catch (error) {
      if (this.planBindingTask === reading) this.planBindingTask = undefined
      throw error
    }
  }

  observeRetentionIntent(hook: {
    session_id: string
    prompt_id?: string
    agent_id?: string
    tool_use_id: string
    tool_input: unknown
  }): boolean {
    if (
      !this.host.nativeRetention ||
      this.host.isTerminalOrReleased() ||
      this.host.signal.aborted ||
      this.host.permissionWait.waiting ||
      hook.agent_id ||
      hook.session_id !== this.host.resolvedSessionId ||
      !hook.prompt_id ||
      !isRequestUuid(hook.prompt_id) ||
      !collaborationPlanRetentionInputSchema.safeParse(hook.tool_input).success
    )
      return false
    const call = this.retentionCall(hook.tool_use_id)
    if (call.promptId && call.promptId !== hook.prompt_id) call.invalid = true
    call.promptId ??= hook.prompt_id
    if (call.preObserved) call.invalid = true
    call.preObserved = true
    return !call.invalid && !this.retentionBlocked
  }

  authenticateRetention(hook: {
    session_id: string
    prompt_id?: string
    agent_id?: string
    tool_use_id: string
    tool_name: string
    tool_input: unknown
  }): void {
    const call = this.retentionCalls.get(hook.tool_use_id)
    if (!call) return
    if (
      hook.agent_id ||
      hook.session_id !== this.host.resolvedSessionId ||
      hook.tool_name !== this.host.retentionToolName ||
      !call.preObserved ||
      call.postObserved ||
      !call.promptId ||
      call.promptId !== hook.prompt_id ||
      !collaborationPlanRetentionInputSchema.safeParse(hook.tool_input).success
    ) {
      call.invalid = true
      return
    }
    // Hooks are observations only. The terminal Worker authenticates the persisted whole root.
    call.postObserved = true
  }

  async observePlanHook(
    hook: {
      session_id: string
      prompt_id?: string
      agent_id?: string
      tool_use_id: string
      tool_name: string
      tool_input: unknown
      tool_response?: unknown
    },
    phase: 'begin' | 'success' | 'failure',
  ): Promise<boolean> {
    let failureRecorded = false
    const failed = (code: PlanCaptureFailureCode): void => {
      failureRecorded = true
      this.rememberPlanFailure(code, hook, phase)
    }
    try {
      if (
        !hook.agent_id &&
        hook.session_id === this.host.resolvedSessionId &&
        ['Write', 'Edit'].includes(hook.tool_name) &&
        (!this.nativePlan ||
          (hook.tool_input &&
            typeof hook.tool_input === 'object' &&
            Reflect.get(hook.tool_input, 'file_path') === this.nativePlan.binding.path))
      )
        this.blockRetention()
      if (this.host.signal.aborted) {
        if (
          !hook.agent_id &&
          hook.session_id === this.host.resolvedSessionId &&
          this.nativePlan &&
          this.nativePlan.binding.promptId === hook.prompt_id &&
          hook.tool_input &&
          typeof hook.tool_input === 'object' &&
          Reflect.get(hook.tool_input, 'file_path') === this.nativePlan.binding.path
        ) {
          this.nativePlan.fail()
          this.captureUnavailable()
        }
        return false
      }
      if (
        !hook.prompt_id &&
        !hook.agent_id &&
        hook.session_id === this.host.resolvedSessionId &&
        !this.host.signal.aborted
      ) {
        this.nativePlan?.fail()
        this.captureUnavailable()
        failed('hook_prompt_missing')
        return false
      }
      if (phase === 'begin' && !hook.agent_id && hook.session_id === this.host.resolvedSessionId) {
        if (
          hook.tool_name === 'ExitPlanMode' &&
          hook.prompt_id &&
          isRequestUuid(hook.prompt_id) &&
          hook.tool_use_id &&
          hook.tool_use_id.length <= 1024
        ) {
          const inputFingerprint = claudePlanSubmissionFingerprint(hook.tool_input)
          if (!this.terminalPlanIntent) {
            this.planProofMemory.resize(256 * 1024)
            this.terminalPlanIntent = {
              id: hook.tool_use_id,
              promptId: hook.prompt_id,
              inputFingerprint,
              permissionMatched: false,
              invalid: false,
            }
          } else if (
            this.terminalPlanIntent.id !== hook.tool_use_id ||
            this.terminalPlanIntent.promptId !== hook.prompt_id ||
            this.terminalPlanIntent.inputFingerprint !== inputFingerprint
          )
            this.invalidateTerminalPlanIntent()
        } else this.invalidateTerminalPlanIntent()
      }
      const artifact = await this.nativePlanForHook(hook, failed)
      if (!artifact || this.host.signal.aborted) return false
      if (hook.tool_name === 'ExitPlanMode') {
        if (
          phase === 'begin' &&
          hook.tool_use_id &&
          hook.tool_use_id.length <= 1024 &&
          this.planExitIds.size < 64
        ) {
          artifact.noteSubmission(hook.tool_use_id, hook.tool_input)
          this.planExitIds.add(hook.tool_use_id)
        }
        if (artifact.unavailable) this.captureUnavailable()
        return false
      }
      if (!artifact.begin(hook.tool_name, hook.tool_use_id, hook.tool_input)) {
        if (artifact.unavailable) this.captureUnavailable()
        return false
      }
      if (phase === 'begin' && !artifact.isPending(hook.tool_use_id)) {
        if (artifact.unavailable) this.captureUnavailable()
        return false
      }
      if (phase === 'begin') {
        if (artifact.unavailable) {
          // Preserve unavailable until acknowledge verifies the recovery full Write,
          // while still authorizing the verified bound-plan Write in PreToolUse (F6-F5).
          this.captureUnavailable()
        } else {
          this.captureUnavailable(false, true)
        }
        return artifact.isPending(hook.tool_use_id)
      }
      if (phase === 'failure') artifact.reject(hook.tool_use_id)
      else if (phase === 'success')
        artifact.acknowledge(hook.tool_name, hook.tool_use_id, hook.tool_input, hook.tool_response)
      if (this.host.signal.aborted) return false
      if (artifact.unavailable) {
        this.captureUnavailable()
        return false
      }
      if (phase === 'success' && artifact.plan) {
        this.capturePlan(artifact.plan)
      }
      return false
    } catch (error) {
      if (this.host.signal.aborted) return false
      this.captureUnavailable()
      if (!failureRecorded) failed('plan_capture_failed')
      if (error instanceof NativeCapacityError) {
        this.workflowProjectionFailed = true
        this.host.failProjection(error)
      }
      return false
    }
  }

  async handlePlanSubmissionPermission(
    id: string,
    toolInput: unknown,
  ): Promise<'submitted' | 'retained' | PlanSubmissionRejection> {
    const intent = this.terminalPlanIntent
    if (intent) {
      try {
        if (
          intent.id !== id ||
          intent.inputFingerprint !== claudePlanSubmissionFingerprint(toolInput)
        )
          this.invalidateTerminalPlanIntent()
        else if (!this.host.signal.aborted && !intent.invalid) intent.permissionMatched = true
      } catch {
        this.invalidateTerminalPlanIntent()
      }
    }
    if (this.host.signal.aborted || intent?.invalid || !this.planExitIds.has(id)) {
      this.captureUnavailable()
      return this.rejectPlanSubmission(
        this.planCaptureFailure?.operationId === id &&
          this.planCaptureFailure.tool === 'ExitPlanMode'
          ? this.planCaptureFailure.code
          : 'submission_hook_unverified',
      )
    }
    const pending = this.nativePlan?.hasPendingOperations
    this.nativePlan?.finish()
    if (this.nativePlan?.plan) {
      this.capturePlan(this.nativePlan.plan)
      this.logPlan('submission', 'submitted')
      return 'submitted'
    }
    const retained = this.nativePlan?.retained(id),
      basis = this.host.authorization?.planReference?.document
    if (
      retained &&
      basis &&
      retained.sha256 === basis.sha256 &&
      retained.bytes === basis.bytes &&
      retained.chars === basis.chars
    ) {
      // Permission denial may acknowledge intent, but only root drain persists it.
      return 'retained'
    }
    this.captureUnavailable()
    return this.rejectPlanSubmission(
      pending
        ? 'plan_pending'
        : this.nativePlan?.unavailable
          ? 'plan_unavailable'
          : retained
            ? 'retained_basis_mismatch'
            : 'plan_missing',
    )
  }

  buildSdkHooks(): Partial<Record<HookEvent, HookCallbackMatcher[]>> {
    const {
      workflow,
      nativePlanning,
      nativeRetention,
      readOnlyStage,
      strictFrozenReadOnly: rawStrictFrozenReadOnly,
      roleReadOnly: rawRoleReadOnly,
      effectiveReadOnly,
      allowLeadInteractiveQuestions,
      allowReadOnlySubagents,
      delegateRoleAllowed,
      sessionControlReadAllowed,
      sessionControlReadParentAllowed,
      sessionControlCreateOrMessageAllowed,
      sessionControlOrganizeAllowed,
      sessionControlProposeLeadHandoffAllowed,
      peerServerName,
      retentionToolName,
      resolvedSessionId,
    } = this.host

    const { strictFrozenReadOnly, roleReadOnly } = resolveReadOnlyModeFlags({
      strictFrozenReadOnly: rawStrictFrozenReadOnly,
      roleReadOnly: rawRoleReadOnly,
      readOnly: effectiveReadOnly,
    })
    const codeTrail =
      peerServerName === PACT_MCP_SERVER_NAMES.lead ? trailPortFor(this.host.input) : undefined
    const enableBlockOnFailure =
      this.host.allowHookOnFailureBlock?.() !== false &&
      (effectiveReadOnly ||
        Boolean(codeTrail) ||
        Boolean(this.host.input.host?.taskControl) ||
        delegateRoleAllowed ||
        sessionControlReadAllowed ||
        sessionControlReadParentAllowed ||
        this.host.sessionControlEnterWorktreeAllowed ||
        this.host.sessionControlExitWorktreeAllowed ||
        sessionControlCreateOrMessageAllowed ||
        sessionControlOrganizeAllowed ||
        sessionControlProposeLeadHandoffAllowed)

    return {
      PreToolUse: [
        {
          ...(enableBlockOnFailure ? { onFailure: 'block' as const } : {}),
          hooks: [
            async (hook, _toolUseId, hookOptions) => {
              if (hook.hook_event_name !== 'PreToolUse') return {}
              if (this.host.input.runPurpose === 'incremental_triage')
                return {
                  hookSpecificOutput: {
                    hookEventName: 'PreToolUse',
                    permissionDecision: 'deny',
                    permissionDecisionReason: 'This check only classifies the frozen reports.',
                  },
                }
              if (
                !hook.agent_id &&
                hook.session_id === resolvedSessionId &&
                this.host.isTerminalOrReleased()
              ) {
                this.host.onPostTerminalControlCallback?.()
              }
              try {
                const denied = denyUnmanagedWorktree(hook.tool_name, hook.tool_input)
                if (denied) return denied
                // Invariant I5: strictly deny subagent or unauthorized delegate_role invocations even in full mode.
                const isDelegateRoleTool =
                  hook.tool_name === `mcp__${peerServerName}__delegate_role` ||
                  /^mcp__pact_[^_]+__delegate_role$/u.test(hook.tool_name)
                if (isDelegateRoleTool) {
                  if (Boolean(hook.agent_id) || !delegateRoleAllowed) {
                    return {
                      hookSpecificOutput: {
                        hookEventName: 'PreToolUse' as const,
                        permissionDecision: 'deny' as const,
                        permissionDecisionReason: hook.agent_id
                          ? 'Subagents are not permitted to invoke delegate_role.'
                          : 'delegate_role is not enabled for this turn.',
                      },
                    }
                  }
                  if (this.host.isTerminalOrReleased()) {
                    const toolUseId =
                      typeof hook.tool_use_id === 'string' && hook.tool_use_id.trim().length > 0
                        ? hook.tool_use_id.trim().slice(0, 200)
                        : undefined
                    if (
                      hook.tool_name !== `mcp__${peerServerName}__delegate_role` ||
                      this.host.isPostTerminalWakeDelegationAllowed?.() !== true ||
                      hook.session_id !== resolvedSessionId ||
                      this.host.signal.aborted ||
                      hookOptions.signal.aborted ||
                      !toolUseId
                    ) {
                      return {
                        hookSpecificOutput: {
                          hookEventName: 'PreToolUse' as const,
                          permissionDecision: 'deny' as const,
                          permissionDecisionReason:
                            'delegate_role is unavailable after the Lead turn has ended.',
                        },
                      }
                    }
                    const parsedWake = delegateRoleInputSchema.safeParse(hook.tool_input)
                    if (!parsedWake.success) {
                      return {
                        hookSpecificOutput: {
                          hookEventName: 'PreToolUse' as const,
                          permissionDecision: 'deny' as const,
                          permissionDecisionReason:
                            parsedWake.error.issues[0]?.message ??
                            'Invalid delegate_role arguments.',
                        },
                      }
                    }
                    if (!this.recordAdmittedWakeDelegationCall(toolUseId, parsedWake.data)) {
                      return {
                        hookSpecificOutput: {
                          hookEventName: 'PreToolUse' as const,
                          permissionDecision: 'deny' as const,
                          permissionDecisionReason:
                            'Too many concurrent wake delegate_role calls are active.',
                        },
                      }
                    }
                    return {}
                  }
                  const foregroundToolUseId =
                    typeof hook.tool_use_id === 'string' && hook.tool_use_id.trim().length > 0
                      ? hook.tool_use_id.trim().slice(0, 200)
                      : undefined
                  if (
                    foregroundToolUseId &&
                    hook.tool_name === `mcp__${peerServerName}__delegate_role` &&
                    hook.session_id === resolvedSessionId
                  ) {
                    this.recordAdmittedForegroundDelegationCall(
                      foregroundToolUseId,
                      hook.tool_input,
                    )
                  }
                }
                const sessionControlMatch =
                  /^mcp__(pact_[a-z0-9_]+)__(present_code_trail|list_active_tasks|list_task_results|read_task_result|cancel_task|list_pact_skills|read_pact_skill|check_pact_skill|save_pact_skill|delete_pact_skill|list_sessions|read_session|read_parent_session|read_pact_logs|list_terminals|read_terminal|enter_worktree|exit_worktree|create_session|send_session_message|organize_session|propose_lead_session_action)$/u.exec(
                    hook.tool_name,
                  )
                if (sessionControlMatch) {
                  const matchedServer = sessionControlMatch[1]!
                  const matchedTool = sessionControlMatch[2]!
                  const taskTool = isTaskTool(matchedTool)
                  const proposal = isPactSkillWriteTool(matchedTool)
                  const isWriteTool =
                    proposal ||
                    taskTool ||
                    matchedTool === 'enter_worktree' ||
                    matchedTool === 'exit_worktree' ||
                    matchedTool === 'create_session' ||
                    matchedTool === 'send_session_message' ||
                    matchedTool === 'organize_session'
                  const isProposeLeadHandoff = matchedTool === 'propose_lead_session_action'
                  const toolEnabled =
                    matchedTool === 'present_code_trail'
                      ? Boolean(codeTrail)
                      : proposal
                        ? !effectiveReadOnly &&
                          !this.host.input.isSideChat &&
                          !this.host.input.delegationId &&
                          (this.host.input.subagentDepth ?? 0) === 0 &&
                          (this.host.input.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID &&
                          hasPactSkillWriteTools(this.host.input.host?.sessionControl)
                        : taskTool
                          ? Boolean(
                              !workflow &&
                              !this.host.input.isSideChat &&
                              !this.host.input.delegationId &&
                              (this.host.input.subagentDepth ?? 0) === 0 &&
                              (this.host.input.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID &&
                              this.host.input.host?.taskControl,
                            )
                          : isPactSkillReadTool(matchedTool)
                            ? Boolean(
                                (sessionControlReadAllowed || sessionControlReadParentAllowed) &&
                                (!this.host.input.delegationId ||
                                  isDelegatedSkillTurn(
                                    matchedServer,
                                    this.host.input.host?.sessionControl,
                                    this.host.input,
                                  )) &&
                                hasPactSkillTools(this.host.input.host?.sessionControl),
                              )
                            : matchedTool === 'list_sessions' ||
                                matchedTool === 'read_session' ||
                                matchedTool === 'read_pact_logs' ||
                                matchedTool === 'list_terminals' ||
                                matchedTool === 'read_terminal'
                              ? Boolean(
                                  sessionControlReadAllowed &&
                                  !this.host.input.host?.sessionControl?.skillsOnly,
                                )
                              : matchedTool === 'read_parent_session'
                                ? Boolean(sessionControlReadParentAllowed)
                                : isProposeLeadHandoff
                                  ? Boolean(sessionControlProposeLeadHandoffAllowed)
                                  : matchedTool === 'organize_session'
                                    ? Boolean(sessionControlOrganizeAllowed)
                                    : matchedTool === 'enter_worktree'
                                      ? Boolean(this.host.sessionControlEnterWorktreeAllowed)
                                      : matchedTool === 'exit_worktree'
                                        ? Boolean(this.host.sessionControlExitWorktreeAllowed)
                                        : Boolean(sessionControlCreateOrMessageAllowed)
                  const tierMatches = isWriteTool
                    ? peerServerName === PACT_MCP_SERVER_NAMES.lead &&
                      matchedServer === PACT_MCP_SERVER_NAMES.lead
                    : isProposeLeadHandoff
                      ? peerServerName === PACT_MCP_SERVER_NAMES.specialistDirect &&
                        matchedServer === PACT_MCP_SERVER_NAMES.specialistDirect
                      : matchedServer === peerServerName
                  const toolUseId =
                    typeof hook.tool_use_id === 'string' && hook.tool_use_id.trim().length > 0
                      ? hook.tool_use_id.trim().slice(0, 200)
                      : undefined
                  if (
                    Boolean(hook.agent_id) ||
                    ((taskTool || proposal || matchedTool === 'present_code_trail') &&
                      (typeof hook.tool_use_id !== 'string' || hook.tool_use_id.length > 200)) ||
                    !toolEnabled ||
                    !tierMatches ||
                    hook.session_id !== resolvedSessionId ||
                    this.host.signal.aborted ||
                    hookOptions.signal.aborted ||
                    this.host.isTerminalOrReleased() ||
                    !toolUseId
                  ) {
                    return {
                      hookSpecificOutput: {
                        hookEventName: 'PreToolUse' as const,
                        permissionDecision: 'deny' as const,
                        permissionDecisionReason: hook.agent_id
                          ? 'Subagents are not permitted to invoke Pact session control tools.'
                          : 'This Pact session control tool is not enabled for this turn.',
                      },
                    }
                  }
                  let admittedInput: unknown = hook.tool_input
                  if (matchedTool === 'present_code_trail') {
                    const parsed = parseCodeTrailAdmission(hook.tool_input)
                    if (!parsed.success) return parsed.denial
                    admittedInput = parsed.data
                  }
                  if (
                    !this.recordAdmittedSessionControlCall(toolUseId, matchedTool, admittedInput)
                  ) {
                    return {
                      hookSpecificOutput: {
                        hookEventName: 'PreToolUse' as const,
                        permissionDecision: 'deny' as const,
                        permissionDecisionReason:
                          'Too many concurrent Pact session control calls are active in this turn.',
                      },
                    }
                  }
                  if (taskTool || proposal) return {}
                }
                if (!workflow) {
                  if (!effectiveReadOnly) return {}
                  if (hook.agent_id) {
                    if (isClaudeReadOnlyTool(hook.tool_name)) return {}
                    return {
                      hookSpecificOutput: {
                        hookEventName: 'PreToolUse' as const,
                        permissionDecision: 'deny' as const,
                        permissionDecisionReason:
                          'Read-only subagents may only use built-in read-only inspection tools (Read, Grep, Glob, LS, WebSearch, WebFetch) and cannot spawn nested subagents or invoke Pact/MCP tools.',
                      },
                    }
                  }
                  if (allowReadOnlySubagents && hook.tool_name === 'Agent') {
                    if (
                      this.host.signal.aborted ||
                      hookOptions.signal.aborted ||
                      this.host.isTerminalOrReleased() ||
                      hook.session_id !== resolvedSessionId
                    ) {
                      return {
                        hookSpecificOutput: {
                          hookEventName: 'PreToolUse' as const,
                          permissionDecision: 'deny' as const,
                          permissionDecisionReason:
                            'Cannot spawn read-only subagents after the active root turn has stopped or ended.',
                        },
                      }
                    }
                    const validation = validateReadOnlyClaudeAgentInput(hook.tool_input)
                    if (validation.ok) {
                      return {
                        hookSpecificOutput: {
                          hookEventName: 'PreToolUse' as const,
                          permissionDecision: 'allow' as const,
                          updatedInput: validation.normalizedInput,
                        },
                      }
                    }
                    return {
                      hookSpecificOutput: {
                        hookEventName: 'PreToolUse' as const,
                        permissionDecision: 'deny' as const,
                        permissionDecisionReason: validation.reason,
                      },
                    }
                  }
                  if (roleReadOnly) {
                    if (
                      isClaudeRoleReadOnlyDisallowedTool(hook.tool_name) ||
                      hook.tool_name === 'Agent' ||
                      hook.tool_name === 'Task'
                    ) {
                      return {
                        hookSpecificOutput: {
                          hookEventName: 'PreToolUse' as const,
                          permissionDecision: 'deny' as const,
                          permissionDecisionReason:
                            'Direct repository file-edit tools are disabled for this read-only role.',
                        },
                      }
                    }
                    return {}
                  }
                  const allowed =
                    !['Agent', 'Task', 'EnterPlanMode', 'ExitPlanMode'].includes(hook.tool_name) &&
                    collaborationToolAllowed(hook.tool_name, peerServerName, {
                      allowCodeTrail: Boolean(codeTrail) && !hook.agent_id,
                      allowDelegateRole: delegateRoleAllowed,
                      allowWorkflowInteraction: allowLeadInteractiveQuestions,
                      allowSessionControlRead: Boolean(sessionControlReadAllowed) && !hook.agent_id,
                      allowSessionControlReadParent:
                        Boolean(sessionControlReadParentAllowed) && !hook.agent_id,
                      allowSessionControlCreateOrMessage:
                        Boolean(sessionControlCreateOrMessageAllowed) && !hook.agent_id,
                      allowSessionControlOrganize:
                        Boolean(sessionControlOrganizeAllowed) && !hook.agent_id,
                      allowSessionControlProposeLeadHandoff:
                        Boolean(sessionControlProposeLeadHandoffAllowed) && !hook.agent_id,
                    })
                  if (allowed) return {}
                  return {
                    hookSpecificOutput: {
                      hookEventName: 'PreToolUse' as const,
                      permissionDecision: 'deny' as const,
                      permissionDecisionReason:
                        'This turn is physically read-only. Only read-only inspection and authorized Pact tools are permitted.',
                    },
                  }
                }
                if (hook.agent_id && (readOnlyStage || effectiveReadOnly)) {
                  return {
                    hookSpecificOutput: {
                      hookEventName: 'PreToolUse' as const,
                      permissionDecision: 'deny' as const,
                      permissionDecisionReason:
                        'Subagent tool execution is not permitted during this read-only workflow stage.',
                    },
                  }
                }
                if (nativePlanning && hook.tool_name === 'AskUserQuestion') {
                  this.invalidateTerminalPlanIntent()
                  if (!hook.agent_id && hook.session_id === resolvedSessionId)
                    this.invalidateRetentionForQuestion()
                }
                if (hook.tool_name === retentionToolName) {
                  const allowed = this.observeRetentionIntent(hook)
                  return allowed
                    ? {}
                    : {
                        hookSpecificOutput: {
                          hookEventName: 'PreToolUse' as const,
                          permissionDecision: 'deny' as const,
                          permissionDecisionReason:
                            'This root cannot retain an unchanged frozen plan.',
                        },
                      }
                }
                let verifiedPlanWrite = false
                let deferredPlanWriteFlush = false
                if (nativePlanning && ['Write', 'Edit', 'ExitPlanMode'].includes(hook.tool_name)) {
                  try {
                    verifiedPlanWrite = await this.observePlanHook(hook, 'begin')
                  } catch {
                    return {
                      hookSpecificOutput: {
                        hookEventName: 'PreToolUse' as const,
                        permissionDecision: 'deny' as const,
                        permissionDecisionReason:
                          'Plan write verification failed; denying unverified write.',
                      },
                    }
                  }
                  // Real Claude CLI can fire PreToolUse before flushing the in-flight Write/Edit
                  // tool_use entry into its .jsonl transcript (history_operation_missing). When
                  // the target matches an authenticated plan binding (or no binding exists yet),
                  // let native permissionMode:'plan' + canUseTool(readOnly) enforce plan-file-only
                  // writes and capture the flushed operation in PostToolUse.
                  const targetFilePath =
                    hook.tool_input && typeof hook.tool_input === 'object'
                      ? Reflect.get(hook.tool_input, 'file_path')
                      : undefined
                  const targetOutsideWorkspace =
                    typeof targetFilePath === 'string' &&
                    workspaceRelativePath(
                      resolvePath(this.host.input.cwd, targetFilePath),
                      this.host.input.cwd,
                    ) === undefined
                  const matchesKnownBindingOrUnbound =
                    typeof targetFilePath === 'string' &&
                    targetOutsideWorkspace &&
                    (!this.nativePlan || this.nativePlan.binding.path === targetFilePath)
                  deferredPlanWriteFlush =
                    !verifiedPlanWrite &&
                    (hook.tool_name === 'Write' || hook.tool_name === 'Edit') &&
                    !hook.agent_id &&
                    hook.session_id === resolvedSessionId &&
                    matchesKnownBindingOrUnbound &&
                    this.planCaptureFailure?.operationId === hook.tool_use_id &&
                    this.planCaptureFailure.tool === hook.tool_name &&
                    this.planCaptureFailure.phase === 'begin' &&
                    (this.planCaptureFailure.code === 'history_operation_missing' ||
                      this.planCaptureFailure.code === 'history_lookup_failed' ||
                      this.planCaptureFailure.code === 'history_binding_missing')
                }
                if (nativePlanning && hook.tool_name === 'ExitPlanMode')
                  return {
                    hookSpecificOutput: {
                      hookEventName: 'PreToolUse' as const,
                      permissionDecision: 'ask' as const,
                    },
                  }
                const allowed =
                  !['Agent', 'Task', 'EnterPlanMode', 'ExitPlanMode'].includes(hook.tool_name) &&
                  (roleReadOnly
                    ? !isClaudeRoleReadOnlyDisallowedTool(hook.tool_name)
                    : !(readOnlyStage || strictFrozenReadOnly) ||
                      (nativePlanning &&
                        (hook.tool_name === 'Write' || hook.tool_name === 'Edit') &&
                        (verifiedPlanWrite || deferredPlanWriteFlush)) ||
                      collaborationToolAllowed(hook.tool_name, peerServerName, {
                        allowCodeTrail: Boolean(codeTrail) && !hook.agent_id,
                        allowDelegateRole: delegateRoleAllowed,
                        allowWorkflowInteraction: allowLeadInteractiveQuestions,
                        allowSessionControlRead:
                          Boolean(sessionControlReadAllowed) && !hook.agent_id,
                        allowSessionControlReadParent:
                          Boolean(sessionControlReadParentAllowed) && !hook.agent_id,
                        allowSessionControlCreateOrMessage:
                          Boolean(sessionControlCreateOrMessageAllowed) && !hook.agent_id,
                        allowSessionControlOrganize:
                          Boolean(sessionControlOrganizeAllowed) && !hook.agent_id,
                        allowSessionControlProposeLeadHandoff:
                          Boolean(sessionControlProposeLeadHandoffAllowed) && !hook.agent_id,
                      }))
                if (allowed) return {}
                return {
                  hookSpecificOutput: {
                    hookEventName: 'PreToolUse' as const,
                    permissionDecision: 'deny' as const,
                    permissionDecisionReason:
                      'Stay within this root responsibility. Use native questions for user decisions; Pact schedules independent review and implementation.',
                  },
                }
              } catch {
                // Fail closed in-process too so legacy CLIs that predate `onFailure: "block"`
                // still deny the tool call if any unexpected error occurs inside the guard.
                return {
                  hookSpecificOutput: {
                    hookEventName: 'PreToolUse' as const,
                    permissionDecision: 'deny' as const,
                    permissionDecisionReason:
                      'Pact PreToolUse guard failed closed due to an unexpected internal error.',
                  },
                }
              }
            },
          ],
        },
      ],
      PostToolUse: [
        {
          hooks: [
            async (hook) => {
              if (hook.hook_event_name !== 'PostToolUse') return {}
              if (
                codeTrail &&
                hook.tool_name === 'mcp__pact_lead__present_code_trail' &&
                !hook.agent_id &&
                hook.session_id === resolvedSessionId &&
                typeof hook.tool_use_id === 'string'
              ) {
                const id = hook.tool_use_id.trim()
                this.admittedSessionControlCalls.delete(id)
                const response = hook.tool_response
                const failed =
                  response &&
                  typeof response === 'object' &&
                  (Reflect.get(response, 'isError') === true ||
                    Reflect.get(response, 'is_error') === true)
                codeTrail.settle(
                  id,
                  !failed && !this.host.isTerminalOrReleased() && !this.host.signal.aborted,
                )
                return {}
              }
              // Retire admitted background-wake delegation (or session-control) calls when the SDK
              // reports an `isError` MCP result via `PostToolUse` even after foreground release!
              if (
                !hook.agent_id &&
                hook.session_id === resolvedSessionId &&
                typeof hook.tool_use_id === 'string' &&
                hook.tool_response !== null &&
                hook.tool_response !== undefined &&
                typeof hook.tool_response === 'object' &&
                (Reflect.get(hook.tool_response, 'isError') === true ||
                  Reflect.get(hook.tool_response, 'is_error') === true)
              ) {
                const normalizedToolUseId = hook.tool_use_id.trim().slice(0, 200)
                if (this.admittedWakeDelegationCalls.has(normalizedToolUseId)) {
                  this.admittedWakeDelegationCalls.delete(normalizedToolUseId)
                  if (this.host.isTerminalOrReleased()) return {}
                }
                if (this.admittedSessionControlCalls.has(normalizedToolUseId)) {
                  this.admittedSessionControlCalls.delete(normalizedToolUseId)
                }
              }
              if (
                hook.tool_name === this.host.reviewToolName &&
                this.host.nativeReview &&
                !hook.agent_id &&
                hook.session_id === resolvedSessionId
              ) {
                this.confirmReviewToolReceipt(hook)
                return {}
              }
              if (
                !this.host.isTerminalOrReleased() &&
                hook.tool_name === this.host.delegateRoleToolName &&
                this.host.delegateRoleAllowed &&
                !hook.agent_id &&
                hook.session_id === resolvedSessionId
              ) {
                this.confirmDelegationToolReceipt(hook)
                return {}
              }
              if (hook.tool_name === retentionToolName && nativeRetention) {
                this.authenticateRetention(hook)
                return {}
              }
              if (nativePlanning && ['Write', 'Edit', 'ExitPlanMode'].includes(hook.tool_name)) {
                await this.observePlanHook(hook, 'success')
                return {}
              }
              return {}
            },
          ],
        },
      ],
      PostToolUseFailure: [
        {
          hooks: [
            async (hook) => {
              if (
                hook.hook_event_name === 'PostToolUseFailure' &&
                !hook.agent_id &&
                hook.session_id === resolvedSessionId &&
                typeof hook.tool_use_id === 'string'
              ) {
                const normalizedToolUseId = hook.tool_use_id.trim().slice(0, 200)
                if (hook.tool_name === 'mcp__pact_lead__present_code_trail')
                  codeTrail?.settle(normalizedToolUseId, false)
                if (
                  this.admittedSessionControlCalls.has(normalizedToolUseId) ||
                  this.admittedWakeDelegationCalls.has(normalizedToolUseId)
                ) {
                  this.admittedSessionControlCalls.delete(normalizedToolUseId)
                  this.admittedWakeDelegationCalls.delete(normalizedToolUseId)
                  return {}
                }
              }
              if (
                hook.hook_event_name === 'PostToolUseFailure' &&
                hook.tool_name === this.host.reviewToolName &&
                this.host.nativeReview &&
                !hook.agent_id &&
                hook.session_id === resolvedSessionId
              ) {
                this.workflowCalls.delete(hook.tool_use_id)
                return {}
              }
              if (
                hook.hook_event_name === 'PostToolUseFailure' &&
                hook.tool_name === this.host.delegateRoleToolName &&
                this.host.delegateRoleAllowed &&
                !hook.agent_id &&
                hook.session_id === resolvedSessionId
              ) {
                const priorCall = this.workflowCalls.get(hook.tool_use_id)
                const priorDigest =
                  priorCall?.kind === 'delegate_role' ? priorCall.inputDigest : undefined
                const parsedFailureInput = delegateRoleInputSchema.safeParse(hook.tool_input)
                const hookDigest = parsedFailureInput.success
                  ? digestDelegateRoleInput(parsedFailureInput.data)
                  : undefined
                this.workflowCalls.delete(hook.tool_use_id)
                this.handleDelegationCallFailure(
                  hook.tool_use_id,
                  hookDigest ?? priorDigest,
                  hookDigest && priorDigest && hookDigest !== priorDigest ? priorDigest : undefined,
                )
                return {}
              }
              if (
                hook.hook_event_name === 'PostToolUseFailure' &&
                hook.tool_name === retentionToolName &&
                !hook.agent_id &&
                hook.session_id === resolvedSessionId
              ) {
                const call = this.retentionCalls.get(hook.tool_use_id)
                if (call) call.invalid = true
                if (this.planPublication.retained?.nativeId === hook.tool_use_id)
                  this.captureUnavailable()
                return {}
              }
              if (
                hook.hook_event_name === 'PostToolUseFailure' &&
                nativePlanning &&
                ['Write', 'Edit'].includes(hook.tool_name)
              ) {
                await this.observePlanHook(hook, 'failure')
                return {}
              }
              return {}
            },
          ],
        },
      ],
    }
  }

  /**
   * Verifies terminal full-root plan retention or submission proof after query exit.
   * Returns whether terminal plan projection failed.
   */
  async verifyTerminalPlanOnExit(settledRoot: () => boolean): Promise<boolean> {
    const intent = this.terminalPlanIntent
    const eligible = (): boolean =>
      Boolean(
        this.host.nativePlanning &&
        !this.planPublication.plan &&
        intent &&
        !intent.invalid &&
        intent.permissionMatched &&
        (!this.inputResult || this.inputResult.outcome === 'explanation_only') &&
        settledRoot(),
      )
    let terminalPlanProjectionFailed = false
    const commitRetained = (candidate: CollaborationRetainedPlan): void => {
      const confirmed: CollaborationRetainedPlan = {
        ...candidate,
        confirmation: 'native_root_settled_v1',
      }
      const recordRetained = this.host.input.host?.workflow?.recordPlanRetained
      if (!recordRetained) throw new Error('The retained plan has no durable recorder.')
      recordRetained(confirmed)
      this.planPublication.retain(confirmed)
      this.planCaptureFailure = undefined
      this.logPlan('submission', 'retained')
      this.refreshCachedPlan()
      const known = this.host.runtime.nativeEvidence.get(this.host.input.runId)
      if (known?.kind === 'ended' && known.outcome === 'completed') {
        const fact = {
          ...known,
          output: this.planPublication.project(
            known.output ?? {
              outputId: this.host.input.runId,
              text: '',
              completeness: 'complete' as const,
            },
          ),
        }
        if (this.host.recordEvidence) {
          this.host.recordEvidence(fact)
        } else {
          this.host.runtime.recordEvidence(this.host.input, this.host.resolvedSessionId, fact, {
            includeTurnId: true,
          })
        }
      }
    }
    const calls = [...this.retentionCalls]
    const retention = calls.length === 1 ? calls[0] : undefined
    const eligibleRetention = (): boolean =>
      Boolean(
        this.host.nativeRetention &&
        retention &&
        !this.retentionBlocked &&
        !this.planPublication.plan &&
        !retention[1].invalid &&
        retention[1].preObserved &&
        retention[1].postObserved &&
        retention[1].observed &&
        retention[1].succeeded &&
        retention[1].promptId &&
        this.host.authorization?.planReference &&
        (!this.inputResult || this.inputResult.outcome === 'explanation_only') &&
        settledRoot(),
      )
    if (retention && eligibleRetention()) {
      try {
        const [id, call] = retention
        await this.host.runtime.nativeForkFiles.readAnswer(
          {
            cwd: this.host.input.cwd,
            nativeSessionId: this.host.resolvedSessionId,
            nativeTurnId: this.host.input.runId,
            terminalPlanRetention: {
              id,
              promptId: call.promptId!,
              toolName: this.host.retentionToolName,
              inputFingerprint: claudePlanInputFingerprint(this.host.retentionToolName, {}),
            },
          },
          this.host.signal,
        )
        if (eligibleRetention()) {
          const basis = this.host.authorization!.planReference!.document
          commitRetained({
            nativeId: id,
            sha256: basis.sha256,
            bytes: basis.bytes,
            chars: basis.chars,
          })
        }
      } catch {
        this.captureUnavailable(true)
      }
    } else if (this.retentionCalls.size && !this.planPublication.plan) {
      this.captureUnavailable(true)
    }
    if (intent && eligible() && this.planBindingReads < 64) {
      this.planBindingReads++
      let projectingTerminalPlan = false
      let retainingTerminalPlan = false
      try {
        const proof = await this.host.runtime.nativeForkFiles.readAnswer(
          {
            cwd: this.host.input.cwd,
            nativeSessionId: this.host.resolvedSessionId,
            nativeTurnId: this.host.input.runId,
            terminalPlanSubmission: {
              id: intent.id,
              promptId: intent.promptId,
              inputFingerprint: intent.inputFingerprint,
            },
            planCheckpoint: this.host.input.host?.workflow?.getPlanCheckpoint?.(
              this.host.resolvedSessionId,
            ),
          },
          this.host.signal,
        )
        if (eligible()) {
          const retained = proof.retainedPlan,
            basis = this.host.authorization?.planReference?.document
          if (proof.plan) {
            projectingTerminalPlan = true
            this.capturePlan(proof.plan)
            this.logPlan('submission', 'submitted')
          } else if (
            retained &&
            basis &&
            retained.sha256 === basis.sha256 &&
            retained.bytes === basis.bytes &&
            retained.chars === basis.chars
          ) {
            retainingTerminalPlan = true
            commitRetained(retained)
          }
          if (this.host.getProjectionFailure()) {
            terminalPlanProjectionFailed = true
            this.captureUnavailable()
          }
        }
      } catch (error) {
        // A terminal proof is never retried and never upgrades the native outcome.
        if (projectingTerminalPlan) {
          terminalPlanProjectionFailed = true
          try {
            this.host.failProjection(error)
          } catch {
            if (!this.host.getProjectionFailure()) {
              this.host.setProjectionFailure(classifyAgentError(error))
            }
          }
        }
        try {
          this.captureUnavailable(retainingTerminalPlan)
        } catch (storageError) {
          this.planPublication.invalidate()
          this.refreshCachedPlan()
          terminalPlanProjectionFailed = true
          this.host.setProjectionFailure(classifyAgentError(storageError))
        }
      }
    }
    return terminalPlanProjectionFailed
  }

  dispose(): void {
    this.planMemory.release()
    this.metadataMemory.release()
    this.planProofMemory.release()
    this.terminalPlanIntent = undefined
    this.planExitIds.clear()
    this.retentionCalls.clear()
    this.planDiagnosticKeys.clear()
    this.planCaptureFailure = undefined
    this.workflowCalls.clear()
    this.planCalls.clear()
    this.validatedDelegations.length = 0
    this.stagedDelegationBytes = 0
    this.delegationCommits.clear()
    this.pendingDelegationCommits.length = 0
    this.validatedInputResults.clear()
    this.admittedSessionControlCalls.clear()
    this.admittedWakeDelegationCalls.clear()
    this.stagedOpenPlanChunks.length = 0
  }
}
