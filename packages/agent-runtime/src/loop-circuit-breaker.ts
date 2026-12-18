import type { LoopBreakerReason, LoopBreakerState } from '@pact/contracts'

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

function encodeUtf8(input: string): Uint8Array {
  const bytes: number[] = []
  for (let i = 0; i < input.length; i += 1) {
    let codePoint = input.charCodeAt(i)
    if (codePoint >= 0xd800 && codePoint <= 0xdbff && i + 1 < input.length) {
      const next = input.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        codePoint = ((codePoint - 0xd800) << 10) + (next - 0xdc00) + 0x10000
        i += 1
      }
    }
    if (codePoint <= 0x7f) {
      bytes.push(codePoint)
    } else if (codePoint <= 0x7ff) {
      bytes.push(0xc0 | (codePoint >> 6), 0x80 | (codePoint & 0x3f))
    } else if (codePoint <= 0xffff) {
      bytes.push(
        0xe0 | (codePoint >> 12),
        0x80 | ((codePoint >> 6) & 0x3f),
        0x80 | (codePoint & 0x3f),
      )
    } else {
      bytes.push(
        0xf0 | (codePoint >> 18),
        0x80 | ((codePoint >> 12) & 0x3f),
        0x80 | ((codePoint >> 6) & 0x3f),
        0x80 | (codePoint & 0x3f),
      )
    }
  }
  return Uint8Array.from(bytes)
}

function sha256Hex(input: string): string {
  const data = encodeUtf8(input)
  const bitLen = data.length * 8
  const paddedLen = Math.ceil((data.length + 9) / 64) * 64
  const padded = new Uint8Array(paddedLen)
  padded.set(data)
  padded[data.length] = 0x80
  const view = new DataView(padded.buffer)
  const hiBits = Math.floor(bitLen / 0x100000000)
  const loBits = bitLen >>> 0
  view.setUint32(paddedLen - 8, hiBits, false)
  view.setUint32(paddedLen - 4, loBits, false)

  let h0 = 0x6a09e667
  let h1 = 0xbb67ae85
  let h2 = 0x3c6ef372
  let h3 = 0xa54ff53a
  let h4 = 0x510e527f
  let h5 = 0x9b05688c
  let h6 = 0x1f83d9ab
  let h7 = 0x5be0cd19

  const w = new Uint32Array(64)
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false)
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15]!
      const w2 = w[i - 2]!
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3)
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10)
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0
    }

    let a = h0
    let b = h1
    let c = h2
    let d = h3
    let e = h4
    let f = h5
    let g = h6
    let h = h7

    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))
      const ch = (e & f) ^ (~e & g)
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const temp2 = (S0 + maj) >>> 0

      h = g
      g = f
      f = e
      e = (d + temp1) >>> 0
      d = c
      c = b
      b = a
      a = (temp1 + temp2) >>> 0
    }

    h0 = (h0 + a) >>> 0
    h1 = (h1 + b) >>> 0
    h2 = (h2 + c) >>> 0
    h3 = (h3 + d) >>> 0
    h4 = (h4 + e) >>> 0
    h5 = (h5 + f) >>> 0
    h6 = (h6 + g) >>> 0
    h7 = (h7 + h) >>> 0
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7].map((word) => word.toString(16).padStart(8, '0')).join('')
}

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
  errorWarningThreshold: 3,
  errorEscalationThreshold: 5,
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
  if (serialized.length > LOOP_BREAKER_MAX_KEY_SOURCE_CHARS) {
    serialized = serialized.slice(0, LOOP_BREAKER_MAX_KEY_SOURCE_CHARS)
  }
  return sha256Hex(serialized)
}

const DEFAULT_BREAKER_RUN_KEY = '__session__'
const MAX_TRACKED_BREAKER_RUNS = 32
const MAX_IN_FLIGHT_BREAKER_TOOLS = 128

interface InFlightToolRecord {
  readonly generation: number
  readonly startWaveEpoch: number
  readonly compactionExempt: boolean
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

interface RunBreakerStreak {
  lastToolKey: string | undefined
  repeatToolCount: number
  consecutiveErrorCount: number
  errorWaveEpoch: number
  resetGeneration: number
  inFlightTools: Map<string, InFlightToolRecord>
  compactionStartedAtMs: number | undefined
  compactionEndedAtMs: number | undefined
}

/**
 * Zero-I/O pure-policy loop circuit breaker with injectable timestamps.
 * Tracks tool/error/compaction streaks per `runId` so parallel read-only fan-out specialists
 * never cross-contaminate or falsely clear sibling streaks, while keeping
 * `repeat_delegation_failure` session-owned.
 * Default mode is warning-only (`autoPauseEnabled: false`); escalating to
 * `paused_for_user` only requests graceful stop when `autoPauseEnabled` is explicitly enabled.
 */
export class LoopCircuitBreaker {
  private policy: LoopCircuitBreakerPolicy
  private readonly runStreaks = new Map<string, RunBreakerStreak>()
  private lastFailedDelegationRole: string | undefined
  private lastFailedDelegationBatchId: string | undefined
  private consecutiveDelegationFailures = 0

  private loopJudgedUntilMs = 0
  private errorJudgedUntilMs = 0
  private warningCooldownUntilMs = 0

  private status: LoopBreakerState['status'] = 'healthy'
  private reason: LoopBreakerReason | undefined
  private toolName: string | undefined
  private roleSlug: string | undefined
  private repeatCount: number | undefined
  private alertOwnerScope: 'none' | 'session' | 'run' = 'none'
  private alertOwnerRunId: string | undefined
  private autoPauseTriggered = false
  private updatedAtMs: number | undefined
  private lastAlert: LoopBreakerAlertSnapshot | undefined

  constructor(policy: Partial<LoopCircuitBreakerPolicy> = {}) {
    this.policy = { ...DEFAULT_LOOP_CIRCUIT_BREAKER_POLICY, ...policy }
  }

  private recordInFlightTool(
    streak: RunBreakerStreak,
    toolCallId: string | undefined,
    compactionExempt: boolean,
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
    })
  }

  private resetAllRunStreaksPreservingInFlight(): void {
    for (const [key, streak] of this.runStreaks) {
      streak.lastToolKey = undefined
      streak.repeatToolCount = 0
      streak.consecutiveErrorCount = 0
      streak.resetGeneration += 1
      if (
        streak.inFlightTools.size === 0 &&
        streak.compactionStartedAtMs === undefined &&
        streak.compactionEndedAtMs === undefined
      ) {
        this.runStreaks.delete(key)
      }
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
      errorWaveEpoch: 0,
      resetGeneration: 0,
      inFlightTools: new Map(),
      compactionStartedAtMs: undefined,
      compactionEndedAtMs: undefined,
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
      return this.clearActiveAlert(nowMs)
    }
    if (this.alertOwnerScope === 'run' && this.alertOwnerRunId === key) {
      return this.clearActiveAlert(nowMs)
    }
    return { state: this.getState(nowMs), changed: false, shouldAutoPause: false }
  }

  onCompactionEnd(nowMs: number, runId?: string): LoopBreakerDecision {
    const key = runId || DEFAULT_BREAKER_RUN_KEY
    const streak = this.streakFor(key)
    streak.compactionStartedAtMs = undefined
    streak.compactionEndedAtMs = nowMs
    streak.lastToolKey = undefined
    streak.repeatToolCount = 0
    streak.consecutiveErrorCount = 0
    streak.resetGeneration += 1
    if (runId === undefined) {
      this.lastFailedDelegationRole = undefined
      this.lastFailedDelegationBatchId = undefined
      this.consecutiveDelegationFailures = 0
      return this.clearActiveAlert(nowMs)
    }
    if (this.alertOwnerScope === 'run' && this.alertOwnerRunId === key) {
      return this.clearActiveAlert(nowMs)
    }
    return { state: this.getState(nowMs), changed: false, shouldAutoPause: false }
  }

  onRunFinished(runId: string, nowMs: number): LoopBreakerDecision {
    this.runStreaks.delete(runId)
    if (
      this.status === 'warning' &&
      this.alertOwnerScope === 'run' &&
      this.alertOwnerRunId === runId
    ) {
      return this.clearActiveAlert(nowMs)
    }
    return { state: this.getState(nowMs), changed: false, shouldAutoPause: false }
  }

  onUserPromptOrSteer(nowMs: number): LoopBreakerDecision {
    this.resetAllRunStreaksPreservingInFlight()
    this.lastFailedDelegationRole = undefined
    this.lastFailedDelegationBatchId = undefined
    this.consecutiveDelegationFailures = 0
    this.loopJudgedUntilMs = 0
    this.errorJudgedUntilMs = 0
    this.warningCooldownUntilMs = 0
    return this.clearActiveAlert(nowMs)
  }

  onDistinctProgress(nowMs: number): LoopBreakerDecision {
    this.resetAllRunStreaksPreservingInFlight()
    this.lastFailedDelegationRole = undefined
    this.lastFailedDelegationBatchId = undefined
    this.consecutiveDelegationFailures = 0
    return this.clearActiveAlert(nowMs)
  }

  onUserAction(action: 'ignore' | 'continue' | 'dismiss', nowMs: number): LoopBreakerDecision {
    const holdUntil = nowMs + this.policy.quietHoldMs
    const cooldownUntil = nowMs + this.policy.warningCooldownMs
    if (this.reason === 'repeat_error') {
      this.errorJudgedUntilMs = Math.max(this.errorJudgedUntilMs, holdUntil)
    } else {
      this.loopJudgedUntilMs = Math.max(this.loopJudgedUntilMs, holdUntil)
    }
    if (action === 'ignore' || action === 'dismiss') {
      this.warningCooldownUntilMs = Math.max(this.warningCooldownUntilMs, cooldownUntil)
    }
    this.resetAllRunStreaksPreservingInFlight()
    this.lastFailedDelegationRole = undefined
    this.lastFailedDelegationBatchId = undefined
    this.consecutiveDelegationFailures = 0
    return this.clearActiveAlert(nowMs)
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
    this.recordInFlightTool(streak, toolCallId, exempt)
    if (exempt) {
      return { state: this.getState(nowMs), changed: false, shouldAutoPause: false }
    }
    const key = argSignature ?? canonicalToolKey(toolName, args)
    if (key === streak.lastToolKey) {
      streak.repeatToolCount = Math.min(LOOP_BREAKER_MAX_REPEAT_COUNT, streak.repeatToolCount + 1)
    } else {
      streak.lastToolKey = key
      streak.repeatToolCount = 1
      if (
        this.status === 'warning' &&
        this.reason === 'repeat_tool' &&
        this.alertOwnerScope === 'run' &&
        this.alertOwnerRunId === runKey
      ) {
        return this.clearActiveAlert(nowMs)
      }
      return { state: this.getState(nowMs), changed: false, shouldAutoPause: false }
    }

    if (nowMs < this.loopJudgedUntilMs || nowMs < this.warningCooldownUntilMs) {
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
    this.recordInFlightTool(streak, toolCallId, exempt)
    if (exempt) {
      return { state: this.getState(nowMs), changed: false, shouldAutoPause: false }
    }
    streak.lastToolKey = undefined
    streak.repeatToolCount = 0
    if (
      this.status === 'warning' &&
      this.reason === 'repeat_tool' &&
      this.alertOwnerScope === 'run' &&
      this.alertOwnerRunId === runKey
    ) {
      return this.clearActiveAlert(nowMs)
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
    readonly nowMs: number
  }): LoopBreakerDecision {
    const { runId, toolCallId, roleSlug, toolName, nowMs } = input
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
    if (nowMs < this.errorJudgedUntilMs || nowMs < this.warningCooldownUntilMs) {
      return { state: this.getState(nowMs), changed: false, shouldAutoPause: false }
    }
    if (streak.consecutiveErrorCount >= this.policy.errorEscalationThreshold) {
      return this.escalate({
        reason: 'repeat_error',
        roleSlug,
        toolName,
        repeatCount: streak.consecutiveErrorCount,
        ownerScope: 'run',
        ownerRunId: runKey,
        nowMs,
      })
    }
    if (streak.consecutiveErrorCount >= this.policy.errorWarningThreshold) {
      return this.warn({
        reason: 'repeat_error',
        roleSlug,
        toolName,
        repeatCount: streak.consecutiveErrorCount,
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
    if (
      this.status === 'warning' &&
      this.reason === 'repeat_error' &&
      this.alertOwnerScope === 'run' &&
      this.alertOwnerRunId === runKey
    ) {
      return this.clearActiveAlert(nowMs)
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
    if (nowMs < this.loopJudgedUntilMs || nowMs < this.warningCooldownUntilMs) {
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
    if (
      this.status === 'warning' &&
      this.reason === 'repeat_delegation_failure' &&
      this.alertOwnerScope === 'session'
    ) {
      return this.clearActiveAlert(input.nowMs)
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
      ...(this.autoPauseTriggered ? { autoPauseTriggered: true } : {}),
      ...(this.updatedAtMs !== undefined
        ? { updatedAt: new Date(this.updatedAtMs).toISOString() }
        : {}),
    }
  }

  getLastAlert(): LoopBreakerAlertSnapshot | undefined {
    return this.lastAlert
  }

  private warn(input: {
    readonly reason: LoopBreakerReason
    readonly roleSlug: string
    readonly toolName: string
    readonly repeatCount: number
    readonly ownerScope: 'session' | 'run'
    readonly ownerRunId?: string | undefined
    readonly nowMs: number
  }): LoopBreakerDecision {
    if (this.status === 'paused_for_user') {
      return { state: this.getState(input.nowMs), changed: false, shouldAutoPause: false }
    }
    const safeTool = input.toolName.trim().slice(0, 120) || 'tool'
    const safeRole = input.roleSlug.trim().slice(0, 32) || 'lead'
    const boundedCount = Math.min(LOOP_BREAKER_MAX_REPEAT_COUNT, Math.max(1, input.repeatCount))
    const changed =
      this.status !== 'warning' ||
      this.reason !== input.reason ||
      this.toolName !== safeTool ||
      this.roleSlug !== safeRole ||
      this.repeatCount !== boundedCount
    this.status = 'warning'
    this.reason = input.reason
    this.toolName = safeTool
    this.roleSlug = safeRole
    this.repeatCount = boundedCount
    this.alertOwnerScope = input.ownerScope
    this.alertOwnerRunId = input.ownerScope === 'run' ? input.ownerRunId : undefined
    this.autoPauseTriggered = false
    this.updatedAtMs = input.nowMs
    this.lastAlert = {
      status: 'warning',
      reason: input.reason,
      toolName: safeTool,
      roleSlug: safeRole,
      repeatCount: boundedCount,
      updatedAt: new Date(input.nowMs).toISOString(),
    }
    return { state: this.getState(input.nowMs), changed, shouldAutoPause: false }
  }

  private escalate(input: {
    readonly reason: LoopBreakerReason
    readonly roleSlug: string
    readonly toolName: string
    readonly repeatCount: number
    readonly ownerScope: 'session' | 'run'
    readonly ownerRunId?: string | undefined
    readonly nowMs: number
  }): LoopBreakerDecision {
    const shouldAutoPause = this.policy.autoPauseEnabled && !this.autoPauseTriggered
    if (
      this.status === 'paused_for_user' &&
      this.alertOwnerScope === 'session' &&
      input.ownerScope === 'run'
    ) {
      if (!shouldAutoPause) {
        return { state: this.getState(input.nowMs), changed: false, shouldAutoPause: false }
      }
      this.autoPauseTriggered = true
      this.updatedAtMs = input.nowMs
      if (this.lastAlert) {
        this.lastAlert = {
          ...this.lastAlert,
          status: 'paused_for_user',
          updatedAt: new Date(input.nowMs).toISOString(),
        }
      }
      if (input.reason === 'repeat_error') {
        this.errorJudgedUntilMs = Math.max(
          this.errorJudgedUntilMs,
          input.nowMs + this.policy.quietHoldMs,
        )
      } else {
        this.loopJudgedUntilMs = Math.max(
          this.loopJudgedUntilMs,
          input.nowMs + this.policy.quietHoldMs,
        )
      }
      return { state: this.getState(input.nowMs), changed: true, shouldAutoPause: true }
    }
    const safeTool = input.toolName.trim().slice(0, 120) || 'tool'
    const safeRole = input.roleSlug.trim().slice(0, 32) || 'lead'
    const boundedCount = Math.min(LOOP_BREAKER_MAX_REPEAT_COUNT, Math.max(1, input.repeatCount))
    const changed =
      this.status !== 'paused_for_user' ||
      this.reason !== input.reason ||
      this.toolName !== safeTool ||
      this.roleSlug !== safeRole ||
      this.repeatCount !== boundedCount ||
      shouldAutoPause
    this.status = 'paused_for_user'
    this.reason = input.reason
    this.toolName = safeTool
    this.roleSlug = safeRole
    this.repeatCount = boundedCount
    this.alertOwnerScope = input.ownerScope
    this.alertOwnerRunId = input.ownerScope === 'run' ? input.ownerRunId : undefined
    this.updatedAtMs = input.nowMs
    this.lastAlert = {
      status: 'paused_for_user',
      reason: input.reason,
      toolName: safeTool,
      roleSlug: safeRole,
      repeatCount: boundedCount,
      updatedAt: new Date(input.nowMs).toISOString(),
    }
    if (shouldAutoPause) {
      this.autoPauseTriggered = true
      if (input.reason === 'repeat_error') {
        this.errorJudgedUntilMs = Math.max(
          this.errorJudgedUntilMs,
          input.nowMs + this.policy.quietHoldMs,
        )
      } else {
        this.loopJudgedUntilMs = Math.max(
          this.loopJudgedUntilMs,
          input.nowMs + this.policy.quietHoldMs,
        )
      }
    }
    return { state: this.getState(input.nowMs), changed, shouldAutoPause }
  }

  private clearActiveAlert(nowMs: number): LoopBreakerDecision {
    const changed = this.status !== 'healthy'
    this.status = 'healthy'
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
