import { and, desc, eq, sql } from 'drizzle-orm'

import {
  decodeDelegationResumeFailure,
  LEAD_ROLE_ID,
  LOCAL_TELEMETRY_MAX_NATIVE_BINDINGS,
  LOCAL_TELEMETRY_MAX_RECENT_DELEGATIONS,
  LOCAL_TELEMETRY_MAX_RECENT_RUNS,
  localTelemetryReasonCodeSchema,
  localTelemetrySessionStateSchema,
  type LocalTelemetryReasonCode,
  type LocalTelemetryRunMetadata,
  type LocalTelemetrySessionState,
} from '@pact/contracts'

import type { PactDrizzleDatabase } from './drizzle-database.js'

import { agentRuns, nativeAgentContexts, roleDelegations, sessions } from './schema/index.js'

const DELEGATION_STATUSES = [
  'queued_on_turn',
  'awaiting_approval',
  'approved',
  'running',
  'completed',
  'declined',
  'failed',
  'cancelled',
] as const

function clampString(value: string | null | undefined, maxChars: number): string | null {
  if (typeof value !== 'string' || value.length === 0) return null
  return value.length <= maxChars ? value : value.slice(0, maxChars)
}

/**
 * Strictly allows ONLY known finite canonical Pact business reason codes.
 * Any unknown value — even if formatted like snake_case — is projected to
 * `'dynamic_error_redacted'` so dynamic error prose or identifiers never leak.
 */
function sanitizeReasonCode(
  value: string | null | undefined,
  options?: { readonly decodeLegacyResume?: boolean },
): LocalTelemetryReasonCode | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed.length === 0) return null
  if (options?.decodeLegacyResume) {
    const decoded = decodeDelegationResumeFailure(trimmed).code
    if (decoded) {
      const parsedDecoded = localTelemetryReasonCodeSchema.safeParse(decoded)
      if (parsedDecoded.success) return parsedDecoded.data
    }
  }
  const parsed = localTelemetryReasonCodeSchema.safeParse(trimmed)
  return parsed.success ? parsed.data : 'dynamic_error_redacted'
}

interface TelemetryRunRow {
  readonly id: string
  readonly agentId: LocalTelemetryRunMetadata['agentId']
  readonly roleId: string
  readonly roleSlug: string | null
  readonly roleCapability: LocalTelemetryRunMetadata['roleCapability']
  readonly rolePersistence: LocalTelemetryRunMetadata['rolePersistence']
  readonly turnWriteAccess: LocalTelemetryRunMetadata['turnWriteAccess']
  readonly contextMode: LocalTelemetryRunMetadata['contextMode']
  readonly delegationId: string | null
  readonly fanoutBatchId: string | null
  readonly status: LocalTelemetryRunMetadata['status']
  readonly attemptCount: number
  readonly model: string | null
  readonly effort: string | null
  readonly permissionMode: LocalTelemetryRunMetadata['permissionMode']
  readonly dispatchPhase: LocalTelemetryRunMetadata['dispatchPhase']
  readonly nativeOutcome: LocalTelemetryRunMetadata['nativeOutcome']
  readonly nativeEffectsState: LocalTelemetryRunMetadata['nativeEffectsState']
  readonly nativeEffectsReason: string | null
  readonly bindingGeneration: number
  readonly controlDisposition: LocalTelemetryRunMetadata['controlDisposition']
  readonly failureKind: string | null
  readonly durationMs: number | null
  readonly inputTokens: number | null
  readonly outputTokens: number | null
  readonly cacheReadTokens: number | null
  readonly contextUsedTokens: number | null
  readonly contextWindowTokens: number | null
  readonly createdAt: string
  readonly updatedAt: string
}

function projectTelemetryRunRow(row: TelemetryRunRow): LocalTelemetryRunMetadata {
  return {
    id: row.id,
    agentId: row.agentId,
    roleId: row.roleId.slice(0, 128),
    roleSlug: clampString(row.roleSlug, 128),
    roleCapability: row.roleCapability,
    rolePersistence: row.rolePersistence,
    turnWriteAccess: row.turnWriteAccess,
    contextMode: row.contextMode,
    delegationId: row.delegationId,
    fanoutBatchId: row.fanoutBatchId,
    status: row.status,
    attemptCount: row.attemptCount,
    model: clampString(row.model, 160),
    effort: clampString(row.effort, 64),
    permissionMode: row.permissionMode,
    dispatchPhase: row.dispatchPhase,
    nativeOutcome: row.nativeOutcome,
    nativeEffectsState: row.nativeEffectsState,
    nativeEffectsReason: sanitizeReasonCode(row.nativeEffectsReason),
    bindingGeneration: row.bindingGeneration,
    controlDisposition: row.controlDisposition,
    failureKind: sanitizeReasonCode(row.failureKind),
    durationMs: row.durationMs,
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    cacheReadTokens: row.cacheReadTokens,
    contextUsedTokens: row.contextUsedTokens,
    contextWindowTokens: row.contextWindowTokens,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

/**
 * Strictly read-only, metadata-only snapshot for local diagnostic capture.
 * Uses indexed queries (partial index for active runs, session+created index for runs,
 * and status-partitioned composite index scans for delegations) with zero table scans
 * and zero message text, delegation goals/briefs/summaries, credentials, or raw error prose.
 */
export function readLocalTelemetrySessionState(
  database: PactDrizzleDatabase,
  sessionId: string | null,
): LocalTelemetrySessionState {
  const capturedAt = new Date().toISOString()

  // Literal SQL predicate matches `agent_runs_active_per_session_idx` partial index exactly.
  const activeRow = database.get<{ count: number }>(sql`
    SELECT COUNT(*) AS count
    FROM ${agentRuns} INDEXED BY agent_runs_active_per_session_idx
    WHERE ${agentRuns.status} IN ('starting', 'running', 'recovering')
      AND ${agentRuns.controlDisposition} <> 'abandoned'
  `)
  const activeRunsCount = activeRow?.count ?? 0

  if (!sessionId) {
    return localTelemetrySessionStateSchema.parse({
      capturedAt,
      sessionId: null,
      activeRunsCount,
      session: null,
      recentRuns: [],
      unsettledRuns: [],
      nativeBindings: [],
      recentDelegations: [],
    })
  }

  const sessionRow = database
    .select({
      id: sessions.id,
      projectId: sessions.projectId,
      parentSessionId: sessions.parentSessionId,
      status: sessions.status,
      worktreeId: sessions.worktreeId,
      needsAttention: sessions.needsAttention,
      queueEnabled: sessions.queueEnabled,
      queuePauseReason: sessions.queuePauseReason,
      updatedAt: sessions.updatedAt,
    })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1)
    .get()

  if (!sessionRow) {
    return localTelemetrySessionStateSchema.parse({
      capturedAt,
      sessionId,
      activeRunsCount,
      session: null,
      recentRuns: [],
      unsettledRuns: [],
      nativeBindings: [],
      recentDelegations: [],
    })
  }

  // Uses `agent_runs_session_created_idx (session_id, created_at)` in reverse index order.
  const runRows: TelemetryRunRow[] = database
    .select({
      id: agentRuns.id,
      agentId: agentRuns.agentId,
      roleId: agentRuns.roleId,
      roleSlug: agentRuns.roleSlug,
      roleCapability: agentRuns.roleCapability,
      rolePersistence: agentRuns.rolePersistence,
      turnWriteAccess: agentRuns.turnWriteAccess,
      contextMode: agentRuns.contextMode,
      delegationId: agentRuns.delegationId,
      fanoutBatchId: agentRuns.fanoutBatchId,
      status: agentRuns.status,
      attemptCount: agentRuns.attemptCount,
      model: agentRuns.model,
      effort: agentRuns.effort,
      permissionMode: agentRuns.permissionMode,
      dispatchPhase: agentRuns.dispatchPhase,
      nativeOutcome: agentRuns.nativeOutcome,
      nativeEffectsState: agentRuns.nativeEffectsState,
      nativeEffectsReason: agentRuns.nativeEffectsReason,
      bindingGeneration: agentRuns.bindingGeneration,
      controlDisposition: agentRuns.controlDisposition,
      failureKind: agentRuns.failureKind,
      durationMs: agentRuns.durationMs,
      inputTokens: agentRuns.inputTokens,
      outputTokens: agentRuns.outputTokens,
      cacheReadTokens: agentRuns.cacheReadTokens,
      contextUsedTokens: agentRuns.contextUsedTokens,
      contextWindowTokens: agentRuns.contextWindowTokens,
      createdAt: agentRuns.createdAt,
      updatedAt: agentRuns.updatedAt,
    })
    .from(agentRuns)
    .where(eq(agentRuns.sessionId, sessionId))
    .orderBy(desc(agentRuns.createdAt))
    .limit(LOCAL_TELEMETRY_MAX_RECENT_RUNS)
    .all()
    .toSorted(
      (left, right) =>
        right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id),
    )

  // Uses partial index `agent_runs_native_quit_unsettled_idx` with zero temp B-tree sort.
  const unsettledRunRows = database
    .all<TelemetryRunRow>(sql`
      SELECT
        id,
        agent_id AS agentId,
        role_id AS roleId,
        role_slug AS roleSlug,
        role_capability AS roleCapability,
        role_persistence AS rolePersistence,
        turn_write_access AS turnWriteAccess,
        context_mode AS contextMode,
        delegation_id AS delegationId,
        fanout_batch_id AS fanoutBatchId,
        status,
        attempt_count AS attemptCount,
        model,
        effort,
        permission_mode AS permissionMode,
        dispatch_phase AS dispatchPhase,
        native_outcome AS nativeOutcome,
        native_effects_state AS nativeEffectsState,
        native_effects_reason AS nativeEffectsReason,
        binding_generation AS bindingGeneration,
        control_disposition AS controlDisposition,
        failure_kind AS failureKind,
        duration_ms AS durationMs,
        input_tokens AS inputTokens,
        output_tokens AS outputTokens,
        cache_read_tokens AS cacheReadTokens,
        context_used_tokens AS contextUsedTokens,
        context_window_tokens AS contextWindowTokens,
        created_at AS createdAt,
        updated_at AS updatedAt
      FROM ${agentRuns} INDEXED BY agent_runs_native_quit_unsettled_idx
      WHERE ${agentRuns.sessionId} = ${sessionId}
        AND ${agentRuns.forkSourceRunId} IS NULL
        AND ((${agentRuns.status} IN ('starting', 'running', 'recovering') AND ${agentRuns.controlDisposition} <> 'abandoned')
          OR ${agentRuns.nativeEffectsState} IN ('pending', 'unknown')
          OR (${agentRuns.dispatchPhase} IN ('possibly_sent', 'accepted', 'ended') AND ${agentRuns.nativeOutcome} IS NULL))
      LIMIT ${LOCAL_TELEMETRY_MAX_RECENT_RUNS}
    `)
    .toSorted(
      (left, right) =>
        right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id),
    )

  // Uses primary key `(session_id, role_id)` with zero table scan and zero temp B-tree sort.
  const nativeBindingRows = database
    .select({
      roleId: nativeAgentContexts.roleId,
      agentId: nativeAgentContexts.agentId,
      nativeSessionId: nativeAgentContexts.nativeSessionId,
      bindingGeneration: nativeAgentContexts.bindingGeneration,
      state: nativeAgentContexts.state,
      continuationState: nativeAgentContexts.continuationState,
      recoveryAction: nativeAgentContexts.recoveryAction,
      recoveryFailureKind: nativeAgentContexts.recoveryFailureKind,
      lastRunId: nativeAgentContexts.lastRunId,
      rebuildMessageCount: nativeAgentContexts.rebuildMessageCount,
      updatedAt: nativeAgentContexts.updatedAt,
    })
    .from(nativeAgentContexts)
    .where(eq(nativeAgentContexts.sessionId, sessionId))
    .limit(LOCAL_TELEMETRY_MAX_NATIVE_BINDINGS)
    .all()
    .toSorted((left, right) => {
      if (left.roleId === LEAD_ROLE_ID && right.roleId !== LEAD_ROLE_ID) return -1
      if (right.roleId === LEAD_ROLE_ID && left.roleId !== LEAD_ROLE_ID) return 1
      return (
        right.updatedAt.localeCompare(left.updatedAt) || left.roleId.localeCompare(right.roleId)
      )
    })

  // Partitioned reverse index lookups against `role_delegations_session_status_created_idx (session_id, status, created_at)`
  // avoid any temp B-tree sort or unbounded scan over historical delegations.
  const delegationCandidates = DELEGATION_STATUSES.flatMap((status) =>
    database
      .select({
        id: roleDelegations.id,
        parentRunId: roleDelegations.parentRunId,
        fanoutBatchId: roleDelegations.fanoutBatchId,
        targetRoleSlug: roleDelegations.targetRoleSlug,
        targetAgentId: roleDelegations.targetAgentId,
        capability: roleDelegations.capability,
        turnWriteAccess: roleDelegations.turnWriteAccess,
        rolePersistence: roleDelegations.rolePersistence,
        contextMode: roleDelegations.contextMode,
        status: roleDelegations.status,
        outcomeKind: roleDelegations.outcomeKind,
        approvalKind: roleDelegations.approvalKind,
        specialistRunId: roleDelegations.specialistRunId,
        resumeLeadRunId: roleDelegations.resumeLeadRunId,
        declineReason: roleDelegations.declineReason,
        resumeFailureReason: roleDelegations.resumeFailureReason,
        createdAt: roleDelegations.createdAt,
        updatedAt: roleDelegations.updatedAt,
      })
      .from(roleDelegations)
      .where(and(eq(roleDelegations.sessionId, sessionId), eq(roleDelegations.status, status)))
      .orderBy(desc(roleDelegations.createdAt))
      .limit(LOCAL_TELEMETRY_MAX_RECENT_DELEGATIONS)
      .all(),
  )
  const delegationRows = delegationCandidates
    .toSorted(
      (left, right) =>
        right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id),
    )
    .slice(0, LOCAL_TELEMETRY_MAX_RECENT_DELEGATIONS)

  return localTelemetrySessionStateSchema.parse({
    capturedAt,
    sessionId,
    activeRunsCount,
    session: {
      id: sessionRow.id,
      projectId: sessionRow.projectId,
      parentSessionId: sessionRow.parentSessionId,
      status: sessionRow.status,
      worktreeId: sessionRow.worktreeId,
      needsAttention: sessionRow.needsAttention,
      queueEnabled: sessionRow.queueEnabled,
      queuePauseReason: sanitizeReasonCode(sessionRow.queuePauseReason),
      updatedAt: sessionRow.updatedAt,
    },
    recentRuns: runRows.map(projectTelemetryRunRow),
    unsettledRuns: unsettledRunRows.map(projectTelemetryRunRow),
    nativeBindings: nativeBindingRows.map((row) => ({
      roleId: row.roleId.slice(0, 128),
      agentId: row.agentId,
      hasNativeSession: row.nativeSessionId !== null && row.nativeSessionId.length > 0,
      bindingGeneration: row.bindingGeneration,
      state: row.state,
      continuationState: row.continuationState,
      recoveryAction: row.recoveryAction,
      recoveryFailureKind: sanitizeReasonCode(row.recoveryFailureKind),
      lastRunId: clampString(row.lastRunId, 128),
      rebuildMessageCount: row.rebuildMessageCount,
      updatedAt: row.updatedAt,
    })),
    recentDelegations: delegationRows.map((row) => ({
      id: row.id,
      parentRunId: row.parentRunId,
      fanoutBatchId: row.fanoutBatchId,
      targetRoleSlug: row.targetRoleSlug.slice(0, 128),
      targetAgentId: row.targetAgentId,
      capability: row.capability,
      turnWriteAccess: row.turnWriteAccess,
      rolePersistence: row.rolePersistence,
      contextMode: row.contextMode,
      status: row.status,
      outcomeKind: row.outcomeKind,
      approvalKind: row.approvalKind,
      specialistRunId: row.specialistRunId,
      resumeLeadRunId: row.resumeLeadRunId,
      declineReason: sanitizeReasonCode(row.declineReason),
      resumeFailureReason: sanitizeReasonCode(row.resumeFailureReason, {
        decodeLegacyResume: true,
      }),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    })),
  })
}
