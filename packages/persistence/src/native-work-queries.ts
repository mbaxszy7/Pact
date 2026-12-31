import { sql, type SQL, type SQLWrapper } from 'drizzle-orm'

import type { PactDrizzleDatabase } from './drizzle-database.js'

import { agentRuns } from './schema/index.js'

// Keep the literal outer predicate identical to agent_runs_native_quit_unsettled_idx.
// Each gate narrows this set without scanning settled history.
export function nativeRunCandidateSql(run: SQLWrapper = agentRuns) {
  return sql`${run}.fork_source_run_id IS NULL AND (
    (${run}.status IN ('starting','running','recovering') AND ${run}.control_disposition <> 'abandoned')
    OR ${run}.native_effects_state IN ('pending','unknown')
    OR (${run}.dispatch_phase IN ('possibly_sent','accepted','ended') AND ${run}.native_outcome IS NULL)
  )`
}

export function liveNativeRunSql() {
  return sql`(fork_source_run_id IS NULL AND (
    (status IN ('starting','running','recovering') AND control_disposition <> 'abandoned')
    OR native_effects_state = 'pending'
  ))`
}

export function isolatedColdHistorySql() {
  return sql`role_persistence = 'ephemeral_cold' AND turn_write_access = 'read_only'
    AND status IN ('completed','failed','interrupted') AND coalesce(native_effects_state, 'settled') <> 'pending'`
}

// A settled read cannot clear a prior write. Live turns always retain ownership.
export function isPersistentTurnNotSupersededSql(run: SQLWrapper = agentRuns) {
  return sql`(
    ${run}.status IN ('starting','running','recovering')
    OR ${run}.native_effects_state = 'pending'
    OR NOT EXISTS (
      SELECT 1 FROM agent_runs AS later INDEXED BY agent_runs_native_role_generation_latest_idx
      WHERE later.session_id = ${run}.session_id AND later.role_id = ${run}.role_id
        AND later.binding_generation = ${run}.binding_generation
        AND later.created_at >= ${run}.created_at AND later.rowid > ${run}.rowid
        AND later.agent_id = ${run}.agent_id
        AND later.fork_source_run_id IS NULL AND later.role_persistence = 'persistent'
        AND later.control_disposition <> 'abandoned'
        AND (later.turn_write_access = 'write' OR ${run}.turn_write_access = 'read_only')
        AND later.status = 'completed' AND later.dispatch_phase = 'ended'
        AND later.native_outcome = 'completed' AND later.native_effects_state = 'settled'
    )
  )`
}

// Unknown effects can precede dispatch or survive rejection of a background handoff.
export function unconfirmedForegroundWriteSql() {
  return sql`(fork_source_run_id IS NULL AND control_disposition <> 'abandoned'
    AND turn_write_access = 'write' AND native_outcome IS NULL
    AND (dispatch_phase IN ('possibly_sent','accepted','ended')
      OR native_effects_state = 'unknown')
    AND (role_persistence = 'ephemeral_cold' OR (
      role_persistence = 'persistent'
      AND NOT EXISTS (
        SELECT 1 FROM native_agent_contexts c
        WHERE c.session_id = agent_runs.session_id AND c.role_id = agent_runs.role_id
          AND (c.agent_id <> agent_runs.agent_id OR c.binding_generation <> agent_runs.binding_generation)
      )
      AND ${isPersistentTurnNotSupersededSql()}
    ))
  )`
}

export function workspaceRunWorkSql(scope: SQL, writerRoleId?: string) {
  return sql`SELECT session_id FROM agent_runs INDEXED BY agent_runs_native_quit_unsettled_idx
    WHERE ${scope} AND ${nativeRunCandidateSql()}
      AND (${liveNativeRunSql()} OR (
        ${writerRoleId ? sql`role_id = ${writerRoleId} AND` : sql``}${unconfirmedForegroundWriteSql()}
      ))`
}

// SQLite needs both complete literal predicates even when the live subset is narrower.
export function rebuildWorkBranches(scope: SQL, conservative = false) {
  return {
    pendingRebuildStage: sql`SELECT session_id FROM native_rebuild_operations INDEXED BY native_rebuild_operations_one_pending_idx
      WHERE ${scope} AND stage IN ('preparing','creating','seeding','unconfirmed')
      ${conservative ? sql`` : sql`AND stage IN ('preparing','creating','seeding')`}`,
    pendingRebuildWork: sql`SELECT session_id FROM native_rebuild_operations INDEXED BY native_rebuild_operations_unsettled_work_idx
      WHERE ${scope} AND native_work_state IN ('pending','unknown')
      ${conservative ? sql`AND (native_work_state = 'pending' OR stage <> 'superseded')` : sql`AND native_work_state = 'pending'`}`,
  }
}

export function effectiveRebuildWorkSql(scope: SQL, conservative: boolean) {
  const branches = rebuildWorkBranches(scope, conservative)
  return sql`${branches.pendingRebuildStage} UNION ALL ${branches.pendingRebuildWork}`
}

export function liveRebuildWorkSql(scope: SQL) {
  return effectiveRebuildWorkSql(scope, false)
}

export function unreadyForkChildSql(sessionId: string) {
  return sql`SELECT session_id FROM session_fork_operations
    WHERE session_id = ${sessionId} AND ready = 0`
}

// Pending effects and creation states have different indexes. Concurrent source forks and
// permanent deletion include undispatched prepared intents on unready forks. Archive,
// quit, idle and settings checks keep the default live-work predicate.
export function liveForkWorkSql(
  session: string | SQL | { after: string },
  sourceOnly = false,
  includePrepared = false,
): SQL {
  const page = typeof session === 'object' && 'after' in session
  const side = (column: SQL, sessionIndex?: SQL) => {
    const scope = page ? sql`${column} > ${session.after}` : sql`${column} = ${session}`
    // Start point lookups at the session and global pages at the sparse intent indexes.
    const select = (index: SQL) => {
      const intents = sql`native_fork_intents i INDEXED BY ${index}`
      const from = sessionIndex
        ? sql`session_fork_operations f INDEXED BY ${sessionIndex} CROSS JOIN ${intents}`
        : sql`${intents} CROSS JOIN session_fork_operations f`
      return sql`SELECT ${column} AS session_id FROM ${from}
        WHERE ${scope} AND f.id = i.operation_id`
    }
    const recoveryFilter = includePrepared
      ? sql`AND (i.state <> 'prepared' OR f.ready = 0)`
      : sql`AND i.state IN ('forking','initializing')`
    return sql`${select(sql`native_fork_intents_work_idx`)} AND i.native_work_state = 'pending'
      UNION ALL
      ${select(sql`native_fork_intents_recovery_idx`)}
        AND (i.native_work_state = 'pending' OR i.state IN ('forking','initializing')
          OR (i.state = 'prepared' AND i.dispatched = 0))
        AND i.native_work_state <> 'pending' ${recoveryFilter}`
  }
  // After commit, only the destination checkout hosts the native fork.
  if (page) return side(sql`coalesce(f.session_id, f.source_session_id)`)
  const source = side(sql`f.source_session_id`, sql`session_forks_source_pending_idx`)
  return sourceOnly
    ? source
    : sql`${source} UNION ALL ${side(sql`f.session_id`, sql`session_fork_operations_session_id_unique`)}`
}

// A new turn or a role reset retires rebuild control, preserving native_work_state.
export function supersedeUnconfirmedNativeRebuildsTx(
  transaction: PactDrizzleDatabase,
  sessionId: string,
  roleId: string | undefined,
  now: string,
): void {
  transaction.run(sql`
    UPDATE native_rebuild_operations INDEXED BY native_rebuild_operations_one_pending_idx
    SET stage = 'superseded', updated_at = ${now}
    WHERE session_id = ${sessionId} ${roleId === undefined ? sql`` : sql`AND role_id = ${roleId}`}
      AND stage IN ('preparing','creating','seeding','unconfirmed') AND stage = 'unconfirmed'
  `)
}
