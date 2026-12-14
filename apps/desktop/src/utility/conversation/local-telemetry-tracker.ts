import { LEAD_ROLE_ID, type AgentRun, type DiagnosticEvent } from '@pact/contracts'

import { recordDiagnostic } from '../../diagnostics/utility-log'

const MAX_TRACKED_RUNS = 64
const MAX_TRACKED_FANOUT_BATCHES = 32
const MAX_SETTLED_FANOUT_IDS = 128
const VALID_ROLE_SLUG = /^[a-z0-9_-]{1,64}$/u

interface TrackedRunTiming {
  readonly startedAt: number
  firstTokenAt: number | undefined
}

interface TrackedFanoutTiming {
  readonly startedAt: number
  peakActiveCount: number
}

let enabled = false
const runTimings = new Map<string, TrackedRunTiming>()
const fanoutTimings = new Map<string, TrackedFanoutTiming>()
const settledFanoutIds = new Set<string>()

function evictOldestIfNeeded<K, V>(map: Map<K, V>, maxSize: number): void {
  while (map.size >= maxSize) {
    const oldestKey = map.keys().next().value
    if (oldestKey === undefined) break
    map.delete(oldestKey)
  }
}

function recordSettledFanoutId(fanoutBatchId: string): void {
  if (settledFanoutIds.size >= MAX_SETTLED_FANOUT_IDS) {
    const oldest = settledFanoutIds.values().next().value
    if (oldest !== undefined) settledFanoutIds.delete(oldest)
  }
  settledFanoutIds.add(fanoutBatchId)
}

/**
 * Enables or disables Utility-side high-value telemetry summary emission.
 * Strictly gated by Main's validated `local-telemetry.json` (`argv[9] === '1'`).
 * When disabled, all hooks short-circuit immediately with zero allocations and zero emitted logs.
 */
export function configureLocalTelemetryTracker(active: boolean): void {
  enabled = active
  if (!active) {
    runTimings.clear()
    fanoutTimings.clear()
    settledFanoutIds.clear()
  }
}

export function isLocalTelemetryTrackerEnabled(): boolean {
  return enabled
}

export function noteLocalTelemetryRunStarted(runId: string, now?: number): void {
  if (!enabled) return
  if (!runTimings.has(runId)) {
    evictOldestIfNeeded(runTimings, MAX_TRACKED_RUNS)
    runTimings.set(runId, { startedAt: now ?? Date.now(), firstTokenAt: undefined })
  }
}

export function noteLocalTelemetryFirstOutput(runId: string, now?: number): void {
  if (!enabled) return
  const tracked = runTimings.get(runId)
  if (tracked && tracked.firstTokenAt === undefined) {
    tracked.firstTokenAt = now ?? Date.now()
  }
}

export function observeLocalTelemetryExecutionStart(
  run: Pick<AgentRun, 'id' | 'fanoutBatchId'>,
  getActiveSessionRunCount: () => number,
): void {
  if (!enabled) return
  noteLocalTelemetryRunStarted(run.id)
  if (run.fanoutBatchId) {
    noteLocalTelemetryFanoutActivity(run.fanoutBatchId, getActiveSessionRunCount())
  }
}

export function observeLocalTelemetryDelta(
  runId: string,
  fact: { readonly type: string; readonly text?: string | undefined },
): void {
  if (!enabled) return
  if (fact.type === 'text.delta' && typeof fact.text === 'string' && fact.text.length > 0) {
    noteLocalTelemetryFirstOutput(runId)
  }
}

export function observeLocalTelemetrySettledFanoutBatches(input: {
  readonly sessionId: string
  readonly fanoutBatchIds: readonly string[]
  readonly inactive: boolean
  readonly listActiveExecutions: () => readonly {
    readonly run: { readonly fanoutBatchId?: string | null | undefined }
  }[]
  readonly hasActivePreparation: (batchId: string) => boolean
  readonly hasBatchDraining: (batchId: string) => boolean
  readonly listSiblings: (batchId: string) => readonly { readonly status: string }[]
  readonly isUnsettled: (sibling: { readonly status: string }) => boolean
}): void {
  if (!enabled || input.inactive || input.fanoutBatchIds.length === 0) return
  try {
    const activeExecutions = input.listActiveExecutions()
    for (const fanoutBatchId of new Set(input.fanoutBatchIds)) {
      if (activeExecutions.some((entry) => entry.run.fanoutBatchId === fanoutBatchId)) continue
      if (input.hasActivePreparation(fanoutBatchId)) continue
      if (input.hasBatchDraining(fanoutBatchId)) continue
      const siblings = input.listSiblings(fanoutBatchId)
      if (siblings.length === 0 || siblings.some(input.isUnsettled)) continue
      emitLocalTelemetryFanoutSettled(input.sessionId, fanoutBatchId, siblings)
    }
  } catch {
    /* Optional local telemetry observation must never disrupt Stop, prep completion, or quit. */
  }
}

export function emitLocalTelemetryRunSettled(
  run: AgentRun,
  emit: (event: DiagnosticEvent) => void = recordDiagnostic,
  now?: number,
): void {
  if (!enabled) return
  const tracked = runTimings.get(run.id)
  runTimings.delete(run.id)

  if (run.status !== 'completed' && run.status !== 'failed' && run.status !== 'interrupted') {
    return
  }

  const roleKind: 'lead' | 'read_only_role' | 'write_role' =
    (run.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID
      ? 'lead'
      : run.turnWriteAccess === 'read_only'
        ? 'read_only_role'
        : 'write_role'
  const roleSlug =
    typeof run.roleSlug === 'string' && VALID_ROLE_SLUG.test(run.roleSlug)
      ? run.roleSlug
      : undefined
  const firstTokenMs =
    tracked && tracked.firstTokenAt !== undefined
      ? Math.max(0, tracked.firstTokenAt - tracked.startedAt)
      : undefined
  const usage = run.usage
  const durationMs =
    typeof usage?.durationMs === 'number' && usage.durationMs >= 0
      ? Math.round(usage.durationMs)
      : tracked
        ? Math.max(0, (now ?? Date.now()) - tracked.startedAt)
        : undefined
  const phase =
    run.status === 'completed'
      ? 'completed'
      : run.status === 'interrupted'
        ? 'interrupted'
        : 'failed'

  emit({
    operation: 'send',
    phase,
    level: run.status === 'failed' ? 'warn' : 'info',
    sessionId: run.sessionId,
    runId: run.id,
    agentId: run.agentId,
    ...(durationMs !== undefined ? { durationMs } : {}),
    runTelemetry: {
      roleKind,
      ...(roleSlug ? { roleSlug } : {}),
      ...(run.fanoutBatchId ? { fanoutBatchId: run.fanoutBatchId } : {}),
      ...(run.delegationId ? { delegationId: run.delegationId } : {}),
      status: run.status,
      dispatchPhase: run.dispatchPhase ?? 'not_sent',
      ...(run.nativeOutcome ? { nativeOutcome: run.nativeOutcome } : {}),
      nativeEffectsState: run.nativeEffectsState ?? 'unknown',
      attemptCount: Math.max(0, run.attemptCount),
      ...(firstTokenMs !== undefined ? { firstTokenMs } : {}),
      ...(typeof usage?.inputTokens === 'number' && usage.inputTokens >= 0
        ? { inputTokens: Math.round(usage.inputTokens) }
        : {}),
      ...(typeof usage?.outputTokens === 'number' && usage.outputTokens >= 0
        ? { outputTokens: Math.round(usage.outputTokens) }
        : {}),
      ...(typeof usage?.cacheReadTokens === 'number' && usage.cacheReadTokens >= 0
        ? { cacheReadTokens: Math.round(usage.cacheReadTokens) }
        : {}),
    },
  })
}

export function noteLocalTelemetryFanoutActivity(
  fanoutBatchId: string,
  activeCount: number,
  now?: number,
): void {
  if (!enabled) return
  const existing = fanoutTimings.get(fanoutBatchId)
  if (existing) {
    if (activeCount > existing.peakActiveCount) {
      existing.peakActiveCount = activeCount
    }
    return
  }
  evictOldestIfNeeded(fanoutTimings, MAX_TRACKED_FANOUT_BATCHES)
  fanoutTimings.set(fanoutBatchId, {
    startedAt: now ?? Date.now(),
    peakActiveCount: Math.max(1, activeCount),
  })
}

/**
 * Emits at most one summary per `fanoutBatchId` once all siblings and preparations settle.
 * Deferred Lead-resume retries are idempotently ignored; untracked post-restart batches omit
 * `wallMs` and `peakActiveCount` rather than fabricating zero/one metrics.
 */
export function emitLocalTelemetryFanoutSettled(
  sessionId: string,
  fanoutBatchId: string,
  siblings: readonly { readonly status: string }[],
  emit: (event: DiagnosticEvent) => void = recordDiagnostic,
  now?: number,
): void {
  if (!enabled || settledFanoutIds.has(fanoutBatchId)) return
  recordSettledFanoutId(fanoutBatchId)

  const tracked = fanoutTimings.get(fanoutBatchId)
  fanoutTimings.delete(fanoutBatchId)

  let completedCount = 0
  let failedCount = 0
  let declinedCount = 0
  let cancelledCount = 0
  for (const sibling of siblings) {
    if (sibling.status === 'completed') completedCount += 1
    else if (sibling.status === 'failed') failedCount += 1
    else if (sibling.status === 'declined') declinedCount += 1
    else if (sibling.status === 'cancelled') cancelledCount += 1
  }

  const wallMs = tracked ? Math.max(0, (now ?? Date.now()) - tracked.startedAt) : undefined
  const peakActiveCount = tracked ? tracked.peakActiveCount : undefined

  emit({
    operation: 'delegation',
    phase: 'completed',
    level: failedCount > 0 ? 'warn' : 'info',
    sessionId,
    ...(wallMs !== undefined ? { durationMs: wallMs } : {}),
    count: siblings.length,
    fanoutTelemetry: {
      fanoutBatchId,
      totalSiblings: siblings.length,
      completedCount,
      failedCount,
      declinedCount,
      cancelledCount,
      ...(peakActiveCount !== undefined ? { peakActiveCount } : {}),
      ...(wallMs !== undefined ? { wallMs } : {}),
    },
  })
}
