import { z } from 'zod'

export const MAX_REVIEW_FINDINGS = 24
export const MAX_REVIEW_FINDINGS_SCAN = 64
export const MAX_REVIEW_FINDINGS_BYTES = 24 * 1024
export const MAX_REVIEW_INPUT_RAW_BYTES = 64 * 1024
export const MAX_REVIEW_FINDING_TITLE_CHARS = 240
export const MAX_REVIEW_FINDING_TITLE_BYTES = 720
export const MAX_REVIEW_FINDING_BODY_CHARS = 2000
export const MAX_REVIEW_FINDING_BODY_BYTES = 6 * 1024
export const MAX_REVIEW_FINDING_RECOMMENDATION_CHARS = 1200
export const MAX_REVIEW_FINDING_RECOMMENDATION_BYTES = 3600
export const MAX_REVIEW_FINDING_FILE_PATH_CHARS = 1024
export const TARGETED_REPAIR_DOC_BYTES = 32 * 1024
export const TARGETED_REPAIR_PROTOCOL = 'targeted-review-repair-v1' as const
export const TARGETED_REPAIR_PROMPT_BYTES = 1024

const utf8Encoder = new TextEncoder()
const utf8Bytes = (value: string): number => utf8Encoder.encode(value).byteLength

export const REVIEW_FINDING_SEVERITIES = ['critical', 'high', 'medium', 'low'] as const
export const reviewFindingSeveritySchema = z.enum(REVIEW_FINDING_SEVERITIES)
export type ReviewFindingSeverity = z.infer<typeof reviewFindingSeveritySchema>

const SEVERITY_RANK: Record<ReviewFindingSeverity, number> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
}

const FINDING_ID_PATTERN = /^f(?:[1-9]|1[0-9]|2[0-4])$/u
export const reviewFindingIdSchema = z.string().regex(FINDING_ID_PATTERN)
export const selectedReviewFindingIdsSchema = z
  .array(reviewFindingIdSchema)
  .min(1)
  .max(MAX_REVIEW_FINDINGS)
  .refine((ids) => new Set(ids).size === ids.length, 'Selected finding IDs must be unique.')
const CONTROL_CHAR_PATTERN = /\p{Cc}/u
const WINDOWS_DRIVE_PATTERN = /^[a-zA-Z]:/u
const FILE_URI_SCHEME_PATTERN = /^file:/iu

function parseReviewFindingSeverity(raw: unknown): ReviewFindingSeverity | undefined {
  if (typeof raw !== 'string') return undefined
  switch (raw.trim().toLowerCase()) {
    case 'critical':
      return 'critical'
    case 'high':
      return 'high'
    case 'medium':
      return 'medium'
    case 'low':
      return 'low'
    default:
      return undefined
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Normalize a model-supplied file path into a canonical project-relative POSIX path.
 * Rejects absolute paths, Windows drives, backslashes, control characters, empty segments,
 * and "." / ".." traversal segments (leading "./" prefixes are stripped before validation).
 */
export function normalizeReviewFindingPath(raw: string): string | undefined {
  let candidate = raw.trim()
  if (
    candidate.length === 0 ||
    candidate.length > MAX_REVIEW_FINDING_FILE_PATH_CHARS ||
    candidate.includes('\\') ||
    CONTROL_CHAR_PATTERN.test(candidate)
  ) {
    return undefined
  }
  while (candidate.startsWith('./')) {
    candidate = candidate.slice(2)
  }
  if (
    candidate.length === 0 ||
    candidate !== candidate.trim() ||
    candidate.startsWith('/') ||
    WINDOWS_DRIVE_PATTERN.test(candidate) ||
    FILE_URI_SCHEME_PATTERN.test(candidate)
  ) {
    return undefined
  }
  const segments = candidate.split('/')
  if (segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..')) {
    return undefined
  }
  return candidate
}

/** Checks that a raw `submit_review` payload fits within the 64 KiB wire request ceiling. */
export function isCollaborationReviewRawWithinBudget(raw: unknown): boolean {
  try {
    const encoded = JSON.stringify(raw)
    return encoded !== undefined && utf8Bytes(encoded) <= MAX_REVIEW_INPUT_RAW_BYTES
  } catch {
    return false
  }
}

export function isValidReviewFindingRelativePath(file: string): boolean {
  const normalized = normalizeReviewFindingPath(file)
  return normalized !== undefined && normalized === file
}

/** Surrogate-safe UTF-16 character and UTF-8 byte truncation for review finding text fields. */
export function truncateReviewFindingText(
  raw: string,
  maxChars: number,
  maxBytes: number,
  options?: { singleLine?: boolean },
): string | undefined {
  const cleaned = options?.singleLine ? raw.replace(/[\r\n]+/gu, ' ').trim() : raw.trim()
  if (cleaned.length === 0) return undefined
  if (cleaned.length <= maxChars && utf8Bytes(cleaned) <= maxBytes) {
    return cleaned
  }
  const ellipsis = '…'
  const ellipsisBytes = utf8Bytes(ellipsis)
  const targetChars = Math.max(1, maxChars - ellipsis.length)
  const targetBytes = Math.max(1, maxBytes - ellipsisBytes)

  let low = 0
  let high = Math.min(cleaned.length, targetChars)
  while (low < high) {
    let mid = Math.ceil((low + high) / 2)
    if (mid > 0 && cleaned.charCodeAt(mid - 1) >= 0xd800 && cleaned.charCodeAt(mid - 1) <= 0xdbff) {
      mid -= 1
    }
    if (mid <= low) {
      // Single surrogate pair at low..low+2; check if it fits.
      const pairEnd = Math.min(cleaned.length, low + 2)
      if (pairEnd <= targetChars && utf8Bytes(cleaned.slice(0, pairEnd)) <= targetBytes) {
        low = pairEnd
      }
      break
    }
    if (utf8Bytes(cleaned.slice(0, mid)) <= targetBytes) {
      low = mid
    } else {
      high = mid - 1
    }
  }
  let cut = low
  if (cut > 0 && cleaned.charCodeAt(cut - 1) >= 0xd800 && cleaned.charCodeAt(cut - 1) <= 0xdbff) {
    cut -= 1
  }
  const prefix = cleaned.slice(0, cut).trimEnd()
  const result = prefix.length > 0 ? `${prefix}${ellipsis}` : `${cleaned.slice(0, cut)}${ellipsis}`
  return result.length > 0 ? result : undefined
}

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

interface SanitizedFindingCandidate {
  severity: ReviewFindingSeverity
  blocking: boolean
  title: string
  body: string
  recommendation?: string
  confidence?: number
  location?: ReviewFindingLocation
  locationIssue?: 'invalid_location'
  originalIndex: number
}

function sanitizeFindingLocation(rawLocation: unknown): {
  location?: ReviewFindingLocation
  locationIssue?: 'invalid_location'
} {
  if (rawLocation === undefined || rawLocation === null) {
    return {}
  }
  if (!isPlainObject(rawLocation)) {
    return { locationIssue: 'invalid_location' }
  }
  const rawFile = rawLocation.file
  const rawStart = rawLocation.startLine
  const rawEnd = rawLocation.endLine
  if (typeof rawFile !== 'string') {
    return { locationIssue: 'invalid_location' }
  }
  const file = normalizeReviewFindingPath(rawFile)
  if (!file) {
    return { locationIssue: 'invalid_location' }
  }
  if (typeof rawStart !== 'number' || !Number.isSafeInteger(rawStart) || rawStart < 1) {
    return { locationIssue: 'invalid_location' }
  }
  const resolvedEnd = rawEnd === undefined || rawEnd === null ? rawStart : rawEnd
  if (
    typeof resolvedEnd !== 'number' ||
    !Number.isSafeInteger(resolvedEnd) ||
    resolvedEnd < rawStart
  ) {
    return { locationIssue: 'invalid_location' }
  }
  return {
    location: {
      file,
      startLine: rawStart,
      endLine: resolvedEnd,
    },
  }
}

export function reviewFindingsJsonBytes(findings: readonly CollaborationReviewFinding[]): number {
  return utf8Bytes(JSON.stringify(findings))
}

export const collaborationReviewFindingsListSchema = z
  .array(collaborationReviewFindingSchema)
  .min(1)
  .max(MAX_REVIEW_FINDINGS)
  .refine(
    (findings) => reviewFindingsJsonBytes(findings) <= MAX_REVIEW_FINDINGS_BYTES,
    'Review findings exceed their 24 KiB budget.',
  )

/**
 * Checks whether ANY item in `rawFindings` (including items past `MAX_REVIEW_FINDINGS_SCAN`)
 * is a valid blocking finding (`severity`, `blocking === true`, non-empty `title` and `body`),
 * ensuring display truncation can never hide a blocking defect on `verdict: 'accepted'`.
 */
export function hasValidBlockingReviewFinding(rawFindings: unknown): boolean {
  if (!Array.isArray(rawFindings)) return false
  for (const rawItem of rawFindings) {
    if (!isPlainObject(rawItem) || rawItem.blocking !== true) continue
    if (!parseReviewFindingSeverity(rawItem.severity)) continue
    if (
      typeof rawItem.title === 'string' &&
      rawItem.title.replace(/[\r\n]+/gu, ' ').trim().length > 0 &&
      typeof rawItem.body === 'string' &&
      rawItem.body.trim().length > 0
    ) {
      return true
    }
  }
  return false
}

/**
 * Pure, deterministic, zero-FS sanitizer for raw model-supplied `findings`.
 * Never throws or blocks review settlement: invalid items are dropped (counted),
 * invalid locations are stripped with `locationIssue: 'invalid_location'`,
 * surviving items are priority-sorted BEFORE enforcing item & 24 KiB byte caps,
 * and deterministic IDs `f1..fN` are assigned in fixed property order.
 */
export function sanitizeReviewFindings(rawFindings: unknown): {
  findings?: CollaborationReviewFinding[]
  findingsMeta?: CollaborationReviewFindingsMeta
} {
  if (!Array.isArray(rawFindings) || rawFindings.length === 0) {
    return {}
  }
  let truncated = rawFindings.length > MAX_REVIEW_FINDINGS_SCAN
  const scanCount = Math.min(rawFindings.length, MAX_REVIEW_FINDINGS_SCAN)
  let droppedCount = 0
  const candidates: SanitizedFindingCandidate[] = []

  for (let index = 0; index < scanCount; index += 1) {
    const rawItem = rawFindings[index]
    if (!isPlainObject(rawItem)) {
      droppedCount += 1
      continue
    }
    const severity = parseReviewFindingSeverity(rawItem.severity)
    if (!severity) {
      droppedCount += 1
      continue
    }
    if (typeof rawItem.blocking !== 'boolean') {
      droppedCount += 1
      continue
    }
    const title =
      typeof rawItem.title === 'string'
        ? truncateReviewFindingText(
            rawItem.title,
            MAX_REVIEW_FINDING_TITLE_CHARS,
            MAX_REVIEW_FINDING_TITLE_BYTES,
            { singleLine: true },
          )
        : undefined
    const body =
      typeof rawItem.body === 'string'
        ? truncateReviewFindingText(
            rawItem.body,
            MAX_REVIEW_FINDING_BODY_CHARS,
            MAX_REVIEW_FINDING_BODY_BYTES,
          )
        : undefined
    if (!title || !body) {
      droppedCount += 1
      continue
    }
    const recommendation =
      typeof rawItem.recommendation === 'string'
        ? truncateReviewFindingText(
            rawItem.recommendation,
            MAX_REVIEW_FINDING_RECOMMENDATION_CHARS,
            MAX_REVIEW_FINDING_RECOMMENDATION_BYTES,
          )
        : undefined
    const confidence =
      typeof rawItem.confidence === 'number' &&
      Number.isFinite(rawItem.confidence) &&
      rawItem.confidence >= 0 &&
      rawItem.confidence <= 1
        ? Math.round(rawItem.confidence * 1000) / 1000 + 0
        : undefined
    const locationResult = sanitizeFindingLocation(rawItem.location)

    candidates.push({
      severity,
      blocking: rawItem.blocking,
      title,
      body,
      ...(recommendation !== undefined ? { recommendation } : {}),
      ...(confidence !== undefined ? { confidence } : {}),
      ...(locationResult.location !== undefined ? { location: locationResult.location } : {}),
      ...(locationResult.locationIssue !== undefined
        ? { locationIssue: locationResult.locationIssue }
        : {}),
      originalIndex: index,
    })
  }

  candidates.sort(
    (left, right) =>
      Number(right.blocking) - Number(left.blocking) ||
      SEVERITY_RANK[right.severity] - SEVERITY_RANK[left.severity] ||
      left.originalIndex - right.originalIndex,
  )

  const kept: CollaborationReviewFinding[] = []
  let currentBytes = 2 // "[]"
  for (const candidate of candidates) {
    if (kept.length >= MAX_REVIEW_FINDINGS) {
      truncated = true
      break
    }
    const finding: CollaborationReviewFinding = {
      id: `f${kept.length + 1}`,
      severity: candidate.severity,
      blocking: candidate.blocking,
      title: candidate.title,
      body: candidate.body,
      ...(candidate.recommendation !== undefined
        ? { recommendation: candidate.recommendation }
        : {}),
      ...(candidate.confidence !== undefined ? { confidence: candidate.confidence } : {}),
      ...(candidate.location !== undefined ? { location: candidate.location } : {}),
      ...(candidate.locationIssue !== undefined ? { locationIssue: candidate.locationIssue } : {}),
    }
    const itemBytes = utf8Bytes(JSON.stringify(finding))
    const nextBytes = kept.length === 0 ? 2 + itemBytes : currentBytes + 1 + itemBytes
    if (nextBytes > MAX_REVIEW_FINDINGS_BYTES) {
      truncated = true
      break
    }
    kept.push(finding)
    currentBytes = nextBytes
  }

  const findingsMeta = truncated || droppedCount > 0 ? { truncated, droppedCount } : undefined
  return {
    ...(kept.length > 0 ? { findings: kept } : {}),
    ...(findingsMeta !== undefined ? { findingsMeta } : {}),
  }
}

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

export const collaborationReviewVerdictSchema = z.enum([
  'accepted',
  'changes_requested',
  'needs_user',
  'incomplete',
])
export type CollaborationReviewVerdict = z.infer<typeof collaborationReviewVerdictSchema>
const questionOptionSchema = z.strictObject({
  label: z.string().trim().min(1).max(160),
  description: z.string().trim().max(512).optional(),
})
const questionShape = {
  prompt: z.string().trim().min(1).max(2048),
  selection: z.enum(['single', 'multiple']),
  options: z.array(questionOptionSchema).min(2).max(6).optional(),
}
export const collaborationQuestionsSchema = z
  .array(z.strictObject(questionShape))
  .min(1)
  .max(3)
  .refine(
    (value) => new TextEncoder().encode(JSON.stringify(value)).byteLength <= 8 * 1024,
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

const collaborationReviewCoreInputSchema = z
  .strictObject({
    verdict: collaborationReviewVerdictSchema,
    questions: collaborationQuestionsSchema.optional(),
  })
  .refine(
    (value) => (value.verdict === 'needs_user') === Boolean(value.questions),
    'Provide questions exactly when the verdict is needs_user.',
  )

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

const REVIEW_INPUT_ALLOWED_KEYS = new Set(['verdict', 'questions', 'findings'])

/**
 * Strictly validates `verdict`, `questions`, and top-level keys (rejecting forged host keys
 * like `actor`), then deterministically sanitizes optional `findings` with zero FS I/O and
 * per-item fault tolerance so malformed findings never block review settlement.
 */
export function parseCollaborationReviewInput(
  raw: unknown,
): { ok: true; data: CollaborationReviewObservation } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Invalid review verdict payload.' }
  }
  for (const key of Object.keys(raw)) {
    if (!REVIEW_INPUT_ALLOWED_KEYS.has(key)) {
      return { ok: false, error: `Unexpected field "${key}" in submit_review payload.` }
    }
  }
  const coreInput: Record<string, unknown> = { verdict: Reflect.get(raw, 'verdict') }
  const rawQuestions: unknown = Reflect.get(raw, 'questions')
  if (rawQuestions !== undefined) {
    coreInput.questions = rawQuestions
  }
  const core = collaborationReviewCoreInputSchema.safeParse(coreInput)
  if (!core.success) {
    return { ok: false, error: core.error.issues[0]?.message ?? 'Invalid review verdict payload.' }
  }
  const rawFindings: unknown = Reflect.get(raw, 'findings')
  if (core.data.verdict === 'accepted' && hasValidBlockingReviewFinding(rawFindings)) {
    return {
      ok: false,
      error:
        'Accepted reviews cannot include blocking findings; use changes_requested or set blocking to false.',
    }
  }
  const sanitized = sanitizeReviewFindings(rawFindings)
  if (core.data.verdict === 'accepted' && sanitized.findings?.some((finding) => finding.blocking)) {
    return {
      ok: false,
      error:
        'Accepted reviews cannot include blocking findings; use changes_requested or set blocking to false.',
    }
  }
  const observation: CollaborationReviewObservation = {
    verdict: core.data.verdict,
    ...(core.data.questions !== undefined ? { questions: core.data.questions } : {}),
    ...(sanitized.findings !== undefined ? { findings: sanitized.findings } : {}),
    ...(sanitized.findingsMeta !== undefined ? { findingsMeta: sanitized.findingsMeta } : {}),
  }
  return { ok: true, data: collaborationReviewObservationSchema.parse(observation) }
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

/**
 * Single shared raw-input admission gate for `submit_review` across MCP tool handlers
 * and native event projectors: enforces the 64 KiB raw payload ceiling before delegating
 * to `parseCollaborationReviewInput` so tool receipts and projected observations agree.
 */
export function admitCollaborationReviewInput(
  raw: unknown,
): { ok: true; data: CollaborationReviewObservation } | { ok: false; error: string } {
  if (!isCollaborationReviewRawWithinBudget(raw)) {
    return { ok: false, error: 'submit_review payload exceeds 64 KiB.' }
  }
  return parseCollaborationReviewInput(raw)
}
