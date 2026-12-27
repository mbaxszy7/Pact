import { and, asc, eq, inArray, isNotNull, ne, or, sql } from 'drizzle-orm'

import {
  LEAD_ROLE_ID,
  projectCodeTrailSummary,
  projectAssistantDisplayText,
  type ConversationPageMessage,
  workspaceChangeSetSchema,
  type AgentRun,
  type NativeAgentContext,
  type RuntimeAgentId,
  type WorkLogSegmentSummary,
} from '@pact/contracts'

import type { ConversationRepositoryHost } from './context.js'

import { parseSteerSummary } from '../conversation-output-snapshots.js'
import { agentRuns, conversationMessages, nativeAgentContexts } from '../schema/index.js'
import { parseStoredLeadHandoffProposal } from '../session-control-queries.js'
import { projectChangeSetGeneration } from '../workspace-changes-repository.js'
import { storedCodeTrail } from './code-trail-queries.js'
import { toNativeContext, toProgressSteps } from './helpers.js'
import {
  INLINE_CONTENT_BYTES,
  HANDOFF_PAGE_ITEMS,
  HANDOFF_SOURCE_IDS_BYTES,
  MAX_OBSERVED_SESSIONS,
} from './types.js'
import {
  readWorkLogSummaryForSegment,
  workLogSegmentKey,
} from './work-log-and-delegation-queries.js'

export function projectPageMessage(
  message: Extract<ConversationPageMessage, { kind: 'oversized' }>['message'],
  content: string,
  contentBytes: number,
  hasComments: boolean,
  workLogSummary?: WorkLogSegmentSummary,
): ConversationPageMessage {
  const meta = { hasComments, ...(workLogSummary ? { workLogSummary } : {}) }
  if (contentBytes <= INLINE_CONTENT_BYTES)
    return { kind: 'complete', message: { ...message, content }, ...meta }
  const preview =
    message.role === 'assistant'
      ? projectAssistantDisplayText(content, { phase: 'preview' })
      : content
  return {
    kind: 'oversized',
    message,
    contentBytes,
    preview,
    previewChars: Array.from(preview).length,
    ...meta,
  }
}

function getOrComputeHandoffSourceAgents(
  repo: ConversationRepositoryHost,
  runId: string,
  sessionId: string,
  runAgentId: RuntimeAgentId,
  runNativeSessionId: string | null,
  runRoleId: string = LEAD_ROLE_ID,
  runRolePersistence: 'persistent' | 'ephemeral_cold' = 'persistent',
): RuntimeAgentId[] | undefined {
  if (repo.handoffSourceAgentsCache.has(runId)) {
    const cached = repo.handoffSourceAgentsCache.get(runId)
    repo.handoffSourceAgentsCache.delete(runId)
    repo.handoffSourceAgentsCache.set(runId, cached ?? null)
    return cached ?? undefined
  }
  const cacheResult = (value: RuntimeAgentId[] | null): RuntimeAgentId[] | undefined => {
    if (repo.handoffSourceAgentsCache.size >= MAX_OBSERVED_SESSIONS) {
      const oldestKey = repo.handoffSourceAgentsCache.keys().next().value
      if (oldestKey !== undefined) {
        repo.handoffSourceAgentsCache.delete(oldestKey)
      }
    }
    repo.handoffSourceAgentsCache.set(runId, value)
    return value ?? undefined
  }
  const raw = repo.database
    .select({ handoffSourceIds: agentRuns.handoffSourceIds })
    .from(agentRuns)
    .where(eq(agentRuns.id, runId))
    .get()
  if (
    !raw?.handoffSourceIds ||
    Buffer.byteLength(raw.handoffSourceIds, 'utf8') > HANDOFF_SOURCE_IDS_BYTES
  ) {
    return cacheResult(null)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw.handoffSourceIds)
  } catch {
    return cacheResult(null)
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    return cacheResult(null)
  }
  const refIds: string[] = []
  for (const item of parsed) {
    const id = typeof item === 'object' && item !== null ? Reflect.get(item, 'id') : undefined
    if (typeof id !== 'string' || id.length === 0) {
      return cacheResult(null)
    }
    refIds.push(id)
  }
  const coveredSessionId =
    runNativeSessionId ??
    (runRolePersistence === 'ephemeral_cold'
      ? null
      : (repo.nativeContext(sessionId, runAgentId, runRoleId)?.nativeSessionId ?? null))
  const orderedUnique = new Set<RuntimeAgentId>()
  for (let offset = 0; offset < refIds.length; offset += HANDOFF_PAGE_ITEMS) {
    const pageIds = refIds.slice(offset, offset + HANDOFF_PAGE_ITEMS)
    const messages = repo.database
      .select({
        id: conversationMessages.id,
        sessionId: conversationMessages.sessionId,
        runId: conversationMessages.runId,
        role: conversationMessages.role,
        messageAgentId: conversationMessages.agentId,
        runAgentId: agentRuns.agentId,
      })
      .from(conversationMessages)
      .leftJoin(agentRuns, eq(agentRuns.id, conversationMessages.runId))
      .where(inArray(conversationMessages.id, pageIds))
      .all()
    const msgById = new Map(messages.map((m) => [m.id, m]))
    const userIds = messages.filter((m) => m.role === 'user').map((m) => m.id)
    const userRunIds = messages
      .filter((m) => m.role === 'user' && m.runId !== null)
      .map((m) => m.runId!)
    const acceptedForUsers =
      userIds.length > 0
        ? repo.database
            .select({
              id: agentRuns.id,
              userMessageId: agentRuns.userMessageId,
              agentId: agentRuns.agentId,
              forkSourceRunId: agentRuns.forkSourceRunId,
              nativeSessionId: agentRuns.nativeSessionId,
            })
            .from(agentRuns)
            .where(
              and(
                eq(agentRuns.sessionId, sessionId),
                ne(agentRuns.id, runId),
                isNotNull(agentRuns.nativeTurnId),
                or(
                  sql`${agentRuns.failureKind} IS NULL`,
                  sql`${agentRuns.failureKind} NOT IN ('context_limit', 'unknown_delivery')`,
                ),
                userRunIds.length > 0
                  ? or(inArray(agentRuns.userMessageId, userIds), inArray(agentRuns.id, userRunIds))
                  : inArray(agentRuns.userMessageId, userIds),
              ),
            )
            .orderBy(asc(agentRuns.createdAt), asc(sql`${agentRuns}.rowid`))
            .all()
        : []

    for (const refId of pageIds) {
      const msg = msgById.get(refId)
      if (!msg || msg.sessionId !== sessionId) {
        return cacheResult(null)
      }
      if (msg.role === 'assistant') {
        const actor = msg.runAgentId ?? msg.messageAgentId
        if (actor !== 'claude' && actor !== 'codex' && actor !== 'agy') {
          return cacheResult(null)
        }
        orderedUnique.add(actor)
      } else if (msg.role === 'user') {
        const peerRuns = acceptedForUsers.filter(
          (r) =>
            (r.userMessageId === msg.id || (msg.runId !== null && r.id === msg.runId)) &&
            (r.agentId !== runAgentId ||
              (r.forkSourceRunId !== null && r.nativeSessionId !== coveredSessionId)),
        )
        if (peerRuns.length === 0) {
          return cacheResult(null)
        }
        for (const r of peerRuns) {
          orderedUnique.add(r.agentId)
        }
      } else {
        return cacheResult(null)
      }
    }
  }
  if (orderedUnique.size === 0) {
    return cacheResult(null)
  }
  return cacheResult([...orderedUnique].slice(0, 3))
}

export function toRun(
  repo: ConversationRepositoryHost,
  row: Omit<
    typeof agentRuns.$inferSelect,
    | 'handoffCursorSequence'
    | 'handoffSourceIds'
    | 'nativeInputIdsJson'
    | 'answerFormat'
    | 'automaticRecoveryRevoked'
    | 'peerProposalId'
    | 'peerProposalTargetAgentId'
    | 'peerProposalKind'
    | 'peerProposalReason'
    | 'peerProposalState'
    | 'peerProposalAcceptedMessageId'
  > & {
    responseMessageId?: string | null
    workflowTaskId?: string | null
    collaborationPlanVersion?: number | null
    steerSummaryJson?: string | null
    resumeFromDelegationId?: string | null
    resumeFromRunId?: string | null
    currentWorkspaceGeneration?: number | null
    resumable?: number | boolean | null
  },
  preloadedWorkLogSummaries?: ReadonlyMap<string, WorkLogSegmentSummary>,
): AgentRun {
  const handoffSourceAgents =
    row.handoffMessageCount > 0
      ? getOrComputeHandoffSourceAgents(
          repo,
          row.id,
          row.sessionId,
          row.agentId,
          row.nativeSessionId,
          row.roleId,
          row.rolePersistence,
        )
      : undefined
  const steerSummary = row.steerSummaryJson
    ? (() => {
        const parsed = parseSteerSummary(row.steerSummaryJson)
        if (!parsed || parsed.hasActiveSegmentBody) return parsed
        const tailWorkLog = preloadedWorkLogSummaries
          ? preloadedWorkLogSummaries.get(workLogSegmentKey(row.id, parsed.activeSegmentOrdinal))
          : readWorkLogSummaryForSegment(repo.database, row.id, parsed.activeSegmentOrdinal)
        return tailWorkLog ? { ...parsed, workLogSummary: tailWorkLog } : parsed
      })()
    : undefined
  return {
    ...(steerSummary ? { steerSummary } : {}),
    ...(row.workflowTaskId === row.collaborationTaskId &&
    row.collaborationTaskId &&
    row.collaborationKind &&
    row.collaborationStage
      ? {
          collaboration: {
            taskId: row.collaborationTaskId,
            kind: row.collaborationKind,
            stage: row.collaborationStage,
            ...(row.collaborationPlanVersion ? { planVersion: row.collaborationPlanVersion } : {}),
          },
        }
      : {}),
    ...(row.forkSourceRunId ? { forkSourceRunId: row.forkSourceRunId } : {}),
    id: row.id,
    sessionId: row.sessionId,
    userMessageId: row.userMessageId,
    agentId: row.agentId,
    ...(row.roleId ? { roleId: row.roleId } : {}),
    ...(row.roleSlug ? { roleSlug: row.roleSlug } : {}),
    ...(row.roleDisplayName ? { roleDisplayName: row.roleDisplayName } : {}),
    ...(row.roleCapability ? { roleCapability: row.roleCapability } : {}),
    ...(row.runPurpose && row.runPurpose !== 'ordinary' ? { runPurpose: row.runPurpose } : {}),
    ...(row.rolePersistence ? { rolePersistence: row.rolePersistence } : {}),
    ...(row.turnWriteAccess ? { turnWriteAccess: row.turnWriteAccess } : {}),
    contextMode: row.contextMode,
    persistNativeThread: row.rolePersistence === 'persistent' || row.nativeThreadPersisted,
    ...(row.delegationId ? { delegationId: row.delegationId } : {}),
    ...(row.resumeFromDelegationId ? { resumeFromDelegationId: row.resumeFromDelegationId } : {}),
    ...(row.resumeFromRunId ? { resumeFromRunId: row.resumeFromRunId } : {}),
    ...(row.resumable ? { resumable: true } : {}),
    ...(row.fanoutBatchId ? { fanoutBatchId: row.fanoutBatchId } : {}),
    status: row.status,
    attemptCount: row.attemptCount,
    bindingGeneration: row.bindingGeneration,
    controlDisposition: row.controlDisposition,
    dispatchPhase: row.dispatchPhase,
    ...(row.nativeOutcome ? { nativeOutcome: row.nativeOutcome } : {}),
    ...(row.executorId ? { executorId: row.executorId } : {}),
    ...(row.responseMessageId ? { responseMessageId: row.responseMessageId } : {}),
    nativeEffectsState: row.nativeEffectsState,
    ...(row.nativeEffectsReason ? { nativeEffectsReason: row.nativeEffectsReason } : {}),
    ...(row.workspaceRecordingUnavailableReason
      ? { workspaceRecordingUnavailableReason: row.workspaceRecordingUnavailableReason }
      : {}),
    ...(row.reexecutedFromRunId ? { reexecutedFromRunId: row.reexecutedFromRunId } : {}),
    settingsRevision: row.settingsRevision,
    permissionMode: row.permissionMode,
    model: row.model,
    effort: row.effort,
    speed: row.speed,
    ...(row.observedSpeed ? { observedSpeed: row.observedSpeed } : {}),
    ...(row.speedDetail ? { speedDetail: row.speedDetail } : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    ...(row.nativeSessionId ? { nativeSessionId: row.nativeSessionId } : {}),
    ...(row.nativeTurnId ? { nativeTurnId: row.nativeTurnId } : {}),
    ...(row.failureKind ? { failureKind: row.failureKind } : {}),
    ...(row.failureMessage ? { failureMessage: row.failureMessage } : {}),
    ...(row.handoffMessageCount > 0 ? { handoffMessageCount: row.handoffMessageCount } : {}),
    ...(handoffSourceAgents ? { handoffSourceAgents } : {}),
    ...(() => {
      const trail = storedCodeTrail(row.codeTrailJson)
      return trail ? { codeTrail: projectCodeTrailSummary(trail) } : {}
    })(),
    ...(row.workspaceChangesJson
      ? {
          workspaceChanges: projectChangeSetGeneration(
            workspaceChangeSetSchema.parse(JSON.parse(row.workspaceChangesJson)),
            row.currentWorkspaceGeneration ??
              repo.sourceQueries.session().get({ sessionId: row.sessionId })?.workspaceGeneration ??
              -1,
          ),
        }
      : {}),
    ...(() => {
      const progressSteps = toProgressSteps(row.progressStepsJson)
      return progressSteps ? { progressSteps } : {}
    })(),
    ...(() => {
      const proposal = parseStoredLeadHandoffProposal(row.leadHandoffProposalJson)
      if (!proposal || !row.leadHandoffState) return {}
      return {
        leadHandoffProposal: proposal,
        leadHandoffState: row.leadHandoffState,
      }
    })(),
    ...(row.inputTokens !== null ||
    row.outputTokens !== null ||
    row.cacheReadTokens !== null ||
    row.cacheWriteTokens !== null ||
    row.contextUsedTokens !== null ||
    row.contextWindowTokens !== null ||
    row.durationMs !== null
      ? {
          usage: {
            ...(row.inputTokens !== null ? { inputTokens: row.inputTokens } : {}),
            ...(row.outputTokens !== null ? { outputTokens: row.outputTokens } : {}),
            ...(row.cacheReadTokens !== null ? { cacheReadTokens: row.cacheReadTokens } : {}),
            ...(row.cacheWriteTokens !== null ? { cacheWriteTokens: row.cacheWriteTokens } : {}),
            ...(row.contextUsedTokens !== null ? { contextUsedTokens: row.contextUsedTokens } : {}),
            ...(row.contextWindowTokens !== null && row.contextWindowTokens > 0
              ? { contextWindowTokens: row.contextWindowTokens }
              : {}),
            ...(row.durationMs !== null ? { durationMs: row.durationMs } : {}),
          },
        }
      : {}),
  }
}

export function projectNativeContext(
  repo: ConversationRepositoryHost,
  row: typeof nativeAgentContexts.$inferSelect,
): NativeAgentContext {
  const operation = repo.lastNativeRebuild(row.sessionId, row.agentId, row.roleId)
  return {
    ...toNativeContext(row),
    ...(operation ? { rebuildOperation: operation } : {}),
  }
}
