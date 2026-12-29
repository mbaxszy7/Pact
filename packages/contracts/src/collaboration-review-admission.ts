import type {
  CollaborationReviewFinding,
  CollaborationReviewFindingsMeta,
  CollaborationReviewObservation,
  ReviewFindingLocation,
  ReviewFindingSeverity,
  CollaborationQuestions,
} from './review-findings.js'

import { utf8ByteLength } from './utf8.js'

export type { CollaborationReviewObservation } from './review-findings.js'
export type { CollaborationInputObservation } from './collaboration-schemas.js'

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

export const REVIEW_FINDING_SEVERITIES = ['critical', 'high', 'medium', 'low'] as const

const SEVERITY_RANK: Record<ReviewFindingSeverity, number> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
}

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
    return encoded !== undefined && utf8ByteLength(encoded) <= MAX_REVIEW_INPUT_RAW_BYTES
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
  if (cleaned.length <= maxChars && utf8ByteLength(cleaned) <= maxBytes) {
    return cleaned
  }
  const ellipsis = '…'
  const ellipsisBytes = utf8ByteLength(ellipsis)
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
      if (pairEnd <= targetChars && utf8ByteLength(cleaned.slice(0, pairEnd)) <= targetBytes) {
        low = pairEnd
      }
      break
    }
    if (utf8ByteLength(cleaned.slice(0, mid)) <= targetBytes) {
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
  return utf8ByteLength(JSON.stringify(findings))
}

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
    const itemBytes = utf8ByteLength(JSON.stringify(finding))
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

export const REVIEW_VERDICTS = [
  'accepted',
  'changes_requested',
  'needs_user',
  'incomplete',
] as const
export const QUESTION_LIMITS = {
  count: 3,
  prompt: 2048,
  options: 6,
  label: 160,
  description: 512,
  bytes: 8 * 1024,
} as const

function parseQuestions(raw: unknown): CollaborationQuestions | undefined {
  if (!Array.isArray(raw) || !raw.length || raw.length > QUESTION_LIMITS.count) return undefined
  const result: CollaborationQuestions = []
  for (const question of raw) {
    if (
      !isPlainObject(question) ||
      Object.keys(question).some(
        (key) => key !== 'prompt' && key !== 'selection' && key !== 'options',
      )
    )
      return undefined
    const { prompt, selection, options } = question
    if (
      typeof prompt !== 'string' ||
      !prompt.trim() ||
      prompt.trim().length > QUESTION_LIMITS.prompt ||
      (selection !== 'single' && selection !== 'multiple')
    )
      return undefined
    const entry: CollaborationQuestions[number] = { prompt: prompt.trim(), selection }
    if (options !== undefined) {
      if (!Array.isArray(options) || options.length < 2 || options.length > QUESTION_LIMITS.options)
        return undefined
      entry.options = []
      for (const option of options) {
        if (
          !isPlainObject(option) ||
          Object.keys(option).some((key) => key !== 'label' && key !== 'description')
        )
          return undefined
        const { label, description } = option
        if (
          typeof label !== 'string' ||
          !label.trim() ||
          label.trim().length > QUESTION_LIMITS.label ||
          (description !== undefined &&
            (typeof description !== 'string' ||
              description.trim().length > QUESTION_LIMITS.description))
        )
          return undefined
        entry.options.push({
          label: label.trim(),
          ...(description !== undefined ? { description: description.trim() } : {}),
        })
      }
    }
    result.push(entry)
  }
  return result
}

const REVIEW_INPUT_ALLOWED_KEYS = new Set(['verdict', 'questions', 'findings'])

/**
 * Strictly validates `verdict`, `questions`, and top-level keys (rejecting forged host keys
 * like `actor`), then deterministically sanitizes optional `findings` with zero FS I/O and
 * per-item fault tolerance so malformed findings never block review settlement.
 */
export function parseCollaborationReviewInput(
  raw: unknown,
  describeInvalidInput?: (verdict: unknown, questions: unknown) => string | undefined,
): { ok: true; data: CollaborationReviewObservation } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Invalid review verdict payload.' }
  }
  for (const key of Object.keys(raw)) {
    if (!REVIEW_INPUT_ALLOWED_KEYS.has(key)) {
      return { ok: false, error: `Unexpected field "${key}" in submit_review payload.` }
    }
  }
  const rawVerdict: unknown = Reflect.get(raw, 'verdict')
  const rawQuestions: unknown = Reflect.get(raw, 'questions')
  const verdict = REVIEW_VERDICTS.find((value) => value === rawVerdict)
  const questions = parseQuestions(rawQuestions)
  if (!verdict || (rawQuestions !== undefined && !questions)) {
    return {
      ok: false,
      error:
        describeInvalidInput?.(rawVerdict, rawQuestions) ??
        (verdict ? 'Invalid review questions.' : 'Invalid review verdict payload.'),
    }
  }
  if (questions && utf8ByteLength(JSON.stringify(questions)) > QUESTION_LIMITS.bytes)
    return {
      ok: false,
      error:
        'Questions exceed 8 KiB. Ask fewer or shorter questions without truncating the report.',
    }
  if ((verdict === 'needs_user') !== Boolean(questions)) {
    return { ok: false, error: 'Provide questions exactly when the verdict is needs_user.' }
  }
  const rawFindings: unknown = Reflect.get(raw, 'findings')
  if (verdict === 'accepted' && hasValidBlockingReviewFinding(rawFindings)) {
    return {
      ok: false,
      error:
        'Accepted reviews cannot include blocking findings; use changes_requested or set blocking to false.',
    }
  }
  const sanitized = sanitizeReviewFindings(rawFindings)
  if (verdict === 'accepted' && sanitized.findings?.some((finding) => finding.blocking)) {
    return {
      ok: false,
      error:
        'Accepted reviews cannot include blocking findings; use changes_requested or set blocking to false.',
    }
  }
  const observation: CollaborationReviewObservation = {
    verdict,
    ...(questions !== undefined ? { questions } : {}),
    ...(sanitized.findings !== undefined ? { findings: sanitized.findings } : {}),
    ...(sanitized.findingsMeta !== undefined ? { findingsMeta: sanitized.findingsMeta } : {}),
  }
  return { ok: true, data: observation }
}

/**
 * Single shared raw-input admission gate for `submit_review` across MCP tool handlers
 * and native event projectors: enforces the 64 KiB raw payload ceiling before delegating
 * to `parseCollaborationReviewInput` so tool receipts and projected observations agree.
 */
export function admitCollaborationReviewInput(
  raw: unknown,
  describeInvalidInput?: (verdict: unknown, questions: unknown) => string | undefined,
): { ok: true; data: CollaborationReviewObservation } | { ok: false; error: string } {
  if (!isCollaborationReviewRawWithinBudget(raw)) {
    return { ok: false, error: 'submit_review payload exceeds 64 KiB.' }
  }
  return parseCollaborationReviewInput(raw, describeInvalidInput)
}
