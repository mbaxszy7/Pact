import { and, desc, eq, inArray, isNotNull, isNull, ne, or, sql } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'

import {
  crossSessionReadOnlyEscalation,
  LEAD_ROLE_ID,
  nativePermissionRequestSchema,
  originCrossSessionSchema,
  permissionModePrivilegeRank,
  projectAssistantDisplayText,
  SESSION_CONTROL_INBOX_MAX_ITEMS,
  SESSION_CONTROL_MAX_HOP_DEPTH,
  workspaceChangeSetSchema,
  type ConversationPatch,
  type LinkedTargetPendingPermission,
  type LinkedTargetSessionLiveState,
  type OriginCrossSession,
  type SessionPermissionMode,
} from '@pact/contracts'

import type { PactDrizzleDatabase } from '../drizzle-database.js'
import type { ConversationRepositoryHost } from './context.js'

import { effectiveLeadPermissionMode } from '../effective-session-settings.js'
import { isSilentClarification } from '../live-predicates.js'
import {
  agentRuns,
  collaborationInputs,
  collaborationTasks,
  conversationBodyInputs,
  conversationInputBatches,
  conversationMessages,
  conversationQueueOperations,
  nativeAgentContexts,
  sessionControlActions,
  sessionRoles,
  sessions,
  sessionSettingsRevisions,
  sessionWorktrees,
} from '../schema/index.js'
import { deriveSessionActivity } from '../session-projection.js'
import { assertSessionAvailable } from '../workspace-archive-repository.js'
import { storedReceivedMetadata } from './helpers.js'
import { BODY_INTERNAL_READ_BYTES, RunOperationConflictError } from './types.js'

const CROSS_SESSION_BODY_OWNER = 'pact:session-control'
const CROSS_SESSION_COALESCE_CHUNK_CHARS = 8_192
const CROSS_SESSION_PAUSED_PRIVILEGE_REASON =
  'Received from a lower-permission session. Resume in this session when ready.'
const NATIVE_INTERACTION_STUB_TITLE = 'Native interaction'

export function sessionHasActiveWritableRoleTx(
  transaction: Pick<PactDrizzleDatabase, 'select'>,
  sessionId: string,
): boolean {
  return Boolean(
    transaction
      .select({ id: sessionRoles.id })
      .from(sessionRoles)
      .where(
        and(
          eq(sessionRoles.sessionId, sessionId),
          eq(sessionRoles.capability, 'write'),
          isNull(sessionRoles.retiredAt),
        ),
      )
      .limit(1)
      .get(),
  )
}

function lowerPrivilegeMode(
  a: SessionPermissionMode | undefined,
  b: SessionPermissionMode | undefined,
): SessionPermissionMode {
  const modeA = a ?? 'ask'
  const modeB = b ?? 'ask'
  return permissionModePrivilegeRank(modeA, false) <= permissionModePrivilegeRank(modeB, false)
    ? modeA
    : modeB
}

function writeSealedBodyTx(
  repo: ConversationRepositoryHost,
  sessionId: string,
  clientMessageId: string,
  content: string,
): { readonly inputId: string; readonly hash: string } {
  const started = repo.writeConversationInput(
    { type: 'begin', sessionId, clientMessageId },
    CROSS_SESSION_BODY_OWNER,
  )
  let offset = 0
  while (offset < content.length) {
    let end = Math.min(content.length, offset + CROSS_SESSION_COALESCE_CHUNK_CHARS)
    if (end < content.length) {
      const code = content.charCodeAt(end - 1)
      if (code >= 0xd800 && code <= 0xdbff) end -= 1
    }
    repo.writeConversationInput(
      {
        type: 'append',
        sessionId,
        inputId: started.inputId,
        offset,
        text: content.slice(offset, end),
      },
      CROSS_SESSION_BODY_OWNER,
    )
    offset = end
  }
  repo.writeConversationInput(
    { type: 'seal', sessionId, inputId: started.inputId },
    CROSS_SESSION_BODY_OWNER,
  )
  const sealedBody = repo.bodyInput(started.inputId, sessionId, CROSS_SESSION_BODY_OWNER)
  if (!sealedBody.hash) {
    throw new RunOperationConflictError('The coalesced cross-session message could not be sealed.')
  }
  return { inputId: started.inputId, hash: sealedBody.hash }
}

export type CoalesceCrossSessionInputResult =
  | { readonly kind: 'no_existing' }
  | {
      readonly kind: 'coalesced'
      readonly clientMessageId: string
      readonly coalescedCount: number
      readonly deliveryStatus: 'coalesced' | 'queued_paused'
      readonly targetPatch: ConversationPatch
    }

/**
 * Coalesces up to `SESSION_CONTROL_INBOX_MAX_ITEMS` (4) pending cross-session messages targeting
 * the same session into a single combined untrusted Lead turn payload while enforcing monotonic
 * privilege clamping (never upgrading permissions or hijacking human queued messages).
 */
export function coalesceCrossSessionQueuedInput(
  repo: ConversationRepositoryHost,
  params: {
    readonly targetSessionId: string
    readonly content: string
    readonly originCrossSession: OriginCrossSession
    readonly initialQueueState: 'queued' | 'paused'
    readonly initialQueueReason?: string | undefined
    readonly initialQueueReasonCode?: 'cross_session_permission' | undefined
  },
): CoalesceCrossSessionInputResult {
  const validatedIncoming = originCrossSessionSchema.parse(params.originCrossSession)
  return repo.database.transaction(() => {
    assertSessionAvailable(repo.database, params.targetSessionId)
    const existingRow = repo.database
      .select()
      .from(collaborationInputs)
      .where(
        and(
          eq(collaborationInputs.sessionId, params.targetSessionId),
          inArray(collaborationInputs.state, ['accepted', 'blocked']),
        ),
      )
      .limit(1)
      .get()
    if (!existingRow) {
      return { kind: 'no_existing' as const }
    }
    if (existingRow.queueState !== 'queued' && existingRow.queueState !== 'paused') {
      throw new RunOperationConflictError(
        'The target session input is currently dispatching or awaiting delivery confirmation; retry after it settles.',
      )
    }
    const activeSteerOp = repo.database
      .select({ id: conversationQueueOperations.id })
      .from(conversationQueueOperations)
      .where(
        and(
          eq(conversationQueueOperations.sessionId, params.targetSessionId),
          eq(conversationQueueOperations.inputId, existingRow.id),
          eq(conversationQueueOperations.kind, 'steer'),
          inArray(conversationQueueOperations.state, ['prepared', 'possibly_sent', 'unknown']),
        ),
      )
      .limit(1)
      .get()
    if (activeSteerOp) {
      throw new RunOperationConflictError(
        'The target session input has an in-flight steer operation; retry after it settles.',
      )
    }
    const existingMeta = storedReceivedMetadata(existingRow.metadataJson)
    const existingOrigin = existingMeta.originCrossSession
    if (
      !existingOrigin ||
      existingOrigin.kind === 'side_chat' ||
      validatedIncoming.kind === 'side_chat'
    ) {
      throw new RunOperationConflictError(
        'One user message is already waiting in the target session.',
      )
    }
    const currentCount = existingOrigin.coalescedCount ?? 1
    if (currentCount >= SESSION_CONTROL_INBOX_MAX_ITEMS) {
      throw new RunOperationConflictError(
        `Target session cross-session inbox is full (max ${SESSION_CONTROL_INBOX_MAX_ITEMS} pending messages).`,
      )
    }
    const existingBody = repo.bodyInput(
      existingRow.inputId,
      params.targetSessionId,
      CROSS_SESSION_BODY_OWNER,
    )
    const existingContent = repo.readBody(existingBody, true).text
    const incomingHeader =
      validatedIncoming.kind === 'caller_reply'
        ? `[Child worktree receipt from ${validatedIncoming.sourceSessionTitle}]`
        : `[Cross-session message from ${validatedIncoming.sourceSessionTitle}]`
    const firstHeader =
      currentCount === 1
        ? existingOrigin.kind === 'caller_reply'
          ? `[Child worktree receipt from ${existingOrigin.sourceSessionTitle}]\n`
          : `[Cross-session message from ${existingOrigin.sourceSessionTitle}]\n`
        : ''
    const combinedContent = `${firstHeader}${existingContent}\n\n---\n${incomingHeader}\n${params.content}`
    if (Buffer.byteLength(combinedContent, 'utf8') > BODY_INTERNAL_READ_BYTES) {
      throw new RunOperationConflictError(
        'Coalesced cross-session messages exceed the single-turn body size budget.',
      )
    }

    const sealed = writeSealedBodyTx(repo, params.targetSessionId, randomUUID(), combinedContent)

    const nextCount = currentCount + 1
    const existingSources = existingOrigin.coalescedSources ?? [
      {
        sourceSessionId: existingOrigin.sourceSessionId,
        sourceSessionTitle: existingOrigin.sourceSessionTitle,
        actionId: existingOrigin.actionId,
      },
    ]
    const nextSources = [
      ...existingSources,
      {
        sourceSessionId: validatedIncoming.sourceSessionId,
        sourceSessionTitle: validatedIncoming.sourceSessionTitle,
        actionId: validatedIncoming.actionId,
      },
    ].slice(0, SESSION_CONTROL_INBOX_MAX_ITEMS)

    const mergedOrigin: OriginCrossSession = originCrossSessionSchema.parse({
      ...existingOrigin,
      hopDepth: Math.max(existingOrigin.hopDepth, validatedIncoming.hopDepth),
      crossProject: existingOrigin.crossProject || validatedIncoming.crossProject,
      sourcePermissionMode: lowerPrivilegeMode(
        existingOrigin.sourcePermissionMode,
        validatedIncoming.sourcePermissionMode,
      ),
      ...(existingOrigin.sourceReadOnly || validatedIncoming.sourceReadOnly
        ? { sourceReadOnly: true }
        : {}),
      ...(existingOrigin.replyToCaller || validatedIncoming.replyToCaller
        ? { replyToCaller: true }
        : {}),
      coalescedCount: nextCount,
      coalescedSources: nextSources,
    })

    const sessionTargetRow = repo.database
      .select({
        queueRevision: sessions.queueRevision,
        parentSessionId: sessions.parentSessionId,
        leadPermissionMode: effectiveLeadPermissionMode,
        leadCapability: sessionSettingsRevisions.leadCapability,
      })
      .from(sessions)
      .innerJoin(
        sessionSettingsRevisions,
        and(
          eq(sessionSettingsRevisions.sessionId, sessions.id),
          eq(sessionSettingsRevisions.revision, sessions.settingsRevision),
        ),
      )
      .where(eq(sessions.id, params.targetSessionId))
      .get()
    const targetReadOnly =
      sessionTargetRow?.leadCapability === 'read_only' &&
      (sessionTargetRow.parentSessionId !== null ||
        !sessionHasActiveWritableRoleTx(repo.database, params.targetSessionId))
    const mergedPauseForPrivilege = crossSessionReadOnlyEscalation({
      sourceReadOnly: mergedOrigin.sourceReadOnly === true,
      targetReadOnly,
    })

    const hadArmedStopDispatch = Boolean(existingMeta.dispatchAfterStop)
    const nextQueueState: 'queued' | 'paused' =
      existingRow.queueState === 'paused' ||
      params.initialQueueState === 'paused' ||
      mergedPauseForPrivilege ||
      hadArmedStopDispatch
        ? 'paused'
        : 'queued'
    const nextQueueReason =
      nextQueueState === 'paused'
        ? (existingRow.queueReason ??
          params.initialQueueReason?.slice(0, 512) ??
          (mergedPauseForPrivilege
            ? CROSS_SESSION_PAUSED_PRIVILEGE_REASON
            : hadArmedStopDispatch
              ? 'A new cross-session message was combined into this queued message. Review and resume when ready.'
              : null))
        : null
    const nextPauseReasonCode =
      nextQueueState === 'paused'
        ? (existingMeta.pauseReasonCode ??
          params.initialQueueReasonCode ??
          (mergedPauseForPrivilege ? ('cross_session_permission' as const) : undefined))
        : undefined

    const parsedMetadata: unknown = JSON.parse(existingRow.metadataJson)
    const rawMetadata: Record<string, unknown> =
      typeof parsedMetadata === 'object' &&
      parsedMetadata !== null &&
      !Array.isArray(parsedMetadata)
        ? Object.fromEntries(Object.entries(parsedMetadata))
        : {}
    Reflect.deleteProperty(rawMetadata, 'dispatchAfterStop')
    Reflect.deleteProperty(rawMetadata, 'dispatchAfterStopContent')
    Reflect.deleteProperty(rawMetadata, 'manualResumePermit')
    Reflect.deleteProperty(rawMetadata, 'remoteRestricted')
    const updatedMetadataJson = JSON.stringify({
      ...rawMetadata,
      originCrossSession: mergedOrigin,
      ...(nextPauseReasonCode ? { pauseReasonCode: nextPauseReasonCode } : {}),
    })
    if (Buffer.byteLength(updatedMetadataJson, 'utf8') > 64 * 1024) {
      throw new RunOperationConflictError('Coalesced cross-session metadata exceeds 64 KiB.')
    }

    const nextQueueRevision = (sessionTargetRow?.queueRevision ?? existingRow.queueRevision) + 1
    const now = new Date().toISOString()

    // Invalidate any prior user manual-resume authorization on this reused inputId so newly
    // coalesced content cannot inherit a previous permission override.
    repo.database
      .update(conversationQueueOperations)
      .set({ state: 'consumed', updatedAt: now })
      .where(
        and(
          eq(conversationQueueOperations.sessionId, params.targetSessionId),
          eq(conversationQueueOperations.inputId, existingRow.id),
          eq(conversationQueueOperations.kind, 'resume'),
          eq(conversationQueueOperations.state, 'complete'),
        ),
      )
      .run()

    repo.database
      .update(conversationInputBatches)
      .set({ inputId: sealed.inputId, bodyDocumentJson: null })
      .where(
        and(
          eq(conversationInputBatches.sessionId, params.targetSessionId),
          eq(conversationInputBatches.clientMessageId, existingRow.id),
        ),
      )
      .run()
    repo.database
      .update(collaborationInputs)
      .set({
        inputId: sealed.inputId,
        digest: sealed.hash,
        preview: repo.receivedBodyPreview(sealed.inputId),
        queueRevision: nextQueueRevision,
        queueState: nextQueueState,
        queueReason: nextQueueReason,
        metadataJson: updatedMetadataJson,
      })
      .where(eq(collaborationInputs.id, existingRow.id))
      .run()
    repo.database
      .delete(conversationBodyInputs)
      .where(eq(conversationBodyInputs.id, existingRow.inputId))
      .run()
    repo.database
      .update(conversationBodyInputs)
      .set({ pendingReceiptId: existingRow.id, clientMessageId: existingRow.id })
      .where(eq(conversationBodyInputs.id, sealed.inputId))
      .run()
    repo.database
      .update(sessions)
      .set({
        queueRevision: nextQueueRevision,
        queuePauseReason: nextQueueReason,
        updatedAt: now,
      })
      .where(eq(sessions.id, params.targetSessionId))
      .run()

    return {
      kind: 'coalesced' as const,
      clientMessageId: existingRow.id,
      coalescedCount: nextCount,
      deliveryStatus:
        nextQueueState === 'paused' ? ('queued_paused' as const) : ('coalesced' as const),
      targetPatch: repo.metadataPatch(params.targetSessionId),
    }
  })
}

export interface ClaimedCallerReplyAction {
  readonly actionId: string
  readonly sourceSessionId: string
  readonly sourceRunId: string | null
  readonly targetSessionId: string
  readonly targetProjectId: string
  readonly targetSessionTitle: string
  readonly crossProject: boolean
  readonly hopDepth: number
}

/**
 * Lists pending `reply_to_caller` actions targeting `childSessionId` whose delivered message has
 * already been materialized on or before the settled child run (preventing an earlier run from
 * stealing a queued future turn's receipt). Call `claimCallerReplyActionTx` inside the same
 * atomic transaction as parent enqueue to guarantee at-most-once delivery without losing receipts.
 */
export function listEligibleCallerReplyActions(
  database: PactDrizzleDatabase,
  params: {
    readonly childSessionId: string
    readonly settledRunId: string
    readonly settledUserMessageId: string
  },
): ClaimedCallerReplyAction[] {
  const causalPredicate = or(
    eq(conversationMessages.id, params.settledUserMessageId),
    eq(conversationMessages.runId, params.settledRunId),
  )
  const rows = database
    .select({
      actionId: sessionControlActions.id,
      sourceSessionId: sessionControlActions.sourceSessionId,
      sourceRunId: sessionControlActions.sourceRunId,
      targetSessionId: sessionControlActions.targetSessionId,
      targetProjectId: sessionControlActions.targetProjectId,
      targetSessionTitle: sessionControlActions.targetSessionTitle,
      crossProject: sessionControlActions.crossProject,
      hopDepth: sessionControlActions.hopDepth,
    })
    .from(sessionControlActions)
    .innerJoin(sessions, eq(sessions.id, sessionControlActions.sourceSessionId))
    .innerJoin(
      conversationMessages,
      and(
        eq(conversationMessages.sessionId, params.childSessionId),
        eq(conversationMessages.id, sessionControlActions.deliveredMessageId),
        causalPredicate,
      ),
    )
    .where(
      and(
        eq(sessionControlActions.targetSessionId, params.childSessionId),
        eq(sessionControlActions.replyToCaller, true),
        isNull(sessionControlActions.replyDeliveredAt),
        isNotNull(sessionControlActions.deliveredMessageId),
        ne(sessionControlActions.status, 'failed'),
        sql`${sessionControlActions.hopDepth} < ${SESSION_CONTROL_MAX_HOP_DEPTH}`,
        isNull(sessions.archivedAt),
        ne(sessions.status, 'archived'),
      ),
    )
    .limit(64)
    .all()
  return rows.filter((row): row is ClaimedCallerReplyAction => row.targetSessionId !== null)
}

/**
 * Closes pending `reply_to_caller` actions causally bound to a stopped/interrupted child run so
 * they can never later leak an unrelated subsequent run's response to the original caller.
 */
export function closeStoppedCallerReplyActions(
  database: PactDrizzleDatabase,
  params: {
    readonly childSessionId: string
    readonly settledRunId: string
    readonly settledUserMessageId: string
  },
): number {
  const actions = listEligibleCallerReplyActions(database, params)
  if (actions.length === 0) return 0
  const now = new Date().toISOString()
  let closed = 0
  for (const action of actions) {
    const updated = database
      .update(sessionControlActions)
      .set({ replyDeliveredAt: now })
      .where(
        and(
          eq(sessionControlActions.id, action.actionId),
          isNull(sessionControlActions.replyDeliveredAt),
        ),
      )
      .returning({ id: sessionControlActions.id })
      .get()
    if (updated) closed += 1
  }
  return closed
}

/**
 * CAS-claims a single `reply_to_caller` action inside an active transaction so parent enqueue
 * and delivery marking commit or roll back atomically.
 */
export function claimCallerReplyActionTx(database: PactDrizzleDatabase, actionId: string): boolean {
  const now = new Date().toISOString()
  const updated = database
    .update(sessionControlActions)
    .set({ replyDeliveredAt: now })
    .where(
      and(eq(sessionControlActions.id, actionId), isNull(sessionControlActions.replyDeliveredAt)),
    )
    .returning({ id: sessionControlActions.id })
    .get()
  return Boolean(updated)
}

/** Lists live parent sessions that have session-control actions targeting `childSessionId`. */
export function listParentSessionsTargetingChild(
  database: PactDrizzleDatabase,
  childSessionId: string,
  limit = 64,
): string[] {
  const rows = database
    .selectDistinct({ sourceSessionId: sessionControlActions.sourceSessionId })
    .from(sessionControlActions)
    .innerJoin(sessions, eq(sessions.id, sessionControlActions.sourceSessionId))
    .where(
      and(
        eq(sessionControlActions.targetSessionId, childSessionId),
        isNull(sessions.archivedAt),
        ne(sessions.status, 'archived'),
      ),
    )
    .limit(limit)
    .all()
  return rows.map((r) => r.sourceSessionId)
}

function summarizeOneLine(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined
  const first = raw
    .split(/\r?\n/u)
    .map((line) => line.replace(/^[#>*`\-\s]+/u, '').trim())
    .find((line) => line.length > 0)
  if (!first) return undefined
  return first.length > 180 ? `${first.slice(0, 179)}…` : first
}

function parseFirstPendingPermission(
  rawJson: string | null | undefined,
  agentId: 'claude' | 'codex' | 'agy',
): LinkedTargetPendingPermission | undefined {
  if (!rawJson) return undefined
  try {
    const parsed: unknown = JSON.parse(rawJson)
    if (!Array.isArray(parsed) || parsed.length === 0) return undefined
    for (const item of parsed) {
      const checked = nativePermissionRequestSchema.safeParse(item)
      if (!checked.success || !checked.data.operationId) continue
      if (checked.data.kind && checked.data.kind !== 'approval') continue
      return {
        permissionId: checked.data.id,
        operationId: checked.data.operationId,
        agentId,
        kind: checked.data.kind,
        title: checked.data.title,
        detail: checked.data.detail.slice(0, 1_024),
        ...(checked.data.actions?.length ? { actions: checked.data.actions } : {}),
      }
    }
  } catch {
    return undefined
  }
  return undefined
}

/**
 * Hydrates compact live status projections for linked child sessions (worktree status, diff stats,
 * latest summary, steerability, and first pending permission request) in batched SQL queries.
 */
export function hydrateLinkedTargetStates(
  database: PactDrizzleDatabase,
  targetSessionIds: readonly string[],
): Map<string, LinkedTargetSessionLiveState> {
  const uniqueIds = [...new Set(targetSessionIds)].filter(Boolean)
  const result = new Map<string, LinkedTargetSessionLiveState>()
  if (uniqueIds.length === 0) return result

  const sessionRows = database
    .select({
      id: sessions.id,
      status: sessions.status,
      archivedAt: sessions.archivedAt,
      leadAgentId: sessionSettingsRevisions.leadAgentId,
      leadModel: sessionSettingsRevisions.leadModel,
      worktreeBranch: sessionWorktrees.branchName,
      worktreeBaseRef: sessionWorktrees.baseRef,
      worktreeMergedAt: sessionWorktrees.mergedAt,
    })
    .from(sessions)
    .innerJoin(
      sessionSettingsRevisions,
      and(
        eq(sessionSettingsRevisions.sessionId, sessions.id),
        eq(sessionSettingsRevisions.revision, sessions.settingsRevision),
      ),
    )
    .leftJoin(sessionWorktrees, eq(sessionWorktrees.id, sessions.worktreeId))
    .where(inArray(sessions.id, uniqueIds))
    .all()

  if (sessionRows.length === 0) return result

  // Fetch per-target bounded recent eligible runs (respecting binding_generation) so one busy
  // target session can never starve another target session's runs.
  const latestRunBySession = new Map<
    string,
    {
      sessionId: string
      agentId: 'claude' | 'codex' | 'agy'
      roleId: string
      delegationId: string | null
      status: 'starting' | 'running' | 'recovering' | 'completed' | 'failed' | 'interrupted'
      dispatchPhase: string | null
      nativeSessionId: string | null
      nativeTurnId: string | null
      attemptCount: number
      failureMessage: string | null
      workspaceChangesJson: string | null
      createdAt: string
    }
  >()
  const activeRunBySession = new Map<
    string,
    {
      sessionId: string
      agentId: 'claude' | 'codex' | 'agy'
      roleId: string
      delegationId: string | null
      status: 'starting' | 'running' | 'recovering' | 'completed' | 'failed' | 'interrupted'
      dispatchPhase: string | null
      nativeSessionId: string | null
      nativeTurnId: string | null
      attemptCount: number
      failureMessage: string | null
      workspaceChangesJson: string | null
      createdAt: string
    }
  >()
  const diffStatsBySession = new Map<
    string,
    { additions: number; deletions: number; filesChanged: number }
  >()

  const mergedSessionSet = new Set(
    sessionRows.filter((row) => row.worktreeMergedAt !== null).map((row) => row.id),
  )

  for (const targetId of uniqueIds) {
    const perTargetRuns = database
      .select({
        sessionId: agentRuns.sessionId,
        agentId: agentRuns.agentId,
        roleId: agentRuns.roleId,
        delegationId: agentRuns.delegationId,
        status: agentRuns.status,
        dispatchPhase: agentRuns.dispatchPhase,
        nativeSessionId: agentRuns.nativeSessionId,
        nativeTurnId: agentRuns.nativeTurnId,
        attemptCount: agentRuns.attemptCount,
        failureMessage: agentRuns.failureMessage,
        workspaceChangesJson: agentRuns.workspaceChangesJson,
        createdAt: agentRuns.createdAt,
      })
      .from(agentRuns)
      .where(
        and(
          eq(agentRuns.sessionId, targetId),
          isNull(agentRuns.forkSourceRunId),
          ne(agentRuns.controlDisposition, 'abandoned'),
          ne(agentRuns.runPurpose, 'incremental_triage'),
          sql`NOT EXISTS (SELECT 1 FROM native_agent_contexts n WHERE n.session_id = ${agentRuns.sessionId} AND n.role_id = ${agentRuns.roleId} AND ${agentRuns.rolePersistence} = 'persistent' AND n.binding_generation <> ${agentRuns.bindingGeneration})`,
        ),
      )
      .orderBy(desc(agentRuns.createdAt), desc(sql`${agentRuns}.rowid`))
      .limit(8)
      .all()

    for (const run of perTargetRuns) {
      if (!latestRunBySession.has(run.sessionId)) {
        latestRunBySession.set(run.sessionId, run)
      }
      if (
        !activeRunBySession.has(run.sessionId) &&
        (run.status === 'starting' || run.status === 'running' || run.status === 'recovering')
      ) {
        activeRunBySession.set(run.sessionId, run)
      }
    }
    const latestForDiff = latestRunBySession.get(targetId)
    if (latestForDiff?.workspaceChangesJson && !mergedSessionSet.has(targetId)) {
      try {
        const parsed = workspaceChangeSetSchema.safeParse(
          JSON.parse(latestForDiff.workspaceChangesJson),
        )
        if (
          parsed.success &&
          parsed.data.state === 'ready' &&
          (parsed.data.undoableFileCount ?? parsed.data.fileCount) > 0 &&
          (parsed.data.fileCount > 0 || parsed.data.additions > 0 || parsed.data.deletions > 0)
        ) {
          diffStatsBySession.set(targetId, {
            additions: parsed.data.additions,
            deletions: parsed.data.deletions,
            filesChanged: parsed.data.fileCount,
          })
        }
      } catch {
        // Ignore malformed workspace changes JSON defensively.
      }
    }
  }

  // Fetch pending native permission requests for target sessions in one query.
  const contextRows = database
    .select({
      sessionId: nativeAgentContexts.sessionId,
      agentId: nativeAgentContexts.agentId,
      permissionRequestsJson: nativeAgentContexts.permissionRequestsJson,
    })
    .from(nativeAgentContexts)
    .where(
      and(
        inArray(nativeAgentContexts.sessionId, uniqueIds),
        sql`${nativeAgentContexts.permissionRequestsJson} IS NOT NULL AND ${nativeAgentContexts.permissionRequestsJson} <> '[]'`,
      ),
    )
    .all()

  const permissionBySession = new Map<string, LinkedTargetPendingPermission>()
  for (const ctx of contextRows) {
    if (permissionBySession.has(ctx.sessionId)) continue
    const perm = parseFirstPendingPermission(ctx.permissionRequestsJson, ctx.agentId)
    if (perm) permissionBySession.set(ctx.sessionId, perm)
  }

  // Only unfinished, non-ending collaboration workflow tasks prevent steering.
  const activeTaskRows = database
    .select({ sessionId: collaborationTasks.sessionId })
    .from(collaborationTasks)
    .where(
      and(
        inArray(collaborationTasks.sessionId, uniqueIds),
        eq(collaborationTasks.active, true),
        sql`json_extract(${collaborationTasks.stateJson}, '$.status') <> 'complete' AND COALESCE(json_extract(${collaborationTasks.stateJson}, '$.ending'), 0) = 0`,
      ),
    )
    .all()
  const workflowActiveSet = new Set(activeTaskRows.map((row) => row.sessionId))

  // Latest visible assistant summary preview per target session (indexed per sessionId).
  const summaryBySession = new Map<string, string>()
  for (const targetId of uniqueIds) {
    const msgRows = database
      .select({
        preview: sql<string>`substr(${conversationMessages.content}, 1, 240)`,
      })
      .from(conversationMessages)
      .where(
        and(
          eq(conversationMessages.sessionId, targetId),
          eq(conversationMessages.role, 'assistant'),
          sql`NOT ${isSilentClarification()}`,
          eq(conversationMessages.isVisible, true),
        ),
      )
      .orderBy(desc(conversationMessages.sequence))
      .limit(4)
      .all()
    for (const msg of msgRows) {
      const line = summarizeOneLine(projectAssistantDisplayText(msg.preview, { phase: 'preview' }))
      if (line) {
        summaryBySession.set(targetId, line)
        break
      }
    }
  }

  for (const row of sessionRows) {
    const effectiveStatus = row.archivedAt ? 'archived' : row.status
    const activeRun = activeRunBySession.get(row.id)
    const latestRun = activeRun ?? latestRunBySession.get(row.id)
    const pendingPermission = permissionBySession.get(row.id)
    const activity = deriveSessionActivity(effectiveStatus, latestRun)
    const canSteer = Boolean(
      effectiveStatus !== 'archived' &&
      activeRun &&
      activeRun.status === 'running' &&
      activeRun.dispatchPhase === 'accepted' &&
      activeRun.nativeSessionId &&
      activeRun.nativeTurnId &&
      activeRun.agentId === row.leadAgentId &&
      activeRun.roleId === LEAD_ROLE_ID &&
      !activeRun.delegationId &&
      !workflowActiveSet.has(row.id),
    )
    const pendingTitleSummary =
      pendingPermission?.title && pendingPermission.title !== NATIVE_INTERACTION_STUB_TITLE
        ? pendingPermission.title
        : undefined
    const latestSummary =
      pendingTitleSummary ??
      summaryBySession.get(row.id) ??
      (latestRun?.status === 'failed' || latestRun?.status === 'interrupted'
        ? summarizeOneLine(latestRun.failureMessage)
        : undefined)

    result.set(row.id, {
      status: effectiveStatus,
      activity,
      leadAgentId: row.leadAgentId,
      ...(row.leadModel ? { leadModel: row.leadModel.slice(0, 255) } : {}),
      ...(row.worktreeBranch ? { worktreeBranch: row.worktreeBranch.slice(0, 255) } : {}),
      ...(row.worktreeBaseRef ? { worktreeBaseRef: row.worktreeBaseRef.slice(0, 255) } : {}),
      ...(row.worktreeMergedAt ? { worktreeMerged: true } : {}),
      ...(latestRun ? { latestRunStatus: latestRun.status } : {}),
      ...(diffStatsBySession.has(row.id) ? { diffStats: diffStatsBySession.get(row.id)! } : {}),
      ...(latestSummary ? { latestSummary } : {}),
      ...(pendingPermission ? { pendingPermission } : {}),
      canSteer,
    })
  }

  return result
}
