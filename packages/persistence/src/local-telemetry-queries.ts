import { and, desc, eq, sql } from 'drizzle-orm'

import {
  decodeDelegationResumeFailure,
  LEAD_ROLE_ID,
  LOCAL_TELEMETRY_MAX_NATIVE_BINDINGS,
  LOCAL_TELEMETRY_MAX_RECENT_DELEGATIONS,
  LOCAL_TELEMETRY_MAX_RECENT_FAILED_ACTIVITIES,
  LOCAL_TELEMETRY_MAX_RECENT_RUNS,
  localTelemetryReasonCodeSchema,
  localTelemetrySessionStateSchema,
  sanitizeTelemetryToolName,
  type LocalTelemetryReasonCode,
  type LocalTelemetryRunMetadata,
  type LocalTelemetrySessionState,
} from '@pact/contracts'

import type { PactDrizzleDatabase } from './drizzle-database.js'

import {
  agentRunActivities,
  agentRuns,
  collaborationInputs,
  nativeAgentContexts,
  roleDelegations,
  sessions,
} from './schema/index.js'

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

const PAUSE_REASON_KEY_MAP: Readonly<Record<string, LocalTelemetryReasonCode>> = {
  'conversation.queue.paused_background_unconfirmed': 'paused_background_unconfirmed',
  'conversation.queue.paused_background_stopped': 'paused_background_stopped',
  'conversation.queue.paused_execution_incomplete': 'paused_execution_incomplete',
  'conversation.queue.paused_cross_session_permission': 'cross_session_permission',
}

const STATIC_QUEUE_PAUSE_REASON_MAP: Readonly<Record<string, LocalTelemetryReasonCode>> = {
  'Application restarted. Resume the queue when ready.': 'application_restarted',
  'The execution was stopped. Resume the queued message when ready.': 'execution_stopped',
  'Automatic delivery could not be prepared. Resume when ready.': 'automatic_delivery_prep_failed',
  'Workspace changes or read-only audit could not be recorded. Resume when ready.':
    'workspace_record_failed',
  'Queue disabled before background stop completed. Resume when ready.':
    'paused_background_unconfirmed',
  'Background work could not be confirmed. Resume when ready, or edit or remove this message.':
    'paused_background_unconfirmed',
  'Background work could not be confirmed. Check its state before resuming, or edit or remove the queued message.':
    'paused_background_unconfirmed',
  'Stop was not confirmed. Resume when ready, or edit or remove the queued message.':
    'paused_background_unconfirmed',
  'The background task changed before stopping. Resume when ready, or edit or remove the queued message.':
    'paused_background_unconfirmed',
  'The execution did not complete normally. Resume the queued message when ready.':
    'paused_execution_incomplete',
  'Received from a lower-permission session. Resume in this session when ready.':
    'cross_session_permission',
  'This session has an active planning or review workflow. Finish or cancel it before resuming this cross-session message.':
    'active_workflow_blocked',
  '/btw opens a side chat instead of sending a regular message.': 'queued_command_mismatch',
  'Side chats cannot run /plan or /review commands.': 'queued_command_mismatch',
  'The queued message no longer matches its frozen task. Edit it before sending.':
    'queued_command_mismatch',
  'This command no longer matches the current task. Edit it to confirm the current task, or remove it.':
    'queued_command_mismatch',
  'The queued message needs its original execution to be checked.': 'anchor_check_required',
  'The task checkpoint changed. Return your question to the composer.': 'task_checkpoint_changed',
  'The target role for this queued message is no longer active in this Session. Edit or remove the queued message.':
    'target_role_changed',
  'Lead was upgraded to file-editing after this message was queued. Edit or re-send to confirm.':
    'target_role_changed',
  'The selected plan reviewer changed or was retired after this /plan was queued. Edit or remove the queued message.':
    'plan_reviewer_changed',
  '/build has been retired; historical /build tasks are read-only. Edit or remove this queued message.':
    'retired_build_task',
  'Ask-only questions require a read-only reply stage.': 'ask_only_stage_mismatch',
}

const TARGET_ROLE_CHANGED_RE =
  /^@[a-z0-9][a-z0-9-]{0,31} (?:now refers to a different role than when this message was queued\. Edit or remove the queued message\.|was upgraded to file-editing after this message was queued\. Edit or re-send to confirm\.|is no longer an active role in this Session\. Edit the queued message before sending\.)$/u

const PLAN_REVIEWER_CHANGED_RE =
  /^Plan reviewer @[a-z0-9][a-z0-9-]{0,31} must be a read-only role\. Edit the queued message before sending\.$/u

const WINDOWS_CODEX_SANDBOX_RE =
  /(?:error(?:\s+code)?\s*1260|blocked by group policy|createappcontainerprofile)/iu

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

function resolveQueuePauseReasonCode(
  rawQueuePauseReason: string | null | undefined,
  pendingInput?: { readonly queueState: string; readonly metadataJson: string },
): LocalTelemetryReasonCode | null {
  const trimmed = typeof rawQueuePauseReason === 'string' ? rawQueuePauseReason.trim() : ''
  if (trimmed.length > 0) {
    if (Object.hasOwn(STATIC_QUEUE_PAUSE_REASON_MAP, trimmed)) {
      return STATIC_QUEUE_PAUSE_REASON_MAP[trimmed]!
    }
    if (TARGET_ROLE_CHANGED_RE.test(trimmed)) return 'target_role_changed'
    if (PLAN_REVIEWER_CHANGED_RE.test(trimmed)) return 'plan_reviewer_changed'
    const exact = localTelemetryReasonCodeSchema.safeParse(trimmed)
    if (exact.success) return exact.data
  }

  if (pendingInput?.queueState === 'paused') {
    try {
      const parsedMeta: unknown = JSON.parse(pendingInput.metadataJson)
      if (parsedMeta && typeof parsedMeta === 'object' && !Array.isArray(parsedMeta)) {
        const pauseReasonCode = Reflect.get(parsedMeta, 'pauseReasonCode')
        if (pauseReasonCode === 'cross_session_permission') return 'cross_session_permission'
        const pauseReasonKey = Reflect.get(parsedMeta, 'pauseReasonKey')
        if (
          typeof pauseReasonKey === 'string' &&
          Object.hasOwn(PAUSE_REASON_KEY_MAP, pauseReasonKey)
        ) {
          return PAUSE_REASON_KEY_MAP[pauseReasonKey]!
        }
      }
    } catch {
      /* Ignore malformed metadataJson and fall through to redaction. */
    }
  }

  return trimmed.length > 0 ? 'dynamic_error_redacted' : null
}

function sanitizeDeclineReason(value: string | null | undefined): LocalTelemetryReasonCode | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed.length === 0) return null
  const exact = localTelemetryReasonCodeSchema.safeParse(trimmed)
  if (exact.success) return exact.data
  if (trimmed.startsWith('role_cli_unavailable:')) return 'role_cli_unavailable'
  if (trimmed.startsWith('prep_timeout:') || trimmed === 'prep_timeout') return 'prep_timeout'
  if (trimmed.startsWith('handoff_failed:') || trimmed === 'handoff_failed') return 'handoff_failed'
  if (trimmed === 'Stopped by user') return 'user_stopped'
  if (
    trimmed.includes('Windows blocked Codex read-only sandbox setup') ||
    (trimmed.toLowerCase().includes('codex') && WINDOWS_CODEX_SANDBOX_RE.test(trimmed))
  ) {
    return 'windows_codex_sandbox_blocked'
  }
  const decoded = decodeDelegationResumeFailure(trimmed).code
  if (decoded) {
    const parsedDecoded = localTelemetryReasonCodeSchema.safeParse(decoded)
    if (parsedDecoded.success) return parsedDecoded.data
  }
  return 'dynamic_error_redacted'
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
  options?: { readonly loopBreaker?: LocalTelemetrySessionState['loopBreaker'] | undefined },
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
      recentFailedActivities: [],
      loopBreaker: null,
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
      recentFailedActivities: [],
      loopBreaker: null,
    })
  }

  // Uses unique partial index `collaboration_inputs_pending_session (session_id)` for O(1) lookup.
  const pendingInputRow = database.get<{ queueState: string; metadataJson: string }>(sql`
    SELECT ${collaborationInputs.queueState} AS queueState,
           ${collaborationInputs.metadataJson} AS metadataJson
    FROM ${collaborationInputs} INDEXED BY collaboration_inputs_pending_session
    WHERE ${collaborationInputs.sessionId} = ${sessionId}
      AND ${collaborationInputs.state} IN ('accepted', 'blocked')
    LIMIT 1
  `)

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

  const candidateRunIds = [...new Set([...runRows, ...unsettledRunRows].map((row) => row.id))]
  // Uses `agent_run_activities_run_status_idx (run_id, status)` backwards by `rowid DESC` per
  // `(run_id, status)` bucket so every SQLite read is strictly `LIMIT 24` with zero temp B-tree.
  const boundedFailedCandidates: Array<{
    id: string
    runId: string
    agentId: 'claude' | 'codex' | 'agy'
    kind: 'reasoning' | 'tool'
    toolName: string | null
    status: 'running' | 'completed' | 'failed' | 'interrupted'
    segmentOrdinal: number
    sequence: number
    createdAt: string
    updatedAt: string
  }> = []
  for (const runId of candidateRunIds) {
    for (const status of ['failed', 'interrupted'] as const) {
      const rows = database
        .select({
          id: agentRunActivities.id,
          runId: agentRunActivities.runId,
          agentId: agentRunActivities.agentId,
          kind: agentRunActivities.kind,
          toolName: agentRunActivities.toolName,
          status: agentRunActivities.status,
          segmentOrdinal: agentRunActivities.segmentOrdinal,
          sequence: agentRunActivities.sequence,
          createdAt: agentRunActivities.createdAt,
          updatedAt: agentRunActivities.updatedAt,
        })
        .from(agentRunActivities)
        .where(and(eq(agentRunActivities.runId, runId), eq(agentRunActivities.status, status)))
        .orderBy(sql`rowid DESC`)
        .limit(LOCAL_TELEMETRY_MAX_RECENT_FAILED_ACTIVITIES)
        .all()
      boundedFailedCandidates.push(...rows)
    }
  }
  const failedActivityRows = boundedFailedCandidates
    .toSorted(
      (left, right) =>
        right.sequence - left.sequence ||
        right.updatedAt.localeCompare(left.updatedAt) ||
        right.id.localeCompare(left.id),
    )
    .slice(0, LOCAL_TELEMETRY_MAX_RECENT_FAILED_ACTIVITIES)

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
      queuePauseReason: resolveQueuePauseReasonCode(sessionRow.queuePauseReason, pendingInputRow),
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
      declineReason: sanitizeDeclineReason(row.declineReason),
      resumeFailureReason: sanitizeReasonCode(row.resumeFailureReason, {
        decodeLegacyResume: true,
      }),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    })),
    recentFailedActivities: failedActivityRows
      .filter(
        (row): row is typeof row & { readonly status: 'failed' | 'interrupted' } =>
          row.status === 'failed' || row.status === 'interrupted',
      )
      .map((row) => ({
        id: row.id.slice(0, 128),
        runId: row.runId,
        agentId: row.agentId,
        kind: row.kind,
        toolName: sanitizeTelemetryToolName(row.toolName),
        status: row.status,
        segmentOrdinal: row.segmentOrdinal,
        sequence: row.sequence,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      })),
    loopBreaker: options?.loopBreaker ?? null,
  })
}
