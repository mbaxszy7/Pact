import { and, desc, eq, gt, inArray, isNotNull, lte, ne, sql } from 'drizzle-orm'

import {
  agentDisplayName,
  FROZEN_EXECUTION_INPUT_ITEMS,
  MAX_ROLE_DISPLAY_NAME_CHARS,
  runtimeAgentIdSchema,
  type WorkflowHandoffMessageMeta,
} from '@pact/contracts'

import type { ConversationRepositoryHost } from './context.js'

import {
  agentRuns,
  conversationMessages,
  workflowTurns,
  workspaceChangeSets,
} from '../schema/index.js'
import { truncateUtf16Safe } from './helpers.js'
import { HANDOFF_SOURCE_IDS_BYTES } from './types.js'

export interface PeerWorkspaceChangeCandidate {
  messageId: string
  sequence: number
  runId: string
  changeSetId: string
}

/** Metadata-only bounded lookup of recent unseen peer turns with active non-undone workspace changes. */
export function recentPeerWorkspaceChangeCandidates(
  repo: ConversationRepositoryHost,
  input: {
    sessionId: string
    messageIds: readonly string[]
    limit: number
    check?: () => void
  },
): PeerWorkspaceChangeCandidate[] {
  const maxItems = Math.max(0, Math.min(input.limit, 64))
  if (!maxItems || !input.messageIds.length) return []
  const seenRunIds = new Set<string>()
  const collected: PeerWorkspaceChangeCandidate[] = []
  for (let end = input.messageIds.length; end > 0 && collected.length < maxItems; end -= 256) {
    input.check?.()
    const start = Math.max(0, end - 256)
    const chunk = input.messageIds.slice(start, end)
    const rows = repo.database
      .select({
        messageId: conversationMessages.id,
        sequence: conversationMessages.sequence,
        runId: workspaceChangeSets.runId,
        changeSetId: workspaceChangeSets.id,
      })
      .from(conversationMessages)
      .innerJoin(
        workspaceChangeSets,
        and(
          eq(workspaceChangeSets.runId, conversationMessages.runId),
          eq(workspaceChangeSets.sessionId, conversationMessages.sessionId),
        ),
      )
      .where(
        and(
          eq(conversationMessages.sessionId, input.sessionId),
          inArray(conversationMessages.id, chunk),
          isNotNull(conversationMessages.runId),
          ne(workspaceChangeSets.state, 'undone'),
          gt(workspaceChangeSets.fileCount, 0),
          sql`EXISTS (
            SELECT 1 FROM workspace_file_changes f
            WHERE f.change_set_id = ${workspaceChangeSets.id}
              AND f.hidden = 0
              AND f.undone = 0
          )`,
        ),
      )
      .orderBy(desc(conversationMessages.sequence))
      .limit(maxItems)
      .all()
    for (const row of rows) {
      if (seenRunIds.has(row.runId)) continue
      seenRunIds.add(row.runId)
      collected.push(row)
      if (collected.length >= maxItems) break
    }
  }
  return collected
}

/** Validated frozen handoff message IDs within throughSequence that carry a Side Chat origin cutoff. */
export function frozenRunHandoffMessageIdsWithOriginCutoffs(
  repo: ConversationRepositoryHost,
  runId: string,
  sessionId: string,
): string[] {
  const run = repo.database
    .select({
      id: agentRuns.id,
      userMessageId: agentRuns.userMessageId,
      handoffSourceIds: agentRuns.handoffSourceIds,
    })
    .from(agentRuns)
    .where(and(eq(agentRuns.id, runId), eq(agentRuns.sessionId, sessionId)))
    .get()
  if (
    !run?.handoffSourceIds ||
    Buffer.byteLength(run.handoffSourceIds, 'utf8') > HANDOFF_SOURCE_IDS_BYTES
  ) {
    return []
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(run.handoffSourceIds)
  } catch {
    return []
  }
  if (!Array.isArray(parsed) || !parsed.length) return []
  const refsById = new Map<string, number>()
  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue
    const refId = Reflect.get(item, 'id')
    const revision = Reflect.get(item, 'revision')
    if (
      typeof refId === 'string' &&
      typeof revision === 'number' &&
      Number.isInteger(revision) &&
      !refsById.has(refId)
    ) {
      refsById.set(refId, revision)
      if (refsById.size >= FROZEN_EXECUTION_INPUT_ITEMS) break
    }
  }
  const refIds = [...refsById.keys()]
  if (!refIds.length) return []
  const userMessage = repo.database
    .select({ sequence: conversationMessages.sequence })
    .from(conversationMessages)
    .where(
      and(
        eq(conversationMessages.id, run.userMessageId),
        eq(conversationMessages.sessionId, sessionId),
      ),
    )
    .get()
  const throughSequence = userMessage?.sequence
  const matched: Array<{ id: string; sequence: number }> = []
  for (let start = 0; start < refIds.length; start += 256) {
    const chunk = refIds.slice(start, start + 256)
    const rows = repo.database
      .select({
        id: conversationMessages.id,
        sequence: conversationMessages.sequence,
        contentRevision: conversationMessages.contentRevision,
      })
      .from(conversationMessages)
      .where(
        and(
          eq(conversationMessages.sessionId, sessionId),
          inArray(conversationMessages.id, chunk),
          isNotNull(conversationMessages.originSideChatJson),
          ...(throughSequence !== undefined
            ? [lte(conversationMessages.sequence, throughSequence)]
            : []),
        ),
      )
      .all()
    for (const row of rows) {
      if (refsById.get(row.id) === row.contentRevision) {
        matched.push({ id: row.id, sequence: row.sequence })
      }
    }
  }
  matched.sort((left, right) => left.sequence - right.sequence)
  return matched.map((item) => item.id)
}

/** Batched lookup projecting automatic workflow handoff provenance onto agent-triggered user prompts. */
export function liveWorkflowHandoffs(
  repo: ConversationRepositoryHost,
  rows: ReadonlyArray<{
    id: string
    role: string
    runId?: string | null
    originSideChatJson?: string | null
    originCrossSessionJson?: string | null
    skillInvocationJson?: string | null
    skillsJson?: string | null
  }>,
): Map<string, WorkflowHandoffMessageMeta> {
  const handoffs = new Map<string, WorkflowHandoffMessageMeta>()
  const messageIdByRunId = new Map<string, string>()
  for (const row of rows) {
    if (
      row.role !== 'user' ||
      !row.runId ||
      row.originSideChatJson ||
      row.originCrossSessionJson ||
      row.skillInvocationJson ||
      row.skillsJson
    ) {
      continue
    }
    messageIdByRunId.set(row.runId, row.id)
  }
  const runIds = [...messageIdByRunId.keys()]
  for (let start = 0; start < runIds.length; start += 200) {
    const chunk = runIds.slice(start, start + 200)
    const fetched = repo.database
      .select({
        runId: workflowTurns.runId,
        stage: workflowTurns.stage,
        taskMessageId: sql<
          string | null
        >`json_extract(${workflowTurns.stateJson}, '$.taskMessageId')`,
        owner: sql<string | null>`json_extract(${workflowTurns.stateJson}, '$.owner')`,
        planAuthor: sql<string | null>`json_extract(${workflowTurns.stateJson}, '$.planAuthor')`,
        planRefAuthor: sql<
          string | null
        >`json_extract(${workflowTurns.stateJson}, '$.planReference.author')`,
        reviewer: sql<string | null>`json_extract(${workflowTurns.stateJson}, '$.reviewer')`,
        reviewActor: sql<string | null>`json_extract(${workflowTurns.stateJson}, '$.review.actor')`,
        reviewerDisplayName: sql<
          string | null
        >`json_extract(${workflowTurns.stateJson}, '$.reviewerRoleDisplayName')`,
        reviewerSlug: sql<
          string | null
        >`json_extract(${workflowTurns.stateJson}, '$.reviewerRoleSlug')`,
        hasUserAuthority: sql<number>`json_extract(${workflowTurns.authorizationJson}, '$.userAuthority') IS NOT NULL`,
        hasReceipt: sql<number>`EXISTS (SELECT 1 FROM collaboration_action_receipts r WHERE r.bound_run_id = ${workflowTurns.runId} LIMIT 1)`,
      })
      .from(workflowTurns)
      .where(inArray(workflowTurns.runId, chunk))
      .all()
    for (const entry of fetched) {
      const messageId = messageIdByRunId.get(entry.runId)
      if (!messageId) continue
      if (
        entry.taskMessageId === messageId ||
        entry.hasUserAuthority ||
        entry.hasReceipt ||
        entry.stage === 'reply' ||
        entry.stage === 'collaborate'
      ) {
        continue
      }
      const fromLead = entry.stage === 'plan_review' || entry.stage === 'code_review'
      const fromReviewer = entry.stage === 'plan' || entry.stage === 'repair'
      const rawAgentId = fromLead
        ? (entry.planRefAuthor ?? entry.planAuthor ?? entry.owner)
        : fromReviewer
          ? (entry.reviewActor ?? entry.reviewer ?? entry.owner)
          : entry.owner
      const parsedAgent = runtimeAgentIdSchema.safeParse(rawAgentId)
      if (!parsedAgent.success) continue
      const fromAgentId = parsedAgent.data
      const rawLabel = fromReviewer
        ? entry.reviewerDisplayName?.trim() ||
          (entry.reviewerSlug?.trim()
            ? `@${entry.reviewerSlug.trim()}`
            : agentDisplayName(fromAgentId))
        : 'Lead'
      const fromLabel = truncateUtf16Safe(rawLabel, MAX_ROLE_DISPLAY_NAME_CHARS) || 'Lead'
      handoffs.set(messageId, { fromAgentId, fromLabel })
    }
  }
  return handoffs
}
