import { and, asc, eq, inArray, sql } from 'drizzle-orm'
import { createHash } from 'node:crypto'

import {
  delegationClarificationSchema,
  type DelegationOutcome,
  LEAD_ROLE_ID,
  MAX_DELEGATION_REPO_MODIFIED_PATH_CHARS,
  writeApprovalGrantSchema,
  type ConversationPatch,
  type DelegationClarification,
  type WriteApprovalGrant,
} from '@pact/contracts'

import type { ConversationRepositoryHost } from './context.js'

import { appendAgentEvent } from '../agent-event-journal.js'
import { agentEventJournal, agentRuns, roleDelegations } from '../schema/index.js'

type DbHandle = ConversationRepositoryHost['database']

type WriterScope = Pick<
  typeof roleDelegations.$inferSelect,
  'sessionId' | 'rootUserMessageId' | 'targetRoleId'
>
type Brief = { goal: string; doneCriteria: string; brief?: string | null | undefined }

// Take consecutive completed attempts before checking their codes. Declined or
// unstarted requests and other roles cannot clear a writer's conflict.
function recentWriterAttempts(db: DbHandle, scope: WriterScope) {
  return db.all<Brief & { outcomeCode: string | null }>(sql`
    SELECT outcome_code AS outcomeCode, goal, done_criteria AS doneCriteria,
      CASE WHEN outcome_code='brief_conflict' THEN brief END AS brief
    FROM role_delegations INDEXED BY role_delegations_session_root_ordinal_idx
    WHERE session_id=${scope.sessionId} AND root_user_message_id=${scope.rootUserMessageId}
      AND target_role_id=${scope.targetRoleId} AND capability='write' AND status='completed'
    ORDER BY turn_sequence_ordinal DESC LIMIT 2`)
}

const normalizeBriefField = (value?: string | null) =>
  (value ?? '').normalize('NFC').trim().replaceAll(/\s+/gu, ' ')

export function writerConflictRejection(db: DbHandle, scope: WriterScope, proposed: Brief) {
  const [last, previous] = recentWriterAttempts(db, scope)
  if (last?.outcomeCode !== 'brief_conflict') return undefined
  const stop = previous?.outcomeCode === 'brief_conflict'
  if (
    !stop &&
    (['goal', 'doneCriteria', 'brief'] as const).some(
      (key) => normalizeBriefField(last[key]) !== normalizeBriefField(proposed[key]),
    )
  )
    return undefined
  return {
    ok: false,
    code: 'duplicate_brief_conflict',
    message: stop
      ? 'This role reported two consecutive conflicts with user requirements.'
      : 'The unchanged brief still conflicts with user requirements.',
    nextStep: stop
      ? 'Stop automatic delegation and ask the user to resolve the conflict.'
      : 'Revise the conflicting requirements in goal, doneCriteria or brief, or ask the user.',
  } as const
}

export function briefConflictOutcome(
  db: DbHandle,
  scope: WriterScope,
  runId: string,
  writeUsed: number,
): DelegationOutcome {
  const [, previous] = recentWriterAttempts(db, scope)
  const recorded = db.get<{
    count: number
  }>(sql`SELECT file_count AS count FROM workspace_change_sets
    WHERE run_id=${runId} AND session_id=${scope.sessionId} AND file_count>0`)
  const unchanged =
    !recorded &&
    db.get(sql`SELECT 1 FROM agent_event_journal
    WHERE run_id=${runId} AND session_id=${scope.sessionId} AND event_type='workspace.unchanged' LIMIT 1`)
  return {
    kind: 'blocked',
    writeUsed,
    conflictCount: previous?.outcomeCode === 'brief_conflict' ? 2 : 1,
    workspaceEvidence: recorded ? 'recorded' : unchanged ? 'none' : 'unavailable',
    changedFileCount: recorded?.count ?? (unchanged ? 0 : null),
  }
}

const MAX_STORED_DISPLAY_PATHS = 32
// Each delegation runs at most 2 executions (initial + 1 clarification round), and each Git
// snapshot holds <= 512 entries (<= 1,024 diff hashes per run), so 2,048 preserves exact union
// cardinality across both executions with zero truncation loss while staying tightly bounded.
const MAX_STORED_PATH_HASHES = 2_048

export interface StoredRepoModifiedEvidence {
  readonly paths: string[]
  readonly hashes: string[]
  readonly count: number
}

function hashPathIdentity(rawPath: string): string {
  return createHash('sha256').update(Buffer.from(rawPath, 'utf8')).digest('hex').slice(0, 16)
}

export function parseJsonStringArray(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : []
  } catch {
    return []
  }
}

export function parseWriteApprovalGrants(raw: string): WriteApprovalGrant[] {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const grants: WriteApprovalGrant[] = []
    for (const item of parsed) {
      const checked = writeApprovalGrantSchema.safeParse(item)
      if (checked.success) grants.push(checked.data)
    }
    return grants
  } catch {
    return []
  }
}

export function parseStoredClarification(
  raw: string | null | undefined,
): DelegationClarification | undefined {
  if (!raw) return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    const checked = delegationClarificationSchema.safeParse(parsed)
    return checked.success ? checked.data : undefined
  } catch {
    return undefined
  }
}

export function parseStoredRepoModifiedEvidence(
  raw: string | null | undefined,
): StoredRepoModifiedEvidence {
  if (!raw) return { paths: [], hashes: [], count: 0 }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (Array.isArray(parsed)) {
      const paths = parsed.filter(
        (item): item is string => typeof item === 'string' && item.length > 0,
      )
      const hashes = [...new Set(paths.map(hashPathIdentity))].toSorted()
      return { paths, hashes, count: Math.max(paths.length, hashes.length) }
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const rawPaths = Reflect.get(parsed, 'paths')
      const rawHashes = Reflect.get(parsed, 'hashes')
      const rawCount = Reflect.get(parsed, 'count')
      const paths = Array.isArray(rawPaths)
        ? rawPaths.filter((item): item is string => typeof item === 'string' && item.length > 0)
        : []
      const hashes = Array.isArray(rawHashes)
        ? rawHashes.filter((item): item is string => typeof item === 'string' && item.length > 0)
        : [...new Set(paths.map(hashPathIdentity))].toSorted()
      const count =
        typeof rawCount === 'number' &&
        Number.isInteger(rawCount) &&
        rawCount >= Math.max(paths.length, hashes.length)
          ? rawCount
          : Math.max(paths.length, hashes.length)
      return { paths, hashes, count }
    }
    return { paths: [], hashes: [], count: 0 }
  } catch {
    return { paths: [], hashes: [], count: 0 }
  }
}

export function mergeStoredRepoModifiedEvidence(
  existingRaw: string | null | undefined,
  incomingPaths: readonly string[],
  incomingTotalCount?: number,
  incomingPathHashes?: readonly string[],
): { readonly json: string; readonly evidence: StoredRepoModifiedEvidence } | undefined {
  // Preserve exact raw paths (never trim/truncate before hashing!) so leading/trailing spaces
  // and paths sharing >120-char prefixes maintain distinct identities across attempts.
  const validIncomingPaths = incomingPaths.filter((entry) => entry.length > 0)
  const validIncomingHashes = (
    incomingPathHashes && incomingPathHashes.length > 0
      ? incomingPathHashes.filter((h) => h.length > 0)
      : validIncomingPaths.map(hashPathIdentity)
  ).slice(0, MAX_STORED_PATH_HASHES)
  const incomingCount = Math.max(validIncomingHashes.length, incomingTotalCount ?? 0)
  if (validIncomingPaths.length === 0 && incomingCount === 0) return undefined

  const prior = parseStoredRepoModifiedEvidence(existingRaw)
  const mergedHashes = [...new Set([...prior.hashes, ...validIncomingHashes])]
    .toSorted()
    .slice(0, MAX_STORED_PATH_HASHES)
  const displayIncoming = validIncomingPaths.map((entry) =>
    entry.slice(0, MAX_DELEGATION_REPO_MODIFIED_PATH_CHARS),
  )
  const mergedDisplayPaths = [...new Set([...prior.paths, ...displayIncoming])]
    .toSorted()
    .slice(0, MAX_STORED_DISPLAY_PATHS)
  const count = Math.max(mergedHashes.length, mergedDisplayPaths.length, prior.count, incomingCount)
  const evidence: StoredRepoModifiedEvidence = {
    paths: mergedDisplayPaths,
    hashes: mergedHashes,
    count,
  }
  const json = JSON.stringify({
    v: 2,
    paths: evidence.paths,
    hashes: evidence.hashes,
    count: evidence.count,
  })
  return { json, evidence }
}

/**
 * Shared atomic transaction helper for merging Layer-3 read-only workspace modification evidence
 * onto an already-started delegation (whether still running or already cancelled by Stop) without
 * mutating delegation status, breaker state, or Lead resumption authority.
 */
export function mergeDelegationRepoModifiedPathsTx(
  transaction: DbHandle,
  delegationId: string,
  incomingPaths: readonly string[],
  incomingTotalCount?: number,
  expectedSpecialistRunId?: string,
  incomingPathHashes?: readonly string[],
): { readonly updated: boolean; readonly sessionId?: string | undefined } {
  const existing = transaction
    .select({
      sessionId: roleDelegations.sessionId,
      specialistRunId: roleDelegations.specialistRunId,
      repoModifiedPathsJson: roleDelegations.repoModifiedPathsJson,
    })
    .from(roleDelegations)
    .where(eq(roleDelegations.id, delegationId))
    .get()
  if (!existing || !existing.specialistRunId) return { updated: false }
  if (expectedSpecialistRunId && existing.specialistRunId !== expectedSpecialistRunId) {
    return { updated: false }
  }
  const merged = mergeStoredRepoModifiedEvidence(
    existing.repoModifiedPathsJson,
    incomingPaths,
    incomingTotalCount,
    incomingPathHashes,
  )
  if (!merged || existing.repoModifiedPathsJson === merged.json) {
    return { updated: false }
  }
  transaction
    .update(roleDelegations)
    .set({ repoModifiedPathsJson: merged.json, updatedAt: new Date().toISOString() })
    .where(eq(roleDelegations.id, delegationId))
    .run()
  return { updated: true, sessionId: existing.sessionId }
}

/**
 * Shared user-turn supersession check covering an entire Lead resumption chain under
 * `rootUserMessageId`. Mid-turn Steer messages absorbed by ANY run sharing `user_message_id =
 * rootUserMessageId` belong to the same logical turn and never supersede later delegations; only
 * an independent newer user message supersedes the turn.
 */

export function recordDelegationRepoModifiedPaths(
  host: ConversationRepositoryHost,
  delegationId: string,
  repoModifiedPaths: readonly string[],
  repoModifiedTotalCount?: number,
  expectedSpecialistRunId?: string,
  repoModifiedPathHashes?: readonly string[],
): { readonly updated: boolean; readonly patch?: ConversationPatch | undefined } {
  const merged = host.database.transaction((transaction) =>
    mergeDelegationRepoModifiedPathsTx(
      transaction,
      delegationId,
      repoModifiedPaths,
      repoModifiedTotalCount,
      expectedSpecialistRunId,
      repoModifiedPathHashes,
    ),
  )
  if (!merged.updated || !merged.sessionId) return { updated: false }
  return { updated: true, patch: host.metadataPatch(merged.sessionId) }
}

/**
 * Records a durable Layer-3 audit fact when a direct (non-delegated) non-frozen read-only Run
 * modifies tracked or untracked files in a Git repository.
 */
function appendDirectReadOnlyWorkspaceModifiedTx(
  transaction: DbHandle,
  input: {
    readonly sessionId: string
    readonly runId: string
    readonly paths: readonly string[]
    readonly totalCount: number
    readonly createdAt?: string | undefined
  },
): boolean {
  if (input.totalCount <= 0 && input.paths.length === 0) return false
  const runRow = transaction
    .select({ id: agentRuns.id })
    .from(agentRuns)
    .where(and(eq(agentRuns.id, input.runId), eq(agentRuns.sessionId, input.sessionId)))
    .get()
  if (!runRow) return false
  const existing = transaction
    .select({ sequence: agentEventJournal.sequence })
    .from(agentEventJournal)
    .where(
      and(
        eq(agentEventJournal.runId, input.runId),
        eq(agentEventJournal.eventType, 'run.readonly_workspace_modified'),
      ),
    )
    .limit(1)
    .get()
  if (existing) return false
  const boundedPaths = input.paths
    .slice(0, MAX_STORED_DISPLAY_PATHS)
    .map((entry) => entry.slice(0, MAX_DELEGATION_REPO_MODIFIED_PATH_CHARS))
  appendAgentEvent(transaction, {
    sessionId: input.sessionId,
    runId: input.runId,
    eventType: 'run.readonly_workspace_modified',
    payload: JSON.stringify({
      paths: boundedPaths,
      totalCount: Math.max(input.totalCount, boundedPaths.length),
    }),
    createdAt: input.createdAt ?? new Date().toISOString(),
  })
  return true
}

export function recordDirectReadOnlyWorkspaceModified(
  host: ConversationRepositoryHost,
  input: {
    readonly sessionId: string
    readonly runId: string
    readonly paths: readonly string[]
    readonly totalCount: number
  },
): ConversationPatch | undefined {
  if (input.totalCount <= 0 && input.paths.length === 0) return undefined
  const recorded = host.database.transaction((transaction) =>
    appendDirectReadOnlyWorkspaceModifiedTx(transaction, input),
  )
  return recorded ? host.metadataPatch(input.sessionId) : undefined
}

/**
 * Records a durable Layer-3 audit fact when read-only Git dirty verification could not be
 * completed (e.g. >512 dirty entries exceeding snapshot budget or invalid/redirected worktree
 * root), so `audit_unavailable` is strictly distinguishable from `checked_clean`.
 */
export function recordReadOnlyGitAuditUnavailable(
  host: ConversationRepositoryHost,
  input: {
    readonly sessionId: string
    readonly runId: string
    readonly reason: string
    readonly stage: 'baseline' | 'final'
    readonly delegationId?: string | undefined
  },
): ConversationPatch | undefined {
  const safeReason = input.reason.trim().slice(0, 120) || 'snapshot_unavailable'
  const recorded = host.database.transaction((transaction) => {
    const runRow = transaction
      .select({ id: agentRuns.id })
      .from(agentRuns)
      .where(and(eq(agentRuns.id, input.runId), eq(agentRuns.sessionId, input.sessionId)))
      .get()
    if (!runRow) return false
    const existing = transaction
      .select({ sequence: agentEventJournal.sequence })
      .from(agentEventJournal)
      .where(
        and(
          eq(agentEventJournal.runId, input.runId),
          eq(agentEventJournal.eventType, 'run.readonly_audit_unavailable'),
        ),
      )
      .limit(1)
      .get()
    if (existing) return false
    appendAgentEvent(transaction, {
      sessionId: input.sessionId,
      runId: input.runId,
      eventType: 'run.readonly_audit_unavailable',
      payload: JSON.stringify({
        reason: safeReason,
        stage: input.stage,
        ...(input.delegationId ? { delegationId: input.delegationId } : {}),
      }),
      createdAt: new Date().toISOString(),
    })
    return true
  })
  return recorded ? host.metadataPatch(input.sessionId) : undefined
}

export type PersistedReadOnlyGitAuditResult =
  | { readonly status: 'clean' }
  | {
      readonly status: 'modified'
      readonly paths: string[]
      readonly pathHashes: string[]
      readonly totalCount: number
      readonly auditGapReason?: string | undefined
    }
  | {
      readonly status: 'unavailable'
      readonly reason: string
      readonly stage: 'baseline' | 'final'
    }

/**
 * Persists a durable pre-dispatch marker indicating that this Git read-only Run requires
 * Layer-3 Git audit evidence before it can be classified as `verified`.
 */
export function recordReadOnlyGitAuditRequired(
  host: ConversationRepositoryHost,
  input: {
    readonly sessionId: string
    readonly runId: string
    readonly delegationId?: string | undefined
  },
): void {
  host.database.transaction((transaction) => {
    const runRow = transaction
      .select({ id: agentRuns.id })
      .from(agentRuns)
      .where(and(eq(agentRuns.id, input.runId), eq(agentRuns.sessionId, input.sessionId)))
      .get()
    if (!runRow) return
    const existing = transaction
      .select({ sequence: agentEventJournal.sequence })
      .from(agentEventJournal)
      .where(
        and(
          eq(agentEventJournal.runId, input.runId),
          eq(agentEventJournal.eventType, 'run.readonly_audit_required'),
        ),
      )
      .limit(1)
      .get()
    if (existing) return
    appendAgentEvent(transaction, {
      sessionId: input.sessionId,
      runId: input.runId,
      eventType: 'run.readonly_audit_required',
      payload: JSON.stringify(input.delegationId ? { delegationId: input.delegationId } : {}),
      createdAt: new Date().toISOString(),
    })
  })
}

/**
 * Idempotently persists the bounded terminal Layer-3 Git audit outcome for a run so normal
 * settlement, workspace-recording failure, and cold-start replay all observe the exact same fact.
 */
export function recordReadOnlyGitAuditResult(
  host: ConversationRepositoryHost,
  input: {
    readonly sessionId: string
    readonly runId: string
    readonly outcome: PersistedReadOnlyGitAuditResult
    readonly delegationId?: string | undefined
  },
): ConversationPatch | undefined {
  const needsClientPatch = host.database.transaction((transaction) => {
    const runRow = transaction
      .select({ id: agentRuns.id, delegationId: agentRuns.delegationId })
      .from(agentRuns)
      .where(and(eq(agentRuns.id, input.runId), eq(agentRuns.sessionId, input.sessionId)))
      .get()
    if (!runRow) return false
    const effectiveDelegationId = input.delegationId ?? runRow.delegationId ?? undefined
    const existing = transaction
      .select({ sequence: agentEventJournal.sequence, payload: agentEventJournal.payload })
      .from(agentEventJournal)
      .where(
        and(
          eq(agentEventJournal.runId, input.runId),
          eq(agentEventJournal.eventType, 'run.readonly_audit_result'),
        ),
      )
      .limit(1)
      .get()
    if (existing) {
      // First committed result is authoritative, but idempotently repair any missing modified
      // projection (delegated row OR direct `run.readonly_workspace_modified` event) on replay.
      try {
        const parsed: unknown = JSON.parse(existing.payload)
        if (parsed && typeof parsed === 'object' && Reflect.get(parsed, 'status') === 'modified') {
          const rawPaths = Reflect.get(parsed, 'paths')
          const rawHashes = Reflect.get(parsed, 'pathHashes')
          const rawTotal = Reflect.get(parsed, 'totalCount')
          const paths = Array.isArray(rawPaths)
            ? rawPaths.filter((x): x is string => typeof x === 'string')
            : []
          const pathHashes = Array.isArray(rawHashes)
            ? rawHashes.filter((x): x is string => typeof x === 'string')
            : []
          const totalCount =
            typeof rawTotal === 'number' && Number.isFinite(rawTotal)
              ? Math.max(Math.trunc(rawTotal), paths.length, pathHashes.length)
              : Math.max(paths.length, pathHashes.length)
          if (effectiveDelegationId) {
            const repaired = mergeDelegationRepoModifiedPathsTx(
              transaction,
              effectiveDelegationId,
              paths,
              totalCount,
              input.runId,
              pathHashes,
            )
            return repaired.updated
          }
          return appendDirectReadOnlyWorkspaceModifiedTx(transaction, {
            sessionId: input.sessionId,
            runId: input.runId,
            paths,
            totalCount,
          })
        }
      } catch {
        return false
      }
      return false
    }
    const now = new Date().toISOString()
    if (input.outcome.status === 'modified') {
      const boundedPaths = input.outcome.paths
        .slice(0, MAX_STORED_DISPLAY_PATHS)
        .map((entry) => entry.slice(0, MAX_DELEGATION_REPO_MODIFIED_PATH_CHARS))
      const boundedHashes = input.outcome.pathHashes.slice(0, MAX_STORED_PATH_HASHES)
      const totalCount = Math.max(
        input.outcome.totalCount,
        boundedPaths.length,
        boundedHashes.length,
      )
      const safeGapReason = input.outcome.auditGapReason?.trim().slice(0, 120) || undefined
      appendAgentEvent(transaction, {
        sessionId: input.sessionId,
        runId: input.runId,
        eventType: 'run.readonly_audit_result',
        payload: JSON.stringify({
          status: 'modified',
          paths: boundedPaths,
          pathHashes: boundedHashes,
          totalCount,
          ...(safeGapReason ? { auditGapReason: safeGapReason } : {}),
          ...(effectiveDelegationId ? { delegationId: effectiveDelegationId } : {}),
        }),
        createdAt: now,
      })
      if (effectiveDelegationId) {
        const merged = mergeDelegationRepoModifiedPathsTx(
          transaction,
          effectiveDelegationId,
          boundedPaths,
          totalCount,
          input.runId,
          boundedHashes,
        )
        return merged.updated
      }
      return appendDirectReadOnlyWorkspaceModifiedTx(transaction, {
        sessionId: input.sessionId,
        runId: input.runId,
        paths: boundedPaths,
        totalCount,
        createdAt: now,
      })
    }
    if (input.outcome.status === 'unavailable') {
      const safeReason = input.outcome.reason.trim().slice(0, 120) || 'snapshot_unavailable'
      appendAgentEvent(transaction, {
        sessionId: input.sessionId,
        runId: input.runId,
        eventType: 'run.readonly_audit_result',
        payload: JSON.stringify({
          status: 'unavailable',
          reason: safeReason,
          stage: input.outcome.stage,
          ...(effectiveDelegationId ? { delegationId: effectiveDelegationId } : {}),
        }),
        createdAt: now,
      })
    } else {
      appendAgentEvent(transaction, {
        sessionId: input.sessionId,
        runId: input.runId,
        eventType: 'run.readonly_audit_result',
        payload: JSON.stringify({
          status: 'clean',
          ...(effectiveDelegationId ? { delegationId: effectiveDelegationId } : {}),
        }),
        createdAt: now,
      })
    }
    // Journal-only `clean` and `unavailable` results do not change any subscribed Renderer
    // projection; skip allocating an observation sequence / metadataPatch to avoid sequence gaps.
    return false
  })
  return needsClientPatch ? host.metadataPatch(input.sessionId) : undefined
}

/**
 * Cold-start companion for Layer-3 read-only Git audits:
 * 1. Finalizes any terminated Run (direct Lead/role OR delegated) that recorded
 *    `run.readonly_audit_required` without a terminal `run.readonly_audit_result` so audit gaps
 *    never remain open indefinitely after process restart.
 * 2. Backfills delegation `repo_modified_paths_json` and direct `run.readonly_workspace_modified`
 *    events from any committed `modified` audit event whose projection write did not finish
 *    (including already-cancelled delegations, without altering status or resumption authority).
 */
export function recoverInterruptedReadOnlyGitAudits(host: ConversationRepositoryHost): void {
  let afterRequiredRunId = ''
  while (true) {
    const incompleteRequired = host.database.all<{
      runId: string
      sessionId: string
      delegationId: string | null
    }>(sql`
      SELECT DISTINCT
        r.id AS runId,
        r.session_id AS sessionId,
        r.delegation_id AS delegationId
      FROM agent_event_journal req
      INNER JOIN agent_runs r ON r.id = req.run_id
      WHERE req.event_type = 'run.readonly_audit_required'
        AND r.status IN ('completed', 'failed', 'interrupted')
        AND r.id > ${afterRequiredRunId}
        AND NOT EXISTS (
          SELECT 1 FROM agent_event_journal res
          WHERE res.run_id = r.id
            AND res.event_type = 'run.readonly_audit_result'
        )
      ORDER BY r.id ASC
      LIMIT 512
    `)
    if (incompleteRequired.length === 0) break
    for (const row of incompleteRequired) {
      afterRequiredRunId = row.runId
      const prior = readPersistedRunAuditEvidence(host, row.runId)
      const outcome: PersistedReadOnlyGitAuditResult =
        prior.gitAuditResult?.status === 'modified'
          ? prior.gitAuditResult
          : prior.gitAuditResult?.status === 'unavailable'
            ? prior.gitAuditResult
            : {
                status: 'unavailable',
                reason: 'audit_interrupted_before_completion',
                stage: 'final',
              }
      recordReadOnlyGitAuditResult(host, {
        sessionId: row.sessionId,
        runId: row.runId,
        outcome,
        ...(row.delegationId ? { delegationId: row.delegationId } : {}),
      })
    }
    if (incompleteRequired.length < 512) break
  }

  let afterDelegatedSeq = 0
  while (true) {
    const unprojectedModified = host.database.all<{
      sequence: number
      runId: string
      sessionId: string
      delegationId: string
      payload: string
    }>(sql`
      SELECT
        ev.sequence AS sequence,
        ev.run_id AS runId,
        ev.session_id AS sessionId,
        d.id AS delegationId,
        ev.payload AS payload
      FROM agent_event_journal ev
      INNER JOIN role_delegations d ON d.specialist_run_id = ev.run_id
      WHERE ev.event_type = 'run.readonly_audit_result'
        AND ev.sequence > ${afterDelegatedSeq}
        AND json_extract(ev.payload, '$.status') = 'modified'
        AND d.repo_modified_paths_json IS NULL
      ORDER BY ev.sequence ASC
      LIMIT 256
    `)
    if (unprojectedModified.length === 0) break
    for (const row of unprojectedModified) {
      afterDelegatedSeq = row.sequence
      try {
        const parsed: unknown = JSON.parse(row.payload)
        if (!parsed || typeof parsed !== 'object') continue
        const rawPaths = Reflect.get(parsed, 'paths')
        const rawHashes = Reflect.get(parsed, 'pathHashes')
        const rawTotal = Reflect.get(parsed, 'totalCount')
        const paths = Array.isArray(rawPaths)
          ? rawPaths.filter((x): x is string => typeof x === 'string')
          : []
        const pathHashes = Array.isArray(rawHashes)
          ? rawHashes.filter((x): x is string => typeof x === 'string')
          : []
        const totalCount =
          typeof rawTotal === 'number' && Number.isFinite(rawTotal)
            ? Math.max(Math.trunc(rawTotal), paths.length, pathHashes.length)
            : Math.max(paths.length, pathHashes.length)
        host.database.transaction((transaction) => {
          mergeDelegationRepoModifiedPathsTx(
            transaction,
            row.delegationId,
            paths,
            totalCount,
            row.runId,
            pathHashes,
          )
        })
      } catch {
        /* Ignore malformed historical payload. */
      }
    }
    if (unprojectedModified.length < 256) break
  }

  let afterDirectSeq = 0
  while (true) {
    const unprojectedDirect = host.database.all<{
      sequence: number
      runId: string
      sessionId: string
      payload: string
    }>(sql`
      SELECT
        ev.sequence AS sequence,
        ev.run_id AS runId,
        ev.session_id AS sessionId,
        ev.payload AS payload
      FROM agent_event_journal ev
      INNER JOIN agent_runs r ON r.id = ev.run_id
      WHERE ev.event_type = 'run.readonly_audit_result'
        AND ev.sequence > ${afterDirectSeq}
        AND r.delegation_id IS NULL
        AND json_extract(ev.payload, '$.status') = 'modified'
        AND NOT EXISTS (
          SELECT 1 FROM agent_event_journal wm
          WHERE wm.run_id = ev.run_id
            AND wm.event_type = 'run.readonly_workspace_modified'
        )
      ORDER BY ev.sequence ASC
      LIMIT 256
    `)
    if (unprojectedDirect.length === 0) break
    for (const row of unprojectedDirect) {
      afterDirectSeq = row.sequence
      try {
        const parsed: unknown = JSON.parse(row.payload)
        if (!parsed || typeof parsed !== 'object') continue
        const rawPaths = Reflect.get(parsed, 'paths')
        const rawTotal = Reflect.get(parsed, 'totalCount')
        const paths = Array.isArray(rawPaths)
          ? rawPaths.filter((x): x is string => typeof x === 'string')
          : []
        const totalCount =
          typeof rawTotal === 'number' && Number.isFinite(rawTotal)
            ? Math.max(Math.trunc(rawTotal), paths.length)
            : paths.length
        host.database.transaction((transaction) => {
          appendDirectReadOnlyWorkspaceModifiedTx(transaction, {
            sessionId: row.sessionId,
            runId: row.runId,
            paths,
            totalCount,
          })
        })
      } catch {
        /* Ignore malformed historical payload. */
      }
    }
    if (unprojectedDirect.length < 256) break
  }
}

export interface PersistedRunAuditEvidence {
  readonly permissionDeniedCount: number
  readonly workspaceChangedDuringReview?: true
  readonly gitAuditRequired: boolean
  readonly gitAuditResult?: PersistedReadOnlyGitAuditResult | undefined
  readonly hasAuditGap?: boolean | undefined
}

/**
 * Reconstructs durable classification evidence (persisted approval denials and Layer-3 Git audit
 * status) directly from `agent_event_journal`. When `delegationId` is supplied, aggregates across
 * EVERY specialist Run executed for that delegation (including pre-clarification attempts) so a
 * later clean re-run can never mask an earlier audit gap or workspace modification.
 */
export function readPersistedRunAuditEvidence(
  host: ConversationRepositoryHost,
  runId: string,
  delegationId?: string,
): PersistedRunAuditEvidence {
  const runIds = new Set<string>([runId])
  if (delegationId) {
    const specialistRuns = host.database
      .select({ id: agentRuns.id })
      .from(agentRuns)
      .where(
        and(
          eq(agentRuns.delegationId, delegationId),
          sql`coalesce(${agentRuns.roleId}, '') <> ${LEAD_ROLE_ID}`,
        ),
      )
      .all()
    for (const item of specialistRuns) {
      runIds.add(item.id)
    }
  }
  const targetRunIds = [...runIds]
  const runIdListSql = sql.join(
    targetRunIds.map((id) => sql`${id}`),
    sql`, `,
  )
  const deniedRow = host.database.get<{ count: number }>(sql`
    SELECT COUNT(*) AS count FROM agent_event_journal ev
    WHERE ev.run_id IN (${runIdListSql})
      AND ev.event_type = 'native.permission_decided'
      AND coalesce(json_extract(ev.payload, '$.decision.source'), 'user') = 'user'
      AND json_extract(ev.payload, '$.decision.decision') IN ('deny', 'decline', 'cancel')
      AND (
        json_extract(ev.payload, '$.decision.interactionKind') = 'approval'
        OR (
          json_extract(ev.payload, '$.decision.interactionKind') IS NULL
          AND (
            json_extract(ev.payload, '$.decision.actionKind') IS NOT NULL
            OR json_extract(ev.payload, '$.decision.decision') = 'deny'
            OR NOT EXISTS (
              SELECT 1 FROM agent_event_journal req, json_each(req.payload, '$.requests') r
              WHERE req.run_id = ev.run_id
                AND req.event_type = 'native.permission_requested'
                AND json_extract(r.value, '$.id') = json_extract(ev.payload, '$.decision.permissionId')
                AND coalesce(json_extract(r.value, '$.kind'), 'approval') <> 'approval'
            )
          )
        )
      )
  `)
  const auditEvents = host.database
    .select({
      runId: agentEventJournal.runId,
      eventType: agentEventJournal.eventType,
      payload: agentEventJournal.payload,
    })
    .from(agentEventJournal)
    .where(
      and(
        inArray(agentEventJournal.runId, targetRunIds),
        inArray(agentEventJournal.eventType, [
          'delegation.specialist_started',
          'run.readonly_audit_required',
          'run.readonly_audit_result',
          'run.readonly_audit_unavailable',
          'run.readonly_workspace_modified',
        ]),
      ),
    )
    .orderBy(asc(agentEventJournal.sequence))
    .all()

  interface PerRunAuditState {
    required: boolean
    result?: PersistedReadOnlyGitAuditResult
    fallbackUnavailable?: Extract<PersistedReadOnlyGitAuditResult, { status: 'unavailable' }>
    fallbackModified?: Extract<PersistedReadOnlyGitAuditResult, { status: 'modified' }>
  }
  const perRun = new Map<string, PerRunAuditState>()
  const ensureRun = (id: string): PerRunAuditState => {
    let state = perRun.get(id)
    if (!state) {
      state = { required: false }
      perRun.set(id, state)
    }
    return state
  }

  let workspaceChangedDuringReview = false
  for (const row of auditEvents) {
    if (!row.runId) continue
    const state = ensureRun(row.runId)
    if (row.eventType === 'run.readonly_audit_required') {
      state.required = true
      continue
    }
    try {
      const parsed: unknown = JSON.parse(row.payload)
      if (!parsed || typeof parsed !== 'object') continue
      if (
        Reflect.get(parsed, 'workspaceChangedDuringReview') === true ||
        Reflect.get(parsed, 'reason') === 'concurrent_write_overlap' ||
        Reflect.get(parsed, 'auditGapReason') === 'concurrent_write_overlap'
      ) {
        workspaceChangedDuringReview = true
      }
      if (row.eventType === 'run.readonly_audit_result') {
        const status = Reflect.get(parsed, 'status')
        if (status === 'clean') {
          state.result = { status: 'clean' }
        } else if (status === 'unavailable') {
          const reason =
            typeof Reflect.get(parsed, 'reason') === 'string'
              ? String(Reflect.get(parsed, 'reason'))
              : 'snapshot_unavailable'
          const stage = Reflect.get(parsed, 'stage') === 'baseline' ? 'baseline' : 'final'
          state.result = { status: 'unavailable', reason, stage }
        } else if (status === 'modified') {
          const rawPaths = Reflect.get(parsed, 'paths')
          const rawHashes = Reflect.get(parsed, 'pathHashes')
          const rawTotal = Reflect.get(parsed, 'totalCount')
          const paths = Array.isArray(rawPaths)
            ? rawPaths.filter((x): x is string => typeof x === 'string')
            : []
          const pathHashes = Array.isArray(rawHashes)
            ? rawHashes.filter((x): x is string => typeof x === 'string')
            : []
          const totalCount =
            typeof rawTotal === 'number' && Number.isFinite(rawTotal)
              ? Math.max(Math.trunc(rawTotal), paths.length, pathHashes.length)
              : Math.max(paths.length, pathHashes.length)
          const rawGapReason = Reflect.get(parsed, 'auditGapReason')
          const auditGapReason =
            typeof rawGapReason === 'string' && rawGapReason.trim().length > 0
              ? rawGapReason.trim()
              : undefined
          state.result = {
            status: 'modified',
            paths,
            pathHashes,
            totalCount,
            ...(auditGapReason ? { auditGapReason } : {}),
          }
        }
      } else if (row.eventType === 'run.readonly_audit_unavailable') {
        const reason =
          typeof Reflect.get(parsed, 'reason') === 'string'
            ? String(Reflect.get(parsed, 'reason'))
            : 'snapshot_unavailable'
        const stage = Reflect.get(parsed, 'stage') === 'baseline' ? 'baseline' : 'final'
        state.fallbackUnavailable = { status: 'unavailable', reason, stage }
      } else if (row.eventType === 'run.readonly_workspace_modified') {
        const rawPaths = Reflect.get(parsed, 'paths')
        const rawTotal = Reflect.get(parsed, 'totalCount')
        const paths = Array.isArray(rawPaths)
          ? rawPaths.filter((x): x is string => typeof x === 'string')
          : []
        const totalCount =
          typeof rawTotal === 'number' && Number.isFinite(rawTotal)
            ? Math.max(Math.trunc(rawTotal), paths.length)
            : paths.length
        state.fallbackModified = { status: 'modified', paths, pathHashes: [], totalCount }
      }
    } catch {
      /* Ignore malformed historical audit payload and fall back safely. */
    }
  }

  let gitAuditRequired = false
  let hasAuditGap = false
  let anyClean = false
  let firstUnavailable:
    | Extract<PersistedReadOnlyGitAuditResult, { status: 'unavailable' }>
    | undefined
  let firstAuditGapReason: string | undefined
  let mergedModifiedJson: string | undefined
  for (const state of perRun.values()) {
    if (state.required) gitAuditRequired = true
    const effective = state.result ?? state.fallbackModified ?? state.fallbackUnavailable
    if (!effective) {
      if (state.required) hasAuditGap = true
      continue
    }
    if (effective.status === 'modified') {
      if (effective.auditGapReason) {
        hasAuditGap = true
        if (!firstAuditGapReason) firstAuditGapReason = effective.auditGapReason
      }
      const merged = mergeStoredRepoModifiedEvidence(
        mergedModifiedJson,
        effective.paths,
        effective.totalCount,
        effective.pathHashes,
      )
      if (merged) mergedModifiedJson = merged.json
    } else if (effective.status === 'unavailable') {
      hasAuditGap = true
      if (!firstUnavailable) firstUnavailable = effective
      if (!firstAuditGapReason) firstAuditGapReason = effective.reason
    } else if (effective.status === 'clean') {
      anyClean = true
    }
  }

  let gitAuditResult: PersistedReadOnlyGitAuditResult | undefined
  if (mergedModifiedJson) {
    const parsed = parseStoredRepoModifiedEvidence(mergedModifiedJson)
    gitAuditResult = {
      status: 'modified',
      paths: parsed.paths,
      pathHashes: parsed.hashes,
      totalCount: parsed.count,
      ...(firstAuditGapReason ? { auditGapReason: firstAuditGapReason } : {}),
    }
  } else if (firstUnavailable) {
    gitAuditResult = firstUnavailable
  } else if (anyClean && !hasAuditGap) {
    gitAuditResult = { status: 'clean' }
  }

  return {
    permissionDeniedCount: Math.max(0, deniedRow?.count ?? 0),
    gitAuditRequired,
    gitAuditResult,
    ...(workspaceChangedDuringReview ? { workspaceChangedDuringReview: true as const } : {}),
    ...(hasAuditGap ? { hasAuditGap: true } : {}),
  }
}
