import { z } from 'zod'

import {
  admitCollaborationReviewInput as admitReview,
  parseCollaborationReviewInput as parseReview,
  MAX_REVIEW_FINDINGS,
  MAX_REVIEW_FINDINGS_SCAN,
  MAX_REVIEW_FINDINGS_BYTES,
  MAX_REVIEW_FINDING_TITLE_CHARS,
  MAX_REVIEW_FINDING_BODY_CHARS,
  MAX_REVIEW_FINDING_RECOMMENDATION_CHARS,
  MAX_REVIEW_FINDING_FILE_PATH_CHARS,
  REVIEW_FINDING_SEVERITIES,
  isValidReviewFindingRelativePath,
  reviewFindingsJsonBytes,
  REVIEW_VERDICTS,
  QUESTION_LIMITS,
} from './collaboration-review-admission.js'
import { jsonUtf8WithinBytes } from './utf8.js'

export * from './collaboration-review-admission.js'

export const TARGETED_REPAIR_DOC_BYTES = 32 * 1024
export const TARGETED_REPAIR_PROTOCOL = 'targeted-review-repair-v1' as const
export const TARGETED_REPAIR_PROMPT_BYTES = 1024

export const reviewFindingSeveritySchema = z.enum(REVIEW_FINDING_SEVERITIES)
export type ReviewFindingSeverity = z.infer<typeof reviewFindingSeveritySchema>

const FINDING_ID_PATTERN = /^f(?:[1-9]|1[0-9]|2[0-4])$/u
export const reviewFindingIdSchema = z.string().regex(FINDING_ID_PATTERN)
export const selectedReviewFindingIdsSchema = z
  .array(reviewFindingIdSchema)
  .min(1)
  .max(MAX_REVIEW_FINDINGS)
  .refine((ids) => new Set(ids).size === ids.length, 'Selected finding IDs must be unique.')
export const reviewFindingLocationSchema = z
  .strictObject({
    file: z
      .string()
      .min(1)
      .max(MAX_REVIEW_FINDING_FILE_PATH_CHARS)
      .refine(
        isValidReviewFindingRelativePath,
        'Finding path must be a canonical project-relative forward-slash path.',
      ),
    startLine: z.number().int().positive(),
    endLine: z.number().int().positive(),
  })
  .refine((value) => value.endLine >= value.startLine, 'endLine must be >= startLine.')
export type ReviewFindingLocation = z.infer<typeof reviewFindingLocationSchema>

/** Normalized finding captured in workflow observations before filesystem verification. */
export const collaborationReviewFindingSchema = z
  .strictObject({
    id: z.string().regex(FINDING_ID_PATTERN),
    severity: reviewFindingSeveritySchema,
    blocking: z.boolean(),
    title: z.string().min(1).max(MAX_REVIEW_FINDING_TITLE_CHARS),
    body: z.string().min(1).max(MAX_REVIEW_FINDING_BODY_CHARS),
    recommendation: z.string().min(1).max(MAX_REVIEW_FINDING_RECOMMENDATION_CHARS).optional(),
    confidence: z.number().min(0).max(1).optional(),
    location: reviewFindingLocationSchema.optional(),
    locationIssue: z.literal('invalid_location').optional(),
  })
  .refine(
    (value) => !(value.location && value.locationIssue),
    'A finding cannot carry both a valid location and locationIssue.',
  )
export type CollaborationReviewFinding = z.infer<typeof collaborationReviewFindingSchema>

export const collaborationReviewFindingsMetaSchema = z
  .strictObject({
    truncated: z.boolean(),
    droppedCount: z.number().int().nonnegative().max(MAX_REVIEW_FINDINGS_SCAN),
  })
  .refine(
    (value) => value.truncated || value.droppedCount > 0,
    'findingsMeta is only present when findings were truncated or dropped.',
  )
export type CollaborationReviewFindingsMeta = z.infer<typeof collaborationReviewFindingsMetaSchema>

export const reviewFindingLocationStatusSchema = z.enum(['none', 'unverified', 'invalid_location'])
export type ReviewFindingLocationStatus = z.infer<typeof reviewFindingLocationStatusSchema>

/** Durable settled finding persisted in workflow_review_findings and projected to UI. */
export const settledReviewFindingSchema = z.strictObject({
  id: z.string().regex(FINDING_ID_PATTERN),
  severity: reviewFindingSeveritySchema,
  blocking: z.boolean(),
  title: z.string().min(1).max(MAX_REVIEW_FINDING_TITLE_CHARS),
  body: z.string().min(1).max(MAX_REVIEW_FINDING_BODY_CHARS),
  recommendation: z.string().min(1).max(MAX_REVIEW_FINDING_RECOMMENDATION_CHARS).optional(),
  confidence: z.number().min(0).max(1).optional(),
  location: reviewFindingLocationSchema.optional(),
  locationStatus: reviewFindingLocationStatusSchema,
  changedAfterReview: z.boolean().optional(),
})
export type SettledReviewFinding = z.infer<typeof settledReviewFindingSchema>
export const settledReviewFindingsSchema = z
  .array(settledReviewFindingSchema)
  .max(MAX_REVIEW_FINDINGS)

export const reviewFindingsCurrencySchema = z.enum([
  'current',
  'superseded_by_changes',
  'superseded_by_restore',
  'historical',
])
export type ReviewFindingsCurrency = z.infer<typeof reviewFindingsCurrencySchema>

export const reviewFindingsWorkspaceStateSchema = z.enum(['available', 'worktree_removed'])
export type ReviewFindingsWorkspaceState = z.infer<typeof reviewFindingsWorkspaceStateSchema>

export const reviewFindingsSummarySchema = z.strictObject({
  runId: z.string().uuid(),
  totalCount: z.number().int().nonnegative().max(MAX_REVIEW_FINDINGS),
  blockingCount: z.number().int().nonnegative().max(MAX_REVIEW_FINDINGS),
  truncated: z.boolean(),
  droppedCount: z.number().int().nonnegative().max(MAX_REVIEW_FINDINGS_SCAN),
})
export type ReviewFindingsSummary = z.infer<typeof reviewFindingsSummarySchema>

/** Frozen host document recording the exact selected/unselected scope of a targeted repair turn. */
export const targetedReviewRepairDocumentSchema = z.strictObject({
  version: z.literal(TARGETED_REPAIR_PROTOCOL),
  reviewRunId: z.string().uuid(),
  reviewStage: z.enum(['plan_review', 'code_review']),
  selectedFindingIds: selectedReviewFindingIdsSchema,
  unselectedFindingIds: z.array(reviewFindingIdSchema).max(MAX_REVIEW_FINDINGS),
  selectedFindings: z.array(settledReviewFindingSchema).min(1).max(MAX_REVIEW_FINDINGS),
})
export type TargetedReviewRepairDocument = z.infer<typeof targetedReviewRepairDocumentSchema>

/**
 * Pure declarative Gemini/Codex-compatible wire schema for structured findings.
 * Contains no `.nullable()`, `anyOf`/`oneOf`, `.transform()`, or strict per-item bounds
 * so `.toJSONSchema()` satisfies Gemini/Codex declarations and never blocks review settlement.
 */
export const reviewFindingLocationWireSchema = z.object({
  file: z.string().describe('Project-relative forward-slash file path (no leading slash or "..").'),
  startLine: z.number().describe('1-based inclusive start line number.'),
  endLine: z
    .number()
    .optional()
    .describe('1-based inclusive end line number (defaults to startLine).'),
})

export const reviewFindingWireSchema = z.object({
  severity: reviewFindingSeveritySchema.describe(
    'Finding severity: critical, high, medium, or low.',
  ),
  blocking: z
    .boolean()
    .describe('True only when this finding blocks acceptance in a reachable scenario.'),
  title: z.string().describe('Concise single-line defect summary (<= 240 chars).'),
  body: z.string().describe('Concrete trigger, checked evidence, and consequence (<= 2000 chars).'),
  recommendation: z
    .string()
    .optional()
    .describe('Smallest concrete change that resolves the finding (<= 1200 chars).'),
  confidence: z.number().optional().describe('Optional confidence score from 0 to 1.'),
  location: reviewFindingLocationWireSchema
    .optional()
    .describe(
      'Optional project-relative file and 1-based line range. Omit for plan or architecture findings.',
    ),
})

/**
 * Claude SDK pre-validates tool inputs with Zod before invoking handlers.
 * Preserve structured object descriptions while permitting arbitrary malformed per-item values
 * (null items, stringified numbers, array/object optional fields, extra keys, non-object locations)
 * without mutating raw inputs so a single model quirk never rejects `submit_review` before Pact's
 * shared raw-budget check and tolerant sanitizer run.
 */
export const reviewFindingLocationClaudeWireSchema = z.union([
  z.looseObject({
    file: z
      .unknown()
      .optional()
      .describe('Project-relative forward-slash file path (no leading slash or "..").'),
    startLine: z.unknown().optional().describe('1-based inclusive start line number.'),
    endLine: z
      .unknown()
      .optional()
      .describe('1-based inclusive end line number (defaults to startLine).'),
  }),
  z.unknown(),
])

export const reviewFindingClaudeWireSchema = z.union([
  z.looseObject({
    severity: z.unknown().optional().describe('Finding severity: critical, high, medium, or low.'),
    blocking: z
      .unknown()
      .optional()
      .describe('True only when this finding blocks acceptance in a reachable scenario.'),
    title: z.unknown().optional().describe('Concise single-line defect summary (<= 240 chars).'),
    body: z
      .unknown()
      .optional()
      .describe('Concrete trigger, checked evidence, and consequence (<= 2000 chars).'),
    recommendation: z
      .unknown()
      .optional()
      .describe('Smallest concrete change that resolves the finding (<= 1200 chars).'),
    confidence: z.unknown().optional().describe('Optional confidence score from 0 to 1.'),
    location: reviewFindingLocationClaudeWireSchema
      .optional()
      .describe(
        'Optional project-relative file and 1-based line range. Omit for plan or architecture findings.',
      ),
  }),
  z.unknown(),
])

export const collaborationReviewFindingsListSchema = z
  .array(collaborationReviewFindingSchema)
  .min(1)
  .max(MAX_REVIEW_FINDINGS)
  .refine(
    (findings) => reviewFindingsJsonBytes(findings) <= MAX_REVIEW_FINDINGS_BYTES,
    'Review findings exceed their 24 KiB budget.',
  )

/** Convert normalized pre-settlement findings into initial durable settled findings. */
export function buildInitialSettledReviewFindings(
  findings: readonly CollaborationReviewFinding[],
): SettledReviewFinding[] {
  return findings.map((finding) => {
    const locationStatus: ReviewFindingLocationStatus = finding.location
      ? 'unverified'
      : finding.locationIssue === 'invalid_location'
        ? 'invalid_location'
        : 'none'
    return {
      id: finding.id,
      severity: finding.severity,
      blocking: finding.blocking,
      title: finding.title,
      body: finding.body,
      ...(finding.recommendation !== undefined ? { recommendation: finding.recommendation } : {}),
      ...(finding.confidence !== undefined ? { confidence: finding.confidence } : {}),
      ...(finding.location !== undefined ? { location: finding.location } : {}),
      locationStatus,
    }
  })
}

export const collaborationReviewVerdictSchema = z.enum(REVIEW_VERDICTS)
export type CollaborationReviewVerdict = z.infer<typeof collaborationReviewVerdictSchema>
const questionOptionSchema = z.strictObject({
  label: z.string().trim().min(1).max(QUESTION_LIMITS.label),
  description: z.string().trim().max(QUESTION_LIMITS.description).optional(),
})
const questionShape = {
  prompt: z.string().trim().min(1).max(QUESTION_LIMITS.prompt),
  selection: z.enum(['single', 'multiple']),
  options: z.array(questionOptionSchema).min(2).max(QUESTION_LIMITS.options).optional(),
}
export const collaborationQuestionsSchema = z
  .array(z.strictObject(questionShape))
  .min(1)
  .max(QUESTION_LIMITS.count)
  .refine(
    (value) => jsonUtf8WithinBytes(value, QUESTION_LIMITS.bytes),
    'Questions exceed 8 KiB. Ask fewer or shorter questions without truncating the report.',
  )
export type CollaborationQuestions = z.infer<typeof collaborationQuestionsSchema>
export const collaborationDecisionQuestionsSchema = z
  .array(
    z.strictObject({
      ...questionShape,
      id: z.string().regex(/^q[1-3]$/u),
      options: z
        .array(questionOptionSchema.extend({ id: z.string().regex(/^o[1-6]$/u) }))
        .min(2)
        .max(6)
        .optional(),
    }),
  )
  .min(1)
  .max(3)
  .refine(
    (questions) =>
      questions.every(
        (question, index) =>
          question.id === `q${index + 1}` &&
          (!question.options ||
            question.options.every((option, optionIndex) => option.id === `o${optionIndex + 1}`)),
      ) &&
      collaborationQuestionsSchema.safeParse(
        questions.map(({ id: _id, options, ...question }) => ({
          ...question,
          ...(options ? { options: options.map(({ id: _optionId, ...option }) => option) } : {}),
        })),
      ).success,
    'Decision questions must preserve their bounded source order.',
  )
export type CollaborationDecisionQuestions = z.infer<typeof collaborationDecisionQuestionsSchema>
export function bindCollaborationQuestions(
  questions: CollaborationQuestions | undefined,
): CollaborationDecisionQuestions | undefined {
  return questions?.map(({ options, ...question }, index) => ({
    ...question,
    id: `q${index + 1}`,
    ...(options
      ? {
          options: options.map((option, optionIndex) => ({ ...option, id: `o${optionIndex + 1}` })),
        }
      : {}),
  }))
}

/**
 * Pure declarative wire schema for Codex/Agy `.toJSONSchema()` tool declarations.
 * Keeps `findings` free of `.nullable()`, `anyOf`/`oneOf`, `.transform()`, and strict per-item bounds
 * while staying strict on top-level keys (`verdict`, `questions`, `findings`).
 */
export const collaborationReviewWireInputSchema = z.strictObject({
  verdict: collaborationReviewVerdictSchema,
  questions: collaborationQuestionsSchema.optional(),
  findings: z
    .array(reviewFindingWireSchema)
    .optional()
    .describe(
      'Optional structured adversarial review findings (up to 24 prioritized items; keep concise so the request stays well under 64 KiB). Always still include the complete natural-language review report.',
    ),
})

const claudeRawQuestionOptionSchema = z.strictObject({
  label: z.string(),
  description: z.string().optional(),
})
const claudeRawQuestionSchema = z.strictObject({
  prompt: z.string(),
  selection: z.enum(['single', 'multiple']),
  options: z.array(claudeRawQuestionOptionSchema).optional(),
})

/**
 * Claude SDK `registerTool` input schema for `submit_review`.
 * Preserves raw input strings (no `.trim()`), rejects unknown top-level/question keys via
 * `strictObject`, and puts `z.unknown()` first in `findings` so Zod passes the raw finding
 * payload through untouched (no object reconstruction or own-key stripping before the 64 KiB
 * raw budget check) while `tools/list` still advertises the full finding property descriptions.
 */
export const collaborationReviewClaudeInputSchema = z.strictObject({
  verdict: collaborationReviewVerdictSchema,
  questions: z.array(claudeRawQuestionSchema).optional(),
  findings: z
    .union([z.unknown(), z.array(reviewFindingClaudeWireSchema)])
    .optional()
    .describe(
      'Optional structured adversarial review findings (up to 24 prioritized items; keep concise so the request stays well under 64 KiB). Always still include the complete natural-language review report.',
    ),
})

/** Stored observations may predate question forms and findings; new tool submissions validate both. */
export const collaborationReviewObservationSchema = z
  .strictObject({
    verdict: collaborationReviewVerdictSchema,
    questions: collaborationQuestionsSchema.optional(),
    findings: collaborationReviewFindingsListSchema.optional(),
    findingsMeta: collaborationReviewFindingsMetaSchema.optional(),
  })
  .refine(
    (value) => !(value.verdict === 'accepted' && value.findings?.some((f) => f.blocking)),
    'Accepted reviews cannot include blocking findings; use changes_requested or set blocking to false.',
  )
export type CollaborationReviewObservation = z.infer<typeof collaborationReviewObservationSchema>

/** Strict normalized review submission schema (verdict + questions + normalized findings). */
export const collaborationReviewInputSchema = collaborationReviewObservationSchema.refine(
  (value) => (value.verdict === 'needs_user') === Boolean(value.questions),
  'Provide questions exactly when the verdict is needs_user.',
)

// MCP callers receive the original field-specific diagnostics on malformed inputs.
// Native projectors only consume admitted data and don't need a schema runtime.
function describeInvalidReviewInput(verdict: unknown, questions: unknown) {
  const result = collaborationReviewWireInputSchema.safeParse({ verdict, questions })
  return result.error?.issues[0]?.message
}

export function parseCollaborationReviewInput(raw: unknown) {
  return parseReview(raw, describeInvalidReviewInput)
}

export function admitCollaborationReviewInput(raw: unknown) {
  return admitReview(raw, describeInvalidReviewInput)
}

export const reviewFindingsRepairDispatchSchema = z
  .strictObject({
    runId: z.string().uuid(),
    actor: z.enum(['claude', 'codex', 'agy']),
    scope: z.enum(['all', 'subset']),
    selectedFindingIds: selectedReviewFindingIdsSchema.optional(),
    status: z.enum(['running', 'completed', 'failed', 'stopped']),
  })
  .refine(
    (value) =>
      value.scope === 'subset'
        ? Boolean(value.selectedFindingIds?.length)
        : value.selectedFindingIds === undefined,
    'selectedFindingIds is required exactly when scope is "subset".',
  )
export type ReviewFindingsRepairDispatch = z.infer<typeof reviewFindingsRepairDispatchSchema>
