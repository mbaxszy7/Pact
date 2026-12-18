import { and, eq, inArray, isNotNull, isNull, ne, sql } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'

import {
  delegationPermissionMode,
  type SessionRole,
  type DelegatedWorkflowSources,
  defaultLeadPermissionMode,
  LEAD_ROLE_ID,
  MAX_DELEGATED_READ_ONLY_CONCURRENCY,
  MAX_DELEGATION_RESUME_FAILURE_REASON_CHARS,
  resolveRoleExecutionPolicy,
  USER_SKIPPED_QUEUED_REASON,
  delegationClarificationSchema,
  type AgentRun,
  type ContextMode,
  type ConversationPatch,
  type DelegationOutcomeKind,
  type DelegationOutcomeCode,
  type DelegationOutcome,
  type RevokeDelegationPolicyInput,
  type RoleDelegationApprovalKind,
  type RoleDelegationDecision,
  type SessionPermissionMode,
  type WriteApprovalGrant,
} from '@pact/contracts'

import type { ConversationRepositoryHost } from './context.js'
import type { HandoffSourceRef } from './types.js'

import { appendAgentEvent } from '../agent-event-journal.js'
import {
  agentEventJournal,
  agentRuns,
  collaborationInputs,
  delegationRoleSnapshots,
  nativeAgentContexts,
  roleDelegations,
  sessions,
  sessionSettingsRevisions,
  workflowTurns,
} from '../schema/index.js'
import {
  buildResetRoleNativeContextValues,
  resolveDelegationRoleTx,
} from '../session-repository/session-role-queries.js'
import { assertSessionAvailable } from '../workspace-archive-repository.js'
import { collaboration } from './collaboration-document-queries.js'
import { saveCollaboration } from './collaboration-stage-queries.js'
import { freezeDelegatedWorkflowSources } from './delegated-workflow-sources.js'
import { cancelSupersededClarificationTx } from './fanout-delegation-queries.js'
import { hasUnsettledPersistentBindingWork } from './native-control-queries.js'
import { supersedeUnconfirmedNativeRebuildsTx } from './native-rebuild-queries.js'
import {
  briefConflictOutcome,
  mergeDelegationRepoModifiedPathsTx,
  mergeStoredRepoModifiedEvidence,
} from './role-delegation-audit-queries.js'
import {
  countRootDelegationUsage,
  cancelStaleRoleDelegationTx,
  resolveDelegationResumeTargetTx,
  clearAwaitingDelegationOnPlanTx,
  evaluateRequiredApprovalKindTx,
  findRestartPausedWorkflowTaskForDelegation,
  isLeadRunSupersededTx,
  MAX_RESULT_SUMMARY_CHARS,
  parseStoredClarification,
  parseWriteApprovalGrants,
  repointOrClearAwaitingDelegationOnPlanTx,
  resolveParentRunDelegationPolicyTx,
  supersedeUnstartedDelegationsForParentRun,
  toDelegationRecord,
  type StoredRoleDelegationRecord,
} from './role-delegation-queries.js'
import {
  activeRunStatuses,
  HANDOFF_SOURCE_IDS_BYTES,
  HandoffTooLargeError,
  RunOperationConflictError,
} from './types.js'

export function markDelegationAwaitingApproval(
  host: ConversationRepositoryHost,
  delegationId: string,
  approvalKind: RoleDelegationApprovalKind,
):
  | { readonly delegation: StoredRoleDelegationRecord; readonly patch: ConversationPatch }
  | undefined {
  const updated = host.database.transaction((transaction) => {
    const now = new Date().toISOString()
    const row = transaction
      .update(roleDelegations)
      .set({ status: 'awaiting_approval', approvalKind, updatedAt: now })
      .where(
        and(eq(roleDelegations.id, delegationId), eq(roleDelegations.status, 'queued_on_turn')),
      )
      .returning()
      .get()
    if (!row) return undefined
    appendAgentEvent(transaction, {
      sessionId: row.sessionId,
      runId: row.parentRunId,
      eventType: 'delegation.awaiting_approval',
      payload: JSON.stringify({
        delegationId: row.id,
        targetRoleSlug: row.targetRoleSlug,
        approvalKind,
      }),
      createdAt: now,
    })
    return row
  })
  if (!updated) return undefined
  return {
    delegation: toDelegationRecord(updated),
    patch: host.metadataPatch(updated.sessionId),
  }
}

function checkDelegationParent(
  host: ConversationRepositoryHost,
  transaction: ConversationRepositoryHost['database'],
  delegation: typeof roleDelegations.$inferSelect,
) {
  const parentRun = transaction
    .select({
      id: agentRuns.id,
      sessionId: agentRuns.sessionId,
      status: agentRuns.status,
      userMessageId: agentRuns.userMessageId,
      agentId: agentRuns.agentId,
      bindingGeneration: agentRuns.bindingGeneration,
      controlDisposition: agentRuns.controlDisposition,
      roleId: agentRuns.roleId,
      delegationId: agentRuns.delegationId,
      collaborationStage: agentRuns.collaborationStage,
      turnWriteAccess: agentRuns.turnWriteAccess,
      permissionMode: agentRuns.permissionMode,
      nativeEffectsState: agentRuns.nativeEffectsState,
    })
    .from(agentRuns)
    .where(eq(agentRuns.id, delegation.parentRunId))
    .get()

  // Defence-in-depth (M4 + delayed refill): evaluate full parent-turn supersession (including
  // Lead CLI switches, binding-generation changes, newer foreign runs, and pending user turns
  // for background wakes) BEFORE capacity/unknown-effects conflicts so stale delegations
  // deterministically settle as `turn_superseded` with zero quota consumed.
  const isWakeDelegation = delegation.nativeCallId.startsWith('claude:wake:')
  if (
    !parentRun ||
    parentRun.status !== 'completed' ||
    isLeadRunSupersededTx(host, transaction, parentRun, {
      checkPendingQueue: isWakeDelegation,
    })
  ) {
    const currentTask = collaboration(host, delegation.sessionId)
    const cleared = supersedeUnstartedDelegationsForParentRun(
      host,
      delegation.parentRunId,
      currentTask,
      'turn_superseded',
    )
    if (cleared && currentTask) {
      currentTask.revision += 1
      saveCollaboration(host, currentTask)
    }
    const cancelled = transaction
      .select()
      .from(roleDelegations)
      .where(eq(roleDelegations.id, delegation.id))
      .get()
    return { cancelled: cancelled ?? delegation }
  }
  return { parentRun }
}

export type DelegationDecisionOutcome = {
  readonly action:
    | 'approved'
    | 'declined'
    | 'already_started'
    | 'already_declined'
    | 'stale_cancelled'
    | 'reclassified'
  readonly delegation: StoredRoleDelegationRecord
  readonly patch: ConversationPatch
}

// The same consent can become stale before the click or while the approved
// delegation is waiting for a slot. Journal both so a legacy replay without
// expectedApprovalKind cannot approve the replacement prompt.
function reclassifyApprovalTx(
  transaction: ConversationRepositoryHost['database'],
  row: typeof roleDelegations.$inferSelect,
  required: RoleDelegationApprovalKind | undefined,
  now: string,
) {
  if (required === row.approvalKind || (required !== 'write_non_git' && required !== 'limit_write'))
    return undefined
  const updated = transaction
    .update(roleDelegations)
    .set({ status: 'awaiting_approval', approvalKind: required, updatedAt: now })
    .where(and(eq(roleDelegations.id, row.id), eq(roleDelegations.status, row.status)))
    .returning()
    .get()
  if (!updated)
    throw new RunOperationConflictError(
      'The delegation changed before its approval could be updated.',
    )
  appendAgentEvent(transaction, {
    sessionId: row.sessionId,
    runId: row.parentRunId,
    eventType: 'delegation.prompt_reclassified',
    payload: JSON.stringify({
      delegationId: row.id,
      previousApprovalKind: row.approvalKind,
      nextApprovalKind: required,
    }),
    createdAt: now,
  })
  return updated
}

/**
 * Atomically resolves a pending user delegation prompt (`allow_once`, `allow_session`,
 * `disable_limit_and_allow`, `decline`) with role-revision verification and Git-only guards (I11, I12).
 */
export function recordDelegationDecision(
  host: ConversationRepositoryHost,
  input: {
    readonly sessionId: string
    readonly delegationId: string
    readonly decision: RoleDelegationDecision
    readonly isGitRepo: boolean
    readonly expectedApprovalKind?: RoleDelegationApprovalKind | undefined
  },
): DelegationDecisionOutcome {
  if (
    input.decision === 'answer_clarification' ||
    input.decision === 'retry_resume' ||
    input.decision === 'skip_queued'
  ) {
    throw new RunOperationConflictError(
      `Decision "${input.decision}" cannot be recorded through approval resolution.`,
    )
  }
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
      throw new RunOperationConflictError('This delegation request is no longer available.')
    }
    if (
      (row.status === 'approved' || row.status === 'running' || row.status === 'completed') &&
      input.decision !== 'decline'
    ) {
      return { action: 'already_started' as const, row }
    }
    if (row.status === 'declined' && input.decision === 'decline') {
      return { action: 'already_declined' as const, row }
    }
    if (row.status !== 'awaiting_approval') {
      throw new RunOperationConflictError(
        'This delegation prompt is no longer waiting for a decision.',
      )
    }

    // If this delegation already started and is now waiting on a user clarification (`pending_user`),
    // isolate replayed pre-execution approval responses (`allow_once` / `allow_session`) so they
    // return an idempotent already_started receipt instead of mutating session policy or clobbering
    // the clarification into `approved` with a non-null `specialistRunId`.
    const pendingClarification = (() => {
      if (!row.clarificationJson) return undefined
      try {
        const parsed = delegationClarificationSchema.safeParse(JSON.parse(row.clarificationJson))
        return parsed.success ? parsed.data : undefined
      } catch {
        return undefined
      }
    })()
    if (pendingClarification?.status === 'pending_user' && input.decision !== 'decline') {
      return { action: 'already_started' as const, row }
    }

    const now = new Date().toISOString()

    // Bind user consent strictly to the approval prompt kind the user actually confirmed (F2-F4 / G1-1),
    // including decline and requiring explicit kind after any in-place reclassification.
    if (row.approvalKind !== null) {
      const wasReclassified =
        input.expectedApprovalKind === undefined &&
        Boolean(
          transaction
            .select({ sequence: agentEventJournal.sequence })
            .from(agentEventJournal)
            .where(
              and(
                eq(agentEventJournal.sessionId, row.sessionId),
                eq(agentEventJournal.runId, row.parentRunId),
                eq(agentEventJournal.eventType, 'delegation.prompt_reclassified'),
                sql`json_extract(${agentEventJournal.payload}, '$.delegationId') = ${row.id}`,
              ),
            )
            .limit(1)
            .get(),
        )
      if (
        (input.expectedApprovalKind !== undefined &&
          row.approvalKind !== input.expectedApprovalKind) ||
        wasReclassified
      ) {
        return { action: 'reclassified' as const, row }
      }
    }

    if (input.decision === 'decline') {
      const declined = transaction
        .update(roleDelegations)
        .set({
          status: 'declined',
          declineReason: 'user_declined',
          clarificationJson: null,
          updatedAt: now,
        })
        .where(and(eq(roleDelegations.id, row.id), eq(roleDelegations.status, 'awaiting_approval')))
        .returning()
        .get()
      if (!declined) {
        throw new RunOperationConflictError('This delegation prompt already settled.')
      }
      const lead = transaction
        .select({
          agentId: nativeAgentContexts.agentId,
          bindingGeneration: nativeAgentContexts.bindingGeneration,
        })
        .from(nativeAgentContexts)
        .where(
          and(
            eq(nativeAgentContexts.sessionId, row.sessionId),
            eq(nativeAgentContexts.roleId, LEAD_ROLE_ID),
          ),
        )
        .get()
      appendAgentEvent(transaction, {
        sessionId: row.sessionId,
        runId: row.parentRunId,
        eventType: 'delegation.declined',
        payload: JSON.stringify({
          delegationId: row.id,
          targetRoleSlug: row.targetRoleSlug,
          reason: 'user_declined',
          lead,
        }),
        createdAt: now,
      })
      return { action: 'declined' as const, row: declined }
    }

    // Check ownership before the first durable policy side effect, even
    // when no physical slot is available for the approved work.
    const { cancelled } = checkDelegationParent(host, transaction, row)
    if (cancelled) return { action: 'stale_cancelled' as const, row: cancelled }
    const activeRole = resolveDelegationRoleTx(transaction, row)
    if (!activeRole) {
      return {
        action: 'stale_cancelled' as const,
        row: cancelStaleRoleDelegationTx(host, transaction, row, 'awaiting_approval', now),
      }
    }

    const sessionRow = transaction
      .select({
        id: sessions.id,
        autoApproveWriteGrantsJson: sessions.autoApproveWriteGrantsJson,
      })
      .from(sessions)
      .where(eq(sessions.id, row.sessionId))
      .get()
    if (!sessionRow) {
      throw new RunOperationConflictError('The Session is unavailable.')
    }

    // Re-evaluate live Git and quota conditions so stale approval prompts cannot grant invalid
    // session policies or launch non-Git writes under an outdated Git-with-Undo prompt (I12).
    const liveApprovalKind = evaluateRequiredApprovalKindTx(transaction, row, input.isGitRepo)
    const updatedPrompt = reclassifyApprovalTx(transaction, row, liveApprovalKind, now)
    if (updatedPrompt) return { action: 'reclassified' as const, row: updatedPrompt }

    if (input.decision === 'allow_session') {
      if (row.approvalKind === 'limit_write') {
        throw new RunOperationConflictError(
          'Use Allow once or No limit in this session to continue past the turn limit.',
        )
      }
      if (row.capability === 'write') {
        if (!input.isGitRepo || row.approvalKind === 'write_non_git') {
          throw new RunOperationConflictError(
            'Session-wide edit auto-approval is unavailable outside a Git repository.',
          )
        }
        const existingGrants = parseWriteApprovalGrants(sessionRow.autoApproveWriteGrantsJson)
        const nextGrants: WriteApprovalGrant[] = [
          ...existingGrants.filter((g) => g.roleId !== activeRole.id),
          {
            roleId: activeRole.id,
            definitionRevision: activeRole.definitionRevision,
            agentId: activeRole.agentId,
          },
        ]
        transaction
          .update(sessions)
          .set({
            autoApproveWriteGrantsJson: JSON.stringify(nextGrants),
            updatedAt: now,
          })
          .where(eq(sessions.id, row.sessionId))
          .run()
      } else {
        transaction
          .update(sessions)
          .set({ autoApproveReadOnlyDelegations: true, updatedAt: now })
          .where(eq(sessions.id, row.sessionId))
          .run()
      }
    } else if (input.decision === 'disable_limit_and_allow') {
      if (row.capability !== 'write' || row.approvalKind !== 'limit_write') {
        throw new RunOperationConflictError(
          'Session limit override is only available when a delegation limit has been reached.',
        )
      }
      if (row.capability === 'write' && !input.isGitRepo) {
        throw new RunOperationConflictError(
          'Session limit override for file-editing roles is unavailable outside a Git repository.',
        )
      }
      transaction
        .update(sessions)
        .set({ delegationLimitDisabled: true, updatedAt: now })
        .where(eq(sessions.id, row.sessionId))
        .run()
    }

    const approvedRow = transaction
      .update(roleDelegations)
      .set({
        status: 'approved',
        updatedAt: now,
      })
      .where(and(eq(roleDelegations.id, row.id), eq(roleDelegations.status, 'awaiting_approval')))
      .returning()
      .get()
    if (!approvedRow) {
      throw new RunOperationConflictError('This delegation prompt already settled.')
    }
    if (input.decision === 'allow_session' && row.capability === 'read_only') {
      transaction
        .update(roleDelegations)
        .set({
          status: 'queued_on_turn',
          approvalKind: null,
          updatedAt: now,
        })
        .where(
          and(
            eq(roleDelegations.sessionId, row.sessionId),
            eq(roleDelegations.rootUserMessageId, row.rootUserMessageId),
            row.fanoutBatchId
              ? eq(roleDelegations.fanoutBatchId, row.fanoutBatchId)
              : eq(roleDelegations.parentRunId, row.parentRunId),
            ne(roleDelegations.id, row.id),
            eq(roleDelegations.status, 'awaiting_approval'),
            eq(roleDelegations.capability, 'read_only'),
            eq(roleDelegations.turnWriteAccess, 'read_only'),
            eq(roleDelegations.approvalKind, 'read_only_ask'),
            isNull(roleDelegations.specialistRunId),
            isNull(roleDelegations.clarificationJson),
            isNull(roleDelegations.resumeClaimedAt),
            isNull(roleDelegations.resumeLeadRunId),
            sql`NOT EXISTS (SELECT 1 FROM agent_runs r WHERE r.session_id = ${roleDelegations.sessionId} AND r.delegation_id = ${roleDelegations.id} AND r.role_id <> ${LEAD_ROLE_ID})`,
            sql`EXISTS (SELECT 1 FROM session_roles sr WHERE sr.session_id = ${roleDelegations.sessionId} AND sr.id = ${roleDelegations.targetRoleId} AND sr.retired_at IS NULL AND (sr.definition_revision = ${roleDelegations.targetRoleRevision} OR (sr.definition_revision > ${roleDelegations.targetRoleRevision} AND EXISTS (SELECT 1 FROM delegation_role_snapshots snap WHERE snap.session_id=sr.session_id AND snap.role_id=sr.id AND snap.revision=${roleDelegations.targetRoleRevision}))) AND sr.agent_id = ${roleDelegations.targetAgentId} AND sr.capability = ${roleDelegations.capability})`,
          ),
        )
        .run()
    }
    const restartPausedTask = findRestartPausedWorkflowTaskForDelegation(
      host,
      transaction,
      approvedRow,
    )
    if (restartPausedTask) {
      saveCollaboration(host, {
        ...restartPausedTask,
        automation: 'active',
        pauseReason: undefined,
        notice: undefined,
        revision: restartPausedTask.revision + 1,
      })
    }

    return { action: 'approved' as const, row: approvedRow }
  })

  return {
    action: result.action,
    delegation: toDelegationRecord(result.row),
    patch: host.metadataPatch(input.sessionId, {
      fanoutBatchId: result.row.fanoutBatchId ?? undefined,
    }),
  }
}

export type SkipQueuedDelegationOutcome = {
  readonly action: 'skipped' | 'already_skipped'
  readonly delegation: StoredRoleDelegationRecord
  readonly patch: ConversationPatch
}

/**
 * Atomically skips an unstarted queued read-only fan-out sibling without consuming quota or
 * disturbing sibling runs. Requires a settled parent Lead turn, no clarification state, and
 * zero prior non-Lead specialist runs so answered clarifications cannot be skipped.
 */
export function skipQueuedReadOnlyDelegation(
  host: ConversationRepositoryHost,
  input: {
    readonly sessionId: string
    readonly delegationId: string
  },
): SkipQueuedDelegationOutcome {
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
      throw new RunOperationConflictError('This delegation request is no longer available.')
    }
    if (row.status === 'declined' && row.declineReason === USER_SKIPPED_QUEUED_REASON) {
      return { action: 'already_skipped' as const, row }
    }
    const parentRun = transaction
      .select({
        id: agentRuns.id,
        sessionId: agentRuns.sessionId,
        status: agentRuns.status,
        controlDisposition: agentRuns.controlDisposition,
        nativeEffectsState: agentRuns.nativeEffectsState,
        userMessageId: agentRuns.userMessageId,
        agentId: agentRuns.agentId,
        bindingGeneration: agentRuns.bindingGeneration,
        roleId: agentRuns.roleId,
        delegationId: agentRuns.delegationId,
        collaborationStage: agentRuns.collaborationStage,
        turnWriteAccess: agentRuns.turnWriteAccess,
      })
      .from(agentRuns)
      .where(eq(agentRuns.id, row.parentRunId))
      .get()
    if (
      !parentRun ||
      parentRun.status !== 'completed' ||
      parentRun.controlDisposition === 'abandoned' ||
      parentRun.nativeEffectsState === 'pending' ||
      parentRun.nativeEffectsState === 'unknown' ||
      isLeadRunSupersededTx(host, transaction, parentRun, {
        checkPendingQueue: row.nativeCallId.startsWith('claude:wake:'),
      })
    ) {
      throw new RunOperationConflictError(
        'This queued delegation can only be skipped after its Lead turn has settled.',
      )
    }
    if (findRestartPausedWorkflowTaskForDelegation(host, transaction, row)) {
      throw new RunOperationConflictError(
        'Collaboration is paused after restart. Continue planning before modifying this delegation.',
      )
    }
    const now = new Date().toISOString()
    const skipped = transaction
      .update(roleDelegations)
      .set({
        status: 'declined',
        declineReason: USER_SKIPPED_QUEUED_REASON,
        approvalKind: null,
        updatedAt: now,
      })
      .where(
        and(
          eq(roleDelegations.id, input.delegationId),
          eq(roleDelegations.sessionId, input.sessionId),
          isNotNull(roleDelegations.fanoutBatchId),
          eq(roleDelegations.capability, 'read_only'),
          eq(roleDelegations.turnWriteAccess, 'read_only'),
          inArray(roleDelegations.status, ['queued_on_turn', 'approved']),
          isNull(roleDelegations.specialistRunId),
          isNull(roleDelegations.clarificationJson),
          isNull(roleDelegations.resumeClaimedAt),
          isNull(roleDelegations.resumeLeadRunId),
          sql`NOT EXISTS (SELECT 1 FROM agent_runs r WHERE r.session_id = "role_delegations"."session_id" AND r.delegation_id = "role_delegations"."id" AND r.role_id <> ${LEAD_ROLE_ID})`,
        ),
      )
      .returning()
      .get()
    if (!skipped) {
      throw new RunOperationConflictError('This delegation has already started or settled.')
    }
    appendAgentEvent(transaction, {
      sessionId: skipped.sessionId,
      runId: skipped.parentRunId,
      eventType: 'delegation.declined',
      payload: JSON.stringify({
        delegationId: skipped.id,
        targetRoleSlug: skipped.targetRoleSlug,
        reason: USER_SKIPPED_QUEUED_REASON,
      }),
      createdAt: now,
    })
    return { action: 'skipped' as const, row: skipped }
  })
  return {
    action: result.action,
    delegation: toDelegationRecord(result.row),
    patch: host.metadataPatch(input.sessionId, {
      fanoutBatchId: result.row.fanoutBatchId ?? undefined,
    }),
  }
}

export function revokeDelegationPolicy(
  host: ConversationRepositoryHost,
  input: RevokeDelegationPolicyInput,
): ConversationPatch {
  host.database.transaction((transaction) => {
    assertSessionAvailable(transaction, input.sessionId)
    const row = transaction
      .select({
        id: sessions.id,
        autoApproveWriteGrantsJson: sessions.autoApproveWriteGrantsJson,
      })
      .from(sessions)
      .where(eq(sessions.id, input.sessionId))
      .get()
    if (!row) {
      throw new RunOperationConflictError('The Session is unavailable.')
    }
    const now = new Date().toISOString()
    if (input.kind === 'read_only_auto_approve') {
      transaction
        .update(sessions)
        .set({ autoApproveReadOnlyDelegations: false, updatedAt: now })
        .where(eq(sessions.id, input.sessionId))
        .run()
    } else if (input.kind === 'delegation_limit_disabled') {
      transaction
        .update(sessions)
        .set({ delegationLimitDisabled: false, updatedAt: now })
        .where(eq(sessions.id, input.sessionId))
        .run()
    } else if (input.kind === 'write_role_grant' && input.roleId) {
      const nextGrants = parseWriteApprovalGrants(row.autoApproveWriteGrantsJson).filter(
        (grant) => grant.roleId !== input.roleId,
      )
      transaction
        .update(sessions)
        .set({ autoApproveWriteGrantsJson: JSON.stringify(nextGrants), updatedAt: now })
        .where(eq(sessions.id, input.sessionId))
        .run()
    }
  })
  return host.metadataPatch(input.sessionId)
}

export type BeginDelegatedSpecialistRunResult =
  | {
      readonly ok: true
      readonly run: AgentRun
      readonly executionRole: SessionRole
      readonly delegatedWorkflowSources?: DelegatedWorkflowSources | undefined
      readonly delegation: StoredRoleDelegationRecord
      readonly resumeNativeSessionId?: string | undefined
      readonly patch?: ConversationPatch | undefined
    }
  | {
      readonly ok: false
      readonly reason:
        | 'role_changed'
        | 'reapproval_required'
        | 'write_forbidden'
        | 'plan_superseded'
      readonly delegation: StoredRoleDelegationRecord
      readonly patch: ConversationPatch
    }

/**
 * Atomically transitions a queued/approved delegation into a running specialist `agent_runs` row
 * reusing `root_user_message_id` with ZERO pseudo user messages (Invariants I3, I6, I12).
 */
export function beginDelegatedSpecialistRun(
  host: ConversationRepositoryHost,
  input: {
    readonly delegationId: string
    readonly runId?: string | undefined
    readonly effectivePermissionMode?: SessionPermissionMode | undefined
    readonly handoffSourceRefs?: ReadonlyArray<HandoffSourceRef> | undefined
    readonly authorization:
      | { readonly mode: 'user_approved'; readonly isGitRepo?: boolean | undefined }
      | { readonly mode: 'auto'; readonly isGitRepo: boolean }
  },
): BeginDelegatedSpecialistRunResult {
  const handoffSourceIds = JSON.stringify(input.handoffSourceRefs ?? [])
  if (Buffer.byteLength(handoffSourceIds, 'utf8') > HANDOFF_SOURCE_IDS_BYTES) {
    throw new HandoffTooLargeError('The required Agent context is too large to save safely.')
  }
  const expectedStatus =
    input.authorization.mode === 'user_approved' ? 'approved' : 'queued_on_turn'
  const created = host.database.transaction((transaction) => {
    const delegation = transaction
      .select()
      .from(roleDelegations)
      .where(eq(roleDelegations.id, input.delegationId))
      .get()
    if (!delegation) {
      throw new RunOperationConflictError('The delegation is no longer available.')
    }
    if (delegation.status !== expectedStatus || delegation.specialistRunId !== null) {
      throw new RunOperationConflictError('This delegation has already started or settled.')
    }
    if (findRestartPausedWorkflowTaskForDelegation(host, transaction, delegation)) {
      throw new RunOperationConflictError(
        'Collaboration is paused after restart. Continue planning before running this delegation.',
      )
    }

    const { parentRun, cancelled: stale } = checkDelegationParent(host, transaction, delegation)
    if (stale)
      return { kind: 'blocked' as const, reason: 'plan_superseded' as const, delegation: stale }

    const activeRuns = transaction
      .select({
        id: agentRuns.id,
        fanoutBatchId: agentRuns.fanoutBatchId,
        turnWriteAccess: agentRuns.turnWriteAccess,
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
    const isParallelReadOnlyFanout =
      Boolean(delegation.fanoutBatchId) && delegation.turnWriteAccess === 'read_only'
    if (activeRuns.length > 0) {
      const compatibleFanout =
        isParallelReadOnlyFanout &&
        activeRuns.length < MAX_DELEGATED_READ_ONLY_CONCURRENCY &&
        activeRuns.every(
          (r) => r.fanoutBatchId === delegation.fanoutBatchId && r.turnWriteAccess === 'read_only',
        )
      if (!compatibleFanout) {
        throw new RunOperationConflictError('This Session already has an active Run.')
      }
    }

    if (
      parentRun &&
      (parentRun.nativeEffectsState === 'pending' || parentRun.nativeEffectsState === 'unknown')
    ) {
      throw new RunOperationConflictError(
        'Wait for Lead background work to settle before starting delegation.',
      )
    }

    const session = transaction
      .select({
        id: sessions.id,
        status: sessions.status,
        parentSessionId: sessions.parentSessionId,
        settingsRevision: sessions.settingsRevision,
      })
      .from(sessions)
      .where(eq(sessions.id, delegation.sessionId))
      .get()
    if (!session || session.status === 'archived') {
      throw new RunOperationConflictError('The Session is unavailable.')
    }

    const now = new Date().toISOString()

    // Defence-in-depth (I3 / I6): enforce stage-based delegation policy independently of Lead's own
    // physical read-only toggle (so read-only Lead can delegate to @coder in normal chat / implement /
    // repair / open collaborate, while /plan stays read-only-only and /review/reply stay none).
    const parentPolicy = parentRun
      ? resolveParentRunDelegationPolicyTx(host, parentRun, session.parentSessionId !== null)
      : 'none'
    if (
      parentPolicy === 'none' ||
      (parentPolicy === 'read_only_only' && delegation.capability === 'write')
    ) {
      const blocked = transaction
        .update(roleDelegations)
        .set({
          status: 'cancelled',
          declineReason: 'write_role_forbidden_in_plan',
          resumeClaimedAt: now,
          updatedAt: now,
        })
        .where(
          and(eq(roleDelegations.id, delegation.id), eq(roleDelegations.status, expectedStatus)),
        )
        .returning()
        .get()
      clearAwaitingDelegationOnPlanTx(
        host,
        delegation.sessionId,
        [delegation.id],
        'user',
        `File-editing delegation to @${delegation.targetRoleSlug} is blocked during read-only planning. Continue planning when ready.`,
      )
      return {
        kind: 'blocked' as const,
        reason: 'write_forbidden' as const,
        delegation: blocked ?? delegation,
      }
    }

    // Re-check late-recovered Plan, workflow decision, or newer accepted workflow input before launch (F2-F2 / G3b-2).
    const parentWfTurn = transaction
      .select({
        taskId: workflowTurns.taskId,
        stage: workflowTurns.stage,
        inputSequence: workflowTurns.inputSequence,
        state: workflowTurns.stateJson,
        planBodyId: workflowTurns.planBodyId,
        planNativeId: workflowTurns.planNativeId,
        verdict: workflowTurns.verdict,
      })
      .from(workflowTurns)
      .where(eq(workflowTurns.runId, delegation.parentRunId))
      .get()
    const currentTaskForLaunch = parentWfTurn
      ? collaboration(host, delegation.sessionId)
      : undefined
    const pendingTaskInput =
      parentWfTurn && currentTaskForLaunch && currentTaskForLaunch.id === parentWfTurn.taskId
        ? transaction
            .select({ id: collaborationInputs.id })
            .from(collaborationInputs)
            .where(
              and(
                eq(collaborationInputs.sessionId, delegation.sessionId),
                eq(collaborationInputs.taskId, parentWfTurn.taskId),
                eq(collaborationInputs.state, 'accepted'),
              ),
            )
            .limit(1)
            .get()
        : undefined
    const workflowInputSuperseded = Boolean(
      parentWfTurn &&
      currentTaskForLaunch &&
      currentTaskForLaunch.id === parentWfTurn.taskId &&
      (currentTaskForLaunch.inputSequence !== parentWfTurn.inputSequence || pendingTaskInput),
    )
    const parentPlanSuperseded =
      workflowInputSuperseded ||
      (parentWfTurn !== undefined &&
        (parentWfTurn.planBodyId !== null ||
          parentWfTurn.planNativeId !== null ||
          parentWfTurn.verdict !== null)) ||
      host.workflowPlanSettled(delegation.parentRunId) ||
      host.workflowPlanCaptureFailed(delegation.parentRunId) ||
      host.workflowInputResult(delegation.parentRunId) !== undefined ||
      host.workflowPlanHasUnansweredInput(delegation.parentRunId)
    if (parentPlanSuperseded) {
      const currentTask = currentTaskForLaunch ?? collaboration(host, delegation.sessionId)
      const cleared = supersedeUnstartedDelegationsForParentRun(
        host,
        delegation.parentRunId,
        currentTask,
        workflowInputSuperseded ? 'superseded_by_user_input' : 'superseded_by_plan_submission',
      )
      if (cleared && currentTask) {
        currentTask.revision += 1
        saveCollaboration(host, currentTask)
      }
      const cancelled = transaction
        .select()
        .from(roleDelegations)
        .where(eq(roleDelegations.id, delegation.id))
        .get()
      return {
        kind: 'blocked' as const,
        reason: 'plan_superseded' as const,
        delegation: cancelled ?? delegation,
      }
    }

    const activeRole = resolveDelegationRoleTx(transaction, delegation)
    if (!activeRole) {
      return {
        kind: 'blocked' as const,
        reason: 'role_changed' as const,
        delegation: cancelStaleRoleDelegationTx(host, transaction, delegation, expectedStatus, now),
      }
    }

    // Re-verify auto-approval policies, final CWD Git status & per-message quota atomically (I12).
    const isClarificationResume =
      parseStoredClarification(delegation.clarificationJson)?.status === 'answered'
    if (input.authorization.mode === 'user_approved' && !isClarificationResume) {
      const liveIsGitRepo = input.authorization.isGitRepo ?? true
      const requiredApprovalKind = evaluateRequiredApprovalKindTx(
        transaction,
        delegation,
        liveIsGitRepo,
      )
      const reverted = reclassifyApprovalTx(transaction, delegation, requiredApprovalKind, now)
      if (reverted)
        return {
          kind: 'blocked' as const,
          reason: 'reapproval_required' as const,
          delegation: reverted,
        }
    }
    if (input.authorization.mode === 'auto') {
      if (
        delegation.turnWriteAccess === 'write' &&
        hasUnsettledPersistentBindingWork(host, delegation.sessionId, delegation.targetRoleId)
      ) {
        throw new RunOperationConflictError(
          'Wait for target role background work to settle before automatic write delegation.',
        )
      }
      const requiredApprovalKind = evaluateRequiredApprovalKindTx(
        transaction,
        delegation,
        input.authorization.isGitRepo,
      )
      if (requiredApprovalKind) {
        const reverted = transaction
          .update(roleDelegations)
          .set({
            status: 'awaiting_approval',
            approvalKind: requiredApprovalKind,
            updatedAt: now,
          })
          .where(
            and(
              eq(roleDelegations.id, delegation.id),
              eq(roleDelegations.status, 'queued_on_turn'),
            ),
          )
          .returning()
          .get()
        return {
          kind: 'blocked' as const,
          reason: 'reapproval_required' as const,
          delegation: reverted ?? delegation,
        }
      }
    }

    const revRow = transaction
      .select({
        leadAgentId: sessionSettingsRevisions.leadAgentId,
        leadPermissionMode: sessionSettingsRevisions.leadPermissionMode,
      })
      .from(sessionSettingsRevisions)
      .where(
        and(
          eq(sessionSettingsRevisions.sessionId, delegation.sessionId),
          eq(sessionSettingsRevisions.revision, session.settingsRevision),
        ),
      )
      .get()
    if (!revRow) {
      throw new RunOperationConflictError('The Session Lead settings revision is unavailable.')
    }

    const runId = input.runId ?? randomUUID()
    const turnWriteAccess = delegation.turnWriteAccess
    // Clamp permissionMode to 'ask' strictly for frozen workflow stages (e.g. /plan draft)
    // and Side Chats; custom read-only roles outside frozen stages inherit leadPermissionMode.
    const parentAuth = host.collaborationTurnAuthorization(delegation.parentRunId)
    if (
      parentAuth &&
      (parentAuth.runId !== delegation.parentRunId ||
        parentAuth.stage !== parentWfTurn?.stage ||
        parentAuth.taskId !== parentWfTurn.taskId ||
        parentAuth.inputSequence !== parentWfTurn.inputSequence ||
        input.handoffSourceRefs?.length)
    )
      throw new RunOperationConflictError(
        'Workflow delegation requires the exact frozen source scope.',
      )
    const isStrictFrozen =
      session.parentSessionId !== null ||
      parentAuth?.replyIntentBasis?.kind === 'ask_only' ||
      Boolean(parentAuth && !['implement', 'repair', 'collaborate'].includes(parentAuth.stage)) ||
      Boolean(parentWfTurn && !['implement', 'repair', 'collaborate'].includes(parentWfTurn.stage))
    const computedPermissionMode: SessionPermissionMode = isStrictFrozen
      ? 'ask'
      : delegationPermissionMode(
          revRow.leadPermissionMode ?? defaultLeadPermissionMode(activeRole.agentId),
          parentRun.permissionMode,
        )
    const policy = resolveRoleExecutionPolicy({
      roleId: activeRole.id,
      capability: activeRole.capability,
      turnWriteAccess,
      invocation: {
        kind: 'delegated',
        resumeDelegationId:
          delegation.resumeFromDelegationId ?? delegation.resumeFromRunId ?? undefined,
      },
      isSideChat: session.parentSessionId !== null,
      strictFrozenReadOnly: isStrictFrozen,
      collaborationStage: parentAuth?.stage,
    })
    if (!policy.ok) {
      throw new RunOperationConflictError(policy.message)
    }
    const effectiveContextMode: ContextMode = policy.contextMode
    const rolePersistence = policy.rolePersistence
    const existingTargetContext =
      rolePersistence === 'ephemeral_cold'
        ? undefined
        : host.nativeContext(delegation.sessionId, activeRole.agentId, activeRole.id)
    let resumeNativeSessionId: string | undefined
    let resumeSourceRunId: string | null = null
    if (delegation.resumeFromDelegationId || delegation.resumeFromRunId) {
      const resolvedResume = resolveDelegationResumeTargetTx(transaction, {
        sessionId: delegation.sessionId,
        resumeFromDelegationId: delegation.resumeFromDelegationId,
        resumeFromRunId: delegation.resumeFromRunId,
        targetRole: {
          id: activeRole.id,
          slug: activeRole.slug,
          agentId: activeRole.agentId,
          capability: activeRole.capability,
        },
        excludeDelegationId: delegation.id,
        excludeRunId: runId,
      })
      if (!resolvedResume.ok) {
        throw new RunOperationConflictError(resolvedResume.message)
      }
      resumeNativeSessionId = resolvedResume.nativeSessionId
      resumeSourceRunId = resolvedResume.sourceRunId
    }
    let bindingGeneration =
      rolePersistence === 'ephemeral_cold' ? 1 : (existingTargetContext?.bindingGeneration ?? 1)
    if (rolePersistence === 'persistent') {
      supersedeUnconfirmedNativeRebuildsTx(transaction, delegation.sessionId, activeRole.id, now)
    }
    if (rolePersistence === 'persistent' && existingTargetContext) {
      if (existingTargetContext.state === 'missing') {
        const nextGen =
          existingTargetContext.nativeSessionId !== undefined
            ? bindingGeneration + 1
            : bindingGeneration
        bindingGeneration = nextGen
        transaction
          .update(nativeAgentContexts)
          .set(
            buildResetRoleNativeContextValues(activeRole.agentId, nextGen, now, {
              state: 'superseded',
            }),
          )
          .where(
            and(
              eq(nativeAgentContexts.sessionId, delegation.sessionId),
              eq(nativeAgentContexts.roleId, activeRole.id),
            ),
          )
          .run()
      } else if (
        existingTargetContext.continuationState === 'recovery_required' ||
        existingTargetContext.recoveryFailureKind !== undefined ||
        existingTargetContext.recoveryReason !== undefined ||
        existingTargetContext.recoveryAction !== undefined
      ) {
        transaction
          .update(nativeAgentContexts)
          .set({
            ...(existingTargetContext.continuationState === 'recovery_required'
              ? { continuationState: 'ready' as const }
              : {}),
            recoveryFailureKind: null,
            recoveryFailureMessage: null,
            recoveryReason: null,
            recoveryAction: null,
            updatedAt: now,
          })
          .where(
            and(
              eq(nativeAgentContexts.sessionId, delegation.sessionId),
              eq(nativeAgentContexts.roleId, activeRole.id),
            ),
          )
          .run()
      }
    }

    transaction
      .insert(agentRuns)
      .values({
        id: runId,
        sessionId: delegation.sessionId,
        userMessageId: delegation.rootUserMessageId,
        agentId: activeRole.agentId,
        roleId: activeRole.id,
        roleSlug: activeRole.slug,
        roleDisplayName: activeRole.displayName,
        roleCapability: activeRole.capability,
        rolePersistence,
        turnWriteAccess,
        contextMode: effectiveContextMode,
        delegationId: delegation.id,
        resumeFromRunId: resumeSourceRunId,
        nativeThreadPersisted: policy.persistNativeThread,
        fanoutBatchId: isParallelReadOnlyFanout ? delegation.fanoutBatchId : null,
        status: 'starting',
        bindingGeneration,
        nativeEffectsState: 'not_dispatched',
        attemptCount: 1,
        settingsRevision: session.settingsRevision,
        permissionMode: computedPermissionMode,
        model: activeRole.model,
        effort: activeRole.effort,
        speed: activeRole.speed ?? 'native',
        handoffSourceIds,
        handoffMessageCount: input.handoffSourceRefs?.length ?? 0,
        createdAt: now,
        updatedAt: now,
      })
      .run()
    const delegatedWorkflowSources =
      parentAuth && parentWfTurn
        ? freezeDelegatedWorkflowSources(
            host,
            runId,
            delegation.sessionId,
            parentAuth,
            parentWfTurn.state,
          )
        : undefined
    if (input.handoffSourceRefs?.length)
      throw new RunOperationConflictError('Delegated roles cannot inherit chat handoff grants.')
    const updatedDelegation = transaction
      .update(roleDelegations)
      .set({
        status: 'running',
        specialistRunId: runId,
        rolePersistence,
        contextMode: effectiveContextMode,
        updatedAt: now,
      })
      .where(
        and(
          eq(roleDelegations.id, delegation.id),
          eq(roleDelegations.status, expectedStatus),
          isNull(roleDelegations.specialistRunId),
        ),
      )
      .returning()
      .get()
    if (!updatedDelegation) {
      throw new RunOperationConflictError('This delegation was claimed concurrently.')
    }

    transaction
      .update(sessions)
      .set({ status: 'discussing', updatedAt: now })
      .where(eq(sessions.id, delegation.sessionId))
      .run()

    appendAgentEvent(transaction, {
      sessionId: delegation.sessionId,
      runId,
      eventType: 'delegation.specialist_started',
      payload: JSON.stringify({
        delegationId: delegation.id,
        targetRoleId: activeRole.id,
        targetRoleSlug: activeRole.slug,
        targetRoleRevision: activeRole.definitionRevision,
        capability: activeRole.capability,
      }),
      createdAt: now,
    })

    const startedRun = host.findRun(runId)
    if (!startedRun) {
      throw new RunOperationConflictError('The delegated specialist Run could not be loaded.')
    }
    return {
      kind: 'started' as const,
      run: startedRun,
      executionRole: activeRole,
      delegatedWorkflowSources,
      delegation: updatedDelegation,
      ...(resumeNativeSessionId !== undefined ? { resumeNativeSessionId } : {}),
    }
  })

  if (created.kind === 'blocked') {
    return {
      ok: false,
      reason: created.reason,
      delegation: toDelegationRecord(created.delegation),
      patch: host.metadataPatch(created.delegation.sessionId, {
        fanoutBatchId: created.delegation.fanoutBatchId ?? undefined,
      }),
    }
  }

  let patch: ConversationPatch | undefined
  try {
    patch = host.runPatch(created.run.id)
  } catch {
    try {
      patch = host.metadataPatch(created.delegation.sessionId)
    } catch {
      patch = undefined
    }
  }
  return {
    ok: true,
    run: created.run,
    executionRole: created.executionRole,
    delegatedWorkflowSources: created.delegatedWorkflowSources,
    delegation: toDelegationRecord(created.delegation),
    ...(created.resumeNativeSessionId !== undefined
      ? { resumeNativeSessionId: created.resumeNativeSessionId }
      : {}),
    patch,
  }
}

export function settleDelegatedSpecialistRun(
  host: ConversationRepositoryHost,
  input: {
    readonly delegationId: string
    readonly status: 'completed' | 'failed' | 'cancelled'
    readonly outcomeKind?: DelegationOutcomeKind | undefined
    readonly outcomeCode?: DelegationOutcomeCode | undefined
    readonly repoModifiedPaths?: readonly string[] | undefined
    readonly repoModifiedPathHashes?: readonly string[] | undefined
    readonly repoModifiedTotalCount?: number | undefined
    readonly expectedSpecialistRunId?: string | undefined
    readonly unansweredLead?: true
    readonly resultSummary?: string | undefined
    readonly declineReason?: string | undefined
    readonly suppressLeadResume?: boolean | undefined
    readonly pauseNotice?: string | undefined
  },
): {
  readonly updated: boolean
  readonly evidenceUpdated?: boolean | undefined
  readonly delegationOutcome?: DelegationOutcome | undefined
  readonly delegation?: StoredRoleDelegationRecord | undefined
  readonly patch?: ConversationPatch | undefined
} {
  const settled = host.database.transaction((transaction) => {
    const now = new Date().toISOString()
    const summary =
      input.resultSummary !== undefined
        ? input.resultSummary.trim().slice(0, MAX_RESULT_SUMMARY_CHARS) || null
        : undefined
    const existingRow = transaction
      .select({
        capability: roleDelegations.capability,
        id: roleDelegations.id,
        parentRunId: roleDelegations.parentRunId,
        nativeCallId: roleDelegations.nativeCallId,
        resumeClaimedAt: roleDelegations.resumeClaimedAt,
        sessionId: roleDelegations.sessionId,
        status: roleDelegations.status,
        specialistRunId: roleDelegations.specialistRunId,
        clarificationJson: roleDelegations.clarificationJson,
        repoModifiedPathsJson: roleDelegations.repoModifiedPathsJson,
      })
      .from(roleDelegations)
      .where(eq(roleDelegations.id, input.delegationId))
      .get()
    if (!existingRow) return undefined
    // Bind specialist-run settlement strictly to the active specialistRunId so a replayed callback
    // from an earlier clarification attempt (Run A) can never settle `approved` or Run B!
    if (
      input.expectedSpecialistRunId &&
      existingRow.specialistRunId !== input.expectedSpecialistRunId
    ) {
      return undefined
    }
    const existingClarStatus = parseStoredClarification(existingRow.clarificationJson)?.status
    // Only the clarification owner may finish a parked attempt without an
    // answer. A replayed specialist callback must remain evidence-only.
    if (
      input.unansweredLead &&
      (!input.expectedSpecialistRunId ||
        input.status !== 'completed' ||
        input.outcomeKind !== 'blocked' ||
        existingRow.status !== 'running' ||
        existingRow.resumeClaimedAt !== null ||
        existingClarStatus !== 'pending_lead')
    )
      return undefined
    if (input.unansweredLead && cancelSupersededClarificationTx(host, transaction, existingRow)) {
      const row = transaction
        .select()
        .from(roleDelegations)
        .where(eq(roleDelegations.id, input.delegationId))
        .get()!
      return { kind: 'settled' as const, row }
    }
    const awaitingClarification =
      existingClarStatus === 'pending_lead' || existingClarStatus === 'pending_user'
    // A specialist turn that ended in `pending_lead`/`pending_user` has NOT finished the
    // delegation; replaying its completion callback must never settle `completed`/`failed` or
    // emit `delegation.completed` (only idempotently merge Layer-3 Git evidence). Explicit Stop
    // cancellation (`status === 'cancelled'`) still cancels and strips pending prompts.
    if (awaitingClarification && input.status !== 'cancelled' && !input.unansweredLead) {
      if (input.repoModifiedPaths?.length || input.repoModifiedPathHashes?.length) {
        const merged = mergeDelegationRepoModifiedPathsTx(
          transaction,
          input.delegationId,
          input.repoModifiedPaths ?? [],
          input.repoModifiedTotalCount,
          input.expectedSpecialistRunId,
          input.repoModifiedPathHashes,
        )
        if (merged.updated && merged.sessionId) {
          return { kind: 'evidence_only' as const, sessionId: merged.sessionId }
        }
      }
      return undefined
    }
    const mergedEvidence =
      input.repoModifiedPaths !== undefined
        ? mergeStoredRepoModifiedEvidence(
            existingRow.repoModifiedPathsJson,
            input.repoModifiedPaths,
            input.repoModifiedTotalCount,
            input.repoModifiedPathHashes,
          )
        : undefined
    const suppressResume = input.status === 'cancelled' || input.suppressLeadResume === true
    const suppressFailureReason =
      input.suppressLeadResume === true && input.status !== 'cancelled'
        ? (
            input.pauseNotice ??
            input.declineReason ??
            'Delegated changes could not be recorded safely.'
          )
            .trim()
            .slice(0, MAX_DELEGATION_RESUME_FAILURE_REASON_CHARS)
        : undefined
    // The settlement trigger drops the last active role snapshot. An unreadable
    // first answer can still reopen that exact role revision for clarification.
    const pausedReader =
      input.declineReason === 'specialist_tail_unavailable' &&
      existingRow.capability === 'read_only' &&
      !existingClarStatus
        ? transaction
            .select()
            .from(roleDelegations)
            .where(eq(roleDelegations.id, input.delegationId))
            .get()
        : undefined
    const frozenRole = pausedReader && resolveDelegationRoleTx(transaction, pausedReader)
    const allowedStatuses = input.expectedSpecialistRunId
      ? (['running'] as const)
      : (['queued_on_turn', 'awaiting_approval', 'approved', 'running'] as const)
    const row = transaction
      .update(roleDelegations)
      .set({
        status: input.status,
        ...(input.unansweredLead || (input.status === 'cancelled' && awaitingClarification)
          ? { clarificationJson: null }
          : {}),
        ...(input.outcomeKind !== undefined ? { outcomeKind: input.outcomeKind } : {}),
        outcomeCode:
          existingRow.capability === 'write' &&
          input.expectedSpecialistRunId &&
          input.status === 'completed' &&
          input.outcomeKind === 'blocked' &&
          input.outcomeCode === 'brief_conflict'
            ? input.outcomeCode
            : null,
        ...(mergedEvidence !== undefined ? { repoModifiedPathsJson: mergedEvidence.json } : {}),
        ...(summary !== undefined ? { resultSummary: summary } : {}),
        ...(input.declineReason !== undefined
          ? { declineReason: input.declineReason.slice(0, 160) }
          : {}),
        ...(suppressResume ? { resumeClaimedAt: now } : {}),
        ...(suppressFailureReason
          ? { resumeFailedAt: now, resumeFailureReason: suppressFailureReason }
          : {}),
        updatedAt: now,
      })
      .where(
        and(
          eq(roleDelegations.id, input.delegationId),
          inArray(roleDelegations.status, [...allowedStatuses]),
          ...(input.unansweredLead
            ? [
                isNull(roleDelegations.resumeClaimedAt),
                sql`json_extract(${roleDelegations.clarificationJson}, '$.status')='pending_lead'`,
              ]
            : input.status !== 'cancelled'
              ? [
                  sql`(${roleDelegations.clarificationJson} IS NULL OR json_extract(${roleDelegations.clarificationJson}, '$.status') NOT IN ('pending_lead', 'pending_user'))`,
                ]
              : []),
          ...(input.expectedSpecialistRunId
            ? [eq(roleDelegations.specialistRunId, input.expectedSpecialistRunId)]
            : []),
        ),
      )
      .returning()
      .get()
    if (!row) {
      // If Stop won the status CAS while our end-of-run Git snapshot was in flight, still merge
      // observed workspace mutation evidence for THIS exact specialistRunId without altering `cancelled`.
      if (
        existingRow.status === 'cancelled' &&
        (input.repoModifiedPaths?.length || input.repoModifiedPathHashes?.length)
      ) {
        const merged = mergeDelegationRepoModifiedPathsTx(
          transaction,
          input.delegationId,
          input.repoModifiedPaths ?? [],
          input.repoModifiedTotalCount,
          input.expectedSpecialistRunId,
          input.repoModifiedPathHashes,
        )
        if (merged.updated && merged.sessionId) {
          return { kind: 'evidence_only' as const, sessionId: merged.sessionId }
        }
      }
      return undefined
    }
    if (input.status === 'cancelled') {
      if (input.declineReason === 'loop_breaker_paused') {
        appendAgentEvent(transaction, {
          sessionId: row.sessionId,
          runId: row.specialistRunId ?? row.parentRunId,
          eventType: 'delegation.breaker_paused',
          payload: JSON.stringify({
            delegationId: row.id,
            ...(row.fanoutBatchId ? { fanoutBatchId: row.fanoutBatchId } : {}),
            reason: 'loop_breaker_paused',
          }),
          createdAt: now,
        })
      }
      const pauseReason = input.declineReason === 'user_stopped' ? 'stopped' : 'user'
      const reasonText =
        input.declineReason === 'role_definition_changed'
          ? 'because the role settings changed'
          : input.declineReason === 'lead_turn_not_completed'
            ? 'because the Lead turn did not finish'
            : input.declineReason === 'superseded_by_plan_submission'
              ? 'because a Plan was submitted'
              : 'before completion'
      repointOrClearAwaitingDelegationOnPlanTx(
        host,
        transaction,
        row.sessionId,
        [{ id: row.id, fanoutBatchId: row.fanoutBatchId }],
        pauseReason,
        pauseReason === 'user'
          ? `Delegation to @${row.targetRoleSlug} was cancelled ${reasonText}. Continue planning when ready.`
          : undefined,
      )
    } else if (input.suppressLeadResume === true) {
      if (row.fanoutBatchId && suppressFailureReason) {
        transaction
          .update(roleDelegations)
          .set({
            resumeClaimedAt: now,
            resumeFailedAt: now,
            resumeFailureReason: suppressFailureReason,
            updatedAt: now,
          })
          .where(
            and(
              eq(roleDelegations.sessionId, row.sessionId),
              eq(roleDelegations.fanoutBatchId, row.fanoutBatchId),
              inArray(roleDelegations.status, ['completed', 'declined', 'failed']),
              isNull(roleDelegations.resumeClaimedAt),
              isNull(roleDelegations.resumeLeadRunId),
            ),
          )
          .run()
      }
      clearAwaitingDelegationOnPlanTx(
        host,
        row.sessionId,
        [row.id],
        'failure',
        input.pauseNotice ?? input.declineReason,
      )
      appendAgentEvent(transaction, {
        sessionId: row.sessionId,
        runId: row.specialistRunId ?? row.parentRunId,
        eventType: 'delegation.lead_resume_failed',
        payload: JSON.stringify({
          delegationId: row.id,
          reason: (input.pauseNotice ?? input.declineReason ?? 'resume_suppressed').slice(0, 240),
        }),
        createdAt: now,
      })
    }
    if (frozenRole)
      transaction
        .insert(delegationRoleSnapshots)
        .values({
          sessionId: row.sessionId,
          roleId: row.targetRoleId,
          revision: row.targetRoleRevision,
          roleJson: JSON.stringify(frozenRole),
        })
        .onConflictDoNothing()
        .run()
    const delegationOutcome =
      row.outcomeCode === 'brief_conflict' && row.specialistRunId
        ? briefConflictOutcome(
            transaction,
            row,
            row.specialistRunId,
            countRootDelegationUsage(host, row.sessionId, row.rootUserMessageId).writeUsed,
          )
        : undefined
    appendAgentEvent(transaction, {
      sessionId: row.sessionId,
      runId: row.specialistRunId ?? row.parentRunId,
      eventType: `delegation.${input.status}`,
      payload: JSON.stringify({
        delegationOutcome,
        delegationId: row.id,
        targetRoleSlug: row.targetRoleSlug,
        ...(input.declineReason ? { reason: input.declineReason } : {}),
      }),
      createdAt: now,
    })
    return { kind: 'settled' as const, row, delegationOutcome }
  })
  if (!settled) return { updated: false }
  if (settled.kind === 'evidence_only') {
    return {
      updated: false,
      evidenceUpdated: true,
      patch: host.metadataPatch(settled.sessionId),
    }
  }
  return {
    updated: true,
    delegation: toDelegationRecord(settled.row),
    delegationOutcome: settled.delegationOutcome,
    patch: host.metadataPatch(settled.row.sessionId, {
      fanoutBatchId: settled.row.fanoutBatchId ?? undefined,
      ...(settled.row.specialistRunId ? { extraRunIds: [settled.row.specialistRunId] } : {}),
    }),
  }
}

/**
 * Merges observed Layer-3 read-only workspace modifications onto an already-started delegation
 * (including one cancelled by Stop while still unwinding) without changing status or reopening
 * Lead resumption.
 */
