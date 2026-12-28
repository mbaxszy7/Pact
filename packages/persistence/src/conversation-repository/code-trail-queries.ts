import { and, eq, isNull, sql } from 'drizzle-orm'

import {
  CODE_TRAIL_MAX_THREADS,
  CODE_TRAIL_READ_MAX_BYTES,
  CODE_TRAIL_REPLY_EXCERPT_MAX_CHARS,
  codeTrailSchema,
  projectCodeTrailSummary,
  readCodeTrailResultSchema,
  type CodeTrail,
  type CodeTrailThreadItem,
  type FileCommentAnchor,
  type ReadCodeTrailInput,
  type ReadCodeTrailResult,
} from '@pact/contracts'

import type { ConversationRepositoryHost } from './context.js'

import { appendAgentEvent } from '../agent-event-journal.js'
import { latestOutputCut } from '../conversation-output-snapshots.js'
import { agentRuns } from '../schema/index.js'

export function storedCodeTrail(json: string | null | undefined): CodeTrail | undefined {
  if (!json) return undefined
  try {
    return codeTrailSchema.safeParse(JSON.parse(json)).data
  } catch {
    return undefined
  }
}

export function recordRunCodeTrail(
  repo: ConversationRepositoryHost,
  input: { sessionId: string; runId: string; trail: CodeTrail },
) {
  const { sessionId, runId } = input
  return repo.database.transaction((tx) => {
    const trail = codeTrailSchema.parse({
      ...input.trail,
      segmentOrdinal: latestOutputCut(tx, runId)?.ordinal ?? 0,
    })
    const now = new Date().toISOString()
    const result = tx
      .update(agentRuns)
      .set({ codeTrailJson: JSON.stringify(trail), updatedAt: now })
      .where(
        and(
          eq(agentRuns.id, runId),
          eq(agentRuns.sessionId, sessionId),
          isNull(agentRuns.codeTrailJson),
        ),
      )
      .run()
    if (!result.changes) {
      if (
        !tx
          .select({ id: agentRuns.id })
          .from(agentRuns)
          .where(and(eq(agentRuns.id, runId), eq(agentRuns.sessionId, sessionId)))
          .get()
      )
        return { ok: false, reason: 'not_found' } as const
      return { ok: false, reason: 'already_published' } as const
    }
    const summary = projectCodeTrailSummary(trail)
    appendAgentEvent(tx, {
      sessionId,
      runId,
      eventType: 'code_trail.published',
      createdAt: now,
      payload: JSON.stringify({ trailId: trail.trailId, segmentOrdinal: trail.segmentOrdinal }),
    })
    return { ok: true, trail, summary } as const
  })
}

function findTrail(
  repo: ConversationRepositoryHost,
  { sessionId, runId, trailId }: ReadCodeTrailInput,
) {
  const row = repo.database
    .select({ json: agentRuns.codeTrailJson })
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.sessionId, sessionId),
        runId === undefined ? undefined : eq(agentRuns.id, runId),
        sql`${agentRuns.codeTrailJson} IS NOT NULL AND json_valid(${agentRuns.codeTrailJson}) AND json_extract(${agentRuns.codeTrailJson}, '$.trailId') = ${trailId}`,
      ),
    )
    .limit(1)
    .get()
  return storedCodeTrail(row?.json)
}

export function hasSessionCodeTrail(
  repo: ConversationRepositoryHost,
  sessionId: string,
  trailId: string,
  stepId?: string,
) {
  const trail = findTrail(repo, { sessionId, trailId })
  return !!trail && (stepId === undefined || trail.steps.some((step) => step.stepId === stepId))
}

export function resolveSessionCodeTrailAnchor(
  repo: ConversationRepositoryHost,
  input: {
    sessionId: string
    filePath: string
    trailId: string
    stepId?: string | undefined
    isPathVisible?: ((filePath: string) => boolean) | undefined
  },
): NonNullable<FileCommentAnchor['trail']> | undefined {
  const { sessionId, trailId, stepId, isPathVisible } = input
  const trail = findTrail(repo, { sessionId, trailId })
  if (!trail || (isPathVisible && trail.steps.some((step) => !isPathVisible(step.filePath))))
    return undefined
  const snapshot = {
    trailId: trail.trailId,
    trailTitle: trail.title,
    totalSteps: trail.steps.length,
  }
  if (stepId === undefined) return snapshot
  const index = trail.steps.findIndex((step) => step.stepId === stepId)
  const step = trail.steps[index]
  if (!step || step.filePath !== input.filePath) return undefined
  return {
    ...snapshot,
    stepId: step.stepId,
    stepNumber: index + 1,
    stepTitle: step.title,
    stepBody: step.body,
  }
}

function excerpt(text: string) {
  const limit = CODE_TRAIL_REPLY_EXCERPT_MAX_CHARS
  if (text.length <= limit) return text
  const last = text.charCodeAt(limit - 2)
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? limit - 2 : limit - 1) + '…'
}

export function readCodeTrail(
  repo: ConversationRepositoryHost,
  input: ReadCodeTrailInput,
): ReadCodeTrailResult | undefined {
  const trail = findTrail(repo, input)
  if (!trail) return undefined
  const chars = CODE_TRAIL_REPLY_EXCERPT_MAX_CHARS + 1
  // Bind the reply to the exact input segment, including when several inputs share a Run.
  const rows = repo.database.all<{
    commentId: string
    sentWithMessageId: string
    createdAt: string
    stepId: string | null
    filePath: string
    startLine: number
    endLine: number
    contentHash: string
    question: string
    replyId: string | null
    reply: string | null
  }>(sql`SELECT c.id AS commentId,c.sent_with_message_id AS sentWithMessageId,c.created_at AS createdAt,
    json_extract(c.anchor_json,'$.trail.stepId') AS stepId,json_extract(c.anchor_json,'$.path') AS filePath,
    json_extract(c.anchor_json,'$.startLine') AS startLine,json_extract(c.anchor_json,'$.endLine') AS endLine,
    json_extract(c.anchor_json,'$.contentHash') AS contentHash,substr(c.body,1,${chars}) AS question,
    a.id AS replyId,substr(a.content,1,${chars}) AS reply
   FROM anchored_comments c
   JOIN conversation_messages u ON u.id=c.sent_with_message_id AND u.session_id=c.session_id AND u.role='user'
   LEFT JOIN conversation_messages a ON a.session_id=u.session_id AND a.run_id=u.run_id
    AND a.reply_to_message_id=u.id AND a.role='assistant' AND a.is_visible=1
   WHERE c.session_id=${input.sessionId} AND c.sent_with_message_id IS NOT NULL
    AND json_extract(c.anchor_json,'$.trail.trailId') IS NOT NULL
    AND json_extract(c.anchor_json,'$.trail.trailId')=${input.trailId}
    AND json_extract(c.anchor_json,'$.type')='file'
   ORDER BY c.position DESC LIMIT ${CODE_TRAIL_MAX_THREADS + 1}`)
  const threads: CodeTrailThreadItem[] = []
  let size = Buffer.byteLength(JSON.stringify({ trail, threads, hasOlder: false }))
  for (const { stepId, question, replyId, reply, ...row } of rows) {
    if (threads.length === CODE_TRAIL_MAX_THREADS) break
    const item = {
      ...row,
      ...(stepId ? { stepId } : {}),
      questionBody: excerpt(question),
      ...(replyId && reply?.trim()
        ? { assistantMessageId: replyId, assistantReplyExcerpt: excerpt(reply) }
        : {}),
    }
    size += Buffer.byteLength(JSON.stringify(item)) + 1
    if (size >= CODE_TRAIL_READ_MAX_BYTES) break
    threads.push(item)
  }
  return readCodeTrailResultSchema.parse({
    trail,
    threads: threads.toReversed(),
    hasOlder: rows.length > threads.length,
  })
}
