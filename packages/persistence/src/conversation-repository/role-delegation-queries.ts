import { and, asc, desc, eq, inArray, isNotNull, isNull, ne, or, sql } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'

import {
  buildBoundedDelegationSummary,
  defaultDelegationContextMode,
  defaultLeadPermissionMode,
  DELEGATION_READ_ONLY_AUTO_LIMIT,
  DELEGATION_READ_ONLY_MAX_LIMIT,
  DELEGATION_WRITE_MAX_LIMIT,
  isCollaborationOpenMode,
  LEAD_ROLE_ID,
  MAX_PARALLEL_READ_ONLY_FANOUT,
  delegateRoleInputSchema,
  delegationClarificationSchema,
  deriveRolePersistence,
  resolveLeadDelegationPolicy,
  writeApprovalGrantSchema,
  type AgentRun,
  type CollaborationTask,
  type ContextMode,
  type ConversationPatch,
  type DelegateRoleResult,
  type DelegationClarification,
  type DelegationQuotaSnapshot,
  type LeadDelegationPolicy,
  type RevokeDelegationPolicyInput,
  type RoleDelegationApprovalKind,
  type RoleDelegationDecision,
  type RoleDelegationSummary,
  type SessionPermissionMode,
  type WriteApprovalGrant,
} from '@pact/contracts'

import type { ConversationRepositoryHost } from './context.js'
import type { EnqueueRoleDelegationInput, HandoffSourceRef } from './types.js'

import { appendAgentEvent } from '../agent-event-journal.js'
import {
  agentEventJournal,
  agentRuns,
  collaborationInputs,
  conversationInputBatches,
  conversationMessages,
  conversationRunSourceRefs,
  roleDelegations,
  sessionRoles,
  sessions,
  sessionSettingsRevisions,
  workflowTurns,
} from '../schema/index.js'
import { assertSessionAvailable } from '../workspace-archive-repository.js'
import { collaboration } from './collaboration-document-queries.js'
import { saveCollaboration } from './collaboration-stage-queries.js'
import { quotedSource } from './handoff-source-queries.js'
import {
  activeRunStatuses,
  HANDOFF_SOURCE_IDS_BYTES,
  HandoffTooLargeError,
  RunOperationConflictError,
} from './types.js'

const MAX_NATIVE_CALL_ID_CHARS = 256
const MAX_RESULT_SUMMARY_CHARS = 240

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

export interface StoredRoleDelegationRecord extends RoleDelegationSummary {
  readonly nativeCallId: string
  readonly rolePersistence: 'persistent' | 'ephemeral_cold'
  readonly contextMode: ContextMode
  readonly contextRefs: string[]
  readonly suggestedPaths: string[]
  readonly resultSummary: string | null
  readonly resumeClaimedAt: string | null
}

function parseJsonStringArray(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : []
  } catch {
    return []
  }
}

function parseWriteApprovalGrants(raw: string): WriteApprovalGrant[] {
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

function parseStoredClarification(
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

export function toDelegationSummary(
  row: typeof roleDelegations.$inferSelect,
): RoleDelegationSummary {
  const clarification = parseStoredClarification(row.clarificationJson)
  return buildBoundedDelegationSummary({
    ...row,
    ...(clarification ? { clarification } : {}),
  })
}

export function toDelegationRecord(
  row: typeof roleDelegations.$inferSelect,
): StoredRoleDelegationRecord {
  const clarification = parseStoredClarification(row.clarificationJson)
  return {
    ...toDelegationSummary(row),
    goal: row.goal,
    doneCriteria: row.doneCriteria,
    ...(row.declineReason !== null ? { declineReason: row.declineReason } : {}),
    ...(clarification ? { clarification } : {}),
    nativeCallId: row.nativeCallId,
    rolePersistence: row.rolePersistence,
    contextMode: row.contextMode ?? defaultDelegationContextMode(row.capability),
    contextRefs: parseJsonStringArray(row.contextRefsJson),
    suggestedPaths: parseJsonStringArray(row.suggestedPathsJson),
    resultSummary: row.resultSummary,
    resumeClaimedAt: row.resumeClaimedAt,
  }
}

type DbHandle = ConversationRepositoryHost['database']

function parseStoredDocumentList(raw: string | null | undefined): unknown[] {
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function mergeStoredDocumentEntries(
  existing: readonly unknown[],
  incoming: readonly unknown[],
): string {
  const seenIds = new Set<string>()
  const merged: unknown[] = []
  for (const entry of [...existing, ...incoming]) {
    if (!entry || typeof entry !== 'object') continue
    const source: unknown = Reflect.get(entry, 'source')
    const id = source && typeof source === 'object' ? Reflect.get(source, 'id') : undefined
    if (typeof id === 'string') {
      if (seenIds.has(id)) continue
      seenIds.add(id)
    }
    merged.push(entry)
  }
  return JSON.stringify(merged)
}

/**
 * Ensures delegated specialist and resumed Lead runs hold a complete frozen batch grant
 * (including `user_information` and sealed message documents) for their shared `rootUserMessageId`
 * whenever that user message created an input batch, even if the persistent role synced past it.
 */
export function ensureRootUserBatchGrantTx(
  host: ConversationRepositoryHost,
  transaction: DbHandle,
  runId: string,
  sessionId: string,
  rootUserMessageId: string,
): void {
  const rootBatch = host.inputBatchForMessage(sessionId, rootUserMessageId)
  if (!rootBatch) return
  const existing = transaction
    .select({
      batchId: conversationRunSourceRefs.batchId,
      documentsJson: conversationRunSourceRefs.documentsJson,
      sourceRevision: conversationRunSourceRefs.sourceRevision,
    })
    .from(conversationRunSourceRefs)
    .where(
      and(
        eq(conversationRunSourceRefs.runId, runId),
        eq(conversationRunSourceRefs.sourceMessageId, rootUserMessageId),
      ),
    )
    .get()
  const rootMessage = transaction
    .select({
      contentRevision: conversationMessages.contentRevision,
      runId: conversationMessages.runId,
    })
    .from(conversationMessages)
    .where(
      and(
        eq(conversationMessages.id, rootUserMessageId),
        eq(conversationMessages.sessionId, sessionId),
      ),
    )
    .get()
  if (!rootMessage) return

  let quotedDocs: unknown[] = []
  let sourceRevision = existing?.sourceRevision ?? rootMessage.contentRevision
  let batchId = rootBatch.id
  if (rootMessage.runId) {
    const quoted = quotedSource(host, sessionId, rootUserMessageId)
    quotedDocs = parseStoredDocumentList(quoted.documentsJson)
    sourceRevision = quoted.sourceRevision
    batchId = quoted.batchId ?? rootBatch.id
  } else {
    const batchRow = transaction
      .select({
        bodyDocumentJson: conversationInputBatches.bodyDocumentJson,
        userInformationDocumentJson: conversationInputBatches.userInformationDocumentJson,
      })
      .from(conversationInputBatches)
      .where(eq(conversationInputBatches.id, rootBatch.id))
      .get()
    if (batchRow?.bodyDocumentJson) {
      quotedDocs.push({ key: 'message', source: JSON.parse(batchRow.bodyDocumentJson) })
    }
    if (batchRow?.userInformationDocumentJson) {
      quotedDocs.push({
        key: 'user_information',
        source: JSON.parse(batchRow.userInformationDocumentJson),
      })
    }
  }

  const mergedDocumentsJson = mergeStoredDocumentEntries(
    parseStoredDocumentList(existing?.documentsJson),
    quotedDocs,
  )
  if (existing?.batchId === batchId && existing.documentsJson === mergedDocumentsJson) return
  transaction
    .insert(conversationRunSourceRefs)
    .values({
      runId,
      sourceMessageId: rootUserMessageId,
      sourceRevision,
      batchId,
      documentsJson: mergedDocumentsJson,
    })
    .onConflictDoUpdate({
      target: [conversationRunSourceRefs.runId, conversationRunSourceRefs.sourceMessageId],
      set: { batchId, documentsJson: mergedDocumentsJson },
    })
    .run()
}

function countRootDelegationUsageTx(
  db: DbHandle,
  sessionId: string,
  rootUserMessageId: string,
): DelegationQuotaSnapshot {
  const sessionRow = db
    .select({ delegationLimitDisabled: sessions.delegationLimitDisabled })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .get()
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
        or(
          inArray(roleDelegations.status, ['running', 'completed']),
          and(
            inArray(roleDelegations.status, ['failed', 'cancelled']),
            isNotNull(roleDelegations.specialistRunId),
          ),
          sql`EXISTS (SELECT 1 FROM agent_runs r WHERE r.delegation_id = ${roleDelegations.id} AND r.role_id <> ${LEAD_ROLE_ID})`,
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
  return {
    readOnlyUsed,
    readOnlyLimit: DELEGATION_READ_ONLY_MAX_LIMIT,
    writeUsed,
    writeLimit: DELEGATION_WRITE_MAX_LIMIT,
    limitDisabled: Boolean(sessionRow?.delegationLimitDisabled),
  }
}

function evaluateRequiredApprovalKindTx(
  transaction: DbHandle,
  session: {
    readonly autoApproveReadOnlyDelegations: boolean
    readonly autoApproveWriteGrantsJson: string
    readonly delegationLimitDisabled: boolean
  },
  activeRole: {
    readonly id: string
    readonly definitionRevision: number
    readonly agentId: string
  },
  delegation: {
    readonly sessionId: string
    readonly rootUserMessageId: string
    readonly capability: 'read_only' | 'write'
  },
  isGitRepo: boolean,
): RoleDelegationApprovalKind | undefined {
  const quota = countRootDelegationUsageTx(
    transaction,
    delegation.sessionId,
    delegation.rootUserMessageId,
  )
  if (delegation.capability === 'read_only') {
    if (quota.readOnlyUsed >= DELEGATION_READ_ONLY_MAX_LIMIT && !session.delegationLimitDisabled) {
      return 'limit_read_only'
    }
    if (
      quota.readOnlyUsed >= DELEGATION_READ_ONLY_AUTO_LIMIT &&
      !session.autoApproveReadOnlyDelegations
    ) {
      return 'read_only_ask'
    }
    return undefined
  }
  if (!isGitRepo) {
    return 'write_non_git'
  }
  if (quota.writeUsed >= DELEGATION_WRITE_MAX_LIMIT && !session.delegationLimitDisabled) {
    return 'limit_write'
  }
  const grants = parseWriteApprovalGrants(session.autoApproveWriteGrantsJson)
  const hasValidWriteGrant = grants.some(
    (grant) =>
      grant.roleId === activeRole.id &&
      grant.definitionRevision === activeRole.definitionRevision &&
      grant.agentId === activeRole.agentId,
  )
  return hasValidWriteGrant ? undefined : 'write_git'
}

function remainingQuotaFromSnapshot(snapshot: DelegationQuotaSnapshot): {
  readOnly: number
  write: number
} {
  return {
    readOnly: Math.max(0, snapshot.readOnlyLimit - snapshot.readOnlyUsed),
    write: Math.max(0, snapshot.writeLimit - snapshot.writeUsed),
  }
}

export function countRootDelegationUsage(
  host: ConversationRepositoryHost,
  sessionId: string,
  rootUserMessageId: string,
): DelegationQuotaSnapshot {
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

export function hasPendingDelegationForSession(
  host: ConversationRepositoryHost,
  sessionId: string,
): boolean {
  const row = host.database
    .select({ id: roleDelegations.id })
    .from(roleDelegations)
    .where(
      and(
        eq(roleDelegations.sessionId, sessionId),
        or(
          inArray(roleDelegations.status, [
            'queued_on_turn',
            'awaiting_approval',
            'approved',
            'running',
          ]),
          and(
            inArray(roleDelegations.status, ['completed', 'declined', 'failed']),
            isNull(roleDelegations.resumeClaimedAt),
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
    }
  | Extract<DelegateRoleResult, { readonly ok: false }>

function resolveParentRunDelegationPolicyTx(
  host: ConversationRepositoryHost,
  parentRun: {
    readonly id: string
    readonly sessionId: string
    readonly roleId: string | null
    readonly delegationId: string | null
    readonly collaborationStage: string | null
  },
  isSideChat: boolean,
): LeadDelegationPolicy {
  const auth = host.collaborationTurnAuthorization(parentRun.id)
  const task = auth ? collaboration(host, parentRun.sessionId) : undefined
  const sameTask = task && auth && task.id === auth.taskId ? task : undefined
  const stage = auth?.stage ?? parentRun.collaborationStage ?? undefined
  return resolveLeadDelegationPolicy({
    roleId: parentRun.roleId ?? LEAD_ROLE_ID,
    subagentDepth: parentRun.delegationId ? 1 : 0,
    isSideChat,
    stage,
    openMode: sameTask ? isCollaborationOpenMode(sameTask) : undefined,
    replyIntentKind: auth?.replyIntentBasis?.kind,
    isReviewCommand: stage === 'plan_review' || stage === 'code_review',
  })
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
  },
  forbidWriteRoles: boolean,
  remainingQuota: { readonly readOnly: number; readonly write: number },
  parentRunStatus: string,
  parentIsReadOnly: boolean,
):
  | {
      readonly ok: true
      readonly activeRole: typeof sessionRoles.$inferSelect
    }
  | Extract<DelegateRoleResult, { readonly ok: false }> {
  if (
    parentRunStatus !== 'starting' &&
    parentRunStatus !== 'running' &&
    parentRunStatus !== 'recovering'
  ) {
    return {
      ok: false,
      code: 'turn_already_settled',
      message: 'This Lead turn has already settled and cannot enqueue a new delegation.',
      remainingQuota,
      nextStep: 'Wait for the next user message.',
    }
  }

  // Same-turn Plan-wins conflict (Invariant I6): once a Plan or workflow decision has been
  // submitted on this workflow turn, delegate_role is rejected cleanly.
  const wfTurn = transaction
    .select({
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
      remainingQuota,
      nextStep: 'Finish this turn normally without calling delegate_role.',
    }
  }

  const existingOnParent = transaction
    .select({
      id: roleDelegations.id,
      status: roleDelegations.status,
      capability: roleDelegations.capability,
      fanoutBatchId: roleDelegations.fanoutBatchId,
    })
    .from(roleDelegations)
    .where(eq(roleDelegations.parentRunId, input.parentRunId))
    .all()
  if (existingOnParent.some((row) => row.capability === 'write')) {
    return {
      ok: false,
      code: 'delegation_already_queued',
      message: 'Only one file-editing delegation may be queued per Lead turn.',
      remainingQuota,
      nextStep: 'Finish this short turn so Pact can execute the queued delegation.',
    }
  }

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
          remainingQuota,
          nextStep: 'Choose an active role from the session roster or handle the task directly.',
        }
      : {
          ok: false,
          code: 'role_not_found',
          message: `No active role named @${parsedData.roleSlug} exists in this session.`,
          remainingQuota,
          nextStep: 'Pick an active @role from the roster or complete the work directly.',
        }
  }

  if (existingOnParent.length > 0) {
    if (activeRole.capability !== 'read_only') {
      return {
        ok: false,
        code: 'delegation_already_queued',
        message: 'Cannot mix file-editing and parallel read-only delegations in the same turn.',
        remainingQuota,
        nextStep: 'Finish this short turn so Pact can execute the queued read-only delegations.',
      }
    }
    if (existingOnParent.length >= MAX_PARALLEL_READ_ONLY_FANOUT) {
      return {
        ok: false,
        code: 'delegation_already_queued',
        message: `At most ${MAX_PARALLEL_READ_ONLY_FANOUT} read-only delegations may be queued in parallel per Lead turn.`,
        remainingQuota,
        nextStep: 'Finish this short turn so Pact can execute the queued parallel delegations.',
      }
    }
  }

  if (activeRole.capability === 'write' && forbidWriteRoles) {
    return {
      ok: false,
      code: 'write_role_forbidden_in_plan',
      message: `Role @${activeRole.slug} has file-editing capability and cannot be delegated during read-only or planning stages.`,
      remainingQuota,
      nextStep: 'Delegate to a read-only role (such as @advisor) or finish the plan first.',
    }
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
      remainingQuota,
      nextStep: parentIsReadOnly
        ? 'Delegate to a different available role, or explain the blocker and guide the user to Session settings.'
        : 'Finish this turn directly or delegate to a different available role.',
    }
  }

  const priorDeclinedRows = transaction
    .select({ id: roleDelegations.id, goal: roleDelegations.goal })
    .from(roleDelegations)
    .where(
      and(
        eq(roleDelegations.sessionId, input.sessionId),
        eq(roleDelegations.rootUserMessageId, rootUserMessageId),
        eq(roleDelegations.targetRoleId, activeRole.id),
        eq(roleDelegations.targetRoleRevision, activeRole.definitionRevision),
        eq(roleDelegations.status, 'declined'),
      ),
    )
    .all()
  const priorDeclined = priorDeclinedRows.find(
    (row) =>
      activeRole.capability === 'write' ||
      parentIsReadOnly ||
      row.goal.trim() === parsedData.goal.trim(),
  )
  if (priorDeclined) {
    return {
      ok: false,
      code: 'role_declined_on_message',
      message: `The user already declined delegating to @${activeRole.slug} on this message.`,
      remainingQuota,
      nextStep: parentIsReadOnly
        ? 'Do not re-request this role on this message. Summarize the current state or guide the user to update roles or Lead access in Session settings.'
        : 'Do not re-request this role on this message. Complete the task directly or ask the user how to proceed.',
    }
  }

  return { ok: true, activeRole }
}

/**
 * Read-only pre-validation of a `delegate_role` call (used before ACP tool completion staging so
 * models receive immediate structured feedback without mutating SQLite before confirmation).
 */
export function validateRoleDelegation(
  host: ConversationRepositoryHost,
  input: Omit<EnqueueRoleDelegationInput, 'nativeCallId'>,
): ValidateRoleDelegationResult {
  const parsed = delegateRoleInputSchema.safeParse({
    roleSlug: input.roleSlug,
    goal: input.goal,
    doneCriteria: input.doneCriteria,
    ...(input.contextRefs !== undefined ? { contextRefs: [...input.contextRefs] } : {}),
    ...(input.suggestedPaths !== undefined ? { suggestedPaths: [...input.suggestedPaths] } : {}),
    ...(input.contextMode !== undefined ? { contextMode: input.contextMode } : {}),
  })
  if (!parsed.success) {
    return {
      ok: false,
      code: 'invalid_arguments',
      message: parsed.error.issues[0]?.message ?? 'Invalid delegate_role arguments.',
      nextStep: 'Correct the arguments (valid @role slug, goal, doneCriteria) or proceed directly.',
    }
  }

  const parentRun = host.database
    .select({
      id: agentRuns.id,
      sessionId: agentRuns.sessionId,
      userMessageId: agentRuns.userMessageId,
      status: agentRuns.status,
      roleId: agentRuns.roleId,
      delegationId: agentRuns.delegationId,
      turnWriteAccess: agentRuns.turnWriteAccess,
      collaborationStage: agentRuns.collaborationStage,
    })
    .from(agentRuns)
    .where(eq(agentRuns.id, input.parentRunId))
    .get()

  if (!parentRun || parentRun.sessionId !== input.sessionId) {
    return {
      ok: false,
      code: 'unauthorized_caller',
      message: 'Delegation caller does not match an active Lead Run in this session.',
      nextStep: 'End this turn without delegating.',
    }
  }

  if ((parentRun.roleId ?? LEAD_ROLE_ID) !== LEAD_ROLE_ID || parentRun.delegationId !== null) {
    return {
      ok: false,
      code: 'unauthorized_caller',
      message: 'Only the Lead root turn can invoke delegate_role.',
      nextStep: 'Complete your assigned scope directly without delegating.',
    }
  }

  const sessionRow = host.database
    .select({ parentSessionId: sessions.parentSessionId })
    .from(sessions)
    .where(eq(sessions.id, input.sessionId))
    .get()
  if (!sessionRow || sessionRow.parentSessionId !== null) {
    return {
      ok: false,
      code: 'unauthorized_caller',
      message: 'Side chats cannot invoke delegate_role.',
      nextStep: 'Answer directly in this side chat without delegating.',
    }
  }

  const rootUserMessageId = input.rootUserMessageId || parentRun.userMessageId
  const quota = countRootDelegationUsageTx(host.database, input.sessionId, rootUserMessageId)
  const remainingQuota = remainingQuotaFromSnapshot(quota)
  const delegationPolicy = resolveParentRunDelegationPolicyTx(host, parentRun, false)
  if (delegationPolicy === 'none') {
    return {
      ok: false,
      code: 'unauthorized_caller',
      message: 'Delegation is not allowed during this workflow stage.',
      remainingQuota,
      nextStep: 'Complete this turn without invoking delegate_role.',
    }
  }
  const forbidWriteRoles = input.forbidWriteRoles === true || delegationPolicy === 'read_only_only'

  const validated = validateRoleDelegationCandidateTx(
    host,
    host.database,
    input,
    rootUserMessageId,
    parsed.data,
    forbidWriteRoles,
    remainingQuota,
    parentRun.status,
    parentRun.turnWriteAccess === 'read_only',
  )
  if (!validated.ok) return validated
  return {
    ok: true,
    targetRoleSlug: validated.activeRole.slug,
    capability: validated.activeRole.capability,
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

  const parsed = delegateRoleInputSchema.safeParse({
    roleSlug: input.roleSlug,
    goal: input.goal,
    doneCriteria: input.doneCriteria,
    ...(input.contextRefs !== undefined ? { contextRefs: [...input.contextRefs] } : {}),
    ...(input.suggestedPaths !== undefined ? { suggestedPaths: [...input.suggestedPaths] } : {}),
    ...(input.contextMode !== undefined ? { contextMode: input.contextMode } : {}),
  })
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
    const parentRun = transaction
      .select({
        id: agentRuns.id,
        sessionId: agentRuns.sessionId,
        userMessageId: agentRuns.userMessageId,
        status: agentRuns.status,
        roleId: agentRuns.roleId,
        delegationId: agentRuns.delegationId,
        turnWriteAccess: agentRuns.turnWriteAccess,
        collaborationStage: agentRuns.collaborationStage,
      })
      .from(agentRuns)
      .where(eq(agentRuns.id, input.parentRunId))
      .get()

    if (!parentRun || parentRun.sessionId !== input.sessionId) {
      return {
        ok: false,
        code: 'unauthorized_caller',
        message: 'Delegation caller does not match an active Lead Run in this session.',
        nextStep: 'End this turn without delegating.',
      }
    }

    if ((parentRun.roleId ?? LEAD_ROLE_ID) !== LEAD_ROLE_ID || parentRun.delegationId !== null) {
      return {
        ok: false,
        code: 'unauthorized_caller',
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
        ok: false,
        code: 'unauthorized_caller',
        message: 'Side chats cannot invoke delegate_role.',
        nextStep: 'Answer directly in this side chat without delegating.',
      }
    }

    const rootUserMessageId = input.rootUserMessageId || parentRun.userMessageId
    const quota = countRootDelegationUsageTx(transaction, input.sessionId, rootUserMessageId)
    const remainingQuota = remainingQuotaFromSnapshot(quota)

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

    const delegationPolicy = resolveParentRunDelegationPolicyTx(host, parentRun, false)
    if (delegationPolicy === 'none') {
      return {
        ok: false,
        code: 'unauthorized_caller',
        message: 'Delegation is not allowed during this workflow stage.',
        remainingQuota,
        nextStep: 'Complete this turn without invoking delegate_role.',
      }
    }
    const forbidWriteRoles =
      input.forbidWriteRoles === true || delegationPolicy === 'read_only_only'

    const isWorkflowParent = Boolean(host.collaborationTurnAuthorization(input.parentRunId))
    const resolveEffectiveContextMode = (capability: 'read_only' | 'write'): ContextMode =>
      isWorkflowParent
        ? 'incremental_handoff'
        : (parsed.data.contextMode ?? input.contextMode ?? defaultDelegationContextMode(capability))

    if (existingSameCall) {
      const requestedMode = resolveEffectiveContextMode(existingSameCall.capability)
      const existingMode =
        existingSameCall.contextMode ??
        (isWorkflowParent
          ? 'incremental_handoff'
          : defaultDelegationContextMode(existingSameCall.capability))
      const samePayload =
        existingSameCall.targetRoleSlug === parsed.data.roleSlug &&
        existingSameCall.goal === parsed.data.goal &&
        existingSameCall.doneCriteria === parsed.data.doneCriteria &&
        existingSameCall.contextRefsJson === contextRefsJson &&
        existingSameCall.suggestedPathsJson === suggestedPathsJson &&
        existingMode === requestedMode &&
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
        remainingQuota,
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
      remainingQuota,
      parentRun.status,
      parentRun.turnWriteAccess === 'read_only',
    )
    if (!validated.ok) return validated
    const { activeRole } = validated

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
    const effectiveContextMode: ContextMode = resolveEffectiveContextMode(activeRole.capability)
    const rolePersistence =
      effectiveContextMode === 'clean_brief'
        ? 'ephemeral_cold'
        : deriveRolePersistence(activeRole.id, activeRole.capability, turnWriteAccess, {
            delegated: true,
          })

    const existingReadOnlySiblings =
      activeRole.capability === 'read_only'
        ? transaction
            .select({
              id: roleDelegations.id,
              fanoutBatchId: roleDelegations.fanoutBatchId,
            })
            .from(roleDelegations)
            .where(
              and(
                eq(roleDelegations.parentRunId, input.parentRunId),
                eq(roleDelegations.capability, 'read_only'),
              ),
            )
            .all()
        : []
    let fanoutBatchId: string | null = null
    if (existingReadOnlySiblings.length > 0) {
      fanoutBatchId = existingReadOnlySiblings[0]!.fanoutBatchId ?? randomUUID()
      transaction
        .update(roleDelegations)
        .set({ fanoutBatchId, updatedAt: timestamp })
        .where(
          and(
            eq(roleDelegations.parentRunId, input.parentRunId),
            isNull(roleDelegations.fanoutBatchId),
          ),
        )
        .run()
    }

    transaction
      .insert(roleDelegations)
      .values({
        id: delegationId,
        sessionId: input.sessionId,
        rootUserMessageId,
        parentRunId: input.parentRunId,
        fanoutBatchId,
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
        goal: parsed.data.goal,
        doneCriteria: parsed.data.doneCriteria,
        contextRefsJson,
        suggestedPathsJson,
        status: 'queued_on_turn',
        approvalKind: null,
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

function cancelStaleRoleDelegationTx(
  host: ConversationRepositoryHost,
  transaction: DbHandle,
  row: typeof roleDelegations.$inferSelect,
  expectedStatus: typeof roleDelegations.$inferSelect.status,
  now: string,
): typeof roleDelegations.$inferSelect {
  const cancelled = transaction
    .update(roleDelegations)
    .set({
      status: 'cancelled',
      declineReason: 'role_definition_changed',
      clarificationJson: null,
      resumeClaimedAt: now,
      updatedAt: now,
    })
    .where(and(eq(roleDelegations.id, row.id), eq(roleDelegations.status, expectedStatus)))
    .returning()
    .get()
  clearAwaitingDelegationOnPlanTx(
    host,
    row.sessionId,
    [row.id],
    'user',
    `Role @${row.targetRoleSlug} changed before delegation started. Continue planning when ready.`,
  )
  return cancelled ?? row
}

/**
 * Cancels any unstarted (`queued_on_turn`, `awaiting_approval`, `approved`) delegations belonging
 * to `parentRunId` when that run's Plan or workflow decision wins (live or late recovery), and
 * clears a matching `awaitingDelegationId` on `task` without altering stage/decision/notice.
 */
export function supersedeUnstartedDelegationsForParentRun(
  host: ConversationRepositoryHost,
  parentRunId: string,
  task?: CollaborationTask,
  declineReason = 'superseded_by_plan_submission',
): boolean {
  const now = new Date().toISOString()
  const cancelled = host.database
    .update(roleDelegations)
    .set({
      status: 'cancelled',
      declineReason,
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
      return { supersededDelegationId: queued.id }
    }
    const records = queuedRows.map(toDelegationRecord)
    return { queuedDelegation: records[0], queuedDelegations: records }
  })
}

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
      appendAgentEvent(transaction, {
        sessionId: row.sessionId,
        runId: row.parentRunId,
        eventType: 'delegation.declined',
        payload: JSON.stringify({
          delegationId: row.id,
          targetRoleSlug: row.targetRoleSlug,
          reason: 'user_declined',
        }),
        createdAt: now,
      })
      return { action: 'declined' as const, row: declined }
    }

    // Verify target role matches the exact frozen (roleId, definitionRevision, agentId, capability) tuple.
    const activeRole = transaction
      .select()
      .from(sessionRoles)
      .where(
        and(
          eq(sessionRoles.sessionId, row.sessionId),
          eq(sessionRoles.id, row.targetRoleId),
          isNull(sessionRoles.retiredAt),
        ),
      )
      .get()
    if (
      !activeRole ||
      activeRole.definitionRevision !== row.targetRoleRevision ||
      activeRole.agentId !== row.targetAgentId ||
      activeRole.capability !== row.capability
    ) {
      return {
        action: 'stale_cancelled' as const,
        row: cancelStaleRoleDelegationTx(host, transaction, row, 'awaiting_approval', now),
      }
    }

    const sessionRow = transaction
      .select({
        id: sessions.id,
        autoApproveReadOnlyDelegations: sessions.autoApproveReadOnlyDelegations,
        autoApproveWriteGrantsJson: sessions.autoApproveWriteGrantsJson,
        delegationLimitDisabled: sessions.delegationLimitDisabled,
      })
      .from(sessions)
      .where(eq(sessions.id, row.sessionId))
      .get()
    if (!sessionRow) {
      throw new RunOperationConflictError('The Session is unavailable.')
    }

    // Re-evaluate live Git and quota conditions so stale approval prompts cannot grant invalid
    // session policies or launch non-Git writes under an outdated Git-with-Undo prompt (I12).
    const liveApprovalKind = evaluateRequiredApprovalKindTx(
      transaction,
      sessionRow,
      activeRole,
      row,
      input.isGitRepo,
    )
    const downgradedToNonGit =
      row.capability === 'write' &&
      liveApprovalKind === 'write_non_git' &&
      row.approvalKind !== 'write_non_git'
    const escalatedToLimit =
      (liveApprovalKind === 'limit_read_only' || liveApprovalKind === 'limit_write') &&
      row.approvalKind !== liveApprovalKind
    if (downgradedToNonGit || escalatedToLimit) {
      const updatedPrompt = transaction
        .update(roleDelegations)
        .set({
          approvalKind: liveApprovalKind,
          updatedAt: now,
        })
        .where(and(eq(roleDelegations.id, row.id), eq(roleDelegations.status, 'awaiting_approval')))
        .returning()
        .get()
      appendAgentEvent(transaction, {
        sessionId: row.sessionId,
        runId: row.parentRunId,
        eventType: 'delegation.prompt_reclassified',
        payload: JSON.stringify({
          delegationId: row.id,
          previousApprovalKind: row.approvalKind,
          nextApprovalKind: liveApprovalKind,
        }),
        createdAt: now,
      })
      return { action: 'reclassified' as const, row: updatedPrompt ?? row }
    }

    if (input.decision === 'allow_session') {
      if (row.approvalKind === 'limit_read_only' || row.approvalKind === 'limit_write') {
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
      if (row.approvalKind !== 'limit_read_only' && row.approvalKind !== 'limit_write') {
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

    return { action: 'approved' as const, row: approvedRow }
  })

  return {
    action: result.action,
    delegation: toDelegationRecord(result.row),
    patch: host.metadataPatch(input.sessionId),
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
      readonly delegation: StoredRoleDelegationRecord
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
    readonly effectivePermissionMode?: SessionPermissionMode | undefined
    readonly handoffSourceRefs?: ReadonlyArray<HandoffSourceRef> | undefined
    readonly inheritWorkflowScope?: boolean | undefined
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
        activeRuns.length < MAX_PARALLEL_READ_ONLY_FANOUT &&
        activeRuns.every(
          (r) => r.fanoutBatchId === delegation.fanoutBatchId && r.turnWriteAccess === 'read_only',
        )
      if (!compatibleFanout) {
        throw new RunOperationConflictError('This Session already has an active Run.')
      }
    }

    const parentRun = transaction
      .select({
        id: agentRuns.id,
        sessionId: agentRuns.sessionId,
        roleId: agentRuns.roleId,
        delegationId: agentRuns.delegationId,
        collaborationStage: agentRuns.collaborationStage,
        turnWriteAccess: agentRuns.turnWriteAccess,
        nativeEffectsState: agentRuns.nativeEffectsState,
      })
      .from(agentRuns)
      .where(eq(agentRuns.id, delegation.parentRunId))
      .get()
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
        autoApproveReadOnlyDelegations: sessions.autoApproveReadOnlyDelegations,
        autoApproveWriteGrantsJson: sessions.autoApproveWriteGrantsJson,
        delegationLimitDisabled: sessions.delegationLimitDisabled,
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
        inputSequence: workflowTurns.inputSequence,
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

    // Re-verify frozen approval tuple inside the dispatch transaction (Invariant I12).
    const activeRole = transaction
      .select()
      .from(sessionRoles)
      .where(
        and(
          eq(sessionRoles.sessionId, delegation.sessionId),
          eq(sessionRoles.id, delegation.targetRoleId),
          isNull(sessionRoles.retiredAt),
        ),
      )
      .get()
    if (
      !activeRole ||
      activeRole.definitionRevision !== delegation.targetRoleRevision ||
      activeRole.agentId !== delegation.targetAgentId ||
      activeRole.capability !== delegation.capability
    ) {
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
        session,
        activeRole,
        delegation,
        liveIsGitRepo,
      )
      const needsGitReapproval =
        delegation.capability === 'write' &&
        input.authorization.isGitRepo === false &&
        delegation.approvalKind !== 'write_non_git'
      const needsLimitReapproval =
        (requiredApprovalKind === 'limit_write' || requiredApprovalKind === 'limit_read_only') &&
        delegation.approvalKind !== requiredApprovalKind
      if (needsGitReapproval || needsLimitReapproval) {
        const nextApprovalKind = needsGitReapproval ? 'write_non_git' : requiredApprovalKind!
        const reverted = transaction
          .update(roleDelegations)
          .set({
            status: 'awaiting_approval',
            approvalKind: nextApprovalKind,
            updatedAt: now,
          })
          .where(and(eq(roleDelegations.id, delegation.id), eq(roleDelegations.status, 'approved')))
          .returning()
          .get()
        return {
          kind: 'blocked' as const,
          reason: 'reapproval_required' as const,
          delegation: reverted ?? delegation,
        }
      }
    }
    if (input.authorization.mode === 'auto') {
      const requiredApprovalKind = evaluateRequiredApprovalKindTx(
        transaction,
        session,
        activeRole,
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

    const runId = randomUUID()
    const turnWriteAccess = delegation.turnWriteAccess
    // Compute specialist permission atomically from the committed settingsRevision:
    // read-only turns/roles stay clamped to 'ask'; writable specialists inherit the
    // session-level write permission uniformly (including cross-CLI).
    const computedPermissionMode: SessionPermissionMode =
      turnWriteAccess === 'read_only' || activeRole.capability !== 'write'
        ? 'ask'
        : (revRow.leadPermissionMode ?? defaultLeadPermissionMode(activeRole.agentId))
    const effectiveContextMode: ContextMode = input.inheritWorkflowScope
      ? 'incremental_handoff'
      : (delegation.contextMode ?? defaultDelegationContextMode(activeRole.capability))
    const rolePersistence =
      effectiveContextMode === 'clean_brief'
        ? 'ephemeral_cold'
        : deriveRolePersistence(activeRole.id, activeRole.capability, turnWriteAccess, {
            delegated: true,
          })
    const bindingGeneration =
      rolePersistence === 'ephemeral_cold'
        ? 1
        : (host.nativeContext(delegation.sessionId, activeRole.agentId, activeRole.id)
            ?.bindingGeneration ?? 1)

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
        fanoutBatchId: isParallelReadOnlyFanout ? delegation.fanoutBatchId : null,
        status: 'starting',
        bindingGeneration,
        nativeEffectsState: 'not_dispatched',
        attemptCount: 1,
        settingsRevision: session.settingsRevision,
        permissionMode: computedPermissionMode,
        model: activeRole.model,
        effort: activeRole.effort,
        speed: activeRole.speed,
        handoffSourceIds,
        handoffMessageCount: input.handoffSourceRefs?.length ?? 0,
        createdAt: now,
        updatedAt: now,
      })
      .run()
    host.freezeRunSources(runId, input.handoffSourceRefs ?? [], Boolean(input.inheritWorkflowScope))
    if (effectiveContextMode !== 'clean_brief') {
      ensureRootUserBatchGrantTx(
        host,
        transaction,
        runId,
        delegation.sessionId,
        delegation.rootUserMessageId,
      )
    }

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
        capability: activeRole.capability,
      }),
      createdAt: now,
    })

    const startedRun = host.findRun(runId)
    if (!startedRun) {
      throw new RunOperationConflictError('The delegated specialist Run could not be loaded.')
    }
    return { kind: 'started' as const, run: startedRun, delegation: updatedDelegation }
  })

  if (created.kind === 'blocked') {
    return {
      ok: false,
      reason: created.reason,
      delegation: toDelegationRecord(created.delegation),
      patch: host.metadataPatch(created.delegation.sessionId),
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
    delegation: toDelegationRecord(created.delegation),
    patch,
  }
}

export function settleDelegatedSpecialistRun(
  host: ConversationRepositoryHost,
  input: {
    readonly delegationId: string
    readonly status: 'completed' | 'failed' | 'cancelled'
    readonly resultSummary?: string | undefined
    readonly declineReason?: string | undefined
    readonly suppressLeadResume?: boolean | undefined
    readonly pauseNotice?: string | undefined
  },
): {
  readonly updated: boolean
  readonly delegation?: StoredRoleDelegationRecord | undefined
  readonly patch?: ConversationPatch | undefined
} {
  const settled = host.database.transaction((transaction) => {
    const now = new Date().toISOString()
    const summary =
      input.resultSummary !== undefined
        ? input.resultSummary.trim().slice(0, MAX_RESULT_SUMMARY_CHARS) || null
        : undefined
    const suppressResume = input.status === 'cancelled' || input.suppressLeadResume === true
    const row = transaction
      .update(roleDelegations)
      .set({
        status: input.status,
        ...(summary !== undefined ? { resultSummary: summary } : {}),
        ...(input.declineReason !== undefined
          ? { declineReason: input.declineReason.slice(0, 160) }
          : {}),
        ...(suppressResume ? { resumeClaimedAt: now } : {}),
        updatedAt: now,
      })
      .where(
        and(
          eq(roleDelegations.id, input.delegationId),
          inArray(roleDelegations.status, [
            'queued_on_turn',
            'awaiting_approval',
            'approved',
            'running',
          ]),
        ),
      )
      .returning()
      .get()
    if (!row) return undefined
    if (input.status === 'cancelled') {
      const pauseReason = input.declineReason === 'user_stopped' ? 'stopped' : 'user'
      const reasonText =
        input.declineReason === 'role_definition_changed'
          ? 'because the role settings changed'
          : input.declineReason === 'lead_turn_not_completed'
            ? 'because the Lead turn did not finish'
            : input.declineReason === 'superseded_by_plan_submission'
              ? 'because a Plan was submitted'
              : 'before completion'
      clearAwaitingDelegationOnPlanTx(
        host,
        row.sessionId,
        [row.id],
        pauseReason,
        pauseReason === 'user'
          ? `Delegation to @${row.targetRoleSlug} was cancelled ${reasonText}. Continue planning when ready.`
          : undefined,
      )
    } else if (input.suppressLeadResume === true) {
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
    appendAgentEvent(transaction, {
      sessionId: row.sessionId,
      runId: row.specialistRunId ?? row.parentRunId,
      eventType: `delegation.${input.status}`,
      payload: JSON.stringify({
        delegationId: row.id,
        targetRoleSlug: row.targetRoleSlug,
        ...(input.declineReason ? { reason: input.declineReason } : {}),
      }),
      createdAt: now,
    })
    return row
  })
  if (!settled) return { updated: false }
  return {
    updated: true,
    delegation: toDelegationRecord(settled),
    patch: host.metadataPatch(settled.sessionId),
  }
}
