import type {
  AgentRun,
  ConversationSnapshot,
  FanoutBatchProjection,
  FanoutMemberProjection,
  RoleDelegationSummary,
} from '@pact/contracts'

import {
  fanoutDelegationSettlementFields,
  LEAD_ROLE_ID,
  MAX_DELEGATION_PATCH_ITEMS,
} from '@pact/contracts'

const MAX_TERMINAL_PRE_START_DELEGATIONS = 150
const MAX_RESIDENT_FANOUT_BATCHES = 12
const MAX_HISTORICAL_DELEGATION_SUMMARIES = 50

const TERMINAL_DELEGATION_STATUSES = new Set<RoleDelegationSummary['status']>([
  'completed',
  'failed',
  'cancelled',
  'declined',
])

export const ACTIVE_RUN_STATUSES = new Set<ConversationSnapshot['runs'][number]['status']>([
  'starting',
  'running',
  'recovering',
])

export function isLiveDelegation(item: RoleDelegationSummary): boolean {
  return (
    item.status === 'queued_on_turn' ||
    item.status === 'awaiting_approval' ||
    item.status === 'approved' ||
    item.status === 'running' ||
    item.clarification?.status === 'pending_lead' ||
    item.clarification?.status === 'pending_user' ||
    (item.resumeFailedAt != null && item.resumeLeadRunId == null)
  )
}

export function isLiveFanoutBatch(batch: FanoutBatchProjection): boolean {
  return batch.members.some(
    (member) =>
      member.status === 'queued_on_turn' ||
      member.status === 'awaiting_approval' ||
      member.status === 'approved' ||
      member.status === 'running' ||
      member.clarificationStatus === 'pending_lead' ||
      member.clarificationStatus === 'pending_user' ||
      (Boolean(member.resumeFailedAt) && !member.retryBlockedByBatch),
  )
}

export function mergeFanoutBatches(
  current: readonly FanoutBatchProjection[] | undefined,
  incomingBatches: readonly FanoutBatchProjection[] | undefined,
  activeBatch: FanoutBatchProjection | null | undefined,
  retainedRunIds?: ReadonlySet<string>,
  retainedMessageIds?: ReadonlySet<string>,
  preferCurrentBatches = false,
): FanoutBatchProjection[] | undefined {
  const incomingIds = new Set((incomingBatches ?? []).map((batch) => batch.batchId))
  const byId = new Map<string, FanoutBatchProjection>()
  for (const batch of current ?? []) {
    if (activeBatch === null && isLiveFanoutBatch(batch) && !incomingIds.has(batch.batchId)) {
      continue
    }
    byId.set(batch.batchId, batch)
  }
  for (const batch of incomingBatches ?? []) {
    if (preferCurrentBatches && (byId.has(batch.batchId) || isLiveFanoutBatch(batch))) {
      continue
    }
    byId.set(batch.batchId, batch)
  }
  if (activeBatch) {
    byId.set(activeBatch.batchId, activeBatch)
  }
  if (byId.size === 0) return undefined
  const retained: FanoutBatchProjection[] = []
  for (const batch of byId.values()) {
    if (
      isLiveFanoutBatch(batch) ||
      !retainedRunIds ||
      !retainedMessageIds ||
      retainedRunIds.has(batch.parentRunId) ||
      retainedMessageIds.has(batch.rootUserMessageId) ||
      batch.members.some((m) => m.specialistRunId && retainedRunIds.has(m.specialistRunId))
    ) {
      retained.push(batch)
    }
  }
  if (retained.length === 0) return undefined
  if (retained.length <= MAX_RESIDENT_FANOUT_BATCHES) return retained
  const priority: FanoutBatchProjection[] = []
  const historical: FanoutBatchProjection[] = []
  for (const batch of retained) {
    if (activeBatch?.batchId === batch.batchId || isLiveFanoutBatch(batch)) {
      priority.push(batch)
    } else {
      historical.push(batch)
    }
  }
  const keepHistorical = Math.max(0, MAX_RESIDENT_FANOUT_BATCHES - priority.length)
  return [...historical.slice(-keepHistorical), ...priority].slice(-MAX_RESIDENT_FANOUT_BATCHES)
}

export function collectLiveRetainedRunIds(
  runs: readonly ConversationSnapshot['runs'][number][],
  delegations?: readonly RoleDelegationSummary[],
  fanoutBatches?: readonly FanoutBatchProjection[],
): Set<string> {
  const activeFanoutBatchIds = new Set<string>()
  const retained = new Set<string>()
  for (const run of runs) {
    const isActive = ACTIVE_RUN_STATUSES.has(run.status) && run.controlDisposition !== 'abandoned'
    if (isActive) {
      retained.add(run.id)
      if (run.fanoutBatchId) activeFanoutBatchIds.add(run.fanoutBatchId)
    }
    if (run.leadHandoffState === 'pending') retained.add(run.id)
  }
  for (const delegation of delegations ?? []) {
    if (!isLiveDelegation(delegation)) continue
    if (delegation.specialistRunId) retained.add(delegation.specialistRunId)
    if (delegation.parentRunId) retained.add(delegation.parentRunId)
    if (delegation.fanoutBatchId) activeFanoutBatchIds.add(delegation.fanoutBatchId)
  }
  for (const batch of fanoutBatches ?? []) {
    if (!isLiveFanoutBatch(batch)) continue
    activeFanoutBatchIds.add(batch.batchId)
    retained.add(batch.parentRunId)
    for (const member of batch.members) {
      if (member.specialistRunId) retained.add(member.specialistRunId)
    }
  }
  if (activeFanoutBatchIds.size > 0) {
    for (const run of runs) {
      if (run.fanoutBatchId && activeFanoutBatchIds.has(run.fanoutBatchId)) {
        retained.add(run.id)
      }
    }
  }
  return retained
}

/**
 * Retains non-abandoned, non-triage terminal delegated worker runs that need an inline placeholder:
 * - standalone failed/interrupted (or terminal failed/cancelled/declined delegation) workers whose
 *   `userMessageId` is resident in the window OR whose delegation's `parentRunId` is in `anchorRunIds`
 * - every `specialistRunId` belonging to already-filtered `retainedFanoutBatches` (so failed
 *   zero-message rows inside retained batches remain clickable to inspect without resurrecting
 *   evicted historical batches).
 */
export function collectRetainedDelegatedWorkerRunIds(
  runs: readonly ConversationSnapshot['runs'][number][],
  residentMessageIds: ReadonlySet<string>,
  retainedFanoutBatches?: readonly FanoutBatchProjection[],
  anchorRunIds?: ReadonlySet<string>,
  candidateDelegations?: ReadonlyArray<readonly RoleDelegationSummary[] | undefined>,
): Set<string> {
  const delegationById = new Map<string, RoleDelegationSummary>()
  for (const list of candidateDelegations ?? []) {
    for (const item of list ?? []) {
      if (!delegationById.has(item.id)) delegationById.set(item.id, item)
    }
  }
  const retained = new Set<string>()
  for (const run of runs) {
    if (
      run.runPurpose === 'incremental_triage' ||
      run.controlDisposition === 'abandoned' ||
      !run.delegationId ||
      ((run.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID && run.rolePersistence !== 'ephemeral_cold')
    ) {
      continue
    }
    const delegation = delegationById.get(run.delegationId)
    const isStandalone = !run.fanoutBatchId && !delegation?.fanoutBatchId
    const needsPlaceholder =
      run.status === 'failed' ||
      run.status === 'interrupted' ||
      (isStandalone &&
        (delegation?.status === 'failed' ||
          delegation?.status === 'cancelled' ||
          delegation?.status === 'declined'))
    if (
      needsPlaceholder &&
      (residentMessageIds.has(run.userMessageId) ||
        (isStandalone &&
          delegation?.parentRunId != null &&
          Boolean(anchorRunIds?.has(delegation.parentRunId))))
    ) {
      retained.add(run.id)
    }
  }
  for (const batch of retainedFanoutBatches ?? []) {
    for (const member of batch.members) {
      if (member.specialistRunId) retained.add(member.specialistRunId)
    }
  }
  return retained
}

export function isSettledHistoricalDelegation(item: RoleDelegationSummary): boolean {
  return (
    item.specialistRunId != null &&
    (item.status === 'completed' ||
      item.status === 'failed' ||
      item.status === 'cancelled' ||
      item.status === 'declined') &&
    !(item.resumeFailedAt != null && item.resumeLeadRunId == null)
  )
}

function latestSpecialistRunsByDelegation(runs: readonly AgentRun[]): {
  readonly byRunId: ReadonlyMap<string, AgentRun>
  readonly latestByDelegationId: ReadonlyMap<string, AgentRun>
} {
  const byRunId = new Map<string, AgentRun>()
  const latestByDelegationId = new Map<string, AgentRun>()
  for (const run of runs) {
    byRunId.set(run.id, run)
    if (!run.delegationId || (run.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID) continue
    const prior = latestByDelegationId.get(run.delegationId)
    if (
      !prior ||
      run.createdAt > prior.createdAt ||
      (run.createdAt === prior.createdAt && run.id > prior.id)
    ) {
      latestByDelegationId.set(run.delegationId, run)
    }
  }
  return { byRunId, latestByDelegationId }
}

function stripPendingDelegationPrompts(item: RoleDelegationSummary): RoleDelegationSummary {
  const dropClar =
    item.clarification?.status === 'pending_user' || item.clarification?.status === 'pending_lead'
  if (!dropClar && !item.approvalPrompt) return item
  const { clarification: _c, approvalPrompt: _p, ...rest } = item
  return dropClar || !item.clarification ? rest : { ...rest, clarification: item.clarification }
}

function promoteDelegationToActiveRun(
  item: RoleDelegationSummary,
  runId: string,
): RoleDelegationSummary {
  const {
    outcomeKind: _ok,
    outcomeCode: _oc,
    outcomeReason: _or,
    declineCode: _dc,
    declineReason: _dr,
    cancelledBy: _cb,
    cancelReason: _cr,
    ...clean
  } = stripPendingDelegationPrompts(item)
  return { ...clean, status: 'running', specialistRunId: runId }
}

function reconcileResidentDelegationItem(
  item: RoleDelegationSummary,
  options: {
    readonly fromHistoricalCache: boolean
    readonly terminalPreStartIds: ReadonlySet<string>
    readonly batchMembersById: ReadonlyMap<string, FanoutMemberProjection>
    readonly priorityZeroSaturated: boolean
    readonly runsById: ReadonlyMap<string, AgentRun>
    readonly latestRunByDelegation: ReadonlyMap<string, AgentRun>
  },
): RoleDelegationSummary | undefined {
  if (options.terminalPreStartIds.has(item.id)) return undefined
  let current: RoleDelegationSummary = item

  const member = options.batchMembersById.get(current.id)
  if (member) {
    let nextClar = current.clarification
    if (nextClar) {
      if (member.clarificationStatus === 'answered') {
        nextClar =
          nextClar.status === 'answered' ? nextClar : { ...nextClar, status: 'answered' as const }
      } else if (
        (nextClar.status === 'pending_user' || nextClar.status === 'pending_lead') &&
        member.clarificationStatus !== nextClar.status
      ) {
        nextClar = undefined
      }
    }
    const keepPrompt =
      (member.status === 'awaiting_approval' || member.status === 'approved') &&
      member.clarificationStatus !== 'pending_user' &&
      member.clarificationStatus !== 'pending_lead'
    const {
      specialistRunId: _r,
      clarification: _c,
      approvalPrompt: _p,
      outcomeKind: _o,
      outcomeCode: _oc,
      outcomeReason: _or,
      declineCode: _dc,
      declineReason: _dr,
      cancelledBy: _cb,
      cancelReason: _cr,
      ...rest
    } = current
    const { conclusionPreview: _cp, ...settlementFields } = fanoutDelegationSettlementFields(
      member,
      current,
    )
    const sameCancelledRun =
      member.status === 'cancelled' &&
      current.status === 'cancelled' &&
      (member.specialistRunId ?? null) === (current.specialistRunId ?? null)
    const nextCancelledBy =
      member.status === 'cancelled'
        ? (member.cancelledBy ?? (sameCancelledRun ? current.cancelledBy : undefined))
        : undefined
    const nextCancelReason =
      member.status === 'cancelled'
        ? (member.cancelReason ?? (sameCancelledRun ? current.cancelReason : undefined))
        : undefined
    current = {
      ...rest,
      status: member.status,
      ...(keepPrompt && current.approvalPrompt ? { approvalPrompt: current.approvalPrompt } : {}),
      ...(member.specialistRunId ? { specialistRunId: member.specialistRunId } : {}),
      ...(nextClar ? { clarification: nextClar } : {}),
      ...(nextCancelledBy ? { cancelledBy: nextCancelledBy } : {}),
      ...(nextCancelReason ? { cancelReason: nextCancelReason } : {}),
      ...settlementFields,
    }
    const latestRun = options.latestRunByDelegation.get(current.id)
    return latestRun &&
      ACTIVE_RUN_STATUSES.has(latestRun.status) &&
      !TERMINAL_DELEGATION_STATUSES.has(member.status)
      ? promoteDelegationToActiveRun(current, latestRun.id)
      : current
  }

  if (!options.fromHistoricalCache || TERMINAL_DELEGATION_STATUSES.has(current.status)) {
    return current
  }

  if (
    !options.priorityZeroSaturated &&
    (current.status === 'awaiting_approval' || current.clarification?.status === 'pending_user')
  ) {
    const {
      specialistRunId: _dropRun,
      clarification: _dropClar,
      approvalPrompt: _dropPrompt,
      ...rest
    } = current
    current = {
      ...rest,
      status: current.status === 'awaiting_approval' ? 'approved' : current.status,
    }
  }

  const latestRun = options.latestRunByDelegation.get(current.id)
  if (!latestRun) return current
  if (ACTIVE_RUN_STATUSES.has(latestRun.status)) {
    return promoteDelegationToActiveRun(current, latestRun.id)
  }

  if (item.clarification !== undefined) {
    if (latestRun.createdAt <= item.updatedAt || latestRun.id === item.specialistRunId) {
      return current
    }
  } else if (item.status === 'approved' && item.specialistRunId == null) {
    if (latestRun.createdAt < item.updatedAt) return current
  } else {
    const explicitRun = current.specialistRunId
      ? options.runsById.get(current.specialistRunId)
      : undefined
    const runSupersedes =
      current.specialistRunId === latestRun.id ||
      current.specialistRunId == null ||
      latestRun.createdAt > current.updatedAt ||
      (current.specialistRunId !== latestRun.id &&
        (!explicitRun || latestRun.createdAt >= explicitRun.createdAt))
    if (!runSupersedes) return current
  }

  const mappedStatus: RoleDelegationSummary['status'] =
    latestRun.status === 'completed'
      ? 'completed'
      : latestRun.status === 'failed'
        ? 'failed'
        : 'cancelled'
  const mappedOutcome =
    current.outcomeKind ?? (latestRun.status === 'failed' ? ('blocked' as const) : undefined)
  return {
    ...stripPendingDelegationPrompts(current),
    status: mappedStatus,
    specialistRunId: latestRun.id,
    ...(mappedOutcome ? { outcomeKind: mappedOutcome } : {}),
  }
}

/**
 * Merges live authoritative delegation summaries (`header.delegations` / `patch.delegations`)
 * with authoritative batch-sibling summaries (`page.pageDelegations` when newer) and bounded
 * settled historical summaries for runs/batches still present in the window, evicting stale
 * queued/clarification states superseded by pre-start terminals, batches, or newer specialist runs.
 */
export function mergeResidentDelegations(
  liveDelegations: readonly RoleDelegationSummary[] | undefined,
  historicalSources: ReadonlyArray<readonly RoleDelegationSummary[] | undefined>,
  retainedRunIds: ReadonlySet<string>,
  options?: {
    readonly authoritativePageDelegations?: readonly RoleDelegationSummary[] | undefined
    readonly activeRuns?: readonly AgentRun[] | undefined
    readonly allRuns?: readonly AgentRun[] | undefined
    readonly terminalPreStartDelegations?: readonly RoleDelegationSummary[] | undefined
    readonly fanoutBatches?: readonly FanoutBatchProjection[] | undefined
    readonly isAuthoritativeLiveSet?: boolean | undefined
    readonly isOlderPageMerge?: boolean | undefined
  },
): RoleDelegationSummary[] | undefined {
  const terminalPreStartIds = new Set(
    (options?.terminalPreStartDelegations ?? []).map((entry) => entry.id),
  )
  const batchMembersById = new Map<string, FanoutMemberProjection>()
  const activeBatchIds = new Set<string>()
  for (const batch of options?.fanoutBatches ?? []) {
    if (isLiveFanoutBatch(batch)) activeBatchIds.add(batch.batchId)
    for (const member of batch.members) {
      batchMembersById.set(member.delegationId, member)
    }
  }
  const { byRunId: runsById, latestByDelegationId: latestRunByDelegation } =
    latestSpecialistRunsByDelegation(options?.allRuns ?? options?.activeRuns ?? [])

  const liveById = new Map<string, RoleDelegationSummary>()
  let priorityZeroLiveCount = 0
  for (const item of liveDelegations ?? []) {
    if (item.status === 'awaiting_approval' || item.clarification?.status === 'pending_user') {
      priorityZeroLiveCount += 1
    }
    if (terminalPreStartIds.has(item.id)) continue
    liveById.set(item.id, item)
    if (item.fanoutBatchId && isLiveDelegation(item)) {
      activeBatchIds.add(item.fanoutBatchId)
    }
  }
  const priorityZeroSaturated =
    !options?.isAuthoritativeLiveSet || priorityZeroLiveCount >= MAX_DELEGATION_PATCH_ITEMS

  for (const run of options?.activeRuns ?? []) {
    if (
      run.fanoutBatchId &&
      run.controlDisposition !== 'abandoned' &&
      ['starting', 'running', 'recovering'].includes(run.status)
    ) {
      activeBatchIds.add(run.fanoutBatchId)
    }
  }

  const pageCandidates: RoleDelegationSummary[] = []
  for (const rawItem of options?.authoritativePageDelegations ?? []) {
    if (liveById.has(rawItem.id)) continue
    const reconciled = reconcileResidentDelegationItem(rawItem, {
      fromHistoricalCache: false,
      terminalPreStartIds,
      batchMembersById,
      priorityZeroSaturated: true,
      runsById,
      latestRunByDelegation,
    })
    if (!reconciled) continue
    pageCandidates.push(reconciled)
    if (reconciled.fanoutBatchId && isLiveDelegation(reconciled)) {
      activeBatchIds.add(reconciled.fanoutBatchId)
    }
  }

  const cachedCandidates: RoleDelegationSummary[] = []
  const seenCandidateIds = new Set(pageCandidates.map((item) => item.id))
  for (const source of historicalSources) {
    for (const rawItem of source ?? []) {
      if (liveById.has(rawItem.id) || seenCandidateIds.has(rawItem.id)) continue
      seenCandidateIds.add(rawItem.id)
      const reconciled = reconcileResidentDelegationItem(rawItem, {
        fromHistoricalCache: !options?.isOlderPageMerge,
        terminalPreStartIds,
        batchMembersById,
        priorityZeroSaturated,
        runsById,
        latestRunByDelegation,
      })
      if (!reconciled) continue
      cachedCandidates.push(reconciled)
      if (
        !options?.isAuthoritativeLiveSet &&
        !options?.isOlderPageMerge &&
        reconciled.fanoutBatchId &&
        isLiveDelegation(reconciled)
      ) {
        activeBatchIds.add(reconciled.fanoutBatchId)
      }
    }
  }

  const historicalById = new Map<string, RoleDelegationSummary>()
  for (const item of pageCandidates) {
    if (
      (item.fanoutBatchId && activeBatchIds.has(item.fanoutBatchId)) ||
      (item.specialistRunId && retainedRunIds.has(item.specialistRunId))
    ) {
      historicalById.set(item.id, item)
    }
  }
  for (const item of cachedCandidates) {
    if (historicalById.has(item.id)) continue
    const retainActiveBatchSibling = Boolean(
      item.fanoutBatchId &&
      activeBatchIds.has(item.fanoutBatchId) &&
      (isLiveDelegation(item) ||
        (item.specialistRunId != null && retainedRunIds.has(item.specialistRunId))),
    )
    const retainLiveSingleOnDelta =
      !options?.isAuthoritativeLiveSet &&
      !options?.isOlderPageMerge &&
      !item.fanoutBatchId &&
      isLiveDelegation(item)
    const retainSettledHistory =
      isSettledHistoricalDelegation(item) &&
      item.specialistRunId != null &&
      retainedRunIds.has(item.specialistRunId)
    if (!retainLiveSingleOnDelta && !retainActiveBatchSibling && !retainSettledHistory) continue
    historicalById.set(item.id, item)
  }
  const boundedHistorical = [...historicalById.values()]
    .toSorted(
      (left, right) =>
        right.updatedAt.localeCompare(left.updatedAt) || right.id.localeCompare(left.id),
    )
    .slice(0, MAX_HISTORICAL_DELEGATION_SUMMARIES)
  const merged = [...liveById.values(), ...boundedHistorical]
  if (merged.length === 0) return liveDelegations ? [] : undefined
  return merged
}

export function mergeTerminalPreStartDelegations(
  current: readonly RoleDelegationSummary[] | undefined,
  incoming: readonly RoleDelegationSummary[] | undefined,
  retainedRunIds?: ReadonlySet<string>,
  retainedMessageIds?: ReadonlySet<string>,
): RoleDelegationSummary[] | undefined {
  if (!incoming?.length && !current?.length) return undefined
  const byId = new Map<string, RoleDelegationSummary>()
  for (const item of current ?? []) {
    if (
      item.specialistRunId == null &&
      (item.status === 'failed' || item.status === 'declined' || item.status === 'cancelled')
    ) {
      byId.set(item.id, item)
    }
  }
  for (const item of incoming ?? []) {
    if (
      item.specialistRunId == null &&
      (item.status === 'failed' || item.status === 'declined' || item.status === 'cancelled')
    ) {
      byId.set(item.id, item)
    }
  }
  const filtered = [...byId.values()]
    .filter(
      (item) =>
        (!retainedRunIds && !retainedMessageIds) ||
        Boolean(retainedRunIds?.has(item.parentRunId)) ||
        Boolean(retainedMessageIds?.has(item.rootUserMessageId)),
    )
    .toSorted(
      (left, right) =>
        left.createdAt.localeCompare(right.createdAt) ||
        left.turnSequenceOrdinal - right.turnSequenceOrdinal ||
        left.id.localeCompare(right.id),
    )
  if (filtered.length === 0) return undefined
  return filtered.slice(-MAX_TERMINAL_PRE_START_DELEGATIONS)
}

export function reconcileFanoutMemberDelegation(
  member: FanoutMemberProjection,
  rawDelegation: RoleDelegationSummary,
  validRunId: string | undefined,
): RoleDelegationSummary {
  const {
    specialistRunId: _dropRun,
    clarification: _dropClar,
    outcomeKind: _dropOutcome,
    outcomeCode: _dropOutcomeCode,
    outcomeReason: _dropOutcomeReason,
    declineCode: _dropDeclineCode,
    declineReason: _dropDecline,
    cancelledBy: _dropCancelledBy,
    cancelReason: _dropCancelReason,
    ...rest
  } = rawDelegation
  const nextRunId = validRunId ?? member.specialistRunId
  const nextClar = (() => {
    if (!rawDelegation.clarification) return undefined
    if (member.clarificationStatus === 'answered') {
      return rawDelegation.clarification.status === 'answered'
        ? rawDelegation.clarification
        : { ...rawDelegation.clarification, status: 'answered' as const }
    }
    if (rawDelegation.clarification.status === member.clarificationStatus) {
      return rawDelegation.clarification
    }
    if (rawDelegation.clarification.status === 'answered' && member.status === 'running') {
      return rawDelegation.clarification
    }
    return undefined
  })()
  const { conclusionPreview: _dropPreview, ...settlementFields } = fanoutDelegationSettlementFields(
    member,
    rawDelegation,
  )
  const sameCancelledRun =
    member.status === 'cancelled' &&
    rawDelegation.status === 'cancelled' &&
    (member.specialistRunId ?? null) === (rawDelegation.specialistRunId ?? null)
  const nextCancelledBy =
    member.status === 'cancelled'
      ? (member.cancelledBy ?? (sameCancelledRun ? rawDelegation.cancelledBy : undefined))
      : undefined
  const nextCancelReason =
    member.status === 'cancelled'
      ? (member.cancelReason ?? (sameCancelledRun ? rawDelegation.cancelReason : undefined))
      : undefined
  return {
    ...rest,
    status: member.status,
    ...(nextRunId ? { specialistRunId: nextRunId } : {}),
    ...(nextClar ? { clarification: nextClar } : {}),
    ...(nextCancelledBy ? { cancelledBy: nextCancelledBy } : {}),
    ...(nextCancelReason ? { cancelReason: nextCancelReason } : {}),
    ...settlementFields,
  }
}
