import { and, asc, desc, eq, inArray, isNotNull, isNull, ne, or, sql, type SQL } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'

import {
  buildBoundedDelegationSummary,
  decodeDelegationResumeFailure,
  DELEGATION_WRITE_MAX_LIMIT,
  isCollaborationOpenMode,
  isConcurrentReadDelegation,
  isEffectiveFullDelegationPermission,
  LEAD_ROLE_ID,
  MAX_DELEGATION_REPO_MODIFIED_PATH_CHARS,
  MAX_READ_ONLY_DELEGATIONS_PER_TURN,
  USER_SKIPPED_QUEUED_REASON,
  delegateRoleInputSchema,
  delegationOutcomeCodeSchema,
  delegationOutcomeReason,
  roleDelegationDeclineCodeSchema,
  normalizeDelegationOutcomeKind,
  resolveLeadDelegationPolicy,
  resolveRoleExecutionPolicy,
  defaultLeadPermissionMode,
  type AgentRun,
  type CollaborationTask,
  type ContextMode,
  type ConversationPatch,
  type DelegateRoleResult,
  type DelegationOutcomeKind,
  type DelegationResumeFailureCode,
  type LeadDelegationPolicy,
  type RoleDelegationApprovalBaseKind,
  type RoleDelegationSummary,
  type RoleDelegationDeclineCode,
  type RoleExecutionPolicyResult,
  type ResumeFailure,
  type SessionPermissionMode,
} from '@pact/contracts'

import type { ConversationRepositoryHost } from './context.js'

import { effectiveLeadPermissionMode } from '../effective-session-settings.js'
import { ordinaryReviewThread, workspaceGenerationFor } from '../live-predicates.js'
import {
  agentRuns,
  nativeAgentContexts,
  roleDelegations,
  sessionRoles,
  sessionSettingsRevisions,
  sessions,
  workflowTurns,
} from '../schema/index.js'
import { collaboration } from './collaboration-document-queries.js'
import { saveCollaboration } from './collaboration-stage-queries.js'
import { publicApprovalPrompt } from './delegation-approval-prompt.js'
import { findQueuedDirectResumeCollisionTx } from './delegation-report-queries.js'
import {
  unstartedWriteFilter,
  hasNewerIndependentUserTurnTx,
  hasSupersedingUserInputTx,
  supersededWriteRejection,
  cancelSupersededWriteTx,
} from './delegation-user-input.js'
import { delegationResumeFacts } from './native-control-queries.js'
import {
  writerConflictRejection,
  parseJsonStringArray,
  parseStoredClarification,
  parseStoredRepoModifiedEvidence,
  parseWriteApprovalGrants,
} from './role-delegation-audit-queries.js'
import { RunOperationConflictError, type EnqueueRoleDelegationInput } from './types.js'

export { ensureRootUserBatchGrantTx } from './delegation-root-grant.js'

export {
  mergeDelegationRepoModifiedPathsTx,
  mergeStoredRepoModifiedEvidence,
  parseStoredClarification,
  parseStoredRepoModifiedEvidence,
  parseWriteApprovalGrants,
  readPersistedRunAuditEvidence,
  recordDelegationRepoModifiedPaths,
  recordDirectReadOnlyWorkspaceModified,
  recordReadOnlyGitAuditRequired,
  recordReadOnlyGitAuditResult,
  recordReadOnlyGitAuditUnavailable,
  recoverInterruptedReadOnlyGitAudits,
  type PersistedReadOnlyGitAuditResult,
  type PersistedRunAuditEvidence,
  type StoredRepoModifiedEvidence,
} from './role-delegation-audit-queries.js'

const MAX_NATIVE_CALL_ID_CHARS = 256
export const MAX_RESULT_SUMMARY_CHARS = 240

export function clearAwaitingDelegationOnPlanTx(
  host: ConversationRepositoryHost,
  sessionId: string,
  cancelledIds: readonly string[],
  pauseReason: 'user' | 'stopped' | 'failure',
  notice?: string,
): void {
  if (cancelledIds.length === 0) return
  const task = collaboration(host, sessionId)
  if (
    !task ||
    task.ending ||
    task.status === 'complete' ||
    !task.awaitingDelegationId ||
    !cancelledIds.includes(task.awaitingDelegationId)
  ) {
    return
  }
  saveCollaboration(host, {
    ...task,
    status: pauseReason === 'user' ? 'waiting' : 'failed',
    ...(pauseReason === 'user' && !task.openMode ? { nextStage: 'plan' as const } : {}),
    automation: 'paused',
    pauseReason,
    awaitingDelegationId: undefined,
    ...(notice ? { notice: notice.slice(0, 512) } : {}),
    revision: task.revision + 1,
  })
}

export function repointOrClearAwaitingDelegationOnPlanTx(
  host: ConversationRepositoryHost,
  transaction: DbHandle,
  sessionId: string,
  affectedRows: ReadonlyArray<{ readonly id: string; readonly fanoutBatchId: string | null }>,
  pauseReason: 'user' | 'stopped' | 'failure',
  notice?: string,
): void {
  if (affectedRows.length === 0) return
  const task = collaboration(host, sessionId)
  const affectedAnchor = task?.awaitingDelegationId
    ? affectedRows.find((r) => r.id === task.awaitingDelegationId)
    : undefined
  if (affectedAnchor?.fanoutBatchId && task && !task.ending && task.status !== 'complete') {
    const remainingSibling = transaction
      .select({ id: roleDelegations.id })
      .from(roleDelegations)
      .where(
        and(
          eq(roleDelegations.sessionId, sessionId),
          eq(roleDelegations.fanoutBatchId, affectedAnchor.fanoutBatchId),
          ne(roleDelegations.status, 'cancelled'),
        ),
      )
      .orderBy(asc(roleDelegations.turnSequenceOrdinal), asc(roleDelegations.id))
      .limit(1)
      .get()
    if (remainingSibling) {
      saveCollaboration(host, {
        ...task,
        revision: task.revision + 1,
        awaitingDelegationId: remainingSibling.id,
      })
      return
    }
  }
  clearAwaitingDelegationOnPlanTx(
    host,
    sessionId,
    affectedRows.map((r) => r.id),
    pauseReason,
    notice,
  )
}

export interface StoredRoleDelegationRecord extends RoleDelegationSummary {
  readonly deliveryMode: (typeof roleDelegations.$inferSelect)['deliveryMode']
  readonly nativeCallId: string
  readonly rolePersistence: 'persistent' | 'ephemeral_cold'
  readonly contextMode: ContextMode
  readonly resumeFromDelegationId: string | null
  readonly resumeFromRunId: string | null
  readonly brief: string | null
  readonly contextRefs: string[]
  readonly suggestedPaths: string[]
  readonly outcomeKind: DelegationOutcomeKind | null
  readonly repoModifiedPaths: string[]
  readonly repoModifiedCount: number
  readonly resultSummary: string | null
  readonly resumeLeadRunId: string | null
  readonly resumeClaimedAt: string | null
  readonly resumeFailureCode?: DelegationResumeFailureCode | null | undefined
  readonly resumeFailureReason: string | null
  readonly resumeFailedAt: string | null
}

export function findRestartPausedWorkflowTaskForDelegation(
  host: ConversationRepositoryHost,
  transaction: DbHandle,
  row: {
    readonly id: string
    readonly sessionId: string
    readonly parentRunId: string
    readonly fanoutBatchId: string | null
  },
): CollaborationTask | undefined {
  const task = collaboration(host, row.sessionId)
  if (
    !task ||
    task.ending ||
    task.status === 'complete' ||
    task.automation !== 'paused' ||
    task.pauseReason !== 'restart'
  ) {
    return undefined
  }
  if (task.runId === row.parentRunId || task.awaitingDelegationId === row.id) {
    return task
  }
  if (task.awaitingDelegationId && row.fanoutBatchId) {
    const matchingAnchor = transaction
      .select({ id: roleDelegations.id })
      .from(roleDelegations)
      .where(
        and(
          eq(roleDelegations.id, task.awaitingDelegationId),
          eq(roleDelegations.sessionId, row.sessionId),
          eq(roleDelegations.fanoutBatchId, row.fanoutBatchId),
        ),
      )
      .limit(1)
      .get()
    if (matchingAnchor) return task
  }
  return undefined
}

// Shared projection omits the brief body and selects its presence flag instead.
export const delegationSummaryColumns = {
  id: roleDelegations.id,
  sessionId: roleDelegations.sessionId,
  rootUserMessageId: roleDelegations.rootUserMessageId,
  parentRunId: roleDelegations.parentRunId,
  intentRevision: roleDelegations.intentRevision,
  deliveryMode: roleDelegations.deliveryMode,
  turnSequenceOrdinal: roleDelegations.turnSequenceOrdinal,
  nativeCallId: roleDelegations.nativeCallId,
  specialistRunId: roleDelegations.specialistRunId,
  resumeLeadRunId: roleDelegations.resumeLeadRunId,
  targetRoleId: roleDelegations.targetRoleId,
  targetRoleSlug: roleDelegations.targetRoleSlug,
  targetRoleDisplayName: roleDelegations.targetRoleDisplayName,
  targetRoleRevision: roleDelegations.targetRoleRevision,
  targetAgentId: roleDelegations.targetAgentId,
  capability: roleDelegations.capability,
  turnWriteAccess: roleDelegations.turnWriteAccess,
  rolePersistence: roleDelegations.rolePersistence,
  contextMode: roleDelegations.contextMode,
  resumeFromDelegationId: roleDelegations.resumeFromDelegationId,
  resumeFromRunId: roleDelegations.resumeFromRunId,
  fanoutBatchId: roleDelegations.fanoutBatchId,
  status: roleDelegations.status,
  waitingForWriteLease: roleDelegations.waitingForWriteLease,
  approvalPromptJson: roleDelegations.approvalPromptJson,
  goal: roleDelegations.goal,
  doneCriteria: roleDelegations.doneCriteria,
  contextRefsJson: roleDelegations.contextRefsJson,
  suggestedPathsJson: roleDelegations.suggestedPathsJson,
  outcomeKind: roleDelegations.outcomeKind,
  outcomeCode: roleDelegations.outcomeCode,
  outcomeReason: roleDelegations.outcomeReason,
  repoModifiedPathsJson: roleDelegations.repoModifiedPathsJson,
  resumeClaimedAt: roleDelegations.resumeClaimedAt,
  resumeFailureReason: roleDelegations.resumeFailureReason,
  resumeFailedAt: roleDelegations.resumeFailedAt,
  resultSummary: roleDelegations.resultSummary,
  declineCode: roleDelegations.declineCode,
  declineReason: roleDelegations.declineReason,
  clarificationJson: roleDelegations.clarificationJson,
  createdAt: roleDelegations.createdAt,
  updatedAt: roleDelegations.updatedAt,
  hasBriefFlag: sql<number>`CASE WHEN ${roleDelegations.brief} IS NOT NULL THEN 1 ELSE 0 END`,
} as const

export type RoleDelegationSummaryRow = Omit<typeof roleDelegations.$inferSelect, 'brief'> & {
  readonly brief?: string | null | undefined
  readonly hasBriefFlag?: number | boolean | null | undefined
}

export function toDelegationSummary(row: RoleDelegationSummaryRow): RoleDelegationSummary {
  const rawClarification = parseStoredClarification(row.clarificationJson)
  // preserve answered Q&A history while stripping stale pending_user/pending_lead states.
  const clarification =
    rawClarification &&
    (row.status === 'cancelled' || row.status === 'declined' || row.status === 'failed') &&
    (rawClarification.status === 'pending_user' || rawClarification.status === 'pending_lead')
      ? undefined
      : rawClarification
  const evidence = parseStoredRepoModifiedEvidence(row.repoModifiedPathsJson)
  const displayModifiedPaths = evidence.paths
    .slice(0, 32)
    .map((entry) => entry.slice(0, MAX_DELEGATION_REPO_MODIFIED_PATH_CHARS))
  const hasBrief =
    row.hasBriefFlag !== undefined
      ? Boolean(row.hasBriefFlag)
      : Boolean(row.brief && row.brief.trim().length > 0)
  const normalizedOutcomeKind = normalizeDelegationOutcomeKind(row.outcomeKind)
  return buildBoundedDelegationSummary({
    ...row,
    approvalPrompt: publicApprovalPrompt(row.approvalPromptJson),
    declineCode: roleDelegationDeclineCodeSchema.safeParse(row.declineCode).data,
    outcomeKind: normalizedOutcomeKind ?? null,
    outcomeCode: row.outcomeCode
      ? delegationOutcomeCodeSchema.safeParse(row.outcomeCode).data
      : undefined,
    ...(hasBrief ? { hasBrief: true } : {}),
    ...(evidence.count > 0
      ? { repoModifiedPaths: displayModifiedPaths, repoModifiedCount: evidence.count }
      : {}),
    ...(clarification ? { clarification } : {}),
  })
}

export function toDelegationRecord(
  row: typeof roleDelegations.$inferSelect,
): StoredRoleDelegationRecord {
  const rawClarification = parseStoredClarification(row.clarificationJson)
  const clarification =
    rawClarification &&
    (row.status === 'cancelled' || row.status === 'declined' || row.status === 'failed') &&
    (rawClarification.status === 'pending_user' || rawClarification.status === 'pending_lead')
      ? undefined
      : rawClarification
  const evidence = parseStoredRepoModifiedEvidence(row.repoModifiedPathsJson)
  const displayModifiedPaths = evidence.paths
    .slice(0, 32)
    .map((entry) => entry.slice(0, MAX_DELEGATION_REPO_MODIFIED_PATH_CHARS))
  const normalizedOutcomeKind = normalizeDelegationOutcomeKind(row.outcomeKind) ?? null
  // The summary may have shed text for its wire budget. Keep the bounded fact on the stored record.
  const outcomeReason = delegationOutcomeReason(
    row.status,
    normalizedOutcomeKind,
    row.outcomeReason,
  )
  return {
    ...toDelegationSummary(row),
    goal: row.goal,
    doneCriteria: row.doneCriteria,
    brief: row.brief ?? null,
    outcomeKind: normalizedOutcomeKind,
    ...(outcomeReason ? { outcomeReason } : {}),
    repoModifiedPaths: displayModifiedPaths,
    repoModifiedCount: evidence.count,
    ...(row.declineReason !== null ? { declineReason: row.declineReason } : {}),
    ...(clarification ? { clarification } : {}),
    nativeCallId: row.nativeCallId,
    deliveryMode: row.deliveryMode,
    rolePersistence: row.rolePersistence,
    contextMode: row.contextMode,
    resumeFromDelegationId: row.resumeFromDelegationId ?? null,
    resumeFromRunId: row.resumeFromRunId ?? null,
    contextRefs: parseJsonStringArray(row.contextRefsJson),
    suggestedPaths: parseJsonStringArray(row.suggestedPathsJson),
    resultSummary: row.resultSummary,
    resumeLeadRunId: row.resumeLeadRunId ?? null,
    resumeClaimedAt: row.resumeClaimedAt,
    resumeFailureCode: decodeDelegationResumeFailure(row.resumeFailureReason).code ?? null,
    resumeFailureReason: row.resumeFailureReason ?? null,
    resumeFailedAt: row.resumeFailedAt ?? null,
  }
}

type DbHandle = ConversationRepositoryHost['database']

function countRootDelegationUsageTx(
  db: DbHandle,
  sessionId: string,
  rootUserMessageId: string,
  capability?: 'write',
) {
  const rows = db
    .select({
      capability: roleDelegations.capability,
      count: sql<number>`COUNT(*)`,
    })
    .from(roleDelegations)
    .where(
      and(
        eq(roleDelegations.sessionId, sessionId),
        eq(roleDelegations.rootUserMessageId, rootUserMessageId),
        capability ? eq(roleDelegations.capability, capability) : undefined,
        or(
          inArray(roleDelegations.status, ['running', 'completed']),
          and(
            inArray(roleDelegations.status, ['failed', 'cancelled']),
            isNotNull(roleDelegations.specialistRunId),
          ),
          sql`EXISTS (SELECT 1 FROM agent_runs r WHERE r.session_id = ${roleDelegations.sessionId} AND r.delegation_id = ${roleDelegations.id} AND r.role_id <> ${LEAD_ROLE_ID})`,
        ),
      ),
    )
    .groupBy(roleDelegations.capability)
    .all()
  let readOnlyUsed = 0
  let writeUsed = 0
  for (const row of rows) {
    if (row.capability === 'read_only') readOnlyUsed = row.count
    else if (row.capability === 'write') writeUsed = row.count
  }
  return { readOnlyUsed, writeUsed }
}

export function resolveWriteDelegationApprovalBaseKind(input: {
  readonly leadPermissionMode: SessionPermissionMode
  readonly parentRunPermissionMode?: SessionPermissionMode | undefined
  readonly isGitRepo: boolean
  readonly writeUsed: number
  readonly limitDisabled: boolean
  readonly hasValidWriteGrant: boolean
}): RoleDelegationApprovalBaseKind | undefined {
  if (isEffectiveFullDelegationPermission(input)) {
    return undefined
  }
  const runMode = input.parentRunPermissionMode ?? input.leadPermissionMode
  const effectiveGitAuto =
    input.isGitRepo &&
    (input.leadPermissionMode === 'full' || input.leadPermissionMode === 'auto') &&
    (runMode === 'full' || runMode === 'auto')
  if (!input.isGitRepo) {
    return 'write_non_git'
  }
  if (input.writeUsed >= DELEGATION_WRITE_MAX_LIMIT && !input.limitDisabled) {
    return 'limit_exceeded'
  }
  if (effectiveGitAuto || input.hasValidWriteGrant) {
    return undefined
  }
  return 'write_git'
}

export function evaluateApprovalBaseKindTx(
  transaction: DbHandle,
  delegation: Pick<
    RoleDelegationSummary,
    | 'sessionId'
    | 'parentRunId'
    | 'rootUserMessageId'
    | 'capability'
    | 'targetRoleId'
    | 'targetRoleRevision'
    | 'targetAgentId'
  >,
  isGitRepo: boolean,
): RoleDelegationApprovalBaseKind | undefined {
  if (delegation.capability === 'read_only') return undefined
  const leadSettings = transaction
    .select({
      autoApproveWriteGrantsJson: sessions.autoApproveWriteGrantsJson,
      delegationLimitDisabled: sessions.delegationLimitDisabled,
      parentMode: agentRuns.permissionMode,
      leadAgentId: sessionSettingsRevisions.leadAgentId,
      leadPermissionMode: effectiveLeadPermissionMode,
    })
    .from(sessions)
    .innerJoin(
      sessionSettingsRevisions,
      and(
        eq(sessionSettingsRevisions.sessionId, sessions.id),
        eq(sessionSettingsRevisions.revision, sessions.settingsRevision),
      ),
    )
    .leftJoin(
      agentRuns,
      and(eq(agentRuns.id, delegation.parentRunId), eq(agentRuns.sessionId, sessions.id)),
    )
    .where(eq(sessions.id, delegation.sessionId))
    .get()
  if (!leadSettings) throw new RunOperationConflictError('The Session settings are unavailable.')
  const leadPermissionMode =
    leadSettings.leadPermissionMode ?? defaultLeadPermissionMode(leadSettings.leadAgentId)
  const parentRunPermissionMode = leadSettings.parentMode ?? undefined
  const limitDisabled = leadSettings.delegationLimitDisabled
  // Only Git edits outside effective Full access can hit the six-start checkpoint.
  const writeUsed =
    isGitRepo &&
    !limitDisabled &&
    !isEffectiveFullDelegationPermission({ leadPermissionMode, parentRunPermissionMode })
      ? countRootDelegationUsageTx(
          transaction,
          delegation.sessionId,
          delegation.rootUserMessageId,
          'write',
        ).writeUsed
      : 0
  const grants = parseWriteApprovalGrants(leadSettings.autoApproveWriteGrantsJson)
  const hasValidWriteGrant = grants.some(
    (grant) =>
      grant.roleId === delegation.targetRoleId &&
      grant.definitionRevision === delegation.targetRoleRevision &&
      grant.agentId === delegation.targetAgentId,
  )
  return resolveWriteDelegationApprovalBaseKind({
    leadPermissionMode,
    parentRunPermissionMode,
    isGitRepo,
    writeUsed,
    limitDisabled,
    hasValidWriteGrant,
  })
}

export function countRootDelegationUsage(
  host: ConversationRepositoryHost,
  sessionId: string,
  rootUserMessageId: string,
) {
  return countRootDelegationUsageTx(host.database, sessionId, rootUserMessageId)
}

export function getRoleDelegation(
  host: ConversationRepositoryHost,
  delegationId: string,
): StoredRoleDelegationRecord | undefined {
  const row = host.database
    .select()
    .from(roleDelegations)
    .where(eq(roleDelegations.id, delegationId))
    .get()
  return row ? toDelegationRecord(row) : undefined
}

export function readDelegationBrief(
  host: ConversationRepositoryHost,
  sessionId: string,
  delegationId: string,
): {
  readonly scope: 'delegation-brief'
  readonly sessionId: string
  readonly delegationId: string
  readonly brief: string | null
} {
  const row = host.database
    .select({ brief: roleDelegations.brief })
    .from(roleDelegations)
    .where(and(eq(roleDelegations.id, delegationId), eq(roleDelegations.sessionId, sessionId)))
    .get()
  return {
    scope: 'delegation-brief',
    sessionId,
    delegationId,
    brief: row?.brief ?? null,
  }
}

function awaitingNativeUnknownRecoveryFor(alias: string) {
  return sql.raw(`(
    NOT EXISTS (
      SELECT 1 FROM agent_runs lr
      WHERE lr.session_id = ${alias}.session_id
        AND lr.delegation_id = ${alias}.id
        AND lr.role_id = '${LEAD_ROLE_ID}'
        AND lr.status IN ('starting', 'running', 'recovering')
        AND lr.control_disposition <> 'abandoned'
    )
    AND (
      (
        ${alias}.specialist_run_id IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM agent_runs sr
          WHERE sr.id = ${alias}.specialist_run_id
            AND sr.status IN ('completed', 'failed', 'interrupted')
            AND sr.native_effects_state = 'unknown'
            AND sr.control_disposition <> 'abandoned'
        )
      )
      OR (
        json_extract(${alias}.clarification_json, '$.status') = 'pending_lead'
        AND EXISTS (
          SELECT 1 FROM agent_runs lr
          WHERE lr.session_id = ${alias}.session_id
            AND lr.delegation_id = ${alias}.id
            AND lr.role_id = '${LEAD_ROLE_ID}'
            AND lr.role_persistence = 'ephemeral_cold'
            AND lr.status IN ('completed', 'failed', 'interrupted')
            AND lr.native_effects_state = 'unknown'
            AND lr.control_disposition <> 'abandoned'
        )
      )
    )
  )`)
}

export function hasPendingDelegationForSession(
  host: ConversationRepositoryHost,
  sessionId: string,
  options?: {
    readonly forNativeRecoveryRunId?: string | undefined
    readonly excludeUnstartedWrites?: boolean
  },
): boolean {
  // When checking busy state specifically to recover/abandon a terminated `unknown` fan-out run,
  // sibling `running/pending_lead` delegations in the SAME fan-out batch whose own specialist has
  // already terminated (non-pending) and which hold no active clarification Lead run are waiting
  // solely behind that `unknown` run and MUST NOT deadlock recovery of that run.
  let recoveryUnknownBatchId: string | null = null
  if (options?.forNativeRecoveryRunId) {
    const recoveryRun = host.database
      .select({
        id: agentRuns.id,
        delegationId: agentRuns.delegationId,
        fanoutBatchId: agentRuns.fanoutBatchId,
        status: agentRuns.status,
        nativeEffectsState: agentRuns.nativeEffectsState,
        controlDisposition: agentRuns.controlDisposition,
      })
      .from(agentRuns)
      .where(
        and(eq(agentRuns.id, options.forNativeRecoveryRunId), eq(agentRuns.sessionId, sessionId)),
      )
      .get()
    if (
      recoveryRun &&
      (recoveryRun.status === 'completed' ||
        recoveryRun.status === 'failed' ||
        recoveryRun.status === 'interrupted') &&
      recoveryRun.nativeEffectsState === 'unknown' &&
      recoveryRun.controlDisposition !== 'abandoned'
    ) {
      if (recoveryRun.fanoutBatchId) {
        recoveryUnknownBatchId = recoveryRun.fanoutBatchId
      } else if (recoveryRun.delegationId) {
        recoveryUnknownBatchId =
          host.database
            .select({ fanoutBatchId: roleDelegations.fanoutBatchId })
            .from(roleDelegations)
            .where(eq(roleDelegations.id, recoveryRun.delegationId))
            .get()?.fanoutBatchId ?? null
      }
    }
  }
  const waitingOnRecoveryUnknownPeer = recoveryUnknownBatchId
    ? sql`(
        ${roleDelegations.fanoutBatchId} = ${recoveryUnknownBatchId}
        AND json_extract(${roleDelegations.clarificationJson}, '$.status') = 'pending_lead'
        AND NOT EXISTS (
          SELECT 1 FROM agent_runs lr
          WHERE lr.session_id = ${roleDelegations.sessionId}
            AND lr.delegation_id = ${roleDelegations.id}
            AND lr.role_id = ${LEAD_ROLE_ID}
            AND lr.status IN ('starting', 'running', 'recovering')
            AND lr.control_disposition <> 'abandoned'
        )
        AND (
          ${roleDelegations.specialistRunId} IS NULL
          OR EXISTS (
            SELECT 1 FROM agent_runs sr
            WHERE sr.id = ${roleDelegations.specialistRunId}
              AND sr.status IN ('completed', 'failed', 'interrupted')
              AND coalesce(sr.native_effects_state, 'settled') <> 'pending'
          )
        )
      )`
    : sql`0`
  // A `running` delegation whose specialist OR `pending_lead` Lead clarification micro-turn ended
  // with unresolved `unknown` native effects (and has no active Lead micro-turn) must yield the
  // session recovery gate so native recovery actions can resolve that uncertainty without
  // deadlocking. Completed siblings waiting solely behind such a fan-out barrier also yield.
  const row = host.database
    .select({ id: roleDelegations.id })
    .from(roleDelegations)
    .where(
      and(
        eq(roleDelegations.sessionId, sessionId),
        options?.excludeUnstartedWrites ? sql`NOT (${unstartedWriteFilter(sessionId)})` : undefined,
        or(
          inArray(roleDelegations.status, ['queued_on_turn', 'awaiting_approval', 'approved']),
          and(
            eq(roleDelegations.status, 'running'),
            sql`NOT ${awaitingNativeUnknownRecoveryFor('role_delegations')}`,
            sql`NOT ${waitingOnRecoveryUnknownPeer}`,
          ),
          and(
            inArray(roleDelegations.status, ['completed', 'declined', 'failed']),
            isNull(roleDelegations.resumeClaimedAt),
            sql`NOT (
              ${roleDelegations.fanoutBatchId} IS NOT NULL
              AND EXISTS (
                SELECT 1 FROM role_delegations u
                WHERE u.session_id = ${roleDelegations.sessionId}
                  AND u.fanout_batch_id = ${roleDelegations.fanoutBatchId}
                  AND u.status = 'running'
                  AND ${awaitingNativeUnknownRecoveryFor('u')}
              )
              AND NOT EXISTS (
                SELECT 1 FROM role_delegations busy
                WHERE busy.session_id = ${roleDelegations.sessionId}
                  AND busy.fanout_batch_id = ${roleDelegations.fanoutBatchId}
                  AND (
                    busy.status IN ('queued_on_turn', 'awaiting_approval', 'approved')
                    OR (
                      busy.status = 'running'
                      AND NOT ${awaitingNativeUnknownRecoveryFor('busy')}
                      ${
                        recoveryUnknownBatchId
                          ? sql`AND NOT (
                              busy.fanout_batch_id = ${recoveryUnknownBatchId}
                              AND json_extract(busy.clarification_json, '$.status') = 'pending_lead'
                              AND NOT EXISTS (
                                SELECT 1 FROM agent_runs lr
                                WHERE lr.session_id = busy.session_id
                                  AND lr.delegation_id = busy.id
                                  AND lr.role_id = ${LEAD_ROLE_ID}
                                  AND lr.status IN ('starting', 'running', 'recovering')
                                  AND lr.control_disposition <> 'abandoned'
                              )
                              AND (
                                busy.specialist_run_id IS NULL
                                OR EXISTS (
                                  SELECT 1 FROM agent_runs sr
                                  WHERE sr.id = busy.specialist_run_id
                                    AND sr.status IN ('completed', 'failed', 'interrupted')
                                    AND coalesce(sr.native_effects_state, 'settled') <> 'pending'
                                )
                              )
                            )`
                          : sql``
                      }
                    )
                  )
              )
            )`,
          ),
        ),
      ),
    )
    .limit(1)
    .get()
  return Boolean(row)
}

export function findPendingDelegationForSession(
  host: ConversationRepositoryHost,
  sessionId: string,
): StoredRoleDelegationRecord | undefined {
  const row = host.database
    .select()
    .from(roleDelegations)
    .where(
      and(
        eq(roleDelegations.sessionId, sessionId),
        inArray(roleDelegations.status, ['queued_on_turn', 'awaiting_approval', 'approved']),
      ),
    )
    .orderBy(desc(roleDelegations.createdAt), desc(roleDelegations.id))
    .limit(1)
    .get()
  return row ? toDelegationRecord(row) : undefined
}

export type ValidateRoleDelegationResult =
  | {
      readonly ok: true
      readonly targetRoleSlug: string
      readonly capability: 'read_only' | 'write'
      readonly resumeNativeSessionId?: string | undefined
    }
  | Extract<DelegateRoleResult, { readonly ok: false }>

export type DelegationResumeTargetResult =
  | {
      readonly ok: true
      readonly nativeSessionId: string
      readonly sourceRunId: string
      readonly sourceDelegationId: string | null
    }
  | Extract<DelegateRoleResult, { readonly ok: false }>

/**
 * Validates and resolves the reusable native session for a read-only thread targeted by either
 * `resumeDelegationId` (a prior delegation ID or direct read-only run ID) or `resumeFromRunId`,
 * enforcing same-session/same-role/same-CLI/completed invariants and forbidding concurrent active
 * delegations or runs on the same native session chain.
 */
export function resolveDelegationResumeTargetTx(
  transaction: DbHandle,
  params: {
    readonly sessionId: string
    readonly resumeFromDelegationId?: string | null | undefined
    readonly resumeFromRunId?: string | null | undefined
    readonly targetRole: {
      readonly id: string
      readonly slug: string
      readonly agentId: 'claude' | 'codex' | 'agy'
      readonly capability: 'read_only' | 'write'
    }
    readonly excludeDelegationId?: string | undefined
    readonly excludeRunId?: string | undefined
    readonly excludeQueuedInputId?: string | undefined
    readonly checkActiveCollision?: boolean | undefined
  },
): DelegationResumeTargetResult {
  const { sessionId, resumeFromDelegationId, resumeFromRunId, targetRole } = params
  if (targetRole.capability !== 'read_only' || targetRole.id === LEAD_ROLE_ID) {
    return {
      ok: false,
      resumeFailure: 'source_role_changed',
      code: 'invalid_arguments',
      message: `Write role @${targetRole.slug} already resumes its persistent session automatically; omit resume target.`,
      nextStep: 'Retry without resuming a prior read-only thread.',
    }
  }
  const sessionRow = transaction
    .select({ parentSessionId: sessions.parentSessionId })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .get()
  if (!sessionRow || sessionRow.parentSessionId !== null) {
    return {
      ok: false,
      resumeFailure: 'source_role_changed',
      code: 'invalid_arguments',
      message: 'Resuming a read-only review thread is only supported in main sessions.',
      nextStep: 'Omit resume target to start a fresh independent check.',
    }
  }

  let sourceRunId: string | undefined
  let sourceDelegationId: string | null = null
  if (resumeFromDelegationId) {
    const source = transaction
      .select({
        id: roleDelegations.id,
        targetRoleId: roleDelegations.targetRoleId,
        targetAgentId: roleDelegations.targetAgentId,
        capability: roleDelegations.capability,
        turnWriteAccess: roleDelegations.turnWriteAccess,
        rolePersistence: roleDelegations.rolePersistence,
        status: roleDelegations.status,
        specialistRunId: roleDelegations.specialistRunId,
      })
      .from(roleDelegations)
      .where(
        and(
          eq(roleDelegations.id, resumeFromDelegationId),
          eq(roleDelegations.sessionId, sessionId),
        ),
      )
      .get()
    if (source) {
      if (
        source.targetRoleId !== targetRole.id ||
        source.targetAgentId !== targetRole.agentId ||
        source.capability !== 'read_only' ||
        source.turnWriteAccess !== 'read_only' ||
        source.rolePersistence !== 'ephemeral_cold'
      ) {
        return {
          ok: false,
          resumeFailure:
            source.targetAgentId !== targetRole.agentId
              ? 'source_cli_changed'
              : 'source_role_changed',
          code: 'invalid_arguments',
          message: `resumeDelegationId does not match a read-only delegation for @${targetRole.slug} on its current CLI (${targetRole.agentId}).`,
          nextStep:
            'Omit resumeDelegationId to start a fresh independent review on the current role and CLI.',
        }
      }
      if (source.status !== 'completed' || !source.specialistRunId) {
        return {
          ok: false,
          resumeFailure: 'source_not_completed',
          code: 'invalid_arguments',
          message: 'resumeDelegationId must reference a completed read-only delegation.',
          nextStep:
            'Wait for that delegation to complete, or omit resumeDelegationId for a fresh independent review.',
        }
      }
      sourceRunId = source.specialistRunId
      sourceDelegationId = source.id
    } else {
      // Allow Lead to seamlessly resume a completed user-direct read-only run via its resume_id.
      const directRun = transaction
        .select({ id: agentRuns.id, delegationId: agentRuns.delegationId })
        .from(agentRuns)
        .where(
          and(
            eq(agentRuns.id, resumeFromDelegationId),
            eq(agentRuns.sessionId, sessionId),
            isNull(agentRuns.delegationId),
          ),
        )
        .get()
      if (!directRun) {
        return {
          ok: false,
          resumeFailure: 'native_thread_missing',
          code: 'invalid_arguments',
          message:
            'resumeDelegationId does not match any delegation or resumable read-only thread in this session.',
          nextStep:
            'Pass a completed read-only delegationId or direct read-only resume_id in this session, or omit resumeDelegationId for a fresh review.',
        }
      }
      sourceRunId = directRun.id
      sourceDelegationId = null
    }
  } else if (resumeFromRunId) {
    sourceRunId = resumeFromRunId
  } else {
    return {
      ok: false,
      resumeFailure: 'native_thread_missing',
      code: 'invalid_arguments',
      message: 'A completed read-only delegation or run ID is required to resume.',
      nextStep: 'Omit resume target to start a fresh independent check.',
    }
  }

  const sourceRun = transaction
    .select({
      id: agentRuns.id,
      status: agentRuns.status,
      agentId: agentRuns.agentId,
      roleId: agentRuns.roleId,
      delegationId: agentRuns.delegationId,
      forkSourceRunId: agentRuns.forkSourceRunId,
      nativeThreadPersisted: sql<number>`(${agentRuns.nativeThreadPersisted} AND ${ordinaryReviewThread()})`,
      collaborationStage: agentRuns.collaborationStage,
      roleCapability: agentRuns.roleCapability,
      turnWriteAccess: agentRuns.turnWriteAccess,
      rolePersistence: agentRuns.rolePersistence,
      controlDisposition: agentRuns.controlDisposition,
      nativeSessionId: agentRuns.nativeSessionId,
      nativeEffectsState: agentRuns.nativeEffectsState,
      dispatchPhase: agentRuns.dispatchPhase,
      nativeOutcome: agentRuns.nativeOutcome,
    })
    .from(agentRuns)
    .where(and(eq(agentRuns.id, sourceRunId), eq(agentRuns.sessionId, sessionId)))
    .get()
  if (sourceRun?.delegationId && sourceDelegationId === null) {
    const linkedDelegation = transaction
      .select({
        id: roleDelegations.id,
        status: roleDelegations.status,
        specialistRunId: roleDelegations.specialistRunId,
        targetRoleId: roleDelegations.targetRoleId,
        targetAgentId: roleDelegations.targetAgentId,
        capability: roleDelegations.capability,
        turnWriteAccess: roleDelegations.turnWriteAccess,
        rolePersistence: roleDelegations.rolePersistence,
      })
      .from(roleDelegations)
      .where(
        and(
          eq(roleDelegations.id, sourceRun.delegationId),
          eq(roleDelegations.sessionId, sessionId),
        ),
      )
      .get()
    if (
      !linkedDelegation ||
      linkedDelegation.status !== 'completed' ||
      linkedDelegation.specialistRunId !== sourceRun.id ||
      linkedDelegation.targetRoleId !== targetRole.id ||
      linkedDelegation.targetAgentId !== targetRole.agentId ||
      linkedDelegation.capability !== 'read_only' ||
      linkedDelegation.turnWriteAccess !== 'read_only' ||
      linkedDelegation.rolePersistence !== 'ephemeral_cold'
    ) {
      return {
        ok: false,
        resumeFailure:
          !linkedDelegation || linkedDelegation.status !== 'completed'
            ? 'source_not_completed'
            : linkedDelegation.targetAgentId !== targetRole.agentId
              ? 'source_cli_changed'
              : 'source_role_changed',
        code: 'invalid_arguments',
        message: 'The referenced delegation does not have a resumable native review thread.',
        nextStep: 'Start a fresh independent read-only check instead.',
      }
    }
    sourceDelegationId = linkedDelegation.id
  }
  const targetNativeSessionId = sourceRun?.nativeSessionId?.trim()
  if (
    !sourceRun ||
    sourceRun.forkSourceRunId !== null ||
    !sourceRun.nativeThreadPersisted ||
    sourceRun.status !== 'completed' ||
    sourceRun.agentId !== targetRole.agentId ||
    sourceRun.roleId !== targetRole.id ||
    (sourceDelegationId !== null && sourceRun.delegationId !== sourceDelegationId) ||
    sourceRun.collaborationStage !== null ||
    sourceRun.roleCapability !== 'read_only' ||
    sourceRun.turnWriteAccess !== 'read_only' ||
    sourceRun.rolePersistence !== 'ephemeral_cold' ||
    !targetNativeSessionId
  ) {
    return {
      ok: false,
      resumeFailure:
        !sourceRun || sourceRun.status !== 'completed'
          ? 'source_not_completed'
          : sourceRun.agentId !== targetRole.agentId
            ? 'source_cli_changed'
            : sourceRun.roleId !== targetRole.id
              ? 'source_role_changed'
              : !targetNativeSessionId || !sourceRun.nativeThreadPersisted
                ? 'native_thread_missing'
                : 'source_role_changed',
      code: 'invalid_arguments',
      message: `The referenced review thread does not match a completed resumable read-only run for @${targetRole.slug} on its current CLI (${targetRole.agentId}).`,
      nextStep: 'Start a fresh independent read-only review instead.',
    }
  }
  if (sourceRun.controlDisposition === 'abandoned') {
    return {
      ok: false,
      resumeFailure: 'source_abandoned',
      code: 'delegation_resume_busy',
      message: 'The referenced review thread was abandoned and can no longer be resumed.',
      nextStep: 'Start a separate fresh review instead.',
    }
  }
  if (
    sourceRun.nativeEffectsState !== 'settled' ||
    ((sourceRun.dispatchPhase === 'possibly_sent' || sourceRun.dispatchPhase === 'accepted') &&
      sourceRun.nativeOutcome === null)
  ) {
    return {
      ok: false,
      resumeFailure: 'native_effects_unsettled',
      code: 'delegation_resume_busy',
      message: 'The referenced review thread still has unsettled or unconfirmed native work.',
      nextStep: 'Wait for that review thread to settle, or start a separate fresh review.',
    }
  }
  if (params.checkActiveCollision !== false) {
    const activeRunCollision = transaction
      .select({ id: agentRuns.id })
      .from(agentRuns)
      .where(
        and(
          eq(agentRuns.sessionId, sessionId),
          eq(agentRuns.agentId, targetRole.agentId),
          isNull(agentRuns.forkSourceRunId),
          or(
            eq(agentRuns.nativeSessionId, targetNativeSessionId),
            and(
              isNull(agentRuns.nativeSessionId),
              isNotNull(agentRuns.resumeFromRunId),
              ne(agentRuns.roleId, LEAD_ROLE_ID),
              eq(agentRuns.roleId, targetRole.id),
              sql`EXISTS (
                SELECT 1 FROM agent_runs sr
                WHERE sr.id = ${agentRuns.resumeFromRunId}
                  AND sr.session_id = ${sessionId}
                  AND sr.agent_id = ${targetRole.agentId}
                  AND sr.native_session_id = ${targetNativeSessionId}
              )`,
            ),
            and(
              isNull(agentRuns.nativeSessionId),
              isNotNull(agentRuns.delegationId),
              ne(agentRuns.roleId, LEAD_ROLE_ID),
              eq(agentRuns.roleId, targetRole.id),
              sql`EXISTS (
                SELECT 1 FROM role_delegations d
                LEFT JOIN role_delegations src ON src.id = d.resume_from_delegation_id AND src.session_id = ${sessionId}
                JOIN agent_runs sr ON sr.id = coalesce(d.resume_from_run_id, src.specialist_run_id)
                WHERE d.id = ${agentRuns.delegationId}
                  AND d.specialist_run_id = ${agentRuns.id}
                  AND d.session_id = ${sessionId}
                  AND sr.session_id = ${sessionId}
                  AND sr.agent_id = ${targetRole.agentId}
                  AND sr.native_session_id = ${targetNativeSessionId}
              )`,
            ),
          ),
          or(
            eq(agentRuns.controlDisposition, 'abandoned'),
            inArray(agentRuns.status, ['starting', 'running', 'recovering']),
            inArray(agentRuns.nativeEffectsState, ['pending', 'unknown']),
            and(
              inArray(agentRuns.dispatchPhase, ['possibly_sent', 'accepted']),
              isNull(agentRuns.nativeOutcome),
            ),
          ),
          params.excludeRunId ? ne(agentRuns.id, params.excludeRunId) : undefined,
        ),
      )
      .limit(1)
      .get()
    if (activeRunCollision) {
      return {
        ok: false,
        resumeFailure: 'thread_busy',
        code: 'delegation_resume_busy',
        message:
          'This read-only review thread is still active, abandoned, or has unconfirmed prior native execution.',
        nextStep:
          'Wait for the active or unconfirmed review thread to settle, or start a separate fresh review.',
      }
    }
    const activeDelegationCollision = transaction
      .select({ id: roleDelegations.id })
      .from(roleDelegations)
      .where(
        and(
          eq(roleDelegations.sessionId, sessionId),
          inArray(roleDelegations.status, [
            'queued_on_turn',
            'awaiting_approval',
            'approved',
            'running',
          ]),
          params.excludeDelegationId
            ? ne(roleDelegations.id, params.excludeDelegationId)
            : undefined,
          or(
            sql`EXISTS (
              SELECT 1 FROM agent_runs r
              WHERE r.id = ${roleDelegations.specialistRunId}
                AND r.session_id = ${sessionId}
                AND r.agent_id = ${targetRole.agentId}
                AND r.native_session_id = ${targetNativeSessionId}
            )`,
            sql`EXISTS (
              SELECT 1 FROM agent_runs sr
              WHERE sr.id = ${roleDelegations.resumeFromRunId}
                AND sr.session_id = ${sessionId}
                AND sr.agent_id = ${targetRole.agentId}
                AND sr.native_session_id = ${targetNativeSessionId}
            )`,
            sql`EXISTS (
              SELECT 1 FROM role_delegations src
              JOIN agent_runs sr ON sr.id = src.specialist_run_id
              WHERE src.id = ${roleDelegations.resumeFromDelegationId}
                AND src.session_id = ${sessionId}
                AND sr.session_id = ${sessionId}
                AND sr.agent_id = ${targetRole.agentId}
                AND sr.native_session_id = ${targetNativeSessionId}
            )`,
          ),
        ),
      )
      .limit(1)
      .get()
    if (activeDelegationCollision) {
      return {
        ok: false,
        resumeFailure: 'thread_busy',
        code: 'delegation_resume_busy',
        message: 'Another active or queued delegation is already resuming this review thread.',
        nextStep:
          'Wait for that resumed delegation to finish, or omit resumeDelegationId to start a separate fresh review in parallel.',
      }
    }
    if (
      findQueuedDirectResumeCollisionTx(
        transaction,
        sessionId,
        targetRole.agentId,
        targetNativeSessionId,
        params.excludeQueuedInputId,
      )
    ) {
      return {
        ok: false,
        resumeFailure: 'thread_busy',
        code: 'delegation_resume_busy',
        message: 'Another queued follow-up is already waiting to resume this review thread.',
        nextStep: 'Wait for that queued follow-up to complete, or start a separate fresh review.',
      }
    }
  }
  return {
    ok: true,
    nativeSessionId: targetNativeSessionId,
    sourceRunId: sourceRun.id,
    sourceDelegationId,
  }
}

export function resolveParentRunDelegationPolicyTx(
  host: ConversationRepositoryHost,
  parentRun: {
    readonly id: string
    readonly sessionId: string
    readonly roleId: string | null
    readonly delegationId: string | null
    readonly runPurpose?: string | null | undefined
    readonly collaborationStage: string | null
  },
  isSideChat: boolean,
): LeadDelegationPolicy {
  const auth = host.collaborationTurnAuthorization(parentRun.id)
  const task = auth ? collaboration(host, parentRun.sessionId) : undefined
  const sameTask = task && auth && task.id === auth.taskId ? task : undefined
  const stage = auth?.stage ?? parentRun.collaborationStage ?? undefined
  const base = resolveLeadDelegationPolicy({
    roleId: parentRun.roleId ?? LEAD_ROLE_ID,
    subagentDepth: parentRun.delegationId ? 1 : 0,
    isSideChat,
    stage,
    openMode: sameTask ? isCollaborationOpenMode(sameTask) : undefined,
    replyIntentKind: auth?.replyIntentBasis?.kind,
    isReviewCommand: stage === 'plan_review' || stage === 'code_review',
  })
  if (
    base !== 'none' &&
    parentRun.runPurpose === 'delegation_synthesis' &&
    delegationResumeFacts(host, parentRun.id).strictFrozenResume
  ) {
    return 'read_only_only'
  }
  return base
}

export function isLeadRunSupersededTx(
  host: ConversationRepositoryHost,
  transaction: DbHandle,
  parentRun: {
    readonly id: string
    readonly sessionId: string
    readonly userMessageId: string
    readonly agentId?: 'claude' | 'codex' | 'agy' | undefined
    readonly bindingGeneration?: number | null | undefined
    readonly controlDisposition?: string | null | undefined
    readonly nativeEffectsState?: string | null | undefined
  },
  options?: {
    readonly existingTask?: boolean
    readonly allowPriorIsolatedReaders?: boolean
    readonly retryDeliveryFor?: string
  },
): boolean {
  if (host.hasCommittedUserStop(parentRun.id)) return true
  const parentMeta = transaction
    .select({
      rowid: sql<number>`rowid`,
      generation: agentRuns.workspaceGeneration,
      currentGeneration: workspaceGenerationFor(parentRun.sessionId),
      workflow: agentRuns.collaborationTaskId,
      purpose: agentRuns.runPurpose,
      fork: agentRuns.forkSourceRunId,
      role: agentRuns.roleId,
      agentId: agentRuns.agentId,
      bindingGeneration: agentRuns.bindingGeneration,
      controlDisposition: agentRuns.controlDisposition,
      nativeEffectsState: agentRuns.nativeEffectsState,
    })
    .from(agentRuns)
    .where(eq(agentRuns.id, parentRun.id))
    .get()
  if (!parentMeta || parentMeta.generation !== parentMeta.currentGeneration) return true
  const controlDisposition = parentRun.controlDisposition ?? parentMeta?.controlDisposition
  const nativeEffectsState = parentRun.nativeEffectsState ?? parentMeta?.nativeEffectsState
  if (controlDisposition === 'abandoned' || nativeEffectsState === 'unknown') return true

  const parentAgentId = parentRun.agentId ?? parentMeta?.agentId
  if (parentAgentId) {
    // Query Lead's primary key `(sessionId, LEAD_ROLE_ID)` WITHOUT filtering by old `agentId`
    // so an in-place Lead CLI switch (`resetRoleNativeContextForCliSwitch`) is always detected.
    const leadContext = transaction
      .select({
        agentId: nativeAgentContexts.agentId,
        bindingGeneration: nativeAgentContexts.bindingGeneration,
        continuationState: nativeAgentContexts.continuationState,
      })
      .from(nativeAgentContexts)
      .where(
        and(
          eq(nativeAgentContexts.sessionId, parentRun.sessionId),
          eq(nativeAgentContexts.roleId, LEAD_ROLE_ID),
        ),
      )
      .get()
    if (
      leadContext &&
      (leadContext.agentId !== parentAgentId ||
        leadContext.continuationState === 'rebuilding' ||
        leadContext.bindingGeneration !==
          (parentRun.bindingGeneration ?? parentMeta?.bindingGeneration ?? 1))
    ) {
      return true
    }
  }

  // Already-admitted ordinary tasks survive another user turn. Never extend this
  // exception to new wake calls, superseded native bindings or workflow authority.
  if (
    (options?.existingTask || options?.retryDeliveryFor) &&
    parentMeta?.role === LEAD_ROLE_ID &&
    !parentMeta.workflow &&
    !parentMeta.fork &&
    (nativeEffectsState === 'settled' ||
      (nativeEffectsState === 'pending' &&
        parentAgentId === 'claude' &&
        !transaction.get(sql`
          SELECT 1 FROM role_delegations d
          WHERE d.parent_run_id = ${parentRun.id}
            AND d.status IN ('queued_on_turn', 'awaiting_approval', 'approved', 'running')
            AND (d.capability = 'write' OR (d.native_call_id LIKE 'claude:wake:%'
              AND (d.capability IS NOT 'read_only' OR d.turn_write_access IS NOT 'read_only'
                OR d.role_persistence IS NOT 'ephemeral_cold')))
          LIMIT 1
        `)))
  ) {
    const task = collaboration(host, parentRun.sessionId)
    if (!task || task.status === 'complete') return false
  }
  const parentRowid = parentMeta?.rowid
  const newerOrActiveRun = transaction
    .select({ id: agentRuns.id })
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.sessionId, parentRun.sessionId),
        ne(agentRuns.id, parentRun.id),
        ne(agentRuns.runPurpose, 'incremental_triage'),
        options?.allowPriorIsolatedReaders &&
          parentRowid !== undefined &&
          !parentMeta?.workflow &&
          !parentMeta?.fork
          ? sql`NOT EXISTS (SELECT 1 FROM role_delegations d
            JOIN agent_runs prior ON prior.id=d.parent_run_id
            WHERE d.id="agent_runs".delegation_id AND d.session_id="agent_runs".session_id
              AND d.specialist_run_id="agent_runs".id AND prior.fork_source_run_id IS NULL
              AND prior.session_id=d.session_id AND prior.rowid < ${parentRowid}
              AND prior.role_id='lead' AND prior.collaboration_task_id IS NULL
              AND d.capability='read_only' AND d.turn_write_access='read_only' AND d.role_persistence='ephemeral_cold'
              AND "agent_runs".role_id<>'lead' AND "agent_runs".run_purpose='delegated_specialist'
              AND "agent_runs".collaboration_task_id IS NULL AND "agent_runs".fork_source_run_id IS NULL
              AND "agent_runs".role_capability='read_only' AND "agent_runs".turn_write_access='read_only'
              AND "agent_runs".role_persistence='ephemeral_cold' AND ("agent_runs".status IN ('starting','running')
                OR ("agent_runs".status='completed' AND "agent_runs".native_effects_state IN ('settled','not_dispatched'))))`
          : undefined,
        options?.existingTask === false && !parentMeta?.workflow
          ? sql`NOT (role_id<>'lead' AND collaboration_task_id IS NULL AND
          (run_purpose='delegated_specialist' OR (role_capability IS 'write' AND rowid<${parentRowid ?? 0})))
          AND NOT (run_purpose='delegation_synthesis' AND role_id='lead' AND role_persistence='persistent'
            AND collaboration_task_id IS NULL AND delegation_id IS NULL AND fork_source_run_id IS NULL
            AND turn_write_access='read_only')
          AND NOT (run_purpose='delegation_clarification' AND role_id='lead' AND role_persistence='ephemeral_cold'
            AND collaboration_task_id IS NULL AND delegation_id IS NOT NULL AND turn_write_access='read_only'
            AND EXISTS (SELECT 1 FROM role_delegations cd WHERE cd.id="agent_runs".delegation_id
              AND cd.session_id="agent_runs".session_id AND cd.capability='read_only'))`
          : undefined,
        sql`NOT EXISTS (SELECT 1 FROM role_delegations d WHERE d.parent_run_id = ${parentRun.id} AND (d.specialist_run_id = "agent_runs"."id" OR d.id = "agent_runs"."delegation_id"))`,
        options?.retryDeliveryFor
          ? sql`NOT (
          ${agentRuns.status} = 'failed'
          AND (
            EXISTS (
              SELECT 1 FROM agent_event_journal ev
              JOIN json_each(ev.payload,'$.batchDelegationIds') member
              WHERE ev.session_id = ${parentRun.sessionId} AND ev.run_id = ${agentRuns.id}
                AND ev.event_type='delegation.lead_resume_reverted_unstarted'
                AND member.value=${options.retryDeliveryFor}
            )
            OR (
              ${agentRuns.dispatchPhase} IN ('not_sent', 'rejected')
              AND ${agentRuns.nativeTurnId} IS NULL
              AND ${agentRuns.nativeOutcome} IS NULL
              AND ${agentRuns.nativeEffectsState} IN ('not_dispatched', 'settled')
              AND EXISTS (
                SELECT 1 FROM conversation_messages um
                WHERE um.id = ${agentRuns.userMessageId}
                  AND um.is_visible = 0
              )
            )
          )
        )`
          : undefined,
        parentRowid !== undefined
          ? or(
              sql`rowid > ${parentRowid}`,
              inArray(agentRuns.status, ['starting', 'running', 'recovering']),
            )
          : inArray(agentRuns.status, ['starting', 'running', 'recovering']),
      ),
    )
    .limit(1)
    .get()
  if (newerOrActiveRun) return true

  const mainSynthesis =
    parentMeta?.purpose === 'delegation_synthesis' && !parentMeta.workflow && !parentMeta.fork
  return mainSynthesis
    ? hasSupersedingUserInputTx(transaction, parentRun.sessionId, parentRun.id)
    : hasNewerIndependentUserTurnTx(transaction, parentRun.sessionId, parentRun.userMessageId, true)
}

function validateRoleDelegationCandidateTx(
  host: ConversationRepositoryHost,
  transaction: DbHandle,
  input: Omit<EnqueueRoleDelegationInput, 'nativeCallId'>,
  rootUserMessageId: string,
  parsedData: {
    readonly roleSlug: string
    readonly goal: string
    readonly doneCriteria: string
    readonly brief?: string | undefined
    readonly deliveryMode: (typeof roleDelegations.$inferSelect)['deliveryMode']
    readonly resumeDelegationId?: string | undefined
  },
  forbidWriteRoles: boolean,
  parentRun: {
    readonly id: string
    readonly sessionId: string
    readonly userMessageId: string
    readonly ordinaryLead: boolean
    readonly runPurpose: string | null
    readonly status: string
    readonly turnWriteAccess: string | null
  },
):
  | {
      readonly ok: true
      readonly activeRole: typeof sessionRoles.$inferSelect
      readonly executionPolicy: Extract<RoleExecutionPolicyResult, { readonly ok: true }>
      readonly resumeNativeSessionId?: string | undefined
      readonly resumeSourceDelegationId?: string | null | undefined
      readonly resumeSourceRunId?: string | null | undefined
    }
  | Extract<DelegateRoleResult, { readonly ok: false }> {
  const activeRole = transaction
    .select()
    .from(sessionRoles)
    .where(
      and(
        eq(sessionRoles.sessionId, input.sessionId),
        eq(sessionRoles.slug, parsedData.roleSlug),
        isNull(sessionRoles.retiredAt),
      ),
    )
    .get()

  if (
    activeRole?.capability === 'write' &&
    hasSupersedingUserInputTx(transaction, input.sessionId, input.parentRunId)
  )
    return supersededWriteRejection
  const allowCompletedWake = input.allowCompletedWake === true
  const parentRunStatus = parentRun.status
  const parentIsReadOnly = parentRun.turnWriteAccess === 'read_only'
  if (allowCompletedWake) {
    if (parentRunStatus !== 'completed') {
      return {
        ok: false,
        code: parentRunStatus === 'running' ? 'turn_already_settled' : 'turn_superseded',
        message: 'Background wake delegation requires a completed Lead turn.',
        nextStep: 'Wait for the next user message.',
      }
    }
    if (
      isLeadRunSupersededTx(host, transaction, parentRun, {
        allowPriorIsolatedReaders: activeRole?.capability === 'read_only',
      }) ||
      hasSupersedingUserInputTx(transaction, input.sessionId, input.parentRunId)
    ) {
      return {
        ok: false,
        code: 'turn_superseded',
        message: 'A newer turn, user message, or stop has superseded this background wake.',
        nextStep: 'Do not delegate from this background notification; wait for the next user turn.',
      }
    }
  } else if (
    parentRunStatus !== 'starting' &&
    parentRunStatus !== 'running' &&
    parentRunStatus !== 'recovering'
  ) {
    return {
      ok: false,
      code: 'turn_already_settled',
      message: 'This Lead turn has already settled and cannot enqueue a new delegation.',
      nextStep: 'Wait for the next user message.',
    }
  }

  // Same-turn Plan-wins conflict (Invariant I6): once a Plan or workflow decision has been
  // submitted on this workflow turn, delegate_role is rejected cleanly.
  const wfTurn = transaction
    .select({
      stage: workflowTurns.stage,
      planBodyId: workflowTurns.planBodyId,
      planNativeId: workflowTurns.planNativeId,
      verdict: workflowTurns.verdict,
      reportBodyId: workflowTurns.reportBodyId,
    })
    .from(workflowTurns)
    .where(eq(workflowTurns.runId, input.parentRunId))
    .get()
  if (
    (wfTurn &&
      (wfTurn.planBodyId !== null ||
        wfTurn.planNativeId !== null ||
        wfTurn.verdict !== null ||
        wfTurn.reportBodyId !== null)) ||
    host.workflowInputResult(input.parentRunId) !== undefined ||
    host.workflowPlanHasUnansweredInput(input.parentRunId) ||
    host.workflowOpenPlanPublishIntents(input.parentRunId).length > 0
  ) {
    return {
      ok: false,
      code: 'turn_already_settled',
      message: 'A plan or decision was already submitted on this turn; cannot also delegate.',
      nextStep: 'Finish this turn normally without calling delegate_role.',
    }
  }

  const existingOnParent = transaction
    .select({
      nativeCallId: roleDelegations.nativeCallId,
      id: roleDelegations.id,
      status: roleDelegations.status,
      capability: roleDelegations.capability,
      turnWriteAccess: roleDelegations.turnWriteAccess,
      rolePersistence: roleDelegations.rolePersistence,
    })
    .from(roleDelegations)
    .where(eq(roleDelegations.parentRunId, input.parentRunId))
    .all()
  if (
    allowCompletedWake &&
    existingOnParent.some(
      (row) =>
        !row.nativeCallId.startsWith('claude:wake:') ||
        (row.status !== 'queued_on_turn' && !isConcurrentReadDelegation(row)),
    )
  ) {
    return {
      ok: false,
      code: 'turn_superseded',
      message: 'This Lead turn already has foreground or advanced delegations.',
      nextStep: 'Do not delegate from this background notification; wait for the next user turn.',
    }
  }
  if (!activeRole) {
    const retiredRole = transaction
      .select({ id: sessionRoles.id })
      .from(sessionRoles)
      .where(
        and(
          eq(sessionRoles.sessionId, input.sessionId),
          eq(sessionRoles.slug, parsedData.roleSlug),
          isNotNull(sessionRoles.retiredAt),
        ),
      )
      .limit(1)
      .get()
    return retiredRole
      ? {
          ok: false,
          code: 'role_retired',
          message: `Role @${parsedData.roleSlug} has been retired in this session.`,
          nextStep: 'Choose an active role from the session roster or handle the task directly.',
        }
      : {
          ok: false,
          code: 'role_not_found',
          message: `No active role named @${parsedData.roleSlug} exists in this session.`,
          nextStep: 'Pick an active @role from the roster or complete the work directly.',
        }
  }

  // Validation, native completion and background wake share the original
  // roster. A slug can be rebound while a native tool call is outstanding;
  // compatible read-only edits keep the same role/CLI/capability and adopt the saved settings.
  const expected = input.expectedRole
  if (
    expected !== undefined &&
    (!expected ||
      expected.id !== activeRole.id ||
      expected.agentId !== activeRole.agentId ||
      expected.capability !== activeRole.capability ||
      (activeRole.capability !== 'read_only' &&
        expected.definitionRevision !== activeRole.definitionRevision))
  ) {
    return {
      ok: false,
      code: 'turn_superseded',
      message: 'The requested role changed after this Lead turn started.',
      nextStep: 'Use the updated role roster on a new Lead turn. Do not retry this request.',
    }
  }

  // Validate native resume eligibility before
  // turn-level write/mix conflict checks so semantically invalid arguments consistently report
  // `invalid_arguments` regardless of whether a prior call is still staged or already enqueued.
  const parentAuth = host.collaborationTurnAuthorization(input.parentRunId)
  if (
    parsedData.deliveryMode === 'on_result' &&
    (activeRole.capability !== 'read_only' || !parentRun.ordinaryLead || wfTurn || parentAuth)
  ) {
    return {
      ok: false,
      code: 'invalid_arguments',
      message: 'Early delivery requires a read-only role on an ordinary main-session Lead turn.',
      nextStep: 'Omit deliveryMode or use "with_batch".',
    }
  }
  const parentStrictFrozenResume =
    parentRun.runPurpose === 'delegation_synthesis' &&
    delegationResumeFacts(host, parentRun.id).strictFrozenResume
  const isStrictFrozen = Boolean(
    parentStrictFrozenResume ||
    (wfTurn && !['implement', 'repair', 'collaborate'].includes(wfTurn.stage)) ||
    parentAuth?.replyIntentBasis?.kind === 'ask_only' ||
    (parentAuth && !['implement', 'repair', 'collaborate'].includes(parentAuth.stage)),
  )
  const turnWriteAccess = activeRole.capability === 'write' ? 'write' : 'read_only'
  const executionPolicy = resolveRoleExecutionPolicy({
    roleId: activeRole.id,
    capability: activeRole.capability,
    turnWriteAccess,
    invocation: { kind: 'delegated', resumeDelegationId: parsedData.resumeDelegationId },
    strictFrozenReadOnly: isStrictFrozen,
    collaborationStage: parentAuth?.stage,
  })
  if (!executionPolicy.ok) return executionPolicy

  if (existingOnParent.some((row) => row.capability === 'write')) {
    return {
      ok: false,
      code: 'delegation_already_queued',
      message: 'Only one file-editing delegation may be queued per Lead turn.',
      nextStep: 'Finish this short turn so Pact can execute the queued delegation.',
    }
  }

  if (existingOnParent.length > 0 && activeRole.capability !== 'read_only') {
    return {
      ok: false,
      code: 'delegation_already_queued',
      message: 'Cannot mix file-editing and parallel read-only delegations in the same turn.',
      nextStep: 'Finish this short turn so Pact can execute the queued read-only delegations.',
    }
  }

  if (activeRole.capability === 'write' && forbidWriteRoles) {
    return {
      ok: false,
      code: 'write_role_forbidden_in_plan',
      message: `Role @${activeRole.slug} has file-editing capability and cannot be delegated during read-only or planning stages.`,
      nextStep: 'Delegate to a read-only role (such as @advisor) or finish the plan first.',
    }
  }

  if (activeRole.capability === 'write') {
    const rejection = writerConflictRejection(
      transaction,
      { sessionId: input.sessionId, rootUserMessageId, targetRoleId: activeRole.id },
      parsedData,
    )
    if (rejection) return rejection
  }

  const priorUnavailable = transaction
    .select({ id: roleDelegations.id })
    .from(roleDelegations)
    .where(
      and(
        eq(roleDelegations.sessionId, input.sessionId),
        eq(roleDelegations.rootUserMessageId, rootUserMessageId),
        eq(roleDelegations.targetRoleId, activeRole.id),
        eq(roleDelegations.targetRoleRevision, activeRole.definitionRevision),
        eq(roleDelegations.status, 'failed'),
        eq(roleDelegations.declineCode, 'role_cli_unavailable'),
        isNull(roleDelegations.specialistRunId),
      ),
    )
    .limit(1)
    .get()
  if (priorUnavailable) {
    return {
      ok: false,
      code: 'role_cli_unavailable',
      message: `Role @${activeRole.slug} failed to start earlier on this message because its CLI was unavailable.`,
      nextStep: parentIsReadOnly
        ? 'Delegate to a different available role, or explain the blocker and guide the user to Session settings.'
        : 'Finish this turn directly or delegate to a different available role.',
    }
  }

  // SQLite trim defaults to ASCII space. Match JS trim on historical goals too.
  const trimChars =
    ' \t\n\v\f\r\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff'
  const priorDeclined = transaction
    .select({ id: roleDelegations.id })
    .from(roleDelegations)
    .where(
      and(
        eq(roleDelegations.sessionId, input.sessionId),
        eq(roleDelegations.rootUserMessageId, rootUserMessageId),
        eq(roleDelegations.targetRoleId, activeRole.id),
        eq(roleDelegations.status, 'declined'),
        sql`${roleDelegations.declineCode} IS NOT ${USER_SKIPPED_QUEUED_REASON}`,
        activeRole.capability === 'write' || parentIsReadOnly
          ? undefined
          : sql`trim(${roleDelegations.goal}, ${trimChars}) = ${parsedData.goal.trim()}`,
      ),
    )
    .limit(1)
    .get()
  if (priorDeclined) {
    return {
      ok: false,
      code: 'role_declined_on_message',
      message: `The user already declined delegating to @${activeRole.slug} on this message.`,
      nextStep: parentIsReadOnly
        ? 'Do not re-request this role on this message. Summarize the current state or guide the user to update roles or Lead access in Session settings.'
        : 'Do not re-request this role on this message. Complete the task directly or ask the user how to proceed.',
    }
  }

  let resumeNativeSessionId: string | undefined
  let resumeSourceDelegationId: string | null = null
  let resumeSourceRunId: string | null = null
  if (parsedData.resumeDelegationId !== undefined) {
    const resolvedResume = resolveDelegationResumeTargetTx(transaction, {
      sessionId: input.sessionId,
      resumeFromDelegationId: parsedData.resumeDelegationId,
      targetRole: {
        id: activeRole.id,
        slug: activeRole.slug,
        agentId: activeRole.agentId,
        capability: activeRole.capability,
      },
    })
    if (!resolvedResume.ok) return resolvedResume
    resumeNativeSessionId = resolvedResume.nativeSessionId
    resumeSourceDelegationId = resolvedResume.sourceDelegationId
    resumeSourceRunId = resolvedResume.sourceRunId
  }

  if (existingOnParent.length >= MAX_READ_ONLY_DELEGATIONS_PER_TURN) {
    return {
      ok: false,
      code: 'delegation_already_queued',
      message: `At most ${MAX_READ_ONLY_DELEGATIONS_PER_TURN} read-only delegations may be queued in parallel per Lead turn.`,
      nextStep: 'Finish this short turn so Pact can execute the queued parallel delegations.',
    }
  }

  return {
    ok: true,
    activeRole,
    executionPolicy,
    ...(resumeNativeSessionId !== undefined ? { resumeNativeSessionId } : {}),
    resumeSourceDelegationId,
    resumeSourceRunId,
  }
}

function parseRoleDelegationInput(
  input: Omit<EnqueueRoleDelegationInput, 'nativeCallId'> & { nativeCallId?: string },
) {
  const {
    sessionId: _session,
    parentRunId: _parent,
    rootUserMessageId: _root,
    nativeCallId: _call,
    expectedRole: _role,
    forbidWriteRoles: _forbid,
    allowCompletedWake: _wake,
    ...request
  } = input
  return delegateRoleInputSchema.safeParse(request)
}

function resolveRoleDelegationCallerContextTx(
  host: ConversationRepositoryHost,
  transaction: DbHandle,
  input: Omit<EnqueueRoleDelegationInput, 'nativeCallId'>,
) {
  const parentRun = transaction
    .select({
      id: agentRuns.id,
      sessionId: agentRuns.sessionId,
      userMessageId: agentRuns.userMessageId,
      agentId: agentRuns.agentId,
      bindingGeneration: agentRuns.bindingGeneration,
      controlDisposition: agentRuns.controlDisposition,
      nativeEffectsState: agentRuns.nativeEffectsState,
      status: agentRuns.status,
      roleId: agentRuns.roleId,
      delegationId: agentRuns.delegationId,
      runPurpose: agentRuns.runPurpose,
      turnWriteAccess: agentRuns.turnWriteAccess,
      collaborationStage: agentRuns.collaborationStage,
      ordinaryLead:
        sql<boolean>`run_purpose='ordinary' AND role_persistence='persistent' AND collaboration_task_id IS NULL AND collaboration_stage IS NULL AND fork_source_run_id IS NULL AND fanout_batch_id IS NULL`.mapWith(
          Boolean,
        ),
    })
    .from(agentRuns)
    .where(eq(agentRuns.id, input.parentRunId))
    .get()

  if (!parentRun || parentRun.sessionId !== input.sessionId) {
    return {
      ok: false as const,
      code: 'unauthorized_caller' as const,
      message: 'Delegation caller does not match an active Lead Run in this session.',
      nextStep: 'End this turn without delegating.',
    }
  }
  if ((parentRun.roleId ?? LEAD_ROLE_ID) !== LEAD_ROLE_ID || parentRun.delegationId !== null) {
    return {
      ok: false as const,
      code: 'unauthorized_caller' as const,
      message: 'Only the Lead root turn can invoke delegate_role.',
      nextStep: 'Complete your assigned scope directly without delegating.',
    }
  }
  const sessionRow = transaction
    .select({ parentSessionId: sessions.parentSessionId })
    .from(sessions)
    .where(eq(sessions.id, input.sessionId))
    .get()
  if (!sessionRow || sessionRow.parentSessionId !== null) {
    return {
      ok: false as const,
      code: 'unauthorized_caller' as const,
      message: 'Side chats cannot invoke delegate_role.',
      nextStep: 'Answer directly in this side chat without delegating.',
    }
  }
  const rootUserMessageId = input.rootUserMessageId || parentRun.userMessageId
  const delegationPolicy = resolveParentRunDelegationPolicyTx(host, parentRun, false)
  if (delegationPolicy === 'none') {
    return {
      ok: false as const,
      code: 'unauthorized_caller' as const,
      message: 'Delegation is not allowed during this workflow stage.',
      nextStep: 'Complete this turn without invoking delegate_role.',
    }
  }
  return {
    ok: true as const,
    parentRun,
    rootUserMessageId,
    forbidWriteRoles: input.forbidWriteRoles === true || delegationPolicy === 'read_only_only',
  }
}

export type RunDelegationResumeResolution =
  | { readonly kind: 'fresh' }
  | { readonly kind: 'resume'; readonly nativeSessionId: string }
  | { readonly kind: 'invalid'; readonly message: string; readonly failure: ResumeFailure }

/**
 * Authoritative dispatch-time resolution of a specialist run's delegated resume target,
 * reusing `resolveDelegationResumeTargetTx` so pre-validation, enqueue, launch, and dispatch
 * enforce one identical eligibility & abandoned-thread predicate (zero silent cold-start).
 */
export function hasEnqueuedRoleDelegation(
  host: ConversationRepositoryHost,
  parentRunId: string,
  nativeCallId: string,
): boolean {
  const trimmed = nativeCallId.trim()
  if (!trimmed) return false
  return Boolean(
    host.database
      .select({ id: roleDelegations.id })
      .from(roleDelegations)
      .where(
        and(
          eq(roleDelegations.parentRunId, parentRunId),
          eq(roleDelegations.nativeCallId, trimmed),
        ),
      )
      .get(),
  )
}

export function resolveDelegationResumeForRun(
  host: ConversationRepositoryHost,
  run: Pick<
    AgentRun,
    | 'id'
    | 'sessionId'
    | 'agentId'
    | 'roleId'
    | 'roleSlug'
    | 'roleCapability'
    | 'turnWriteAccess'
    | 'rolePersistence'
    | 'delegationId'
    | 'resumeFromRunId'
  >,
): RunDelegationResumeResolution {
  const storedRunResume = host.database
    .select({
      resumeFromRunId: agentRuns.resumeFromRunId,
      nativeThreadPersisted: sql<number>`(${agentRuns.nativeThreadPersisted} AND ${ordinaryReviewThread()})`,
    })
    .from(agentRuns)
    .where(and(eq(agentRuns.id, run.id), eq(agentRuns.sessionId, run.sessionId)))
    .get()
  const delegation = run.delegationId
    ? host.database
        .select()
        .from(roleDelegations)
        .where(
          and(
            eq(roleDelegations.id, run.delegationId),
            eq(roleDelegations.sessionId, run.sessionId),
          ),
        )
        .get()
    : undefined
  const directResumeFromRunId = run.resumeFromRunId ?? storedRunResume?.resumeFromRunId ?? null
  const hasExplicitResumeIntent = Boolean(
    directResumeFromRunId ||
    (delegation &&
      delegation.specialistRunId === run.id &&
      (delegation.resumeFromDelegationId || delegation.resumeFromRunId)),
  )
  if (!hasExplicitResumeIntent) return { kind: 'fresh' }
  if (
    !run.roleId ||
    run.roleId === LEAD_ROLE_ID ||
    run.roleCapability !== 'read_only' ||
    run.turnWriteAccess !== 'read_only' ||
    run.rolePersistence !== 'ephemeral_cold' ||
    (storedRunResume && !storedRunResume.nativeThreadPersisted)
  ) {
    return {
      kind: 'invalid',
      failure: 'source_role_changed',
      message: 'This run cannot resume a read-only review thread.',
    }
  }
  if (run.delegationId) {
    if (
      !delegation ||
      delegation.specialistRunId !== run.id ||
      delegation.targetRoleId !== run.roleId ||
      delegation.targetAgentId !== run.agentId ||
      delegation.capability !== 'read_only' ||
      delegation.turnWriteAccess !== 'read_only' ||
      delegation.rolePersistence !== 'ephemeral_cold'
    ) {
      return {
        kind: 'invalid',
        failure:
          delegation?.targetAgentId !== run.agentId ? 'source_cli_changed' : 'source_role_changed',
        message: 'This delegated run cannot resume the referenced review thread.',
      }
    }
    const resolved = resolveDelegationResumeTargetTx(host.database, {
      sessionId: run.sessionId,
      resumeFromDelegationId: delegation.resumeFromDelegationId,
      resumeFromRunId: delegation.resumeFromRunId,
      targetRole: {
        id: delegation.targetRoleId,
        slug: run.roleSlug ?? delegation.targetRoleSlug,
        agentId: delegation.targetAgentId,
        capability: delegation.capability,
      },
      excludeDelegationId: delegation.id,
      excludeRunId: run.id,
    })
    return resolved.ok
      ? { kind: 'resume', nativeSessionId: resolved.nativeSessionId }
      : {
          kind: 'invalid',
          failure: resolved.resumeFailure ?? 'native_resume_rejected',
          message: resolved.message,
        }
  }
  const resolved = resolveDelegationResumeTargetTx(host.database, {
    sessionId: run.sessionId,
    resumeFromRunId: directResumeFromRunId,
    targetRole: {
      id: run.roleId,
      slug: run.roleSlug ?? run.roleId,
      agentId: run.agentId,
      capability: 'read_only',
    },
    excludeRunId: run.id,
  })
  return resolved.ok
    ? { kind: 'resume', nativeSessionId: resolved.nativeSessionId }
    : {
        kind: 'invalid',
        failure: resolved.resumeFailure ?? 'native_resume_rejected',
        message: resolved.message,
      }
}

/**
 * Read-only pre-validation of a `delegate_role` call (used before ACP tool completion staging so
 * models receive immediate structured feedback without mutating SQLite before confirmation).
 */
export function validateRoleDelegation(
  host: ConversationRepositoryHost,
  input: Omit<EnqueueRoleDelegationInput, 'nativeCallId'>,
): ValidateRoleDelegationResult {
  const parsed = parseRoleDelegationInput(input)
  if (!parsed.success) {
    return {
      ok: false,
      code: 'invalid_arguments',
      message: parsed.error.issues[0]?.message ?? 'Invalid delegate_role arguments.',
      nextStep: 'Correct the arguments (valid @role slug, goal, doneCriteria) or proceed directly.',
    }
  }
  const caller = resolveRoleDelegationCallerContextTx(host, host.database, input)
  if (!caller.ok) return caller

  const validated = validateRoleDelegationCandidateTx(
    host,
    host.database,
    input,
    caller.rootUserMessageId,
    parsed.data,
    caller.forbidWriteRoles,
    caller.parentRun,
  )
  if (!validated.ok) return validated
  return {
    ok: true,
    targetRoleSlug: validated.activeRole.slug,
    capability: validated.activeRole.capability,
    ...(validated.resumeNativeSessionId !== undefined
      ? { resumeNativeSessionId: validated.resumeNativeSessionId }
      : {}),
  }
}

/**
 * Atomically and idempotently enqueues a single `delegate_role` request on an active Lead Run
 * keyed by `(parent_run_id, native_call_id)` (Invariants I5, I6, I11).
 */
export function enqueueRoleDelegation(
  host: ConversationRepositoryHost,
  input: EnqueueRoleDelegationInput,
): DelegateRoleResult {
  const nativeCallId = input.nativeCallId.trim()
  if (!nativeCallId || nativeCallId.length > MAX_NATIVE_CALL_ID_CHARS) {
    return {
      ok: false,
      code: 'invalid_arguments',
      message: 'Delegation call requires a bounded native call identifier.',
      nextStep: 'Retry with valid delegation arguments or handle the task directly.',
    }
  }

  const parsed = parseRoleDelegationInput(input)
  if (!parsed.success) {
    return {
      ok: false,
      code: 'invalid_arguments',
      message: parsed.error.issues[0]?.message ?? 'Invalid delegate_role arguments.',
      nextStep: 'Correct the arguments (valid @role slug, goal, doneCriteria) or proceed directly.',
    }
  }

  const normalizedContextRefs = parsed.data.contextRefs ?? []
  const normalizedSuggestedPaths = parsed.data.suggestedPaths ?? []

  return host.database.transaction((transaction) => {
    const caller = resolveRoleDelegationCallerContextTx(host, transaction, input)
    if (!caller.ok) return caller
    const { parentRun, rootUserMessageId, forbidWriteRoles } = caller
    let intentRevision: number | SQL
    if (parentRun.runPurpose === 'delegation_synthesis') {
      const resumeFacts = delegationResumeFacts(host, input.parentRunId)
      const receipt = transaction.get<{
        total: number
        withRev: number
        minDelRev: number | null
        maxDelRev: number | null
        minOrigRev: number | null
      }>(sql`SELECT count(*) total, count(delivery_intent_revision) withRev,
          min(delivery_intent_revision) minDelRev, max(delivery_intent_revision) maxDelRev,
          min(intent_revision) minOrigRev FROM result_deliveries
        WHERE delivery_run_id=${input.parentRunId} AND session_id=${input.sessionId}`)
      if (
        !receipt?.total ||
        receipt.withRev !== receipt.total ||
        receipt.minDelRev === null ||
        receipt.minDelRev !== receipt.maxDelRev ||
        receipt.minOrigRev === null
      )
        return {
          ok: false,
          code: 'turn_superseded',
          message: 'The synthesis delivery authorization is unavailable.',
          nextStep: 'Wait for the next user message.',
        }
      intentRevision = resumeFacts.strictFrozenResume ? receipt.minOrigRev : receipt.minDelRev
    } else {
      intentRevision = sql`(SELECT intent_revision FROM sessions WHERE id=${input.sessionId})`
    }

    const contextRefsJson = JSON.stringify(normalizedContextRefs)
    const suggestedPathsJson = JSON.stringify(normalizedSuggestedPaths)

    const existingSameCall = transaction
      .select()
      .from(roleDelegations)
      .where(
        and(
          eq(roleDelegations.parentRunId, input.parentRunId),
          eq(roleDelegations.nativeCallId, nativeCallId),
        ),
      )
      .get()

    if (existingSameCall) {
      if (
        existingSameCall.declineCode === 'superseded_by_user_input' ||
        (existingSameCall.status === 'queued_on_turn' &&
          cancelSupersededWriteTx(host, transaction, existingSameCall))
      )
        return supersededWriteRejection
      const existingResumeRef =
        existingSameCall.resumeFromDelegationId ?? existingSameCall.resumeFromRunId ?? null
      const samePayload =
        existingSameCall.targetRoleSlug === parsed.data.roleSlug &&
        existingSameCall.deliveryMode === parsed.data.deliveryMode &&
        existingSameCall.goal === parsed.data.goal &&
        existingSameCall.doneCriteria === parsed.data.doneCriteria &&
        (existingSameCall.brief ?? null) === (parsed.data.brief ?? null) &&
        existingSameCall.contextRefsJson === contextRefsJson &&
        existingSameCall.suggestedPathsJson === suggestedPathsJson &&
        (existingResumeRef === (parsed.data.resumeDelegationId ?? null) ||
          (existingSameCall.resumeFromRunId !== null &&
            existingSameCall.resumeFromRunId === (parsed.data.resumeDelegationId ?? null))) &&
        !(forbidWriteRoles && existingSameCall.capability === 'write')
      if (samePayload && existingSameCall.status === 'queued_on_turn') {
        return {
          ok: true,
          delegationId: existingSameCall.id,
          targetRoleSlug: existingSameCall.targetRoleSlug,
          status: 'queued_on_turn',
          idempotentReplay: true,
        }
      }
      return {
        ok: false,
        code: 'delegation_already_queued',
        message: 'This delegation call ID was already recorded on the current turn.',
        nextStep: 'End this short turn so Pact can process the queued delegation.',
      }
    }

    const validated = validateRoleDelegationCandidateTx(
      host,
      transaction,
      input,
      rootUserMessageId,
      parsed.data,
      forbidWriteRoles,
      parentRun,
    )
    if (!validated.ok) return validated
    const { activeRole, executionPolicy, resumeSourceDelegationId, resumeSourceRunId } = validated

    const latestOrdinalRow = transaction
      .select({
        maxOrdinal: sql<number>`COALESCE(MAX(${roleDelegations.turnSequenceOrdinal}), 0)`,
      })
      .from(roleDelegations)
      .where(
        and(
          eq(roleDelegations.sessionId, input.sessionId),
          eq(roleDelegations.rootUserMessageId, rootUserMessageId),
        ),
      )
      .get()
    const nextOrdinal = (latestOrdinalRow?.maxOrdinal ?? 0) + 1

    const delegationId = randomUUID()
    const timestamp = new Date().toISOString()
    const turnWriteAccess = activeRole.capability === 'write' ? 'write' : 'read_only'
    const effectiveContextMode: ContextMode = executionPolicy.contextMode
    const rolePersistence = executionPolicy.rolePersistence

    let fanoutBatchId: string | null = null
    if (activeRole.capability === 'read_only') {
      const joinable = and(
        eq(roleDelegations.parentRunId, input.parentRunId),
        eq(roleDelegations.capability, 'read_only'),
        eq(roleDelegations.status, 'queued_on_turn'),
        isNull(roleDelegations.specialistRunId),
      )
      const sibling = transaction
        .select({ fanoutBatchId: roleDelegations.fanoutBatchId })
        .from(roleDelegations)
        .where(joinable)
        .get()
      if (sibling) {
        fanoutBatchId = sibling.fanoutBatchId ?? randomUUID()
        transaction
          .update(roleDelegations)
          .set({ fanoutBatchId, updatedAt: timestamp })
          .where(and(joinable, isNull(roleDelegations.fanoutBatchId)))
          .run()
      }
    }

    transaction
      .insert(roleDelegations)
      .values({
        id: delegationId,
        intentRevision,
        sessionId: input.sessionId,
        rootUserMessageId,
        parentRunId: input.parentRunId,
        fanoutBatchId,
        deliveryMode: parsed.data.deliveryMode,
        nativeCallId,
        turnSequenceOrdinal: nextOrdinal,
        targetRoleId: activeRole.id,
        targetRoleSlug: activeRole.slug,
        targetRoleDisplayName: activeRole.displayName,
        targetRoleRevision: activeRole.definitionRevision,
        targetAgentId: activeRole.agentId,
        capability: activeRole.capability,
        turnWriteAccess,
        rolePersistence,
        contextMode: effectiveContextMode,
        resumeFromDelegationId: resumeSourceDelegationId,
        resumeFromRunId: resumeSourceRunId,
        goal: parsed.data.goal,
        doneCriteria: parsed.data.doneCriteria,
        brief: parsed.data.brief ?? null,
        contextRefsJson,
        suggestedPathsJson,
        status: 'queued_on_turn',
        approvalPromptJson: null,
        specialistRunId: null,
        resumeLeadRunId: null,
        resumeClaimedAt: null,
        resultSummary: null,
        declineReason: null,
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .run()

    return {
      ok: true,
      delegationId,
      targetRoleSlug: activeRole.slug,
      status: 'queued_on_turn',
      idempotentReplay: false,
    }
  })
}

/**
 * Stages a `delegate_role` call emitted during a valid post-terminal Claude background wake turn
 * onto the completed Lead Run, atomically rejecting with `turn_superseded` if any newer run,
 * user turn, stop, or prior advancement has superseded it. Queued instructions also fence new writes.
 */
export function enqueueWakeRoleDelegation(
  host: ConversationRepositoryHost,
  input: Omit<EnqueueRoleDelegationInput, 'allowCompletedWake'>,
): DelegateRoleResult {
  return enqueueRoleDelegation(host, { ...input, allowCompletedWake: true })
}

export function cancelStaleRoleDelegationTx(
  host: ConversationRepositoryHost,
  transaction: DbHandle,
  row: typeof roleDelegations.$inferSelect,
  expectedStatus: typeof roleDelegations.$inferSelect.status,
  now: string,
): typeof roleDelegations.$inferSelect {
  const cancelled = transaction
    .update(roleDelegations)
    .set({
      approvalPromptJson: null,
      status: 'cancelled',
      declineCode: 'role_definition_changed',
      clarificationJson: null,
      resumeClaimedAt: now,
      updatedAt: now,
    })
    .where(and(eq(roleDelegations.id, row.id), eq(roleDelegations.status, expectedStatus)))
    .returning()
    .get()
  repointOrClearAwaitingDelegationOnPlanTx(
    host,
    transaction,
    row.sessionId,
    [{ id: row.id, fanoutBatchId: row.fanoutBatchId }],
    'user',
    `Role @${row.targetRoleSlug} changed before delegation started. Continue planning when ready.`,
  )
  return cancelled ?? row
}

// Revoke unstarted tasks when the parent workflow settles independently.
export function supersedeUnstartedDelegationsForParentRun(
  host: ConversationRepositoryHost,
  parentRunId: string,
  task?: CollaborationTask,
  declineCode: RoleDelegationDeclineCode = 'superseded_by_plan_submission',
): boolean {
  const now = new Date().toISOString()
  const cancelled = host.database
    .update(roleDelegations)
    .set({
      approvalPromptJson: null,
      status: 'cancelled',
      clarificationJson: sql`CASE WHEN ${roleDelegations.clarificationJson} IS NOT NULL AND json_extract(${roleDelegations.clarificationJson}, '$.status') IN ('pending_lead', 'pending_user') THEN NULL ELSE ${roleDelegations.clarificationJson} END`,
      declineCode,
      resumeClaimedAt: now,
      updatedAt: now,
    })
    .where(
      and(
        eq(roleDelegations.parentRunId, parentRunId),
        inArray(roleDelegations.status, ['queued_on_turn', 'awaiting_approval', 'approved']),
      ),
    )
    .returning({ id: roleDelegations.id })
    .all()
  if (!task?.awaitingDelegationId) return false
  const matched =
    cancelled.some((row) => row.id === task.awaitingDelegationId) ||
    Boolean(
      host.database
        .select({ id: roleDelegations.id })
        .from(roleDelegations)
        .where(
          and(
            eq(roleDelegations.id, task.awaitingDelegationId),
            eq(roleDelegations.parentRunId, parentRunId),
            eq(roleDelegations.status, 'cancelled'),
          ),
        )
        .get(),
    )
  if (!matched) return false
  task.awaitingDelegationId = undefined
  return true
}

export function cancelUnstartedDelegationsForParentRun(
  host: ConversationRepositoryHost,
  parentRunId: string,
  declineCode: RoleDelegationDeclineCode,
): ConversationPatch | undefined {
  const sessionId = host.database.transaction((transaction) => {
    const unstarted = transaction
      .select({
        id: roleDelegations.id,
        sessionId: roleDelegations.sessionId,
        fanoutBatchId: roleDelegations.fanoutBatchId,
      })
      .from(roleDelegations)
      .where(
        and(
          eq(roleDelegations.parentRunId, parentRunId),
          inArray(roleDelegations.status, ['queued_on_turn', 'awaiting_approval', 'approved']),
        ),
      )
      .all()
    if (unstarted.length === 0) return undefined
    const targetSessionId = unstarted[0]!.sessionId
    const affectedFanoutBatchId =
      unstarted.find((row) => row.fanoutBatchId !== null)?.fanoutBatchId ?? undefined
    const currentTask = collaboration(host, targetSessionId)
    const cleared = supersedeUnstartedDelegationsForParentRun(
      host,
      parentRunId,
      currentTask,
      declineCode,
    )
    if (cleared && currentTask) {
      currentTask.revision += 1
      saveCollaboration(host, currentTask)
    }
    return { sessionId: targetSessionId, fanoutBatchId: affectedFanoutBatchId }
  })
  return sessionId
    ? host.metadataPatch(sessionId.sessionId, { fanoutBatchId: sessionId.fanoutBatchId })
    : undefined
}

/**
 * Reconciles any `queued_on_turn` delegation on a settled Lead Run (Invariant I6):
 * if a Plan was submitted in the same turn, Plan wins and unstarted delegations are
 * cancelled (`superseded_by_plan_submission`) with zero quota burned.
 */
export function reconcileLeadTurnDelegations(
  host: ConversationRepositoryHost,
  parentRunId: string,
  options: { readonly planSubmitted: boolean },
): {
  readonly queuedDelegation?: StoredRoleDelegationRecord | undefined
  readonly queuedDelegations?: StoredRoleDelegationRecord[] | undefined
  readonly supersededDelegationId?: string | undefined
  readonly supersededFanoutBatchId?: string | undefined
} {
  return host.database.transaction((transaction) => {
    const queuedRows = transaction
      .select()
      .from(roleDelegations)
      .where(
        and(
          eq(roleDelegations.parentRunId, parentRunId),
          inArray(
            roleDelegations.status,
            options.planSubmitted
              ? ['queued_on_turn', 'awaiting_approval', 'approved']
              : ['queued_on_turn'],
          ),
        ),
      )
      .orderBy(asc(roleDelegations.turnSequenceOrdinal), asc(roleDelegations.id))
      .all()
    const queued = queuedRows[0]
    if (!queued) return {}
    const fanoutBatchId =
      queuedRows.find((row) => row.fanoutBatchId !== null)?.fanoutBatchId ?? undefined
    if (options.planSubmitted) {
      const currentTask = collaboration(host, queued.sessionId)
      const cleared = supersedeUnstartedDelegationsForParentRun(
        host,
        parentRunId,
        currentTask,
        'superseded_by_plan_submission',
      )
      if (cleared && currentTask) {
        currentTask.revision += 1
        saveCollaboration(host, currentTask)
      }
      return {
        supersededDelegationId: queued.id,
        ...(fanoutBatchId ? { supersededFanoutBatchId: fanoutBatchId } : {}),
      }
    }
    const parentRun = transaction
      .select({
        id: agentRuns.id,
        sessionId: agentRuns.sessionId,
        userMessageId: agentRuns.userMessageId,
        agentId: agentRuns.agentId,
        bindingGeneration: agentRuns.bindingGeneration,
        controlDisposition: agentRuns.controlDisposition,
        nativeEffectsState: agentRuns.nativeEffectsState,
      })
      .from(agentRuns)
      .where(eq(agentRuns.id, parentRunId))
      .get()
    if (cancelSupersededWriteTx(host, transaction, queued))
      return { supersededDelegationId: queued.id }
    if (
      parentRun &&
      isLeadRunSupersededTx(
        host,
        transaction,
        parentRun,
        // Recheck a displaced, still-pending wake without the settled handoff exemption.
        queued.nativeCallId.startsWith('claude:wake:') &&
          isConcurrentReadDelegation(queued) &&
          parentRun.nativeEffectsState === 'pending' &&
          !host.ownsBackgroundControl(parentRunId)
          ? { allowPriorIsolatedReaders: true }
          : { existingTask: queued.capability === 'read_only' },
      )
    ) {
      const currentTask = collaboration(host, queued.sessionId)
      const cleared = supersedeUnstartedDelegationsForParentRun(
        host,
        parentRunId,
        currentTask,
        'turn_superseded',
      )
      if (cleared && currentTask) {
        currentTask.revision += 1
        saveCollaboration(host, currentTask)
      }
      return {
        supersededDelegationId: queued.id,
        ...(fanoutBatchId ? { supersededFanoutBatchId: fanoutBatchId } : {}),
      }
    }
    const records = queuedRows.map(toDelegationRecord)
    return { queuedDelegation: records[0], queuedDelegations: records }
  })
}
