import { and, asc, desc, eq, inArray, isNotNull, isNull, ne, or, sql } from 'drizzle-orm'

import {
  buildBoundedFanoutBatchProjection,
  fanoutTerminationReason,
  isConcurrentReadDelegation,
  isConfirmedUnstartedRunFields,
  CONVERSATION_PAGE_ITEMS,
  LEAD_ROLE_ID,
  MAX_DELEGATION_PATCH_ITEMS,
  MAX_PAGE_FANOUT_BATCHES,
  MAX_READ_ONLY_DELEGATIONS_PER_TURN,
  normalizeDelegationOutcomeKind,
  holdsFanoutBatch,
  decodeDelegationResumeFailure,
  USER_SKIPPED_QUEUED_REASON,
  writeApprovalGrantSchema,
  type ConversationPage,
  type ConversationSnapshot,
  type FanoutBatchProjection,
  type FanoutMemberProjection,
  type RoleDelegationSummary,
  type RuntimeAgentId,
  type WorkLogSegmentSummary,
  type WriteApprovalGrant,
} from '@pact/contracts'

import type { PactDrizzleDatabase } from '../drizzle-database.js'
import type { ConversationRepositoryHost } from './context.js'

import {
  agentRunActivities,
  agentRuns,
  conversationMessages,
  conversationOutputSnapshots,
  roleDelegations,
} from '../schema/index.js'
import { collaboration } from './collaboration-document-queries.js'
import { storedApprovalPrompt } from './delegation-approval-prompt.js'
import { ordinaryLiveParent } from './delegation-background.js'
import { triageProjection, triageHistoryForBatches } from './incremental-triage-queries.js'
import {
  delegationSummaryColumns,
  isLeadRunSupersededTx,
  toDelegationSummary,
} from './role-delegation-queries.js'
import { RunOperationConflictError } from './types.js'

const ACTIVE_RUN_STATUSES = new Set(['starting', 'running', 'recovering'])

export function workLogSegmentKey(runId: string, segmentOrdinal: number): string {
  return `${runId}:${segmentOrdinal}`
}

function normalizeLatestTitle(raw: string | null | undefined): string | undefined {
  const trimmed = raw?.trim()
  if (!trimmed) return undefined
  return trimmed.slice(0, 200)
}

function buildWorkLogSegmentSummary(input: {
  segmentOrdinal: number
  toolSteps: number
  failedSteps: number
  interruptedSteps: number
  hasThinking: boolean
  firstActivityAt: string
  lastActivityAt: string | null | undefined
  latestTitleRaw: string | null | undefined
  run:
    | { status: string; createdAt: string; updatedAt: string; durationMs: number | null }
    | undefined
  cut: { frozen: boolean; frozenAt: string | null } | undefined
  prevCutFrozenAt: string | null | undefined
}): WorkLogSegmentSummary | undefined {
  if (input.toolSteps === 0 && !input.hasThinking) return undefined
  const startedAt =
    input.segmentOrdinal === 0
      ? (input.run?.createdAt ?? input.firstActivityAt)
      : (input.prevCutFrozenAt ?? input.firstActivityAt)
  const runTerminalEndedAt =
    input.run && !ACTIVE_RUN_STATUSES.has(input.run.status)
      ? input.run.durationMs !== null && Number.isFinite(input.run.durationMs)
        ? new Date(
            Date.parse(input.run.createdAt) + Math.max(0, input.run.durationMs),
          ).toISOString()
        : input.run.updatedAt
      : undefined
  const rawEndedAt = input.cut?.frozen
    ? (input.cut.frozenAt ?? input.lastActivityAt ?? undefined)
    : runTerminalEndedAt
  const endedAt =
    rawEndedAt !== undefined && Date.parse(rawEndedAt) < Date.parse(startedAt)
      ? startedAt
      : rawEndedAt
  const latestTitle = normalizeLatestTitle(input.latestTitleRaw)
  return {
    segmentOrdinal: input.segmentOrdinal,
    toolSteps: input.toolSteps,
    failedSteps: input.failedSteps,
    interruptedSteps: input.interruptedSteps,
    hasThinking: input.hasThinking,
    startedAt,
    ...(endedAt ? { endedAt } : {}),
    ...(latestTitle ? { latestTitle } : {}),
  }
}

/**
 * Batch SQL aggregation of segmented Work Log summaries for a page of Runs.
 * Uses `agent_run_activities_run_segment_sequence_idx` so collapsed headers always report
 * true full step counts and segment wall-clock duration even when >50 steps are truncated on expand.
 */
export function readWorkLogSummariesBatch(
  database: PactDrizzleDatabase,
  sessionId: string,
  runIds: readonly string[],
): Map<string, WorkLogSegmentSummary> {
  const uniqueRunIds = [...new Set(runIds)]
  const summaries = new Map<string, WorkLogSegmentSummary>()
  if (uniqueRunIds.length === 0) return summaries

  const aggRows = database
    .select({
      runId: agentRunActivities.runId,
      segmentOrdinal: agentRunActivities.segmentOrdinal,
      toolSteps: sql<number>`COALESCE(SUM(CASE WHEN ${agentRunActivities.kind} = 'tool' THEN 1 ELSE 0 END), 0)`,
      failedSteps: sql<number>`COALESCE(SUM(CASE WHEN ${agentRunActivities.kind} = 'tool' AND ${agentRunActivities.status} = 'failed' THEN 1 ELSE 0 END), 0)`,
      interruptedSteps: sql<number>`COALESCE(SUM(CASE WHEN ${agentRunActivities.kind} = 'tool' AND ${agentRunActivities.status} = 'interrupted' THEN 1 ELSE 0 END), 0)`,
      hasThinking: sql<number>`COALESCE(MAX(CASE WHEN ${agentRunActivities.kind} = 'reasoning' THEN 1 ELSE 0 END), 0)`,
      firstActivityAt: sql<string>`MIN(${agentRunActivities.createdAt})`,
      lastActivityAt: sql<string>`MAX(${agentRunActivities.updatedAt})`,
      maxSequence: sql<number>`MAX(${agentRunActivities.sequence})`,
    })
    .from(agentRunActivities)
    .where(inArray(agentRunActivities.runId, uniqueRunIds))
    .groupBy(agentRunActivities.runId, agentRunActivities.segmentOrdinal)
    .all()

  if (aggRows.length === 0) return summaries

  const presentRunIds = [...new Set(aggRows.map((row) => row.runId))]
  const maxSequences = [...new Set(aggRows.map((row) => row.maxSequence))]

  const latestTitles = new Map<string, string>()
  const latestRows = database
    .select({
      runId: agentRunActivities.runId,
      segmentOrdinal: agentRunActivities.segmentOrdinal,
      sequence: agentRunActivities.sequence,
      title: agentRunActivities.title,
    })
    .from(agentRunActivities)
    .where(
      and(
        eq(agentRunActivities.sessionId, sessionId),
        inArray(agentRunActivities.sequence, maxSequences),
      ),
    )
    .all()
  for (const row of latestRows) {
    const title = normalizeLatestTitle(row.title)
    if (title) {
      latestTitles.set(`${row.runId}:${row.segmentOrdinal}:${row.sequence}`, title)
    }
  }

  const runsById = new Map(
    database
      .select({
        id: agentRuns.id,
        status: agentRuns.status,
        createdAt: agentRuns.createdAt,
        updatedAt: agentRuns.updatedAt,
        durationMs: agentRuns.durationMs,
      })
      .from(agentRuns)
      .where(inArray(agentRuns.id, presentRunIds))
      .all()
      .map((row) => [row.id, row]),
  )

  const cutsByKey = new Map(
    database
      .select({
        runId: conversationOutputSnapshots.runId,
        ordinal: conversationOutputSnapshots.ordinal,
        frozen: conversationOutputSnapshots.frozen,
        frozenAt: conversationOutputSnapshots.frozenAt,
      })
      .from(conversationOutputSnapshots)
      .where(inArray(conversationOutputSnapshots.runId, presentRunIds))
      .all()
      .map((row) => [workLogSegmentKey(row.runId, row.ordinal), row]),
  )

  for (const row of aggRows) {
    const key = workLogSegmentKey(row.runId, row.segmentOrdinal)
    const prevCut =
      row.segmentOrdinal > 0
        ? cutsByKey.get(workLogSegmentKey(row.runId, row.segmentOrdinal - 1))
        : undefined
    const built = buildWorkLogSegmentSummary({
      segmentOrdinal: row.segmentOrdinal,
      toolSteps: row.toolSteps || 0,
      failedSteps: row.failedSteps || 0,
      interruptedSteps: row.interruptedSteps || 0,
      hasThinking: Boolean(row.hasThinking),
      firstActivityAt: row.firstActivityAt,
      lastActivityAt: row.lastActivityAt,
      latestTitleRaw: latestTitles.get(`${row.runId}:${row.segmentOrdinal}:${row.maxSequence}`),
      run: runsById.get(row.runId),
      cut: cutsByKey.get(key),
      prevCutFrozenAt: prevCut?.frozenAt,
    })
    if (built) summaries.set(key, built)
  }

  return summaries
}

/** Single-segment indexed lookup for incremental patches and unprojected steer tails. */
export function readWorkLogSummaryForSegment(
  database: PactDrizzleDatabase,
  runId: string,
  segmentOrdinal: number,
): WorkLogSegmentSummary | undefined {
  const agg = database
    .select({
      toolSteps: sql<number>`COALESCE(SUM(CASE WHEN ${agentRunActivities.kind} = 'tool' THEN 1 ELSE 0 END), 0)`,
      failedSteps: sql<number>`COALESCE(SUM(CASE WHEN ${agentRunActivities.kind} = 'tool' AND ${agentRunActivities.status} = 'failed' THEN 1 ELSE 0 END), 0)`,
      interruptedSteps: sql<number>`COALESCE(SUM(CASE WHEN ${agentRunActivities.kind} = 'tool' AND ${agentRunActivities.status} = 'interrupted' THEN 1 ELSE 0 END), 0)`,
      hasThinking: sql<number>`COALESCE(MAX(CASE WHEN ${agentRunActivities.kind} = 'reasoning' THEN 1 ELSE 0 END), 0)`,
      firstActivityAt: sql<string | null>`MIN(${agentRunActivities.createdAt})`,
      lastActivityAt: sql<string | null>`MAX(${agentRunActivities.updatedAt})`,
    })
    .from(agentRunActivities)
    .where(
      and(
        eq(agentRunActivities.runId, runId),
        eq(agentRunActivities.segmentOrdinal, segmentOrdinal),
      ),
    )
    .get()
  if (!agg || !agg.firstActivityAt) return undefined
  const toolSteps = agg.toolSteps || 0
  const hasThinking = Boolean(agg.hasThinking)
  if (toolSteps === 0 && !hasThinking) return undefined

  const latest = database
    .select({ title: agentRunActivities.title })
    .from(agentRunActivities)
    .where(
      and(
        eq(agentRunActivities.runId, runId),
        eq(agentRunActivities.segmentOrdinal, segmentOrdinal),
      ),
    )
    .orderBy(desc(agentRunActivities.sequence))
    .limit(1)
    .get()

  const run = database
    .select({
      status: agentRuns.status,
      createdAt: agentRuns.createdAt,
      updatedAt: agentRuns.updatedAt,
      durationMs: agentRuns.durationMs,
    })
    .from(agentRuns)
    .where(eq(agentRuns.id, runId))
    .get()
  const cut = database
    .select({
      frozen: conversationOutputSnapshots.frozen,
      frozenAt: conversationOutputSnapshots.frozenAt,
    })
    .from(conversationOutputSnapshots)
    .where(
      and(
        eq(conversationOutputSnapshots.runId, runId),
        eq(conversationOutputSnapshots.ordinal, segmentOrdinal),
      ),
    )
    .get()
  const prevCut =
    segmentOrdinal > 0
      ? database
          .select({ frozenAt: conversationOutputSnapshots.frozenAt })
          .from(conversationOutputSnapshots)
          .where(
            and(
              eq(conversationOutputSnapshots.runId, runId),
              eq(conversationOutputSnapshots.ordinal, segmentOrdinal - 1),
            ),
          )
          .get()
      : undefined

  return buildWorkLogSegmentSummary({
    segmentOrdinal,
    toolSteps: agg.toolSteps || 0,
    failedSteps: agg.failedSteps || 0,
    interruptedSteps: agg.interruptedSteps || 0,
    hasThinking: Boolean(agg.hasThinking),
    firstActivityAt: agg.firstActivityAt,
    lastActivityAt: agg.lastActivityAt,
    latestTitleRaw: latest?.title,
    run,
    cut,
    prevCutFrozenAt: prevCut?.frozenAt,
  })
}

/**
 * Loads pre-launch terminal delegations (`specialistRunId IS NULL` and `status IN
 * ('failed', 'declined', 'cancelled')`) for a set of page candidate runs/root user messages
 * so message pagination admits parent messages and their delegations atomically within the
 * 1 MiB page byte budget without advancing cursors past dropped delegations.
 */
export function readTerminalPreStartDelegationsForCandidates(
  database: PactDrizzleDatabase,
  sessionId: string,
  candidateRunIds: readonly string[],
  candidateUserIds: readonly string[],
): RoleDelegationSummary[] {
  const uniqueRunIds = [...new Set(candidateRunIds)]
  const uniqueUserIds = [...new Set(candidateUserIds)]
  if (uniqueRunIds.length === 0 && uniqueUserIds.length === 0) return []
  const scopePredicate =
    uniqueRunIds.length > 0 && uniqueUserIds.length > 0
      ? or(
          inArray(roleDelegations.parentRunId, uniqueRunIds),
          inArray(roleDelegations.rootUserMessageId, uniqueUserIds),
        )
      : uniqueRunIds.length > 0
        ? inArray(roleDelegations.parentRunId, uniqueRunIds)
        : inArray(roleDelegations.rootUserMessageId, uniqueUserIds)
  return database
    .select(delegationSummaryColumns)
    .from(roleDelegations)
    .where(
      and(
        eq(roleDelegations.sessionId, sessionId),
        scopePredicate,
        isNull(roleDelegations.specialistRunId),
        // Match migration 0128 partial index literal predicate so SQLite uses `role_delegations_session_prestart_terminal_idx`.
        sql`${roleDelegations.status} IN ('failed', 'declined', 'cancelled')`,
      ),
    )
    .orderBy(asc(roleDelegations.createdAt), asc(roleDelegations.turnSequenceOrdinal))
    .all()
    .map((row) => toDelegationSummary(row))
}

export function readPreStartDelegationContext(
  database: PactDrizzleDatabase,
  sessionId: string,
  candidateRunIds: readonly string[],
  candidateUserIds: readonly string[],
): {
  readonly delegations: RoleDelegationSummary[]
  readonly parentRunsWithVisibleAssistant: Set<string>
  readonly multiMemberBatchIds: Set<string>
} {
  const delegations = readTerminalPreStartDelegationsForCandidates(
    database,
    sessionId,
    candidateRunIds,
    candidateUserIds,
  )
  const parentRunIds = [...new Set(delegations.map((delegation) => delegation.parentRunId))]
  const parentRunsWithVisibleAssistant = new Set(
    parentRunIds.length > 0
      ? database
          .selectDistinct({ runId: conversationMessages.runId })
          .from(conversationMessages)
          .where(
            and(
              eq(conversationMessages.sessionId, sessionId),
              eq(conversationMessages.role, 'assistant'),
              eq(conversationMessages.isVisible, true),
              inArray(conversationMessages.runId, parentRunIds),
            ),
          )
          .all()
          .map((row) => row.runId)
          .filter((id): id is string => id !== null)
      : [],
  )
  const fanoutBatchIds = [
    ...new Set(
      delegations
        .map((delegation) => delegation.fanoutBatchId)
        .filter((id): id is string => Boolean(id)),
    ),
  ]
  const multiMemberBatchIds = new Set(
    fanoutBatchIds.length > 0
      ? database
          .select({ fanoutBatchId: roleDelegations.fanoutBatchId })
          .from(roleDelegations)
          .where(
            and(
              eq(roleDelegations.sessionId, sessionId),
              inArray(roleDelegations.fanoutBatchId, fanoutBatchIds),
            ),
          )
          .groupBy(roleDelegations.fanoutBatchId)
          .having(sql`count(*) >= 2`)
          .all()
          .map((row) => row.fanoutBatchId)
          .filter((id): id is string => id !== null)
      : [],
  )
  return { delegations, parentRunsWithVisibleAssistant, multiMemberBatchIds }
}

/**
 * Loads bounded delegation summaries by ID for specialist runs admitted on a message page,
 * preserving historical `outcomeKind`, `hasBrief`, and `repoModifiedPaths` beyond the 4-item
 * live patch budget without loading up-to-16 KiB `brief` blobs.
 */
export function readDelegationSummariesByIds(
  database: PactDrizzleDatabase,
  sessionId: string,
  delegationIds: readonly string[],
): Map<string, RoleDelegationSummary> {
  const uniqueIds = [...new Set(delegationIds)]
  if (uniqueIds.length === 0) return new Map()
  const rows = database
    .select(delegationSummaryColumns)
    .from(roleDelegations)
    .where(and(eq(roleDelegations.sessionId, sessionId), inArray(roleDelegations.id, uniqueIds)))
    .all()
  return new Map(rows.map((row) => [row.id, toDelegationSummary(row)]))
}

/** Most recent pre-launch terminal delegations for live `metadataPatch` delivery (bounded <= 4). */
export function recentTerminalPreStartDelegations(
  database: PactDrizzleDatabase,
  sessionId: string,
): RoleDelegationSummary[] {
  const rows = database
    .select(delegationSummaryColumns)
    .from(roleDelegations)
    .where(
      and(
        eq(roleDelegations.sessionId, sessionId),
        isNull(roleDelegations.specialistRunId),
        // Match migration 0128 partial index literal predicate so SQLite uses `role_delegations_session_prestart_terminal_idx`.
        sql`${roleDelegations.status} IN ('failed', 'declined', 'cancelled')`,
      ),
    )
    .orderBy(desc(roleDelegations.updatedAt), desc(roleDelegations.id))
    .limit(MAX_DELEGATION_PATCH_ITEMS)
    .all()
  return rows.map((row) => toDelegationSummary(row))
}

export function projectSessionDelegationPolicy(session: {
  readonly autoApproveReadOnlyDelegations: boolean
  readonly autoApproveWriteGrantsJson: string
  readonly delegationLimitDisabled: boolean
}): Pick<
  ConversationSnapshot['session'],
  'autoApproveReadOnlyDelegations' | 'autoApproveWriteGrants' | 'delegationLimitDisabled'
> {
  let grants: WriteApprovalGrant[] = []
  try {
    const parsed: unknown = JSON.parse(session.autoApproveWriteGrantsJson || '[]')
    if (Array.isArray(parsed)) {
      grants = parsed
        .map((entry) => writeApprovalGrantSchema.safeParse(entry))
        .filter((item): item is { success: true; data: WriteApprovalGrant } => item.success)
        .map((item) => item.data)
    }
  } catch {
    grants = []
  }
  return {
    autoApproveReadOnlyDelegations: session.autoApproveReadOnlyDelegations,
    autoApproveWriteGrants: grants,
    delegationLimitDisabled: session.delegationLimitDisabled,
  }
}

function delegationSummaryPriority(row: {
  readonly status: string
  readonly clarificationJson: string | null
  readonly resumeFailedAt: string | null
  readonly resumeLeadRunId: string | null
}): number {
  if (row.status === 'awaiting_approval') return 0
  if (row.clarificationJson) {
    try {
      const parsed: unknown = JSON.parse(row.clarificationJson)
      if (parsed && typeof parsed === 'object') {
        const status = Reflect.get(parsed, 'status')
        if (status === 'pending_user') return 0
        if (status === 'pending_lead') return 2
      }
    } catch {
      // Ignore malformed clarification JSON in priority sorting.
    }
  }
  if (row.resumeFailedAt !== null && row.resumeLeadRunId === null) return 1
  if (row.status === 'running') return 2
  if (row.status === 'queued_on_turn' || row.status === 'approved') return 3
  return 4
}

export function activeDelegationSummaries(
  repo: ConversationRepositoryHost,
  sessionId: string,
): RoleDelegationSummary[] {
  // Query 1: active/unclaimed delegations ordered with actionable user prompts FIRST before SQL LIMIT
  // so 16-member read-only batches or batch resume failures can never crowd out approval/clarification.
  const unclaimedPriority = sql<number>`CASE
    WHEN ${roleDelegations.status} = 'awaiting_approval' THEN 0
    WHEN ${roleDelegations.clarificationJson} IS NOT NULL AND json_extract(${roleDelegations.clarificationJson}, '$.status') = 'pending_user' THEN 0
    WHEN ${roleDelegations.resumeFailedAt} IS NOT NULL AND ${roleDelegations.resumeLeadRunId} IS NULL THEN 1
    WHEN ${roleDelegations.clarificationJson} IS NOT NULL AND json_extract(${roleDelegations.clarificationJson}, '$.status') = 'pending_lead' THEN 2
    WHEN ${roleDelegations.status} = 'running' THEN 2
    WHEN ${roleDelegations.status} IN ('queued_on_turn', 'approved') THEN 3
    ELSE 4
  END`
  const unclaimedRows = repo.database
    .select(delegationSummaryColumns)
    .from(roleDelegations)
    .where(
      and(
        eq(roleDelegations.sessionId, sessionId),
        isNull(roleDelegations.resumeClaimedAt),
        ne(roleDelegations.status, 'cancelled'),
        or(
          isNotNull(roleDelegations.specialistRunId),
          inArray(roleDelegations.status, [
            'queued_on_turn',
            'awaiting_approval',
            'approved',
            'running',
          ]),
        ),
      ),
    )
    .orderBy(asc(unclaimedPriority), desc(roleDelegations.createdAt), desc(roleDelegations.id))
    .limit(MAX_DELEGATION_PATCH_ITEMS)
    .all()
  // Query 2: retryable Lead resume failures via partial index `role_delegations_session_resume_failed_idx`.
  // Read enough rows to deduplicate a full 16-member batch down to one representative retry entry.
  const failedResumeRows = repo.database
    .select(delegationSummaryColumns)
    .from(roleDelegations)
    .where(
      and(
        eq(roleDelegations.sessionId, sessionId),
        isNotNull(roleDelegations.resumeFailedAt),
        isNull(roleDelegations.resumeLeadRunId),
        inArray(roleDelegations.status, ['completed', 'declined', 'failed']),
      ),
    )
    .orderBy(desc(roleDelegations.updatedAt), desc(roleDelegations.id))
    .limit(MAX_READ_ONLY_DELEGATIONS_PER_TURN + MAX_DELEGATION_PATCH_ITEMS)
    .all()
  const unsettledById = new Map<string, (typeof unclaimedRows)[number]>()
  for (const row of [...unclaimedRows, ...failedResumeRows]) {
    unsettledById.set(row.id, row)
  }
  const seenResumeFailedBatches = new Set<string>()
  const unsettledRows: Array<(typeof unclaimedRows)[number]> = []
  for (const row of [...unsettledById.values()].toSorted(
    (left, right) =>
      delegationSummaryPriority(left) - delegationSummaryPriority(right) ||
      Number(holdsFanoutBatch(right)) - Number(holdsFanoutBatch(left)) ||
      right.createdAt.localeCompare(left.createdAt) ||
      right.id.localeCompare(left.id),
  )) {
    if (delegationSummaryPriority(row) === 1 && row.fanoutBatchId) {
      if (seenResumeFailedBatches.has(row.fanoutBatchId)) continue
      seenResumeFailedBatches.add(row.fanoutBatchId)
    }
    unsettledRows.push(row)
    if (unsettledRows.length >= MAX_DELEGATION_PATCH_ITEMS) break
  }
  const remaining = MAX_DELEGATION_PATCH_ITEMS - unsettledRows.length
  // Query 3: recent settled summaries via partial index `role_delegations_session_settled_summary_idx`
  // ordered DESC by `(updated_at, id)` using the exact literal partial-index predicate for early-stop.
  const settledClarificationRows =
    remaining > 0
      ? repo.database
          .select(delegationSummaryColumns)
          .from(roleDelegations)
          .where(
            and(
              eq(roleDelegations.sessionId, sessionId),
              sql`${roleDelegations.resumeClaimedAt} IS NOT NULL AND ${roleDelegations.resumeFailedAt} IS NULL AND ((${roleDelegations.status} IN ('completed', 'failed', 'declined') AND ((${roleDelegations.fanoutBatchId} IS NOT NULL AND ${roleDelegations.clarificationJson} IS NOT NULL) OR ${roleDelegations.outcomeKind} IS NOT NULL OR ${roleDelegations.repoModifiedPathsJson} IS NOT NULL)) OR (${roleDelegations.status} = 'cancelled' AND (${roleDelegations.repoModifiedPathsJson} IS NOT NULL OR ${roleDelegations.declineCode} = 'lead_cancelled')))`,
            ),
          )
          .orderBy(desc(roleDelegations.updatedAt), desc(roleDelegations.id))
          .limit(remaining)
          .all()
      : []
  return [...unsettledRows, ...settledClarificationRows].map((delegation) =>
    toDelegationSummary(delegation),
  )
}

function normalizeClarificationStatus(
  raw: string | null | undefined,
): 'pending_lead' | 'pending_user' | 'answered' | undefined {
  if (raw === 'pending_lead' || raw === 'pending_user' || raw === 'answered') return raw
  return undefined
}

function fanoutRows(repo: ConversationRepositoryHost, sessionId: string, ids: string[]) {
  return repo.database
    .select({
      batchId: roleDelegations.fanoutBatchId,
      id: roleDelegations.id,
      parentRunId: roleDelegations.parentRunId,
      rootUserMessageId: roleDelegations.rootUserMessageId,
      nativeCallId: roleDelegations.nativeCallId,
      turnSequenceOrdinal: roleDelegations.turnSequenceOrdinal,
      targetRoleSlug: roleDelegations.targetRoleSlug,
      targetRoleId: roleDelegations.targetRoleId,
      targetAgentId: roleDelegations.targetAgentId,
      capability: roleDelegations.capability,
      rolePersistence: roleDelegations.rolePersistence,
      turnWriteAccess: roleDelegations.turnWriteAccess,
      status: roleDelegations.status,
      goal: roleDelegations.goal,
      outcomeKind: roleDelegations.outcomeKind,
      outcomeReason: roleDelegations.outcomeReason,
      deliveryState: sql<string | null>`(SELECT r.lead_delivery_state FROM result_deliveries r
        WHERE r.task_id="role_delegations"."id" AND r.session_id="role_delegations"."session_id"
          AND r.origin_run_id="role_delegations"."parent_run_id"
        ORDER BY r.result_revision DESC LIMIT 1)`,
      responseMessageId: sql<string | null>`CASE WHEN "role_delegations"."status"='completed'
        AND "role_delegations"."outcome_kind" = 'done' THEN
        (SELECT m.id FROM conversation_messages m INDEXED BY conversation_messages_run_role_idx
         WHERE m.run_id="role_delegations"."specialist_run_id" AND m.session_id="role_delegations"."session_id"
           AND m.role='assistant' AND m.is_visible=1 ORDER BY m.sequence DESC LIMIT 1) END`,
      declineCode: roleDelegations.declineCode,
      declineReason: roleDelegations.declineReason,
      waitingForWriteLease: roleDelegations.waitingForWriteLease,
      specialistRunId: roleDelegations.specialistRunId,
      resumeClaimedAt: roleDelegations.resumeClaimedAt,
      resumeLeadRunId: roleDelegations.resumeLeadRunId,
      resumeFailedAt: roleDelegations.resumeFailedAt,
      resumeFailureReason: roleDelegations.resumeFailureReason,
      clarificationStatus: sql<
        string | null
      >`CASE WHEN ${roleDelegations.clarificationJson} IS NOT NULL THEN json_extract(${roleDelegations.clarificationJson}, '$.status') ELSE NULL END`,
      hasHistoricalNonLeadRun: sql<number>`EXISTS (SELECT 1 FROM agent_runs r WHERE r.session_id = "role_delegations"."session_id" AND r.delegation_id = "role_delegations"."id" AND r.role_id <> ${LEAD_ROLE_ID})`,
    })
    .from(roleDelegations)
    .where(
      and(eq(roleDelegations.sessionId, sessionId), inArray(roleDelegations.fanoutBatchId, ids)),
    )
    .orderBy(
      asc(roleDelegations.turnSequenceOrdinal),
      asc(roleDelegations.createdAt),
      asc(roleDelegations.id),
    )
    .limit(MAX_READ_ONLY_DELEGATIONS_PER_TURN * ids.length)
    .all()
}
function fanoutParents(repo: ConversationRepositoryHost, ids: string[]) {
  return repo.database
    .select({
      id: agentRuns.id,
      sessionId: agentRuns.sessionId,
      status: agentRuns.status,
      userMessageId: agentRuns.userMessageId,
      agentId: agentRuns.agentId,
      bindingGeneration: agentRuns.bindingGeneration,
      controlDisposition: agentRuns.controlDisposition,
      nativeEffectsState: agentRuns.nativeEffectsState,
    })
    .from(agentRuns)
    .where(inArray(agentRuns.id, ids))
    .all()
}

export function projectFanoutBatchById(
  repo: ConversationRepositoryHost,
  sessionId: string,
  fanoutBatchId: string,
): FanoutBatchProjection | undefined {
  return projectFanoutBatchesForIds(repo, sessionId, [fanoutBatchId])[0]
}

function projectFanoutRows(
  repo: ConversationRepositoryHost,
  sessionId: string,
  fanoutBatchId: string,
  rows: ReturnType<typeof fanoutRows>,
  parentRun: ReturnType<typeof fanoutParents>[number] | undefined,
  restartPaused: boolean,
  triage: ReturnType<typeof triageProjection>,
) {
  const first = rows[0]!
  const parentSettled =
    parentRun !== undefined &&
    parentRun.status === 'completed' &&
    parentRun.controlDisposition !== 'abandoned' &&
    (parentRun.nativeEffectsState !== 'pending' ||
      ordinaryLiveParent(repo, sessionId, first.parentRunId)) &&
    parentRun.nativeEffectsState !== 'unknown' &&
    !isLeadRunSupersededTx(repo, repo.database, parentRun, { existingTask: true })
  const held = rows.some(holdsFanoutBatch)
  return buildBoundedFanoutBatchProjection({
    batchId: fanoutBatchId,
    acceptedCount: rows.filter((row) => row.deliveryState === 'accepted').length,
    deliveryUncertain: rows.some((row) => row.deliveryState === 'unknown'),
    incrementalTriage: triage,
    parentRunId: first.parentRunId,
    rootUserMessageId: first.rootUserMessageId,
    members: rows.map((row) => {
      const rawClarificationStatus = normalizeClarificationStatus(row.clarificationStatus)
      const isTerminalStatus =
        row.status === 'cancelled' ||
        row.status === 'completed' ||
        row.status === 'declined' ||
        row.status === 'failed'
      const clarificationStatus =
        isTerminalStatus &&
        (rawClarificationStatus === 'pending_lead' || rawClarificationStatus === 'pending_user')
          ? undefined
          : rawClarificationStatus
      const outcomeKind = normalizeDelegationOutcomeKind(row.outcomeKind)
      const skipped = row.status === 'declined' && row.declineCode === USER_SKIPPED_QUEUED_REASON
      const canSkip =
        parentSettled &&
        !restartPaused &&
        isConcurrentReadDelegation(row) &&
        (row.status === 'queued_on_turn' || row.status === 'approved') &&
        row.specialistRunId === null &&
        clarificationStatus === undefined &&
        row.resumeClaimedAt === null &&
        row.resumeLeadRunId === null &&
        !row.hasHistoricalNonLeadRun
      const member: FanoutMemberProjection = {
        delegationId: row.id,
        ordinal: row.turnSequenceOrdinal,
        roleSlug: row.targetRoleSlug,
        roleId: row.targetRoleId,
        agentId: row.targetAgentId,
        status: row.status,
        goal: row.goal,
        canSkip,
        resumeFailedAt: row.resumeLeadRunId ? null : row.resumeFailedAt,
      }
      if (member.resumeFailedAt) {
        const { code, detail } = decodeDelegationResumeFailure(row.resumeFailureReason)
        if (code) member.resumeFailureCode = code
        if (detail) member.resumeFailureReason = detail
        if (held && !holdsFanoutBatch(row)) member.retryBlockedByBatch = true
      }
      if (
        row.waitingForWriteLease &&
        (row.status === 'approved' || row.status === 'queued_on_turn')
      )
        member.waitingForWriteLease = true
      if (row.declineCode === 'lead_cancelled') {
        member.cancelledBy = 'lead'
        if (row.declineReason) member.cancelReason = row.declineReason
      }
      if (row.specialistRunId) member.specialistRunId = row.specialistRunId
      if (clarificationStatus) member.clarificationStatus = clarificationStatus
      if (row.status === 'completed' && outcomeKind) {
        member.outcomeKind = outcomeKind
        if (outcomeKind !== 'done') {
          if (row.outcomeReason) member.outcomeReason = row.outcomeReason
        } else if (row.responseMessageId && row.specialistRunId) {
          try {
            const preview = repo.readAssistantSection({
              sessionId,
              runId: row.specialistRunId,
              messageId: row.responseMessageId,
              section: 'conclusion',
              maxChars: 320,
            })?.text
            if (preview) member.conclusionPreview = preview
          } catch (error) {
            // An unavailable sealed range must not hide the rest of the batch.
            if (!(error instanceof RunOperationConflictError)) throw error
          }
        }
      }
      if (skipped) member.skipped = true
      const reason = isTerminalStatus && fanoutTerminationReason(row.declineCode)
      if (reason) member.terminationReason = reason
      return member
    }),
  })
}

export function activeFanoutBatchProjection(
  repo: ConversationRepositoryHost,
  sessionId: string,
  fallbackBatchId?: string,
): FanoutBatchProjection | null {
  const active = repo.database
    .select({ fanoutBatchId: roleDelegations.fanoutBatchId })
    .from(roleDelegations)
    .where(
      and(
        eq(roleDelegations.sessionId, sessionId),
        isNotNull(roleDelegations.fanoutBatchId),
        isNull(roleDelegations.resumeClaimedAt),
        ne(roleDelegations.status, 'cancelled'),
      ),
    )
    .orderBy(desc(roleDelegations.createdAt), desc(roleDelegations.id))
    .limit(1)
    .get()
  const targetBatchId = active?.fanoutBatchId ?? fallbackBatchId
  if (!targetBatchId) return null
  return projectFanoutBatchById(repo, sessionId, targetBatchId) ?? null
}

export function projectFanoutBatchesForIds(
  repo: ConversationRepositoryHost,
  sessionId: string,
  batchIds: readonly string[],
): FanoutBatchProjection[] {
  const unique = [...new Set(batchIds)].slice(0, MAX_PAGE_FANOUT_BATCHES)
  if (unique.length === 0) return []
  const task = collaboration(repo, sessionId)
  const restartPaused = Boolean(
    task &&
    !task.ending &&
    task.status !== 'complete' &&
    task.automation === 'paused' &&
    task.pauseReason === 'restart',
  )
  const groups = Map.groupBy(fanoutRows(repo, sessionId, unique), (row) => row.batchId)
  if (!groups.size) return []
  const parents = new Map(
    fanoutParents(
      repo,
      Array.from(groups.values(), (rows) => rows[0]!.parentRunId),
    ).map((row) => [row.id, row]),
  )
  const histories = triageHistoryForBatches(repo.database, sessionId, unique)
  const projected: FanoutBatchProjection[] = []
  for (const batchId of unique) {
    const rows = groups.get(batchId)
    if (!rows) continue
    const members = rows.slice(0, MAX_READ_ONLY_DELEGATIONS_PER_TURN)
    const item = projectFanoutRows(
      repo,
      sessionId,
      batchId,
      members,
      parents.get(rows[0]!.parentRunId),
      restartPaused,
      triageProjection(repo.database, sessionId, batchId, members, histories.get(batchId)?.at(-1)),
    )
    if (item) projected.push(item)
  }
  return projected
}

/**
 * Hydrates missing sibling summaries of active fan-out batches (and page-resident batches)
 * into `page.pageDelegations` under `CONVERSATION_PAGE_ITEMS` + `fitsPage(page)` bounds so
 * Remote Wire v1 (`fanoutBatches` stripped, `header.delegations` capped at 4) still observes
 * full multi-member batches on `latest` and `around` reads without leaking header batches into
 * older history pages. Prioritizes active-batch siblings inside the 25-item cap when older
 * settled delegations fill `page.pageDelegations`.
 */
export function attachFittedActiveBatchPageDelegations(
  database: PactDrizzleDatabase,
  sessionId: string,
  page: Extract<ConversationPage, { scope: 'messages' }>,
  options: {
    readonly activeFanoutBatchId?: string | undefined
    readonly isOlderHistoryPage?: boolean | undefined
    readonly timelineBatchIds?: readonly string[] | undefined
    readonly headerDelegationIds: ReadonlySet<string>
    readonly admittedPageDelegationIds: Set<string>
    readonly fitsPage: (candidate: ConversationPage) => boolean
  },
): void {
  const emittedPreStartIds = new Set(
    (page.terminalPreStartDelegations ?? []).map((entry) => entry.id),
  )
  const priorityActiveBatchIds = options.isOlderHistoryPage
    ? []
    : [
        ...new Set([
          ...(options.activeFanoutBatchId ? [options.activeFanoutBatchId] : []),
          ...(page.header.delegations ?? []).flatMap((entry) =>
            entry.fanoutBatchId ? [entry.fanoutBatchId] : [],
          ),
          ...page.runs.flatMap((run) =>
            run.fanoutBatchId && ACTIVE_RUN_STATUSES.has(run.status) ? [run.fanoutBatchId] : [],
          ),
        ]),
      ].slice(0, MAX_PAGE_FANOUT_BATCHES)
  const prioritySet = new Set(priorityActiveBatchIds)
  const secondaryBatchIds = [
    ...new Set((options.timelineBatchIds ?? []).filter((id) => !prioritySet.has(id))),
  ].slice(0, Math.max(0, MAX_PAGE_FANOUT_BATCHES - priorityActiveBatchIds.length))
  if (priorityActiveBatchIds.length === 0 && secondaryBatchIds.length === 0) return

  const fetchMissingSiblingIds = (batchIds: readonly string[]): string[] => {
    if (batchIds.length === 0) return []
    return database
      .select({ id: roleDelegations.id })
      .from(roleDelegations)
      .where(
        and(
          eq(roleDelegations.sessionId, sessionId),
          inArray(roleDelegations.fanoutBatchId, batchIds),
        ),
      )
      .orderBy(
        asc(roleDelegations.turnSequenceOrdinal),
        asc(roleDelegations.createdAt),
        asc(roleDelegations.id),
      )
      .limit(MAX_PAGE_FANOUT_BATCHES * MAX_READ_ONLY_DELEGATIONS_PER_TURN)
      .all()
      .map((row) => row.id)
      .filter(
        (id) =>
          !options.headerDelegationIds.has(id) &&
          !options.admittedPageDelegationIds.has(id) &&
          !emittedPreStartIds.has(id),
      )
  }

  const prioritySiblingIds = fetchMissingSiblingIds(priorityActiveBatchIds)
  if (prioritySiblingIds.length > 0) {
    const prioritySummaries = readDelegationSummariesByIds(database, sessionId, prioritySiblingIds)
    for (const id of prioritySiblingIds) {
      const summary = prioritySummaries.get(id)
      if (!summary) continue
      const prior = page.pageDelegations ? [...page.pageDelegations] : undefined
      if ((page.pageDelegations?.length ?? 0) < CONVERSATION_PAGE_ITEMS) {
        page.pageDelegations = [...(prior ?? []), summary]
        if (!options.fitsPage(page)) {
          if (prior) page.pageDelegations = prior
          else delete page.pageDelegations
          break
        }
        options.admittedPageDelegationIds.add(id)
        continue
      }
      if (!prior) break
      let evictIndex = -1
      for (let i = prior.length - 1; i >= 0; i -= 1) {
        const entry = prior[i]!
        if (!entry.fanoutBatchId || !prioritySet.has(entry.fanoutBatchId)) {
          evictIndex = i
          break
        }
      }
      if (evictIndex < 0) break
      const evicted = prior[evictIndex]!
      page.pageDelegations = [
        ...prior.slice(0, evictIndex),
        ...prior.slice(evictIndex + 1),
        summary,
      ]
      if (!options.fitsPage(page)) {
        page.pageDelegations = prior
        break
      }
      options.admittedPageDelegationIds.delete(evicted.id)
      options.admittedPageDelegationIds.add(id)
    }
  }

  if ((page.pageDelegations?.length ?? 0) >= CONVERSATION_PAGE_ITEMS) return
  const secondarySiblingIds = fetchMissingSiblingIds(secondaryBatchIds)
  if (secondarySiblingIds.length === 0) return
  const secondarySummaries = readDelegationSummariesByIds(database, sessionId, secondarySiblingIds)
  for (const id of secondarySiblingIds) {
    if ((page.pageDelegations?.length ?? 0) >= CONVERSATION_PAGE_ITEMS) break
    const summary = secondarySummaries.get(id)
    if (!summary) continue
    const prior = page.pageDelegations ? [...page.pageDelegations] : undefined
    page.pageDelegations = [...(prior ?? []), summary]
    if (!options.fitsPage(page)) {
      if (prior) page.pageDelegations = prior
      else delete page.pageDelegations
      break
    }
    options.admittedPageDelegationIds.add(id)
  }
}

export interface SessionNotificationDelegationPromptFact {
  readonly delegationId: string
  readonly promptKey: string
  readonly agentId: RuntimeAgentId
}

export interface SessionNotificationResumeFailureFact {
  readonly key: string
  readonly reason: string | null
  readonly agentId: RuntimeAgentId
}

export interface SessionNotificationDirectFanoutFact {
  readonly batchId: string
  readonly hasUnsettledMember: boolean
  readonly hasAbnormalFailure: boolean
  readonly allUserStopped: boolean
  readonly hasUserStoppedMember: boolean
  readonly hasCompletedMember: boolean
  readonly agentId: RuntimeAgentId | undefined
}

export interface SessionNotificationFacts {
  readonly hasExecutableDelegationWork: boolean
  readonly awaitingUserPrompts: readonly SessionNotificationDelegationPromptFact[]
  readonly resumeFailure: SessionNotificationResumeFailureFact | undefined
  readonly delegatedParentRunIds: ReadonlySet<string>
  readonly pendingRevertResumeRunIds: ReadonlySet<string>
  readonly latestRunIsInternalSubRun: boolean
  readonly directFanoutBatches: ReadonlyMap<string, SessionNotificationDirectFanoutFact>
}

export interface ReadSessionNotificationFactsOptions {
  readonly candidateParentRunIds?: readonly string[] | undefined
  readonly candidateUnstartedResumeRunIds?: readonly string[] | undefined
  readonly checkLatestRunId?: string | undefined
  readonly directFanoutBatchIds?: readonly string[] | undefined
}

/**
 * Bounded index-backed read of delegation and direct multi-role fan-out facts for
 * Utility-local Session notification projection (immune to 64 KiB patch shedding and
 * the 4-item header delegation cap).
 */
export function readSessionNotificationFacts(
  repo: ConversationRepositoryHost,
  sessionId: string,
  options?: ReadSessionNotificationFactsOptions,
): SessionNotificationFacts {
  const db = repo.database

  const promptRows = db.all<{
    id: string
    approvalPromptJson: string | null
    targetAgentId: RuntimeAgentId
  }>(sql`
    SELECT
      id,
      approval_prompt_json AS approvalPromptJson,
      target_agent_id AS targetAgentId
    FROM role_delegations INDEXED BY role_delegations_session_status_created_idx
    WHERE session_id = ${sessionId}
      AND status = 'awaiting_approval'
      AND resume_claimed_at IS NULL
    ORDER BY created_at ASC, id ASC
    LIMIT 32
  `)
  const awaitingUserPrompts: SessionNotificationDelegationPromptFact[] = promptRows.map((row) => {
    const prompt = storedApprovalPrompt(row.approvalPromptJson)
    return {
      delegationId: row.id,
      promptKey: prompt?.promptId ? `${row.id}:${prompt.promptId}` : `${row.id}:clar`,
      agentId: row.targetAgentId,
    }
  })

  const hasExecutableDelegationWork = Boolean(
    db.get(sql`
      SELECT 1
      FROM role_delegations INDEXED BY role_delegations_executable_idx
      WHERE (
        status IN ('queued_on_turn', 'approved', 'running')
        OR (status IN ('completed', 'declined', 'failed') AND resume_claimed_at IS NULL)
      )
        AND session_id = ${sessionId}
        AND (
          (
            status IN ('queued_on_turn', 'approved', 'running')
            AND (
              clarification_json IS NULL
              OR coalesce(json_extract(clarification_json, '$.status'), '') <> 'pending_user'
            )
          )
          OR (
            status IN ('completed', 'declined', 'failed')
            AND resume_claimed_at IS NULL
            AND resume_failed_at IS NULL
          )
        )
      LIMIT 1
    `),
  )

  const resumeFailureRow = db.get<{
    id: string
    fanoutBatchId: string | null
    targetAgentId: RuntimeAgentId
    resumeFailedAt: string
    resumeFailureReason: string | null
    parentAgentId: RuntimeAgentId | null
  }>(sql`
    SELECT
      d.id,
      d.fanout_batch_id AS fanoutBatchId,
      d.target_agent_id AS targetAgentId,
      d.resume_failed_at AS resumeFailedAt,
      d.resume_failure_reason AS resumeFailureReason,
      p.agent_id AS parentAgentId
    FROM role_delegations d INDEXED BY role_delegations_session_resume_failed_idx
    LEFT JOIN agent_runs p ON p.id = d.parent_run_id
    WHERE d.session_id = ${sessionId}
      AND d.resume_failed_at IS NOT NULL
      AND d.resume_lead_run_id IS NULL
      AND d.status IN ('completed', 'declined', 'failed')
    ORDER BY d.updated_at DESC, d.id DESC
    LIMIT 1
  `)
  const resumeFailure: SessionNotificationResumeFailureFact | undefined = resumeFailureRow
    ? {
        key: `${resumeFailureRow.fanoutBatchId ?? resumeFailureRow.id}:${resumeFailureRow.resumeFailedAt}`,
        reason: resumeFailureRow.resumeFailureReason,
        agentId: resumeFailureRow.parentAgentId ?? resumeFailureRow.targetAgentId,
      }
    : undefined

  const delegatedParentRunIds = new Set<string>()
  const uniqueParents = options?.candidateParentRunIds
    ? [...new Set(options.candidateParentRunIds)].slice(0, 8)
    : []
  if (uniqueParents.length > 0) {
    const parentRows = db.all<{ parentRunId: string }>(sql`
      SELECT DISTINCT parent_run_id AS parentRunId
      FROM role_delegations INDEXED BY role_delegations_session_parent_ordinal_idx
      WHERE session_id = ${sessionId}
        AND parent_run_id IN (${sql.join(
          uniqueParents.map((id) => sql`${id}`),
          sql`, `,
        )})
        AND status <> 'cancelled'
    `)
    for (const row of parentRows) delegatedParentRunIds.add(row.parentRunId)

    const triageLeadRows = db.all<{ leadRunId: string }>(sql`
      SELECT DISTINCT lead_run_id AS leadRunId
      FROM incremental_triages INDEXED BY triage_batch_attempt
      WHERE session_id = ${sessionId}
        AND lead_run_id IN (${sql.join(
          uniqueParents.map((id) => sql`${id}`),
          sql`, `,
        )})
    `)
    for (const row of triageLeadRows) delegatedParentRunIds.add(row.leadRunId)
  }

  let latestRunIsInternalSubRun = false
  const directBatchIds = new Set<string>(options?.directFanoutBatchIds ?? [])
  const unstartedResumeIds = new Set<string>(options?.candidateUnstartedResumeRunIds ?? [])
  if (options?.checkLatestRunId) {
    const latestRow = db.get<{
      id: string
      delegationId: string | null
      fanoutBatchId: string | null
      runPurpose: string
      status: string
      failureKind: string | null
      dispatchPhase: string | null
      nativeEffectsState: string | null
      nativeEffectsReason: string | null
      nativeTurnId: string | null
      nativeOutcome: string | null
    }>(sql`
      SELECT
        id,
        delegation_id AS delegationId,
        fanout_batch_id AS fanoutBatchId,
        run_purpose AS runPurpose,
        status,
        failure_kind AS failureKind,
        dispatch_phase AS dispatchPhase,
        native_effects_state AS nativeEffectsState,
        native_effects_reason AS nativeEffectsReason,
        native_turn_id AS nativeTurnId,
        native_outcome AS nativeOutcome
      FROM agent_runs
      WHERE id = ${options.checkLatestRunId}
        AND session_id = ${sessionId}
      LIMIT 1
    `)
    if (latestRow) {
      latestRunIsInternalSubRun =
        latestRow.delegationId !== null ||
        latestRow.runPurpose === 'delegated_specialist' ||
        latestRow.runPurpose === 'delegation_clarification' ||
        latestRow.runPurpose === 'incremental_triage'
      if (!latestRunIsInternalSubRun && latestRow.fanoutBatchId !== null) {
        directBatchIds.add(latestRow.fanoutBatchId)
      }
      if (
        latestRow.runPurpose === 'delegation_synthesis' &&
        isConfirmedUnstartedRunFields(latestRow, true)
      ) {
        unstartedResumeIds.add(latestRow.id)
      }
    }
  }

  const pendingRevertResumeRunIds = new Set<string>()
  const uniqueUnstartedResumes = [...unstartedResumeIds].slice(0, 8)
  if (uniqueUnstartedResumes.length > 0) {
    const revertRows = db.all<{ runId: string }>(sql`
      SELECT DISTINCT resume_lead_run_id AS runId
      FROM role_delegations INDEXED BY role_delegations_resume_ordinal_idx
      WHERE resume_lead_run_id IS NOT NULL
        AND resume_lead_run_id IN (${sql.join(
          uniqueUnstartedResumes.map((id) => sql`${id}`),
          sql`, `,
        )})
        AND session_id = ${sessionId}
    `)
    for (const row of revertRows) pendingRevertResumeRunIds.add(row.runId)
  }

  const directFanoutBatches = new Map<string, SessionNotificationDirectFanoutFact>()
  for (const batchId of [...directBatchIds].slice(0, 4)) {
    const memberRows = db.all<{
      agentId: RuntimeAgentId
      status: string
      failureKind: string | null
      nativeEffectsState: string | null
    }>(sql`
      SELECT
        agent_id AS agentId,
        status,
        failure_kind AS failureKind,
        native_effects_state AS nativeEffectsState
      FROM agent_runs INDEXED BY agent_runs_fanout_batch_idx
      WHERE session_id = ${sessionId}
        AND fanout_batch_id = ${batchId}
        AND fanout_batch_id IS NOT NULL
        AND delegation_id IS NULL
        AND run_purpose = 'ordinary'
        AND fork_source_run_id IS NULL
        AND control_disposition <> 'abandoned'
      LIMIT 32
    `)
    if (memberRows.length === 0) continue
    const distinctAgents = new Set(memberRows.map((row) => row.agentId))
    directFanoutBatches.set(batchId, {
      batchId,
      hasUnsettledMember: memberRows.some(
        (row) =>
          row.status === 'starting' ||
          row.status === 'running' ||
          row.status === 'recovering' ||
          row.nativeEffectsState === 'pending' ||
          row.nativeEffectsState === 'unknown',
      ),
      hasAbnormalFailure: memberRows.some(
        (row) =>
          (row.status === 'failed' || row.status === 'interrupted') &&
          row.failureKind !== 'user_stopped' &&
          row.failureKind !== 'lead_cancelled',
      ),
      allUserStopped: memberRows.every(
        (row) => row.failureKind === 'user_stopped' || row.failureKind === 'lead_cancelled',
      ),
      hasUserStoppedMember: memberRows.some(
        (row) => row.failureKind === 'user_stopped' || row.failureKind === 'lead_cancelled',
      ),
      hasCompletedMember: memberRows.some((row) => row.status === 'completed'),
      agentId: distinctAgents.size === 1 ? memberRows[0]!.agentId : undefined,
    })
  }

  return {
    hasExecutableDelegationWork,
    awaitingUserPrompts,
    resumeFailure,
    delegatedParentRunIds,
    pendingRevertResumeRunIds,
    latestRunIsInternalSubRun,
    directFanoutBatches,
  }
}
