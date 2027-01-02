import type {
  AgentRun,
  ConversationMessage,
  FanoutBatchProjection,
  FanoutMemberProjection,
  IncrementalTriage,
  RoleDelegationStatus,
  RoleDelegationSummary,
} from '@pact/contracts'

import {
  buildBoundedFanoutBatchProjection,
  compareConversationDisplayOrder,
  conversationMessageOrder,
  fanoutTerminationReason,
  isConfirmedUnstartedRunFields,
  isConversationBackgroundReport,
  isLeadProgressEligible,
  LEAD_ROLE_ID,
  USER_SKIPPED_QUEUED_REASON,
} from '@pact/contracts'

import type { ConversationViewProjection, ConversationWindow } from './conversation-window'
import type { ConversationTranscriptRow } from './EditorialMessageItem'
import type { ParallelFanoutEntry } from './ParallelFanoutCard'

import {
  findStandaloneSpecialistInsertIndex,
  hasVisibleChanges,
  needsStandaloneSpecialistPlaceholderRow,
  rowBelongsToTurnBeforeDelegation,
} from './conversation-view-helpers'
import {
  ACTIVE_RUN_STATUSES,
  isLiveDelegation,
  reconcileFanoutMemberDelegation,
} from './conversation-window-delegations'
import { selectFanoutRetryTarget } from './delegation-outcome-presentation'

export interface ProjectConversationTranscriptRowsInput {
  readonly snapshot: ConversationViewProjection | undefined
  readonly messageMeta: ConversationWindow['messageMeta'] | undefined
  readonly sourceMessageId: string | undefined
  readonly runArtifacts: ConversationWindow['runArtifacts'] | undefined
  readonly activeRun: AgentRun | undefined
  readonly activeRunHasMessage: boolean
  readonly runsById: ReadonlyMap<string, AgentRun>
  readonly isSideChat: boolean
  readonly workflowRestartPaused: boolean
  readonly hasNewerHistory: boolean
}

function parseIsoMs(value: string | null | undefined): number | undefined {
  if (!value) return undefined
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : undefined
}

function minDefinedMs(values: readonly (number | undefined)[]): number | undefined {
  let min: number | undefined
  for (const value of values) {
    if (value !== undefined && (min === undefined || value < min)) {
      min = value
    }
  }
  return min
}

function fanoutGroupOriginMs(
  group: {
    readonly parentRunId?: string | undefined
    readonly entries: readonly ParallelFanoutEntry[]
  },
  runsById: ReadonlyMap<string, AgentRun>,
): number | undefined {
  return minDefinedMs([
    group.parentRunId ? parseIsoMs(runsById.get(group.parentRunId)?.createdAt) : undefined,
    ...group.entries.flatMap((entry) => [
      parseIsoMs(entry.delegation?.createdAt),
      parseIsoMs(entry.run?.createdAt),
      parseIsoMs(entry.member?.resumeFailedAt),
    ]),
  ])
}

function isDelegatedSpecialistTranscriptRow(
  row: ConversationTranscriptRow,
  runsById: ReadonlyMap<string, AgentRun>,
): boolean {
  const rowRun = row.run ?? (row.message?.runId ? runsById.get(row.message.runId) : undefined)
  const delegationId = row.message?.delegationId ?? rowRun?.delegationId
  const roleId = row.message?.roleId ?? rowRun?.roleId ?? LEAD_ROLE_ID
  return Boolean(delegationId) && roleId !== LEAD_ROLE_ID
}

function residentWindowOriginFloorMs(
  rows: readonly ConversationTranscriptRow[],
  runsById: ReadonlyMap<string, AgentRun>,
  excludedBatchRuns?: ReadonlyMap<string, string>,
): number | undefined {
  const primaryValues: (number | undefined)[] = []
  for (const row of rows) {
    const rowRunId =
      row.run?.id ?? (row.message?.role === 'assistant' ? row.message.runId : undefined)
    if (rowRunId && excludedBatchRuns?.has(rowRunId)) continue
    if (isDelegatedSpecialistTranscriptRow(row, runsById)) continue
    primaryValues.push(rowOriginMs(row, runsById))
  }
  const primaryFloor = minDefinedMs(primaryValues)
  if (primaryFloor !== undefined) return primaryFloor
  return minDefinedMs(rows.map((row) => rowOriginMs(row, runsById)))
}

function rowOriginMs(
  row: ConversationTranscriptRow,
  runsById: ReadonlyMap<string, AgentRun>,
): number | undefined {
  if (row.fanout) return fanoutGroupOriginMs(row.fanout, runsById)
  if (row.preStartDelegation) {
    return minDefinedMs([
      row.preStartDelegation.parentRunId
        ? parseIsoMs(runsById.get(row.preStartDelegation.parentRunId)?.createdAt)
        : undefined,
      parseIsoMs(row.preStartDelegation.createdAt),
    ])
  }
  if (row.postSteerTailRun) return parseIsoMs(row.postSteerTailRun.createdAt)
  if (row.message) {
    return minDefinedMs([
      parseIsoMs(row.message.createdAt),
      row.message.runId ? parseIsoMs(runsById.get(row.message.runId)?.createdAt) : undefined,
    ])
  }
  if (row.run) return parseIsoMs(row.run.createdAt)
  return undefined
}

function rowBelongsToRootUserTurn(
  row: ConversationTranscriptRow,
  rootUserId: string,
  runsById: ReadonlyMap<string, AgentRun>,
): boolean {
  if (row.message) {
    return (
      row.message.role !== 'user' &&
      (row.message.replyToMessageId === rootUserId ||
        (row.message.runId !== undefined &&
          runsById.get(row.message.runId)?.userMessageId === rootUserId))
    )
  }
  if (row.run) return row.run.userMessageId === rootUserId
  if (row.postSteerTailRun) return row.postSteerTailRun.userMessageId === rootUserId
  if (row.preStartDelegation) return row.preStartDelegation.rootUserMessageId === rootUserId
  if (row.fanout) {
    return (
      row.fanout.rootUserMessageId === rootUserId ||
      row.fanout.entries.some(
        (entry) =>
          entry.run?.userMessageId === rootUserId ||
          entry.delegation?.rootUserMessageId === rootUserId,
      )
    )
  }
  return false
}

function isLiveFanoutGroup(group: {
  readonly entries: readonly ParallelFanoutEntry[]
  readonly deliveryUncertain?: boolean | undefined
}): boolean {
  if (group.deliveryUncertain) return true
  if (selectFanoutRetryTarget(group.entries)) return true
  return group.entries.some((entry) => {
    if (
      entry.run &&
      entry.run.controlDisposition !== 'abandoned' &&
      ACTIVE_RUN_STATUSES.has(entry.run.status)
    ) {
      return true
    }
    const status = entry.member?.status ?? entry.delegation?.status
    if (
      status === 'queued_on_turn' ||
      status === 'awaiting_approval' ||
      status === 'approved' ||
      status === 'running'
    ) {
      return true
    }
    const clarStatus = entry.member?.clarificationStatus ?? entry.delegation?.clarification?.status
    if (clarStatus === 'pending_lead' || clarStatus === 'pending_user') return true
    if (entry.member?.waitingForWriteLease || entry.delegation?.waitingForWriteLease) return true
    return false
  })
}

export function isSilentClarificationLeadRun(run: AgentRun | undefined): boolean {
  return Boolean(
    run &&
    (run.runPurpose === 'incremental_triage' ||
      (run.delegationId &&
        (run.roleId === LEAD_ROLE_ID ||
          (run.roleId == null && run.rolePersistence === 'ephemeral_cold')))),
  )
}

export function hasArchivedLeadProgress(run: AgentRun | undefined, isSideChat: boolean): boolean {
  return Boolean(
    run &&
    !isSideChat &&
    isLeadProgressEligible({ roleId: run.roleId, delegationId: run.delegationId }) &&
    (run.progressSteps?.length ?? 0) > 0,
  )
}

function resolveRunMappedDelegationStatus(run: AgentRun): RoleDelegationStatus {
  if (run.status === 'completed') return 'completed'
  if (run.status === 'failed') return 'failed'
  if (run.status === 'interrupted') return 'cancelled'
  return 'running'
}

export function isRunGroupedInFanoutBatch(
  snapshot: ConversationViewProjection | undefined,
  run: AgentRun | undefined,
): boolean {
  if (!snapshot || !run || (run.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID) return false
  if (
    run.fanoutBatchId &&
    snapshot.runs.filter(
      (candidate) =>
        (candidate.roleId ?? LEAD_ROLE_ID) !== LEAD_ROLE_ID &&
        candidate.fanoutBatchId === run.fanoutBatchId,
    ).length >= 2
  ) {
    return true
  }
  return (snapshot.fanoutBatches ?? []).some((batch) =>
    batch.members.some(
      (member) =>
        member.specialistRunId === run.id ||
        (run.delegationId !== undefined && member.delegationId === run.delegationId),
    ),
  )
}

export function projectConversationTranscriptRows(
  input: ProjectConversationTranscriptRowsInput,
): ConversationTranscriptRow[] {
  const {
    snapshot,
    messageMeta,
    sourceMessageId,
    runArtifacts,
    activeRun,
    activeRunHasMessage,
    runsById,
    isSideChat,
    workflowRestartPaused,
    hasNewerHistory,
  } = input

  const lastAssistantMessageByRunId = new Map<string, ConversationMessage>()
  for (const message of snapshot?.messages ?? []) {
    if (message.role === 'assistant' && message.runId) {
      lastAssistantMessageByRunId.set(message.runId, message)
    }
  }

  const fanoutGroups = new Map<string, AgentRun[]>()
  const latestRunByDelegation = new Map<string, AgentRun>()
  const runsByRootUserMessage = new Map<string, AgentRun[]>()
  for (const run of snapshot?.runs ?? []) {
    const rootRuns = runsByRootUserMessage.get(run.userMessageId) ?? []
    rootRuns.push(run)
    runsByRootUserMessage.set(run.userMessageId, rootRuns)
    if ((run.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID) continue
    if (run.delegationId) {
      const prior = latestRunByDelegation.get(run.delegationId)
      if (
        !prior ||
        run.createdAt > prior.createdAt ||
        (run.createdAt === prior.createdAt && run.id > prior.id)
      ) {
        latestRunByDelegation.set(run.delegationId, run)
      }
    }
    if (!run.fanoutBatchId) continue
    const list = fanoutGroups.get(run.fanoutBatchId) ?? []
    list.push(run)
    fanoutGroups.set(run.fanoutBatchId, list)
  }
  const groupedFanoutBatches = new Map<
    string,
    {
      readonly batchId: string
      readonly parentRunId?: string | undefined
      readonly rootUserMessageId?: string | undefined
      readonly entries: readonly ParallelFanoutEntry[]
      readonly acceptedCount?: number | undefined
      readonly deliveryUncertain?: boolean | undefined
      readonly incrementalTriage?: IncrementalTriage | undefined
    }
  >()
  const groupedRunToBatch = new Map<string, string>()
  const groupedDelegationIds = new Set<string>()
  const delegationsById = new Map<string, RoleDelegationSummary>()
  for (const item of snapshot?.delegations ?? []) {
    delegationsById.set(item.id, item)
  }
  for (const item of snapshot?.terminalPreStartDelegations ?? []) {
    const existing = delegationsById.get(item.id)
    if (
      !existing ||
      (item.specialistRunId == null &&
        (item.status === 'failed' || item.status === 'declined' || item.status === 'cancelled') &&
        (existing.specialistRunId == null || item.updatedAt >= existing.updatedAt))
    ) {
      delegationsById.set(item.id, item)
    }
  }

  const delegationsByBatchId = new Map<string, RoleDelegationSummary[]>()
  for (const delegation of delegationsById.values()) {
    if (!delegation.fanoutBatchId) continue
    const list = delegationsByBatchId.get(delegation.fanoutBatchId) ?? []
    list.push(delegation)
    delegationsByBatchId.set(delegation.fanoutBatchId, list)
  }

  const resolveBoundSpecialistRun = (
    delegationId: string,
    explicitRunId: string | null | undefined,
    status: RoleDelegationSummary['status'],
    rawDelegation: RoleDelegationSummary | undefined,
    fromAuthoritativeBatch: boolean,
  ): AgentRun | undefined => {
    const explicitRaw = explicitRunId ? runsById.get(explicitRunId) : undefined
    const explicit =
      explicitRaw && (explicitRaw.roleId ?? LEAD_ROLE_ID) !== LEAD_ROLE_ID ? explicitRaw : undefined
    const latest = latestRunByDelegation.get(delegationId)
    if (
      status === 'cancelled' ||
      status === 'declined' ||
      status === 'failed' ||
      status === 'completed'
    ) {
      return explicit ?? (status === 'completed' ? latest : undefined)
    }
    if (latest && ['starting', 'running', 'recovering'].includes(latest.status)) {
      return latest
    }
    if (
      fromAuthoritativeBatch &&
      !explicitRunId &&
      (status === 'queued_on_turn' || status === 'approved')
    ) {
      return undefined
    }
    if (rawDelegation?.clarification != null) {
      if (status === 'awaiting_approval' && rawDelegation.clarification.status === 'pending_user') {
        return explicit ?? latest
      }
      return latest &&
        latest.createdAt > rawDelegation.updatedAt &&
        latest.id !== rawDelegation.specialistRunId
        ? latest
        : undefined
    }
    if (!explicitRunId && status === 'approved') {
      return latest && (!rawDelegation || latest.createdAt >= rawDelegation.updatedAt)
        ? latest
        : undefined
    }
    if (explicit && latest) {
      if (
        latest.createdAt > explicit.createdAt ||
        (latest.createdAt === explicit.createdAt && latest.id >= explicit.id)
      ) {
        return latest
      }
      return explicit
    }
    return latest ?? explicit
  }

  // 1. Collect authoritative `FanoutBatchProjection` entries and synthesize Remote Wire v1
  // fallbacks from merged `delegations` + `terminalPreStartDelegations` + batch `runs` when
  // `fanoutBatches` is omitted, ensuring >4-member batches never drop active runs or entries.
  const authoritativeBatches = (snapshot?.fanoutBatches ?? []).filter(
    (batch) => batch.members.length >= 2,
  )
  const authoritativeBatchIds = new Set(authoritativeBatches.map((batch) => batch.batchId))
  const effectiveFanoutBatches: FanoutBatchProjection[] = [...authoritativeBatches]

  const fallbackBatchIds = new Set<string>(delegationsByBatchId.keys())
  for (const batchId of authoritativeBatchIds) fallbackBatchIds.delete(batchId)
  for (const [batchId, batchRuns] of fanoutGroups) {
    if (!authoritativeBatchIds.has(batchId) && batchRuns.some((run) => Boolean(run.delegationId))) {
      fallbackBatchIds.add(batchId)
    }
  }

  for (const batchId of fallbackBatchIds) {
    const summaryDelegations = [...(delegationsByBatchId.get(batchId) ?? [])].toSorted(
      (left, right) =>
        left.turnSequenceOrdinal - right.turnSequenceOrdinal ||
        left.createdAt.localeCompare(right.createdAt) ||
        left.id.localeCompare(right.id),
    )

    const firstDelegation = summaryDelegations[0]
    const batchRuns = fanoutGroups.get(batchId) ?? []
    const firstDelegatedRun = batchRuns.find((run) => Boolean(run.delegationId))
    const inferredRootUserId =
      firstDelegation?.rootUserMessageId ?? firstDelegatedRun?.userMessageId
    const inferredParentLead = firstDelegation
      ? runsById.get(firstDelegation.parentRunId)
      : inferredRootUserId
        ? (runsByRootUserMessage.get(inferredRootUserId) ?? []).find(
            (run) =>
              (run.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID && !isSilentClarificationLeadRun(run),
          )
        : undefined
    const parentRunId = firstDelegation?.parentRunId ?? inferredParentLead?.id
    const rootUserMessageId = inferredRootUserId
    if (!parentRunId || !rootUserMessageId) continue

    const parentRun = runsById.get(parentRunId) ?? inferredParentLead
    const hasSubsequentLeadRun = Boolean(
      parentRun &&
      (runsByRootUserMessage.get(rootUserMessageId) ?? []).some(
        (run) =>
          run.id !== parentRun.id &&
          (run.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID &&
          !isSilentClarificationLeadRun(run) &&
          (run.createdAt > parentRun.createdAt ||
            (run.createdAt === parentRun.createdAt && run.id > parentRun.id)),
      ),
    )
    const parentReadyForSkip =
      parentRun !== undefined &&
      parentRun.status === 'completed' &&
      parentRun.controlDisposition !== 'abandoned' &&
      (parentRun.nativeEffectsState === 'settled' ||
        parentRun.nativeEffectsState === 'not_dispatched') &&
      !workflowRestartPaused &&
      !hasSubsequentLeadRun

    const seenBatchDelegationIds = new Set<string>()
    const members: (Omit<FanoutMemberProjection, 'goal'> & {
      readonly goal?: string | null | undefined
    })[] = []
    let maxOrdinal = 0

    for (const delegation of summaryDelegations) {
      seenBatchDelegationIds.add(delegation.id)
      if (delegation.turnSequenceOrdinal > maxOrdinal) maxOrdinal = delegation.turnSequenceOrdinal
      const validRun = resolveBoundSpecialistRun(
        delegation.id,
        delegation.specialistRunId,
        delegation.status,
        delegation,
        false,
      )
      let status = delegation.status
      let outcomeKind = delegation.outcomeKind ?? undefined
      let supersededByRun = false
      if (validRun) {
        const runIsActive = ['starting', 'running', 'recovering'].includes(validRun.status)
        const pendingClarification =
          delegation.clarification?.status === 'pending_user' ||
          delegation.clarification?.status === 'pending_lead'
        const newerPostClarificationRun =
          validRun.createdAt > delegation.updatedAt && delegation.specialistRunId !== validRun.id
        const awaitingPostClarificationSlot =
          delegation.status === 'approved' &&
          delegation.specialistRunId == null &&
          !runIsActive &&
          delegation.clarification?.status === 'answered'
        const supersedesSummary =
          runIsActive ||
          newerPostClarificationRun ||
          (!pendingClarification &&
            !awaitingPostClarificationSlot &&
            (delegation.specialistRunId === validRun.id ||
              (delegation.specialistRunId == null &&
                delegation.clarification?.status !== 'answered') ||
              validRun.createdAt > delegation.updatedAt ||
              (delegation.specialistRunId != null && delegation.specialistRunId !== validRun.id)))
        if (
          supersedesSummary &&
          (delegation.status === 'queued_on_turn' ||
            delegation.status === 'awaiting_approval' ||
            delegation.status === 'approved' ||
            delegation.status === 'running')
        ) {
          status = resolveRunMappedDelegationStatus(validRun)
          if (validRun.status === 'failed') outcomeKind ??= 'blocked'
          supersededByRun = true
        }
      }
      const isTerminal =
        status === 'cancelled' ||
        status === 'completed' ||
        status === 'declined' ||
        status === 'failed'
      const rawClarStatus = delegation.clarification?.status
      const clarificationStatus =
        (isTerminal || supersededByRun) &&
        (rawClarStatus === 'pending_lead' || rawClarStatus === 'pending_user')
          ? undefined
          : rawClarStatus
      const skipped = status === 'declined' && delegation.declineCode === USER_SKIPPED_QUEUED_REASON
      const awaitingSlotAfterAnswer =
        status === 'approved' && !validRun && delegation.specialistRunId == null
      const hasHistoricalAttempt =
        !awaitingSlotAfterAnswer && (validRun !== undefined || delegation.specialistRunId != null)
      const canSkip =
        parentReadyForSkip &&
        delegation.capability === 'read_only' &&
        delegation.turnWriteAccess === 'read_only' &&
        (status === 'queued_on_turn' || status === 'approved') &&
        !hasHistoricalAttempt &&
        clarificationStatus === undefined &&
        delegation.resumeLeadRunId == null &&
        !delegation.resumeFailedAt
      const activeOrBoundRunId =
        validRun &&
        (status !== 'approved' || ['starting', 'running', 'recovering'].includes(validRun.status))
          ? validRun.id
          : (delegation.specialistRunId ?? undefined)
      members.push({
        delegationId: delegation.id,
        ordinal: delegation.turnSequenceOrdinal,
        roleSlug: delegation.targetRoleSlug,
        roleId: delegation.targetRoleId,
        agentId: delegation.targetAgentId,
        status,
        goal: delegation.goal,
        canSkip,
        ...(activeOrBoundRunId ? { specialistRunId: activeOrBoundRunId } : {}),
        ...(clarificationStatus ? { clarificationStatus } : {}),
        ...(outcomeKind ? { outcomeKind } : {}),
        ...(status === 'completed' &&
        (outcomeKind === 'partial' || outcomeKind === 'blocked') &&
        delegation.outcomeReason
          ? { outcomeReason: delegation.outcomeReason }
          : {}),
        ...(skipped ? { skipped: true } : {}),
        ...(delegation.cancelledBy ? { cancelledBy: delegation.cancelledBy } : {}),
        ...(delegation.cancelReason ? { cancelReason: delegation.cancelReason } : {}),
        ...(delegation.waitingForWriteLease ? { waitingForWriteLease: true } : {}),
        terminationReason: isTerminal ? fanoutTerminationReason(delegation.declineCode) : undefined,
      })
    }

    const missingRunDelegations = batchRuns
      .filter((run) => run.delegationId && !seenBatchDelegationIds.has(run.delegationId))
      .toSorted((left, right) =>
        left.createdAt === right.createdAt
          ? left.id.localeCompare(right.id)
          : left.createdAt.localeCompare(right.createdAt),
      )
    let extraIndex = 0
    for (const run of missingRunDelegations) {
      if (!run.delegationId || seenBatchDelegationIds.has(run.delegationId)) continue
      seenBatchDelegationIds.add(run.delegationId)
      const latest = latestRunByDelegation.get(run.delegationId) ?? run
      extraIndex += 1
      members.push({
        delegationId: run.delegationId,
        ordinal: maxOrdinal + extraIndex,
        roleSlug: latest.roleSlug ?? 'advisor',
        roleId: latest.roleId ?? undefined,
        agentId: latest.agentId,
        status: resolveRunMappedDelegationStatus(latest),
        specialistRunId: latest.id,
        canSkip: false,
        ...(latest.status === 'failed' ? { outcomeKind: 'blocked' as const } : {}),
      })
    }

    const projected = buildBoundedFanoutBatchProjection({
      batchId,
      parentRunId,
      rootUserMessageId,
      members,
    })
    if (projected && projected.members.length >= 2) {
      effectiveFanoutBatches.push(projected)
    }
  }

  for (const batch of effectiveFanoutBatches) {
    const fromAuthoritativeBatch = authoritativeBatchIds.has(batch.batchId)
    const representedDelegationIds = new Set<string>()
    const entries: ParallelFanoutEntry[] = batch.members.map((member) => {
      groupedDelegationIds.add(member.delegationId)
      representedDelegationIds.add(member.delegationId)
      const rawDelegation = delegationsById.get(member.delegationId)
      const validRun = resolveBoundSpecialistRun(
        member.delegationId,
        member.specialistRunId,
        member.status,
        rawDelegation,
        fromAuthoritativeBatch,
      )
      if (validRun) groupedRunToBatch.set(validRun.id, batch.batchId)
      const canonicalMsg = validRun ? lastAssistantMessageByRunId.get(validRun.id) : undefined
      const effectiveDelegation = rawDelegation
        ? reconcileFanoutMemberDelegation(member, rawDelegation, validRun?.id)
        : undefined
      return {
        key: member.delegationId,
        run: validRun,
        message: canonicalMsg,
        delegation: effectiveDelegation,
        member,
      }
    })
    for (const batchRun of fanoutGroups.get(batch.batchId) ?? []) {
      if (batchRun.delegationId && representedDelegationIds.has(batchRun.delegationId)) {
        groupedRunToBatch.set(batchRun.id, batch.batchId)
      }
    }
    groupedFanoutBatches.set(batch.batchId, {
      batchId: batch.batchId,
      parentRunId: batch.parentRunId,
      rootUserMessageId: batch.rootUserMessageId,
      entries,
      ...(batch.acceptedCount !== undefined ? { acceptedCount: batch.acceptedCount } : {}),
      ...(batch.deliveryUncertain ? { deliveryUncertain: true } : {}),
      ...(batch.incrementalTriage ? { incrementalTriage: batch.incrementalTriage } : {}),
    })
  }

  // 2. Direct multi-@role batches (without RoleDelegation records) keep Run-based grouping intact.
  for (const [batchId, batchRuns] of fanoutGroups) {
    if (groupedFanoutBatches.has(batchId) || batchRuns.length < 2) continue
    const ordered = batchRuns.toSorted((left, right) =>
      left.createdAt === right.createdAt
        ? left.id.localeCompare(right.id)
        : left.createdAt.localeCompare(right.createdAt),
    )
    const entries: ParallelFanoutEntry[] = ordered.map((run) => {
      groupedRunToBatch.set(run.id, batchId)
      const canonicalMsg = lastAssistantMessageByRunId.get(run.id)
      const matchingDelegation = snapshot?.delegations?.find(
        (candidate) =>
          candidate.specialistRunId === run.id ||
          (run.delegationId !== undefined && candidate.id === run.delegationId),
      )
      if (matchingDelegation) groupedDelegationIds.add(matchingDelegation.id)
      return {
        key: run.id,
        run,
        message: canonicalMsg,
        delegation: matchingDelegation,
      }
    })
    groupedFanoutBatches.set(batchId, {
      batchId,
      rootUserMessageId: ordered[0]?.userMessageId,
      entries,
    })
  }

  const messages = (snapshot?.messages ?? []).filter((message) => {
    if (message.role === 'assistant' && message.runId) {
      if (isSilentClarificationLeadRun(runsById.get(message.runId))) return false
    }
    return (
      message.role !== 'assistant' ||
      message.content.trim() ||
      messageMeta?.[message.id]?.oversized ||
      messageMeta?.[message.id]?.hasComments ||
      Boolean(messageMeta?.[message.id]?.workLogSummary) ||
      Boolean(
        message.runId &&
        (hasVisibleChanges(runsById.get(message.runId)) ||
          runsById.get(message.runId)?.collaboration ||
          hasArchivedLeadProgress(runsById.get(message.runId), isSideChat)),
      )
    )
  })
  const result: ConversationTranscriptRow[] = messages.map((message) => {
    const msgRun = message.runId ? runsById.get(message.runId) : undefined
    const msgRoleId = message.roleId ?? msgRun?.roleId ?? LEAD_ROLE_ID
    const msgDelegationId =
      message.role === 'assistant' && msgRoleId !== LEAD_ROLE_ID
        ? (message.delegationId ?? msgRun?.delegationId)
        : undefined
    const parentRunId = msgDelegationId
      ? delegationsById.get(msgDelegationId)?.parentRunId
      : undefined
    return {
      key:
        message.segmentOrdinal !== undefined && message.segmentOrdinal > 0
          ? `message:${message.id}`
          : sourceMessageId === message.id
            ? `source:${message.id}`
            : message.replyToMessageId
              ? `reply:${message.replyToMessageId}:${message.agentId ?? 'unknown'}:${message.runId ?? 'unknown'}`
              : `message:${message.id}`,
      message,
      run: undefined,
      parentRunId,
    }
  })
  result.sort((left, right) =>
    compareConversationDisplayOrder(
      conversationMessageOrder(left.message!),
      conversationMessageOrder(right.message!),
    ),
  )
  for (const run of snapshot?.runs ?? []) {
    if (
      !run.steerSummary ||
      run.steerSummary.hasActiveSegmentBody ||
      ['starting', 'running', 'recovering'].includes(run.status)
    )
      continue
    const needsTailRow =
      run.status === 'interrupted' ||
      run.status === 'failed' ||
      Boolean(run.steerSummary.workLogSummary)
    if (!needsTailRow) continue
    const steerAnchorIndex = result.findIndex(
      (row) => row.message?.id === run.steerSummary?.lastInputMessageId,
    )
    if (steerAnchorIndex < 0) continue
    result.splice(steerAnchorIndex + 1, 0, {
      key: `post-steer-tail:${run.id}`,
      message: undefined,
      run: undefined,
      postSteerTailRun: run,
    })
  }
  const artifactGroups = runArtifacts ?? []
  const latestArtifactIds = new Set(artifactGroups.map((group) => group.latestRunId))
  for (const run of snapshot?.runs ?? []) {
    if (!hasVisibleChanges(run)) continue
    const isDelegatedSpecialistRun =
      Boolean(run.delegationId) && (run.roleId ?? LEAD_ROLE_ID) !== LEAD_ROLE_ID
    const exactRunRowIndex = result.findLastIndex(
      (row) => row.message?.role === 'assistant' && row.message.runId === run.id,
    )
    const isDistinctCompletedSegment =
      !isDelegatedSpecialistRun &&
      exactRunRowIndex >= 0 &&
      run.status === 'completed' &&
      run.controlDisposition !== 'abandoned'
    if (!latestArtifactIds.has(run.id) && !isDistinctCompletedSegment) continue
    if (isDelegatedSpecialistRun && exactRunRowIndex >= 0) continue
    const tailRowIndex = result.findIndex((row) => row.postSteerTailRun?.id === run.id)
    const steerAnchorIndex = run.steerSummary
      ? result.findIndex((row) => row.message?.id === run.steerSummary?.lastInputMessageId)
      : -1
    const runCreatedMs = parseIsoMs(run.createdAt)
    const isRowNotAfterRun = (row: ConversationTranscriptRow): boolean => {
      const rowRun = row.run ?? (row.message?.runId ? runsById.get(row.message.runId) : undefined)
      const rowTs = rowRun?.createdAt ?? row.message?.createdAt
      if (!rowTs) return true
      const rowMs = parseIsoMs(rowTs)
      if (rowMs !== undefined && runCreatedMs !== undefined) return rowMs <= runCreatedMs
      return rowTs <= run.createdAt
    }
    const replyIndex =
      tailRowIndex >= 0
        ? tailRowIndex
        : exactRunRowIndex >= 0 && exactRunRowIndex > steerAnchorIndex
          ? exactRunRowIndex
          : steerAnchorIndex >= 0
            ? steerAnchorIndex
            : result.findLastIndex(
                (row) =>
                  row.message?.replyToMessageId === run.userMessageId &&
                  row.message.agentId === run.agentId &&
                  (row.message.roleId ?? LEAD_ROLE_ID) === (run.roleId ?? LEAD_ROLE_ID) &&
                  !row.message.delegationId &&
                  !run.delegationId &&
                  isRowNotAfterRun(row),
              )
    const userIndex =
      replyIndex >= 0
        ? replyIndex
        : result.findIndex(
            (row) =>
              row.message?.id === run.userMessageId ||
              (row.message?.replyToMessageId === run.userMessageId && isRowNotAfterRun(row)),
          )
    if (userIndex < 0) continue
    let index = userIndex + 1
    while (index < result.length) {
      const next = result[index]!
      if (
        next.message?.replyToMessageId !== run.userMessageId &&
        next.run?.userMessageId !== run.userMessageId &&
        next.message?.runId !== run.id
      )
        break
      if (!isRowNotAfterRun(next)) break
      index += 1
    }
    result.splice(index, 0, { key: `changes:${run.id}`, message: undefined, run })
  }
  for (const run of snapshot?.runs ?? []) {
    if (
      (!run.collaboration && !hasArchivedLeadProgress(run, isSideChat)) ||
      ['starting', 'running', 'recovering'].includes(run.status) ||
      result.some(
        (row) =>
          row.run?.id === run.id ||
          (row.message?.role === 'assistant' && row.message.runId === run.id),
      )
    )
      continue
    const userIndex = result.findIndex((row) => row.message?.id === run.userMessageId)
    if (userIndex >= 0)
      result.splice(userIndex + 1, 0, {
        key: `reply:${run.userMessageId}:${run.agentId}:${run.id}`,
        message: undefined,
        run,
      })
  }
  // Surface zero-output terminal non-delegated runs (stopped, context_limit, failed/interrupted,
  // or empty completed) with a calm single-line historical outcome in the transcript so removing
  // Composer-above historical banners never leaves a silent disappearing turn.
  const runsWithVisibleArtifacts = new Set<string>()
  for (const delegation of snapshot?.delegations ?? []) {
    if (delegation.parentRunId) runsWithVisibleArtifacts.add(delegation.parentRunId)
  }
  for (const delegation of snapshot?.terminalPreStartDelegations ?? []) {
    if (delegation.parentRunId) runsWithVisibleArtifacts.add(delegation.parentRunId)
  }
  for (const batch of snapshot?.fanoutBatches ?? []) {
    if (batch.parentRunId) runsWithVisibleArtifacts.add(batch.parentRunId)
  }
  for (const action of snapshot?.sessionControlActions ?? []) {
    if (
      action.sourceRunId &&
      (action.kind === 'enter_worktree' || action.kind === 'exit_worktree') &&
      action.sourceMessageId &&
      result.some((row) => row.message?.id === action.sourceMessageId)
    ) {
      runsWithVisibleArtifacts.add(action.sourceRunId)
    }
  }
  const hasRepresentedRowForRun = (candidate: AgentRun): boolean =>
    runsWithVisibleArtifacts.has(candidate.id) ||
    hasVisibleChanges(candidate) ||
    Boolean(
      candidate.responseMessageId &&
      !snapshot?.messages.some((message) => message.id === candidate.responseMessageId),
    ) ||
    result.some(
      (row) =>
        row.run?.id === candidate.id ||
        row.postSteerTailRun?.id === candidate.id ||
        (row.message?.role === 'assistant' && row.message.runId === candidate.id) ||
        (row.message?.role === 'assistant' &&
          isConversationBackgroundReport(row.message) &&
          row.message.sourceMessageId === candidate.userMessageId &&
          (row.message.roleId ?? LEAD_ROLE_ID) === (candidate.roleId ?? LEAD_ROLE_ID)),
    )
  const latestNonDelegatedRunByTurnRole = new Map<string, AgentRun>()
  for (const run of snapshot?.runs ?? []) {
    if (
      run.controlDisposition === 'abandoned' ||
      run.delegationId ||
      isSilentClarificationLeadRun(run) ||
      groupedRunToBatch.has(run.id)
    ) {
      continue
    }
    const turnRoleKey = `${run.userMessageId}:${run.roleId ?? LEAD_ROLE_ID}`
    const existing = latestNonDelegatedRunByTurnRole.get(turnRoleKey)
    if (!existing) {
      latestNonDelegatedRunByTurnRole.set(turnRoleKey, run)
    } else if (run.createdAt > existing.createdAt) {
      latestNonDelegatedRunByTurnRole.set(turnRoleKey, run)
    } else if (
      run.createdAt === existing.createdAt &&
      hasRepresentedRowForRun(run) &&
      !hasRepresentedRowForRun(existing)
    ) {
      latestNonDelegatedRunByTurnRole.set(turnRoleKey, run)
    }
  }
  for (const run of snapshot?.runs ?? []) {
    if (
      run.controlDisposition === 'abandoned' ||
      run.delegationId ||
      run.steerSummary ||
      run.nativeEffectsState === 'pending' ||
      isSilentClarificationLeadRun(run) ||
      groupedRunToBatch.has(run.id) ||
      !['completed', 'failed', 'interrupted'].includes(run.status) ||
      (run.resumeFromRunId &&
        run.status === 'failed' &&
        (run.failureKind === 'context_resume_failed' ||
          run.failureKind === 'native_session_occupied') &&
        isConfirmedUnstartedRunFields(run, true)) ||
      hasRepresentedRowForRun(run)
    ) {
      continue
    }
    const turnRoleKey = `${run.userMessageId}:${run.roleId ?? LEAD_ROLE_ID}`
    if (latestNonDelegatedRunByTurnRole.get(turnRoleKey)?.id !== run.id) {
      continue
    }
    const userIndex = result.findIndex((row) => row.message?.id === run.userMessageId)
    if (userIndex < 0) continue
    let insertAt = userIndex + 1
    while (insertAt < result.length) {
      const next = result[insertAt]!
      if (
        next.message?.replyToMessageId !== run.userMessageId &&
        next.run?.userMessageId !== run.userMessageId
      ) {
        break
      }
      const nextRun =
        next.run ?? (next.message?.runId ? runsById.get(next.message.runId) : undefined)
      if (nextRun && nextRun.createdAt > run.createdAt) break
      insertAt += 1
    }
    result.splice(insertAt, 0, {
      key: `reply:${run.userMessageId}:${run.agentId}:${run.id}`,
      message: undefined,
      run,
    })
  }
  if (
    activeRun &&
    !activeRunHasMessage &&
    !isSilentClarificationLeadRun(activeRun) &&
    !groupedRunToBatch.has(activeRun.id) &&
    !hasNewerHistory
  ) {
    const activeAnchorId = activeRun.steerSummary?.lastInputMessageId ?? activeRun.userMessageId
    const placeholder: ConversationTranscriptRow = {
      key: `reply:${activeAnchorId}:${activeRun.agentId}:${activeRun.id}`,
      message: undefined,
      run: activeRun,
    }
    const anchorIndex = activeRun.steerSummary
      ? result.findIndex((row) => row.message?.id === activeAnchorId)
      : -1
    if (anchorIndex >= 0) {
      result.splice(anchorIndex + 1, 0, placeholder)
    } else {
      result.push(placeholder)
    }
  }
  for (const run of snapshot?.runs ?? []) {
    if (
      run.id === activeRun?.id ||
      groupedRunToBatch.has(run.id) ||
      isSilentClarificationLeadRun(run) ||
      result.some(
        (row) =>
          row.run?.id === run.id ||
          (row.message?.role === 'assistant' && row.message.runId === run.id),
      )
    )
      continue
    const matchingDelegation = run.delegationId ? delegationsById.get(run.delegationId) : undefined
    if (!needsStandaloneSpecialistPlaceholderRow(run, matchingDelegation)) continue
    const insertAt = findStandaloneSpecialistInsertIndex(
      result,
      run,
      runsById,
      matchingDelegation?.parentRunId,
    )
    const parentRunId = matchingDelegation?.parentRunId
    if (insertAt >= 0) {
      result.splice(insertAt, 0, {
        key: `reply:${run.userMessageId}:${run.agentId}:${run.id}`,
        message: undefined,
        run,
        ...(parentRunId ? { parentRunId } : {}),
      })
    } else if (
      !hasNewerHistory &&
      (ACTIVE_RUN_STATUSES.has(run.status) ||
        (matchingDelegation != null && isLiveDelegation(matchingDelegation)))
    ) {
      const specOriginMs = minDefinedMs([
        parentRunId ? parseIsoMs(runsById.get(parentRunId)?.createdAt) : undefined,
        parseIsoMs(matchingDelegation?.createdAt),
        parseIsoMs(run.createdAt),
      ])
      const firstResidentMs = residentWindowOriginFloorMs(result, runsById, groupedRunToBatch)
      if (
        specOriginMs !== undefined &&
        firstResidentMs !== undefined &&
        specOriginMs < firstResidentMs
      ) {
        continue
      }
      const placeholderRow: ConversationTranscriptRow = {
        key: `reply:${run.userMessageId}:${run.agentId}:${run.id}`,
        message: undefined,
        run,
        ...(parentRunId ? { parentRunId } : {}),
      }
      if (specOriginMs !== undefined) {
        const idx = result.findIndex(
          (entry) => (rowOriginMs(entry, runsById) ?? -Infinity) > specOriginMs,
        )
        if (idx >= 0) {
          result.splice(idx, 0, placeholderRow)
        } else {
          result.push(placeholderRow)
        }
      } else {
        result.push(placeholderRow)
      }
    }
  }

  const renderedDelegationIds = new Set<string>(
    (snapshot?.runs ?? []).flatMap((run) => (run.delegationId ? [run.delegationId] : [])),
  )
  const waitingWriteDelegations = (snapshot?.delegations ?? []).filter(
    (item) =>
      item.waitingForWriteLease &&
      !item.fanoutBatchId &&
      item.specialistRunId == null &&
      ['queued_on_turn', 'approved'].includes(item.status),
  )
  const preStartCandidates = [
    ...(snapshot?.terminalPreStartDelegations ?? []),
    ...waitingWriteDelegations,
  ]
  const seenPreStartIds = new Set<string>()
  for (const delegation of preStartCandidates) {
    if (
      seenPreStartIds.has(delegation.id) ||
      delegation.specialistRunId != null ||
      renderedDelegationIds.has(delegation.id) ||
      groupedDelegationIds.has(delegation.id) ||
      !(
        ['failed', 'declined', 'cancelled'].includes(delegation.status) ||
        (delegation.waitingForWriteLease &&
          ['queued_on_turn', 'approved'].includes(delegation.status))
      )
    ) {
      continue
    }
    seenPreStartIds.add(delegation.id)
    const parentMessageIndex = result.findLastIndex(
      (row) => row.message?.role === 'assistant' && row.message.runId === delegation.parentRunId,
    )
    const parentTailIndex =
      parentMessageIndex < 0
        ? result.findIndex((row) => row.postSteerTailRun?.id === delegation.parentRunId)
        : -1
    const fallbackRootIndex =
      parentMessageIndex < 0 && parentTailIndex < 0
        ? result.findIndex((row) => row.message?.id === delegation.rootUserMessageId)
        : -1
    const anchorIndex =
      parentMessageIndex >= 0
        ? parentMessageIndex
        : parentTailIndex >= 0
          ? parentTailIndex
          : fallbackRootIndex
    if (anchorIndex < 0) continue
    const parentRunCreatedAt = runsById.get(delegation.parentRunId)?.createdAt
    let insertAt = anchorIndex + 1
    while (insertAt < result.length) {
      const next = result[insertAt]!
      if (
        next.key === `changes:${delegation.parentRunId}` ||
        next.preStartDelegation?.parentRunId === delegation.parentRunId ||
        (parentMessageIndex < 0 &&
          parentTailIndex < 0 &&
          rowBelongsToTurnBeforeDelegation(next, delegation, runsById, parentRunCreatedAt))
      ) {
        insertAt += 1
        continue
      }
      break
    }
    result.splice(insertAt, 0, {
      key: `pre-start-delegation:${delegation.id}`,
      message: undefined,
      run: undefined,
      preStartDelegation: delegation,
    })
  }

  if (groupedFanoutBatches.size === 0) return result

  const collapsed: ConversationTranscriptRow[] = []
  const firstMemberAtTop = new Map<string, boolean>()
  const firstMemberNextRowKey = new Map<string, string>()
  const pendingDirectAnchorBatches: string[] = []
  const hadMemberRowInResult = new Set<string>()
  for (const row of result) {
    const rowRunId =
      row.run?.id ?? (row.message?.role === 'assistant' ? row.message.runId : undefined)
    const batchId = rowRunId ? groupedRunToBatch.get(rowRunId) : undefined
    if (!batchId) {
      while (pendingDirectAnchorBatches.length > 0) {
        const pendingBatchId = pendingDirectAnchorBatches.pop()!
        firstMemberNextRowKey.set(pendingBatchId, row.key)
      }
      collapsed.push(row)
      continue
    }
    hadMemberRowInResult.add(batchId)
    if (!firstMemberAtTop.has(batchId)) {
      firstMemberAtTop.set(batchId, collapsed.length === 0)
      pendingDirectAnchorBatches.push(batchId)
    }
  }
  const hadNonFanoutRows = collapsed.length > 0
  const firstNonFanoutOriginMs = residentWindowOriginFloorMs(collapsed, runsById)
  const orderedFanoutBatches = [...groupedFanoutBatches.entries()]
    .map(([batchId, group], originalIndex) => ({
      batchId,
      group,
      originalIndex,
      originMs: fanoutGroupOriginMs(group, runsById),
    }))
    .toSorted(
      (left, right) =>
        (left.originMs ?? Infinity) - (right.originMs ?? Infinity) ||
        left.originalIndex - right.originalIndex,
    )
  for (const { batchId, group, originMs: batchOriginMs } of orderedFanoutBatches) {
    const firstRun = group.entries.find((entry) => entry.run)?.run
    const rootUserId = group.rootUserMessageId ?? firstRun?.userMessageId
    const fanoutRow: ConversationTranscriptRow = {
      key: `fanout:${batchId}`,
      message: undefined,
      run: undefined,
      fanout: {
        batchId: group.batchId,
        ...(group.parentRunId !== undefined ? { parentRunId: group.parentRunId } : {}),
        ...(rootUserId !== undefined ? { rootUserMessageId: rootUserId } : {}),
        entries: group.entries,
        ...(group.acceptedCount !== undefined ? { acceptedCount: group.acceptedCount } : {}),
        ...(group.deliveryUncertain ? { deliveryUncertain: true } : {}),
        ...(group.incrementalTriage ? { incrementalTriage: group.incrementalTriage } : {}),
      },
    }
    const parentMsgIndex = group.parentRunId
      ? collapsed.findLastIndex(
          (row) => row.message?.role === 'assistant' && row.message.runId === group.parentRunId,
        )
      : -1
    const parentTailIndex =
      parentMsgIndex < 0 && group.parentRunId
        ? collapsed.findIndex((row) => row.postSteerTailRun?.id === group.parentRunId)
        : -1
    const userIndex =
      parentMsgIndex < 0 && parentTailIndex < 0 && rootUserId
        ? collapsed.findIndex((row) => row.message?.id === rootUserId)
        : -1
    if (!group.parentRunId && userIndex < 0 && hadMemberRowInResult.has(batchId)) {
      if (
        !firstMemberAtTop.get(batchId) &&
        batchOriginMs !== undefined &&
        firstNonFanoutOriginMs !== undefined &&
        batchOriginMs < firstNonFanoutOriginMs
      ) {
        continue
      }
      const nextKey = firstMemberNextRowKey.get(batchId)
      const targetIdx = nextKey ? collapsed.findIndex((row) => row.key === nextKey) : -1
      collapsed.splice(targetIdx >= 0 ? targetIdx : collapsed.length, 0, fanoutRow)
      continue
    }
    const anchorIndex =
      parentMsgIndex >= 0 ? parentMsgIndex : parentTailIndex >= 0 ? parentTailIndex : userIndex
    if (anchorIndex >= 0) {
      let insertAt = anchorIndex + 1
      while (insertAt < collapsed.length) {
        const next = collapsed[insertAt]!
        if (
          group.parentRunId !== undefined &&
          (next.key === `changes:${group.parentRunId}` ||
            next.preStartDelegation?.parentRunId === group.parentRunId ||
            next.fanout?.parentRunId === group.parentRunId)
        ) {
          insertAt += 1
          continue
        }
        if (
          parentMsgIndex < 0 &&
          parentTailIndex < 0 &&
          rootUserId !== undefined &&
          rowBelongsToRootUserTurn(next, rootUserId, runsById) &&
          (batchOriginMs === undefined
            ? Boolean(next.fanout && next.key.startsWith('fanout:'))
            : (rowOriginMs(next, runsById) ?? Infinity) <= batchOriginMs)
        ) {
          insertAt += 1
          continue
        }
        break
      }
      collapsed.splice(insertAt, 0, fanoutRow)
    } else if (!hadNonFanoutRows) {
      if ((!hasNewerHistory && isLiveFanoutGroup(group)) || hadMemberRowInResult.has(batchId)) {
        collapsed.push(fanoutRow)
      }
    } else if (
      batchOriginMs !== undefined &&
      firstNonFanoutOriginMs !== undefined &&
      batchOriginMs < firstNonFanoutOriginMs
    ) {
      // Off-window above: keep older live batch anchored at its historical turn when scrolled up.
      continue
    } else if (!hasNewerHistory && isLiveFanoutGroup(group)) {
      if (batchOriginMs !== undefined) {
        const idx = collapsed.findIndex(
          (row) => (rowOriginMs(row, runsById) ?? -Infinity) > batchOriginMs,
        )
        if (idx >= 0) {
          collapsed.splice(idx, 0, fanoutRow)
        } else {
          collapsed.push(fanoutRow)
        }
      } else {
        // Never pin settled or off-window tail fan-out cards below unrelated messages (eb4d6138).
        collapsed.push(fanoutRow)
      }
    }
  }
  return collapsed
}
