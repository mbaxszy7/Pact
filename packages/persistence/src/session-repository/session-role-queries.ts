import { and, asc, desc, eq, inArray, isNotNull, isNull, ne, or, sql } from 'drizzle-orm'
import { createHash, randomUUID } from 'node:crypto'

import {
  BUILTIN_ADVISOR_ROLE_ID,
  COLLABORATION_PROTOCOL,
  LEAD_ROLE_ID,
  pinnedSkillsSetEqual,
  roleWriteScopeSchema,
  sessionRoleSchema,
  writeApprovalGrantSchema,
  type RuntimeAgentId,
  type SessionRole,
  type SessionSettingsSavePayload,
  type WriteApprovalGrant,
} from '@pact/contracts'

import type { PactDrizzleDatabase } from '../drizzle-database.js'

import { appendAgentEvent } from '../agent-event-journal.js'
import {
  nativeRunCandidateSql,
  supersedeUnconfirmedNativeRebuildsTx,
  unconfirmedForegroundWriteSql,
} from '../native-work-queries.js'
import { readPinnedSkills, pinnedSkillsJson } from '../pinned-skills.js'
import {
  agentRuns,
  collaborationTasks,
  delegationRoleSnapshots,
  nativeAgentContexts,
  roleDelegations,
  sessionRoles,
  sessionSettingsRevisions,
} from '../schema/index.js'
import { refreshRoleMessageSearchDocsTx } from '../search-index-mutations.js'

type DrizzleTransaction = Parameters<Parameters<PactDrizzleDatabase['transaction']>[0]>[0]
type RoleReadDb = Pick<PactDrizzleDatabase, 'select'>
type SessionRoleRow = typeof sessionRoles.$inferSelect

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseSessionWriteScope(json: string | null): SessionRole['writeScope'] {
  if (!json) return null
  const parsed = roleWriteScopeSchema.safeParse(JSON.parse(json))
  return parsed.success && parsed.data.length > 0 ? parsed.data : null
}

export function parseWriteApprovalGrants(json: string | null | undefined): WriteApprovalGrant[] {
  if (!json) return []
  try {
    const raw: unknown = JSON.parse(json)
    if (!Array.isArray(raw)) return []
    const grants: WriteApprovalGrant[] = []
    for (const entry of raw) {
      const parsed = writeApprovalGrantSchema.safeParse(entry)
      if (parsed.success) grants.push(parsed.data)
    }
    return grants
  } catch {
    return []
  }
}

export function toSessionRole(row: SessionRoleRow): SessionRole {
  return {
    id: row.id,
    slug: row.slug,
    isBuiltin: row.isBuiltin,
    definitionRevision: row.definitionRevision,
    displayName: row.displayName,
    specialty: row.specialty,
    capability: row.capability,
    writeScope: row.capability === 'write' ? parseSessionWriteScope(row.writeScopeJson) : null,
    agentId: row.agentId,
    model: row.model,
    effort: row.effort,
    speed: row.speed,
    instructions: row.instructions,
    ...readPinnedSkills(row.pinnedSkillsJson),
    position: row.position,
    retiredAt: row.retiredAt,
  }
}

export function readActiveSessionRolesMapTx(
  db: RoleReadDb,
  sessionIds: readonly string[],
): Map<string, SessionRole[]> {
  const result = new Map<string, SessionRole[]>()
  if (sessionIds.length === 0) return result
  const rows = db
    .select()
    .from(sessionRoles)
    .where(and(inArray(sessionRoles.sessionId, [...sessionIds]), isNull(sessionRoles.retiredAt)))
    .orderBy(asc(sessionRoles.position), asc(sessionRoles.id))
    .all()
  for (const row of rows) {
    let list = result.get(row.sessionId)
    if (!list) {
      list = []
      result.set(row.sessionId, list)
    }
    list.push(toSessionRole(row))
  }
  return result
}

/**
 * Atomically copies active session_roles from a parent/source Session into a newly created
 * Fork or Side Chat. Preserves builtin:advisor and assigns fresh UUIDs to custom roles so
 * independent sessions never share mutable role IDs.
 */
export function cloneActiveSessionRolesTx(
  transaction: Pick<PactDrizzleDatabase, 'select' | 'insert'>,
  sourceSessionId: string,
  targetSessionId: string,
  now: string,
): void {
  const activeRows = transaction
    .select()
    .from(sessionRoles)
    .where(and(eq(sessionRoles.sessionId, sourceSessionId), isNull(sessionRoles.retiredAt)))
    .orderBy(asc(sessionRoles.position), asc(sessionRoles.id))
    .all()
  for (const [index, row] of activeRows.entries()) {
    transaction
      .insert(sessionRoles)
      .values({
        id: row.isBuiltin ? BUILTIN_ADVISOR_ROLE_ID : randomUUID(),
        sessionId: targetSessionId,
        slug: row.slug,
        isBuiltin: row.isBuiltin,
        definitionRevision: 1,
        displayName: row.displayName,
        specialty: row.specialty,
        capability: row.capability,
        writeScopeJson: row.capability === 'write' ? row.writeScopeJson : null,
        agentId: row.agentId,
        model: row.model,
        effort: row.effort,
        speed: row.speed,
        instructions: row.instructions,
        pinnedSkillsJson: row.pinnedSkillsJson,
        position: index,
        retiredAt: null,
        createdAt: now,
        updatedAt: now,
      })
      .run()
  }
}

export function buildResetRoleNativeContextValues(
  nextAgentId: RuntimeAgentId,
  nextGeneration: number,
  updatedAt: string,
  overrides?: {
    readonly state?: 'superseded' | 'missing'
    readonly recoveryReason?: string | null
    readonly recoveryFailureKind?: 'context_resume_failed' | null
    readonly recoveryFailureMessage?: string | null
  },
) {
  return {
    agentId: nextAgentId,
    nativeSessionId: null,
    bindingGeneration: nextGeneration,
    executorId: null,
    continuationState: 'ready' as const,
    recoveryReason: overrides?.recoveryReason ?? null,
    recoveryAction: null,
    permissionRequestsJson: null,
    state: overrides?.state ?? ('superseded' as const),
    lastRunId: null,
    recoveryFailureKind: overrides?.recoveryFailureKind ?? null,
    recoveryFailureMessage: overrides?.recoveryFailureMessage ?? null,
    rebuildMessageCount: null,
    rebuiltThroughSequence: null,
    forkThroughSequence: null,
    occupiedFromGeneration: null,
    deliveredCutoffIdsJson: null,
    deliveredInstructionsSha256: null,
    workspaceSyncJournalSeq: -1,
    updatedAt,
  }
}

export function sha256InstructionsHex(value: string): string {
  return createHash('sha256').update(value.trim(), 'utf8').digest('hex')
}

export function readDeliveredInstructionsSha256(
  db: RoleReadDb,
  sessionId: string,
  roleId: string,
  expected?: {
    readonly bindingGeneration?: number | undefined
    readonly nativeSessionId?: string | undefined
  },
): string | null {
  const row = db
    .select({
      bindingGeneration: nativeAgentContexts.bindingGeneration,
      nativeSessionId: nativeAgentContexts.nativeSessionId,
      deliveredInstructionsSha256: nativeAgentContexts.deliveredInstructionsSha256,
    })
    .from(nativeAgentContexts)
    .where(
      and(eq(nativeAgentContexts.sessionId, sessionId), eq(nativeAgentContexts.roleId, roleId)),
    )
    .get()
  if (!row) return null
  if (
    expected?.bindingGeneration !== undefined &&
    row.bindingGeneration !== expected.bindingGeneration
  ) {
    return null
  }
  if (expected?.nativeSessionId !== undefined && row.nativeSessionId !== expected.nativeSessionId) {
    return null
  }
  return row.deliveredInstructionsSha256 ?? null
}

export function recordDeliveredInstructionsSha256(
  db: Pick<PactDrizzleDatabase, 'update'>,
  input: {
    readonly sessionId: string
    readonly roleId: string
    readonly bindingGeneration: number
    readonly nativeSessionId: string
    readonly sha256: string
  },
): boolean {
  const result = db
    .update(nativeAgentContexts)
    .set({
      deliveredInstructionsSha256: input.sha256,
      updatedAt: new Date().toISOString(),
    })
    .where(
      and(
        eq(nativeAgentContexts.sessionId, input.sessionId),
        eq(nativeAgentContexts.roleId, input.roleId),
        eq(nativeAgentContexts.bindingGeneration, input.bindingGeneration),
        eq(nativeAgentContexts.nativeSessionId, input.nativeSessionId),
      ),
    )
    .run()
  return result.changes > 0
}

/**
 * Resolves the Lead instructions SHA-256 actually present in a forked Codex thread's cutpoint
 * rollout (from the latest forked Lead run's `settingsRevision`), preventing false-positive skips
 * when a Session is forked from an earlier turn before Lead instructions changed.
 */
export function resolveForkDeliveredInstructionsSha256(
  db: RoleReadDb,
  input: {
    readonly sessionId: string
    readonly targetRoleId: string
    readonly agentId: RuntimeAgentId
    readonly nativeSessionId: string
  },
): string | null {
  if (input.agentId !== 'codex' || input.targetRoleId !== LEAD_ROLE_ID) return null
  const cutRun = db
    .select({ settingsRevision: agentRuns.settingsRevision })
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.sessionId, input.sessionId),
        eq(agentRuns.agentId, 'codex'),
        eq(agentRuns.nativeSessionId, input.nativeSessionId),
        isNotNull(agentRuns.nativeTurnId),
        eq(agentRuns.rolePersistence, 'persistent'),
        ne(agentRuns.runPurpose, 'incremental_triage'),
        or(isNull(agentRuns.roleId), eq(agentRuns.roleId, LEAD_ROLE_ID)),
      ),
    )
    .orderBy(desc(agentRuns.createdAt), desc(agentRuns.settingsRevision))
    .limit(1)
    .get()
  if (!cutRun) return null
  const revRow = db
    .select({ leadInstructions: sessionSettingsRevisions.leadInstructions })
    .from(sessionSettingsRevisions)
    .where(
      and(
        eq(sessionSettingsRevisions.sessionId, input.sessionId),
        eq(sessionSettingsRevisions.revision, cutRun.settingsRevision),
      ),
    )
    .get()
  if (!revRow) return null
  return sha256InstructionsHex(revRow.leadInstructions)
}

export function upsertForkNativeContextTx(
  db: PactDrizzleDatabase | DrizzleTransaction,
  input: {
    readonly sessionId: string
    readonly roleId: string
    readonly agentId: RuntimeAgentId
    readonly nativeSessionId: string
    readonly executorId: string | null
    readonly forkThroughSequence: number
  },
): void {
  const deliveredInstructionsSha256 = resolveForkDeliveredInstructionsSha256(db, {
    sessionId: input.sessionId,
    targetRoleId: input.roleId,
    agentId: input.agentId,
    nativeSessionId: input.nativeSessionId,
  })
  const updatedAt = new Date().toISOString()
  db.insert(nativeAgentContexts)
    .values({
      sessionId: input.sessionId,
      roleId: input.roleId,
      agentId: input.agentId,
      nativeSessionId: input.nativeSessionId,
      bindingGeneration: 1,
      executorId: input.executorId,
      state: 'active',
      continuationState: 'ready',
      recoveryAction: 'none',
      forkThroughSequence: input.forkThroughSequence,
      deliveredInstructionsSha256,
      updatedAt,
    })
    .onConflictDoUpdate({
      target: [nativeAgentContexts.sessionId, nativeAgentContexts.roleId],
      set: {
        agentId: input.agentId,
        nativeSessionId: input.nativeSessionId,
        executorId: input.executorId,
        state: 'active',
        continuationState: 'ready',
        recoveryReason: null,
        recoveryFailureKind: null,
        recoveryFailureMessage: null,
        recoveryAction: 'none',
        lastRunId: null,
        permissionRequestsJson: null,
        updatedAt,
        forkThroughSequence: input.forkThroughSequence,
        deliveredInstructionsSha256,
      },
    })
    .run()
}

export function resetRoleNativeContextForCliSwitch(
  transaction: DrizzleTransaction,
  sessionId: string,
  roleId: string,
  nextAgentId: RuntimeAgentId,
  updatedAt: string,
): void {
  // Cold writers and unbound persistent turns have no binding cursor to advance.
  // Retire their control ownership without changing the native effects evidence.
  transaction.run(sql`
    UPDATE agent_runs INDEXED BY agent_runs_native_quit_unsettled_idx
    SET control_disposition = 'abandoned'
    WHERE session_id = ${sessionId} AND role_id = ${roleId} AND ${nativeRunCandidateSql()}
      AND status IN ('completed','failed','interrupted') AND native_effects_state <> 'pending'
      AND ${unconfirmedForegroundWriteSql()}
  `)
  supersedeUnconfirmedNativeRebuildsTx(transaction, sessionId, roleId, updatedAt)
  advanceRoleNativeContextTx(transaction, sessionId, roleId, nextAgentId, updatedAt)
}

export function advanceRoleNativeContextTx(
  transaction: PactDrizzleDatabase,
  sessionId: string,
  roleId: string,
  nextAgentId: RuntimeAgentId,
  updatedAt: string,
): void {
  const existing = transaction
    .select({ bindingGeneration: nativeAgentContexts.bindingGeneration })
    .from(nativeAgentContexts)
    .where(
      and(eq(nativeAgentContexts.sessionId, sessionId), eq(nativeAgentContexts.roleId, roleId)),
    )
    .get()
  const maxPersistentRunGen =
    transaction.get<{ generation: number | null }>(sql`
    SELECT max(binding_generation) AS generation
    FROM agent_runs INDEXED BY agent_runs_native_role_generation_latest_idx
    WHERE session_id = ${sessionId} AND role_id = ${roleId}
      AND fork_source_run_id IS NULL AND role_persistence = 'persistent'
  `)?.generation ?? 0
  if (!existing && maxPersistentRunGen === 0) return
  const nextGeneration = Math.max(existing?.bindingGeneration ?? 0, maxPersistentRunGen) + 1
  const reset = buildResetRoleNativeContextValues(nextAgentId, nextGeneration, updatedAt)
  transaction
    .insert(nativeAgentContexts)
    .values({ sessionId, roleId, ...reset })
    .onConflictDoUpdate({
      target: [nativeAgentContexts.sessionId, nativeAgentContexts.roleId],
      set: reset,
    })
    .run()
}

function sameWriteScope(
  left: readonly string[] | null | undefined,
  right: readonly string[] | null | undefined,
): boolean {
  const a = left && left.length > 0 ? left : []
  const b = right && right.length > 0 ? right : []
  return a.length === b.length && a.every((value, idx) => value === b[idx])
}

// A snapshot can supply execution settings only. Live identity and capability
// remain mandatory, and write grants always require an exact current revision.
export function resolveDelegationRoleTx(
  transaction: RoleReadDb,
  delegation: typeof roleDelegations.$inferSelect,
): SessionRole | undefined {
  const active = transaction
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
    !active ||
    active.agentId !== delegation.targetAgentId ||
    active.capability !== delegation.capability
  )
    return undefined
  if (active.definitionRevision === delegation.targetRoleRevision) return toSessionRole(active)
  if (
    active.definitionRevision < delegation.targetRoleRevision ||
    active.capability !== 'read_only' ||
    delegation.turnWriteAccess !== 'read_only' ||
    delegation.rolePersistence !== 'ephemeral_cold'
  )
    return undefined
  const snapshots = delegationRoleSnapshots
  const saved = transaction
    .select({ roleJson: snapshots.roleJson })
    .from(snapshots)
    .where(
      and(
        eq(snapshots.sessionId, delegation.sessionId),
        eq(snapshots.roleId, active.id),
        eq(snapshots.revision, delegation.targetRoleRevision),
      ),
    )
    .get()
  if (!saved) return undefined
  try {
    const role = sessionRoleSchema.parse(JSON.parse(saved.roleJson))
    if (
      role.id === active.id &&
      role.definitionRevision === delegation.targetRoleRevision &&
      !role.retiredAt &&
      role.agentId === active.agentId &&
      role.capability === 'read_only' &&
      role.slug === delegation.targetRoleSlug &&
      role.displayName === delegation.targetRoleDisplayName
    )
      return role
  } catch {
    // A damaged snapshot must never fall through to the latest instructions.
  }
  return undefined
}

function changedRoleFields(
  existing: SessionRoleRow,
  next: SessionSettingsSavePayload['roles'][number],
): string[] {
  const fields: string[] = []
  for (const key of [
    'slug',
    'displayName',
    'specialty',
    'capability',
    'agentId',
    'model',
    'effort',
    'instructions',
  ] as const) {
    if (existing[key] !== next[key]) fields.push(key)
  }
  if (existing.speed !== (next.speed ?? 'native')) fields.push('speed')
  if (!sameWriteScope(parseSessionWriteScope(existing.writeScopeJson), next.writeScope))
    fields.push('writeScope')
  if (
    next.pinnedSkills !== undefined &&
    !pinnedSkillsSetEqual(
      readPinnedSkills(existing.pinnedSkillsJson).pinnedSkills,
      next.pinnedSkills,
    )
  )
    fields.push('pinnedSkills')
  return fields
}

// Group by the referenced revision first to use the active-only index even on long Sessions.
// Only names and counts leave the settings row, never instructions or paths.
function recordRoleImpact(
  transaction: DrizzleTransaction,
  existing: SessionRoleRow,
  changedFields: readonly string[],
  nextRevision: number | null,
  action: 'keep' | 'stop' | 'invalidate',
  createdAt: string,
): void {
  const d = roleDelegations
  const grouped = transaction
    .select({
      delegationRevision: d.targetRoleRevision,
      parentRunId: d.parentRunId,
      batchId: d.fanoutBatchId,
      running: sql<number>`sum(${d.status} = 'running')`,
      parked: sql<number>`sum(${d.status} = 'running' AND json_extract(${d.clarificationJson}, '$.status') IS 'pending_lead')`,
      queued: sql<number>`sum(${d.status} = 'queued_on_turn')`,
      awaitingApproval: sql<number>`sum(${d.status} = 'awaiting_approval')`,
      approved: sql<number>`sum(${d.status} = 'approved')`,
    })
    .from(d)
    .where(
      and(
        eq(d.sessionId, existing.sessionId),
        eq(d.targetRoleId, existing.id),
        sql`${d.status} IN ('queued_on_turn','approved','awaiting_approval','running')`,
      ),
    )
    .groupBy(d.targetRoleRevision, d.parentRunId, d.fanoutBatchId)
    .orderBy(d.targetRoleRevision, d.parentRunId, d.fanoutBatchId)
  // A save may encounter multiple outstanding batches after recovery. Journal
  // writes do not alter the delegation groups while this transaction is open.
  const pageSize = 16
  for (let offset = 0; ; offset += pageSize) {
    const groups = grouped.limit(pageSize).offset(offset).all()
    for (const {
      delegationRevision,
      parentRunId,
      batchId,
      running,
      parked,
      queued,
      awaitingApproval,
      approved,
    } of groups) {
      appendAgentEvent(transaction, {
        sessionId: existing.sessionId,
        runId: parentRunId,
        eventType: 'delegation.role_changed',
        createdAt,
        payload: JSON.stringify({
          roleId: existing.id,
          delegationRevision,
          previousRevision: existing.definitionRevision,
          nextRevision,
          changedFields,
          batchId,
          running,
          queued,
          awaitingApproval,
          approved,
          action,
          cancelled:
            action === 'keep'
              ? 0
              : queued + awaitingApproval + approved + (action === 'stop' ? running : parked),
        }),
      })
    }
    if (groups.length < pageSize) break
  }
}

export interface SessionRoleReconciliationPlan {
  readonly existingRoleRows: SessionRoleRow[]
  readonly activeRolesById: Map<string, SessionRoleRow>
  readonly resolvedIncoming: Array<{
    role: SessionSettingsSavePayload['roles'][number]
    targetId: string
    position: number
    isExistingActive: boolean
  }>
  readonly removedActiveRoles: SessionRoleRow[]
  readonly gatedRoleIds: string[]
  readonly protectedReviewerRoleIds: string[]
}

export function planSessionRoleReconciliation(
  transaction: DrizzleTransaction,
  sessionId: string,
  incomingRoles: SessionSettingsSavePayload['roles'],
): SessionRoleReconciliationPlan {
  const activeRoleRows = transaction
    .select()
    .from(sessionRoles)
    .where(and(eq(sessionRoles.sessionId, sessionId), isNull(sessionRoles.retiredAt)))
    .all()
  const activeRolesById = new Map(activeRoleRows.map((row) => [row.id, row]))
  const candidateRetiredIds = incomingRoles
    .filter((role) => !role.isBuiltin && !activeRolesById.has(role.id))
    .map((role) => role.id)
  const retiredIdSet = new Set<string>(
    candidateRetiredIds.length > 0
      ? transaction
          .select({ id: sessionRoles.id })
          .from(sessionRoles)
          .where(
            and(
              eq(sessionRoles.sessionId, sessionId),
              inArray(sessionRoles.id, candidateRetiredIds),
            ),
          )
          .all()
          .map((row) => row.id)
      : [],
  )
  const allExistingRoleIds = new Set<string>([...activeRolesById.keys(), ...retiredIdSet])

  const resolvedIncoming = incomingRoles.map((role, index) => {
    if (role.isBuiltin) {
      return { role, targetId: BUILTIN_ADVISOR_ROLE_ID, position: index, isExistingActive: true }
    }
    const existingActive = activeRolesById.get(role.id)
    if (existingActive) {
      return { role, targetId: existingActive.id, position: index, isExistingActive: true }
    }
    // Never unretire or reuse a soft-retired role ID (I1).
    const freshId = allExistingRoleIds.has(role.id) ? randomUUID() : role.id
    return { role, targetId: freshId, position: index, isExistingActive: false }
  })

  const matchedActiveIds = new Set(
    resolvedIncoming.filter((entry) => entry.isExistingActive).map((entry) => entry.targetId),
  )
  const removedActiveRoles = [...activeRolesById.values()].filter(
    (row) => !row.isBuiltin && !matchedActiveIds.has(row.id),
  )
  const gatedRoleIds: string[] = removedActiveRoles.map((row) => row.id)
  const protectedReviewerRoleIds = [...gatedRoleIds]
  for (const entry of resolvedIncoming) {
    if (!entry.isExistingActive) continue
    const existing = activeRolesById.get(entry.targetId)
    if (!existing) continue
    if (
      existing.agentId !== entry.role.agentId ||
      (existing.capability === 'write' && entry.role.capability === 'read_only')
    ) {
      gatedRoleIds.push(existing.id)
    }
    if (
      existing.agentId !== entry.role.agentId ||
      existing.model !== entry.role.model ||
      existing.effort !== entry.role.effort ||
      existing.capability !== entry.role.capability
    ) {
      protectedReviewerRoleIds.push(existing.id)
    }
  }

  return {
    existingRoleRows: activeRoleRows,
    activeRolesById,
    resolvedIncoming,
    removedActiveRoles,
    gatedRoleIds,
    protectedReviewerRoleIds,
  }
}

export function applySessionRoleReconciliationTx(
  transaction: DrizzleTransaction,
  sessionId: string,
  plan: SessionRoleReconciliationPlan,
  currentGrantsJson: string,
  updatedAt: string,
  stopReadOnlyRoleIds: readonly string[] = [],
): { nextGrantsJson: string; affectedBatchIds: string[] } {
  const affectedBatchIds = new Set<string>()
  function trackCancellation(row: { id: string; fanoutBatchId: string | null }) {
    cancelledDelegationIds.add(row.id)
    if (row.fanoutBatchId && affectedBatchIds.size < 2) affectedBatchIds.add(row.fanoutBatchId)
  }
  const invalidatedRoleIds = new Set<string>()
  const changedRoleIds = new Set<string>()
  const cancelledDelegationIds = new Set<string>()
  for (const removed of plan.removedActiveRoles) {
    changedRoleIds.add(removed.id)
    recordRoleImpact(transaction, removed, ['retiredAt'], null, 'invalidate', updatedAt)
    transaction
      .update(sessionRoles)
      .set({ retiredAt: updatedAt, updatedAt })
      .where(and(eq(sessionRoles.sessionId, sessionId), eq(sessionRoles.id, removed.id)))
      .run()
    resetRoleNativeContextForCliSwitch(
      transaction,
      sessionId,
      removed.id,
      removed.agentId,
      updatedAt,
    )
    const retiredDelegations = transaction
      .update(roleDelegations)
      .set({
        approvalPromptJson: null,
        status: 'cancelled',
        declineCode: 'role_retired',
        clarificationJson: null,
        resumeClaimedAt: updatedAt,
        updatedAt,
      })
      .where(
        and(
          eq(roleDelegations.sessionId, sessionId),
          eq(roleDelegations.targetRoleId, removed.id),
          sql`(${roleDelegations.status} IN ('queued_on_turn','awaiting_approval','approved') OR (${roleDelegations.status}='running' AND json_extract(${roleDelegations.clarificationJson}, '$.status')='pending_lead'))`,
        ),
      )
      .returning({ id: roleDelegations.id, fanoutBatchId: roleDelegations.fanoutBatchId })
      .all()
    for (const row of retiredDelegations) trackCancellation(row)
  }

  // Park changing custom slugs first to avoid transient unique collisions during slug swaps.
  for (const entry of plan.resolvedIncoming) {
    if (!entry.isExistingActive || entry.role.isBuiltin) continue
    const existing = plan.activeRolesById.get(entry.targetId)
    if (existing && existing.slug !== entry.role.slug) {
      transaction
        .update(sessionRoles)
        .set({ slug: `__swap-${entry.targetId}` })
        .where(and(eq(sessionRoles.sessionId, sessionId), eq(sessionRoles.id, entry.targetId)))
        .run()
    }
  }

  const renamedRoles: Array<{ roleId: string; displayName: string }> = []
  for (const entry of plan.resolvedIncoming) {
    const { role, targetId, position } = entry
    const writeScopeJson =
      role.capability === 'write' && role.writeScope && role.writeScope.length > 0
        ? JSON.stringify(role.writeScope)
        : null
    const existing = plan.activeRolesById.get(targetId)
    const pins = pinnedSkillsJson(role.pinnedSkills, existing?.pinnedSkillsJson)
    if (existing) {
      const changedFields = changedRoleFields(existing, role)
      if (changedFields.length > 0) {
        changedRoleIds.add(targetId)
        const compatible =
          existing.capability === 'read_only' &&
          role.capability === 'read_only' &&
          existing.agentId === role.agentId &&
          !changedFields.includes('writeScope')
        const action = compatible
          ? stopReadOnlyRoleIds.includes(targetId)
            ? 'stop'
            : 'keep'
          : 'invalidate'
        recordRoleImpact(
          transaction,
          existing,
          changedFields,
          existing.definitionRevision + 1,
          action,
          updatedAt,
        )
        if (action === 'keep') {
          const d = roleDelegations
          const live = transaction
            .select({ id: d.id })
            .from(d)
            .where(
              and(
                eq(d.sessionId, sessionId),
                eq(d.targetRoleId, targetId),
                eq(d.targetRoleRevision, existing.definitionRevision),
                sql`${d.status} IN ('queued_on_turn','approved','awaiting_approval','running')`,
                eq(d.capability, 'read_only'),
                eq(d.turnWriteAccess, 'read_only'),
              ),
            )
            .limit(1)
            .get()
          if (live)
            transaction
              .insert(delegationRoleSnapshots)
              .values({
                sessionId,
                roleId: targetId,
                revision: existing.definitionRevision,
                roleJson: JSON.stringify(toSessionRole(existing)),
              })
              .run()
        } else if (action === 'stop') {
          const stopped = transaction
            .update(roleDelegations)
            .set({
              approvalPromptJson: null,
              status: 'cancelled',
              declineCode: 'user_stopped_role',
              clarificationJson: null,
              resumeClaimedAt: updatedAt,
              updatedAt,
            })
            .where(
              and(
                eq(roleDelegations.sessionId, sessionId),
                eq(roleDelegations.targetRoleId, targetId),
                eq(roleDelegations.capability, 'read_only'),
                eq(roleDelegations.turnWriteAccess, 'read_only'),
                inArray(roleDelegations.status, [
                  'queued_on_turn',
                  'approved',
                  'awaiting_approval',
                  'running',
                ]),
              ),
            )
            .returning({ id: roleDelegations.id, fanoutBatchId: roleDelegations.fanoutBatchId })
            .all()
          for (const row of stopped) trackCancellation(row)
        } else invalidatedRoleIds.add(targetId)
        if (
          existing.agentId !== role.agentId ||
          (existing.capability === 'write' && role.capability === 'read_only')
        ) {
          resetRoleNativeContextForCliSwitch(
            transaction,
            sessionId,
            targetId,
            role.agentId,
            updatedAt,
          )
        }
        if (existing.displayName !== role.displayName) {
          renamedRoles.push({ roleId: targetId, displayName: role.displayName })
        }
        transaction
          .update(sessionRoles)
          .set({
            slug: role.slug,
            definitionRevision: existing.definitionRevision + 1,
            displayName: role.displayName,
            specialty: role.specialty,
            capability: role.capability,
            writeScopeJson,
            agentId: role.agentId,
            model: role.model,
            effort: role.effort,
            speed: role.speed ?? 'native',
            instructions: role.instructions,
            pinnedSkillsJson: pins,
            position,
            updatedAt,
          })
          .where(and(eq(sessionRoles.sessionId, sessionId), eq(sessionRoles.id, targetId)))
          .run()
      } else if (existing.position !== position || existing.pinnedSkillsJson !== pins) {
        transaction
          .update(sessionRoles)
          .set({ position, pinnedSkillsJson: pins, updatedAt })
          .where(and(eq(sessionRoles.sessionId, sessionId), eq(sessionRoles.id, targetId)))
          .run()
      }
    } else {
      transaction
        .insert(sessionRoles)
        .values({
          id: targetId,
          sessionId,
          slug: role.slug,
          isBuiltin: role.isBuiltin,
          definitionRevision: 1,
          displayName: role.displayName,
          specialty: role.specialty,
          capability: role.capability,
          writeScopeJson,
          agentId: role.agentId,
          model: role.model,
          effort: role.effort,
          speed: role.speed ?? 'native',
          instructions: role.instructions,
          pinnedSkillsJson: pins,
          position,
          retiredAt: null,
          createdAt: updatedAt,
          updatedAt,
        })
        .run()
    }
  }

  const currentGrants = parseWriteApprovalGrants(currentGrantsJson)
  const nextGrants =
    changedRoleIds.size > 0
      ? currentGrants.filter((grant) => !changedRoleIds.has(grant.roleId))
      : currentGrants
  for (const roleId of changedRoleIds) {
    if (!invalidatedRoleIds.has(roleId) && !plan.removedActiveRoles.some((r) => r.id === roleId))
      continue
    transaction
      .delete(delegationRoleSnapshots)
      .where(
        and(
          eq(delegationRoleSnapshots.sessionId, sessionId),
          eq(delegationRoleSnapshots.roleId, roleId),
        ),
      )
      .run()
  }
  if (invalidatedRoleIds.size > 0) {
    const invalidatedDelegations = transaction
      .update(roleDelegations)
      .set({
        approvalPromptJson: null,
        status: 'cancelled',
        declineCode: 'role_definition_changed',
        clarificationJson: null,
        resumeClaimedAt: updatedAt,
        updatedAt,
      })
      .where(
        and(
          eq(roleDelegations.sessionId, sessionId),
          inArray(roleDelegations.targetRoleId, [...invalidatedRoleIds]),
          sql`(${roleDelegations.status} IN ('queued_on_turn','awaiting_approval','approved') OR (${roleDelegations.status}='running' AND json_extract(${roleDelegations.clarificationJson}, '$.status')='pending_lead'))`,
        ),
      )
      .returning({ id: roleDelegations.id, fanoutBatchId: roleDelegations.fanoutBatchId })
      .all()
    for (const row of invalidatedDelegations) trackCancellation(row)
  }

  // Reconcile active /plan task when (a) its awaitingDelegationId was just cancelled by role edit/retire
  // or (b) its explicit custom read-only reviewer role was retired or upgraded to 'write' (I6, I7, I12).
  const activeTaskRow = transaction
    .select({
      id: collaborationTasks.id,
      stateJson: collaborationTasks.stateJson,
    })
    .from(collaborationTasks)
    .where(and(eq(collaborationTasks.sessionId, sessionId), eq(collaborationTasks.active, true)))
    .get()
  if (activeTaskRow) {
    let parsed: unknown
    let parsedOk = false
    try {
      parsed = JSON.parse(activeTaskRow.stateJson)
      parsedOk = true
    } catch {
      // Malformed legacy task JSON is ignored here; regular decode guards handle it.
    }
    if (
      parsedOk &&
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      Reflect.get(parsed, 'protocol') === COLLABORATION_PROTOCOL
    ) {
      const nextState: Record<string, unknown> = { ...parsed }
      let taskMutated = false
      const openMode = Boolean(nextState.openMode)
      const status = typeof nextState.status === 'string' ? nextState.status : undefined
      const ending = nextState.ending
      const rawAwaitingId = nextState.awaitingDelegationId
      const awaitingDelegationId = typeof rawAwaitingId === 'string' ? rawAwaitingId : undefined

      if (
        awaitingDelegationId &&
        cancelledDelegationIds.has(awaitingDelegationId) &&
        status !== 'complete' &&
        !ending
      ) {
        const cancelledAnchor = transaction
          .select({ fanoutBatchId: roleDelegations.fanoutBatchId })
          .from(roleDelegations)
          .where(eq(roleDelegations.id, awaitingDelegationId))
          .get()
        const remainingSibling = cancelledAnchor?.fanoutBatchId
          ? transaction
              .select({ id: roleDelegations.id })
              .from(roleDelegations)
              .where(
                and(
                  eq(roleDelegations.sessionId, sessionId),
                  eq(roleDelegations.fanoutBatchId, cancelledAnchor.fanoutBatchId),
                  ne(roleDelegations.status, 'cancelled'),
                ),
              )
              .orderBy(asc(roleDelegations.turnSequenceOrdinal), asc(roleDelegations.id))
              .limit(1)
              .get()
          : undefined
        if (remainingSibling) {
          nextState.awaitingDelegationId = remainingSibling.id
        } else {
          delete nextState.awaitingDelegationId
          nextState.status = 'waiting'
          nextState.nextStage = 'plan'
          nextState.automation = 'paused'
          nextState.pauseReason = 'user'
          nextState.notice =
            'The requested role changed before delegation started. Continue planning when ready.'
        }
        taskMutated = true
      }

      const rawReviewerRoleId = nextState.reviewerRoleId
      const explicitReviewerRoleId =
        typeof rawReviewerRoleId === 'string' && rawReviewerRoleId.length > 0
          ? rawReviewerRoleId
          : undefined
      if (!openMode && status !== 'complete' && !ending && explicitReviewerRoleId) {
        const currentReviewer = transaction
          .select({
            agentId: sessionRoles.agentId,
            capability: sessionRoles.capability,
            retiredAt: sessionRoles.retiredAt,
          })
          .from(sessionRoles)
          .where(
            and(eq(sessionRoles.sessionId, sessionId), eq(sessionRoles.id, explicitReviewerRoleId)),
          )
          .get()
        const reviewerNoLongerValidReadOnly =
          !currentReviewer ||
          currentReviewer.retiredAt !== null ||
          currentReviewer.capability !== 'read_only'
        if (explicitReviewerRoleId !== BUILTIN_ADVISOR_ROLE_ID && reviewerNoLongerValidReadOnly) {
          const advisorRow = transaction
            .select({
              slug: sessionRoles.slug,
              displayName: sessionRoles.displayName,
              agentId: sessionRoles.agentId,
            })
            .from(sessionRoles)
            .where(
              and(
                eq(sessionRoles.sessionId, sessionId),
                eq(sessionRoles.id, BUILTIN_ADVISOR_ROLE_ID),
                isNull(sessionRoles.retiredAt),
              ),
            )
            .get()
          if (advisorRow) {
            const previousReviewerAgent = nextState.reviewer
            nextState.reviewerRoleId = BUILTIN_ADVISOR_ROLE_ID
            nextState.reviewerRoleSlug = advisorRow.slug
            nextState.reviewerRoleDisplayName = advisorRow.displayName
            nextState.reviewer = advisorRow.agentId
            delete nextState.reviewerRebindRequired
            if (nextState.stage === 'plan_review') {
              nextState.actor = advisorRow.agentId
            }
            const existingReview = isPlainRecord(nextState.review) ? nextState.review : undefined
            if (existingReview?.stage === 'plan_review') {
              delete nextState.review
              delete nextState.reviewControlCoverage
              if (nextState.status === 'ready') {
                nextState.status = 'waiting'
                nextState.nextStage = 'plan_review'
              }
            }
            const inputProc = isPlainRecord(nextState.inputProcessing)
              ? { ...nextState.inputProcessing }
              : undefined
            const decision = isPlainRecord(inputProc?.decision) ? inputProc.decision : undefined
            const decisionFromRetiredReviewer = Boolean(
              decision &&
              (nextState.stage === 'plan_review' ||
                decision.roleId === explicitReviewerRoleId ||
                (decision.roleId === undefined && decision.actor === previousReviewerAgent)),
            )
            if (inputProc && decisionFromRetiredReviewer) {
              delete inputProc.decision
              nextState.inputProcessing = inputProc
              if (nextState.status === 'questions') {
                nextState.status = 'waiting'
                nextState.nextStage = 'plan_review'
                nextState.automation = 'paused'
                nextState.pauseReason = 'user'
              }
            }
            taskMutated = true
          }
        } else if (
          !reviewerNoLongerValidReadOnly &&
          typeof nextState.reviewer === 'string' &&
          currentReviewer.agentId !== nextState.reviewer
        ) {
          nextState.reviewer = currentReviewer.agentId
          if (nextState.stage === 'plan_review') {
            nextState.actor = currentReviewer.agentId
          }
          taskMutated = true
        }
      } else if (openMode && status !== 'complete' && !ending && explicitReviewerRoleId) {
        const currentReviewer = transaction
          .select({
            id: sessionRoles.id,
            slug: sessionRoles.slug,
            displayName: sessionRoles.displayName,
            agentId: sessionRoles.agentId,
            retiredAt: sessionRoles.retiredAt,
          })
          .from(sessionRoles)
          .where(
            and(eq(sessionRoles.sessionId, sessionId), eq(sessionRoles.id, explicitReviewerRoleId)),
          )
          .get()
        const advisor = transaction
          .select({
            id: sessionRoles.id,
            slug: sessionRoles.slug,
            displayName: sessionRoles.displayName,
            agentId: sessionRoles.agentId,
          })
          .from(sessionRoles)
          .where(
            and(
              eq(sessionRoles.sessionId, sessionId),
              eq(sessionRoles.id, BUILTIN_ADVISOR_ROLE_ID),
            ),
          )
          .get()
        const effectiveReviewer =
          currentReviewer && currentReviewer.retiredAt === null ? currentReviewer : advisor
        if (effectiveReviewer) {
          if (
            nextState.reviewerRoleId !== effectiveReviewer.id ||
            nextState.reviewerRoleSlug !== effectiveReviewer.slug ||
            nextState.reviewerRoleDisplayName !== effectiveReviewer.displayName ||
            nextState.reviewer !== effectiveReviewer.agentId
          ) {
            nextState.reviewerRoleId = effectiveReviewer.id
            nextState.reviewerRoleSlug = effectiveReviewer.slug
            nextState.reviewerRoleDisplayName = effectiveReviewer.displayName
            nextState.reviewer = effectiveReviewer.agentId
            if (nextState.stage === 'code_review' && status !== 'running') {
              nextState.actor = effectiveReviewer.agentId
            }
            taskMutated = true
          }
        }
      }

      if (taskMutated) {
        const rawRevision = nextState.revision
        nextState.revision =
          typeof rawRevision === 'number' && Number.isInteger(rawRevision) ? rawRevision + 1 : 1
        transaction
          .update(collaborationTasks)
          .set({
            stateJson: JSON.stringify(nextState),
            updatedAt,
          })
          .where(eq(collaborationTasks.id, activeTaskRow.id))
          .run()
      }
    }
  }

  for (const renamed of renamedRoles) {
    refreshRoleMessageSearchDocsTx(transaction, sessionId, renamed.roleId, renamed.displayName)
  }

  return { nextGrantsJson: JSON.stringify(nextGrants), affectedBatchIds: [...affectedBatchIds] }
}
