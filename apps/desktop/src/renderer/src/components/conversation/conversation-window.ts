import type {
  AnchoredComment,
  CollaborationTask,
  ConversationMessage,
  ConversationObservation,
  ConversationPage,
  ConversationPageActivity,
  ConversationPageMessage,
  ConversationPatch,
  ConversationSnapshot,
  FanoutBatchProjection,
  FanoutMemberProjection,
  NativeAgentContext,
  NativeRebuildOperation,
  AgentRun,
  RoleDelegationSummary,
  RuntimeAgentId,
  SessionControlActionSummary,
  SessionIssues,
  ConversationQueueState,
  ConversationDisplayOrder,
  WorkLogSegmentSummary,
} from '@pact/contracts'

import {
  AGENTS,
  compareConversationMessages,
  conversationMessageOrder,
  CONVERSATION_PAGE_ITEMS,
  CONVERSATION_MARKDOWN_BYTES,
  CONVERSATION_WINDOW_MESSAGES,
  CONVERSATION_WORK_LOG_ITEMS,
  LEAD_ROLE_ID,
  MAX_DELEGATION_PATCH_ITEMS,
  USER_SKIPPED_QUEUED_REASON,
} from '@pact/contracts'

export interface ActivityBodySource {
  activityId: string
  revision: number
  bodyBytes: number
  preview: string
  previewChars: number
}

export interface ExpandedActivityBody {
  activityId: string
  revision: number
  text: string
  loading: boolean
  error?: string | undefined
}

export type LoadMoreActivityBody = (source: ActivityBodySource) => void

export interface ConversationViewProjection {
  observation: ConversationObservation
  sessionId: string
  session: ConversationSnapshot['session']
  messages: ConversationSnapshot['messages']
  draftComments: AnchoredComment[]
  commentsRevision: number
  activities: ConversationSnapshot['activities']
  runs: ConversationSnapshot['runs']
  nativeContexts: ConversationSnapshot['nativeContexts']
  pendingNativeInteractions?: ConversationSnapshot['pendingNativeInteractions']
  forkOperation?: ConversationSnapshot['forkOperation']
  forkBlocked?: boolean | undefined
  rebuildOperations?: ConversationSnapshot['rebuildOperations']
  delegations?: RoleDelegationSummary[] | undefined
  fanoutBatches?: FanoutBatchProjection[] | undefined
  terminalPreStartDelegations?: RoleDelegationSummary[] | undefined
  sessionControlActions?: SessionControlActionSummary[] | undefined
  rebuildInputRecovery?: ConversationSnapshot['rebuildInputRecovery']
  sessionIssues?: SessionIssues | undefined
  queue?: ConversationQueueState | undefined
  loopBreaker?: ConversationSnapshot['loopBreaker']
  collaborationTask?: CollaborationTask | null | undefined
  collaborationRevision?: number | undefined
}

export const MAX_RESIDENT_ACTIVITY_SEGMENTS = 6
const MAX_TERMINAL_PRE_START_DELEGATIONS = 150
const MAX_RESIDENT_FANOUT_BATCHES = 12

export function activitySegmentKey(runId: string, segmentOrdinal: number): string {
  return `${runId}:${segmentOrdinal}`
}

export interface ResidentActivitySegment {
  readonly key: string
  readonly runId: string
  readonly segmentOrdinal: number
  readonly manual?: true | undefined
  readonly truncated: boolean
  readonly observation: ConversationObservation
  readonly lastUsedAt: number
}

export interface ConversationWindow {
  view: ConversationViewProjection
  /** Same-incarnation gap floor; an older page cannot certify an unknown body. */
  bodyResyncObservation?: number | undefined
  messageMeta: Record<
    string,
    {
      workLogSummary?: WorkLogSegmentSummary | undefined
      hasComments: boolean
      oversized?: Extract<ConversationPageMessage, { kind: 'oversized' }> | undefined
      bodyResync?: true | undefined
      introducedAt?: number | undefined
    }
  >
  activityMeta: Record<string, Extract<ConversationPageActivity, { kind: 'oversized' }>>
  activityBodyResync: Record<string, true>
  activitySegments: Record<string, ResidentActivitySegment>
  activitySegmentClock: number
  sentCommentsByMessage: Record<string, AnchoredComment[]>
  loadedCommentMessageIds: Record<string, true>
  commentError?: string | undefined
  hasOlder: boolean
  hasNewer: boolean
  sourceMessageId?: string | undefined
  latestRun?: ConversationSnapshot['runs'][number] | undefined
  latestCompleteAssistantSequence?: number | undefined
  runArtifacts?: Extract<ConversationPage, { scope: 'messages' }>['runArtifacts'] | undefined
  artifactHistory?:
    | {
        userMessageId: string
        agentId: ConversationSnapshot['runs'][number]['agentId']
        roleId?: string | undefined
        runIds: string[]
        nextBefore?: { createdAt: string; id: string } | undefined
      }
    | undefined
}

export interface ConversationPatchMerge {
  window: ConversationWindow
  applied: boolean
  resyncMessages: boolean
  resyncActivitySegments: Array<{ readonly runId: string; readonly segmentOrdinal: number }>
}

type MessagePage = Extract<ConversationPage, { scope: 'messages' }>
type ActivityPage = Extract<ConversationPage, { scope: 'activities' }>

const textEncoder = new TextEncoder()

const MAX_ARTIFACT_RUNS = 25
const MAX_ARTIFACT_GROUPS = 50
const MAX_ARTIFACT_BYTES = 1024 * 1024
const MAX_SESSION_CONTROL_ACTIONS = 128

const MAX_HISTORICAL_DELEGATION_SUMMARIES = 50

const TERMINAL_DELEGATION_STATUSES = new Set<RoleDelegationSummary['status']>([
  'completed',
  'failed',
  'cancelled',
  'declined',
])

const ACTIVE_RUN_STATUSES = new Set<ConversationSnapshot['runs'][number]['status']>([
  'starting',
  'running',
  'recovering',
])

function isLiveDelegation(item: RoleDelegationSummary): boolean {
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

function isLiveFanoutBatch(batch: FanoutBatchProjection): boolean {
  return batch.members.some(
    (member) =>
      member.status === 'queued_on_turn' ||
      member.status === 'awaiting_approval' ||
      member.status === 'approved' ||
      member.status === 'running' ||
      member.clarificationStatus === 'pending_lead' ||
      member.clarificationStatus === 'pending_user',
  )
}

function mergeFanoutBatches(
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
    if (
      activeBatch !== undefined &&
      activeBatch?.batchId !== batch.batchId &&
      isLiveFanoutBatch(batch) &&
      !incomingIds.has(batch.batchId)
    ) {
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
      activeBatch?.batchId === batch.batchId ||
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

function collectLiveRetainedRunIds(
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

function isSettledHistoricalDelegation(item: RoleDelegationSummary): boolean {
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

function stripPendingClarification(item: RoleDelegationSummary): RoleDelegationSummary {
  const clarStatus = item.clarification?.status
  if (clarStatus !== 'pending_user' && clarStatus !== 'pending_lead') return item
  const { clarification: _drop, ...rest } = item
  return rest
}

function promoteDelegationToActiveRun(
  item: RoleDelegationSummary,
  runId: string,
): RoleDelegationSummary {
  return { ...stripPendingClarification(item), status: 'running', specialistRunId: runId }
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
    const {
      specialistRunId: _dropRun,
      clarification: _dropClar,
      outcomeKind: _dropOutcome,
      declineReason: _dropDecline,
      ...rest
    } = current
    const nextOutcome = member.outcomeKind ?? current.outcomeKind
    const nextDecline = member.skipped ? USER_SKIPPED_QUEUED_REASON : current.declineReason
    current = {
      ...rest,
      status: member.status,
      ...(member.specialistRunId ? { specialistRunId: member.specialistRunId } : {}),
      ...(nextClar ? { clarification: nextClar } : {}),
      ...(nextOutcome ? { outcomeKind: nextOutcome } : {}),
      ...(nextDecline ? { declineReason: nextDecline } : {}),
    }
    const latestRun = options.latestRunByDelegation.get(current.id)
    if (
      latestRun &&
      ACTIVE_RUN_STATUSES.has(latestRun.status) &&
      !TERMINAL_DELEGATION_STATUSES.has(member.status)
    ) {
      return promoteDelegationToActiveRun(current, latestRun.id)
    }
    return current
  }

  if (!options.fromHistoricalCache || TERMINAL_DELEGATION_STATUSES.has(current.status)) {
    return current
  }

  if (
    !options.priorityZeroSaturated &&
    (current.status === 'awaiting_approval' || current.clarification?.status === 'pending_user')
  ) {
    const { specialistRunId: _dropRun, clarification: _dropClar, ...rest } = current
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
    ...stripPendingClarification(current),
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
function mergeResidentDelegations(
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

function mergeTerminalPreStartDelegations(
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

export function collectActiveProtectedSegmentKeys(
  runs: readonly ConversationSnapshot['runs'][number][],
  latestRun?: ConversationSnapshot['runs'][number],
): Set<string> {
  const keys = new Set<string>()
  const addIfActive = (run: ConversationSnapshot['runs'][number] | undefined): void => {
    if (!run || !['starting', 'running', 'recovering'].includes(run.status)) return
    keys.add(activitySegmentKey(run.id, run.steerSummary?.activeSegmentOrdinal ?? 0))
  }
  addIfActive(latestRun)
  for (const run of runs) addIfActive(run)
  return keys
}

export function pruneResidentActivityState(input: {
  activities: readonly ConversationSnapshot['activities'][number][]
  activityMeta: ConversationWindow['activityMeta']
  activityBodyResync: ConversationWindow['activityBodyResync']
  activitySegments: Record<string, ResidentActivitySegment>
  retainedRunIds: ReadonlySet<string>
  protectedSegmentKey?: string | undefined
  protectedSegmentKeys?: ReadonlySet<string> | undefined
}): {
  activities: ConversationSnapshot['activities']
  activityMeta: ConversationWindow['activityMeta']
  activityBodyResync: ConversationWindow['activityBodyResync']
  activitySegments: Record<string, ResidentActivitySegment>
} {
  const validSegments = Object.values(input.activitySegments).filter((seg) =>
    input.retainedRunIds.has(seg.runId),
  )
  let keptSegments = validSegments
  if (validSegments.length > MAX_RESIDENT_ACTIVITY_SEGMENTS) {
    const protectedSet = new Set<string>(input.protectedSegmentKeys)
    if (input.protectedSegmentKey) protectedSet.add(input.protectedSegmentKey)
    const protectedSegs = validSegments
      .filter((seg) => protectedSet.has(seg.key))
      .toSorted((a, b) => b.lastUsedAt - a.lastUsedAt)
      .slice(0, MAX_RESIDENT_ACTIVITY_SEGMENTS)
    const keptKeySet = new Set(protectedSegs.map((seg) => seg.key))
    const remainingSlots = MAX_RESIDENT_ACTIVITY_SEGMENTS - protectedSegs.length
    const others =
      remainingSlots > 0
        ? validSegments
            .filter((seg) => !keptKeySet.has(seg.key))
            .toSorted((a, b) => b.lastUsedAt - a.lastUsedAt)
            .slice(0, remainingSlots)
        : []
    keptSegments = [...protectedSegs, ...others]
  }
  const segmentMap: Record<string, ResidentActivitySegment> = {}
  for (const seg of keptSegments) {
    segmentMap[seg.key] = seg
  }
  const bySegment = new Map<string, ConversationSnapshot['activities'][number][]>()
  for (const activity of input.activities) {
    const key = activitySegmentKey(activity.runId, activity.segmentOrdinal ?? 0)
    if (!segmentMap[key]) continue
    const list = bySegment.get(key)
    if (list) list.push(activity)
    else bySegment.set(key, [activity])
  }
  const retainedActivities: ConversationSnapshot['activities'][number][] = []
  for (const [key, list] of bySegment) {
    const sorted = list.toSorted((a, b) => a.sequence - b.sequence)
    const bounded = sorted.slice(-CONVERSATION_WORK_LOG_ITEMS)
    if (sorted.length > bounded.length && segmentMap[key]) {
      segmentMap[key] = { ...segmentMap[key], truncated: true }
    }
    retainedActivities.push(...bounded)
  }
  retainedActivities.sort((a, b) => a.sequence - b.sequence)
  const retainedActivityIds = new Set(retainedActivities.map((activity) => activity.id))
  return {
    activities: retainedActivities,
    activityMeta: Object.fromEntries(
      Object.entries(input.activityMeta).filter(([id]) => retainedActivityIds.has(id)),
    ),
    activityBodyResync: Object.fromEntries(
      Object.entries(input.activityBodyResync).filter(([id]) => retainedActivityIds.has(id)),
    ),
    activitySegments: segmentMap,
  }
}

function mergeSessionControlActions(
  current: readonly SessionControlActionSummary[] | undefined,
  incoming: readonly SessionControlActionSummary[] | undefined,
): SessionControlActionSummary[] | undefined {
  if (!incoming || incoming.length === 0) {
    return current ? [...current] : undefined
  }
  const byId = new Map<string, SessionControlActionSummary>()
  for (const item of current ?? []) byId.set(item.id, item)
  for (const item of incoming) byId.set(item.id, item)
  const merged = [...byId.values()].toSorted(
    (left, right) =>
      left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id),
  )
  return merged.length > MAX_SESSION_CONTROL_ACTIONS
    ? merged.slice(-MAX_SESSION_CONTROL_ACTIONS)
    : merged
}

function boundTranscriptMessages(
  messages: ConversationViewProjection['messages'],
  direction: 'older' | 'latest',
): {
  messages: ConversationViewProjection['messages']
  trimmed: boolean
} {
  const ordered = messages.toSorted(compareConversationMessages)
  const retained =
    direction === 'older'
      ? ordered.slice(0, CONVERSATION_WINDOW_MESSAGES)
      : ordered.slice(-CONVERSATION_WINDOW_MESSAGES)
  return {
    messages: retained,
    trimmed: ordered.length > retained.length,
  }
}

export function isRunResponseComplete(run: AgentRun | undefined): boolean {
  return run?.steerSummary ? run.steerSummary.settled : run?.status === 'completed'
}

export function conversationWindowStartOrder(
  window: ConversationWindow,
): ConversationDisplayOrder | undefined {
  const first = window.view.messages[0]
  return first ? conversationMessageOrder(first) : undefined
}

// A shared projection for the Composer and file-Comment surface; never infer
// native execution from file recording or transport timeout metadata.
export function nativeRecoveryTargets(view: ConversationViewProjection | undefined): Array<{
  sessionId: string
  agentId: RuntimeAgentId
  context?: NativeAgentContext | undefined
  run?: AgentRun | undefined
  rebuildOperation?: NativeRebuildOperation | undefined
}> {
  const targets: ReturnType<typeof nativeRecoveryTargets> = []
  if (!view) return targets
  if (view.sessionIssues) {
    if (view.sessionIssues.inputGate !== 'read_only') return targets
    return view.sessionIssues.agents.map((issue) => ({
      sessionId: view.sessionId,
      agentId: issue.agentId,
      context:
        view.nativeContexts.find(
          (item) =>
            item.agentId === issue.agentId &&
            (item.roleId ?? LEAD_ROLE_ID) === (issue.roleId ?? LEAD_ROLE_ID),
        ) ?? view.nativeContexts.find((item) => item.agentId === issue.agentId),
      run: view.runs.find((item) => item.id === issue.runId),
      rebuildOperation: (
        view.rebuildOperations?.find(
          (item) =>
            item.agentId === issue.agentId &&
            (item.roleId ?? LEAD_ROLE_ID) === (issue.roleId ?? LEAD_ROLE_ID),
        ) ?? view.rebuildOperations?.find((item) => item.agentId === issue.agentId)
      )?.operation,
    }))
  }
  for (const agentId of AGENTS) {
    const context = view?.nativeContexts.find((item) => item.agentId === agentId)
    const rebuildOperation =
      view?.rebuildOperations?.find((item) => item.agentId === agentId)?.operation ??
      context?.rebuildOperation
    const run = (view?.runs ?? [])
      .filter(
        (item) =>
          item.agentId === agentId &&
          item.controlDisposition !== 'abandoned' &&
          (!context?.bindingGeneration || item.bindingGeneration === context.bindingGeneration),
      )
      .toSorted(
        (left, right) =>
          right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id),
      )[0]
    if (rebuildOperation && !['completed', 'superseded'].includes(rebuildOperation.stage)) {
      targets.push({ sessionId: view.sessionId, agentId, context, run, rebuildOperation })
    } else if (context) {
      if (
        context.continuationState === 'recovery_required' ||
        context.continuationState === 'rebuilding' ||
        context.continuationState === 'checking' ||
        (run &&
          ['failed', 'interrupted'].includes(run.status) &&
          (context.continuationState === 'responding' ||
            context.continuationState === 'waiting_user'))
      )
        targets.push({ sessionId: view.sessionId, agentId, context, run })
    } else if (
      run &&
      ['failed', 'interrupted'].includes(run.status) &&
      (run.dispatchPhase === 'possibly_sent' || run.dispatchPhase === 'accepted')
    ) {
      targets.push({ sessionId: view.sessionId, agentId, run })
    }
  }
  return targets
}

// Startup inputs need not belong to an established native binding. Cards and their
// in-memory drafts use the same projection; legacy contexts only fill absent fields.
export function nativeInputRequests(
  view: ConversationViewProjection | undefined,
): NonNullable<ConversationSnapshot['pendingNativeInteractions']> {
  return (
    view?.pendingNativeInteractions ??
    view?.nativeContexts.flatMap((context) =>
      (context.permissionRequests ?? []).map((request) => {
        const item: NonNullable<ConversationSnapshot['pendingNativeInteractions']>[number] = {
          agentId: context.agentId,
          bindingGeneration: context.bindingGeneration ?? 1,
          executorId: context.executorId,
          request,
        }
        if (context.roleId) item.roleId = context.roleId
        return item
      }),
    ) ??
    []
  )
}

function artifactRun(run: ConversationSnapshot['runs'][number]): boolean {
  return Boolean(
    (run.workspaceChanges?.fileCount &&
      (run.workspaceChanges.finalizedAt || run.dispatchPhase === 'ended')) ||
    (run.dispatchPhase === 'ended' && run.workspaceRecordingUnavailableReason) ||
    run.controlDisposition === 'abandoned',
  )
}

// Artifact and Message residency share this one window. Eviction never deletes durable history.
function boundRunArtifacts(
  window: ConversationWindow,
  direction: 'older' | 'latest',
): ConversationWindow {
  let messages = [...window.view.messages]
  const allRuns = window.view.runs
  const runsById = new Map(allRuns.map((run) => [run.id, run]))
  const turnRootUserId = (message: ConversationMessage): string =>
    (message.runId ? runsById.get(message.runId)?.userMessageId : undefined) ??
    message.replyToMessageId ??
    message.id
  const opened = window.artifactHistory
  const protectedUserId = opened?.userMessageId
  let trimmed = false
  let runs = allRuns
  let groups = window.runArtifacts ?? []
  for (;;) {
    const users = new Set(messages.map(turnRootUserId))
    groups = (window.runArtifacts ?? []).filter((group) => users.has(group.userMessageId))
    const retainedIds = new Set([
      ...messages.flatMap((message) => (message.runId ? [message.runId] : [])),
      ...groups.map((group) => group.latestRunId),
      ...(opened?.runIds ?? []),
      ...(window.latestRun ? [window.latestRun.id] : []),
      ...collectLiveRetainedRunIds(allRuns, window.view.delegations),
    ])
    runs = allRuns.filter((run) => retainedIds.has(run.id))
    const artifacts = runs.filter(artifactRun)
    if (
      artifacts.length <= MAX_ARTIFACT_RUNS &&
      groups.length <= MAX_ARTIFACT_GROUPS &&
      textEncoder.encode(JSON.stringify({ artifacts, groups, opened })).byteLength <=
        MAX_ARTIFACT_BYTES
    )
      break
    const sourceMessage = window.sourceMessageId
      ? messages.find((other) => other.id === window.sourceMessageId)
      : undefined
    const sourceRootUserId = sourceMessage ? turnRootUserId(sourceMessage) : undefined
    const ordered = direction === 'older' ? messages.toReversed() : messages
    const remove = ordered.find((message) => {
      const rootId = turnRootUserId(message)
      return (
        message.id !== window.sourceMessageId &&
        rootId !== protectedUserId &&
        rootId !== sourceRootUserId
      )
    })
    if (!remove) {
      throw new Error(
        'Saved change history exceeds its reading limit. Close earlier records and try again.',
      )
    }
    const userId = turnRootUserId(remove)
    messages = messages.filter((message) => turnRootUserId(message) !== userId)
    trimmed = true
  }
  const ids = new Set(messages.map((message) => message.id))
  const finalRetainedRunIds = new Set(runs.map((run) => run.id))
  const liveOrRetainedDelegations = window.view.delegations
    ? mergeResidentDelegations(
        window.view.delegations.filter((item) => !isSettledHistoricalDelegation(item)),
        [window.view.delegations],
        finalRetainedRunIds,
      )
    : undefined
  const activeProtectedKeys = collectActiveProtectedSegmentKeys(runs, window.latestRun)
  const prunedActivities = pruneResidentActivityState({
    activities: window.view.activities,
    activityMeta: window.activityMeta,
    activityBodyResync: window.activityBodyResync,
    activitySegments: window.activitySegments,
    retainedRunIds: finalRetainedRunIds,
    protectedSegmentKeys: activeProtectedKeys,
  })
  return {
    ...window,
    view: {
      ...window.view,
      messages,
      runs,
      activities: prunedActivities.activities,
      delegations: liveOrRetainedDelegations,
      terminalPreStartDelegations: mergeTerminalPreStartDelegations(
        window.view.terminalPreStartDelegations,
        undefined,
        finalRetainedRunIds,
        ids,
      ),
    },
    activitySegments: prunedActivities.activitySegments,
    activityMeta: prunedActivities.activityMeta,
    activityBodyResync: prunedActivities.activityBodyResync,
    runArtifacts: groups,
    artifactHistory:
      opened &&
      groups.some(
        (group) =>
          group.userMessageId === opened.userMessageId &&
          group.agentId === opened.agentId &&
          (group.roleId ?? LEAD_ROLE_ID) === (opened.roleId ?? LEAD_ROLE_ID),
      )
        ? opened
        : undefined,
    messageMeta: Object.fromEntries(
      Object.entries(window.messageMeta).filter(([id]) => ids.has(id)),
    ),
    sentCommentsByMessage: Object.fromEntries(
      Object.entries(window.sentCommentsByMessage).filter(([id]) => ids.has(id)),
    ),
    loadedCommentMessageIds: Object.fromEntries(
      Object.entries(window.loadedCommentMessageIds).filter(([id]) => ids.has(id)),
    ),
    hasOlder: window.hasOlder || (trimmed && direction === 'latest'),
    hasNewer: window.hasNewer || (trimmed && direction === 'older'),
  }
}

export function mergeRunArtifactPage(
  current: ConversationWindow,
  page: Extract<ConversationPage, { scope: 'run-artifacts' }>,
): ConversationWindow {
  if (
    current.view.sessionId !== page.sessionId ||
    current.view.observation.incarnation !== page.observation.incarnation
  )
    throw new Error('Saved change history changed. Open it again.')
  const resident = current.view.messages.some(
    (message) => (message.replyToMessageId ?? message.id) === page.userMessageId,
  )
  if (!resident) return current
  const runs = new Map(closeRunArtifacts(current).view.runs.map((run) => [run.id, run]))
  for (const run of page.runs) {
    const existing = current.view.runs.find((item) => item.id === run.id)
    runs.set(run.id, existing && existing.updatedAt > run.updatedAt ? existing : run)
  }
  const targetRoleId = page.roleId ?? LEAD_ROLE_ID
  const groups = (current.runArtifacts ?? []).filter(
    (group) =>
      group.userMessageId !== page.userMessageId ||
      group.agentId !== page.agentId ||
      (group.roleId ?? LEAD_ROLE_ID) !== targetRoleId,
  )
  const existingGroup = current.runArtifacts?.find(
    (group) =>
      group.userMessageId === page.userMessageId &&
      group.agentId === page.agentId &&
      (group.roleId ?? LEAD_ROLE_ID) === targetRoleId,
  )
  if (existingGroup && current.view.observation.sequence > page.observation.sequence)
    groups.push({
      ...existingGroup,
      totalCount: Math.max(existingGroup.totalCount, page.totalCount),
    })
  else if (page.latestRunId)
    groups.push({
      userMessageId: page.userMessageId,
      agentId: page.agentId,
      ...(page.roleId ? { roleId: page.roleId } : {}),
      totalCount: page.totalCount,
      latestRunId: page.latestRunId,
    })
  return boundRunArtifacts(
    {
      ...current,
      view: { ...current.view, runs: [...runs.values()] },
      runArtifacts: groups,
      artifactHistory: {
        userMessageId: page.userMessageId,
        agentId: page.agentId,
        ...(page.roleId ? { roleId: page.roleId } : {}),
        runIds: page.runs.map((run) => run.id),
        nextBefore: page.nextBefore,
      },
    },
    'latest',
  )
}

export function closeRunArtifacts(current: ConversationWindow): ConversationWindow {
  const ids = new Set(current.artifactHistory?.runIds ?? [])
  const latestIds = new Set((current.runArtifacts ?? []).map((group) => group.latestRunId))
  const messageIds = new Set(
    current.view.messages.flatMap((message) => (message.runId ? [message.runId] : [])),
  )
  const liveRunIds = collectLiveRetainedRunIds(current.view.runs, current.view.delegations)
  return {
    ...current,
    artifactHistory: undefined,
    view: {
      ...current.view,
      runs: current.view.runs.filter(
        (run) =>
          !ids.has(run.id) ||
          latestIds.has(run.id) ||
          messageIds.has(run.id) ||
          liveRunIds.has(run.id) ||
          current.latestRun?.id === run.id,
      ),
    },
  }
}

function boundedTextDescriptor(
  text: string,
): { bodyBytes: number; preview: string; previewChars: number } | undefined {
  const bodyBytes = textEncoder.encode(text).byteLength
  if (bodyBytes <= CONVERSATION_MARKDOWN_BYTES) return undefined
  let preview = ''
  let previewChars = 0
  for (const character of text) {
    if (previewChars === 2_048) break
    preview += character
    previewChars += 1
  }
  return { bodyBytes, preview, previewChars }
}

function pageMessage(message: ConversationPageMessage): ConversationSnapshot['messages'][number] {
  return message.kind === 'complete' ? message.message : { ...message.message, content: '' }
}

function pageMeta(page: MessagePage): ConversationWindow['messageMeta'] {
  return Object.fromEntries(
    page.messages.map((item) => [item.message.id, projectPageMessageMeta(item)]),
  )
}

function projectPageMessageMeta(
  item: ConversationPageMessage,
): ConversationWindow['messageMeta'][string] {
  return {
    ...(item.workLogSummary ? { workLogSummary: item.workLogSummary } : {}),
    hasComments: item.hasComments,
    ...(item.kind === 'oversized' ? { oversized: item } : {}),
  }
}

function uniqueRuns(page: MessagePage): ConversationSnapshot['runs'] {
  const runs = new Map(page.runs.map((run) => [run.id, run]))
  if (page.header.latestRun) runs.set(page.header.latestRun.id, page.header.latestRun)
  return [...runs.values()]
}

// Reply versions remain durable; only one occupies a logical answer slot.
// An exact Comment source wins until navigation leaves that source.
function sameReplySlot(
  left: Pick<
    ConversationViewProjection['messages'][number],
    'replyToMessageId' | 'agentId' | 'runId' | 'roleId' | 'delegationId' | 'state'
  >,
  right: Pick<
    ConversationViewProjection['messages'][number],
    'replyToMessageId' | 'agentId' | 'runId' | 'roleId' | 'delegationId' | 'state'
  >,
): boolean {
  if (left.delegationId || right.delegationId) {
    return Boolean(left.runId && right.runId && left.runId === right.runId)
  }
  if (
    left.runId &&
    right.runId &&
    left.runId !== right.runId &&
    (left.state === 'complete' || right.state === 'complete')
  ) {
    return false
  }
  return Boolean(
    left.replyToMessageId &&
    left.replyToMessageId === right.replyToMessageId &&
    left.agentId &&
    left.agentId === right.agentId &&
    (left.roleId ?? LEAD_ROLE_ID) === (right.roleId ?? LEAD_ROLE_ID),
  )
}

function installReply(
  messages: Map<string, ConversationViewProjection['messages'][number]>,
  message: ConversationViewProjection['messages'][number],
  sourceMessageId?: string,
): boolean {
  if (message.replyToMessageId) {
    for (const [id, existing] of messages) {
      if (id === message.id || !sameReplySlot(existing, message)) continue
      if (id === sourceMessageId) return false
      messages.delete(id)
    }
  }
  messages.set(message.id, message)
  return true
}

export function windowFromPage(page: MessagePage): ConversationWindow {
  const initialRuns = uniqueRuns(page)
  const initialRunIds = new Set(initialRuns.map((run) => run.id))
  const initialFanoutBatches = mergeFanoutBatches(
    undefined,
    page.fanoutBatches,
    page.header.fanoutBatch,
  )
  const initialTerminalPreStart = mergeTerminalPreStartDelegations(
    undefined,
    page.terminalPreStartDelegations,
  )
  return boundRunArtifacts(
    {
      view: {
        observation: page.observation,
        sessionId: page.sessionId,
        session: page.header.session,
        messages: page.messages.map(pageMessage),
        draftComments: [],
        commentsRevision: page.header.commentsRevision,
        activities: [],
        runs: initialRuns,
        nativeContexts: page.header.nativeContexts ?? [],
        pendingNativeInteractions: page.header.pendingNativeInteractions,
        rebuildOperations: page.header.rebuildOperations ?? [],
        delegations: mergeResidentDelegations(page.header.delegations, [], initialRunIds, {
          authoritativePageDelegations: page.pageDelegations,
          activeRuns: initialRuns,
          allRuns: initialRuns,
          terminalPreStartDelegations: initialTerminalPreStart,
          fanoutBatches: initialFanoutBatches,
          isAuthoritativeLiveSet: true,
        }),
        fanoutBatches: initialFanoutBatches,
        terminalPreStartDelegations: initialTerminalPreStart,
        sessionControlActions: page.sessionControlActions
          ? mergeSessionControlActions(undefined, page.sessionControlActions)
          : undefined,
        forkOperation: page.header.forkOperation,
        forkBlocked: page.header.forkBlocked,
        rebuildInputRecovery: page.header.rebuildInputRecovery,
        sessionIssues: page.header.sessionIssues,
        queue: page.header.queue,
        loopBreaker: page.header.loopBreaker,
      },
      messageMeta: pageMeta(page),
      activityMeta: {},
      activityBodyResync: {},
      activitySegments: {},
      activitySegmentClock: 0,
      sentCommentsByMessage: {},
      loadedCommentMessageIds: {},
      hasOlder: page.hasOlder,
      hasNewer: page.hasNewer,
      sourceMessageId: page.sourceMessageId,
      latestRun: page.header.latestRun,
      latestCompleteAssistantSequence: page.header.latestCompleteAssistantSequence,
      runArtifacts: page.runArtifacts,
    },
    'latest',
  )
}

export function mergeMessagePage(
  current: ConversationWindow,
  page: MessagePage,
  direction: 'older' | 'around',
): ConversationWindow {
  if (current.view.sessionId !== page.sessionId) return current
  const sameIncarnation = current.view.observation.incarnation === page.observation.incarnation
  if (!sameIncarnation && direction !== 'around') return current
  const keepCurrentValues =
    sameIncarnation && current.view.observation.sequence > page.observation.sequence
  const replacing = direction === 'around'
  const sourceMessageId = replacing ? page.sourceMessageId : current.sourceMessageId
  const exitSrc =
    replacing && current.sourceMessageId !== page.sourceMessageId ? current.sourceMessageId : ''
  const isNewerLive = (id: string): boolean =>
    keepCurrentValues &&
    id !== exitSrc &&
    (current.messageMeta[id]?.introducedAt ?? 0) > page.observation.sequence
  const currentMessages = new Map(current.view.messages.map((message) => [message.id, message]))
  const messages = new Map(replacing ? [] : currentMessages)
  const meta: ConversationWindow['messageMeta'] = replacing ? {} : { ...current.messageMeta }
  for (const item of page.messages) {
    const id = item.message.id
    if (
      item.message.replyToMessageId &&
      id !== page.sourceMessageId &&
      current.view.messages.some(
        (m) => m.id !== id && isNewerLive(m.id) && sameReplySlot(m, item.message),
      )
    )
      continue
    const existing = sameIncarnation ? currentMessages.get(id) : undefined
    // Observation fences metadata; body revisions fence text. A later terminal
    // metadata event must not certify a body missed by invalidate/advance.
    const keepBody =
      existing &&
      (existing.contentRevision > item.message.contentRevision ||
        (keepCurrentValues &&
          !current.messageMeta[id]?.bodyResync &&
          existing.contentRevision === item.message.contentRevision))
    const body = keepBody ? existing : pageMessage(item)
    if (
      !installReply(
        messages,
        keepCurrentValues && existing
          ? {
              ...existing,
              content: body.content,
              contentRevision: Math.max(existing.contentRevision, body.contentRevision),
            }
          : body,
        sourceMessageId,
      )
    )
      continue
    meta[id] = keepBody ? current.messageMeta[id]! : projectPageMessageMeta(item)
    if (keepCurrentValues && current.messageMeta[id]) {
      meta[id] = {
        ...meta[id],
        workLogSummary: current.messageMeta[id].workLogSummary ?? meta[id].workLogSummary,
        hasComments: current.messageMeta[id].hasComments,
      }
      if (meta[id].oversized)
        meta[id].oversized = { ...meta[id].oversized, message: messages.get(id)! }
      if (
        current.messageMeta[id].bodyResync &&
        page.observation.sequence < (current.bodyResyncObservation ?? 0)
      )
        meta[id].bodyResync = true
    }
  }
  if (replacing && keepCurrentValues) {
    const maxSeq = page.messages.reduce((m, e) => Math.max(m, e.message.sequence), -1)
    const runs = page.hasNewer ? new Set(page.messages.map((e) => e.message.runId)) : undefined
    for (const [id, m] of currentMessages) {
      if (messages.has(id) || !isNewerLive(id)) continue
      const inPage = !runs || m.sequence <= maxSeq || messages.has(m.replyToMessageId ?? '')
      if (!inPage && !(m.runId && runs?.has(m.runId))) continue
      messages.set(id, m)
      meta[id] = current.messageMeta[id]!
    }
  }
  const ordered = [...messages.values()].toSorted(compareConversationMessages)
  const bounded = boundTranscriptMessages(ordered, direction === 'older' ? 'older' : 'latest')
  const retained = bounded.messages
  const retainedIds = new Set(retained.map((message) => message.id))
  const runPool = new Map<string, AgentRun>()
  for (const run of current.view.runs) runPool.set(run.id, run)
  for (const run of page.runs) runPool.set(run.id, run)
  const retainedUsers = new Set(
    retained.flatMap((message) => {
      const ids = [message.replyToMessageId ?? message.id]
      const runUserId = message.runId ? runPool.get(message.runId)?.userMessageId : undefined
      if (runUserId) ids.push(runUserId)
      return ids
    }),
  )
  const artifactGroups = new Map(
    (sameIncarnation ? (current.runArtifacts ?? []) : []).map((group) => [
      `${group.userMessageId}:${group.roleId ?? LEAD_ROLE_ID}:${group.agentId}`,
      group,
    ]),
  )
  for (const group of page.runArtifacts ?? []) {
    const key = `${group.userMessageId}:${group.roleId ?? LEAD_ROLE_ID}:${group.agentId}`
    if (!keepCurrentValues || !artifactGroups.has(key)) artifactGroups.set(key, group)
  }
  const runArtifacts = [...artifactGroups.values()].filter((group) =>
    retainedUsers.has(group.userMessageId),
  )
  const artifactHistory =
    sameIncarnation &&
    current.artifactHistory &&
    retainedUsers.has(current.artifactHistory.userMessageId)
      ? current.artifactHistory
      : undefined
  const runIds = new Set(retained.flatMap((message) => (message.runId ? [message.runId] : [])))
  for (const group of runArtifacts) runIds.add(group.latestRunId)
  for (const id of artifactHistory?.runIds ?? []) runIds.add(id)
  const latestRun = keepCurrentValues
    ? current.latestRun
    : (page.header.latestRun ?? (sameIncarnation ? current.latestRun : undefined))
  if (latestRun) runIds.add(latestRun.id)
  const effectiveLiveDelegations = keepCurrentValues
    ? current.view.delegations
    : (page.header.delegations ?? current.view.delegations)
  const runs = new Map((replacing ? page.runs : current.view.runs).map((run) => [run.id, run]))
  for (const run of page.runs) {
    if (!keepCurrentValues || !runs.has(run.id)) runs.set(run.id, run)
  }
  const liveCandidateRuns = [
    ...(latestRun ? [latestRun] : []),
    ...runs.values(),
    ...(keepCurrentValues || !replacing ? current.view.runs : []),
  ]
  for (const id of collectLiveRetainedRunIds(liveCandidateRuns, effectiveLiveDelegations)) {
    runIds.add(id)
  }
  if (keepCurrentValues && replacing) {
    for (const run of current.view.runs) if (runIds.has(run.id)) runs.set(run.id, run)
  }
  if (artifactHistory) {
    const ids = new Set(artifactHistory.runIds)
    for (const run of current.view.runs) if (ids.has(run.id)) runs.set(run.id, run)
  }
  if (latestRun) runs.set(latestRun.id, latestRun)
  for (const id of Object.keys(meta)) if (!retainedIds.has(id)) delete meta[id]
  const commentsRevision = keepCurrentValues
    ? current.view.commentsRevision
    : page.header.commentsRevision
  const draftComments =
    sameIncarnation && commentsRevision === current.view.commentsRevision
      ? current.view.draftComments
      : []
  // Message-page replacement is not Work log replacement. Keep the bounded
  // resident steps for retained Runs until their own page arrives, but never
  // carry a projection across a Utility incarnation.
  const activities = sameIncarnation
    ? current.view.activities
        .filter((activity) => runIds.has(activity.runId))
        .map((activity) => {
          if (activity.status !== 'running') return activity
          const run = runs.get(activity.runId)
          if (run?.status === 'completed')
            return Object.assign({}, activity, { status: 'completed' as const })
          if (run?.status === 'interrupted' && run.failureKind === 'user_stopped')
            return Object.assign({}, activity, { status: 'interrupted' as const })
          if (run?.status === 'failed' || run?.status === 'interrupted')
            return Object.assign({}, activity, { status: 'failed' as const })
          return activity
        })
    : []
  const activitiesById = new Map(activities.map((activity) => [activity.id, activity]))
  const trimmed = bounded.trimmed
  const pageRuns = [...runs.values()].filter((run) => runIds.has(run.id))
  const nextPageFanoutBatches = mergeFanoutBatches(
    sameIncarnation ? current.view.fanoutBatches : undefined,
    page.fanoutBatches,
    keepCurrentValues ? undefined : page.header.fanoutBatch,
    runIds,
    retainedIds,
    keepCurrentValues,
  )
  const nextPageTerminalPreStart = mergeTerminalPreStartDelegations(
    sameIncarnation ? current.view.terminalPreStartDelegations : undefined,
    page.terminalPreStartDelegations,
    runIds,
    retainedIds,
  )
  return boundRunArtifacts(
    {
      bodyResyncObservation: sameIncarnation ? current.bodyResyncObservation : undefined,
      view: {
        observation: keepCurrentValues ? current.view.observation : page.observation,
        sessionId: page.sessionId,
        session: keepCurrentValues ? current.view.session : page.header.session,
        messages: retained,
        draftComments,
        activities,
        runs: pageRuns,
        nativeContexts: keepCurrentValues
          ? current.view.nativeContexts
          : (page.header.nativeContexts ?? current.view.nativeContexts),
        pendingNativeInteractions: keepCurrentValues
          ? current.view.pendingNativeInteractions
          : (page.header.pendingNativeInteractions ?? current.view.pendingNativeInteractions),
        forkOperation: keepCurrentValues
          ? current.view.forkOperation
          : (page.header.forkOperation ?? current.view.forkOperation),
        forkBlocked: keepCurrentValues
          ? current.view.forkBlocked
          : (page.header.forkBlocked ?? current.view.forkBlocked),
        rebuildOperations: keepCurrentValues
          ? current.view.rebuildOperations
          : (page.header.rebuildOperations ?? current.view.rebuildOperations),
        delegations: mergeResidentDelegations(
          keepCurrentValues
            ? current.view.delegations
            : (page.header.delegations ?? current.view.delegations),
          keepCurrentValues
            ? [page.pageDelegations]
            : [sameIncarnation ? current.view.delegations : undefined],
          runIds,
          {
            ...(keepCurrentValues ? {} : { authoritativePageDelegations: page.pageDelegations }),
            activeRuns: pageRuns,
            allRuns: pageRuns,
            terminalPreStartDelegations: nextPageTerminalPreStart,
            fanoutBatches: nextPageFanoutBatches,
            isAuthoritativeLiveSet: !keepCurrentValues && page.header.delegations !== undefined,
            isOlderPageMerge: keepCurrentValues,
          },
        ),
        fanoutBatches: nextPageFanoutBatches,
        terminalPreStartDelegations: nextPageTerminalPreStart,
        sessionControlActions: mergeSessionControlActions(
          sameIncarnation ? current.view.sessionControlActions : undefined,
          page.sessionControlActions,
        ),
        rebuildInputRecovery:
          keepCurrentValues || page.header.rebuildInputRecovery === undefined
            ? current.view.rebuildInputRecovery
            : page.header.rebuildInputRecovery,
        sessionIssues: keepCurrentValues
          ? current.view.sessionIssues
          : (page.header.sessionIssues ?? current.view.sessionIssues),
        queue: keepCurrentValues ? current.view.queue : page.header.queue,
        loopBreaker: keepCurrentValues ? current.view.loopBreaker : page.header.loopBreaker,
        collaborationRevision: sameIncarnation ? current.view.collaborationRevision : undefined,
        commentsRevision,
      },
      messageMeta: meta,
      activityMeta: Object.fromEntries(
        Object.entries(current.activityMeta)
          .filter(([id]) => activitiesById.has(id))
          .map(([id, descriptor]) => [
            id,
            {
              ...descriptor,
              activity: { ...descriptor.activity, status: activitiesById.get(id)!.status },
            },
          ]),
      ),
      activityBodyResync: Object.fromEntries(
        Object.entries(current.activityBodyResync).filter(([id]) => activitiesById.has(id)),
      ),
      sentCommentsByMessage: replacing
        ? {}
        : Object.fromEntries(
            Object.entries(current.sentCommentsByMessage).filter(([id]) => retainedIds.has(id)),
          ),
      loadedCommentMessageIds: replacing
        ? {}
        : Object.fromEntries(
            Object.entries(current.loadedCommentMessageIds).filter(([id]) => retainedIds.has(id)),
          ),
      hasOlder: page.hasOlder,
      // An older page reports messages after its own end, including rows already
      // resident here. Only replacement or trimming can move this window's end.
      hasNewer: replacing ? page.hasNewer || trimmed : current.hasNewer || trimmed,
      sourceMessageId:
        sourceMessageId && retainedIds.has(sourceMessageId) ? sourceMessageId : undefined,
      latestRun,
      activitySegments: sameIncarnation
        ? Object.fromEntries(
            Object.entries(current.activitySegments).filter(([, seg]) => runIds.has(seg.runId)),
          )
        : {},
      activitySegmentClock: sameIncarnation ? current.activitySegmentClock : 0,
      latestCompleteAssistantSequence: keepCurrentValues
        ? current.latestCompleteAssistantSequence
        : page.header.latestCompleteAssistantSequence,
      runArtifacts,
      artifactHistory,
    },
    direction === 'older' ? 'older' : 'latest',
  )
}

export function mergeActivityPage(
  current: ConversationWindow,
  page: ActivityPage,
): ConversationWindow | undefined {
  if (current.view.sessionId !== page.sessionId) return undefined
  if (current.view.observation.incarnation !== page.observation.incarnation) return undefined
  if (!current.view.runs.some((run) => run.id === page.runId)) return undefined
  const targetOrdinal = page.segmentOrdinal
  const keepMetadata = current.view.observation.sequence > page.observation.sequence
  const existingActivities = new Map(
    current.view.activities.map((activity) => [activity.id, activity]),
  )
  const activityMeta: ConversationWindow['activityMeta'] = { ...current.activityMeta }
  const activityBodyResync: ConversationWindow['activityBodyResync'] = {
    ...current.activityBodyResync,
  }
  const nextSegments: Record<string, ResidentActivitySegment> = { ...current.activitySegments }
  let clock = current.activitySegmentClock

  const matchesTarget = (
    activity: Pick<ConversationSnapshot['activities'][number], 'runId' | 'segmentOrdinal'>,
  ): boolean =>
    activity.runId === page.runId &&
    (targetOrdinal === undefined || (activity.segmentOrdinal ?? 0) === targetOrdinal)

  const pageActivities = page.activities.map((item) => {
    const existing = existingActivities.get(item.activity.id)
    const keepBody =
      existing &&
      (existing.detailRevision > item.activity.detailRevision ||
        (keepMetadata &&
          !current.activityBodyResync[existing.id] &&
          existing.detailRevision === item.activity.detailRevision))
    const body = keepBody
      ? existing
      : item.kind === 'complete'
        ? item.activity
        : { ...item.activity, detail: item.preview }
    const descriptor = keepBody
      ? current.activityMeta[item.activity.id]
      : item.kind === 'oversized'
        ? item
        : undefined
    const activity =
      keepMetadata && existing
        ? {
            ...existing,
            segmentOrdinal: Math.max(
              existing.segmentOrdinal ?? 0,
              item.activity.segmentOrdinal ?? 0,
            ),
            detail: body.detail,
            detailRevision: Math.max(existing.detailRevision, body.detailRevision),
          }
        : body
    if (descriptor) activityMeta[item.activity.id] = { ...descriptor, activity }
    else delete activityMeta[item.activity.id]
    if (
      (keepBody || page.observation.sequence < (current.bodyResyncObservation ?? 0)) &&
      current.activityBodyResync[item.activity.id]
    ) {
      activityBodyResync[item.activity.id] = true
    } else {
      delete activityBodyResync[item.activity.id]
    }
    return activity
  })

  const pageActivityIds = new Set(pageActivities.map((activity) => activity.id))
  const combined: ConversationSnapshot['activities'][number][] = []
  for (const existing of current.view.activities) {
    // Deduplicate across all resident segments so activities migrated forward by pre-text steer
    // never appear twice under both their old and new segmentOrdinal.
    if (pageActivityIds.has(existing.id)) {
      continue
    }
    if (!matchesTarget(existing)) {
      combined.push(existing)
      continue
    }
    if (keepMetadata) {
      combined.push(existing)
    } else {
      delete activityMeta[existing.id]
      delete activityBodyResync[existing.id]
    }
  }
  combined.push(...pageActivities)

  const touchedOrdinals =
    targetOrdinal !== undefined
      ? [targetOrdinal]
      : [
          ...new Set(
            pageActivities.length > 0
              ? pageActivities.map((activity) => activity.segmentOrdinal ?? 0)
              : [0],
          ),
        ]
  for (const ordinal of touchedOrdinals) {
    const key = activitySegmentKey(page.runId, ordinal)
    const prior = nextSegments[key]
    clock += 1
    nextSegments[key] = {
      key,
      runId: page.runId,
      segmentOrdinal: ordinal,
      ...(prior?.manual ? { manual: true as const } : {}),
      truncated: page.truncated,
      observation: page.observation,
      lastUsedAt: clock,
    }
  }

  const activeProtectedKeys = collectActiveProtectedSegmentKeys(
    current.view.runs,
    current.latestRun,
  )
  const pruned = pruneResidentActivityState({
    activities: combined,
    activityMeta,
    activityBodyResync,
    activitySegments: nextSegments,
    retainedRunIds: new Set(current.view.runs.map((run) => run.id)),
    protectedSegmentKeys: activeProtectedKeys,
  })
  return {
    ...current,
    view: { ...current.view, activities: pruned.activities },
    activityMeta: pruned.activityMeta,
    activityBodyResync: pruned.activityBodyResync,
    activitySegments: pruned.activitySegments,
    activitySegmentClock: clock,
  }
}

export function mergeSentComments(
  current: ConversationWindow,
  messageIds: string[],
  comments: AnchoredComment[],
): ConversationWindow {
  const residentIds = new Set(current.view.messages.map((message) => message.id))
  const next = { ...current.sentCommentsByMessage }
  const loaded = { ...current.loadedCommentMessageIds }
  for (const messageId of messageIds) {
    if (!residentIds.has(messageId)) continue
    next[messageId] = []
    loaded[messageId] = true
  }
  for (const comment of comments) {
    const messageId = comment.sentWithMessageId
    if (!messageId || !residentIds.has(messageId) || !loaded[messageId]) continue
    next[messageId]!.push(comment)
  }
  // Completed sources stay in SQLite; this is a three-page disposable view.
  const requestedIds = new Set(messageIds)
  const retained = new Set<string>()
  let bytes = 0
  for (const entry of Object.values(next)
    .flat()
    .toSorted(
      (a, b) =>
        Number(requestedIds.has(b.sentWithMessageId ?? '')) -
          Number(requestedIds.has(a.sentWithMessageId ?? '')) || b.position - a.position,
    )) {
    const size = new TextEncoder().encode(JSON.stringify(entry)).byteLength
    if (retained.size >= CONVERSATION_PAGE_ITEMS * 3 || bytes + size > 48 * 1024 * 3) continue
    retained.add(entry.id)
    bytes += size
  }
  for (const [messageId, entries] of Object.entries(next)) {
    next[messageId] = entries.filter((entry) => retained.has(entry.id))
  }
  return { ...current, sentCommentsByMessage: next, loadedCommentMessageIds: loaded }
}

export function withCommentError(
  current: ConversationWindow,
  message: string | undefined,
): ConversationWindow {
  return { ...current, commentError: message }
}

export function mergeConversationPatch(
  current: ConversationWindow,
  incoming: ConversationPatch,
): ConversationPatchMerge {
  if (current.view.sessionId !== incoming.sessionId) {
    return { window: current, applied: false, resyncMessages: false, resyncActivitySegments: [] }
  }
  const currentObservation = current.view.observation
  if (currentObservation.incarnation !== incoming.observation.incarnation) {
    return {
      window: current,
      applied: false,
      resyncMessages: true,
      resyncActivitySegments: Object.values(current.activitySegments).map((seg) => ({
        runId: seg.runId,
        segmentOrdinal: seg.segmentOrdinal,
      })),
    }
  }
  if (incoming.observation.sequence <= currentObservation.sequence) {
    return { window: current, applied: false, resyncMessages: false, resyncActivitySegments: [] }
  }
  const gap = incoming.observation.sequence > currentObservation.sequence + 1
  // The full Run/header facts are independently authoritative at this newer
  // observation. A missing body Patch requires resync, not a stale "Working"
  // state until that read finishes. Never apply a gap's dependent body edits.
  const patch: ConversationPatch = gap
    ? {
        ...incoming,
        messages: incoming.messages
          .filter((change) => current.messageMeta[change.message.id])
          .map((change) =>
            change.workLogSummary
              ? {
                  message: change.message,
                  mode: 'invalidate' as const,
                  workLogSummary: change.workLogSummary,
                  hasComments: change.hasComments,
                }
              : {
                  message: change.message,
                  mode: 'invalidate' as const,
                  hasComments: change.hasComments,
                },
          ),
        activities: incoming.activities
          .filter((change) =>
            current.view.activities.some((activity) => activity.id === change.activity.id),
          )
          .map((change) => ({ activity: change.activity, mode: 'invalidate' })),
        removedMessageIds: undefined,
        comments: undefined,
        runs: incoming.runs.filter(
          (run) =>
            run.id === incoming.latestRunId ||
            run.id === current.latestRun?.id ||
            (ACTIVE_RUN_STATUSES.has(run.status) && run.controlDisposition !== 'abandoned') ||
            Boolean(
              incoming.delegations?.some(
                (delegation) =>
                  isLiveDelegation(delegation) && delegation.specialistRunId === run.id,
              ),
            ) ||
            current.view.runs.some((known) => known.id === run.id) ||
            current.view.messages.some(
              (message) =>
                message.id === run.userMessageId || message.replyToMessageId === run.userMessageId,
            ),
        ),
        resync: {
          messages: true,
          drafts: true,
          activityRunIds: [
            ...new Set(Object.values(current.activitySegments).map((seg) => seg.runId)),
          ].slice(0, 4),
        },
      }
    : incoming

  let resyncMessages = Boolean(patch.resync?.messages)
  const resyncActivitySegmentMap = new Map<string, { runId: string; segmentOrdinal: number }>()
  const messages = new Map(current.view.messages.map((message) => [message.id, message]))
  const messageMeta = { ...current.messageMeta }
  const initialMessageIds = new Set(messages.keys())
  const latestResident = current.view.messages.at(-1)
  const pinnedSource = current.sourceMessageId ? messages.get(current.sourceMessageId) : undefined
  let deferredAnswer = false
  const invalidReplacements = patch.messages.some((change) => change.mode === 'invalidate')
  for (const id of patch.removedMessageIds ?? []) {
    if (id === current.sourceMessageId || invalidReplacements) continue
    messages.delete(id)
    delete messageMeta[id]
  }
  const invalidateMessage = (change: ConversationPatch['messages'][number]): void => {
    const existing = messages.get(change.message.id)
    if (existing) {
      messages.set(change.message.id, { ...change.message, content: existing.content })
      messageMeta[change.message.id] = {
        ...messageMeta[change.message.id],
        workLogSummary: change.workLogSummary ?? messageMeta[change.message.id]?.workLogSummary,
        hasComments: change.hasComments,
        bodyResync: true,
      }
    }
    resyncMessages = true
  }
  if (patch.resync?.messages) {
    for (const id of messages.keys()) messageMeta[id] = { ...messageMeta[id]!, bodyResync: true }
  }
  for (const change of patch.messages) {
    if (
      pinnedSource?.replyToMessageId &&
      sameReplySlot(change.message, pinnedSource) &&
      change.message.id !== pinnedSource.id
    ) {
      deferredAnswer = true
      continue
    }
    const existing = messages.get(change.message.id)
    const oversized = current.messageMeta[change.message.id]?.oversized
    const resolvedWorkLogSummary =
      change.workLogSummary ??
      (change.mode === 'append' || change.mode === 'advance'
        ? current.messageMeta[change.message.id]?.workLogSummary
        : undefined)
    if (change.mode === 'invalidate') {
      invalidateMessage(change)
      continue
    }
    const afterWindow =
      latestResident !== undefined &&
      compareConversationMessages(change.message, latestResident) > 0
    if (!existing && current.hasNewer && (change.mode === 'replace' || afterWindow)) continue
    if (change.mode === 'advance') {
      if (
        !existing ||
        existing.contentRevision !== change.previousRevision ||
        !oversized ||
        messageMeta[change.message.id]?.bodyResync
      ) {
        invalidateMessage(change)
        continue
      }
      messages.set(change.message.id, { ...change.message, content: existing.content })
      messageMeta[change.message.id] = {
        ...(resolvedWorkLogSummary ? { workLogSummary: resolvedWorkLogSummary } : {}),
        hasComments: change.hasComments,
        oversized: {
          ...oversized,
          message: change.message,
          ...(change.contentBytes ? { contentBytes: change.contentBytes } : {}),
        },
      }
      continue
    }
    if (change.mode === 'append') {
      if (
        !existing ||
        existing.contentRevision !== change.previousRevision ||
        messageMeta[change.message.id]?.bodyResync
      ) {
        invalidateMessage(change)
        continue
      }
      if (oversized) {
        messages.set(change.message.id, { ...change.message, content: existing.content })
        messageMeta[change.message.id] = {
          ...(resolvedWorkLogSummary ? { workLogSummary: resolvedWorkLogSummary } : {}),
          hasComments: change.hasComments,
          oversized: {
            ...oversized,
            message: change.message,
            ...(change.contentBytes ? { contentBytes: change.contentBytes } : {}),
          },
        }
        continue
      } else {
        const nextContent = `${existing.content}${change.text ?? ''}`
        messages.set(change.message.id, {
          ...change.message,
          content: nextContent,
        })
        const oversizedText = boundedTextDescriptor(nextContent)
        if (oversizedText) {
          messageMeta[change.message.id] = {
            ...(resolvedWorkLogSummary ? { workLogSummary: resolvedWorkLogSummary } : {}),
            hasComments: change.hasComments,
            oversized: {
              kind: 'oversized',
              message: change.message,
              contentBytes: oversizedText.bodyBytes,
              preview: oversizedText.preview,
              previewChars: oversizedText.previewChars,
              ...(resolvedWorkLogSummary ? { workLogSummary: resolvedWorkLogSummary } : {}),
              hasComments: change.hasComments,
            },
          }
          messages.set(change.message.id, { ...change.message, content: '' })
          continue
        }
      }
    } else if (change.mode === 'replace') {
      if (
        !installReply(
          messages,
          { ...change.message, content: existing?.content ?? '' },
          current.sourceMessageId,
        )
      ) {
        deferredAnswer = true
        continue
      }
      const replacement = change.text ?? ''
      const oversizedText = boundedTextDescriptor(replacement)
      if (oversizedText) {
        messages.set(change.message.id, { ...change.message, content: '' })
        messageMeta[change.message.id] = {
          ...(resolvedWorkLogSummary ? { workLogSummary: resolvedWorkLogSummary } : {}),
          hasComments: change.hasComments,
          oversized: {
            kind: 'oversized',
            message: change.message,
            contentBytes: oversizedText.bodyBytes,
            preview: oversizedText.preview,
            previewChars: oversizedText.previewChars,
            ...(resolvedWorkLogSummary ? { workLogSummary: resolvedWorkLogSummary } : {}),
            hasComments: change.hasComments,
          },
        }
      } else {
        messages.set(change.message.id, { ...change.message, content: replacement })
        messageMeta[change.message.id] = {
          ...(resolvedWorkLogSummary ? { workLogSummary: resolvedWorkLogSummary } : {}),
          hasComments: change.hasComments,
        }
      }
      continue
    } else if (existing) {
      messages.set(change.message.id, { ...change.message, content: existing.content })
      if (
        messageMeta[change.message.id]?.bodyResync ||
        existing.contentRevision !== change.message.contentRevision
      ) {
        invalidateMessage(change)
        continue
      }
    } else {
      resyncMessages = true
      continue
    }
    messageMeta[change.message.id] = {
      ...(resolvedWorkLogSummary ? { workLogSummary: resolvedWorkLogSummary } : {}),
      hasComments: change.hasComments,
      ...(oversized ? { oversized: { ...oversized, message: change.message } } : {}),
    }
  }
  for (const id of messages.keys()) {
    const introducedAt =
      current.messageMeta[id]?.introducedAt ??
      (!initialMessageIds.has(id) ? patch.observation.sequence : undefined)
    if (introducedAt !== undefined && messageMeta[id])
      messageMeta[id] = { ...messageMeta[id], introducedAt }
  }
  const orderedMessages = [...messages.values()].toSorted(compareConversationMessages)
  const bounded = boundTranscriptMessages(orderedMessages, 'latest')
  const retainedMessages = bounded.messages
  const retainedMessageIds = new Set(retainedMessages.map((message) => message.id))
  for (const id of Object.keys(messageMeta)) {
    if (!retainedMessageIds.has(id)) delete messageMeta[id]
  }

  const runs = new Map(current.view.runs.map((run) => [run.id, run]))
  for (const run of patch.runs) {
    const existingRun = runs.get(run.id)
    if (existingRun?.steerSummary?.settled && run.steerSummary?.settled === false)
      resyncMessages = true
    const preservedWorkspaceChanges =
      patch.resync?.messages && run.workspaceChanges === undefined && existingRun?.workspaceChanges
        ? existingRun.workspaceChanges
        : undefined
    const preservedProgressSteps =
      patch.resync?.progressStepsOmitted &&
      run.progressSteps === undefined &&
      existingRun?.progressSteps
        ? existingRun.progressSteps
        : undefined
    runs.set(
      run.id,
      preservedWorkspaceChanges || preservedProgressSteps
        ? {
            ...run,
            ...(preservedWorkspaceChanges ? { workspaceChanges: preservedWorkspaceChanges } : {}),
            ...(preservedProgressSteps ? { progressSteps: preservedProgressSteps } : {}),
          }
        : run,
    )
  }
  const artifactGroups = new Map(
    (current.runArtifacts ?? []).map((group) => [
      `${group.userMessageId}:${group.roleId ?? LEAD_ROLE_ID}:${group.agentId}`,
      group,
    ]),
  )
  for (const run of patch.runs) {
    if (!artifactRun(run)) continue
    const key = `${run.userMessageId}:${run.roleId ?? LEAD_ROLE_ID}:${run.agentId}`
    const previous = artifactGroups.get(key)
    const previousRun = previous ? runs.get(previous.latestRunId) : undefined
    if (
      previousRun &&
      (previousRun.createdAt > run.createdAt ||
        (previousRun.createdAt === run.createdAt && previousRun.id > run.id))
    ) {
      // A late historical result changes the fold count, not the latest card.
      // Read authoritative group metadata instead of repeatedly guessing a count.
      if (!current.view.runs.some((known) => known.id === run.id && artifactRun(known)))
        resyncMessages = true
      continue
    }
    artifactGroups.set(key, {
      userMessageId: run.userMessageId,
      agentId: run.agentId,
      ...(run.roleId ? { roleId: run.roleId } : {}),
      latestRunId: run.id,
      totalCount: previous
        ? previous.totalCount +
          (previous.latestRunId !== run.id &&
          !current.view.runs.some((known) => known.id === run.id && artifactRun(known))
            ? 1
            : 0)
        : 1,
    })
  }
  const latestRun = patch.latestRunId
    ? runs.get(patch.latestRunId)
    : current.latestRun
      ? (runs.get(current.latestRun.id) ?? current.latestRun)
      : undefined
  const activeRuns = [...runs.values()].filter((run) =>
    ['starting', 'running', 'recovering'].includes(run.status),
  )
  const activeLatestRun =
    latestRun && ['starting', 'running', 'recovering'].includes(latestRun.status)
      ? latestRun
      : undefined
  const activities = new Map(current.view.activities.map((activity) => [activity.id, activity]))
  let activityMeta = { ...current.activityMeta }
  let activityBodyResync = { ...current.activityBodyResync }
  const activitySegments: Record<string, ResidentActivitySegment> = { ...current.activitySegments }
  let activitySegmentClock = current.activitySegmentClock
  const activeProtectedKeys = collectActiveProtectedSegmentKeys(activeRuns, activeLatestRun)
  const ensureActiveSegment = (run: ConversationSnapshot['runs'][number]): void => {
    const ordinal = run.steerSummary?.activeSegmentOrdinal ?? 0
    const segKey = activitySegmentKey(run.id, ordinal)
    if (!activitySegments[segKey]) {
      activitySegmentClock += 1
      activitySegments[segKey] = {
        key: segKey,
        runId: run.id,
        segmentOrdinal: ordinal,
        truncated: false,
        observation: patch.observation,
        lastUsedAt: activitySegmentClock,
      }
    }
  }
  if (activeLatestRun) ensureActiveSegment(activeLatestRun)
  for (const run of activeRuns) ensureActiveSegment(run)
  const invalidateActivity = (change: ConversationPatch['activities'][number]): void => {
    const existing = activities.get(change.activity.id)
    if (existing) {
      activities.set(change.activity.id, { ...change.activity, detail: existing.detail })
      activityBodyResync[change.activity.id] = true
    }
    const segOrd = change.activity.segmentOrdinal ?? 0
    resyncActivitySegmentMap.set(activitySegmentKey(change.activity.runId, segOrd), {
      runId: change.activity.runId,
      segmentOrdinal: segOrd,
    })
  }
  for (const activity of activities.values()) {
    if (patch.resync?.activityRunIds.includes(activity.runId))
      activityBodyResync[activity.id] = true
  }
  for (const change of patch.activities) {
    const segOrd = change.activity.segmentOrdinal ?? 0
    const segKey = activitySegmentKey(change.activity.runId, segOrd)
    if (!activitySegments[segKey]) {
      const owningRun = runs.get(change.activity.runId)
      const owningActiveOrdinal = owningRun?.steerSummary?.activeSegmentOrdinal ?? 0
      if (
        owningRun &&
        ['starting', 'running', 'recovering'].includes(owningRun.status) &&
        segOrd === owningActiveOrdinal
      ) {
        activitySegmentClock += 1
        activitySegments[segKey] = {
          key: segKey,
          runId: change.activity.runId,
          segmentOrdinal: segOrd,
          truncated: false,
          observation: patch.observation,
          lastUsedAt: activitySegmentClock,
        }
      } else {
        continue
      }
    }
    const existing = activities.get(change.activity.id)
    const oversized = activityMeta[change.activity.id]
    if (change.mode === 'advance') {
      if (
        !existing ||
        existing.detailRevision !== change.previousRevision ||
        !oversized ||
        activityBodyResync[change.activity.id]
      ) {
        invalidateActivity(change)
        continue
      }
      activities.set(change.activity.id, { ...change.activity, detail: existing.detail })
      activityMeta[change.activity.id] = {
        ...oversized,
        activity: change.activity,
        ...(change.detailBytes ? { detailBytes: change.detailBytes } : {}),
      }
      continue
    }
    if (change.mode === 'invalidate') {
      invalidateActivity(change)
      continue
    }
    if (change.mode === 'append') {
      if (
        !existing ||
        existing.detailRevision !== change.previousRevision ||
        activityBodyResync[change.activity.id]
      ) {
        invalidateActivity(change)
        continue
      }
      if (oversized) {
        activities.set(change.activity.id, { ...change.activity, detail: existing.detail })
        activityMeta[change.activity.id] = {
          ...oversized,
          activity: change.activity,
          ...(change.detailBytes ? { detailBytes: change.detailBytes } : {}),
        }
        continue
      } else {
        const nextDetail = `${existing.detail ?? ''}${change.detail ?? ''}`
        const oversizedText = boundedTextDescriptor(nextDetail)
        if (oversizedText) {
          activities.set(change.activity.id, { ...change.activity, detail: oversizedText.preview })
          activityMeta[change.activity.id] = {
            kind: 'oversized',
            activity: change.activity,
            detailBytes: oversizedText.bodyBytes,
            preview: oversizedText.preview,
            previewChars: oversizedText.previewChars,
          }
          continue
        }
        activities.set(change.activity.id, { ...change.activity, detail: nextDetail })
      }
    } else if (change.mode === 'replace') {
      delete activityBodyResync[change.activity.id]
      const replacement = change.detail ?? ''
      const oversizedText = boundedTextDescriptor(replacement)
      if (oversizedText) {
        activities.set(change.activity.id, { ...change.activity, detail: oversizedText.preview })
        activityMeta[change.activity.id] = {
          kind: 'oversized',
          activity: change.activity,
          detailBytes: oversizedText.bodyBytes,
          preview: oversizedText.preview,
          previewChars: oversizedText.previewChars,
        }
      } else {
        activities.set(change.activity.id, { ...change.activity, detail: replacement })
        delete activityMeta[change.activity.id]
      }
      continue
    } else if (existing) {
      activities.set(change.activity.id, { ...change.activity, detail: existing.detail })
      if (
        activityBodyResync[change.activity.id] ||
        existing.detailRevision !== change.activity.detailRevision
      ) {
        invalidateActivity(change)
        continue
      }
      if (oversized) activityMeta[change.activity.id] = { ...oversized, activity: change.activity }
    } else {
      resyncActivitySegmentMap.set(segKey, {
        runId: change.activity.runId,
        segmentOrdinal: segOrd,
      })
      continue
    }
    if (!oversized) delete activityMeta[change.activity.id]
  }
  for (const state of patch.activityStates) {
    for (const [id, activity] of activities) {
      if (activity.runId === state.runId && activity.status === 'running') {
        activities.set(id, { ...activity, status: state.status })
      }
    }
  }
  const retainedActivitiesPool = [...activities.values()]

  let draftComments = current.view.draftComments
  let commentsRevision = current.view.commentsRevision
  const sentCommentsByMessage = { ...current.sentCommentsByMessage }
  const loadedCommentMessageIds = { ...current.loadedCommentMessageIds }
  if (patch.comments) {
    commentsRevision = patch.comments.revision
    const drafts = new Map(draftComments.map((comment) => [comment.id, comment]))
    for (const id of patch.comments.removedIds) drafts.delete(id)
    for (const comment of patch.comments.upserts) {
      if (comment.status === 'draft') drafts.set(comment.id, comment)
      else drafts.delete(comment.id)
    }
    if (patch.comments.sent) {
      const sent = sentCommentsByMessage[patch.comments.sent.messageId] ?? []
      const sentIds = new Set(sent.map((comment) => comment.id))
      let complete = true
      for (const id of patch.comments.sent.commentIds) {
        const draft = drafts.get(id)
        drafts.delete(id)
        if (!draft) {
          complete = false
          continue
        }
        if (!sentIds.has(id)) {
          sent.push({
            ...draft,
            status: 'sent',
            sentWithMessageId: patch.comments.sent.messageId,
          })
        }
      }
      if (retainedMessageIds.has(patch.comments.sent.messageId)) {
        sentCommentsByMessage[patch.comments.sent.messageId] = sent
        if (complete) loadedCommentMessageIds[patch.comments.sent.messageId] = true
        else delete loadedCommentMessageIds[patch.comments.sent.messageId]
        const meta = messageMeta[patch.comments.sent.messageId]
        if (meta) messageMeta[patch.comments.sent.messageId] = { ...meta, hasComments: true }
      }
    }
    for (const comment of patch.comments.upserts) {
      if (!comment.sentWithMessageId || !retainedMessageIds.has(comment.sentWithMessageId)) continue
      const sent = sentCommentsByMessage[comment.sentWithMessageId] ?? []
      sentCommentsByMessage[comment.sentWithMessageId] = [
        ...sent.filter((item) => item.id !== comment.id),
        comment,
      ].toSorted((a, b) => a.position - b.position)
      loadedCommentMessageIds[comment.sentWithMessageId] = true
    }
    let draftBytes = 0
    draftComments = [...drafts.values()]
      .toSorted((a, b) => b.position - a.position)
      .slice(0, CONVERSATION_PAGE_ITEMS * 3)
      .filter((comment) => {
        const size = new TextEncoder().encode(JSON.stringify(comment)).byteLength
        if (draftBytes + size > 48 * 1024 * 3) return false
        draftBytes += size
        return true
      })
      .toReversed()
  }

  const retainedRunIds = new Set(
    retainedMessages.flatMap((message) => (message.runId ? [message.runId] : [])),
  )
  for (const run of patch.runs) retainedRunIds.add(run.id)
  for (const group of artifactGroups.values()) retainedRunIds.add(group.latestRunId)
  for (const id of current.artifactHistory?.runIds ?? []) retainedRunIds.add(id)
  if (latestRun) retainedRunIds.add(latestRun.id)
  const nextFanoutBatches = mergeFanoutBatches(
    current.view.fanoutBatches,
    undefined,
    patch.fanoutBatch,
  )
  for (const id of collectLiveRetainedRunIds(
    [...runs.values()],
    patch.delegations ?? current.view.delegations,
    nextFanoutBatches,
  )) {
    retainedRunIds.add(id)
  }
  const prunedActivities = pruneResidentActivityState({
    activities: retainedActivitiesPool,
    activityMeta,
    activityBodyResync,
    activitySegments,
    retainedRunIds,
    protectedSegmentKeys: activeProtectedKeys,
  })
  // Derive activity resync targets from the finalized resident segments (including any newly
  // opened post-steer or concurrent fan-out active segments) rather than the stale pre-patch map.
  const resyncRunIdSet = new Set(patch.resync?.activityRunIds ?? [])
  if (gap) {
    if (activeLatestRun) resyncRunIdSet.add(activeLatestRun.id)
    for (const run of activeRuns) resyncRunIdSet.add(run.id)
  }
  for (const seg of Object.values(prunedActivities.activitySegments)) {
    if (resyncRunIdSet.has(seg.runId)) {
      resyncActivitySegmentMap.set(seg.key, {
        runId: seg.runId,
        segmentOrdinal: seg.segmentOrdinal,
      })
    }
  }
  const retainedRuns = [...runs.values()].filter((run) => retainedRunIds.has(run.id))
  const finalFanoutBatches = mergeFanoutBatches(
    current.view.fanoutBatches,
    undefined,
    patch.fanoutBatch,
    retainedRunIds,
    retainedMessageIds,
  )
  const finalTerminalPreStart = mergeTerminalPreStartDelegations(
    current.view.terminalPreStartDelegations,
    patch.terminalPreStartDelegations,
    retainedRunIds,
    retainedMessageIds,
  )
  const shouldReconcileDelegations =
    patch.delegations !== undefined ||
    (current.view.delegations !== undefined &&
      (patch.terminalPreStartDelegations !== undefined ||
        patch.fanoutBatch !== undefined ||
        patch.runs.some((run) => Boolean(run.delegationId))))
  const next: ConversationWindow = {
    ...current,
    bodyResyncObservation: gap ? patch.observation.sequence : current.bodyResyncObservation,
    view: {
      observation: patch.observation,
      sessionId: patch.sessionId,
      session: patch.session,
      messages: retainedMessages,
      draftComments,
      commentsRevision,
      activities: prunedActivities.activities,
      runs: retainedRuns,
      nativeContexts: patch.nativeContexts ?? current.view.nativeContexts,
      pendingNativeInteractions:
        patch.pendingNativeInteractions ?? current.view.pendingNativeInteractions,
      rebuildOperations: patch.rebuildOperations ?? current.view.rebuildOperations,
      delegations: shouldReconcileDelegations
        ? mergeResidentDelegations(patch.delegations, [current.view.delegations], retainedRunIds, {
            activeRuns,
            allRuns: retainedRuns,
            terminalPreStartDelegations: finalTerminalPreStart,
            fanoutBatches: finalFanoutBatches,
            isAuthoritativeLiveSet: patch.delegations !== undefined,
          })
        : current.view.delegations,
      fanoutBatches: finalFanoutBatches,
      terminalPreStartDelegations: finalTerminalPreStart,
      sessionControlActions: mergeSessionControlActions(
        current.view.sessionControlActions,
        patch.sessionControlActions,
      ),
      forkOperation: patch.forkOperation ?? current.view.forkOperation,
      forkBlocked: patch.forkBlocked ?? current.view.forkBlocked,
      rebuildInputRecovery:
        patch.rebuildInputRecovery === undefined
          ? current.view.rebuildInputRecovery
          : patch.rebuildInputRecovery,
      sessionIssues: patch.sessionIssues ?? current.view.sessionIssues,
      queue: patch.queue === undefined ? current.view.queue : patch.queue,
      loopBreaker: patch.loopBreaker === undefined ? current.view.loopBreaker : patch.loopBreaker,
      collaborationRevision:
        patch.collaborationNotification?.revision ?? current.view.collaborationRevision,
    },
    messageMeta,
    activityMeta: prunedActivities.activityMeta,
    activityBodyResync: prunedActivities.activityBodyResync,
    activitySegments: prunedActivities.activitySegments,
    activitySegmentClock,
    sentCommentsByMessage: Object.fromEntries(
      Object.entries(sentCommentsByMessage).filter(([id]) => retainedMessageIds.has(id)),
    ),
    loadedCommentMessageIds: Object.fromEntries(
      Object.entries(loadedCommentMessageIds).filter(([id]) => retainedMessageIds.has(id)),
    ),
    hasOlder: current.hasOlder || bounded.trimmed,
    hasNewer: current.hasNewer || deferredAnswer,
    latestRun,
    runArtifacts: [...artifactGroups.values()],
    latestCompleteAssistantSequence: retainedMessages.reduce(
      (latest, message) =>
        message.role === 'assistant' && message.state === 'complete'
          ? Math.max(latest ?? -1, message.sequence)
          : latest,
      current.latestCompleteAssistantSequence,
    ),
  }
  return {
    window: boundRunArtifacts(next, 'latest'),
    applied: true,
    resyncMessages,
    resyncActivitySegments: [...resyncActivitySegmentMap.values()],
  }
}

export const DEFAULT_MAX_WARM_WINDOW_BYTES = 2 * 1024 * 1024
export const WARM_WINDOW_TTL_MS = 5 * 60 * 1000

export interface WarmWindowEntry {
  readonly window: ConversationWindow
  readonly bytes: number
  readonly cachedAt: number
}

function estimateValueBytes(value: unknown, limit: number, depth = 0): number {
  if (value === null || value === undefined) return 8
  if (typeof value === 'string') return value.length * 3 + 24
  if (typeof value === 'number' || typeof value === 'boolean') return 16
  if (depth >= 12) return 64
  if (Array.isArray(value)) {
    let bytes = 48
    for (const item of value) {
      bytes += estimateValueBytes(item, limit - bytes, depth + 1)
      if (bytes > limit) return bytes
    }
    return bytes
  }
  if (typeof value === 'object') {
    let bytes = 64
    for (const [key, entry] of Object.entries(value)) {
      bytes += key.length * 2 + 16 + estimateValueBytes(entry, limit - bytes, depth + 1)
      if (bytes > limit) return bytes
    }
    return bytes
  }
  return 16
}

export class WarmWindowCache {
  private readonly entries = new Map<string, WarmWindowEntry>()
  private totalBytes = 0

  constructor(
    private readonly maxEntries: number,
    private readonly maxBytes: number,
    private readonly now: () => number,
  ) {}

  set(sessionId: string, window: ConversationWindow, cachedAt: number): void {
    if (this.maxEntries <= 0) return
    this.delete(sessionId)
    const bytes = estimateValueBytes(window, this.maxBytes)
    if (bytes > this.maxBytes) return
    const now = this.now()
    if (now - cachedAt > WARM_WINDOW_TTL_MS) return
    for (const [id, entry] of this.entries) {
      if (now - entry.cachedAt > WARM_WINDOW_TTL_MS) this.delete(id)
    }
    while (this.entries.size >= this.maxEntries || this.totalBytes + bytes > this.maxBytes) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.delete(oldest)
    }
    this.entries.set(sessionId, { window, bytes, cachedAt })
    this.totalBytes += bytes
  }

  take(sessionId: string): WarmWindowEntry | undefined {
    const entry = this.entries.get(sessionId)
    if (!entry) return undefined
    this.delete(sessionId)
    return this.now() - entry.cachedAt > WARM_WINDOW_TTL_MS ? undefined : entry
  }

  delete(sessionId: string): void {
    const existing = this.entries.get(sessionId)
    if (!existing) return
    this.entries.delete(sessionId)
    this.totalBytes = Math.max(0, this.totalBytes - existing.bytes)
  }

  clear(): void {
    this.entries.clear()
    this.totalBytes = 0
  }
}
