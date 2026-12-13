import { and, asc, eq, inArray, isNull, ne } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'

import {
  BUILTIN_ADVISOR_ROLE_ID,
  COLLABORATION_PROTOCOL,
  roleWriteScopeSchema,
  writeApprovalGrantSchema,
  type RuntimeAgentId,
  type SessionRole,
  type SessionSettingsSavePayload,
  type WriteApprovalGrant,
} from '@pact/contracts'

import type { PactDrizzleDatabase } from '../drizzle-database.js'

import {
  collaborationTasks,
  nativeAgentContexts,
  roleDelegations,
  sessionRoles,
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
    deliveredCutoffIdsJson: null,
    workspaceSyncJournalSeq: -1,
    updatedAt,
  }
}

export function resetRoleNativeContextForCliSwitch(
  transaction: DrizzleTransaction,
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
  if (!existing) return
  transaction
    .update(nativeAgentContexts)
    .set(buildResetRoleNativeContextValues(nextAgentId, existing.bindingGeneration + 1, updatedAt))
    .where(
      and(eq(nativeAgentContexts.sessionId, sessionId), eq(nativeAgentContexts.roleId, roleId)),
    )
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

function roleMateriallyChanged(
  existing: SessionRoleRow,
  next: SessionSettingsSavePayload['roles'][number],
): boolean {
  return (
    existing.slug !== next.slug ||
    existing.displayName !== next.displayName ||
    existing.specialty !== next.specialty ||
    existing.capability !== next.capability ||
    !sameWriteScope(parseSessionWriteScope(existing.writeScopeJson), next.writeScope) ||
    existing.agentId !== next.agentId ||
    existing.model !== next.model ||
    existing.effort !== next.effort ||
    existing.speed !== (next.speed ?? 'native') ||
    existing.instructions !== next.instructions
  )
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
  }

  return {
    existingRoleRows: activeRoleRows,
    activeRolesById,
    resolvedIncoming,
    removedActiveRoles,
    gatedRoleIds,
  }
}

export function applySessionRoleReconciliationTx(
  transaction: DrizzleTransaction,
  sessionId: string,
  plan: SessionRoleReconciliationPlan,
  currentGrantsJson: string,
  updatedAt: string,
): { nextGrantsJson: string } {
  const invalidatedRoleIds = new Set<string>()
  const cancelledDelegationIds = new Set<string>()
  for (const removed of plan.removedActiveRoles) {
    invalidatedRoleIds.add(removed.id)
    transaction
      .update(sessionRoles)
      .set({ retiredAt: updatedAt, updatedAt })
      .where(and(eq(sessionRoles.sessionId, sessionId), eq(sessionRoles.id, removed.id)))
      .run()
    const retiredDelegations = transaction
      .update(roleDelegations)
      .set({
        status: 'cancelled',
        declineReason: 'role_retired',
        resumeClaimedAt: updatedAt,
        updatedAt,
      })
      .where(
        and(
          eq(roleDelegations.sessionId, sessionId),
          eq(roleDelegations.targetRoleId, removed.id),
          inArray(roleDelegations.status, ['queued_on_turn', 'awaiting_approval', 'approved']),
        ),
      )
      .returning({ id: roleDelegations.id })
      .all()
    for (const row of retiredDelegations) cancelledDelegationIds.add(row.id)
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
    if (existing) {
      if (roleMateriallyChanged(existing, role)) {
        invalidatedRoleIds.add(targetId)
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
            position,
            updatedAt,
          })
          .where(and(eq(sessionRoles.sessionId, sessionId), eq(sessionRoles.id, targetId)))
          .run()
      } else if (existing.position !== position) {
        transaction
          .update(sessionRoles)
          .set({ position, updatedAt })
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
    invalidatedRoleIds.size > 0
      ? currentGrants.filter((grant) => !invalidatedRoleIds.has(grant.roleId))
      : currentGrants
  if (invalidatedRoleIds.size > 0) {
    const invalidatedDelegations = transaction
      .update(roleDelegations)
      .set({
        status: 'cancelled',
        declineReason: 'role_definition_changed',
        resumeClaimedAt: updatedAt,
        updatedAt,
      })
      .where(
        and(
          eq(roleDelegations.sessionId, sessionId),
          inArray(roleDelegations.targetRoleId, [...invalidatedRoleIds]),
          inArray(roleDelegations.status, ['queued_on_turn', 'awaiting_approval', 'approved']),
        ),
      )
      .returning({ id: roleDelegations.id })
      .all()
    for (const row of invalidatedDelegations) cancelledDelegationIds.add(row.id)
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
      const hasLegacyPendingWork = !openMode && Boolean(nextState.pendingWork)
      if (
        !openMode &&
        status !== 'complete' &&
        !ending &&
        explicitReviewerRoleId &&
        !hasLegacyPendingWork
      ) {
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
          !nextState.rolePolicy &&
          typeof nextState.reviewer === 'string' &&
          currentReviewer.agentId !== nextState.reviewer
        ) {
          nextState.reviewer = currentReviewer.agentId
          if (nextState.stage === 'plan_review') {
            nextState.actor = currentReviewer.agentId
          }
          taskMutated = true
        }
      } else if (
        openMode &&
        status !== 'complete' &&
        !ending &&
        explicitReviewerRoleId &&
        !nextState.rolePolicy
      ) {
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

  return { nextGrantsJson: JSON.stringify(nextGrants) }
}
