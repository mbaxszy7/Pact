import { desc, eq, sql } from 'drizzle-orm'

import {
  LEAD_ROLE_ID,
  MAX_ROLES_PER_SCOPE,
  type RoleContextUsage,
  type RoleSessionUsageTotals,
  type SessionUsageSnapshot,
} from '@pact/contracts'

import type { ConversationRepositoryHost } from './context.js'

import { agentRuns } from '../schema/index.js'

const MAX_USAGE_ROLES = MAX_ROLES_PER_SCOPE + 1

function nonNegInt(value: number | null | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0
  return Math.trunc(value)
}

/**
 * Single indexed read of per-role context occupancy (persistent threads only — cold read-only
 * specialists never pollute Lead context occupancy) and session-wide role totals directly from
 * `agent_runs` (zero extra time-series tables).
 */
export function readSessionUsageSnapshot(
  repo: ConversationRepositoryHost,
  sessionId: string,
): SessionUsageSnapshot {
  const rows = repo.database
    .select({
      roleId: agentRuns.roleId,
      roleSlug: agentRuns.roleSlug,
      roleDisplayName: agentRuns.roleDisplayName,
      agentId: agentRuns.agentId,
      roleCapability: agentRuns.roleCapability,
      runPurpose: agentRuns.runPurpose,
      rolePersistence: agentRuns.rolePersistence,
      inputTokens: agentRuns.inputTokens,
      outputTokens: agentRuns.outputTokens,
      cacheReadTokens: agentRuns.cacheReadTokens,
      cacheWriteTokens: agentRuns.cacheWriteTokens,
      contextUsedTokens: agentRuns.contextUsedTokens,
      contextWindowTokens: agentRuns.contextWindowTokens,
      durationMs: agentRuns.durationMs,
      updatedAt: agentRuns.updatedAt,
    })
    .from(agentRuns)
    .where(eq(agentRuns.sessionId, sessionId))
    .orderBy(desc(agentRuns.createdAt), desc(sql`${agentRuns}.rowid`))
    .all()

  const totalsMap = new Map<string, RoleSessionUsageTotals>()
  const contextsMap = new Map<string, RoleContextUsage>()

  const leadCapability = rows.find(
    (r) => (r.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID && r.runPurpose !== 'incremental_triage',
  )?.roleCapability
  for (const row of rows) {
    const roleId = row.roleId || LEAD_ROLE_ID
    const isLead = roleId === LEAD_ROLE_ID
    const roleSlug = (row.roleSlug || (isLead ? LEAD_ROLE_ID : roleId)).slice(0, 32)
    const roleDisplayName = (row.roleDisplayName || (isLead ? 'Lead' : roleSlug)).slice(0, 48)
    const capability = isLead ? (leadCapability ?? 'write') : (row.roleCapability ?? 'read_only')

    // Latest-first order: first non-null contextUsedTokens on a persistent role wins.
    const isPersistent =
      row.rolePersistence === 'persistent' || (isLead && row.rolePersistence !== 'ephemeral_cold')
    if (
      isPersistent &&
      !contextsMap.has(roleId) &&
      contextsMap.size < MAX_USAGE_ROLES &&
      row.contextUsedTokens !== null &&
      row.contextUsedTokens >= 0
    ) {
      contextsMap.set(roleId, {
        roleId,
        roleSlug,
        roleDisplayName,
        agentId: row.agentId,
        contextUsedTokens: nonNegInt(row.contextUsedTokens),
        ...(row.contextWindowTokens !== null && row.contextWindowTokens > 0
          ? { contextWindowTokens: nonNegInt(row.contextWindowTokens) }
          : {}),
        updatedAt: row.updatedAt,
      })
    }

    const existing = totalsMap.get(roleId)
    if (existing) {
      existing.runCount += 1
      existing.inputTokens += nonNegInt(row.inputTokens)
      existing.outputTokens += nonNegInt(row.outputTokens)
      existing.cacheReadTokens += nonNegInt(row.cacheReadTokens)
      existing.cacheWriteTokens += nonNegInt(row.cacheWriteTokens)
      existing.durationMs += nonNegInt(row.durationMs)
    } else if (totalsMap.size < MAX_USAGE_ROLES) {
      totalsMap.set(roleId, {
        roleId,
        roleSlug,
        roleDisplayName,
        agentId: row.agentId,
        capability,
        runCount: 1,
        inputTokens: nonNegInt(row.inputTokens),
        outputTokens: nonNegInt(row.outputTokens),
        cacheReadTokens: nonNegInt(row.cacheReadTokens),
        cacheWriteTokens: nonNegInt(row.cacheWriteTokens),
        durationMs: nonNegInt(row.durationMs),
      })
    }
  }

  // Keep Lead first, followed by highest total work tokens descending.
  const roleTotals = [...totalsMap.values()].toSorted((a, b) => {
    if (a.roleId === LEAD_ROLE_ID && b.roleId !== LEAD_ROLE_ID) return -1
    if (b.roleId === LEAD_ROLE_ID && a.roleId !== LEAD_ROLE_ID) return 1
    const aWork = a.inputTokens + a.outputTokens + a.cacheWriteTokens
    const bWork = b.inputTokens + b.outputTokens + b.cacheWriteTokens
    return bWork - aWork || b.runCount - a.runCount || a.roleSlug.localeCompare(b.roleSlug)
  })

  const roleContexts = [...contextsMap.values()].toSorted((a, b) => {
    if (a.roleId === LEAD_ROLE_ID && b.roleId !== LEAD_ROLE_ID) return -1
    if (b.roleId === LEAD_ROLE_ID && a.roleId !== LEAD_ROLE_ID) return 1
    return a.roleSlug.localeCompare(b.roleSlug)
  })

  return {
    sessionId,
    roleContexts,
    roleTotals,
  }
}
