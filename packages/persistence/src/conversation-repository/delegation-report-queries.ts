import { and, asc, eq, inArray, isNotNull, isNull, ne, sql } from 'drizzle-orm'

import {
  collaborationReceivedMetadataSchema,
  frozenSkillInvocationSchema,
  LEAD_ROLE_ID,
  parseComposerCommandPrefix,
  terminalAttachmentSnapshotsSchema,
  type CollaborationDocument,
  type ConversationGetInput,
  type ConversationObservation,
  type ConversationPage,
  type ResumableReadOnlyThreadSummary,
  type RuntimeAgentId,
  type SkillSelection,
  type TerminalAttachmentSnapshot,
  type UserInformationDeclaration,
} from '@pact/contracts'

import type { ConversationRepositoryHost } from './context.js'

import { ordinaryReviewThread } from '../live-predicates.js'
import {
  agentRuns,
  collaborationInputs,
  conversationInputBatches,
  conversationMessageImages,
  conversationMessages,
  roleDelegations,
  sessionRoles,
  sessions,
} from '../schema/index.js'

const RESUMABLE_THREAD_TITLE_MAX_CHARS = 72
const MAX_RESUMABLE_THREAD_ITEMS = 5

function normalizeResumableThreadTitle(raw: string): string {
  const collapsed = raw.replace(/\s+/gu, ' ').trim()
  if (collapsed.length <= RESUMABLE_THREAD_TITLE_MAX_CHARS) return collapsed
  return `${collapsed.slice(0, RESUMABLE_THREAD_TITLE_MAX_CHARS - 1).trimEnd()}…`
}

function deriveDirectRunThreadTitle(content: string, roleSlug: string): string {
  const prefix = parseComposerCommandPrefix(content)
  const stripped =
    !prefix.error && prefix.roleSlug?.toLowerCase() === roleSlug.toLowerCase()
      ? content.slice(prefix.argumentsStart)
      : content.replace(new RegExp(`^\\s*@${roleSlug}(?=\\s|$)\\s*`, 'iu'), '')
  return normalizeResumableThreadTitle(stripped || content || `@${roleSlug}`)
}

/**
 * Returns active, settled, completed main-session direct read-only runs eligible for native
 * thread reuse by Lead via `delegate_role(..., resumeDelegationId: "<runId>")`.
 */
export function findResumableDirectReadOnlyRuns(
  database: ConversationRepositoryHost['database'],
  runIds: readonly string[],
): Map<string, { readonly roleSlug: string; readonly runId: string }> {
  const result = new Map<string, { readonly roleSlug: string; readonly runId: string }>()
  if (runIds.length === 0) return result
  const rows = database
    .select({
      id: agentRuns.id,
      roleSlug: sessionRoles.slug,
      nativeSessionId: agentRuns.nativeSessionId,
      sessionId: agentRuns.sessionId,
      agentId: agentRuns.agentId,
    })
    .from(agentRuns)
    .innerJoin(sessions, eq(sessions.id, agentRuns.sessionId))
    .innerJoin(
      sessionRoles,
      and(
        eq(sessionRoles.sessionId, agentRuns.sessionId),
        eq(sessionRoles.id, agentRuns.roleId),
        isNull(sessionRoles.retiredAt),
        eq(sessionRoles.agentId, agentRuns.agentId),
        eq(sessionRoles.capability, 'read_only'),
      ),
    )
    .where(
      and(
        inArray(agentRuns.id, [...runIds]),
        isNull(sessions.parentSessionId),
        isNull(agentRuns.forkSourceRunId),
        eq(agentRuns.nativeThreadPersisted, true),
        ordinaryReviewThread(),
        isNull(agentRuns.delegationId),
        isNull(agentRuns.collaborationStage),
        ne(agentRuns.roleId, LEAD_ROLE_ID),
        eq(agentRuns.roleCapability, 'read_only'),
        eq(agentRuns.turnWriteAccess, 'read_only'),
        eq(agentRuns.rolePersistence, 'ephemeral_cold'),
        eq(agentRuns.status, 'completed'),
        ne(agentRuns.controlDisposition, 'abandoned'),
        eq(agentRuns.nativeEffectsState, 'settled'),
        isNotNull(agentRuns.nativeSessionId),
        sql`length(trim(${agentRuns.nativeSessionId})) > 0`,
        sql`NOT EXISTS (
          SELECT 1 FROM agent_runs ab
          WHERE ab.session_id = ${agentRuns.sessionId}
            AND ab.agent_id = ${agentRuns.agentId}
            AND ab.fork_source_run_id IS NULL
            AND ab.native_session_id = ${agentRuns.nativeSessionId}
            AND ab.control_disposition = 'abandoned'
        )`,
      ),
    )
    .all()
  for (const row of rows) {
    const slug = row.roleSlug.trim()
    if (slug) result.set(row.id, { roleSlug: slug, runId: row.id })
  }
  return result
}

/**
 * Batch-fetches resumable direct read-only thread hints for a bounded page of Lead handoff
 * assistant messages in a single query, returning a `messageId -> { roleSlug, runId }` map.
 */
export function findResumableDirectReadOnlyRunsForMessages(
  database: ConversationRepositoryHost['database'],
  assistantMessageIds: readonly string[],
): Map<string, { readonly roleSlug: string; readonly runId: string }> {
  const result = new Map<string, { readonly roleSlug: string; readonly runId: string }>()
  if (assistantMessageIds.length === 0) return result
  const msgRuns = database
    .select({ id: conversationMessages.id, runId: conversationMessages.runId })
    .from(conversationMessages)
    .where(inArray(conversationMessages.id, [...assistantMessageIds]))
    .all()
  const runIds = [
    ...new Set(msgRuns.map((row) => row.runId).filter((id): id is string => Boolean(id))),
  ]
  if (runIds.length === 0) return result
  const resumableByRunId = findResumableDirectReadOnlyRuns(database, runIds)
  for (const row of msgRuns) {
    if (!row.runId) continue
    const hint = resumableByRunId.get(row.runId)
    if (hint) result.set(row.id, hint)
  }
  return result
}

/**
 * Checks whether any unconsumed queued collaboration input in the same session already targets
 * the same underlying read-only native thread (`nativeSessionId`), enforcing single-writer locking
 * across queued direct resumes, active runs, and Lead delegations.
 */
export function findQueuedDirectResumeCollisionTx(
  database: ConversationRepositoryHost['database'],
  sessionId: string,
  agentId: RuntimeAgentId,
  targetNativeSessionId: string,
  excludeQueuedInputId?: string | null,
): boolean {
  const pendingRows = database
    .select({ id: collaborationInputs.id, metadataJson: collaborationInputs.metadataJson })
    .from(collaborationInputs)
    .where(
      and(
        eq(collaborationInputs.sessionId, sessionId),
        inArray(collaborationInputs.state, ['accepted', 'blocked']),
        inArray(collaborationInputs.queueState, ['queued', 'dispatching', 'paused', 'unknown']),
        excludeQueuedInputId ? ne(collaborationInputs.id, excludeQueuedInputId) : undefined,
      ),
    )
    .all()
  const queuedResumeRunIds: string[] = []
  for (const row of pendingRows) {
    try {
      const parsed = collaborationReceivedMetadataSchema.safeParse(JSON.parse(row.metadataJson))
      if (parsed.success && parsed.data.resumeFromRunId) {
        queuedResumeRunIds.push(parsed.data.resumeFromRunId)
      }
    } catch {
      /* Ignore malformed historical metadata. */
    }
  }
  if (queuedResumeRunIds.length === 0) return false
  const collidingSource = database
    .select({ id: agentRuns.id })
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.sessionId, sessionId),
        eq(agentRuns.agentId, agentId),
        isNull(agentRuns.forkSourceRunId),
        inArray(agentRuns.id, queuedResumeRunIds),
        eq(agentRuns.nativeSessionId, targetNativeSessionId),
      ),
    )
    .limit(1)
    .get()
  return Boolean(collidingSource)
}

/**
 * Bounded authoritative query for a read-only role's deduplicated resumable thread tips
 * (grouped by `nativeSessionId`, independent of the 25-message Transcript pagination window)
 * plus optional exact eligibility lookup for a currently bound `runId`.
 */
export function readResumableReadOnlyThreadsPage(
  repo: ConversationRepositoryHost,
  input: Extract<ConversationGetInput, { scope: 'resumable-readonly-threads' }>,
  observation: ConversationObservation,
): Extract<ConversationPage, { scope: 'resumable-readonly-threads' }> {
  const session = repo.database
    .select({ id: sessions.id, parentSessionId: sessions.parentSessionId })
    .from(sessions)
    .where(eq(sessions.id, input.sessionId))
    .get()
  if (!session || session.parentSessionId !== null || input.roleId === LEAD_ROLE_ID) {
    return {
      scope: 'resumable-readonly-threads',
      sessionId: input.sessionId,
      observation,
      threads: [],
    }
  }
  const activeRole = repo.database
    .select({
      id: sessionRoles.id,
      slug: sessionRoles.slug,
      agentId: sessionRoles.agentId,
      capability: sessionRoles.capability,
    })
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
    activeRole.agentId !== input.agentId
  ) {
    return {
      scope: 'resumable-readonly-threads',
      sessionId: input.sessionId,
      observation,
      threads: [],
    }
  }

  const eligiblePredicate = and(
    eq(agentRuns.sessionId, input.sessionId),
    eq(agentRuns.roleId, activeRole.id),
    eq(agentRuns.agentId, activeRole.agentId),
    eq(agentRuns.nativeThreadPersisted, true),
    ordinaryReviewThread(),
    isNull(agentRuns.forkSourceRunId),
    isNull(agentRuns.collaborationStage),
    eq(agentRuns.roleCapability, 'read_only'),
    eq(agentRuns.turnWriteAccess, 'read_only'),
    eq(agentRuns.rolePersistence, 'ephemeral_cold'),
    eq(agentRuns.status, 'completed'),
    ne(agentRuns.controlDisposition, 'abandoned'),
    eq(agentRuns.nativeEffectsState, 'settled'),
    isNotNull(agentRuns.nativeSessionId),
    sql`length(trim(${agentRuns.nativeSessionId})) > 0`,
    sql`NOT (${agentRuns.dispatchPhase} IN ('possibly_sent', 'accepted') AND ${agentRuns.nativeOutcome} IS NULL)`,
    sql`(${agentRuns.delegationId} IS NULL OR EXISTS (
      SELECT 1 FROM role_delegations d
      WHERE d.id = ${agentRuns.delegationId}
        AND d.session_id = ${agentRuns.sessionId}
        AND d.status = 'completed'
        AND d.specialist_run_id = ${agentRuns.id}
        AND d.target_role_id = ${agentRuns.roleId}
        AND d.target_agent_id = ${agentRuns.agentId}
        AND d.capability = 'read_only'
        AND d.turn_write_access = 'read_only'
        AND d.role_persistence = 'ephemeral_cold'
    ))`,
    sql`NOT EXISTS (
      SELECT 1 FROM agent_runs ab
      WHERE ab.session_id = ${agentRuns.sessionId}
        AND ab.agent_id = ${agentRuns.agentId}
        AND ab.fork_source_run_id IS NULL
        AND ab.native_session_id = ${agentRuns.nativeSessionId}
        AND ab.control_disposition = 'abandoned'
    )`,
  )

  interface RankedResumableThreadRow {
    readonly id: string
    readonly userMessageId: string
    readonly delegationId: string | null
    readonly nativeSessionId: string | null
    readonly updatedAt: string
    readonly delegationGoal: string | null
    readonly userContentPreview: string | null
  }

  const topRows = repo.database.all<RankedResumableThreadRow>(sql`
    WITH ranked AS (
      SELECT
        ar.id AS id,
        ar.user_message_id AS userMessageId,
        ar.delegation_id AS delegationId,
        ar.native_session_id AS nativeSessionId,
        ar.updated_at AS updatedAt,
        ar.created_at AS createdAt,
        ROW_NUMBER() OVER (
          PARTITION BY trim(ar.native_session_id)
          ORDER BY ar.updated_at DESC, ar.created_at DESC, ar.id DESC
        ) AS rn
      FROM agent_runs AS ar
      WHERE ar.session_id = ${input.sessionId}
        AND ar.role_id = ${activeRole.id}
        AND ar.agent_id = ${activeRole.agentId}
        AND ar.native_thread_persisted = 1 AND ${ordinaryReviewThread(sql`ar`)}
        AND ar.fork_source_run_id IS NULL
        AND ar.collaboration_stage IS NULL
        AND ar.role_capability = 'read_only'
        AND ar.turn_write_access = 'read_only'
        AND ar.role_persistence = 'ephemeral_cold'
        AND ar.status = 'completed'
        AND ar.control_disposition != 'abandoned'
        AND ar.native_effects_state = 'settled'
        AND ar.native_session_id IS NOT NULL
        AND length(trim(ar.native_session_id)) > 0
        AND NOT (ar.dispatch_phase IN ('possibly_sent', 'accepted') AND ar.native_outcome IS NULL)
        AND (ar.delegation_id IS NULL OR EXISTS (
          SELECT 1 FROM role_delegations d
          WHERE d.id = ar.delegation_id
            AND d.session_id = ar.session_id
            AND d.status = 'completed'
            AND d.specialist_run_id = ar.id
            AND d.target_role_id = ar.role_id
            AND d.target_agent_id = ar.agent_id
            AND d.capability = 'read_only'
            AND d.turn_write_access = 'read_only'
            AND d.role_persistence = 'ephemeral_cold'
        ))
        AND NOT EXISTS (
          SELECT 1 FROM agent_runs ab
          WHERE ab.session_id = ar.session_id
            AND ab.agent_id = ar.agent_id
            AND ab.fork_source_run_id IS NULL
            AND ab.native_session_id = ar.native_session_id
            AND ab.control_disposition = 'abandoned'
        )
    )
    SELECT
      r.id AS id,
      r.userMessageId AS userMessageId,
      r.delegationId AS delegationId,
      r.nativeSessionId AS nativeSessionId,
      r.updatedAt AS updatedAt,
      rd.goal AS delegationGoal,
      substr(cm.content, 1, 256) AS userContentPreview
    FROM ranked AS r
    LEFT JOIN role_delegations AS rd
      ON rd.id = r.delegationId AND rd.session_id = ${input.sessionId}
    LEFT JOIN conversation_messages AS cm
      ON cm.id = r.userMessageId
    WHERE r.rn = 1
    ORDER BY r.updatedAt DESC, r.createdAt DESC, r.id DESC
    LIMIT ${MAX_RESUMABLE_THREAD_ITEMS}
  `)

  const toSummary = (row: RankedResumableThreadRow): ResumableReadOnlyThreadSummary => ({
    runId: row.id,
    roleId: activeRole.id,
    roleSlug: activeRole.slug,
    agentId: activeRole.agentId,
    title: row.delegationId
      ? normalizeResumableThreadTitle(row.delegationGoal || `@${activeRole.slug}`)
      : deriveDirectRunThreadTitle(row.userContentPreview ?? '', activeRole.slug),
    updatedAt: row.updatedAt,
    source: row.delegationId ? 'delegated' : 'direct',
    ...(row.delegationId ? { delegationId: row.delegationId } : {}),
  })

  const threads: ResumableReadOnlyThreadSummary[] = topRows.map(toSummary)

  let selectedRun: ResumableReadOnlyThreadSummary | undefined
  if (input.runId) {
    const matched = threads.find((row) => row.runId === input.runId)
    if (matched) {
      selectedRun = matched
    } else {
      const exactRow = repo.database
        .select({
          id: agentRuns.id,
          userMessageId: agentRuns.userMessageId,
          delegationId: agentRuns.delegationId,
          nativeSessionId: agentRuns.nativeSessionId,
          updatedAt: agentRuns.updatedAt,
          delegationGoal: roleDelegations.goal,
          userContentPreview: sql<string | null>`substr(${conversationMessages.content}, 1, 256)`,
        })
        .from(agentRuns)
        .leftJoin(
          roleDelegations,
          and(
            eq(roleDelegations.id, agentRuns.delegationId),
            eq(roleDelegations.sessionId, agentRuns.sessionId),
          ),
        )
        .leftJoin(conversationMessages, eq(conversationMessages.id, agentRuns.userMessageId))
        .where(and(eligiblePredicate, eq(agentRuns.id, input.runId)))
        .get()
      if (exactRow) selectedRun = toSummary(exactRow)
    }
  }

  return {
    scope: 'resumable-readonly-threads',
    sessionId: input.sessionId,
    observation,
    threads,
    ...(selectedRun ? { selectedRun } : {}),
  }
}

export interface FailedDirectResumeSource {
  readonly failedRunId: string
  readonly userMessageId: string
  readonly content: string
  readonly skills: SkillSelection[]
  readonly imageIds: string[]
  readonly terminalAttachments: TerminalAttachmentSnapshot[]
  readonly userInformation?: UserInformationDeclaration | undefined
  readonly role: {
    readonly id: string
    readonly slug: string
    readonly displayName: string
    readonly agentId: RuntimeAgentId
    readonly model: string | null
    readonly effort: string | null
  }
}

/**
 * Loads the complete authoritative persisted input (including oversized >128 KiB bodies,
 * frozen skill selections, image IDs, and frozen terminal snapshots) for a direct resumed
 * read-only run that failed with `context_resume_failed`, so an explicit user-authorized
 * "Resend in a fresh thread" preserves exact input fidelity without touching original rows.
 */
export function readFailedDirectResumeSource(
  repo: ConversationRepositoryHost,
  sessionId: string,
  failedRunId: string,
): FailedDirectResumeSource | undefined {
  const session = repo.database
    .select({ id: sessions.id, parentSessionId: sessions.parentSessionId })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .get()
  if (!session || session.parentSessionId !== null) return undefined

  const failedRun = repo.database
    .select({
      id: agentRuns.id,
      userMessageId: agentRuns.userMessageId,
      roleId: agentRuns.roleId,
      status: agentRuns.status,
      failureKind: agentRuns.failureKind,
      resumeFromRunId: agentRuns.resumeFromRunId,
      delegationId: agentRuns.delegationId,
      forkSourceRunId: agentRuns.forkSourceRunId,
      collaborationStage: agentRuns.collaborationStage,
    })
    .from(agentRuns)
    .where(and(eq(agentRuns.id, failedRunId), eq(agentRuns.sessionId, sessionId)))
    .get()
  if (
    !failedRun ||
    failedRun.status !== 'failed' ||
    failedRun.failureKind !== 'context_resume_failed' ||
    !failedRun.resumeFromRunId ||
    failedRun.delegationId !== null ||
    failedRun.forkSourceRunId !== null ||
    failedRun.collaborationStage !== null ||
    !failedRun.roleId ||
    failedRun.roleId === LEAD_ROLE_ID
  ) {
    return undefined
  }

  const activeRole = repo.database
    .select({
      id: sessionRoles.id,
      slug: sessionRoles.slug,
      displayName: sessionRoles.displayName,
      agentId: sessionRoles.agentId,
      capability: sessionRoles.capability,
      model: sessionRoles.model,
      effort: sessionRoles.effort,
    })
    .from(sessionRoles)
    .where(
      and(
        eq(sessionRoles.sessionId, sessionId),
        eq(sessionRoles.id, failedRun.roleId),
        isNull(sessionRoles.retiredAt),
      ),
    )
    .get()
  if (!activeRole || activeRole.capability !== 'read_only') return undefined

  const messageRow = repo.database
    .select({
      id: conversationMessages.id,
      content: conversationMessages.content,
      skillInvocationJson: conversationMessages.skillInvocationJson,
      terminalAttachmentsJson: conversationMessages.terminalAttachmentsJson,
    })
    .from(conversationMessages)
    .where(
      and(
        eq(conversationMessages.id, failedRun.userMessageId),
        eq(conversationMessages.sessionId, sessionId),
        eq(conversationMessages.role, 'user'),
      ),
    )
    .get()
  if (!messageRow) return undefined

  let skills: SkillSelection[] = []
  if (messageRow.skillInvocationJson) {
    try {
      const parsed = frozenSkillInvocationSchema.safeParse(
        JSON.parse(messageRow.skillInvocationJson),
      )
      if (!parsed.success) return undefined
      skills = parsed.data.selections
    } catch {
      return undefined
    }
  }

  let terminalAttachments: TerminalAttachmentSnapshot[] = []
  if (messageRow.terminalAttachmentsJson) {
    try {
      const parsed = terminalAttachmentSnapshotsSchema.safeParse(
        JSON.parse(messageRow.terminalAttachmentsJson),
      )
      if (!parsed.success) return undefined
      terminalAttachments = parsed.data
    } catch {
      return undefined
    }
  }

  const origBatchRef = repo.inputBatchForMessage(sessionId, messageRow.id)
  if (!origBatchRef) return undefined
  const origBatchRow = repo.database
    .select()
    .from(conversationInputBatches)
    .where(eq(conversationInputBatches.id, origBatchRef.id))
    .get()
  if (!origBatchRow) return undefined
  let userInformation: UserInformationDeclaration | undefined
  try {
    userInformation = repo.userInformation(origBatchRow)?.declaration
  } catch {
    return undefined
  }

  const imageRows = repo.database
    .select({ imageId: conversationMessageImages.imageId })
    .from(conversationMessageImages)
    .where(eq(conversationMessageImages.messageId, messageRow.id))
    .orderBy(asc(conversationMessageImages.ordinal))
    .all()

  return {
    failedRunId: failedRun.id,
    userMessageId: messageRow.id,
    content: messageRow.content,
    skills,
    imageIds: imageRows.map((row) => row.imageId),
    terminalAttachments,
    ...(userInformation ? { userInformation } : {}),
    role: {
      id: activeRole.id,
      slug: activeRole.slug,
      displayName: activeRole.displayName,
      agentId: activeRole.agentId,
      model: activeRole.model,
      effort: activeRole.effort,
    },
  }
}

// Suppress only a sealed plain-text reply supplied by this resume or already
// received by the exact persistent Lead. Retain all other handoff evidence.
export function excludeDeliveredReports(
  sessionId: string,
  agentId: RuntimeAgentId,
  parentId: string | undefined,
  context: { nativeSessionId: string | null; bindingGeneration: number } | undefined,
) {
  const received = context?.nativeSessionId
    ? sql`EXISTS (
   SELECT 1 FROM agent_runs receipt
   JOIN conversation_run_source_refs ref ON ref.run_id=receipt.id AND ref.source_message_id=${conversationMessages.id}
   WHERE receipt.id=d.resume_lead_run_id AND receipt.session_id=d.session_id
    AND receipt.role_id='lead' AND receipt.agent_id=${agentId} AND receipt.native_turn_id IS NOT NULL
    AND receipt.binding_generation=${context.bindingGeneration} AND receipt.native_session_id=${context.nativeSessionId}
    AND receipt.status='completed' AND receipt.native_outcome='completed' AND receipt.control_disposition<>'abandoned'
    AND receipt.fork_source_run_id IS NULL AND receipt.user_message_id=d.root_user_message_id
    AND ref.batch_id IS NULL)`
    : sql`0`
  if (!parentId && !context?.nativeSessionId) return undefined
  return sql`NOT EXISTS (
     SELECT 1 FROM role_delegations d
     WHERE d.id=${agentRuns.delegationId} AND d.specialist_run_id=${agentRuns.id}
       AND d.session_id=${sessionId} AND d.status='completed'
       AND (d.parent_run_id=${parentId ?? null} OR ${received})
       AND ${conversationMessages.id}=(SELECT m.id FROM conversation_messages m
         WHERE m.run_id=d.specialist_run_id AND m.role='assistant' AND m.is_visible=1
         ORDER BY m.sequence DESC LIMIT 1)
       AND NOT EXISTS (SELECT 1 FROM conversation_message_images img WHERE img.message_id=${conversationMessages.id})
       AND NOT EXISTS (SELECT 1 FROM workflow_turns w WHERE w.run_id=d.specialist_run_id)
       AND NOT EXISTS (SELECT 1 FROM workspace_change_sets changes WHERE changes.run_id=d.specialist_run_id
         AND (changes.file_count>0 OR changes.effects_uncertain=1))
   )`
}

// Each report stays on its original delivery Run. A later resume can use the
// earlier grants on the same root, up to (but excluding) its own first ordinal.
// No grants flow to ordinary turns, delegated runs, forked runs or other bindings.
function previousReports(runId: string, specialistId?: string, firstOrdinal = 1) {
  return sql`SELECT ref.source_message_id AS sourceMessageId,ref.source_revision AS sourceRevision,
    ref.batch_id AS batchId,ref.documents_json AS documentsJson,m.sequence,m.role,
    specialist.agent_id AS handledBy,d.turn_sequence_ordinal AS ordinal
 FROM agent_runs current
 CROSS JOIN role_delegations d ${specialistId ? sql`INDEXED BY role_delegations_specialist_run_idx` : sql`INDEXED BY role_delegations_session_root_ordinal_idx`}
   ON d.session_id=current.session_id AND d.root_user_message_id=current.user_message_id
 CROSS JOIN agent_runs previous ON previous.id=d.resume_lead_run_id AND previous.session_id=d.session_id
 CROSS JOIN agent_runs specialist ON specialist.id=d.specialist_run_id AND specialist.delegation_id=d.id AND specialist.session_id=d.session_id
 CROSS JOIN conversation_messages m ON m.session_id=d.session_id AND m.run_id=specialist.id
 CROSS JOIN conversation_run_source_refs ref ON ref.run_id=previous.id AND ref.batch_id IS NULL AND ref.source_message_id=m.id
 WHERE current.id=${runId} AND current.role_id='lead' AND current.delegation_id IS NULL AND current.fork_source_run_id IS NULL
   AND previous.role_id='lead' AND previous.user_message_id=current.user_message_id
   AND previous.agent_id=current.agent_id AND previous.binding_generation=current.binding_generation
   AND previous.status='completed' AND previous.native_outcome='completed' AND previous.native_turn_id IS NOT NULL
   AND previous.control_disposition<>'abandoned' AND previous.fork_source_run_id IS NULL
   AND previous.rowid<current.rowid AND d.status='completed' AND m.is_visible=1 AND m.state='complete' AND m.role='assistant'
   AND m.id=(SELECT last.id FROM conversation_messages last WHERE last.run_id=specialist.id AND last.role='assistant' AND last.is_visible=1 ORDER BY last.sequence DESC LIMIT 1)
   AND d.turn_sequence_ordinal >= ${firstOrdinal}
   AND d.turn_sequence_ordinal < (SELECT min(anchor.turn_sequence_ordinal) FROM role_delegations anchor INDEXED BY role_delegations_resume_ordinal_idx
      WHERE anchor.session_id=current.session_id AND anchor.root_user_message_id=current.user_message_id AND anchor.resume_lead_run_id=current.id)
   AND NOT EXISTS(SELECT 1 FROM conversation_run_source_refs direct WHERE direct.run_id=current.id AND direct.source_message_id=m.id)
   ${specialistId ? sql`AND d.specialist_run_id=${specialistId}` : sql``}`
}

export function canReadPreviousReport(
  repo: ConversationRepositoryHost,
  runId: string,
  specialistId: string,
  doc: CollaborationDocument,
) {
  return Boolean(
    repo.database.get(sql`SELECT 1 FROM (${previousReports(runId, specialistId)}) ref
   JOIN json_each(ref.documentsJson) j WHERE json_extract(j.value,'$.source.id')=${doc.id}
   AND json_extract(j.value,'$.source.sha256')=${doc.sha256} LIMIT 1`),
  )
}

export function readSourceRows(
  repo: ConversationRepositoryHost,
  runId: string,
  offset: number,
  limit: number,
  includeHistory: boolean,
) {
  type Row = {
    sourceMessageId: string
    sourceRevision: number
    batchId: string | null
    documentsJson: string
    sequence: number
    role: 'user' | 'assistant' | 'system'
    handledBy: RuntimeAgentId | null
  }
  // Direct sources use their existing offsets. The remaining cursor space
  // addresses original delegation ordinals, so a late page never sorts or
  // skips through the entire history of report grants.
  const direct = repo.database.all<Row>(sql`
    SELECT ref.source_message_id AS sourceMessageId,ref.source_revision AS sourceRevision,
      ref.batch_id AS batchId,ref.documents_json AS documentsJson,m.sequence,m.role,coalesce(a.agent_id,m.agent_id) AS handledBy
    FROM conversation_run_source_refs ref CROSS JOIN conversation_messages m ON m.id=ref.source_message_id
    CROSS JOIN agent_runs owner ON owner.id=ref.run_id AND owner.session_id=m.session_id
    LEFT JOIN agent_runs a ON a.id=m.run_id
    WHERE ref.run_id=${runId}
    ORDER BY m.sequence,ref.source_message_id LIMIT ${limit} OFFSET ${offset}`)
  const rows = direct.map((row, i) => Object.assign(row, { cursor: offset + i }))
  if (!includeHistory || rows.length === limit) return { rows, nextWindow: null }
  const cutoff = repo.database.get<{ ordinal: number | null }>(sql`
    SELECT min(turn_sequence_ordinal) AS ordinal FROM role_delegations INDEXED BY role_delegations_resume_ordinal_idx
    WHERE resume_lead_run_id=${runId}`).ordinal
  if (!cutoff) return { rows, nextWindow: null }
  const base =
    direct.length || !offset
      ? offset + direct.length
      : repo.database.get<{ n: number }>(
          sql`SELECT count(*) AS n FROM conversation_run_source_refs WHERE run_id=${runId}`,
        ).n
  // Bound the scan even when every earlier report is hidden or unavailable.
  // nextWindow is an opaque continuation, including across empty index pages.
  const first = Math.max(1, offset - base)
  if (first >= cutoff) return { rows, nextWindow: null }
  const end = Math.min(cutoff, first + 128)
  const reports = repo.database.all<Row & { ordinal: number }>(sql`
    ${previousReports(runId, undefined, first)} AND d.turn_sequence_ordinal < ${end}
    ORDER BY d.turn_sequence_ordinal LIMIT ${limit - rows.length}`)
  for (const row of reports) rows.push(Object.assign(row, { cursor: base + row.ordinal }))
  return { rows, nextWindow: end < cutoff ? base + end : null }
}
