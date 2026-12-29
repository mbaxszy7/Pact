import { createHash } from 'node:crypto'

import type { LoopBreakerReason, LoopBreakerState } from '@pact/contracts'

export const LOOP_BREAKER_ARG_FIELD_MAX_CHARS = 4_096
export const LOOP_BREAKER_MAX_REPEAT_COUNT = 10_000
const LOOP_BREAKER_MAX_SERIALIZE_DEPTH = 16
const LOOP_BREAKER_MAX_KEY_SOURCE_CHARS = 65_536
const LOOP_BREAKER_MAX_COLLECTION_ITEMS = 128
const LOOP_BREAKER_MAX_TRAVERSAL_NODES = 256
const LOOP_BREAKER_MAX_KEY_NAME_CHARS = 256

export interface LoopCircuitBreakerPolicy {
  readonly repeatWarningThreshold: number
  readonly repeatEscalationThreshold: number
  readonly sameErrorWarningThreshold: number
  readonly sameErrorEscalationThreshold: number
  readonly repeatedErrorWarningThreshold: number
  readonly repeatedErrorEscalationThreshold: number
  readonly errorWarningThreshold: number
  readonly errorEscalationThreshold: number
  readonly delegationFailureThreshold: number
  readonly preCompactExemptionMs: number
  readonly postCompactGraceMs: number
  readonly quietHoldMs: number
  readonly warningCooldownMs: number
  readonly autoPauseEnabled: boolean
}

export const DEFAULT_LOOP_CIRCUIT_BREAKER_POLICY: LoopCircuitBreakerPolicy = {
  repeatWarningThreshold: 4,
  repeatEscalationThreshold: 6,
  sameErrorWarningThreshold: 3,
  sameErrorEscalationThreshold: 5,
  repeatedErrorWarningThreshold: 3,
  repeatedErrorEscalationThreshold: 4,
  errorWarningThreshold: 5,
  errorEscalationThreshold: 8,
  delegationFailureThreshold: 2,
  preCompactExemptionMs: 5 * 60_000,
  postCompactGraceMs: 90_000,
  quietHoldMs: 300_000,
  warningCooldownMs: 10 * 60_000,
  autoPauseEnabled: false,
}

export interface LoopBreakerDecision {
  readonly state: LoopBreakerState
  readonly changed: boolean
  readonly shouldAutoPause: boolean
}

interface CanonicalTraversalBudget {
  remainingNodes: number
  remainingChars: number
}

function takeBudgetChars(budget: CanonicalTraversalBudget, text: string, maxChars: number): string {
  const capped = text.length > maxChars ? text.slice(0, maxChars) : text
  if (budget.remainingChars <= 0) return '[budget]'
  if (capped.length > budget.remainingChars) {
    const slice = capped.slice(0, budget.remainingChars)
    budget.remainingChars = 0
    return `${slice}[budget]`
  }
  budget.remainingChars -= capped.length
  return capped
}

function normalizeCanonicalValue(
  value: unknown,
  depth: number,
  budget: CanonicalTraversalBudget,
): unknown {
  if (budget.remainingNodes <= 0 || budget.remainingChars <= 0) return '[budget]'
  budget.remainingNodes -= 1
  if (value === null || value === undefined) return null
  if (typeof value === 'string') {
    return takeBudgetChars(budget, value, LOOP_BREAKER_ARG_FIELD_MAX_CHARS)
  }
  if (typeof value === 'number') {
    const out = Number.isFinite(value) ? value : String(value)
    budget.remainingChars = Math.max(0, budget.remainingChars - String(out).length)
    return out
  }
  if (typeof value === 'boolean') {
    budget.remainingChars = Math.max(0, budget.remainingChars - 5)
    return value
  }
  if (typeof value === 'bigint') {
    return takeBudgetChars(budget, value.toString(), LOOP_BREAKER_ARG_FIELD_MAX_CHARS)
  }
  if (depth >= LOOP_BREAKER_MAX_SERIALIZE_DEPTH) return '[max-depth]'
  if (Array.isArray(value)) {
    const limit = Math.min(value.length, LOOP_BREAKER_MAX_COLLECTION_ITEMS)
    const out: unknown[] = []
    for (let i = 0; i < limit; i += 1) {
      if (budget.remainingNodes <= 0 || budget.remainingChars <= 0) {
        out.push('[budget]')
        break
      }
      out.push(normalizeCanonicalValue(value[i], depth + 1, budget))
    }
    if (value.length > limit) out.push(`[+${value.length - limit}]`)
    return out
  }
  if (typeof value === 'object') {
    const collectedEntries: Array<{ readonly safeKey: string; readonly entry: unknown }> = []
    let truncatedKeys = false
    for (const key in value) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) continue
      if (collectedEntries.length >= LOOP_BREAKER_MAX_COLLECTION_ITEMS) {
        truncatedKeys = true
        break
      }
      if (budget.remainingNodes <= 0 || budget.remainingChars <= 0) {
        truncatedKeys = true
        break
      }
      const entry: unknown = Reflect.get(value, key)
      if (entry === undefined) continue
      const safeKey = takeBudgetChars(budget, key, LOOP_BREAKER_MAX_KEY_NAME_CHARS)
      collectedEntries.push({ safeKey, entry })
    }
    collectedEntries.sort((a, b) => (a.safeKey < b.safeKey ? -1 : a.safeKey > b.safeKey ? 1 : 0))
    const normalized: Record<string, unknown> = {}
    for (const { safeKey, entry } of collectedEntries) {
      if (budget.remainingNodes <= 0 || budget.remainingChars <= 0) {
        normalized.$budgetTruncated = true
        break
      }
      normalized[safeKey] = normalizeCanonicalValue(entry, depth + 1, budget)
    }
    if (truncatedKeys) {
      normalized.$truncatedKeys = true
    }
    return normalized
  }
  return typeof value === 'symbol'
    ? takeBudgetChars(budget, value.toString(), LOOP_BREAKER_ARG_FIELD_MAX_CHARS)
    : '[non-json]'
}

/**
 * Deterministic bounded SHA-256 signature for a tool invocation:
 * enforces shared node & character traversal budgets, truncates every string field to 4,096 chars
 * (avoiding large-write OOM and long shared-prefix command collisions), and sorts object keys.
 */
export function canonicalToolKey(toolName: string, args: unknown): string {
  const safeName = toolName.trim().slice(0, 120)
  const budget: CanonicalTraversalBudget = {
    remainingNodes: LOOP_BREAKER_MAX_TRAVERSAL_NODES,
    remainingChars: LOOP_BREAKER_MAX_KEY_SOURCE_CHARS,
  }
  const normalized = normalizeCanonicalValue(args, 0, budget)
  let serialized: string
  try {
    serialized = JSON.stringify([safeName, normalized]) ?? JSON.stringify([safeName, null])
  } catch {
    serialized = JSON.stringify([safeName, '[unserializable]'])
  }
  const hash = createHash('sha256')
  if (serialized.length > LOOP_BREAKER_MAX_KEY_SOURCE_CHARS) {
    serialized = serialized.slice(0, LOOP_BREAKER_MAX_KEY_SOURCE_CHARS)
    // The UTF-16 budget can cut a pair after its high surrogate. Preserve the three
    // bytes of that code unit in the tool signature instead of hashing U+FFFD.
    const last = serialized.charCodeAt(serialized.length - 1)
    if (last >= 0xd800 && last <= 0xdbff) {
      hash.update(serialized.slice(0, -1), 'utf8')
      return hash
        .update(Uint8Array.of(0xed, 0x80 | ((last >> 6) & 63), 0x80 | (last & 63)))
        .digest('hex')
    }
  }
  return hash.update(serialized, 'utf8').digest('hex')
}

const DEFAULT_BREAKER_RUN_KEY = '__session__'
const MAX_TRACKED_BREAKER_RUNS = 32
const MAX_IN_FLIGHT_BREAKER_TOOLS = 128
const MAX_ERROR_KEY_COUNTS = 32

interface InFlightToolRecord {
  readonly generation: number
  readonly startWaveEpoch: number
  readonly compactionExempt: boolean
  readonly toolKey?: string | undefined
}

export interface LoopBreakerAlertSnapshot {
  readonly status: 'warning' | 'paused_for_user'
  readonly reason?: LoopBreakerReason | undefined
  readonly toolName?: string | undefined
  readonly roleSlug?: string | undefined
  readonly repeatCount?: number | undefined
  readonly updatedAt: string
  readonly clearedAt?: string | undefined
}

interface ActiveWarningRecord {
  readonly reason: LoopBreakerReason
  readonly roleSlug: string
  readonly toolName: string
  readonly repeatCount: number
  readonly escalated: boolean
  readonly sameCommandError: boolean
  readonly updatedAtMs: number
}

interface RunBreakerStreak {
  lastToolKey: string | undefined
  repeatToolCount: number
  consecutiveErrorCount: number
  errorKeyCounts: Map<string, number>
  repeatedSignedErrorCount: number
  errorWaveEpoch: number
  resetGeneration: number
  inFlightTools: Map<string, InFlightToolRecord>
  compactionStartedAtMs: number | undefined
  compactionEndedAtMs: number | undefined
  activeAlert: ActiveWarningRecord | undefined
}

function warningReasonPriority(reason: LoopBreakerReason): number {
  return reason === 'repeat_error' ? 2 : 1
}

/**
 * Zero-I/O pure-policy loop circuit breaker with injectable timestamps.
 * Tracks tool/error/compaction streaks per `runId` so parallel read-only fan-out specialists
 * never cross-contaminate or falsely clear sibling streaks, while keeping
 * `repeat_delegation_failure` session-owned.
 * Default mode is warning-only (`autoPauseEnabled: false`): escalated dead-loop warnings stay in
 * `status: 'warning'` with `escalated: true` so recovery/completion self-heals cleanly; only an
 * actual auto-pause (`autoPauseEnabled: true`) transitions into `paused_for_user`.
 */
export class LoopCircuitBreaker {
  private policy: LoopCircuitBreakerPolicy
  private readonly runStreaks = new Map<string, RunBreakerStreak>()
  private lastFailedDelegationRole: string | undefined
  private lastFailedDelegationBatchId: string | undefined
  private consecutiveDelegationFailures = 0

  private loopJudgedUntilMs = 0
  private errorJudgedUntilMs = 0
  private delegationJudgedUntilMs = 0
  private loopCooldownUntilMs = 0
  private errorCooldownUntilMs = 0
  private delegationCooldownUntilMs = 0

  private status: LoopBreakerState['status'] = 'healthy'
  private reason: LoopBreakerReason | undefined
  private toolName: string | undefined
  private roleSlug: string | undefined
  private repeatCount: number | undefined
  private escalated = false
  private sameCommandError = false
  private alertOwnerScope: 'none' | 'session' | 'run' = 'none'
  private alertOwnerRunId: string | undefined
  private sessionAlert: ActiveWarningRecord | undefined
  private autoPauseTriggered = false
  private pauseEpoch = 0
  private updatedAtMs: number | undefined
  private lastAlert: LoopBreakerAlertSnapshot | undefined

  constructor(policy: Partial<LoopCircuitBreakerPolicy> = {}) {
    this.policy = { ...DEFAULT_LOOP_CIRCUIT_BREAKER_POLICY, ...policy }
  }

  getPauseEpoch(): number {
    return this.pauseEpoch
  }

  private applyQuietHoldForReason(reason: LoopBreakerReason, holdUntil: number): void {
    if (reason === 'repeat_error') {
      this.errorJudgedUntilMs = Math.max(this.errorJudgedUntilMs, holdUntil)
    } else if (reason === 'repeat_delegation_failure') {
      this.delegationJudgedUntilMs = Math.max(this.delegationJudgedUntilMs, holdUntil)
    } else {
      this.loopJudgedUntilMs = Math.max(this.loopJudgedUntilMs, holdUntil)
    }
  }

  private applyCooldownForReason(reason: LoopBreakerReason, cooldownUntil: number): void {
    if (reason === 'repeat_error') {
      this.errorCooldownUntilMs = Math.max(this.errorCooldownUntilMs, cooldownUntil)
    } else if (reason === 'repeat_delegation_failure') {
      this.delegationCooldownUntilMs = Math.max(this.delegationCooldownUntilMs, cooldownUntil)
    } else {
      this.loopCooldownUntilMs = Math.max(this.loopCooldownUntilMs, cooldownUntil)
    }
  }

  private pruneIdleRunStreak(key: string, streak: RunBreakerStreak): void {
    if (
      streak.lastToolKey === undefined &&
      streak.repeatToolCount === 0 &&
      streak.consecutiveErrorCount === 0 &&
      streak.errorKeyCounts.size === 0 &&
      streak.repeatedSignedErrorCount === 0 &&
      streak.inFlightTools.size === 0 &&
      streak.compactionStartedAtMs === undefined &&
      streak.compactionEndedAtMs === undefined &&
      streak.activeAlert === undefined
    ) {
      this.runStreaks.delete(key)
    }
  }

  private recordInFlightTool(
    streak: RunBreakerStreak,
    toolCallId: string | undefined,
    compactionExempt: boolean,
    toolKey?: string,
  ): void {
    if (!toolCallId) return
    if (
      !streak.inFlightTools.has(toolCallId) &&
      streak.inFlightTools.size >= MAX_IN_FLIGHT_BREAKER_TOOLS
    ) {
      let evictKey: string | undefined
      for (const [id, entry] of streak.inFlightTools) {
        if (entry.generation < streak.resetGeneration) {
          evictKey = id
          break
        }
      }
      evictKey ??= streak.inFlightTools.keys().next().value
      if (evictKey !== undefined) streak.inFlightTools.delete(evictKey)
    }
    streak.inFlightTools.set(toolCallId, {
      generation: streak.resetGeneration,
      startWaveEpoch: streak.errorWaveEpoch,
      compactionExempt,
      ...(toolKey !== undefined ? { toolKey } : {}),
    })
  }

  private resetAllRunStreaksPreservingInFlight(): void {
    for (const [key, streak] of this.runStreaks) {
      streak.lastToolKey = undefined
      streak.repeatToolCount = 0
      streak.consecutiveErrorCount = 0
      streak.errorKeyCounts.clear()
      streak.repeatedSignedErrorCount = 0
      streak.activeAlert = undefined
      streak.resetGeneration += 1
      this.pruneIdleRunStreak(key, streak)
    }
  }

  private resetRunStreaksForReason(reason: 'repeat_tool' | 'repeat_error'): void {
    for (const [key, streak] of this.runStreaks) {
      if (reason === 'repeat_error') {
        streak.consecutiveErrorCount = 0
        streak.errorKeyCounts.clear()
        streak.repeatedSignedErrorCount = 0
        streak.resetGeneration += 1
      } else {
        streak.lastToolKey = undefined
        streak.repeatToolCount = 0
      }
      if (streak.activeAlert?.reason === reason) {
        streak.activeAlert = undefined
      }
      this.pruneIdleRunStreak(key, streak)
    }
  }

  private streakFor(runId?: string): RunBreakerStreak {
    const key = runId || DEFAULT_BREAKER_RUN_KEY
    const existing = this.runStreaks.get(key)
    if (existing) return existing
    if (this.runStreaks.size >= MAX_TRACKED_BREAKER_RUNS) {
      const oldest = this.runStreaks.keys().next().value
      if (oldest !== undefined) this.runStreaks.delete(oldest)
    }
    const created: RunBreakerStreak = {
      lastToolKey: undefined,
      repeatToolCount: 0,
      consecutiveErrorCount: 0,
      errorKeyCounts: new Map(),
      repeatedSignedErrorCount: 0,
      errorWaveEpoch: 0,
      resetGeneration: 0,
      inFlightTools: new Map(),
      compactionStartedAtMs: undefined,
      compactionEndedAtMs: undefined,
      activeAlert: undefined,
    }
    this.runStreaks.set(key, created)
    return created
  }

  private isStreakCompactionExempt(streak: RunBreakerStreak | undefined, nowMs: number): boolean {
    if (!streak) return false
    if (streak.compactionStartedAtMs !== undefined) {
      if (nowMs - streak.compactionStartedAtMs < this.policy.preCompactExemptionMs) {
        return true
      }
      streak.compactionStartedAtMs = undefined
    }
    if (streak.compactionEndedAtMs !== undefined) {
      if (nowMs - streak.compactionEndedAtMs < this.policy.postCompactGraceMs) {
        return true
      }
      streak.compactionEndedAtMs = undefined
    }
    return false
  }

  setAutoPauseEnabled(enabled: boolean, nowMs: number): LoopBreakerDecision {
    const changed = this.policy.autoPauseEnabled !== enabled
    this.policy = { ...this.policy, autoPauseEnabled: enabled }
    if (changed) this.updatedAtMs = nowMs
    return { state: this.getState(nowMs), changed, shouldAutoPause: false }
  }

  isCompactionExempt(nowMs: number, runId?: string): boolean {
    const key = runId || DEFAULT_BREAKER_RUN_KEY
    if (this.isStreakCompactionExempt(this.runStreaks.get(key), nowMs)) return true
    if (
      key !== DEFAULT_BREAKER_RUN_KEY &&
      this.isStreakCompactionExempt(this.runStreaks.get(DEFAULT_BREAKER_RUN_KEY), nowMs)
    ) {
      return true
    }
    return false
  }

  onCompactionStart(nowMs: number, runId?: string): LoopBreakerDecision {
    const key = runId || DEFAULT_BREAKER_RUN_KEY
    const streak = this.streakFor(key)
    streak.compactionStartedAtMs = nowMs
    streak.compactionEndedAtMs = undefined
    if (runId === undefined) {
      this.sessionAlert = undefined
      for (const entry of this.runStreaks.values()) {
        entry.activeAlert = undefined
      }
      return this.clearActiveAlert(nowMs)
    }
    streak.activeAlert = undefined
    if (this.status === 'paused_for_user') {
      if (this.alertOwnerScope === 'run' && this.alertOwnerRunId === key) {
        return this.clearActiveAlert(nowMs)
      }
      return { state: this.getState(nowMs), changed: false, shouldAutoPause: false }
    }
    return this.syncProjectedWarning(nowMs)
  }

  onCompactionEnd(nowMs: number, runId?: string): LoopBreakerDecision {
    const key = runId || DEFAULT_BREAKER_RUN_KEY
    const streak = this.streakFor(key)
    streak.compactionStartedAtMs = undefined
    streak.compactionEndedAtMs = nowMs
    streak.lastToolKey = undefined
    streak.repeatToolCount = 0
    streak.consecutiveErrorCount = 0
    streak.errorKeyCounts.clear()
    streak.repeatedSignedErrorCount = 0
    streak.activeAlert = undefined
    streak.resetGeneration += 1
    if (runId === undefined) {
      this.lastFailedDelegationRole = undefined
      this.lastFailedDelegationBatchId = undefined
      this.consecutiveDelegationFailures = 0
      this.sessionAlert = undefined
      for (const entry of this.runStreaks.values()) {
        entry.activeAlert = undefined
      }
      return this.clearActiveAlert(nowMs)
    }
    if (this.status === 'paused_for_user') {
      if (this.alertOwnerScope === 'run' && this.alertOwnerRunId === key) {
        return this.clearActiveAlert(nowMs)
      }
      return { state: this.getState(nowMs), changed: false, shouldAutoPause: false }
    }
    return this.syncProjectedWarning(nowMs)
  }

  onRunFinished(runId: string, nowMs: number): LoopBreakerDecision {
    this.runStreaks.delete(runId)
    if (this.status === 'paused_for_user') {
      return { state: this.getState(nowMs), changed: false, shouldAutoPause: false }
    }
    return this.syncProjectedWarning(nowMs)
  }

  onUserPromptOrSteer(nowMs: number): LoopBreakerDecision {
    this.resetAllRunStreaksPreservingInFlight()
    this.lastFailedDelegationRole = undefined
    this.lastFailedDelegationBatchId = undefined
    this.consecutiveDelegationFailures = 0
    this.sessionAlert = undefined
    this.loopJudgedUntilMs = 0
    this.errorJudgedUntilMs = 0
    this.delegationJudgedUntilMs = 0
    this.loopCooldownUntilMs = 0
    this.errorCooldownUntilMs = 0
    this.delegationCooldownUntilMs = 0
    return this.clearActiveAlert(nowMs)
  }

  onDistinctProgress(nowMs: number): LoopBreakerDecision {
    this.resetAllRunStreaksPreservingInFlight()
    this.lastFailedDelegationRole = undefined
    this.lastFailedDelegationBatchId = undefined
    this.consecutiveDelegationFailures = 0
    this.sessionAlert = undefined
    return this.clearActiveAlert(nowMs)
  }

  onUserAction(action: 'ignore' | 'continue' | 'dismiss', nowMs: number): LoopBreakerDecision {
    if (this.status === 'healthy' || !this.reason) {
      return { state: this.getState(nowMs), changed: false, shouldAutoPause: false }
    }
    const wasPaused = this.status === 'paused_for_user'
    const activeReason = this.reason
    const holdUntil = nowMs + this.policy.quietHoldMs
    const cooldownUntil = nowMs + this.policy.warningCooldownMs
    this.applyQuietHoldForReason(activeReason, holdUntil)
    if (action === 'ignore' || action === 'dismiss') {
      this.applyCooldownForReason(activeReason, cooldownUntil)
    }
    if (activeReason === 'repeat_delegation_failure') {
      this.lastFailedDelegationRole = undefined
      this.lastFailedDelegationBatchId = undefined
      this.consecutiveDelegationFailures = 0
      this.sessionAlert = undefined
    } else if (activeReason === 'repeat_error') {
      this.resetRunStreaksForReason('repeat_error')
    } else {
      this.resetRunStreaksForReason('repeat_tool')
    }
    if (wasPaused) {
      this.sessionAlert = undefined
      for (const streak of this.runStreaks.values()) {
        streak.activeAlert = undefined
      }
      return this.clearActiveAlert(nowMs)
    }
    return this.syncProjectedWarning(nowMs)
  }

  onToolCall(input: {
    readonly runId?: string | undefined
    readonly toolCallId?: string | undefined
    readonly roleSlug: string
    readonly toolName: string
    readonly args?: unknown
    readonly argSignature?: string | undefined
    readonly nowMs: number
  }): LoopBreakerDecision {
    const { runId, toolCallId, roleSlug, toolName, args, argSignature, nowMs } = input
    if (argSignature === undefined && args === undefined) {
      return this.onUnsignedToolCall(nowMs, runId, toolCallId)
    }
    const runKey = runId || DEFAULT_BREAKER_RUN_KEY
    const exempt = this.isCompactionExempt(nowMs, runId)
    const streak = this.streakFor(runKey)
    if (exempt) {
      this.recordInFlightTool(streak, toolCallId, true, undefined)
      return { state: this.getState(nowMs), changed: false, shouldAutoPause: false }
    }
    const key = argSignature ?? canonicalToolKey(toolName, args)
    this.recordInFlightTool(streak, toolCallId, false, key)
    if (key === streak.lastToolKey) {
      streak.repeatToolCount = Math.min(LOOP_BREAKER_MAX_REPEAT_COUNT, streak.repeatToolCount + 1)
    } else {
      streak.lastToolKey = key
      streak.repeatToolCount = 1
      if (streak.activeAlert?.reason === 'repeat_tool') {
        streak.activeAlert = undefined
        if (this.status !== 'paused_for_user') {
          return this.syncProjectedWarning(nowMs)
        }
      }
      return { state: this.getState(nowMs), changed: false, shouldAutoPause: false }
    }

    if (nowMs < this.loopJudgedUntilMs || nowMs < this.loopCooldownUntilMs) {
      return { state: this.getState(nowMs), changed: false, shouldAutoPause: false }
    }

    if (streak.repeatToolCount >= this.policy.repeatEscalationThreshold) {
      return this.escalate({
        reason: 'repeat_tool',
        roleSlug,
        toolName,
        repeatCount: streak.repeatToolCount,
        ownerScope: 'run',
        ownerRunId: runKey,
        nowMs,
      })
    }
    if (streak.repeatToolCount >= this.policy.repeatWarningThreshold) {
      return this.warn({
        reason: 'repeat_tool',
        roleSlug,
        toolName,
        repeatCount: streak.repeatToolCount,
        ownerScope: 'run',
        ownerRunId: runKey,
        nowMs,
      })
    }
    return { state: this.getState(nowMs), changed: false, shouldAutoPause: false }
  }

  /**
   * An intervening tool call without reliable argument identity interrupts any active
   * `repeat_tool` streak (preventing non-consecutive signed calls from falsely escalating),
   * while preserving independent error and delegation streaks.
   */
  onUnsignedToolCall(nowMs: number, runId?: string, toolCallId?: string): LoopBreakerDecision {
    const runKey = runId || DEFAULT_BREAKER_RUN_KEY
    const exempt = this.isCompactionExempt(nowMs, runId)
    const streak = this.streakFor(runKey)
    this.recordInFlightTool(streak, toolCallId, exempt, undefined)
    if (exempt) {
      return { state: this.getState(nowMs), changed: false, shouldAutoPause: false }
    }
    streak.lastToolKey = undefined
    streak.repeatToolCount = 0
    if (streak.activeAlert?.reason === 'repeat_tool') {
      streak.activeAlert = undefined
      if (this.status !== 'paused_for_user') {
        return this.syncProjectedWarning(nowMs)
      }
    }
    return { state: this.getState(nowMs), changed: false, shouldAutoPause: false }
  }

  onToolInterrupted(runId?: string, toolCallId?: string): void {
    if (!toolCallId) return
    const streak = this.runStreaks.get(runId || DEFAULT_BREAKER_RUN_KEY)
    streak?.inFlightTools.delete(toolCallId)
  }

  onToolError(input: {
    readonly runId?: string | undefined
    readonly toolCallId?: string | undefined
    readonly roleSlug: string
    readonly toolName: string
    readonly argSignature?: string | undefined
    readonly nowMs: number
  }): LoopBreakerDecision {
    const { runId, toolCallId, roleSlug, toolName, argSignature, nowMs } = input
    const runKey = runId || DEFAULT_BREAKER_RUN_KEY
    const streak = this.streakFor(runKey)
    const inFlight = toolCallId ? streak.inFlightTools.get(toolCallId) : undefined
    if (toolCallId) streak.inFlightTools.delete(toolCallId)
    if (this.isCompactionExempt(nowMs, runId) || inFlight?.compactionExempt) {
      return { state: this.getState(nowMs), changed: false, shouldAutoPause: false }
    }
    if (inFlight !== undefined && inFlight.generation < streak.resetGeneration) {
      // Pre-steer or pre-compaction in-flight calls cannot initiate post-reset failure waves.
      return { state: this.getState(nowMs), changed: false, shouldAutoPause: false }
    }
    if (inFlight !== undefined && inFlight.startWaveEpoch < streak.errorWaveEpoch) {
      // Tool invocations launched concurrently in an already-counted error wave count at most once.
      return { state: this.getState(nowMs), changed: false, shouldAutoPause: false }
    }
    streak.consecutiveErrorCount = Math.min(
      LOOP_BREAKER_MAX_REPEAT_COUNT,
      streak.consecutiveErrorCount + 1,
    )
    streak.errorWaveEpoch += 1

    const toolKey = argSignature ?? inFlight?.toolKey
    let sameKeyCount = 0
    if (toolKey !== undefined) {
      const prevCount = streak.errorKeyCounts.get(toolKey) ?? 0
      if (prevCount > 0) {
        streak.repeatedSignedErrorCount = Math.min(
          LOOP_BREAKER_MAX_REPEAT_COUNT,
          streak.repeatedSignedErrorCount + 1,
        )
      }
      sameKeyCount = Math.min(LOOP_BREAKER_MAX_REPEAT_COUNT, prevCount + 1)
      streak.errorKeyCounts.delete(toolKey)
      if (streak.errorKeyCounts.size >= MAX_ERROR_KEY_COUNTS) {
        const oldest = streak.errorKeyCounts.keys().next().value
        if (oldest !== undefined) streak.errorKeyCounts.delete(oldest)
      }
      streak.errorKeyCounts.set(toolKey, sameKeyCount)
    }

    if (nowMs < this.errorJudgedUntilMs || nowMs < this.errorCooldownUntilMs) {
      return { state: this.getState(nowMs), changed: false, shouldAutoPause: false }
    }

    const isSameCommandEscalation = sameKeyCount >= this.policy.sameErrorEscalationThreshold
    const isPingPongEscalation =
      streak.repeatedSignedErrorCount >= this.policy.repeatedErrorEscalationThreshold
    const isHeteroEscalation = streak.consecutiveErrorCount >= this.policy.errorEscalationThreshold
    if (isSameCommandEscalation || isPingPongEscalation || isHeteroEscalation) {
      return this.escalate({
        reason: 'repeat_error',
        roleSlug,
        toolName,
        repeatCount: isSameCommandEscalation ? sameKeyCount : streak.consecutiveErrorCount,
        sameCommandError: isSameCommandEscalation,
        ownerScope: 'run',
        ownerRunId: runKey,
        nowMs,
      })
    }

    const isSameCommandWarning = sameKeyCount >= this.policy.sameErrorWarningThreshold
    const isPingPongWarning =
      streak.repeatedSignedErrorCount >= this.policy.repeatedErrorWarningThreshold
    const isHeteroWarning = streak.consecutiveErrorCount >= this.policy.errorWarningThreshold
    const hasActiveMildErrorOnRun =
      streak.activeAlert !== undefined &&
      !streak.activeAlert.escalated &&
      streak.activeAlert.reason === 'repeat_error'
    if (isSameCommandWarning || isPingPongWarning || isHeteroWarning || hasActiveMildErrorOnRun) {
      return this.warn({
        reason: 'repeat_error',
        roleSlug,
        toolName,
        repeatCount: isSameCommandWarning ? sameKeyCount : streak.consecutiveErrorCount,
        sameCommandError: isSameCommandWarning,
        ownerScope: 'run',
        ownerRunId: runKey,
        nowMs,
      })
    }
    return { state: this.getState(nowMs), changed: false, shouldAutoPause: false }
  }

  onToolSuccess(nowMs: number, runId?: string, toolCallId?: string): LoopBreakerDecision {
    const runKey = runId || DEFAULT_BREAKER_RUN_KEY
    const streak = this.streakFor(runKey)
    const inFlight = toolCallId ? streak.inFlightTools.get(toolCallId) : undefined
    if (toolCallId) streak.inFlightTools.delete(toolCallId)
    if (inFlight !== undefined && inFlight.generation < streak.resetGeneration) {
      return { state: this.getState(nowMs), changed: false, shouldAutoPause: false }
    }
    streak.consecutiveErrorCount = 0
    streak.errorKeyCounts.clear()
    streak.repeatedSignedErrorCount = 0
    if (streak.activeAlert?.reason === 'repeat_error') {
      streak.activeAlert = undefined
      if (this.status !== 'paused_for_user') {
        return this.syncProjectedWarning(nowMs)
      }
    }
    return { state: this.getState(nowMs), changed: false, shouldAutoPause: false }
  }

  onDelegationFailure(input: {
    readonly roleSlug: string
    readonly nowMs: number
    readonly fanoutBatchId?: string | null | undefined
    readonly transientStartupFailure?: boolean | undefined
  }): LoopBreakerDecision {
    const { roleSlug, nowMs, fanoutBatchId, transientStartupFailure } = input
    if (transientStartupFailure || this.isCompactionExempt(nowMs)) {
      return { state: this.getState(nowMs), changed: false, shouldAutoPause: false }
    }
    const normalizedBatchId = fanoutBatchId ?? undefined
    if (
      normalizedBatchId &&
      this.lastFailedDelegationRole === roleSlug &&
      this.lastFailedDelegationBatchId === normalizedBatchId
    ) {
      // Siblings inside the same parallel fan-out batch represent one dispatch attempt,
      // not repeated retry loops by the Lead agent.
      return { state: this.getState(nowMs), changed: false, shouldAutoPause: false }
    }
    if (this.lastFailedDelegationRole === roleSlug) {
      this.consecutiveDelegationFailures = Math.min(
        LOOP_BREAKER_MAX_REPEAT_COUNT,
        this.consecutiveDelegationFailures + 1,
      )
    } else {
      this.lastFailedDelegationRole = roleSlug
      this.consecutiveDelegationFailures = 1
    }
    this.lastFailedDelegationBatchId = normalizedBatchId
    if (nowMs < this.delegationJudgedUntilMs || nowMs < this.delegationCooldownUntilMs) {
      return { state: this.getState(nowMs), changed: false, shouldAutoPause: false }
    }
    if (this.consecutiveDelegationFailures >= this.policy.delegationFailureThreshold) {
      return this.escalate({
        reason: 'repeat_delegation_failure',
        roleSlug,
        toolName: 'delegate_role',
        repeatCount: this.consecutiveDelegationFailures,
        ownerScope: 'session',
        nowMs,
      })
    }
    return { state: this.getState(nowMs), changed: false, shouldAutoPause: false }
  }

  onDelegationSuccess(input: { readonly nowMs: number }): LoopBreakerDecision {
    this.lastFailedDelegationRole = undefined
    this.lastFailedDelegationBatchId = undefined
    this.consecutiveDelegationFailures = 0
    if (this.sessionAlert !== undefined) {
      this.sessionAlert = undefined
      if (this.status !== 'paused_for_user') {
        return this.syncProjectedWarning(input.nowMs)
      }
    }
    return { state: this.getState(input.nowMs), changed: false, shouldAutoPause: false }
  }

  getState(_nowMs?: number): LoopBreakerState {
    return {
      status: this.status,
      autoPauseEnabled: this.policy.autoPauseEnabled,
      ...(this.reason ? { reason: this.reason } : {}),
      ...(this.toolName ? { toolName: this.toolName } : {}),
      ...(this.roleSlug ? { roleSlug: this.roleSlug } : {}),
      ...(this.repeatCount !== undefined ? { repeatCount: this.repeatCount } : {}),
      ...(this.escalated ? { escalated: true } : {}),
      ...(this.sameCommandError ? { sameCommandError: true } : {}),
      ...(this.autoPauseTriggered ? { autoPauseTriggered: true } : {}),
      ...(this.updatedAtMs !== undefined
        ? { updatedAt: new Date(this.updatedAtMs).toISOString() }
        : {}),
    }
  }

  getLastAlert(): LoopBreakerAlertSnapshot | undefined {
    return this.lastAlert
  }

  private storeWarningRecord(input: {
    readonly reason: LoopBreakerReason
    readonly roleSlug: string
    readonly toolName: string
    readonly repeatCount: number
    readonly escalated: boolean
    readonly sameCommandError?: boolean | undefined
    readonly ownerScope: 'session' | 'run'
    readonly ownerRunId?: string | undefined
    readonly nowMs: number
  }): void {
    const safeTool = input.toolName.trim().slice(0, 120) || 'tool'
    const safeRole = input.roleSlug.trim().slice(0, 32) || 'lead'
    const boundedCount = Math.min(LOOP_BREAKER_MAX_REPEAT_COUNT, Math.max(1, input.repeatCount))
    const next: ActiveWarningRecord = {
      reason: input.reason,
      roleSlug: safeRole,
      toolName: safeTool,
      repeatCount: boundedCount,
      escalated: input.escalated,
      sameCommandError: Boolean(input.sameCommandError),
      updatedAtMs: input.nowMs,
    }
    if (input.ownerScope === 'session') {
      this.sessionAlert = next
      return
    }
    const streak = this.streakFor(input.ownerRunId)
    const existing = streak.activeAlert
    if (existing) {
      if (existing.escalated && !next.escalated) return
      if (
        existing.escalated === next.escalated &&
        warningReasonPriority(existing.reason) > warningReasonPriority(next.reason)
      ) {
        return
      }
    }
    streak.activeAlert = next
  }

  private syncProjectedWarning(nowMs: number): LoopBreakerDecision {
    let winner:
      | {
          readonly alert: ActiveWarningRecord
          readonly ownerScope: 'session' | 'run'
          readonly ownerRunId: string | undefined
          readonly rank: number
        }
      | undefined

    if (this.sessionAlert) {
      winner = {
        alert: this.sessionAlert,
        ownerScope: 'session',
        ownerRunId: undefined,
        rank: 3,
      }
    } else {
      for (const [runKey, streak] of this.runStreaks) {
        const alert = streak.activeAlert
        if (!alert) continue
        const rank = alert.escalated ? 2 : 1
        if (!winner) {
          winner = { alert, ownerScope: 'run', ownerRunId: runKey, rank }
          continue
        }
        if (rank !== winner.rank) {
          if (rank > winner.rank) {
            winner = { alert, ownerScope: 'run', ownerRunId: runKey, rank }
          }
          continue
        }
        const candReasonPrio = warningReasonPriority(alert.reason)
        const winReasonPrio = warningReasonPriority(winner.alert.reason)
        if (candReasonPrio !== winReasonPrio) {
          if (candReasonPrio > winReasonPrio) {
            winner = { alert, ownerScope: 'run', ownerRunId: runKey, rank }
          }
          continue
        }
        if (alert.updatedAtMs > winner.alert.updatedAtMs) {
          winner = { alert, ownerScope: 'run', ownerRunId: runKey, rank }
        }
      }
    }

    if (!winner) {
      return this.clearActiveAlert(nowMs)
    }

    const { alert, ownerScope, ownerRunId } = winner
    const changed =
      this.status !== 'warning' ||
      this.escalated !== alert.escalated ||
      this.reason !== alert.reason ||
      this.toolName !== alert.toolName ||
      this.roleSlug !== alert.roleSlug ||
      this.repeatCount !== alert.repeatCount ||
      this.sameCommandError !== alert.sameCommandError
    this.status = 'warning'
    this.escalated = alert.escalated
    this.sameCommandError = alert.sameCommandError
    this.reason = alert.reason
    this.toolName = alert.toolName
    this.roleSlug = alert.roleSlug
    this.repeatCount = alert.repeatCount
    this.alertOwnerScope = ownerScope
    this.alertOwnerRunId = ownerRunId
    this.autoPauseTriggered = false
    if (changed) {
      this.updatedAtMs = nowMs
      this.lastAlert = {
        status: 'warning',
        reason: alert.reason,
        toolName: alert.toolName,
        roleSlug: alert.roleSlug,
        repeatCount: alert.repeatCount,
        updatedAt: new Date(nowMs).toISOString(),
      }
    }
    return { state: this.getState(nowMs), changed, shouldAutoPause: false }
  }

  private warn(input: {
    readonly reason: LoopBreakerReason
    readonly roleSlug: string
    readonly toolName: string
    readonly repeatCount: number
    readonly sameCommandError?: boolean | undefined
    readonly ownerScope: 'session' | 'run'
    readonly ownerRunId?: string | undefined
    readonly nowMs: number
  }): LoopBreakerDecision {
    if (this.status === 'paused_for_user') {
      return { state: this.getState(input.nowMs), changed: false, shouldAutoPause: false }
    }
    this.storeWarningRecord({ ...input, escalated: false })
    return this.syncProjectedWarning(input.nowMs)
  }

  private escalate(input: {
    readonly reason: LoopBreakerReason
    readonly roleSlug: string
    readonly toolName: string
    readonly repeatCount: number
    readonly sameCommandError?: boolean | undefined
    readonly ownerScope: 'session' | 'run'
    readonly ownerRunId?: string | undefined
    readonly nowMs: number
  }): LoopBreakerDecision {
    if (this.status === 'paused_for_user') {
      return { state: this.getState(input.nowMs), changed: false, shouldAutoPause: false }
    }
    const shouldAutoPause = this.policy.autoPauseEnabled && !this.autoPauseTriggered
    if (this.sessionAlert && input.ownerScope === 'run') {
      if (!shouldAutoPause) {
        this.storeWarningRecord({ ...input, escalated: true })
        return this.syncProjectedWarning(input.nowMs)
      }
      this.pauseEpoch += 1
      this.status = 'paused_for_user'
      this.escalated = true
      this.autoPauseTriggered = true
      this.updatedAtMs = input.nowMs
      if (this.lastAlert) {
        this.lastAlert = {
          ...this.lastAlert,
          status: 'paused_for_user',
          updatedAt: new Date(input.nowMs).toISOString(),
        }
      }
      this.applyQuietHoldForReason(input.reason, input.nowMs + this.policy.quietHoldMs)
      return { state: this.getState(input.nowMs), changed: true, shouldAutoPause: true }
    }
    if (shouldAutoPause) {
      const safeTool = input.toolName.trim().slice(0, 120) || 'tool'
      const safeRole = input.roleSlug.trim().slice(0, 32) || 'lead'
      const boundedCount = Math.min(LOOP_BREAKER_MAX_REPEAT_COUNT, Math.max(1, input.repeatCount))
      const nextSameCommandError = Boolean(input.sameCommandError)
      this.pauseEpoch += 1
      this.status = 'paused_for_user'
      this.escalated = true
      this.sameCommandError = nextSameCommandError
      this.reason = input.reason
      this.toolName = safeTool
      this.roleSlug = safeRole
      this.repeatCount = boundedCount
      this.alertOwnerScope = input.ownerScope
      this.alertOwnerRunId = input.ownerScope === 'run' ? input.ownerRunId : undefined
      this.autoPauseTriggered = true
      this.updatedAtMs = input.nowMs
      this.lastAlert = {
        status: 'paused_for_user',
        reason: input.reason,
        toolName: safeTool,
        roleSlug: safeRole,
        repeatCount: boundedCount,
        updatedAt: new Date(input.nowMs).toISOString(),
      }
      this.applyQuietHoldForReason(input.reason, input.nowMs + this.policy.quietHoldMs)
      return { state: this.getState(input.nowMs), changed: true, shouldAutoPause: true }
    }
    this.storeWarningRecord({ ...input, escalated: true })
    return this.syncProjectedWarning(input.nowMs)
  }

  private clearActiveAlert(nowMs: number): LoopBreakerDecision {
    const changed = this.status !== 'healthy'
    this.status = 'healthy'
    this.escalated = false
    this.sameCommandError = false
    this.reason = undefined
    this.toolName = undefined
    this.roleSlug = undefined
    this.repeatCount = undefined
    this.alertOwnerScope = 'none'
    this.alertOwnerRunId = undefined
    this.autoPauseTriggered = false
    if (changed) {
      this.updatedAtMs = nowMs
      if (this.lastAlert && !this.lastAlert.clearedAt) {
        this.lastAlert = {
          ...this.lastAlert,
          clearedAt: new Date(nowMs).toISOString(),
        }
      }
    }
    return { state: this.getState(nowMs), changed, shouldAutoPause: false }
  }
}
