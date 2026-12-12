import { and, asc, desc, eq, inArray, isNotNull, isNull, ne, or, sql } from 'drizzle-orm'

import {
  MAX_DELEGATION_PATCH_ITEMS,
  writeApprovalGrantSchema,
  type ConversationSnapshot,
  type RoleDelegationSummary,
  type WorkLogSegmentSummary,
  type WriteApprovalGrant,
} from '@pact/contracts'

import type { PactDrizzleDatabase } from '../drizzle-database.js'
import type { ConversationRepositoryHost } from './context.js'

import {
  agentRunActivities,
  agentRuns,
  conversationOutputSnapshots,
  roleDelegations,
} from '../schema/index.js'
import { delegationSummaryColumns, toDelegationSummary } from './role-delegation-queries.js'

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

export function activeDelegationSummaries(
  repo: ConversationRepositoryHost,
  sessionId: string,
): RoleDelegationSummary[] {
  // Query 1: active/unclaimed delegations (bounded <= 4).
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
    .orderBy(desc(roleDelegations.createdAt), desc(roleDelegations.id))
    .limit(MAX_DELEGATION_PATCH_ITEMS)
    .all()
  // Query 2: retryable Lead resume failures via partial index `role_delegations_session_resume_failed_idx`.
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
    .limit(MAX_DELEGATION_PATCH_ITEMS)
    .all()
  const unsettledById = new Map<string, (typeof unclaimedRows)[number]>()
  for (const row of [...unclaimedRows, ...failedResumeRows]) {
    unsettledById.set(row.id, row)
  }
  const unsettledRows = [...unsettledById.values()]
    .toSorted(
      (left, right) =>
        right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id),
    )
    .slice(0, MAX_DELEGATION_PATCH_ITEMS)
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
              sql`${roleDelegations.resumeClaimedAt} IS NOT NULL AND ${roleDelegations.resumeFailedAt} IS NULL AND ((${roleDelegations.status} IN ('completed', 'failed', 'declined') AND ((${roleDelegations.fanoutBatchId} IS NOT NULL AND ${roleDelegations.clarificationJson} IS NOT NULL) OR ${roleDelegations.outcomeKind} IS NOT NULL OR ${roleDelegations.repoModifiedPathsJson} IS NOT NULL)) OR (${roleDelegations.status} = 'cancelled' AND ${roleDelegations.repoModifiedPathsJson} IS NOT NULL))`,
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
