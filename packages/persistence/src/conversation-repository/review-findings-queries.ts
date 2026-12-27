import { and, asc, desc, eq, gt, inArray, isNotNull, lt, max, ne, sql } from 'drizzle-orm'
import { isDeepStrictEqual } from 'node:util'

import {
  COLLABORATION_BYTES,
  collaborationTaskSchema,
  collaborationTurnAuthorizationSchema,
  MAX_REVIEW_FINDINGS,
  reviewFindingsSummarySchema,
  selectedReviewFindingIdsSchema,
  settledReviewFindingsSchema,
  type CollaborationReviewVerdict,
  type CollaborationTask,
  type ConversationPage,
  type ReviewFindingsCurrency,
  type ReviewFindingsRepairDispatch,
  type ReviewFindingsSummary,
  type ReviewFindingsWorkspaceState,
  type SettledReviewFinding,
} from '@pact/contracts'

import type { ConversationRepositoryHost } from './context.js'

import {
  agentEventJournal,
  agentRuns,
  collaborationActionReceipts,
  conversationMessages,
  projects,
  sessionWorktrees,
  sessions,
  workflowReviewFindings,
  workflowTurns,
} from '../schema/index.js'
import { latestEffectiveWorkspaceMutation } from './run-lifecycle-queries.js'

const utf8Encoder = new TextEncoder()

interface SessionWorkspaceContext {
  effectiveRoot: string | null
  isMainCheckout: boolean
  workspaceState: ReviewFindingsWorkspaceState
}

/**
 * Resolves the session's durable checkout root and worktree state from SQLite, matching
 * `SessionWorktreeRepository.findForSession` so Side chats inherit their parent worktree
 * while independent worktrees remain isolated.
 */
function resolveSessionWorkspaceContext(
  repo: ConversationRepositoryHost,
  session: {
    projectId: string
    parentSessionId: string | null
    worktreeId: string | null
  },
): SessionWorkspaceContext {
  let effectiveWorktreeId = session.worktreeId
  if (!effectiveWorktreeId && session.parentSessionId) {
    effectiveWorktreeId =
      repo.database
        .select({ worktreeId: sessions.worktreeId })
        .from(sessions)
        .where(eq(sessions.id, session.parentSessionId))
        .get()?.worktreeId ?? null
  }
  if (effectiveWorktreeId) {
    const worktree = repo.database
      .select({
        canonicalPath: sessionWorktrees.canonicalPath,
        status: sessionWorktrees.status,
      })
      .from(sessionWorktrees)
      .where(eq(sessionWorktrees.id, effectiveWorktreeId))
      .get()
    if (!worktree || !['active', 'preserved'].includes(worktree.status)) {
      return {
        effectiveRoot: worktree?.canonicalPath ?? null,
        isMainCheckout: false,
        workspaceState: 'worktree_removed',
      }
    }
    return {
      effectiveRoot: worktree.canonicalPath,
      isMainCheckout: false,
      workspaceState: 'available',
    }
  }
  const project = repo.database
    .select({ directoryPath: projects.directoryPath })
    .from(projects)
    .where(eq(projects.id, session.projectId))
    .get()
  return {
    effectiveRoot: project?.directoryPath ?? null,
    isMainCheckout: true,
    workspaceState: 'available',
  }
}

/**
 * Earliest immutable timestamp for a review turn's verified observation, preventing
 * delayed report sealing (`finishCollaboration`) from masking concurrent Side-chat
 * edits that finalized between `workflow.review_observed` and `workflow_review_findings` insert.
 */
function reviewBaselineTimestamp(
  repo: ConversationRepositoryHost,
  runId: string,
  fallback: string,
): string {
  const observedAt = repo.database
    .select({ createdAt: agentEventJournal.createdAt })
    .from(agentEventJournal)
    .where(
      and(
        eq(agentEventJournal.runId, runId),
        eq(agentEventJournal.eventType, 'workflow.review_observed'),
      ),
    )
    .orderBy(agentEventJournal.sequence)
    .limit(1)
    .get()?.createdAt
  if (observedAt && (!fallback || observedAt < fallback)) {
    return observedAt
  }
  return fallback
}

/**
 * Detects linked-worktree deliveries (Squash Merge or Undo Merge) that physically mutated
 * the project's Main checkout after a review baseline.
 */
function hasMainCheckoutWorktreeMergeAfterReview(
  repo: ConversationRepositoryHost,
  projectId: string,
  reviewBaselineAt: string,
): boolean {
  if (!reviewBaselineAt) return false
  const merged = repo.database.get<{ id: string }>(sql`
    SELECT sw.id AS id
    FROM session_worktrees sw
    WHERE sw.project_id = ${projectId}
      AND (
        (sw.merged_at IS NOT NULL AND sw.merged_at > ${reviewBaselineAt})
        OR (sw.last_main_delivery_at IS NOT NULL AND sw.last_main_delivery_at > ${reviewBaselineAt})
      )
    LIMIT 1
  `)
  return Boolean(merged)
}

/**
 * Immutable settlement journal sequence for a review run.
 * Prefers the durable `settled_journal_seq` captured when `finishCollaboration` committed;
 * falls back only to immutable review-turn settlement events (never later `native.state_evidence`
 * or `collaboration.action_authorized` events appended under the same `runId`).
 */
function immutableReviewBaselineSeq(
  repo: ConversationRepositoryHost,
  sessionId: string,
  runId: string,
  settledJournalSeq: number | null | undefined,
): number | undefined {
  if (settledJournalSeq !== null && settledJournalSeq !== undefined) {
    return settledJournalSeq
  }
  const value = repo.database
    .select({ value: max(agentEventJournal.sequence) })
    .from(agentEventJournal)
    .where(
      and(
        eq(agentEventJournal.sessionId, sessionId),
        eq(agentEventJournal.runId, runId),
        inArray(agentEventJournal.eventType, ['workflow.review_observed', 'turn.completed']),
      ),
    )
    .get()?.value
  return value === null || value === undefined ? undefined : value
}

function isSupersededByWorkspaceRestore(
  repo: ConversationRepositoryHost,
  sessionId: string,
  effectiveRoot: string | null,
  runId: string,
  settledJournalSeq: number | null | undefined,
  reviewCreatedAt: string,
): boolean {
  const latestMutation = latestEffectiveWorkspaceMutation(repo.database, sessionId)
  if (latestMutation) {
    const baselineSeq = immutableReviewBaselineSeq(repo, sessionId, runId, settledJournalSeq)
    if (baselineSeq !== undefined) {
      if (latestMutation.sequence > baselineSeq) return true
    } else if (!reviewCreatedAt || latestMutation.createdAt >= reviewCreatedAt) {
      return true
    }
  }
  if (!effectiveRoot || !reviewCreatedAt) return false
  // Check completed restores from other sessions (e.g. a Side chat) targeting the exact same checkout root,
  // confirming at least one effective (appliedFileCount > 0) restore event after reviewCreatedAt.
  const crossSessionRestore = repo.database.get<{ sessionId: string }>(sql`
    SELECT wro.session_id AS sessionId
    FROM workspace_restore_ops wro
    WHERE wro.root = ${effectiveRoot}
      AND wro.status = 'completed'
      AND wro.session_id != ${sessionId}
      AND wro.updated_at > ${reviewCreatedAt}
      AND (
        EXISTS (
          SELECT 1
          FROM agent_event_journal aej
          WHERE aej.session_id = wro.session_id
            AND aej.event_type IN ('workspace.checkpoint_restored', 'workspace.round_undone')
            AND CAST(json_extract(aej.payload, '$.appliedFileCount') AS INTEGER) > 0
            AND aej.created_at > ${reviewCreatedAt}
        )
        OR EXISTS (
          SELECT 1
          FROM agent_event_journal aej
          WHERE aej.session_id = wro.session_id
            AND aej.event_type = 'workspace.hunk_rejected'
            AND CAST(json_extract(aej.payload, '$.appliedFileCount') AS INTEGER) > 0
            AND aej.created_at > ${reviewCreatedAt}
        )
      )
    ORDER BY wro.updated_at DESC
    LIMIT 1
  `)
  return Boolean(crossSessionRestore)
}

function userMessageSequence(
  repo: ConversationRepositoryHost,
  userMessageId: string | null | undefined,
): number | undefined {
  if (!userMessageId) return undefined
  return repo.database
    .select({ sequence: conversationMessages.sequence })
    .from(conversationMessages)
    .where(eq(conversationMessages.id, userMessageId))
    .get()?.sequence
}

/**
 * Bounded O(1) index-driven check for non-undone workspace changes after a review on either
 * the same physical checkout root (including Side chats) or the same session.
 * Never scans unrelated chat-only messages or prior history before the review.
 */
function hasSubsequentWorkspaceChanges(
  repo: ConversationRepositoryHost,
  sessionId: string,
  effectiveRoot: string | null,
  reviewRunId: string,
  reviewUserMsgSeq: number | undefined,
  reviewCreatedAt: string,
): boolean {
  if (effectiveRoot && reviewCreatedAt) {
    const rootMatch = repo.database.get<{ id: string }>(sql`
      SELECT wcs.id AS id
      FROM workspace_change_sets wcs
      WHERE wcs.root = ${effectiveRoot}
        AND wcs.state != 'undone'
        AND wcs.file_count > 0
        AND wcs.finalized_at IS NOT NULL
        AND wcs.finalized_at > ${reviewCreatedAt}
        AND wcs.run_id != ${reviewRunId}
      LIMIT 1
    `)
    if (rootMatch) return true
  }
  const latestSameSession = repo.database.get<{
    id: string
    createdAt: string
    userMessageSeq: number | null
  }>(sql`
    SELECT
      wcs.id AS id,
      wcs.created_at AS createdAt,
      cm.sequence AS userMessageSeq
    FROM workspace_change_sets wcs
    LEFT JOIN agent_runs ar ON ar.id = wcs.run_id
    LEFT JOIN conversation_messages cm ON cm.id = ar.user_message_id
    WHERE wcs.session_id = ${sessionId}
      AND wcs.state != 'undone'
      AND wcs.file_count > 0
      AND wcs.run_id != ${reviewRunId}
    ORDER BY wcs.created_at DESC
    LIMIT 1
  `)
  if (!latestSameSession) return false
  if (reviewUserMsgSeq !== undefined && latestSameSession.userMessageSeq !== null) {
    return (
      latestSameSession.userMessageSeq > reviewUserMsgSeq ||
      (latestSameSession.userMessageSeq === reviewUserMsgSeq &&
        latestSameSession.createdAt > reviewCreatedAt)
    )
  }
  return latestSameSession.createdAt > reviewCreatedAt
}

/**
 * Single set-based query over materialized post-review change sets (zero chat-only message scans,
 * zero truncation of raw history rows) matching up to 24 candidate finding paths against both
 * `path` and `previous_path` renames across the session and shared checkout root (e.g. Side chats).
 */
function findChangedFindingFilesAfterReview(
  repo: ConversationRepositoryHost,
  sessionId: string,
  effectiveRoot: string | null,
  reviewRunId: string,
  reviewUserMsgSeq: number | undefined,
  reviewCreatedAt: string,
  findingFiles: readonly string[],
): Set<string> {
  const changedFiles = new Set<string>()
  if (findingFiles.length === 0) return changedFiles
  const uniqueFiles = [...new Set(findingFiles)].slice(0, MAX_REVIEW_FINDINGS)
  const candidateInList = sql.join(
    uniqueFiles.map((file) => sql`${file}`),
    sql`, `,
  )
  const sameSessionOrderPredicate =
    reviewUserMsgSeq !== undefined
      ? sql`(cm.sequence > ${reviewUserMsgSeq} OR (cm.sequence = ${reviewUserMsgSeq} AND wcs.created_at > ${reviewCreatedAt}))`
      : sql`wcs.created_at > ${reviewCreatedAt}`

  const postSetsSql =
    effectiveRoot && reviewCreatedAt
      ? sql`
          SELECT wcs.id AS id
          FROM workspace_change_sets wcs
          WHERE wcs.root = ${effectiveRoot}
            AND wcs.state != 'undone'
            AND wcs.file_count > 0
            AND wcs.finalized_at IS NOT NULL
            AND wcs.finalized_at > ${reviewCreatedAt}
            AND wcs.run_id != ${reviewRunId}
          UNION
          SELECT wcs.id AS id
          FROM workspace_change_sets wcs
          LEFT JOIN agent_runs ar ON ar.id = wcs.run_id
          LEFT JOIN conversation_messages cm ON cm.id = ar.user_message_id
          WHERE wcs.session_id = ${sessionId}
            AND wcs.state != 'undone'
            AND wcs.file_count > 0
            AND wcs.created_at >= ${reviewCreatedAt}
            AND wcs.run_id != ${reviewRunId}
            AND ${sameSessionOrderPredicate}
        `
      : sql`
          SELECT wcs.id AS id
          FROM workspace_change_sets wcs
          LEFT JOIN agent_runs ar ON ar.id = wcs.run_id
          LEFT JOIN conversation_messages cm ON cm.id = ar.user_message_id
          WHERE wcs.session_id = ${sessionId}
            AND wcs.state != 'undone'
            AND wcs.file_count > 0
            AND wcs.created_at >= ${reviewCreatedAt}
            AND wcs.run_id != ${reviewRunId}
            AND ${sameSessionOrderPredicate}
        `

  const rows = repo.database.all<{ file: string }>(sql`
    WITH post_sets(id) AS MATERIALIZED (
      ${postSetsSql}
    )
    SELECT DISTINCT wfc.path AS file
    FROM post_sets ps
    CROSS JOIN workspace_file_changes wfc ON wfc.change_set_id = ps.id
    WHERE wfc.undone = 0
      AND wfc.path IN (${candidateInList})
    UNION
    SELECT DISTINCT wfc.previous_path AS file
    FROM post_sets ps
    CROSS JOIN workspace_file_changes wfc ON wfc.change_set_id = ps.id
    WHERE wfc.undone = 0
      AND wfc.previous_path IS NOT NULL
      AND wfc.previous_path IN (${candidateInList})
  `)
  for (const row of rows) {
    changedFiles.add(row.file)
  }
  return changedFiles
}

/**
 * Projects a review turn's settled verdict ONLY after `finishCollaboration` confirmed
 * completion with a sealed report (`applied && reportBodyId`), preventing premature or
 * interrupted verdicts from leaking as `accepted`.
 */
function resolveSettledReviewVerdict(
  turn:
    | {
        runId: string
        stage: string
        verdict: CollaborationReviewVerdict | null
        verdictConflict: boolean
        applied: boolean
        reportBodyId: string | null
        stateJson: string
      }
    | undefined,
): CollaborationReviewVerdict | undefined {
  if (
    !turn ||
    (turn.stage !== 'plan_review' && turn.stage !== 'code_review') ||
    !turn.applied ||
    !turn.reportBodyId
  ) {
    return undefined
  }
  try {
    const parsed = collaborationTaskSchema.safeParse(JSON.parse(turn.stateJson))
    if (parsed.success && parsed.data.review?.runId === turn.runId) {
      return parsed.data.review.verdict
    }
  } catch {
    // Fall through to conflict/incomplete fallback below.
  }
  if (turn.verdictConflict || turn.verdict === 'incomplete') {
    return 'incomplete'
  }
  return undefined
}

/**
 * Checks whether a `plan_review` turn reviewed a superseded Plan reference (comparing full
 * version, sourceRunId, sourceMessageId, and document identity so same-content re-publication
 * supersedes old reviews while explicit `retain_current_plan` keeps the same reference current).
 */
function isPlanReviewSupersededByNewerPlan(
  turn: {
    runId: string
    stage: string
    authorizationJson: string
    stateJson: string
  },
  activeTask: CollaborationTask,
): boolean {
  if (turn.stage !== 'plan_review') return false
  let reviewedPlan =
    activeTask.review?.runId === turn.runId ? activeTask.review.planReference : undefined
  if (!reviewedPlan) {
    try {
      const parsedTask = collaborationTaskSchema.safeParse(JSON.parse(turn.stateJson))
      if (parsedTask.success && parsedTask.data.review?.runId === turn.runId) {
        reviewedPlan = parsedTask.data.review.planReference
      }
    } catch {
      // Ignore corrupt snapshot and fall back to authorization.
    }
  }
  if (!reviewedPlan) {
    try {
      const parsedAuth = collaborationTurnAuthorizationSchema.safeParse(
        JSON.parse(turn.authorizationJson),
      )
      if (parsedAuth.success) {
        reviewedPlan = parsedAuth.data.planReference
      }
    } catch {
      // Ignore corrupt authorization.
    }
  }
  if (!reviewedPlan) return false
  const currentPlan = activeTask.planReference
  if (!currentPlan) return true
  return !isDeepStrictEqual(currentPlan, reviewedPlan)
}

/**
 * Checks whether a `code_review` turn's reviewed `codeRunId` baseline has been superseded
 * by a newer settled code run on the active task (covering non-Git `Fix issues` where no
 * `workspace_change_sets` row exists).
 */
function isCodeReviewSupersededByCodeBaseline(
  turn: { stage: string; stateJson: string },
  activeTask: CollaborationTask,
): boolean {
  if (turn.stage !== 'code_review') return false
  if (!activeTask.codeRunId) return false
  try {
    const parsedTask = collaborationTaskSchema.safeParse(JSON.parse(turn.stateJson))
    if (!parsedTask.success) return false
    return parsedTask.data.codeRunId !== activeTask.codeRunId
  } catch {
    return false
  }
}

/** O(1) PK lookup of compact summary metadata without parsing `findings_json`. */
export function reviewFindingsSummary(
  repo: ConversationRepositoryHost,
  runId: string,
): ReviewFindingsSummary | undefined {
  const row = repo.database
    .select({
      runId: workflowReviewFindings.runId,
      totalCount: workflowReviewFindings.totalCount,
      blockingCount: workflowReviewFindings.blockingCount,
      truncated: workflowReviewFindings.truncated,
      droppedCount: workflowReviewFindings.droppedCount,
    })
    .from(workflowReviewFindings)
    .where(eq(workflowReviewFindings.runId, runId))
    .get()
  if (!row) return undefined
  return reviewFindingsSummarySchema.parse(row)
}

function resolveReviewRepairDispatch(
  repo: ConversationRepositoryHost,
  reviewTurn: { runId: string; taskId: string; taskRevision: number },
): ReviewFindingsRepairDispatch | undefined {
  const nextReview = repo.database
    .select({ taskRevision: workflowTurns.taskRevision })
    .from(workflowTurns)
    .where(
      and(
        eq(workflowTurns.taskId, reviewTurn.taskId),
        inArray(workflowTurns.stage, ['plan_review', 'code_review']),
        gt(workflowTurns.taskRevision, reviewTurn.taskRevision),
        eq(workflowTurns.applied, true),
        isNotNull(workflowTurns.reportBodyId),
      ),
    )
    .orderBy(
      asc(workflowTurns.taskRevision),
      asc(workflowTurns.createdAt),
      asc(workflowTurns.runId),
    )
    .limit(1)
    .get()
  const nextReviewRevision = nextReview?.taskRevision

  const receiptRows = repo.database
    .select({
      runId: workflowTurns.runId,
      stage: workflowTurns.stage,
      action: collaborationActionReceipts.action,
      basisJson: collaborationActionReceipts.basisJson,
      selectedFindingIdsJson: collaborationActionReceipts.selectedFindingIdsJson,
      authorizationJson: workflowTurns.authorizationJson,
    })
    .from(collaborationActionReceipts)
    .innerJoin(workflowTurns, eq(workflowTurns.runId, collaborationActionReceipts.boundRunId))
    .where(
      and(
        eq(collaborationActionReceipts.taskId, reviewTurn.taskId),
        inArray(collaborationActionReceipts.action, ['fix', 'retry']),
        gt(workflowTurns.taskRevision, reviewTurn.taskRevision),
        ...(nextReviewRevision !== undefined
          ? [lt(workflowTurns.taskRevision, nextReviewRevision)]
          : []),
      ),
    )
    .orderBy(
      asc(workflowTurns.taskRevision),
      asc(workflowTurns.createdAt),
      asc(workflowTurns.runId),
    )
    .limit(64)
    .all()

  let matched: { runId: string; scope: 'all' | 'subset'; selectedFindingIds?: string[] } | undefined
  const receiptRunIds = new Set<string>()
  for (const receipt of receiptRows) {
    receiptRunIds.add(receipt.runId)
    let basisReviewRunId: string | undefined
    try {
      const parsedBasis: unknown = JSON.parse(receipt.basisJson)
      const basisReview: unknown =
        parsedBasis && typeof parsedBasis === 'object' ? Reflect.get(parsedBasis, 'review') : null
      const rawRunId: unknown =
        basisReview && typeof basisReview === 'object'
          ? Reflect.get(basisReview, 'runId')
          : undefined
      basisReviewRunId = typeof rawRunId === 'string' ? rawRunId : undefined
    } catch {
      basisReviewRunId = undefined
    }
    if (basisReviewRunId !== reviewTurn.runId) continue
    if (receipt.action === 'retry') {
      let retryTargetsFix = false
      try {
        const parsedAuth = collaborationTurnAuthorizationSchema.safeParse(
          JSON.parse(receipt.authorizationJson),
        )
        retryTargetsFix = Boolean(
          parsedAuth.success &&
          (parsedAuth.data.repairReviewRunId === reviewTurn.runId ||
            parsedAuth.data.targetedRepairRef ||
            receipt.stage === 'repair'),
        )
      } catch {
        retryTargetsFix = false
      }
      if (!retryTargetsFix) continue
    } else if (receipt.action !== 'fix') {
      continue
    }
    let selectedFindingIds: string[] | undefined
    if (receipt.selectedFindingIdsJson) {
      try {
        const parsedIds = selectedReviewFindingIdsSchema.safeParse(
          JSON.parse(receipt.selectedFindingIdsJson),
        )
        if (parsedIds.success) selectedFindingIds = parsedIds.data
      } catch {
        selectedFindingIds = undefined
      }
    }
    matched = selectedFindingIds
      ? { runId: receipt.runId, scope: 'subset', selectedFindingIds }
      : { runId: receipt.runId, scope: 'all' }
  }

  if (!matched) {
    // Forked sessions omit collaboration_action_receipts; read remapped turn authorizations directly.
    const forkCandidates = repo.database
      .select({
        runId: workflowTurns.runId,
        stage: workflowTurns.stage,
        authorizationJson: workflowTurns.authorizationJson,
        stateJson: workflowTurns.stateJson,
      })
      .from(workflowTurns)
      .where(
        and(
          eq(workflowTurns.taskId, reviewTurn.taskId),
          inArray(workflowTurns.stage, ['collaborate', 'repair']),
          gt(workflowTurns.taskRevision, reviewTurn.taskRevision),
          ...(nextReviewRevision !== undefined
            ? [lt(workflowTurns.taskRevision, nextReviewRevision)]
            : []),
          sql`(${workflowTurns.stage} = 'repair' OR instr(${workflowTurns.authorizationJson}, '"repairReviewRunId"') > 0 OR instr(${workflowTurns.authorizationJson}, '"targetedRepairRef"') > 0)`,
        ),
      )
      .orderBy(
        asc(workflowTurns.taskRevision),
        asc(workflowTurns.createdAt),
        asc(workflowTurns.runId),
      )
      .limit(64)
      .all()
    for (const candidate of forkCandidates) {
      if (receiptRunIds.has(candidate.runId)) continue
      try {
        const auth = collaborationTurnAuthorizationSchema.safeParse(
          JSON.parse(candidate.authorizationJson),
        )
        const state = collaborationTaskSchema.safeParse(JSON.parse(candidate.stateJson))
        if (!auth.success || !state.success) continue
        const targetsReview =
          auth.data.repairReviewRunId === reviewTurn.runId ||
          (!auth.data.repairReviewRunId &&
            state.data.review?.runId === reviewTurn.runId &&
            (candidate.stage === 'repair' || Boolean(auth.data.targetedRepairRef)))
        if (!targetsReview) continue
        if (auth.data.selectedFindingIds?.length && auth.data.targetedRepairRef) {
          matched = {
            runId: candidate.runId,
            scope: 'subset',
            selectedFindingIds: [...auth.data.selectedFindingIds],
          }
        } else {
          matched = { runId: candidate.runId, scope: 'all' }
        }
      } catch {
        continue
      }
    }
  }
  if (!matched) return undefined
  const repairRun = repo.database
    .select({
      id: agentRuns.id,
      agentId: agentRuns.agentId,
      status: agentRuns.status,
      failureKind: agentRuns.failureKind,
      controlDisposition: agentRuns.controlDisposition,
    })
    .from(agentRuns)
    .where(eq(agentRuns.id, matched.runId))
    .get()
  if (!repairRun) return undefined
  const status: ReviewFindingsRepairDispatch['status'] = [
    'starting',
    'running',
    'recovering',
  ].includes(repairRun.status)
    ? 'running'
    : repairRun.status === 'completed'
      ? 'completed'
      : repairRun.status === 'interrupted' ||
          repairRun.failureKind === 'user_stopped' ||
          repairRun.controlDisposition === 'abandoned'
        ? 'stopped'
        : 'failed'
  return {
    runId: repairRun.id,
    actor: repairRun.agentId,
    scope: matched.scope,
    ...(matched.selectedFindingIds ? { selectedFindingIds: matched.selectedFindingIds } : {}),
    status,
  }
}

/**
 * Synchronous read-only T1 projection for `getConversation({ scope: 'collaboration-findings' })`.
 * Zero filesystem I/O: synthesizes `currency`, `workspaceState`, and per-file `changedAfterReview`
 * strictly from authoritative SQLite tables and enforces the 48 KiB collaboration page budget.
 */
export function readCollaborationFindingsPage(
  repo: ConversationRepositoryHost,
  input: { sessionId: string; runId: string },
): Extract<ConversationPage, { scope: 'collaboration-findings' }> {
  const session = repo.database
    .select({
      id: sessions.id,
      projectId: sessions.projectId,
      parentSessionId: sessions.parentSessionId,
      worktreeId: sessions.worktreeId,
    })
    .from(sessions)
    .where(eq(sessions.id, input.sessionId))
    .get()
  if (!session) throw new Error('Session not found.')

  const run = repo.database
    .select({
      id: agentRuns.id,
      sessionId: agentRuns.sessionId,
      userMessageId: agentRuns.userMessageId,
      forkSourceRunId: agentRuns.forkSourceRunId,
      createdAt: agentRuns.createdAt,
    })
    .from(agentRuns)
    .where(and(eq(agentRuns.id, input.runId), eq(agentRuns.sessionId, input.sessionId)))
    .get()
  if (!run) throw new Error('Review run not found in session.')

  const turn = repo.database
    .select({
      runId: workflowTurns.runId,
      taskId: workflowTurns.taskId,
      taskRevision: workflowTurns.taskRevision,
      stage: workflowTurns.stage,
      verdict: workflowTurns.verdict,
      verdictConflict: workflowTurns.verdictConflict,
      applied: workflowTurns.applied,
      reportBodyId: workflowTurns.reportBodyId,
      authorizationJson: workflowTurns.authorizationJson,
      stateJson: workflowTurns.stateJson,
      createdAt: workflowTurns.createdAt,
    })
    .from(workflowTurns)
    .where(eq(workflowTurns.runId, input.runId))
    .get()

  const row = repo.database
    .select()
    .from(workflowReviewFindings)
    .where(eq(workflowReviewFindings.runId, input.runId))
    .get()

  const { effectiveRoot, isMainCheckout, workspaceState } = resolveSessionWorkspaceContext(
    repo,
    session,
  )

  const storedFindings = row ? settledReviewFindingsSchema.parse(JSON.parse(row.findingsJson)) : []

  const activeTask = repo.collaboration(input.sessionId)
  const isReviewTurn = Boolean(
    turn && (turn.stage === 'plan_review' || turn.stage === 'code_review'),
  )
  const settledVerdict = resolveSettledReviewVerdict(turn)
  let isHistorical =
    Boolean(run.forkSourceRunId) ||
    !isReviewTurn ||
    !turn ||
    !turn.applied ||
    !turn.reportBodyId ||
    !activeTask ||
    activeTask.id !== turn.taskId ||
    Boolean(activeTask.review && activeTask.review.runId !== input.runId)

  if (!isHistorical && turn && activeTask && isPlanReviewSupersededByNewerPlan(turn, activeTask)) {
    isHistorical = true
  }

  if (!isHistorical && turn && activeTask && !activeTask.review) {
    const newerReview = repo.database
      .select({
        runId: workflowTurns.runId,
        taskRevision: workflowTurns.taskRevision,
        createdAt: workflowTurns.createdAt,
      })
      .from(workflowTurns)
      .where(
        and(
          eq(workflowTurns.taskId, turn.taskId),
          inArray(workflowTurns.stage, ['plan_review', 'code_review']),
          eq(workflowTurns.applied, true),
          isNotNull(workflowTurns.reportBodyId),
          ne(workflowTurns.runId, input.runId),
        ),
      )
      .orderBy(
        desc(workflowTurns.taskRevision),
        desc(workflowTurns.createdAt),
        desc(workflowTurns.runId),
      )
      .limit(1)
      .get()
    if (
      newerReview &&
      (newerReview.taskRevision > turn.taskRevision ||
        (newerReview.taskRevision === turn.taskRevision &&
          (newerReview.createdAt > turn.createdAt ||
            (newerReview.createdAt === turn.createdAt && newerReview.runId > turn.runId))))
    ) {
      isHistorical = true
    }
  }

  let currency: ReviewFindingsCurrency = 'current'
  let changedFiles = new Set<string>()
  const reviewCreatedAt = reviewBaselineTimestamp(
    repo,
    input.runId,
    row?.createdAt ?? turn?.createdAt ?? run.createdAt,
  )

  if (isHistorical) {
    currency = 'historical'
  } else if (
    isSupersededByWorkspaceRestore(
      repo,
      input.sessionId,
      effectiveRoot,
      input.runId,
      row?.settledJournalSeq,
      reviewCreatedAt,
    )
  ) {
    currency = 'superseded_by_restore'
  } else {
    const reviewUserMsgSeq = userMessageSequence(repo, run.userMessageId)
    const hasWorkspaceChanges = hasSubsequentWorkspaceChanges(
      repo,
      input.sessionId,
      effectiveRoot,
      input.runId,
      reviewUserMsgSeq,
      reviewCreatedAt,
    )
    const hasMainMergeChanges =
      isMainCheckout &&
      hasMainCheckoutWorktreeMergeAfterReview(repo, session.projectId, reviewCreatedAt)
    const hasCodeBaselineAdvance = Boolean(
      turn && activeTask && isCodeReviewSupersededByCodeBaseline(turn, activeTask),
    )
    if (hasWorkspaceChanges || hasMainMergeChanges || hasCodeBaselineAdvance) {
      currency = 'superseded_by_changes'
      if (hasWorkspaceChanges) {
        const findingFiles: string[] = []
        for (const finding of storedFindings) {
          if (finding.location) findingFiles.push(finding.location.file)
        }
        changedFiles = findChangedFindingFilesAfterReview(
          repo,
          input.sessionId,
          effectiveRoot,
          input.runId,
          reviewUserMsgSeq,
          reviewCreatedAt,
          findingFiles,
        )
      }
    }
  }

  const projectedFindings: SettledReviewFinding[] = []
  for (const finding of storedFindings) {
    if (finding.location && changedFiles.has(finding.location.file)) {
      projectedFindings.push({ ...finding, changedAfterReview: true })
    } else {
      projectedFindings.push(finding)
    }
  }

  const repairDispatch = turn && isReviewTurn ? resolveReviewRepairDispatch(repo, turn) : undefined

  const page: Extract<ConversationPage, { scope: 'collaboration-findings' }> = {
    scope: 'collaboration-findings',
    sessionId: input.sessionId,
    runId: input.runId,
    ...(turn && (turn.stage === 'plan_review' || turn.stage === 'code_review')
      ? { stage: turn.stage }
      : {}),
    ...(settledVerdict ? { verdict: settledVerdict } : {}),
    currency,
    workspaceState,
    totalCount: row?.totalCount ?? 0,
    blockingCount: row?.blockingCount ?? 0,
    truncated: row?.truncated ?? false,
    droppedCount: row?.droppedCount ?? 0,
    findings: projectedFindings,
    ...(repairDispatch ? { repairDispatch } : {}),
  }

  if (utf8Encoder.encode(JSON.stringify(page)).byteLength > COLLABORATION_BYTES) {
    throw new Error('Collaboration findings page exceeds its byte budget.')
  }
  return page
}
