import { z } from 'zod'

/** Only the title is supplied by the Model; Session and Run identity remain host-owned. */
export const sessionTitleInputShape = {
  title: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .regex(/^(?!\[Pact\] )[^\r\n\p{Cc}]+$/u),
}
export const sessionTitleInputSchema = z.strictObject(sessionTitleInputShape)

import {
  collaborationReviewFindingsListSchema,
  collaborationReviewFindingsMetaSchema,
  collaborationReviewVerdictSchema,
  collaborationQuestionsSchema,
} from './collaboration.js'
import { runUsageMetricsSchema } from './observability.js'

export const MAX_RUN_PROGRESS_STEPS = 20
export const MAX_RUN_PROGRESS_STEP_TITLE_CHARS = 120
export const MAX_RUN_PROGRESS_STEP_TITLE_BYTES = 240

/** Single source of truth for foreground Lead Root Run progress checklist eligibility. */
export function isLeadProgressEligible(input: {
  roleId?: string | null | undefined
  delegationId?: string | null | undefined
  subagentDepth?: number | null | undefined
  isSideChat?: boolean | null | undefined
}): boolean {
  return (
    !input.isSideChat &&
    !input.delegationId &&
    (input.subagentDepth ?? 0) === 0 &&
    (input.roleId ?? 'lead') === 'lead'
  )
}

const utf8Encoder = new TextEncoder()

function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).length
}

function sanitizeAndBoundStepTitle(raw: string): string {
  const cleaned = raw
    .replace(/[\r\n\p{Cc}]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
  if (!cleaned) return ''
  if (
    cleaned.length <= MAX_RUN_PROGRESS_STEP_TITLE_CHARS &&
    utf8ByteLength(cleaned) <= MAX_RUN_PROGRESS_STEP_TITLE_BYTES
  ) {
    return cleaned
  }
  let bytes = 0
  let result = ''
  for (const ch of cleaned) {
    if (result.length + ch.length > MAX_RUN_PROGRESS_STEP_TITLE_CHARS) break
    const chBytes = utf8ByteLength(ch)
    if (bytes + chBytes > MAX_RUN_PROGRESS_STEP_TITLE_BYTES) break
    result += ch
    bytes += chBytes
  }
  return result.trimEnd()
}

export const runProgressStepStatusSchema = z.enum([
  'pending',
  'in_progress',
  'completed',
  'skipped',
  'failed',
])
export type RunProgressStepStatus = z.infer<typeof runProgressStepStatusSchema>

export const runProgressStepSchema = z.strictObject({
  title: z
    .string()
    .trim()
    .min(1)
    .max(MAX_RUN_PROGRESS_STEP_TITLE_CHARS)
    .refine(
      (value) =>
        !/[\r\n\p{Cc}]/u.test(value) && utf8ByteLength(value) <= MAX_RUN_PROGRESS_STEP_TITLE_BYTES,
      'Progress step title must be single-line and at most 240 UTF-8 bytes.',
    ),
  status: runProgressStepStatusSchema,
})
export type RunProgressStep = z.infer<typeof runProgressStepSchema>

export const runProgressStepsSchema = z.array(runProgressStepSchema).max(MAX_RUN_PROGRESS_STEPS)

export interface RawRunProgressStepInput {
  readonly title?: unknown
  readonly status?: unknown
}

export function normalizeRunProgressStepStatus(raw: unknown): RunProgressStepStatus | undefined {
  if (typeof raw !== 'string') return undefined
  switch (raw.trim().toLowerCase()) {
    case 'pending':
    case 'not_started':
    case 'todo':
      return 'pending'
    case 'in_progress':
    case 'inprogress':
    case 'running':
      return 'in_progress'
    case 'completed':
    case 'done':
      return 'completed'
    case 'skipped':
    case 'cancelled':
    case 'canceled':
      return 'skipped'
    case 'failed':
    case 'error':
      return 'failed'
    default:
      return undefined
  }
}

/**
 * Shared single-source normalizer for all Lead CLI progress step feeds (Codex, Claude Code,
 * Antigravity). Deterministically cleans titles, drops invalid entries, and windows oversized
 * feeds around the active `in_progress` step within `MAX_RUN_PROGRESS_STEPS`.
 */
export function normalizeRunProgressSteps(
  entries: readonly RawRunProgressStepInput[],
): RunProgressStep[] {
  const normalized: RunProgressStep[] = []
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue
    if (typeof entry.title !== 'string') continue
    const title = sanitizeAndBoundStepTitle(entry.title)
    if (!title) continue
    const status = normalizeRunProgressStepStatus(entry.status) ?? 'pending'
    normalized.push({ title, status })
  }
  if (normalized.length <= MAX_RUN_PROGRESS_STEPS) return normalized
  const activeIdx = normalized.findIndex((item) => item.status === 'in_progress')
  if (activeIdx < 0) return normalized.slice(normalized.length - MAX_RUN_PROGRESS_STEPS)
  const halfBefore = Math.floor(MAX_RUN_PROGRESS_STEPS / 2)
  const maxStart = normalized.length - MAX_RUN_PROGRESS_STEPS
  const start = Math.max(0, Math.min(maxStart, activeIdx - halfBefore))
  return normalized.slice(start, start + MAX_RUN_PROGRESS_STEPS)
}

const agentId = z.enum(['claude', 'codex', 'agy'])
const opaqueId = z.string().min(1)

// These are Pact facts, not Claude or Codex wire messages. The owning AgentSession
// supplies the Session context; a future Journal assigns durable IDs and order.
const agentEvent = { agentId }
// Codex can supply a native Turn ID; an Adapter assigns a stable Pact Turn ID
// when its selected provider stream has no equivalent.
const turnEvent = { ...agentEvent, turnId: opaqueId }

export const nativeBackgroundReportIdentitySchema = z.strictObject({
  agentId: z.enum(['claude', 'agy']),
  runId: z.string().uuid(),
  nativeSessionId: z.string().min(1).max(1024),
  nativeTurnId: z.string().min(1).max(1024),
  bindingGeneration: z.number().int().positive(),
  executorId: z.string().min(1).max(1024),
  frameId: z.string().uuid(),
  nativeMessageId: z.string().min(1).max(512),
})
export type NativeBackgroundReportIdentity = z.infer<typeof nativeBackgroundReportIdentitySchema>
export const nativeBackgroundReportSchema = nativeBackgroundReportIdentitySchema.extend({
  text: z.string().min(1),
})
export type NativeBackgroundReport = z.infer<typeof nativeBackgroundReportSchema>

export const normalizedAgentEventSchema = z.discriminatedUnion('type', [
  z.strictObject({
    ...agentEvent,
    type: z.literal('run.speed.resolved'),
    requested: z.enum(['native', 'standard', 'fast']),
    speed: z.enum(['standard', 'fast']).optional(),
    detail: z.string().max(512).optional(),
  }),
  z.strictObject({
    ...turnEvent,
    type: z.literal('collaboration.plan'),
    nativeId: z.string().min(1).max(1024),
    text: z.string(),
  }),
  z.strictObject({
    ...turnEvent,
    type: z.literal('collaboration.review'),
    verdict: collaborationReviewVerdictSchema,
    questions: collaborationQuestionsSchema.optional(),
    findings: collaborationReviewFindingsListSchema.optional(),
    findingsMeta: collaborationReviewFindingsMetaSchema.optional(),
  }),
  z.strictObject({ ...agentEvent, type: z.literal('session.started'), nativeSessionId: opaqueId }),
  z.strictObject({
    ...agentEvent,
    type: z.literal('run.model.resolved'),
    model: z.string().trim().min(1).max(160),
    effort: z.string().trim().min(1).max(80).nullable().optional(),
  }),
  z.strictObject({
    ...agentEvent,
    type: z.literal('session.title.updated'),
    title: z.string().trim().min(1).max(120),
    origin: z.literal('turn_result').optional(),
  }),
  z.strictObject({ ...turnEvent, type: z.literal('turn.started') }),
  z.strictObject({
    ...turnEvent,
    type: z.literal('peer.assistance.requested'),
    proposalId: z.string().uuid(),
    targetAgentId: agentId,
    kind: z.enum(['supplement', 'fact_check', 'challenge', 'review']),
    reason: z.string().trim().min(1).max(240).optional(),
  }),
  z.strictObject({
    ...turnEvent,
    type: z.literal('reasoning.summary.delta'),
    activityId: opaqueId,
    text: z.string(),
  }),
  z.strictObject({
    ...turnEvent,
    type: z.literal('reasoning.summary.completed'),
    activityId: opaqueId,
    text: z.string(),
  }),
  z.strictObject({
    ...turnEvent,
    type: z.literal('tool.started'),
    toolCallId: opaqueId,
    toolName: z.string().trim().min(1).max(120),
    title: z.string().trim().min(1).max(160),
    detail: z.string().trim().max(500).optional(),
    /** One-way SHA-256 hex digest of bounded real tool arguments (never contains raw args). */
    argSignature: z
      .string()
      .regex(/^[a-f0-9]{64}$/u)
      .optional(),
  }),
  z.strictObject({
    ...turnEvent,
    type: z.literal('tool.completed'),
    toolCallId: opaqueId,
    toolName: z.string().trim().min(1).max(120),
    title: z.string().trim().min(1).max(160),
    detail: z.string().trim().max(500).optional(),
    outcome: z.enum(['completed', 'failed', 'interrupted']),
  }),
  z.strictObject({
    ...turnEvent,
    type: z.literal('text.delta'),
    // Stable Pact identity for the Run's one logical visible answer.
    outputId: opaqueId,
    text: z.string(),
  }),
  z.strictObject({
    ...turnEvent,
    type: z.literal('text.completed'),
    outputId: opaqueId,
    // Authoritative snapshot of the whole logical answer. Adapters merge
    // provider-native assistant items before crossing this seam.
    text: z.string(),
    // UTF-16 start of the last visible native item in this exact snapshot.
    finalSegmentOffset: z.number().int().nonnegative().optional(),
  }),
  z.strictObject({
    ...turnEvent,
    type: z.literal('interaction.requested'),
    // Codex request ID when present; otherwise assigned by the Adapter.
    requestId: opaqueId,
    category: z.enum(['approval', 'question']),
  }),
  z.strictObject({
    ...turnEvent,
    type: z.literal('run.usage.updated'),
    usage: runUsageMetricsSchema,
    compacted: z.boolean().optional(),
  }),
  z.strictObject({
    ...turnEvent,
    type: z.literal('run.steps.updated'),
    steps: runProgressStepsSchema,
  }),
  z.strictObject({
    ...turnEvent,
    type: z.literal('run.compaction'),
    phase: z.enum(['started', 'completed']),
  }),
  z.strictObject({
    ...turnEvent,
    type: z.literal('turn.completed'),
    outcome: z.enum(['completed', 'interrupted', 'failed']),
  }),
  z.strictObject({
    ...agentEvent,
    type: z.literal('unrecognized'),
    nativeType: opaqueId,
    turnId: opaqueId.optional(),
  }),
])

export type NormalizedAgentEvent = z.infer<typeof normalizedAgentEventSchema>

/** Projection identity shared by stream coalescing and atomic-batch validation. */
export function conversationStreamDeltaKey(
  event: Extract<NormalizedAgentEvent, { type: 'text.delta' | 'reasoning.summary.delta' }>,
): string {
  return event.type === 'text.delta' ? 'text' : `reasoning:${event.activityId}`
}
