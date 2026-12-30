import { and, asc, desc, eq, inArray, isNull, max, ne, or, sql } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'

import {
  canJoinFanout,
  fanoutParticipant,
  delegationClarificationSchema,
  LEAD_ROLE_ID,
  MAX_PARALLEL_READ_ONLY_FANOUT,
  type AgentRun,
  resolveRoleExecutionPolicy,
  type ConversationPatch,
  type DelegationClarification,
  type DelegationClarificationOption,
  type RoleDelegationSummary,
  type RuntimeAgentId,
} from '@pact/contracts'

import type { ConversationRepositoryHost } from './context.js'
import type { HandoffSourceRef } from './types.js'

import { appendAgentEvent } from '../agent-event-journal.js'
import { effectiveLeadPermissionMode } from '../effective-session-settings.js'
import { workspaceGenerationFor } from '../live-predicates.js'
import {
  agentEventJournal,
  agentRunActivities,
  agentRuns,
  conversationBodyInputs,
  conversationBodyParts,
  conversationMessages,
  roleDelegations,
  sessionRoles,
  sessions,
  sessionSettingsRevisions,
} from '../schema/index.js'
import { resolveDelegationRoleTx } from '../session-repository/session-role-queries.js'
import { assertSessionAvailable } from '../workspace-archive-repository.js'
import { collaboration } from './collaboration-document-queries.js'
import { saveCollaboration } from './collaboration-stage-queries.js'
import { clarificationApprovalJson } from './delegation-approval-prompt.js'
import { admitsDelegationBackground } from './delegation-background.js'
import { storedReceivedMetadata } from './helpers.js'
import {
  cancelStaleRoleDelegationTx,
  delegationSummaryColumns,
  ensureRootUserBatchGrantTx,
  findRestartPausedWorkflowTaskForDelegation,
  isLeadRunSupersededTx,
  mergeDelegationRepoModifiedPathsTx,
  mergeStoredRepoModifiedEvidence,
  supersedeUnstartedDelegationsForParentRun,
  toDelegationRecord,
  toDelegationSummary,
  type StoredRoleDelegationRecord,
} from './role-delegation-queries.js'
import {
  activeRunStatuses,
  HANDOFF_SOURCE_IDS_BYTES,
  HandoffTooLargeError,
  publicRunColumns,
  RunOperationConflictError,
} from './types.js'

export function priorSpecialistRunsQuery(
  sessionId: string,
  delegationId: string,
  currentSpecialistRunId: string | null | undefined,
) {
  return sql`SELECT id FROM agent_runs
    WHERE delegation_id IS NOT NULL
      AND delegation_id = ${delegationId}
      AND +session_id = ${sessionId}
      AND control_disposition <> 'abandoned'
      AND coalesce(role_id, 'lead') <> ${LEAD_ROLE_ID}
      ${currentSpecialistRunId ? sql`AND id <> ${currentSpecialistRunId}` : sql``}
    ORDER BY created_at ASC, rowid ASC
    LIMIT 4`
}

export function readPendingQuestion(
  host: ConversationRepositoryHost,
  sessionId: string,
  delegationId: string,
  options?: { readonly includeResolved?: boolean | undefined },
): {
  readonly scope: 'delegation-clarification'
  readonly sessionId: string
  readonly delegationId: string
  readonly clarification: DelegationClarification | null
  readonly priorSpecialistRunIds?: string[] | undefined
} {
  if (options?.includeResolved) {
    const row = host.database
      .select({
        status: roleDelegations.status,
        specialistRunId: roleDelegations.specialistRunId,
        raw: roleDelegations.clarificationJson,
      })
      .from(roleDelegations)
      .where(and(eq(roleDelegations.sessionId, sessionId), eq(roleDelegations.id, delegationId)))
      .get()
    const parsed = row?.raw ? parseDelegationClarification(row.raw) : undefined
    const isTerminalStatus =
      row?.status === 'cancelled' ||
      row?.status === 'completed' ||
      row?.status === 'declined' ||
      row?.status === 'failed'
    const clarification =
      parsed &&
      !(isTerminalStatus && (parsed.status === 'pending_lead' || parsed.status === 'pending_user'))
        ? parsed
        : null
    const priorSpecialistRunIds = clarification
      ? host.database
          .all<{ id: string }>(
            priorSpecialistRunsQuery(sessionId, delegationId, row?.specialistRunId),
          )
          .map((item) => item.id)
      : []
    return {
      scope: 'delegation-clarification' as const,
      sessionId,
      delegationId,
      clarification,
      ...(priorSpecialistRunIds.length > 0 ? { priorSpecialistRunIds } : {}),
    }
  }
  const row = host.database
    .select({ raw: roleDelegations.clarificationJson })
    .from(roleDelegations)
    .where(
      and(
        eq(roleDelegations.sessionId, sessionId),
        eq(roleDelegations.id, delegationId),
        eq(roleDelegations.status, 'awaiting_approval'),
        isNull(roleDelegations.resumeClaimedAt),
      ),
    )
    .get()
  const question = row?.raw ? parseDelegationClarification(row.raw) : undefined
  return {
    scope: 'delegation-clarification' as const,
    sessionId,
    delegationId,
    clarification: question?.status === 'pending_user' ? question : null,
  }
}

export function parseDelegationClarification(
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

export function listDelegationsForFanoutBatch(
  host: ConversationRepositoryHost,
  sessionId: string,
  fanoutBatchId: string,
): StoredRoleDelegationRecord[] {
  return host.database
    .select()
    .from(roleDelegations)
    .where(
      and(
        eq(roleDelegations.sessionId, sessionId),
        eq(roleDelegations.fanoutBatchId, fanoutBatchId),
      ),
    )
    .orderBy(asc(roleDelegations.turnSequenceOrdinal), asc(roleDelegations.id))
    .all()
    .map(toDelegationRecord)
}

export function listDelegationSummariesForFanoutBatch(
  host: ConversationRepositoryHost,
  sessionId: string,
  fanoutBatchId: string,
): RoleDelegationSummary[] {
  return host.database
    .select(delegationSummaryColumns)
    .from(roleDelegations)
    .where(
      and(
        eq(roleDelegations.sessionId, sessionId),
        eq(roleDelegations.fanoutBatchId, fanoutBatchId),
      ),
    )
    .orderBy(asc(roleDelegations.turnSequenceOrdinal), asc(roleDelegations.id))
    .all()
    .map(toDelegationSummary)
}

/**
 * Records a deadlock-free specialist clarification request (`pending_lead` or `pending_user`)
 * strictly after the specialist turn has ended and released its execution slot.
 */
export function recordDelegationClarification(
  host: ConversationRepositoryHost,
  input: {
    readonly delegationId: string
    readonly status: 'pending_lead' | 'pending_user'
    readonly question: string
    readonly options?: readonly DelegationClarificationOption[] | undefined
    readonly repoModifiedPaths?: readonly string[] | undefined
    readonly repoModifiedPathHashes?: readonly string[] | undefined
    readonly repoModifiedTotalCount?: number | undefined
    readonly expectedSpecialistRunId?: string | undefined
  },
):
  | {
      readonly delegation: StoredRoleDelegationRecord
      readonly patch: ConversationPatch
      readonly evidenceUpdated?: false | undefined
    }
  | {
      readonly delegation?: undefined
      readonly evidenceUpdated: true
      readonly patch: ConversationPatch
    }
  | undefined {
  const updated = host.database.transaction((transaction) => {
    const row = transaction
      .select()
      .from(roleDelegations)
      .where(eq(roleDelegations.id, input.delegationId))
      .get()
    if (!row) return undefined
    // Bind specialist-originated clarification strictly to the active specialistRunId so a stale
    // Run A callback can never overwrite `approved` or Run B after clarification is resolved.
    if (input.expectedSpecialistRunId && row.specialistRunId !== input.expectedSpecialistRunId) {
      return undefined
    }
    const now = new Date().toISOString()
    const existing = parseDelegationClarification(row.clarificationJson)
    // A duplicate specialist receipt may contribute late audit evidence, but
    // cannot overwrite an existing question or a decision.
    const evidenceOnly =
      row.status === 'cancelled' ||
      row.resumeClaimedAt !== null ||
      (input.expectedSpecialistRunId && existing && existing.status !== 'answered')
    if (
      !evidenceOnly &&
      (row.status !== 'running' ||
        row.capability !== 'read_only' ||
        (existing && (existing.status !== 'pending_lead' || input.status !== 'pending_user')))
    )
      return undefined
    const expired = !evidenceOnly && cancelSupersededClarificationTx(host, transaction, row)
    if (evidenceOnly || expired) {
      if (input.repoModifiedPaths?.length || input.repoModifiedPathHashes?.length) {
        const merged = mergeDelegationRepoModifiedPathsTx(
          transaction,
          row.id,
          input.repoModifiedPaths ?? [],
          input.repoModifiedTotalCount,
          input.expectedSpecialistRunId,
          input.repoModifiedPathHashes,
        )
        if (!expired && merged.updated && merged.sessionId)
          return { kind: 'evidence_only' as const, sessionId: merged.sessionId }
      }
      if (!expired) return undefined
      const cancelled = transaction
        .select()
        .from(roleDelegations)
        .where(eq(roleDelegations.id, row.id))
        .get()!
      return { kind: 'recorded' as const, row: cancelled }
    }
    let mergedModifiedPathsJson: string | undefined
    if (input.repoModifiedPaths?.length || input.repoModifiedPathHashes?.length) {
      mergedModifiedPathsJson = mergeStoredRepoModifiedEvidence(
        row.repoModifiedPathsJson,
        input.repoModifiedPaths ?? [],
        input.repoModifiedTotalCount,
        input.repoModifiedPathHashes,
      )?.json
    }
    const nextRow = parkQuestionTx(transaction, row, input, now, mergedModifiedPathsJson)
    if (!nextRow) return undefined
    return { kind: 'recorded' as const, row: nextRow }
  })
  if (!updated) return undefined
  if (updated.kind === 'evidence_only') {
    return {
      evidenceUpdated: true,
      patch: host.metadataPatch(updated.sessionId),
    }
  }
  return {
    delegation: toDelegationRecord(updated.row),
    patch: host.metadataPatch(updated.row.sessionId),
  }
}

function parkQuestionTx(
  transaction: ConversationRepositoryHost['database'],
  row: typeof roleDelegations.$inferSelect,
  input: Parameters<typeof recordDelegationClarification>[1],
  now: string,
  mergedModifiedPathsJson?: string,
) {
  const clarification: DelegationClarification = delegationClarificationSchema.parse({
    status: input.status,
    question: input.question.trim().slice(0, 400),
    ...(input.options?.length ? { options: input.options.slice(0, 4) } : {}),
  })
  const nextRow = transaction
    .update(roleDelegations)
    .set({
      approvalPromptJson: null,
      status: input.status === 'pending_user' ? 'awaiting_approval' : 'running',
      outcomeReason: null,
      ...(row.status === 'completed'
        ? {
            resumeClaimedAt: null,
            resumeFailedAt: null,
            resumeFailureReason: null,
            declineCode: null,
            declineReason: null,
            outcomeKind: null,
            outcomeCode: null,
            resultSummary: null,
          }
        : {}),
      clarificationJson: JSON.stringify(clarification),
      ...(mergedModifiedPathsJson !== undefined
        ? { repoModifiedPathsJson: mergedModifiedPathsJson }
        : {}),
      updatedAt: now,
    })
    .where(
      and(
        eq(roleDelegations.id, row.id),
        isNull(roleDelegations.resumeLeadRunId),
        ...(input.expectedSpecialistRunId
          ? [
              eq(roleDelegations.status, row.status),
              eq(roleDelegations.specialistRunId, input.expectedSpecialistRunId),
            ]
          : []),
      ),
    )
    .returning()
    .get()
  if (!nextRow) return undefined
  appendAgentEvent(transaction, {
    sessionId: row.sessionId,
    runId: row.specialistRunId ?? row.parentRunId,
    eventType:
      input.status === 'pending_user'
        ? 'delegation.clarification_needs_user'
        : 'delegation.clarification_needs_lead',
    payload: JSON.stringify({
      delegationId: row.id,
      targetRoleSlug: row.targetRoleSlug,
      question: clarification.question,
    }),
    createdAt: now,
  })

  return nextRow
}

export function restoreTailClarificationTx(
  host: ConversationRepositoryHost,
  tx: ConversationRepositoryHost['database'],
  row: typeof roleDelegations.$inferSelect,
  question: import('@pact/contracts').SpecialistNeedsLeadPayload,
) {
  if (
    !row.specialistRunId ||
    row.declineCode !== 'specialist_tail_unavailable' ||
    cancelSupersededClarificationTx(host, tx, row)
  )
    throw new RunOperationConflictError('The original specialist role is unavailable.')
  const parked = parkQuestionTx(
    tx,
    row,
    {
      delegationId: row.id,
      expectedSpecialistRunId: row.specialistRunId,
      status: question.needsUserDecision ? 'pending_user' : 'pending_lead',
      question: question.question,
      options: question.options,
    },
    new Date().toISOString(),
  )
  if (!parked) throw new RunOperationConflictError('The specialist question is no longer current.')
  return parked
}

// A question can outlive its parent while a user or the silent Lead is deciding.
// Apply the same generation and supersession rules at both ends of the wait.
export function cancelSupersededClarificationTx(
  host: ConversationRepositoryHost,
  transaction: ConversationRepositoryHost['database'],
  delegation: Pick<
    typeof roleDelegations.$inferSelect,
    'id' | 'sessionId' | 'nativeCallId' | 'parentRunId'
  >,
): boolean {
  const parentRun = transaction
    .select({
      id: agentRuns.id,
      sessionId: agentRuns.sessionId,
      userMessageId: agentRuns.userMessageId,
      agentId: agentRuns.agentId,
      bindingGeneration: agentRuns.bindingGeneration,
      status: agentRuns.status,
      controlDisposition: agentRuns.controlDisposition,
      nativeEffectsState: agentRuns.nativeEffectsState,
    })
    .from(agentRuns)
    .where(eq(agentRuns.id, delegation.parentRunId))
    .get()
  if (
    !parentRun ||
    parentRun.status === 'failed' ||
    parentRun.status === 'interrupted' ||
    isLeadRunSupersededTx(host, transaction, parentRun, { existingTask: true })
  ) {
    const now = new Date().toISOString()
    const currentTask = collaboration(host, delegation.sessionId)
    const cleared = supersedeUnstartedDelegationsForParentRun(
      host,
      delegation.parentRunId,
      currentTask,
      'turn_superseded',
    )
    transaction
      .update(roleDelegations)
      .set({
        approvalPromptJson: null,
        status: 'cancelled',
        clarificationJson: null,
        declineCode: 'turn_superseded',
        resumeClaimedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(roleDelegations.id, delegation.id),
          ne(roleDelegations.status, 'cancelled'),
          isNull(roleDelegations.resumeClaimedAt),
        ),
      )
      .run()
    if (currentTask && (cleared || currentTask.awaitingDelegationId === delegation.id)) {
      if (currentTask.awaitingDelegationId === delegation.id) {
        currentTask.awaitingDelegationId = undefined
      }
      currentTask.revision += 1
      saveCollaboration(host, currentTask)
    }
    return true
  }

  const current = transaction
    .select()
    .from(roleDelegations)
    .where(eq(roleDelegations.id, delegation.id))
    .get()
  if (current && !resolveDelegationRoleTx(transaction, current)) {
    cancelStaleRoleDelegationTx(
      host,
      transaction,
      current,
      current.status,
      new Date().toISOString(),
    )
    return true
  }
  return false
}

/**
 * Records Lead's silent answer or the user's explicit decision on a pending clarification,
 * moving the delegation back to `approved` (with `specialistRunId = null`) so the specialist
 * re-dispatches cleanly with the resolved answer while preserving the fan-out barrier.
 */
export function resolveDelegationClarification(
  host: ConversationRepositoryHost,
  input: {
    readonly sessionId: string
    readonly delegationId: string
    readonly answer?: string | undefined
    readonly optionIndex?: number | undefined
    readonly resolvedBy: 'lead' | 'user'
  },
): {
  readonly delegation: StoredRoleDelegationRecord
  readonly patch: ConversationPatch
  readonly alreadyResolved: boolean
} {
  const result = host.database.transaction((transaction) => {
    assertSessionAvailable(transaction, input.sessionId)
    const row = transaction
      .select()
      .from(roleDelegations)
      .where(
        and(
          eq(roleDelegations.id, input.delegationId),
          eq(roleDelegations.sessionId, input.sessionId),
        ),
      )
      .get()
    if (!row) {
      throw new RunOperationConflictError('This delegation clarification is no longer available.')
    }
    if (row.status === 'cancelled' || row.resumeClaimedAt !== null) {
      throw new RunOperationConflictError('This delegation has already been cancelled or settled.')
    }
    const existing = parseDelegationClarification(row.clarificationJson)
    if (!existing || row.capability !== 'read_only' || row.turnWriteAccess !== 'read_only') {
      throw new RunOperationConflictError('This delegation is not waiting for a clarification.')
    }
    const index = input.optionIndex
    const normalizedAnswer =
      index === undefined
        ? input.answer?.trim()
        : input.resolvedBy === 'user' && input.answer === undefined && Number.isInteger(index)
          ? existing.options?.[index]?.label
          : undefined
    if (!normalizedAnswer || normalizedAnswer.length > 600)
      throw new RunOperationConflictError(
        'This clarification answer is invalid or no longer available.',
      )
    if (existing.status === 'answered') {
      if (existing.answer === normalizedAnswer && existing.resolvedBy === input.resolvedBy) {
        return { row, alreadyResolved: true, previousSpecialistRunId: null }
      }
      throw new RunOperationConflictError(
        'This delegation clarification has already been answered differently.',
      )
    }
    if (
      (input.resolvedBy === 'user' && existing.status !== 'pending_user') ||
      (input.resolvedBy === 'lead' && existing.status !== 'pending_lead')
    ) {
      throw new RunOperationConflictError(
        'This delegation clarification is no longer waiting for this responder.',
      )
    }
    if (row.status !== (existing.status === 'pending_user' ? 'awaiting_approval' : 'running')) {
      throw new RunOperationConflictError(
        'The delegation is no longer waiting for this clarification.',
      )
    }
    if (cancelSupersededClarificationTx(host, transaction, row)) {
      const cancelled = transaction
        .select()
        .from(roleDelegations)
        .where(eq(roleDelegations.id, row.id))
        .get()!
      return {
        row: cancelled,
        alreadyResolved: false,
        previousSpecialistRunId: row.specialistRunId,
      }
    }
    const nextClarification: DelegationClarification = delegationClarificationSchema.parse({
      status: 'answered',
      question: existing.question,
      ...(existing.options?.length ? { options: existing.options } : {}),
      answer: normalizedAnswer,
      resolvedBy: input.resolvedBy,
    })
    const now = new Date().toISOString()
    const restartPausedTask = findRestartPausedWorkflowTaskForDelegation(host, transaction, row)
    const holdForRestartApproval = input.resolvedBy === 'lead' && Boolean(restartPausedTask)
    const previousSpecialistRunId = row.specialistRunId
    const updated = transaction
      .update(roleDelegations)
      .set({
        status: holdForRestartApproval ? 'awaiting_approval' : 'approved',
        approvalPromptJson: clarificationApprovalJson(),
        specialistRunId: null,
        clarificationJson: JSON.stringify(nextClarification),
        updatedAt: now,
      })
      .where(
        and(
          eq(roleDelegations.id, row.id),
          eq(roleDelegations.status, row.status),
          isNull(roleDelegations.resumeClaimedAt),
        ),
      )
      .returning()
      .get()
    if (!updated) {
      throw new RunOperationConflictError('This delegation clarification already settled.')
    }
    if (input.resolvedBy === 'user' && restartPausedTask) {
      saveCollaboration(host, {
        ...restartPausedTask,
        automation: 'active',
        pauseReason: undefined,
        notice: undefined,
        revision: restartPausedTask.revision + 1,
      })
    }
    appendAgentEvent(transaction, {
      sessionId: row.sessionId,
      runId: row.parentRunId,
      eventType: 'delegation.clarification_answered',
      payload: JSON.stringify({
        delegationId: row.id,
        targetRoleSlug: row.targetRoleSlug,
        resolvedBy: input.resolvedBy,
      }),
      createdAt: now,
    })
    return { row: updated, alreadyResolved: false, previousSpecialistRunId }
  })
  return {
    delegation: toDelegationRecord(result.row),
    patch: host.metadataPatch(
      input.sessionId,
      result.previousSpecialistRunId ? { extraRunIds: [result.previousSpecialistRunId] } : {},
    ),
    alreadyResolved: result.alreadyResolved,
  }
}

export function findLatestFanoutClarificationLeadRun(
  host: ConversationRepositoryHost,
  sessionId: string,
  delegationId: string,
): AgentRun | undefined {
  const row = host.database
    .select(publicRunColumns)
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.sessionId, sessionId),
        eq(agentRuns.delegationId, delegationId),
        eq(agentRuns.roleId, LEAD_ROLE_ID),
        eq(agentRuns.rolePersistence, 'ephemeral_cold'),
      ),
    )
    .orderBy(desc(agentRuns.createdAt), desc(sql`rowid`))
    .limit(1)
    .get()
  return row ? host.toRun(row) : undefined
}

/**
 * Starts a lightweight read-only Lead micro-turn to silently evaluate a specialist's
 * `needs_lead` clarification question without interrupting the user or conflicting with
 * sibling read-only fan-out runs.
 */
export function beginFanoutClarificationLeadRun(
  host: ConversationRepositoryHost,
  input: {
    readonly delegationId: string
    readonly runId?: string | undefined
    readonly expectedBackground?: import('@pact/contracts').ExpectedBackgroundHandoff | undefined
    readonly expectedLeadAgentId?: 'claude' | 'codex' | 'agy' | undefined
    readonly expectedSettingsRevision?: number | undefined
    readonly handoffSourceRefs?: ReadonlyArray<HandoffSourceRef> | undefined
  },
):
  | {
      readonly run: AgentRun
      readonly delegation: StoredRoleDelegationRecord
      readonly patch: ConversationPatch
    }
  | undefined {
  const handoffSourceIds = JSON.stringify(input.handoffSourceRefs ?? [])
  if (Buffer.byteLength(handoffSourceIds, 'utf8') > HANDOFF_SOURCE_IDS_BYTES) {
    throw new HandoffTooLargeError('The required Agent context is too large to save safely.')
  }
  const created = host.database.transaction((transaction) => {
    const delegation = transaction
      .select()
      .from(roleDelegations)
      .where(eq(roleDelegations.id, input.delegationId))
      .get()
    if (!delegation || delegation.resumeClaimedAt !== null || delegation.status === 'cancelled') {
      return undefined
    }
    const clarification = parseDelegationClarification(delegation.clarificationJson)
    if (!clarification || clarification.status !== 'pending_lead') return undefined
    if (!admitsDelegationBackground(host, delegation, false, input.expectedBackground))
      return undefined
    if (findRestartPausedWorkflowTaskForDelegation(host, transaction, delegation)) {
      return undefined
    }

    if (cancelSupersededClarificationTx(host, transaction, delegation)) return undefined

    const session = transaction
      .select({
        id: sessions.id,
        status: sessions.status,
        settingsRevision: sessions.settingsRevision,
      })
      .from(sessions)
      .where(eq(sessions.id, delegation.sessionId))
      .get()
    if (!session || session.status === 'archived') return undefined

    const revRow = transaction
      .select({
        leadAgentId: sessionSettingsRevisions.leadAgentId,
        leadModel: sessionSettingsRevisions.leadModel,
        leadEffort: sessionSettingsRevisions.leadEffort,
        leadSpeed: sessionSettingsRevisions.leadSpeed,
      })
      .from(sessionSettingsRevisions)
      .where(
        and(
          eq(sessionSettingsRevisions.sessionId, delegation.sessionId),
          eq(sessionSettingsRevisions.revision, session.settingsRevision),
        ),
      )
      .get()
    if (!revRow) return undefined
    if (input.expectedLeadAgentId && revRow.leadAgentId !== input.expectedLeadAgentId) {
      return undefined
    }
    if (
      input.expectedSettingsRevision !== undefined &&
      session.settingsRevision !== input.expectedSettingsRevision
    ) {
      return undefined
    }

    const existingLeadMicroTurn = transaction
      .select({ id: agentRuns.id })
      .from(agentRuns)
      .where(
        and(
          eq(agentRuns.sessionId, delegation.sessionId),
          eq(agentRuns.delegationId, delegation.id),
          eq(agentRuns.roleId, LEAD_ROLE_ID),
          eq(agentRuns.rolePersistence, 'ephemeral_cold'),
        ),
      )
      .limit(1)
      .get()
    if (existingLeadMicroTurn) return undefined

    const received = host.receivedCollaborationInput(delegation.sessionId)
    if (
      received?.queueState === 'dispatching' &&
      storedReceivedMetadata(received.metadataJson).claudeSuccessor
    )
      return undefined

    const activeRuns = transaction
      .select({
        delegationId: agentRuns.delegationId,
        rolePersistence: agentRuns.rolePersistence,
        roleId: agentRuns.roleId,
        turnWriteAccess: agentRuns.turnWriteAccess,
        fanoutBatchId: agentRuns.fanoutBatchId,
      })
      .from(agentRuns)
      .where(
        and(
          eq(agentRuns.sessionId, delegation.sessionId),
          inArray(agentRuns.status, [...activeRunStatuses]),
          ne(agentRuns.controlDisposition, 'abandoned'),
          isNull(agentRuns.forkSourceRunId),
        ),
      )
      .all()
    if (
      !canJoinFanout(activeRuns.map(fanoutParticipant), {
        fanoutBatchId: delegation.fanoutBatchId,
        actor: 'clarification',
      })
    )
      return undefined

    const now = new Date().toISOString()
    const runId = input.runId ?? randomUUID()
    transaction
      .insert(agentRuns)
      .values({
        id: runId,
        sessionId: delegation.sessionId,
        workspaceGeneration: workspaceGenerationFor(delegation.sessionId),
        userMessageId: delegation.rootUserMessageId,
        agentId: revRow.leadAgentId,
        roleId: LEAD_ROLE_ID,
        roleSlug: LEAD_ROLE_ID,
        roleDisplayName: 'Lead',
        roleCapability: 'read_only',
        rolePersistence: 'ephemeral_cold',
        turnWriteAccess: 'read_only',
        contextMode: 'incremental_handoff',
        delegationId: delegation.id,
        fanoutBatchId: delegation.fanoutBatchId,
        runPurpose: 'delegation_clarification',
        status: 'starting',
        bindingGeneration: 1,
        nativeEffectsState: 'not_dispatched',
        attemptCount: 1,
        settingsRevision: session.settingsRevision,
        permissionMode: 'ask',
        model: revRow.leadModel,
        effort: revRow.leadEffort,
        speed: revRow.leadSpeed,
        handoffSourceIds,
        handoffMessageCount: input.handoffSourceRefs?.length ?? 0,
        createdAt: now,
        updatedAt: now,
      })
      .run()
    transaction
      .update(sessions)
      .set({ status: 'discussing', updatedAt: now })
      .where(and(eq(sessions.id, delegation.sessionId), ne(sessions.status, 'archived')))
      .run()
    host.freezeRunSources(runId, input.handoffSourceRefs ?? [])
    const startedRun = host.findRun(runId)
    if (!startedRun) return undefined
    const patch = host.runPatch(startedRun.id)
    return { run: startedRun, delegation: toDelegationRecord(delegation), patch }
  })
  return created
}

/**
 * Inserts a sibling read-only `ephemeral_cold` run sharing the same `userMessageId` and
 * `fanoutBatchId` as the first run of a direct user multi-`@` (`@role1 @role2`) send.
 */
export function beginDirectFanoutSiblingRun(
  host: ConversationRepositoryHost,
  input: {
    readonly sessionId: string
    readonly userMessageId: string
    readonly fanoutBatchId: string
    readonly roleId: string
    readonly roleSlug: string
    readonly roleDisplayName: string
    readonly agentId: RuntimeAgentId
    readonly model: string | null
    readonly effort: string | null
    readonly speed: 'native' | 'standard' | 'fast'
    readonly settingsRevision: number
    readonly expectedRoleRevision: number
    readonly independentReview?: true | undefined
    readonly handoffSourceRefs?: ReadonlyArray<HandoffSourceRef> | undefined
  },
): { readonly run: AgentRun; readonly patch: ConversationPatch } {
  const handoffSourceIds = JSON.stringify(input.handoffSourceRefs ?? [])
  if (Buffer.byteLength(handoffSourceIds, 'utf8') > HANDOFF_SOURCE_IDS_BYTES) {
    throw new HandoffTooLargeError('The required Agent context is too large to save safely.')
  }
  const createdRun = host.database.transaction((transaction) => {
    assertSessionAvailable(transaction, input.sessionId)
    const activeRuns = transaction
      .select({
        id: agentRuns.id,
        fanoutBatchId: agentRuns.fanoutBatchId,
        turnWriteAccess: agentRuns.turnWriteAccess,
      })
      .from(agentRuns)
      .where(
        and(
          eq(agentRuns.sessionId, input.sessionId),
          inArray(agentRuns.status, [...activeRunStatuses]),
          ne(agentRuns.controlDisposition, 'abandoned'),
          isNull(agentRuns.forkSourceRunId),
        ),
      )
      .all()
    if (
      activeRuns.some(
        (r) => r.fanoutBatchId !== input.fanoutBatchId || r.turnWriteAccess !== 'read_only',
      ) ||
      activeRuns.length >= MAX_PARALLEL_READ_ONLY_FANOUT
    ) {
      throw new RunOperationConflictError('This Session already has an incompatible active Run.')
    }

    const activeRole = transaction
      .select()
      .from(sessionRoles)
      .where(
        and(
          eq(sessionRoles.sessionId, input.sessionId),
          eq(sessionRoles.id, input.roleId),
          isNull(sessionRoles.retiredAt),
        ),
      )
      .get()
    if (
      !activeRole ||
      activeRole.capability !== 'read_only' ||
      activeRole.agentId !== input.agentId ||
      activeRole.slug !== input.roleSlug ||
      activeRole.definitionRevision !== input.expectedRoleRevision
    ) {
      throw new RunOperationConflictError(
        `Parallel @${input.roleSlug} requires the same active read-only role.`,
        { cause: 'role_changed' },
      )
    }

    const sessionRow = transaction
      .select({ parentSessionId: sessions.parentSessionId })
      .from(sessions)
      .where(eq(sessions.id, input.sessionId))
      .get()
    const revRow = transaction
      .select({ leadPermissionMode: effectiveLeadPermissionMode })
      .from(sessionSettingsRevisions)
      .where(
        and(
          eq(sessionSettingsRevisions.sessionId, input.sessionId),
          eq(sessionSettingsRevisions.revision, input.settingsRevision),
        ),
      )
      .get()
    const policy = resolveRoleExecutionPolicy({
      roleId: input.roleId,
      capability: 'read_only',
      turnWriteAccess: 'read_only',
      invocation: { kind: 'direct', independentReview: input.independentReview },
      isSideChat: sessionRow?.parentSessionId !== null,
    })
    if (!policy.ok) throw new RunOperationConflictError(policy.message)
    if (!revRow) throw new RunOperationConflictError('The session settings are unavailable.')
    const siblingPermissionMode = revRow.leadPermissionMode

    const now = new Date().toISOString()
    const runId = randomUUID()
    transaction
      .insert(agentRuns)
      .values({
        id: runId,
        sessionId: input.sessionId,
        workspaceGeneration: workspaceGenerationFor(input.sessionId),
        userMessageId: input.userMessageId,
        agentId: input.agentId,
        roleId: input.roleId,
        roleSlug: input.roleSlug,
        roleDisplayName: input.roleDisplayName,
        roleCapability: 'read_only',
        rolePersistence: 'ephemeral_cold',
        turnWriteAccess: 'read_only',
        contextMode: policy.contextMode,
        delegationId: null,
        nativeThreadPersisted: policy.persistNativeThread,
        fanoutBatchId: input.fanoutBatchId,
        status: 'starting',
        bindingGeneration: 1,
        nativeEffectsState: 'not_dispatched',
        attemptCount: 1,
        settingsRevision: input.settingsRevision,
        permissionMode: siblingPermissionMode,
        model: input.model,
        effort: input.effort,
        speed: input.speed,
        handoffSourceIds,
        handoffMessageCount: input.handoffSourceRefs?.length ?? 0,
        createdAt: now,
        updatedAt: now,
      })
      .run()
    transaction
      .update(sessions)
      .set({ status: 'discussing', updatedAt: now })
      .where(and(eq(sessions.id, input.sessionId), ne(sessions.status, 'archived')))
      .run()
    host.freezeRunSources(runId, input.handoffSourceRefs ?? [])
    ensureRootUserBatchGrantTx(host, transaction, runId, input.sessionId, input.userMessageId)
    const run = host.findRun(runId)
    if (!run) throw new RunOperationConflictError('The fan-out Run could not be loaded.')
    return {
      run,
      patch: host.runPatch(run.id),
    }
  })
  return createdRun
}

/**
 * Reads the trailing `maxChars` of a committed message directly in SQLite (up to 16 KiB)
 * without hydrating multi-MiB bodies, ensuring end-of-message protocol tags like
 * `<pact_needs_lead>` and `<pact_needs_user>` are never truncated by head previews.
 */
function safeUtf16Tail(text: string, maxUnits: number): string {
  let result = text.length <= maxUnits ? text : text.slice(-maxUnits)
  if (result.length > 0 && /[\uDC00-\uDFFF]/u.test(result[0]!)) {
    result = result.slice(1)
  }
  if (result.length > 0 && /[\uD800-\uDBFF]/u.test(result.at(-1)!)) {
    result = result.slice(0, -1)
  }
  return result
}

export function messageTail(
  host: ConversationRepositoryHost,
  messageId: string,
  sessionId: string,
  maxChars = 8_192,
): string | undefined {
  const limit = Math.max(1, Math.min(16_384, Math.trunc(maxChars)))
  const row = host.database
    .select({
      tail: sql<string>`CASE WHEN length(${conversationMessages.content}) <= ${limit} THEN ${conversationMessages.content} ELSE substr(${conversationMessages.content}, -${limit}) END`,
    })
    .from(conversationMessages)
    .where(
      and(eq(conversationMessages.id, messageId), eq(conversationMessages.sessionId, sessionId)),
    )
    .get()
  if (row?.tail && row.tail.trim().length > 0) return safeUtf16Tail(row.tail, limit)
  const parts = host.database
    .select({
      text: conversationBodyParts.text,
      offset: conversationBodyParts.offset,
    })
    .from(conversationBodyInputs)
    .innerJoin(conversationBodyParts, eq(conversationBodyParts.inputId, conversationBodyInputs.id))
    .where(
      and(
        eq(conversationBodyInputs.sessionId, sessionId),
        eq(conversationBodyInputs.committedMessageId, messageId),
      ),
    )
    .orderBy(desc(conversationBodyParts.offset))
    .limit(4)
    .all()
  if (parts.length === 0) return undefined
  const combined = parts
    .toReversed()
    .map((p) => p.text)
    .join('')
  return safeUtf16Tail(combined, limit)
}

/**
 * Returns the newest eligible active (non-abandoned, non-fork, current-generation) run for a
 * session when one exists, falling back to `latestEligibleRun`. Ensures multi-run parallel
 * fan-outs remain `working` while keeping `readPage` and `createPatch` eligibility identical.
 */
export function latestActiveOrEligibleRun(
  host: ConversationRepositoryHost,
  sessionId: string,
  fallbackLatest?: AgentRun,
): AgentRun | undefined {
  const eligibleFallback =
    fallbackLatest !== undefined
      ? fallbackLatest
      : (() => {
          const row = host.sourceQueries.latestEligibleRun().get({ sessionId })
          return row ? host.toRun(row) : undefined
        })()
  if (
    eligibleFallback &&
    eligibleFallback.controlDisposition !== 'abandoned' &&
    (eligibleFallback.status === 'starting' ||
      eligibleFallback.status === 'running' ||
      eligibleFallback.status === 'recovering')
  ) {
    return eligibleFallback
  }
  const activeRow = host.database
    .select(publicRunColumns)
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.sessionId, sessionId),
        isNull(agentRuns.forkSourceRunId),
        ne(agentRuns.controlDisposition, 'abandoned'),
        inArray(agentRuns.status, [...activeRunStatuses]),
        sql`NOT EXISTS (SELECT 1 FROM native_agent_contexts n WHERE n.session_id=${agentRuns.sessionId} AND n.role_id=${agentRuns.roleId} AND ${agentRuns.rolePersistence}='persistent' AND n.binding_generation<>${agentRuns.bindingGeneration})`,
      ),
    )
    .orderBy(desc(agentRuns.createdAt), desc(sql`rowid`))
    .limit(1)
    .get()
  return activeRow ? host.toRun(activeRow) : eligibleFallback
}

export interface FanoutContextCutoff {
  readonly messageThroughSequence: number
  readonly activityThroughSequence: number
}

function parseFanoutCutoffPayload(raw: string): FanoutContextCutoff | undefined {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    const msg = Reflect.get(parsed, 'messageThroughSequence')
    const act = Reflect.get(parsed, 'activityThroughSequence')
    if (
      typeof msg !== 'number' ||
      !Number.isSafeInteger(msg) ||
      msg < 0 ||
      typeof act !== 'number' ||
      !Number.isSafeInteger(act) ||
      act < -1
    ) {
      return undefined
    }
    return { messageThroughSequence: msg, activityThroughSequence: act }
  } catch {
    return undefined
  }
}

export function readFanoutContextCutoff(
  host: ConversationRepositoryHost,
  sessionId: string,
  fanoutBatchId: string,
): FanoutContextCutoff | undefined {
  const row = host.database
    .select({ payload: agentEventJournal.payload })
    .from(agentEventJournal)
    .where(
      and(
        eq(agentEventJournal.sessionId, sessionId),
        eq(agentEventJournal.eventType, 'delegation.fanout_cutoff_frozen'),
        sql`json_extract(${agentEventJournal.payload}, '$.fanoutBatchId') = ${fanoutBatchId}`,
      ),
    )
    .orderBy(asc(agentEventJournal.sequence))
    .limit(1)
    .get()
  return row ? parseFanoutCutoffPayload(row.payload) : undefined
}

export function saveFanoutContextCutoff(
  host: ConversationRepositoryHost,
  input: {
    readonly sessionId: string
    readonly fanoutBatchId: string
    readonly parentRunId?: string | undefined
    readonly messageThroughSequence: number
    readonly activityThroughSequence: number
  },
): FanoutContextCutoff {
  return host.database.transaction((tx) => {
    const existing = tx
      .select({ payload: agentEventJournal.payload })
      .from(agentEventJournal)
      .where(
        and(
          eq(agentEventJournal.sessionId, input.sessionId),
          eq(agentEventJournal.eventType, 'delegation.fanout_cutoff_frozen'),
          sql`json_extract(${agentEventJournal.payload}, '$.fanoutBatchId') = ${input.fanoutBatchId}`,
        ),
      )
      .orderBy(asc(agentEventJournal.sequence))
      .limit(1)
      .get()
    const parsedExisting = existing ? parseFanoutCutoffPayload(existing.payload) : undefined
    if (parsedExisting) return parsedExisting
    const cutoff: FanoutContextCutoff = {
      messageThroughSequence: Math.max(0, Math.trunc(input.messageThroughSequence)),
      activityThroughSequence: Math.max(-1, Math.trunc(input.activityThroughSequence)),
    }
    appendAgentEvent(tx, {
      sessionId: input.sessionId,
      runId: input.parentRunId ?? input.fanoutBatchId,
      eventType: 'delegation.fanout_cutoff_frozen',
      payload: JSON.stringify({
        fanoutBatchId: input.fanoutBatchId,
        ...cutoff,
      }),
      createdAt: new Date().toISOString(),
    })
    return cutoff
  })
}

export function readConservativeParentRunCutoff(
  host: ConversationRepositoryHost,
  sessionId: string,
  parentRunId: string | undefined,
): FanoutContextCutoff {
  if (!parentRunId) return { messageThroughSequence: 0, activityThroughSequence: -1 }
  const parentRun = host.findRun(parentRunId)
  const msgConditions = [eq(conversationMessages.runId, parentRunId)]
  if (parentRun?.userMessageId) {
    msgConditions.push(eq(conversationMessages.id, parentRun.userMessageId))
  }
  if (parentRun?.responseMessageId) {
    msgConditions.push(eq(conversationMessages.id, parentRun.responseMessageId))
  }
  const msgRow = host.database
    .select({ value: max(conversationMessages.sequence) })
    .from(conversationMessages)
    .where(and(eq(conversationMessages.sessionId, sessionId), or(...msgConditions)))
    .get()
  const actRow = host.database
    .select({ value: max(agentRunActivities.sequence) })
    .from(agentRunActivities)
    .where(
      and(eq(agentRunActivities.sessionId, sessionId), eq(agentRunActivities.runId, parentRunId)),
    )
    .get()
  return {
    messageThroughSequence: msgRow?.value ?? 0,
    activityThroughSequence: actRow?.value ?? -1,
  }
}
