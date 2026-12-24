import { createRunStopAbortReason, LoopCircuitBreaker } from '@pact/agent-runtime'
import {
  sanitizeTelemetryToolName,
  type LocalTelemetrySessionState,
  type LoopBreakerActionInput,
  type LoopBreakerActionResult,
  type LoopBreakerState,
  type NormalizedAgentEvent,
  type RpcResult,
  type RuntimeAgentId,
  type SessionUsageGetInput,
  type SessionUsageSnapshot,
} from '@pact/contracts'

import type { ConversationRuntimeCore } from './conversation-runtime-core'

import { recordDiagnostic } from '../../diagnostics/utility-log'

const MAX_LOOP_BREAKERS = 64
const MAX_RECENT_COMPACTIONS = 128
const MAX_SETTLED_DELEGATION_BREAKER_IDS = 256
const MAX_SEEN_BREAKER_TOOL_IDS = 512
const RECENT_COMPACTION_TTL_MS = 5 * 60_000

function claimBoundedBreakerKey(set: Set<string>, key: string, maxItems: number): boolean {
  if (set.has(key)) return false
  if (set.size >= maxItems) {
    const oldest = set.values().next().value
    if (oldest !== undefined) set.delete(oldest)
  }
  set.add(key)
  return true
}

function recordRecentCompaction(
  core: ConversationRuntimeCore,
  sessionId: string,
  roleId: string,
  nowMs: number,
): void {
  const key = `${sessionId}:${roleId}`
  core.recentCompactions.delete(key)
  if (core.recentCompactions.size >= MAX_RECENT_COMPACTIONS) {
    const oldest = core.recentCompactions.keys().next().value
    if (oldest !== undefined) core.recentCompactions.delete(oldest)
  }
  core.recentCompactions.set(key, nowMs)
}

function recordLoopBreakerTransition(
  sessionId: string,
  previousStatus: LoopBreakerState['status'],
  previousEscalated: boolean,
  decision: { readonly changed: boolean; readonly state: LoopBreakerState },
  context?: { readonly runId?: string | undefined; readonly agentId?: RuntimeAgentId | undefined },
): void {
  if (
    !decision.changed ||
    (previousStatus === decision.state.status &&
      previousEscalated === Boolean(decision.state.escalated))
  ) {
    return
  }
  recordDiagnostic({
    operation: 'loop_breaker',
    phase:
      decision.state.status === 'paused_for_user'
        ? 'blocked'
        : decision.state.status === 'warning'
          ? 'started'
          : 'completed',
    level: decision.state.status === 'healthy' ? 'info' : 'warn',
    ...(context?.runId ? { scope: 'run' as const, runId: context.runId } : {}),
    sessionId,
    ...(context?.agentId ? { agentId: context.agentId } : {}),
    ...(decision.state.repeatCount !== undefined ? { count: decision.state.repeatCount } : {}),
  })
}

function publishLoopBreakerIfChanged(
  core: ConversationRuntimeCore,
  sessionId: string,
  previousStatus: LoopBreakerState['status'],
  previousEscalated: boolean,
  decision: { readonly changed: boolean; readonly state: LoopBreakerState },
  context?: { readonly runId?: string | undefined; readonly agentId?: RuntimeAgentId | undefined },
): void {
  if (!decision.changed) return
  recordLoopBreakerTransition(sessionId, previousStatus, previousEscalated, decision, context)
  const patch = core.conversations.metadataPatch(sessionId)
  patch.loopBreaker = decision.state
  core.publish(patch)
}

export function readSessionLoopBreakerTelemetry(
  core: ConversationRuntimeCore,
  sessionId: string | null,
): LocalTelemetrySessionState['loopBreaker'] {
  if (!sessionId) return null
  const breaker = core.loopBreakers.get(sessionId)
  if (!breaker) return null
  const state = breaker.getState(Date.now())
  const alert = breaker.getLastAlert()
  return {
    status: state.status,
    autoPauseEnabled: state.autoPauseEnabled,
    reason: state.reason ?? null,
    toolName: sanitizeTelemetryToolName(state.toolName),
    roleSlug: state.roleSlug?.slice(0, 128) ?? null,
    repeatCount: state.repeatCount ?? null,
    updatedAt: state.updatedAt ?? null,
    lastAlert: alert
      ? {
          status: alert.status,
          reason: alert.reason ?? null,
          toolName: sanitizeTelemetryToolName(alert.toolName),
          roleSlug: alert.roleSlug?.slice(0, 128) ?? null,
          repeatCount: alert.repeatCount ?? null,
          updatedAt: alert.updatedAt,
          clearedAt: alert.clearedAt ?? null,
        }
      : null,
  }
}

export function loopBreakerForSession(
  core: ConversationRuntimeCore,
  sessionId: string,
): LoopCircuitBreaker {
  const existing = core.loopBreakers.get(sessionId)
  if (existing) {
    core.loopBreakers.delete(sessionId)
    core.loopBreakers.set(sessionId, existing)
    return existing
  }
  if (core.loopBreakers.size >= MAX_LOOP_BREAKERS) {
    let evictKey: string | undefined
    for (const candidate of core.loopBreakers.keys()) {
      if (!core.activeExecutions.hasAnyExecution(candidate)) {
        evictKey = candidate
        break
      }
    }
    evictKey ??= core.loopBreakers.keys().next().value
    if (evictKey !== undefined) core.loopBreakers.delete(evictKey)
  }
  const created = new LoopCircuitBreaker()
  core.loopBreakers.set(sessionId, created)
  return created
}

export function loopBreakerStateForSession(
  core: ConversationRuntimeCore,
  sessionId: string,
): LoopBreakerState | undefined {
  const breaker = core.loopBreakers.get(sessionId)
  if (!breaker) return undefined
  return breaker.getState(Date.now())
}

export function observeSessionBreakerEvent(
  core: ConversationRuntimeCore,
  sessionId: string,
  runId: string,
  roleId: string,
  roleSlug: string,
  event: NormalizedAgentEvent,
): void {
  if (core.disposed) return
  const nowMs = Date.now()
  if (event.type === 'run.usage.updated') {
    if (event.compacted) recordRecentCompaction(core, sessionId, roleId, nowMs)
    return
  }
  if (
    event.type !== 'tool.started' &&
    event.type !== 'tool.completed' &&
    event.type !== 'run.compaction'
  ) {
    return
  }
  const breaker = loopBreakerForSession(core, sessionId)
  const prevState = breaker.getState(nowMs)
  const previousStatus = prevState.status
  const previousEscalated = Boolean(prevState.escalated)
  let decision: ReturnType<LoopCircuitBreaker['onToolCall']> | undefined
  if (event.type === 'tool.started') {
    if (
      !claimBoundedBreakerKey(
        core.seenBreakerToolStarts,
        `${runId}:${event.toolCallId}`,
        MAX_SEEN_BREAKER_TOOL_IDS,
      )
    ) {
      return
    }
    decision = event.argSignature
      ? breaker.onToolCall({
          runId,
          toolCallId: event.toolCallId,
          roleSlug,
          toolName: event.toolName,
          argSignature: event.argSignature,
          nowMs,
        })
      : breaker.onUnsignedToolCall(nowMs, runId, event.toolCallId)
  } else if (event.type === 'tool.completed') {
    if (
      !claimBoundedBreakerKey(
        core.seenBreakerToolEnds,
        `${runId}:${event.toolCallId}`,
        MAX_SEEN_BREAKER_TOOL_IDS,
      )
    ) {
      return
    }
    if (event.outcome === 'failed') {
      decision = breaker.onToolError({
        runId,
        toolCallId: event.toolCallId,
        roleSlug,
        toolName: event.toolName,
        nowMs,
      })
    } else if (event.outcome === 'completed') {
      decision = breaker.onToolSuccess(nowMs, runId, event.toolCallId)
    } else {
      breaker.onToolInterrupted(runId, event.toolCallId)
    }
  } else if (event.phase === 'started') {
    decision = breaker.onCompactionStart(nowMs, runId)
  } else {
    recordRecentCompaction(core, sessionId, roleId, nowMs)
    decision = breaker.onCompactionEnd(nowMs, runId)
  }
  if (!decision) return
  const agentId = decision.changed ? core.conversations.findRun(runId)?.agentId : undefined
  publishLoopBreakerIfChanged(core, sessionId, previousStatus, previousEscalated, decision, {
    runId,
    agentId,
  })
  if (decision.shouldAutoPause) {
    if (core.delegations.onAutoPauseSession(sessionId)) {
      abortActiveExecutionsForSessionAutoPause(core, sessionId)
    } else {
      core.stopSession(sessionId)
    }
  }
}

export function clearSessionLoopBreakerRun(
  core: ConversationRuntimeCore,
  sessionId: string,
  runId: string,
): void {
  const breaker = core.loopBreakers.get(sessionId)
  if (!breaker) return
  const nowMs = Date.now()
  const prevState = breaker.getState(nowMs)
  const previousStatus = prevState.status
  const previousEscalated = Boolean(prevState.escalated)
  const decision = breaker.onRunFinished(runId, nowMs)
  if (!core.disposed) {
    const agentId = decision.changed ? core.conversations.findRun(runId)?.agentId : undefined
    publishLoopBreakerIfChanged(core, sessionId, previousStatus, previousEscalated, decision, {
      runId,
      agentId,
    })
  }
}

export function resetSessionLoopBreakerOnUserInput(
  core: ConversationRuntimeCore,
  sessionId: string,
): void {
  const breaker = core.loopBreakers.get(sessionId)
  if (!breaker) return
  const nowMs = Date.now()
  const prevState = breaker.getState(nowMs)
  const previousStatus = prevState.status
  const previousEscalated = Boolean(prevState.escalated)
  const decision = breaker.onUserPromptOrSteer(nowMs)
  if (!core.disposed) {
    recordLoopBreakerTransition(sessionId, previousStatus, previousEscalated, decision)
  }
}

export function observeSessionBreakerDelegationSettlement(
  core: ConversationRuntimeCore,
  sessionId: string,
  delegationId: string,
  roleSlug: string,
  outcome: 'completed' | 'failed',
  options?: {
    readonly fanoutBatchId?: string | null | undefined
    readonly transientStartupFailure?: boolean | undefined
  },
): boolean {
  if (
    core.disposed ||
    !claimBoundedBreakerKey(
      core.settledDelegationBreakerIds,
      delegationId,
      MAX_SETTLED_DELEGATION_BREAKER_IDS,
    )
  ) {
    return false
  }
  const nowMs = Date.now()
  if (outcome === 'completed') {
    const existing = core.loopBreakers.get(sessionId)
    if (existing) {
      const prevState = existing.getState(nowMs)
      publishLoopBreakerIfChanged(
        core,
        sessionId,
        prevState.status,
        Boolean(prevState.escalated),
        existing.onDelegationSuccess({ nowMs }),
      )
    }
    return false
  }
  const breaker = loopBreakerForSession(core, sessionId)
  const prevState = breaker.getState(nowMs)
  const decision = breaker.onDelegationFailure({
    roleSlug,
    nowMs,
    fanoutBatchId: options?.fanoutBatchId,
    transientStartupFailure: options?.transientStartupFailure,
  })
  publishLoopBreakerIfChanged(
    core,
    sessionId,
    prevState.status,
    Boolean(prevState.escalated),
    decision,
  )
  if (decision.shouldAutoPause) {
    abortActiveExecutionsForSessionAutoPause(core, sessionId)
    return true
  }
  return false
}

export function abortActiveExecutionsForSessionAutoPause(
  core: ConversationRuntimeCore,
  sessionId: string,
): void {
  for (const execution of core.activeExecutions.forSession(sessionId)) {
    execution.autoPausedByBreaker = true
    if (!execution.abortController.signal.aborted) {
      execution.abortController.abort(createRunStopAbortReason('timeout'))
    }
  }
}

export function readSessionUsageWithCompactions(
  core: ConversationRuntimeCore,
  input: SessionUsageGetInput,
): RpcResult<SessionUsageSnapshot> {
  if (core.disposed) return core.shuttingDown()
  const session = core.sessions.find(input.sessionId)
  if (!session || session.status === 'archived') {
    return { ok: false, error: { code: 'VALIDATION', message: 'Session is unavailable.' } }
  }
  const snapshot = core.conversations.readSessionUsageSnapshot(input.sessionId)
  const nowMs = Date.now()
  const roleContexts = snapshot.roleContexts.map((ctx) => {
    const key = `${input.sessionId}:${ctx.roleId}`
    const compactedAt = core.recentCompactions.get(key)
    if (compactedAt === undefined) return ctx
    if (nowMs - compactedAt >= RECENT_COMPACTION_TTL_MS) {
      core.recentCompactions.delete(key)
      return ctx
    }
    return { ...ctx, compactedRecently: true }
  })
  return { ok: true, value: { ...snapshot, roleContexts } }
}

export function respondSessionLoopBreaker(
  core: ConversationRuntimeCore,
  input: LoopBreakerActionInput,
): RpcResult<LoopBreakerActionResult> {
  if (core.disposed) return core.shuttingDown()
  const session = core.sessions.find(input.sessionId)
  if (!session || session.status === 'archived') {
    return { ok: false, error: { code: 'VALIDATION', message: 'Session is unavailable.' } }
  }
  const breaker = loopBreakerForSession(core, input.sessionId)
  const nowMs = Date.now()
  const prevState = breaker.getState(nowMs)
  const decision =
    input.action === 'set_auto_pause'
      ? breaker.setAutoPauseEnabled(Boolean(input.autoPauseEnabled), nowMs)
      : breaker.onUserAction(input.action, nowMs)
  publishLoopBreakerIfChanged(
    core,
    input.sessionId,
    prevState.status,
    Boolean(prevState.escalated),
    decision,
  )
  return { ok: true, value: { sessionId: input.sessionId, state: decision.state } }
}
