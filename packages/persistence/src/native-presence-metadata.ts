import { and, desc, eq, isNull, ne, sql } from 'drizzle-orm'

import { isStopFailure } from '@pact/contracts'
import { LEAD_ROLE_ID, MAX_AGENT_OPERATIONS, type RuntimeAgentId } from '@pact/contracts'

import type { PactDrizzleDatabase } from './drizzle-database.js'

import { hasCompleteOutputForSessionIssue } from './conversation-output-snapshots.js'
import {
  agentRuns,
  nativeAgentContexts,
  nativeForkIntents,
  nativeRebuildOperations,
  sessionForkOperations,
  sessionRoles,
  nativePresenceMetadata,
  projects,
  sessions,
} from './schema/index.js'
import {
  projectSessionIssues,
  type SessionIssueContext,
  type SessionIssueOperationEntry,
  type SessionIssueRun,
} from './session-issues.js'

const issueRunColumns = {
  id: agentRuns.id,
  agentId: agentRuns.agentId,
  roleId: agentRuns.roleId,
  roleDisplayName: agentRuns.roleDisplayName,
  roleCapability: agentRuns.roleCapability,
  rolePersistence: agentRuns.rolePersistence,
  turnWriteAccess: agentRuns.turnWriteAccess,
  createdAt: agentRuns.createdAt,
  status: agentRuns.status,
  dispatchPhase: agentRuns.dispatchPhase,
  nativeOutcome: agentRuns.nativeOutcome,
  nativeEffectsState: agentRuns.nativeEffectsState,
  nativeEffectsReason: agentRuns.nativeEffectsReason,
  bindingGeneration: agentRuns.bindingGeneration,
  failureKind: agentRuns.failureKind,
  failureMessage: agentRuns.failureMessage,
  nativeSessionId: agentRuns.nativeSessionId,
  executorId: agentRuns.executorId,
  controlDisposition: agentRuns.controlDisposition,
}

function projectNativeIssueRun(
  row: Pick<typeof agentRuns.$inferSelect, keyof typeof issueRunColumns> | undefined,
): SessionIssueRun | undefined {
  return row
    ? {
        ...row,
        roleDisplayName: row.roleDisplayName ?? undefined,
        roleCapability: row.roleCapability ?? undefined,
        nativeOutcome: row.nativeOutcome ?? undefined,
        nativeEffectsState: row.nativeEffectsState ?? undefined,
        nativeEffectsReason: row.nativeEffectsReason ?? undefined,
        failureKind: row.failureKind ?? undefined,
        failureMessage: row.failureMessage ?? undefined,
        nativeSessionId: row.nativeSessionId ?? undefined,
        executorId: row.executorId ?? undefined,
      }
    : undefined
}

/**
 * Binding-level continuation cursor guard ("live work or unsuperseded crash cut").
 * Live active turns and live `pending` background effects always block. A terminal historical
 * `unknown` / unacknowledged persistent run blocks only until a later persistent non-abandoned
 * turn of at-least-equal write privilege (`later.turn_write_access = 'write'` or the earlier
 * run itself was `'read_only'`) completes and settles cleanly on the same binding generation.
 * Uses `agent_runs_native_role_generation_latest_idx` (`session_id, role_id, binding_generation, created_at`)
 * with zero table scans while preserving raw `native_effects_state = 'unknown'` for destructive workspace guards.
 */
export function isPersistentTurnNotSupersededSql() {
  return sql`(
    ${agentRuns.status} IN ('starting', 'running', 'recovering')
    OR ${agentRuns.nativeEffectsState} = 'pending'
    OR NOT EXISTS (
      SELECT 1 FROM ${agentRuns} AS later INDEXED BY agent_runs_native_role_generation_latest_idx
      WHERE later.session_id = ${agentRuns.sessionId}
        AND later.role_id = ${agentRuns.roleId}
        AND later.binding_generation = ${agentRuns.bindingGeneration}
        AND later.created_at >= ${agentRuns.createdAt}
        AND later.rowid > ${agentRuns}.rowid
        AND later.agent_id = ${agentRuns.agentId}
        AND later.fork_source_run_id IS NULL
        AND later.role_persistence = 'persistent'
        AND later.control_disposition <> 'abandoned'
        AND (later.turn_write_access = 'write' OR ${agentRuns.turnWriteAccess} = 'read_only')
        AND later.status = 'completed'
        AND later.dispatch_phase = 'ended'
        AND later.native_outcome = 'completed'
        AND later.native_effects_state = 'settled'
    )
  )`
}

/** Issue projection also tracks unacknowledged writes on already bound roles. */
export function unsupersededWriteIssueRunIdSql(
  sessionId: string,
  agentId?: RuntimeAgentId,
  roleId?: string,
) {
  const index = roleId
    ? sql`agent_runs_native_role_unacknowledged_idx`
    : sql`agent_runs_native_unacknowledged_idx`
  return sql`(
    SELECT id FROM ${agentRuns} INDEXED BY ${index}
    WHERE session_id = ${sessionId}
      ${agentId ? sql`AND agent_id = ${agentId}` : sql``}
      ${roleId ? sql`AND role_id = ${roleId}` : sql``}
      AND fork_source_run_id IS NULL AND control_disposition <> 'abandoned'
      AND dispatch_phase IN ('possibly_sent', 'accepted')
      AND status IN ('failed', 'interrupted', 'recovering') AND native_outcome IS NULL
      AND role_persistence = 'persistent' AND turn_write_access = 'write'
      AND NOT EXISTS (
        SELECT 1 FROM native_agent_contexts c
        WHERE c.session_id = ${agentRuns.sessionId} AND c.role_id = ${agentRuns.roleId}
          AND c.binding_generation <> ${agentRuns.bindingGeneration}
      )
      AND ${isPersistentTurnNotSupersededSql()}
    ORDER BY created_at DESC, rowid DESC LIMIT 1
  )`
}

/** Narrow current metadata only; no private JSON decoding, bodies or native I/O. */
export function nativeSessionIssueMetadata(database: PactDrizzleDatabase, sessionId: string) {
  const roleRows = database
    .select({
      id: sessionRoles.id,
      displayName: sessionRoles.displayName,
      capability: sessionRoles.capability,
      retiredAt: sessionRoles.retiredAt,
    })
    .from(sessionRoles)
    .where(eq(sessionRoles.sessionId, sessionId))
    .all()
  const activeRoleIds = [
    LEAD_ROLE_ID,
    ...roleRows.filter((row) => row.retiredAt === null).map((row) => row.id),
  ]
  const roleDisplayNames = new Map(roleRows.map((row) => [row.id, row.displayName]))

  const contexts: SessionIssueContext[] = database
    .select({
      roleId: nativeAgentContexts.roleId,
      agentId: nativeAgentContexts.agentId,
      nativeSessionId: nativeAgentContexts.nativeSessionId,
      bindingGeneration: nativeAgentContexts.bindingGeneration,
      continuationState: nativeAgentContexts.continuationState,
      state: nativeAgentContexts.state,
      recoveryFailureKind: nativeAgentContexts.recoveryFailureKind,
      recoveryAction: nativeAgentContexts.recoveryAction,
      recoveryReason: nativeAgentContexts.recoveryReason,
      recoveryFailureMessage: nativeAgentContexts.recoveryFailureMessage,
      permissionRequestsJson: nativeAgentContexts.permissionRequestsJson,
      lastRunId: nativeAgentContexts.lastRunId,
      executorId: nativeAgentContexts.executorId,
    })
    .from(nativeAgentContexts)
    .where(eq(nativeAgentContexts.sessionId, sessionId))
    .orderBy(
      sql`CASE WHEN ${nativeAgentContexts.roleId} = ${LEAD_ROLE_ID} THEN 0 ELSE 1 END`,
      desc(nativeAgentContexts.updatedAt),
    )
    .all()
    .map((row) => ({
      roleId: row.roleId,
      roleDisplayName: roleDisplayNames.get(row.roleId),
      agentId: row.agentId,
      nativeSessionId: row.nativeSessionId,
      bindingGeneration: row.bindingGeneration,
      continuationState: row.continuationState,
      state: row.state,
      recoveryFailureKind: row.recoveryFailureKind ?? undefined,
      recoveryAction: row.recoveryAction ?? undefined,
      recoveryReason: row.recoveryReason ?? undefined,
      recoveryFailureMessage: row.recoveryFailureMessage ?? undefined,
      hasPendingPermission:
        row.permissionRequestsJson !== null && row.permissionRequestsJson !== '[]',
      lastRunId: row.lastRunId ?? undefined,
      executorId: row.executorId ?? undefined,
    }))

  const unsettledColdRuns = database
    .select(issueRunColumns)
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.sessionId, sessionId),
        eq(agentRuns.rolePersistence, 'ephemeral_cold'),
        ne(agentRuns.controlDisposition, 'abandoned'),
        isNull(agentRuns.forkSourceRunId),
        sql`(${agentRuns.status} IN ('starting', 'running', 'recovering')
          OR ${agentRuns.nativeEffectsState} IN ('pending', 'unknown')
          OR (${agentRuns.dispatchPhase} IN ('possibly_sent', 'accepted', 'ended') AND ${agentRuns.nativeOutcome} IS NULL))`,
      ),
    )
    .orderBy(desc(agentRuns.createdAt), desc(sql`${agentRuns}.rowid`))
    .limit(MAX_AGENT_OPERATIONS)
    .all()

  const rebuildRoleRows = database
    .select({ roleId: nativeRebuildOperations.roleId })
    .from(nativeRebuildOperations)
    .where(eq(nativeRebuildOperations.sessionId, sessionId))
    .all()

  const persistentRoleIds = new Set<string>([
    ...activeRoleIds,
    ...contexts.map((ctx) => ctx.roleId ?? LEAD_ROLE_ID),
    ...rebuildRoleRows.map((row) => row.roleId),
  ])

  const readRun = (roleId: string, generation?: number, unacknowledged = false) =>
    database
      .select(issueRunColumns)
      .from(agentRuns)
      .where(
        and(
          eq(agentRuns.sessionId, sessionId),
          eq(agentRuns.roleId, roleId),
          eq(agentRuns.rolePersistence, 'persistent'),
          isNull(agentRuns.forkSourceRunId),
          generation === undefined
            ? undefined
            : and(
                eq(agentRuns.bindingGeneration, generation),
                ne(agentRuns.controlDisposition, 'abandoned'),
              ),
          unacknowledged
            ? eq(agentRuns.id, unsupersededWriteIssueRunIdSql(sessionId, undefined, roleId))
            : undefined,
        ),
      )
      .orderBy(desc(agentRuns.createdAt), desc(sql`${agentRuns}.rowid`))
      .limit(1)
      .get()

  const persistentRuns = [...persistentRoleIds].flatMap((roleId) => {
    const generation = contexts.find((row) => row.roleId === roleId)?.bindingGeneration
    const write = readRun(roleId, generation, true)
    const latest = readRun(roleId, generation)
    return write && write.id !== latest?.id
      ? [projectNativeIssueRun(write), projectNativeIssueRun(latest)]
      : [projectNativeIssueRun(latest)]
  })
  const runs: Array<SessionIssueRun | undefined> = [
    ...persistentRuns,
    ...unsettledColdRuns.map((row) => projectNativeIssueRun(row)),
  ]
  const cursors = contexts.map((context) => {
    if (!context.lastRunId || !context.nativeSessionId || context.bindingGeneration === undefined) {
      return undefined
    }
    const roleId = context.roleId ?? LEAD_ROLE_ID
    return projectNativeIssueRun(
      database
        .select(issueRunColumns)
        .from(agentRuns)
        .where(
          and(
            eq(agentRuns.id, context.lastRunId),
            eq(agentRuns.sessionId, sessionId),
            eq(agentRuns.roleId, roleId),
            eq(agentRuns.nativeSessionId, context.nativeSessionId),
            eq(agentRuns.bindingGeneration, context.bindingGeneration),
            ne(agentRuns.controlDisposition, 'abandoned'),
            isNull(agentRuns.forkSourceRunId),
            sql`NOT EXISTS (
              SELECT 1 FROM agent_runs AS later
              WHERE later.session_id=${sessionId} AND later.role_id=${roleId}
                AND later.role_persistence='persistent'
                AND later.binding_generation=${context.bindingGeneration}
                AND later.rowid > (SELECT rowid FROM agent_runs WHERE id=${context.lastRunId})
                AND (later.status NOT IN ('failed','interrupted')
                  OR later.dispatch_phase NOT IN ('not_sent','rejected'))
            )`,
          ),
        )
        .get(),
    )
  })
  const operations: SessionIssueOperationEntry[] = [...persistentRoleIds].flatMap((roleId) => {
    const row = database
      .select({
        id: nativeRebuildOperations.id,
        agentId: nativeRebuildOperations.agentId,
        stage: nativeRebuildOperations.stage,
        provisionalNativeSessionId: nativeRebuildOperations.provisionalNativeSessionId,
        checkAction: nativeRebuildOperations.checkAction,
      })
      .from(nativeRebuildOperations)
      .where(
        and(
          eq(nativeRebuildOperations.sessionId, sessionId),
          eq(nativeRebuildOperations.roleId, roleId),
        ),
      )
      .orderBy(desc(nativeRebuildOperations.createdAt), desc(nativeRebuildOperations.id))
      .limit(1)
      .get()
    return row
      ? [
          {
            roleId,
            agentId: row.agentId,
            operation: {
              id: row.id,
              stage: row.stage,
              provisionalNativeSessionId: row.provisionalNativeSessionId ?? undefined,
              checkAction: row.checkAction ?? undefined,
            },
          },
        ]
      : []
  })
  const candidateRunsById = new Map<string, SessionIssueRun>()
  for (const run of [...runs, ...cursors]) {
    if (run && !candidateRunsById.has(run.id)) {
      candidateRunsById.set(run.id, run)
    }
  }
  const incomplete = [...candidateRunsById.values()].flatMap((run) => {
    if (run.dispatchPhase !== 'ended') return []
    if (run.status === 'interrupted' && isStopFailure(run.failureKind)) {
      return database.get(sql`
        SELECT sequence FROM agent_event_journal WHERE run_id=${run.id} AND event_type='pact.output_unavailable' LIMIT 1
      `)
        ? [run.id]
        : []
    }
    return !hasCompleteOutputForSessionIssue(database, run.id) ? [run.id] : []
  })
  return {
    issues: projectSessionIssues(sessionId, contexts, runs, cursors, incomplete, operations, {
      activeRoleIds,
      roleDisplayNames,
    }),
    bindings: contexts.filter((ctx) => Boolean(ctx.nativeSessionId)).length,
  }
}

export function refreshNativeSessionMetadata(
  database: PactDrizzleDatabase,
  sessionId: string,
): void {
  const facts = nativeSessionIssueMetadata(database, sessionId)
  const unreadyFork = Boolean(
    database
      .select({ id: sessionForkOperations.id })
      .from(sessionForkOperations)
      .where(
        and(
          eq(sessionForkOperations.sessionId, sessionId),
          sql`(
            ${sessionForkOperations.ready}=0
            OR NOT EXISTS (SELECT 1 FROM ${nativeForkIntents} i WHERE i.operation_id=${sessionForkOperations.id})
            OR EXISTS (
              SELECT 1 FROM ${nativeForkIntents} i
              WHERE i.operation_id=${sessionForkOperations.id}
                AND NOT EXISTS (
                  SELECT 1 FROM ${nativeAgentContexts} c
                  WHERE c.session_id=${sessionForkOperations.sessionId}
                    AND (
                      (c.agent_id=i.agent_id AND c.native_session_id IS NOT NULL)
                      OR (c.role_id=${LEAD_ROLE_ID} AND c.binding_generation > 1)
                    )
                )
            )
          )`,
        ),
      )
      .limit(1)
      .get(),
  )
  updateSessionNativeMetadata(
    database,
    sessionId,
    unreadyFork ||
      facts.issues.agents.some(
        (issue) =>
          issue.phase !== 'resolved' &&
          !(
            issue.phase === 'notice' &&
            (issue.noticeTone === 'neutral' ||
              issue.titleKey === 'conversation.notice.session_occupied' ||
              issue.titleKey === 'conversation.notice.session_archived')
          ),
      ),
  )
}

/** Called within the mutation's transaction; counts describe only visible attention. */
export function updateSessionNativeMetadata(
  database: PactDrizzleDatabase,
  sessionId: string,
  needsAttention?: boolean,
): void {
  const row = database
    .select({
      session: {
        projectId: sessions.projectId,
        parentSessionId: sessions.parentSessionId,
        archivedAt: sessions.archivedAt,
        status: sessions.status,
        workspaceVisible: sessions.workspaceVisible,
        needsAttention: sessions.needsAttention,
      },
      projectArchivedAt: projects.archivedAt,
      parentArchived: sql<number>`EXISTS (SELECT 1 FROM sessions p WHERE p.id = ${sessions.parentSessionId} AND (p.archived_at IS NOT NULL OR p.status = 'archived'))`,
    })
    .from(sessions)
    .innerJoin(projects, eq(projects.id, sessions.projectId))
    .where(eq(sessions.id, sessionId))
    .get()
  if (!row) return
  const visible =
    !row.session.archivedAt &&
    row.session.status !== 'archived' &&
    !row.projectArchivedAt &&
    !row.parentArchived
  const attention = needsAttention ?? row.session.needsAttention
  if (visible === row.session.workspaceVisible && attention === row.session.needsAttention) return
  const delta =
    Number(visible && attention) -
    Number(row.session.workspaceVisible && row.session.needsAttention)
  database
    .update(sessions)
    .set({ workspaceVisible: visible, needsAttention: attention })
    .where(eq(sessions.id, sessionId))
    .run()
  if (delta) {
    database
      .update(projects)
      .set({ needsAttentionCount: sql`${projects.needsAttentionCount} + ${delta}` })
      .where(eq(projects.id, row.session.projectId))
      .run()
    database
      .update(nativePresenceMetadata)
      .set({ attentionTotal: sql`${nativePresenceMetadata.attentionTotal} + ${delta}` })
      .where(eq(nativePresenceMetadata.id, 1))
      .run()
  }
}

/** The Project owner changes exactly its own indexed scope in its existing transaction. */
export function updateProjectNativeVisibility(
  database: PactDrizzleDatabase,
  projectId: string,
): void {
  const project = database
    .select({ archivedAt: projects.archivedAt, count: projects.needsAttentionCount })
    .from(projects)
    .where(eq(projects.id, projectId))
    .get()
  if (!project) return
  database
    .update(sessions)
    .set({ workspaceVisible: false })
    .where(eq(sessions.projectId, projectId))
    .run()
  if (!project.archivedAt)
    database
      .update(sessions)
      .set({ workspaceVisible: true })
      .where(
        and(
          eq(sessions.projectId, projectId),
          isNull(sessions.archivedAt),
          sql`${sessions.status} <> 'archived'`,
          sql`(${sessions.parentSessionId} IS NULL OR NOT EXISTS (SELECT 1 FROM sessions p WHERE p.id = ${sessions.parentSessionId} AND (p.archived_at IS NOT NULL OR p.status = 'archived')))`,
        ),
      )
      .run()
  const count = project.archivedAt
    ? 0
    : database
        .select({ value: sql<number>`count(*)` })
        .from(sessions)
        .where(
          and(
            eq(sessions.projectId, projectId),
            sql`${sessions.workspaceVisible} = 1 AND ${sessions.needsAttention} = 1`,
          ),
        )
        .get()!.value
  database
    .update(projects)
    .set({ needsAttentionCount: count })
    .where(eq(projects.id, projectId))
    .run()
  if (count !== project.count)
    database
      .update(nativePresenceMetadata)
      .set({
        attentionTotal: sql`${nativePresenceMetadata.attentionTotal} + ${count - project.count}`,
      })
      .where(eq(nativePresenceMetadata.id, 1))
      .run()
}
