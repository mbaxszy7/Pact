import { and, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm'
import { isDeepStrictEqual } from 'node:util'

import {
  workspaceArchivePreviewSchema,
  workspaceArchiveReceiptSchema,
  type TitlePlaceholderKind,
  type WorkspaceArchivePreview,
  type WorkspaceArchiveReceipt,
  type WorkspaceArchiveScope,
} from '@pact/contracts'

import type { PactDrizzleDatabase } from './drizzle-database.js'

import { isSessionLive } from './live-predicates.js'
import {
  liveNativeRunSql,
  nativeRunCandidateSql,
  unconfirmedForegroundWriteSql,
  liveRebuildWorkSql,
  liveForkWorkSql,
} from './native-work-queries.js'
import {
  agentRuns,
  projects,
  roleDelegations,
  sessions,
  sessionWorktrees,
  collaborationInputs,
  workspaceArchiveOperations as operations,
} from './schema/index.js'
import { projectSessionTitle } from './session-projection.js'

export class WorkspaceArchiveConflictError extends Error {
  constructor(
    message: string,
    readonly messageKey?: string,
  ) {
    super(message)
  }
}
export class SessionDeleteScopeChangedError extends WorkspaceArchiveConflictError {}

function sessionArchiveScopeFilter(database: PactDrizzleDatabase, sessionId: string) {
  const target = database
    .select({ parentSessionId: sessions.parentSessionId })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .get()
  return or(
    isNull(operations.sessionId),
    eq(operations.sessionId, sessionId),
    ...(target?.parentSessionId ? [eq(operations.sessionId, target.parentSessionId)] : []),
    sql`${operations.sessionId} IN (SELECT id FROM sessions WHERE parent_session_id = ${sessionId})`,
  )
}

export function workspaceArchiveBlocked(
  database: PactDrizzleDatabase,
  projectId: string,
  sessionId?: string,
  allowUnresolved = false,
): boolean {
  return Boolean(
    database
      .select({ id: operations.id })
      .from(operations)
      .where(
        and(
          eq(operations.projectId, projectId),
          // Match the partial index predicate literally; bound state parameters do not imply it.
          sql`${operations.state} IN ('stopping', 'unresolved')`,
          allowUnresolved ? eq(operations.state, 'stopping') : undefined,
          sessionId ? sessionArchiveScopeFilter(database, sessionId) : undefined,
        ),
      )
      .limit(1)
      .get(),
  )
}

export function assertProjectAvailable(
  database: PactDrizzleDatabase,
  projectId: string,
  messageKey?: string,
): void {
  const project = database
    .select({ archivedAt: projects.archivedAt })
    .from(projects)
    .where(eq(projects.id, projectId))
    .get()
  const projectFence = database
    .select({ id: operations.id })
    .from(operations)
    .where(
      and(
        eq(operations.projectId, projectId),
        isNull(operations.sessionId),
        sql`${operations.state} IN ('stopping', 'unresolved')`,
      ),
    )
    .limit(1)
    .get()
  if (!project || project.archivedAt || projectFence)
    throw new WorkspaceArchiveConflictError(
      'This Project is archived or is being archived. Nothing new was started.',
      messageKey,
    )
}

export function assertSessionAvailable(
  database: PactDrizzleDatabase,
  sessionId: string,
  allowUnresolved = false,
): void {
  const session = database
    .select({
      projectId: sessions.projectId,
      parentSessionId: sessions.parentSessionId,
      archivedAt: sessions.archivedAt,
      status: sessions.status,
    })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .get()
  if (!isSessionLive(session))
    throw new WorkspaceArchiveConflictError('This Session is archived. Nothing new was started.')
  if (session!.parentSessionId) {
    const parent = database
      .select({ archivedAt: sessions.archivedAt, status: sessions.status })
      .from(sessions)
      .where(eq(sessions.id, session!.parentSessionId))
      .get()
    if (!isSessionLive(parent))
      throw new WorkspaceArchiveConflictError(
        'The parent Session is archived. Nothing new was started.',
      )
  }
  const project = database
    .select({ archivedAt: projects.archivedAt })
    .from(projects)
    .where(eq(projects.id, session!.projectId))
    .get()
  if (
    !project ||
    project.archivedAt ||
    workspaceArchiveBlocked(database, session!.projectId, sessionId, allowUnresolved)
  )
    throw new WorkspaceArchiveConflictError(
      'This Session or its Project is being archived. Nothing new was started.',
    )
}

interface ArchiveWorkOptions {
  readonly destructive?: boolean | undefined
  readonly strictRunIds?: readonly string[] | undefined
  readonly deleteKeep?: boolean | undefined
  readonly raw?: boolean | undefined
  readonly removeWorktreeId?: string | undefined
}

export function assertArchiveCommit(
  database: PactDrizzleDatabase,
  scope: WorkspaceArchiveScope,
  operationId?: string,
  options?: ArchiveWorkOptions,
): void {
  const archives = new WorkspaceArchiveRepository(database)
  const context = archives.context(scope)
  let strictRunIds: string[] = []
  if (
    workspaceArchiveBlocked(
      database,
      context.projectId,
      scope.kind === 'session' ? scope.sessionId : undefined,
    )
  ) {
    const receipt = operationId ? archives.read(operationId) : undefined
    if (
      !receipt ||
      receipt.state !== 'stopping' ||
      JSON.stringify(receipt.preview.scope) !== JSON.stringify(scope)
    )
      throw new WorkspaceArchiveConflictError('Another archive operation is still settling.')
    strictRunIds = archives.readUnresolvedScopeOptions(receipt.preview.operationId).strictRunIds
  }
  if (
    archives.hasWorkspaceOwners(scope) ||
    archiveScopeHasNativeWork(database, scope, [], { ...options, strictRunIds })
  )
    throw new WorkspaceArchiveConflictError(
      'Native work has not been confirmed ended. Nothing was archived.',
    )
}

interface ArchivePreviewTargets {
  readonly runIds: string[]
  readonly clientMessageIds: string[]
  readonly inputIds: string[]
  readonly fanoutBatchIds: string[]
  readonly delegationIds: string[]
  readonly hasUnresolved: boolean
}

function extractArchivePreviewTargets(
  tasks: WorkspaceArchivePreview['tasks'],
): ArchivePreviewTargets {
  const runIds = new Set<string>()
  const clientMessageIds = new Set<string>()
  const inputIds = new Set<string>()
  const fanoutBatchIds = new Set<string>()
  const delegationIds = new Set<string>()
  let hasUnresolved = false
  for (const task of tasks) {
    for (const part of task.identity.split('|')) {
      if (!part) continue
      let m: RegExpExecArray | null
      if ((m = /^run:([^:]+):/u.exec(part))?.[1]) runIds.add(m[1])
      else if ((m = /^(?:send|route|pending):([^:]+)(?::[^:]+)?$/u.exec(part))?.[1])
        clientMessageIds.add(m[1])
      else if ((m = /^(?:input|received):([^:]+)$/u.exec(part))?.[1]) inputIds.add(m[1])
      else if ((m = /^fanout:(?:[^:]+:)?([^:]+)$/u.exec(part))?.[1]) fanoutBatchIds.add(m[1])
      else if ((m = /^delegation:batch:([^:]+)$/u.exec(part))?.[1]) fanoutBatchIds.add(m[1])
      else if ((m = /^delegation:([^:]+)(?::([^:]+))?$/u.exec(part))?.[1]) {
        if ((!m[2] && m[1] === task.sessionId) || m[1] === 'batch') hasUnresolved = true
        else delegationIds.add(m[1])
      } else hasUnresolved = true
    }
  }
  return {
    runIds: [...runIds],
    clientMessageIds: [...clientMessageIds],
    inputIds: [...inputIds],
    fanoutBatchIds: [...fanoutBatchIds],
    delegationIds: [...delegationIds],
    hasUnresolved,
  }
}

export function extractArchivePreviewRunIds(tasks: WorkspaceArchivePreview['tasks']): string[] {
  return extractArchivePreviewTargets(tasks).runIds
}

function resolveArchiveStrictRunIds(
  database: PactDrizzleDatabase,
  scope: WorkspaceArchiveScope,
  tasks: WorkspaceArchivePreview['tasks'],
  extraRunIds: readonly string[] = [],
): string[] {
  const t = extractArchivePreviewTargets(tasks)
  const resolved = new Set<string>([...t.runIds, ...extraRunIds])
  if (
    !t.runIds.length &&
    !t.clientMessageIds.length &&
    !t.inputIds.length &&
    !t.fanoutBatchIds.length &&
    !t.delegationIds.length
  )
    return [...resolved]
  const previewSessionIds = [...new Set(tasks.map((task) => task.sessionId))]
  if (!previewSessionIds.length) return [...resolved]
  const scopeFilter =
    scope.kind === 'session'
      ? or(eq(sessions.id, scope.sessionId), eq(sessions.parentSessionId, scope.sessionId))
      : eq(sessions.projectId, scope.projectId)
  const sessionIds = database
    .select({ id: sessions.id })
    .from(sessions)
    .where(and(inArray(sessions.id, previewSessionIds), scopeFilter))
    .all()
    .map((r) => r.id)
  if (!sessionIds.length) return [...resolved]
  const fanoutIds = new Set(t.fanoutBatchIds)
  const delegationIds = new Set(t.delegationIds)
  const seedRunIds = new Set<string>(t.runIds)
  if (t.inputIds.length) {
    for (const row of database
      .select({ id: collaborationInputs.materializedRunId })
      .from(collaborationInputs)
      .where(
        and(
          inArray(collaborationInputs.sessionId, sessionIds),
          inArray(collaborationInputs.id, t.inputIds),
        ),
      )
      .all()) {
      if (row.id) {
        resolved.add(row.id)
        seedRunIds.add(row.id)
      }
    }
  }
  const initialRunPredicates = [
    ...(t.clientMessageIds.length
      ? [
          and(
            inArray(agentRuns.userMessageId, t.clientMessageIds),
            isNull(agentRuns.forkSourceRunId),
          ),
        ]
      : []),
    ...(seedRunIds.size ? [inArray(agentRuns.id, [...seedRunIds])] : []),
  ]
  const parentRunSeeds = new Set<string>()
  if (initialRunPredicates.length) {
    for (const row of database
      .select({
        id: agentRuns.id,
        fanoutBatchId: agentRuns.fanoutBatchId,
        delegationId: agentRuns.delegationId,
      })
      .from(agentRuns)
      .where(and(inArray(agentRuns.sessionId, sessionIds), or(...initialRunPredicates)))
      .all()) {
      resolved.add(row.id)
      parentRunSeeds.add(row.id)
      if (row.fanoutBatchId) fanoutIds.add(row.fanoutBatchId)
      if (row.delegationId) delegationIds.add(row.delegationId)
    }
  }
  const expandDelegations = (predicates: ReturnType<typeof inArray>[]): void => {
    if (!predicates.length) return
    for (const row of database
      .select({
        id: roleDelegations.id,
        specialistRunId: roleDelegations.specialistRunId,
        resumeLeadRunId: roleDelegations.resumeLeadRunId,
        fanoutBatchId: roleDelegations.fanoutBatchId,
      })
      .from(roleDelegations)
      .where(and(inArray(roleDelegations.sessionId, sessionIds), or(...predicates)))
      .all()) {
      delegationIds.add(row.id)
      if (row.specialistRunId) resolved.add(row.specialistRunId)
      if (row.resumeLeadRunId) resolved.add(row.resumeLeadRunId)
      if (row.fanoutBatchId) fanoutIds.add(row.fanoutBatchId)
    }
  }
  if (parentRunSeeds.size) {
    expandDelegations([
      inArray(roleDelegations.parentRunId, [...parentRunSeeds]),
      inArray(roleDelegations.specialistRunId, [...parentRunSeeds]),
    ])
  }
  if (delegationIds.size) expandDelegations([inArray(roleDelegations.id, [...delegationIds])])
  if (fanoutIds.size) expandDelegations([inArray(roleDelegations.fanoutBatchId, [...fanoutIds])])
  const linkedPredicates = [
    ...(delegationIds.size ? [inArray(agentRuns.delegationId, [...delegationIds])] : []),
    ...(fanoutIds.size ? [inArray(agentRuns.fanoutBatchId, [...fanoutIds])] : []),
  ]
  if (linkedPredicates.length) {
    for (const row of database
      .select({ id: agentRuns.id })
      .from(agentRuns)
      .where(
        and(
          inArray(agentRuns.sessionId, sessionIds),
          isNull(agentRuns.forkSourceRunId),
          or(...linkedPredicates),
        ),
      )
      .all()) {
      resolved.add(row.id)
    }
  }
  return [...resolved]
}

interface StoredArchiveResultsEnvelope {
  readonly tasks: WorkspaceArchiveReceipt['tasks']
  readonly destructive: boolean
  readonly strictRunIds: string[]
  readonly removeWorktreeId?: string
  readonly legacy?: true
}

const ARCHIVE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu

function parseValidatedArchiveRow(row: {
  readonly id: string
  readonly projectId: string
  readonly sessionId: string | null
  readonly previewJson: string
  readonly resultsJson: string
}): { readonly preview: WorkspaceArchivePreview; readonly results: StoredArchiveResultsEnvelope } {
  if (Buffer.byteLength(row.previewJson) + Buffer.byteLength(row.resultsJson) > 32 * 1024) {
    throw new WorkspaceArchiveConflictError('The archive receipt exceeds its read budget.')
  }
  let rawPreview: unknown
  let rawResults: unknown
  try {
    rawPreview = JSON.parse(row.previewJson)
    rawResults = JSON.parse(row.resultsJson)
  } catch {
    throw new WorkspaceArchiveConflictError('Stored archive receipt is corrupted.')
  }
  const parsedPreview = workspaceArchivePreviewSchema.safeParse(rawPreview)
  if (!parsedPreview.success) {
    throw new WorkspaceArchiveConflictError('Stored archive preview is corrupted.')
  }
  const preview = parsedPreview.data
  const scopeMatches =
    preview.operationId === row.id &&
    preview.projectId === row.projectId &&
    (row.sessionId !== null
      ? preview.scope.kind === 'session' && preview.scope.sessionId === row.sessionId
      : preview.scope.kind === 'project' && preview.scope.projectId === row.projectId)
  if (!scopeMatches) {
    throw new WorkspaceArchiveConflictError(
      'Stored archive preview does not match its operation row.',
    )
  }
  if (Array.isArray(rawResults)) {
    return {
      preview,
      results: {
        tasks: workspaceArchiveReceiptSchema.shape.tasks.parse(rawResults),
        destructive: true,
        strictRunIds: [],
        legacy: true,
      },
    }
  }
  if (!rawResults || typeof rawResults !== 'object') {
    throw new WorkspaceArchiveConflictError('Stored archive receipt results are corrupted.')
  }
  const tasks = Reflect.get(rawResults, 'tasks')
  const destructive = Reflect.get(rawResults, 'destructive')
  const strictRunIds = Reflect.get(rawResults, 'strictRunIds')
  const removeWorktreeId = Reflect.get(rawResults, 'removeWorktreeId')
  if (
    (removeWorktreeId !== undefined &&
      (typeof removeWorktreeId !== 'string' ||
        !destructive ||
        preview.scope.kind !== 'session' ||
        preview.worktree?.id !== removeWorktreeId)) ||
    !Array.isArray(tasks) ||
    typeof destructive !== 'boolean' ||
    !Array.isArray(strictRunIds) ||
    !strictRunIds.every((v) => typeof v === 'string' && ARCHIVE_UUID_RE.test(v))
  ) {
    throw new WorkspaceArchiveConflictError('Stored archive receipt results are corrupted.')
  }
  return {
    preview,
    results: {
      tasks: workspaceArchiveReceiptSchema.shape.tasks.parse(tasks),
      destructive,
      strictRunIds: [...strictRunIds],
      ...(removeWorktreeId ? { removeWorktreeId } : {}),
    },
  }
}

/** Durable native-work predicates include old bindings and both sides of Forks. */
export function archiveScopeHasNativeWork(
  database: PactDrizzleDatabase,
  scope: WorkspaceArchiveScope,
  ignoredRunIds: string[] = [],
  options?: ArchiveWorkOptions,
): boolean {
  // Unqualified reads and destructive crash recovery retain the raw audit fence.
  const raw = options?.raw ?? options?.destructive === undefined
  const strictRunIds = options?.strictRunIds?.length ? [...new Set(options.strictRunIds)] : []
  const ignored = ignoredRunIds.length
    ? sql`AND id NOT IN (${sql.join(
        ignoredRunIds.map((id) => sql`${id}`),
        sql`, `,
      )})`
    : sql``
  const ignoredContexts = ignoredRunIds.length
    ? sql`AND (n.last_run_id IS NULL OR n.last_run_id NOT IN (${sql.join(
        ignoredRunIds.map((id) => sql`${id}`),
        sql`, `,
      )}))`
    : sql``
  const strict = strictRunIds.length
    ? sql`OR agent_runs.id IN (${sql.join(
        strictRunIds.map((id) => sql`${id}`),
        sql`, `,
      )})`
    : sql``
  const runFilter = raw
    ? sql``
    : sql`AND (${liveNativeRunSql()}
    ${options?.deleteKeep && !options.removeWorktreeId ? sql`` : sql`OR ${unconfirmedForegroundWriteSql()}`}
    ${strict})`
  const rawHistory = raw
    ? sql`
      OR EXISTS (SELECT 1 FROM native_rebuild_operations INDEXED BY native_rebuild_operations_unsettled_work_idx
        WHERE session_id = ${sessions.id} AND native_work_state IN ('pending','unknown'))
      OR EXISTS (SELECT 1 FROM session_fork_operations f JOIN native_fork_intents i ON i.operation_id=f.id
        WHERE (f.session_id=${sessions.id} OR f.source_session_id=${sessions.id}) AND i.native_work_state IN ('pending','unknown'))`
    : sql``
  return Boolean(
    database
      .select({ id: sessions.id })
      .from(sessions)
      .where(
        and(
          scope.kind === 'session'
            ? or(eq(sessions.id, scope.sessionId), eq(sessions.parentSessionId, scope.sessionId))
            : eq(sessions.projectId, scope.projectId),
          sql`(
      EXISTS (SELECT 1 FROM agent_runs INDEXED BY agent_runs_native_quit_unsettled_idx
        WHERE session_id=${sessions.id} AND ${nativeRunCandidateSql()} ${ignored} ${runFilter})
      OR EXISTS (SELECT 1 FROM incremental_triages WHERE session_id=${sessions.id} AND phase='analyzing' ${ignored})
      OR EXISTS (${liveRebuildWorkSql(sql`session_id = ${sessions.id}`)})
      OR EXISTS (SELECT 1 FROM native_agent_contexts n WHERE n.session_id=${sessions.id}
        AND n.continuation_state IN ('responding','waiting_user','checking','rebuilding') ${ignoredContexts})
      OR EXISTS (${liveForkWorkSql(sql`${sessions.id}`)})
      ${rawHistory}
    )`,
        ),
      )
      .limit(1)
      .get(),
  )
}

export class WorkspaceArchiveRepository {
  constructor(private readonly database: PactDrizzleDatabase) {}

  unresolvedOperations(scope: WorkspaceArchiveScope): string[] {
    const context = this.context(scope)
    const rows = this.database
      .select({ id: operations.id })
      .from(operations)
      .where(
        and(
          eq(operations.projectId, context.projectId),
          sql`${operations.state} IN ('stopping', 'unresolved')`,
          eq(operations.state, 'unresolved'),
          scope.kind === 'session'
            ? sessionArchiveScopeFilter(this.database, scope.sessionId)
            : undefined,
        ),
      )
      .limit(6)
      .all()
    if (rows.length > 5)
      throw new WorkspaceArchiveConflictError(
        'Check earlier archives on the affected Sessions individually before archiving this Project.',
      )
    return rows.map((row) => row.id)
  }

  sessionMetadata(sessionId: string):
    | {
        title: string
        titlePlaceholderKind?: TitlePlaceholderKind
        projectId: string
      }
    | undefined {
    const row = this.database
      .select({
        title: sessions.title,
        titleSource: sessions.titleSource,
        parentSessionId: sessions.parentSessionId,
        projectId: sessions.projectId,
      })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .get()
    if (!row) return undefined
    const projected = projectSessionTitle(
      row.title,
      row.titleSource,
      row.parentSessionId ? 'side_chat' : 'session',
    )
    return {
      title: projected.title,
      ...(projected.titlePlaceholderKind
        ? { titlePlaceholderKind: projected.titlePlaceholderKind }
        : {}),
      projectId: row.projectId,
    }
  }

  pendingInputs(
    scope: WorkspaceArchiveScope,
    dispatchingOnly = false,
    ignoreProvenUndeliveredPausedInputs = false,
  ) {
    return this.database
      .select({
        sessionId: collaborationInputs.sessionId,
        id: collaborationInputs.id,
        queueState: collaborationInputs.queueState,
      })
      .from(collaborationInputs)
      .innerJoin(sessions, eq(sessions.id, collaborationInputs.sessionId))
      .where(
        and(
          scope.kind === 'session'
            ? or(eq(sessions.id, scope.sessionId), eq(sessions.parentSessionId, scope.sessionId))
            : eq(sessions.projectId, scope.projectId),
          sql`${collaborationInputs.state} IN ('accepted','blocked')`,
          dispatchingOnly ? eq(collaborationInputs.queueState, 'dispatching') : undefined,
          // Steer delivery state lives on the operation, not the queue row. Any
          // ambiguous attempt keeps the fence even if a later attempt was refused.
          ignoreProvenUndeliveredPausedInputs
            ? sql`(
            ${collaborationInputs.queueState} <> 'paused'
            OR ${collaborationInputs.materializedRunId} IS NOT NULL
            OR coalesce(json_extract(${collaborationInputs.metadataJson}, '$.claudeSuccessor.phase'),'prepared') <> 'prepared'
            OR EXISTS (SELECT 1 FROM conversation_queue_operations op
              WHERE op.input_id=${collaborationInputs.id} AND op.kind='steer'
                AND op.state NOT IN ('not_started','prepared','refused'))
          )`
            : undefined,
        ),
      )
      .limit(6)
      .all()
  }

  pendingDelegations(scope: WorkspaceArchiveScope): Array<{
    readonly sessionId: string
    readonly identity: string
  }> {
    const tokenExpr = sql<string>`COALESCE('fanout:' || ${roleDelegations.fanoutBatchId}, 'delegation:' || ${roleDelegations.id})`
    return this.database
      .select({
        sessionId: roleDelegations.sessionId,
        identity: tokenExpr,
      })
      .from(roleDelegations)
      .innerJoin(sessions, eq(sessions.id, roleDelegations.sessionId))
      .where(
        and(
          scope.kind === 'session'
            ? or(eq(sessions.id, scope.sessionId), eq(sessions.parentSessionId, scope.sessionId))
            : and(eq(sessions.projectId, scope.projectId), isNull(sessions.archivedAt)),
          or(
            inArray(roleDelegations.status, ['queued_on_turn', 'approved', 'running']),
            and(
              inArray(roleDelegations.status, ['completed', 'declined', 'failed']),
              isNull(roleDelegations.resumeClaimedAt),
            ),
          ),
        ),
      )
      .groupBy(roleDelegations.sessionId, tokenExpr)
      .limit(32)
      .all()
  }

  blocksSession(sessionId: string, allowUnresolved = false): boolean {
    try {
      assertSessionAvailable(this.database, sessionId, allowUnresolved)
      return false
    } catch (error) {
      if (error instanceof WorkspaceArchiveConflictError) return true
      throw error
    }
  }

  hasNativeWork(
    scope: WorkspaceArchiveScope,
    ignoredRunIds: string[] = [],
    options?: ArchiveWorkOptions,
  ): boolean {
    return archiveScopeHasNativeWork(this.database, scope, ignoredRunIds, options)
  }

  context(scope: WorkspaceArchiveScope): {
    title: string
    titlePlaceholderKind?: TitlePlaceholderKind
    projectId: string
  } {
    if (scope.kind === 'project') {
      const project = this.database
        .select()
        .from(projects)
        .where(eq(projects.id, scope.projectId))
        .get()
      if (!project || project.archivedAt)
        throw new WorkspaceArchiveConflictError('This Project is no longer available.')
      return { title: project.name, projectId: project.id }
    }
    const session = this.database
      .select({
        title: sessions.title,
        titleSource: sessions.titleSource,
        parentSessionId: sessions.parentSessionId,
        projectId: sessions.projectId,
        archivedAt: sessions.archivedAt,
      })
      .from(sessions)
      .where(eq(sessions.id, scope.sessionId))
      .get()
    if (!session || session.archivedAt)
      throw new WorkspaceArchiveConflictError('This Session is no longer available.')
    const project = this.database
      .select({ archivedAt: projects.archivedAt })
      .from(projects)
      .where(eq(projects.id, session.projectId))
      .get()
    if (!project || project.archivedAt)
      throw new WorkspaceArchiveConflictError('This Project is no longer available.')
    const projected = projectSessionTitle(
      session.title,
      session.titleSource,
      session.parentSessionId ? 'side_chat' : 'session',
    )
    return {
      title: projected.title,
      ...(projected.titlePlaceholderKind
        ? { titlePlaceholderKind: projected.titlePlaceholderKind }
        : {}),
      projectId: session.projectId,
    }
  }

  prepare(preview: WorkspaceArchivePreview, ownerId: string): WorkspaceArchivePreview {
    const validated = workspaceArchivePreviewSchema.parse(preview)
    const json = JSON.stringify(validated)
    if (Buffer.byteLength(json) > 16 * 1024)
      throw new WorkspaceArchiveConflictError(
        'The archive preview is too large. Nothing was stopped.',
      )
    return this.database.transaction(() => {
      const prior = this.read(preview.operationId)
      if (prior) {
        if (JSON.stringify(prior.preview.scope) !== JSON.stringify(preview.scope))
          throw new WorkspaceArchiveConflictError('This archive operation belongs to another item.')
        return prior.preview
      }
      this.context(preview.scope)
      const now = new Date().toISOString()
      // One open confirmation per Utility; replacing a preview has no task effects.
      this.database
        .update(operations)
        .set({ state: 'cancelled', updatedAt: now })
        .where(and(eq(operations.ownerId, ownerId), sql`${operations.state} = 'prepared'`))
        .run()
      this.database
        .insert(operations)
        .values({
          id: preview.operationId,
          projectId: preview.projectId,
          sessionId: preview.scope.kind === 'session' ? preview.scope.sessionId : null,
          ownerId,
          state: 'prepared',
          previewJson: json,
          createdAt: now,
          updatedAt: now,
        })
        .run()
      return validated
    })
  }

  read(operationId: string): WorkspaceArchiveReceipt | undefined {
    const row = this.database.select().from(operations).where(eq(operations.id, operationId)).get()
    if (!row) return undefined
    const validated = parseValidatedArchiveRow(row)
    let worktreeRemoved = false
    if (row.state === 'archived' && row.sessionId) {
      const bound = this.database
        .select({ status: sessionWorktrees.status })
        .from(sessions)
        .innerJoin(sessionWorktrees, eq(sessions.worktreeId, sessionWorktrees.id))
        .where(eq(sessions.id, row.sessionId))
        .get()
      worktreeRemoved = bound?.status === 'removed'
    }
    return workspaceArchiveReceiptSchema.parse({
      preview: validated.preview,
      state: row.state,
      tasks: validated.results.tasks,
      ...(row.message ? { message: row.message } : {}),
      ...(worktreeRemoved ? { worktreeRemoved: true } : {}),
    })
  }

  readUnresolvedScopeOptions(operationId: string) {
    const row = this.database.select().from(operations).where(eq(operations.id, operationId)).get()
    if (!row) throw new WorkspaceArchiveConflictError('This archive operation no longer exists.')
    const { preview, results: stored } = parseValidatedArchiveRow(row)
    const targets = extractArchivePreviewTargets(preview.tasks)
    const resolved = resolveArchiveStrictRunIds(
      this.database,
      preview.scope,
      preview.tasks,
      stored.strictRunIds,
    )
    return {
      destructive: stored.destructive || targets.hasUnresolved,
      strictRunIds: resolved,
      raw: stored.destructive || targets.hasUnresolved,
      removeWorktreeId: stored.removeWorktreeId,
      legacy: stored.legacy,
      resultsJson: row.resultsJson,
    }
  }

  resolvePreviewStrictRunIds(
    scope: WorkspaceArchiveScope,
    tasks: WorkspaceArchivePreview['tasks'],
    extraRunIds: readonly string[] = [],
  ): string[] {
    return resolveArchiveStrictRunIds(this.database, scope, tasks, extraRunIds)
  }

  claim(
    operationId: string,
    ownerId: string,
    currentTasks: WorkspaceArchivePreview['tasks'],
    ownedRunIds: string[],
    retirePending: () => void,
    options?: ArchiveWorkOptions,
  ): WorkspaceArchiveReceipt {
    return this.database.transaction(() => {
      const receipt = this.read(operationId)
      const row = this.database
        .select({ ownerId: operations.ownerId })
        .from(operations)
        .where(eq(operations.id, operationId))
        .get()
      if (
        !receipt ||
        receipt.state !== 'prepared' ||
        row?.ownerId !== ownerId ||
        Date.now() >= Date.parse(receipt.preview.expiresAt)
      )
        throw new WorkspaceArchiveConflictError(
          'This confirmation expired. Review the current tasks before archiving.',
        )
      if (receipt.preview.blockedReason)
        throw new WorkspaceArchiveConflictError(receipt.preview.blockedReason)
      if (
        currentTasks.some(
          (task) =>
            !receipt.preview.tasks.some(
              (prior) => prior.sessionId === task.sessionId && prior.identity === task.identity,
            ),
        )
      )
        throw new WorkspaceArchiveConflictError(
          'The running tasks changed. Review them again before stopping anything.',
        )
      this.context(receipt.preview.scope)
      if (
        options?.destructive === false &&
        extractArchivePreviewTargets(receipt.preview.tasks).hasUnresolved
      ) {
        throw new WorkspaceArchiveConflictError(
          'The running tasks changed. Review them again before stopping anything.',
        )
      }
      if (this.pendingInputs(receipt.preview.scope, true).length)
        throw new WorkspaceArchiveConflictError(
          'Other native work entered this item. Review its current state before stopping anything.',
        )
      const ownedSet = new Set(ownedRunIds)
      const allPreviewStrictRunIds = resolveArchiveStrictRunIds(
        this.database,
        receipt.preview.scope,
        receipt.preview.tasks,
        options?.strictRunIds,
      )
      const unownedStrictRunIds = allPreviewStrictRunIds.filter((runId) => !ownedSet.has(runId))
      const claimCheckOptions = unownedStrictRunIds.length
        ? { ...options, strictRunIds: unownedStrictRunIds }
        : options
      if (
        archiveScopeHasNativeWork(
          this.database,
          receipt.preview.scope,
          ownedRunIds,
          claimCheckOptions,
        )
      )
        throw new WorkspaceArchiveConflictError(
          'Other native work entered this item. Review its current state before stopping anything.',
        )
      if (
        workspaceArchiveBlocked(
          this.database,
          receipt.preview.projectId,
          receipt.preview.scope.kind === 'session' ? receipt.preview.scope.sessionId : undefined,
        )
      )
        throw new WorkspaceArchiveConflictError(
          'Another archive operation is still settling. Nothing new was stopped.',
        )
      const claimedStrictRunIds = [...new Set([...ownedRunIds, ...allPreviewStrictRunIds])]
      const claimResultsJson = JSON.stringify({
        tasks: [],
        destructive: options?.destructive ?? true,
        strictRunIds: claimedStrictRunIds,
      })
      this.database
        .update(operations)
        .set({
          state: 'stopping',
          resultsJson: claimResultsJson,
          updatedAt: new Date().toISOString(),
        })
        .where(and(eq(operations.id, operationId), eq(operations.state, 'prepared')))
        .run()
      retirePending()
      return this.read(operationId)!
    })
  }

  markWorktreeRemovalStarted(operationId: string, worktreeId: string): void {
    this.database.transaction((tx) => {
      const row = tx.select().from(operations).where(eq(operations.id, operationId)).get()
      if (!row || row.state !== 'stopping')
        throw new WorkspaceArchiveConflictError('The archive is no longer stopping.')
      const { preview, results } = parseValidatedArchiveRow(row)
      if (
        results.legacy ||
        !results.destructive ||
        results.removeWorktreeId ||
        !row.sessionId ||
        preview.worktree?.id !== worktreeId ||
        !tx.get(sql`SELECT 1 FROM sessions WHERE id=${row.sessionId} AND worktree_id=${worktreeId}`)
      )
        throw new WorkspaceArchiveConflictError(
          'The worktree no longer matches the archive confirmation.',
        )
      const resultsJson = JSON.stringify({ ...results, removeWorktreeId: worktreeId })
      parseValidatedArchiveRow({ ...row, resultsJson })
      tx.update(operations)
        .set({ resultsJson, updatedAt: new Date().toISOString() })
        .where(eq(operations.id, operationId))
        .run()
    })
  }

  cancel(operationId: string): WorkspaceArchiveReceipt {
    this.database
      .update(operations)
      .set({ state: 'cancelled', updatedAt: new Date().toISOString() })
      .where(and(eq(operations.id, operationId), eq(operations.state, 'prepared')))
      .run()
    const receipt = this.read(operationId)
    if (!receipt)
      throw new WorkspaceArchiveConflictError('This archive operation no longer exists.')
    return receipt
  }

  finish<T>(
    operationId: string,
    tasks: WorkspaceArchiveReceipt['tasks'],
    commit: () => T,
    options?: ArchiveWorkOptions,
  ): T {
    return this.database.transaction(() => {
      const row = this.database
        .select()
        .from(operations)
        .where(eq(operations.id, operationId))
        .get()
      const receipt = this.read(operationId)
      if (!receipt || !row || receipt.state !== 'stopping')
        throw new WorkspaceArchiveConflictError(
          'Native work has not been confirmed ended. Nothing was archived.',
        )
      const { results: stored } = parseValidatedArchiveRow(row)
      const targets = extractArchivePreviewTargets(receipt.preview.tasks)
      const destructive = stored.destructive || Boolean(options?.destructive)
      const resolvedStrictRunIds = resolveArchiveStrictRunIds(
        this.database,
        receipt.preview.scope,
        receipt.preview.tasks,
        [...stored.strictRunIds, ...(options?.strictRunIds ?? [])],
      )
      if (
        archiveScopeHasNativeWork(this.database, receipt.preview.scope, [], {
          destructive,
          strictRunIds: resolvedStrictRunIds,
          raw: stored.legacy || targets.hasUnresolved,
          deleteKeep: options?.deleteKeep,
          removeWorktreeId: stored.removeWorktreeId,
        })
      )
        throw new WorkspaceArchiveConflictError(
          'Native work has not been confirmed ended. Nothing was archived.',
        )
      const result = commit()
      this.database
        .update(operations)
        .set({
          state: 'archived',
          resultsJson: JSON.stringify({
            ...stored,
            tasks,
            destructive,
            strictRunIds: resolvedStrictRunIds,
          }),
          updatedAt: new Date().toISOString(),
        })
        .where(and(eq(operations.id, operationId), eq(operations.state, 'stopping')))
        .run()
      return result
    })
  }

  fail(
    operationId: string,
    tasks: WorkspaceArchiveReceipt['tasks'],
    message: string,
    unresolved: boolean,
    options?: ArchiveWorkOptions,
  ): void {
    const row = this.database.select().from(operations).where(eq(operations.id, operationId)).get()
    if (!row || row.state !== 'stopping') return
    const { preview, results: stored } = parseValidatedArchiveRow(row)
    const strictRunIds = resolveArchiveStrictRunIds(this.database, preview.scope, preview.tasks, [
      ...stored.strictRunIds,
      ...(options?.strictRunIds ?? []),
    ])
    const serializedResults = stored.legacy
      ? JSON.stringify(tasks)
      : JSON.stringify({
          ...stored,
          tasks,
          strictRunIds,
          destructive: stored.destructive || Boolean(options?.destructive),
        })
    this.database
      .update(operations)
      .set({
        state: unresolved ? 'unresolved' : 'not_archived',
        resultsJson: serializedResults,
        message,
        updatedAt: new Date().toISOString(),
      })
      .where(and(eq(operations.id, operationId), eq(operations.state, 'stopping')))
      .run()
  }

  recover(ownerId: string): void {
    this.database
      .update(operations)
      .set({
        state: 'unresolved',
        message:
          'Pact closed before this archive finished. It has not been resumed. Check the remaining native work.',
        updatedAt: new Date().toISOString(),
      })
      .where(
        and(
          sql`${operations.state} IN ('stopping', 'unresolved')`,
          eq(operations.state, 'stopping'),
          ne(operations.ownerId, ownerId),
        ),
      )
      .run()
  }

  hasWorkspaceOwners(scope: WorkspaceArchiveScope): boolean {
    return Boolean(
      this.database.get(sql`
      SELECT 1 FROM sessions s WHERE ${
        scope.kind === 'session'
          ? sql`(s.id=${scope.sessionId} OR s.parent_session_id=${scope.sessionId})`
          : sql`s.project_id=${scope.projectId}`
      } AND (
          EXISTS (SELECT 1 FROM workspace_write_leases WHERE session_id=s.id)
          OR EXISTS (SELECT 1 FROM workspace_change_sets WHERE session_id=s.id AND state='recording')
        ) LIMIT 1`),
    )
  }

  private hasPendingControl(
    scope: WorkspaceArchiveScope,
    ignoreProvenUndeliveredPausedInputs = false,
  ): boolean {
    return Boolean(
      this.hasWorkspaceOwners(scope) ||
      this.pendingInputs(scope, false, ignoreProvenUndeliveredPausedInputs).length ||
      this.pendingDelegations(scope).length ||
      this.database.get(sql`
        SELECT 1 FROM sessions s WHERE ${
          scope.kind === 'session'
            ? sql`(s.id=${scope.sessionId} OR s.parent_session_id=${scope.sessionId})`
            : sql`s.project_id=${scope.projectId}`
        } AND (
            EXISTS (SELECT 1 FROM collaboration_tasks WHERE session_id=s.id AND active=1
              AND json_extract(state_json,'$.status')='running')
            OR EXISTS (SELECT 1 FROM conversation_messages INDEXED BY conversation_messages_pending_route_idx
              WHERE session_id=s.id AND route_pending_agent_id IS NOT NULL AND route_pending_agent_id IN ('claude','codex','agy'))
          ) LIMIT 1`),
    )
  }

  // Utility has verified physical owners. Re-read the exact failed operation under
  // the write transaction; a released fence is not evidence that Stop succeeded.
  releaseInactiveFailure(
    operationId: string,
    expectedReceipt: WorkspaceArchiveReceipt,
    verification?: {
      resultsJson: string
      removeWorktreeId?: string | undefined
      deleteKeep?: boolean
    },
  ): void {
    this.database.transaction((tx) => {
      const row = tx.select().from(operations).where(eq(operations.id, operationId)).get()
      if (
        !row ||
        row.state !== 'unresolved' ||
        (verification && row.resultsJson !== verification.resultsJson)
      )
        return
      const archives = new WorkspaceArchiveRepository(tx)
      const { preview, results } = parseValidatedArchiveRow(row)
      const scope = preview.scope
      const deleteKeep = verification?.deleteKeep === true && scope.kind === 'session'
      const removalId = results.legacy ? preview.worktree?.id : results.removeWorktreeId
      if (
        results.legacy &&
        !removalId &&
        !tx.get(sql`
        SELECT 1 FROM sessions WHERE id=${row.sessionId} AND worktree_id IS NULL
      `)
      )
        return
      if (
        removalId &&
        !tx.get(sql`
        SELECT 1 FROM sessions s JOIN session_worktrees w ON w.id=s.worktree_id
        WHERE s.id=${row.sessionId} AND s.project_id=${row.projectId}
          AND w.id=${removalId} AND w.project_id=s.project_id AND w.status = 'active'
          AND w.canonical_path=${preview.worktree!.canonicalPath} AND w.branch_name=${preview.worktree!.branchName}
      `)
      )
        return
      if (
        removalId !== verification?.removeWorktreeId ||
        !isDeepStrictEqual(archives.read(operationId), expectedReceipt) ||
        archives.context(scope).projectId !== row.projectId ||
        archives.hasNativeWork(scope, [], { destructive: false, deleteKeep })
      )
        return
      if (archives.hasPendingControl(scope, true)) return
      tx.update(operations)
        .set({
          state: 'not_archived',
          message: 'Nothing was archived.',
          updatedAt: new Date().toISOString(),
        })
        .where(
          and(
            eq(operations.id, operationId),
            eq(operations.state, 'unresolved'),
            eq(operations.resultsJson, row.resultsJson),
          ),
        )
        .run()
    })
  }

  releaseResolved(operationId: string, verifiedLegacyWorktreeId?: string): void {
    let receipt: WorkspaceArchiveReceipt | undefined
    let scopeOptions: ReturnType<WorkspaceArchiveRepository['readUnresolvedScopeOptions']>
    try {
      receipt = this.read(operationId)
      scopeOptions = this.readUnresolvedScopeOptions(operationId)
    } catch {
      // Fail closed: corrupted receipt or preview/row mismatch must preserve the unresolved barrier.
      return
    }
    if (
      !receipt ||
      receipt.state !== 'unresolved' ||
      scopeOptions.removeWorktreeId ||
      (scopeOptions.legacy &&
        receipt.preview.scope.kind === 'session' &&
        (receipt.preview.worktree?.id ??
          this.database
            .select({ id: sessions.worktreeId })
            .from(sessions)
            .where(eq(sessions.id, receipt.preview.scope.sessionId))
            .get()?.id ??
          undefined) !== verifiedLegacyWorktreeId) ||
      this.hasPendingControl(receipt.preview.scope) ||
      archiveScopeHasNativeWork(this.database, receipt.preview.scope, [], scopeOptions)
    )
      return
    this.database
      .update(operations)
      .set({
        state: 'not_archived',
        resultsJson: JSON.stringify(
          receipt.tasks.map((task) =>
            task.outcome === 'unresolved' ? Object.assign({}, task, { outcome: 'finished' }) : task,
          ),
        ),
        message:
          'The remaining work has ended. Nothing was archived; review the item again to archive it.',
        updatedAt: new Date().toISOString(),
      })
      .where(and(eq(operations.id, operationId), eq(operations.state, 'unresolved')))
      .run()
  }
}
