import { z } from 'zod'

export const MESSAGE_ANCHOR_TEXT_BASIS = 'markdown-visible-v2' as const
export const MAX_COMMENT_QUOTE_LENGTH = 20_000
/** A metadata page, never a limit on the durable members of one Send. */
export const MAX_COMMENTS_PER_MESSAGE = 24

const commentBodySchema = z.string().trim().min(1).max(20_000)
const optionalCommentBodySchema = z.string().trim().max(20_000)
const quoteSchema = z.string().min(1).max(MAX_COMMENT_QUOTE_LENGTH)

export const messageCommentAnchorSchema = z
  .strictObject({
    type: z.literal('message'),
    messageId: z.string().uuid(),
    // A native plan artifact belongs to its original Run, independent of the answer body.
    plan: z
      .strictObject({ runId: z.string().uuid(), version: z.number().int().positive() })
      .optional(),
    report: z
      .strictObject({
        runId: z.string().uuid(),
        target: z.strictObject({ type: z.literal('summary') }),
      })
      .optional(),
    contentHash: z.string().regex(/^[a-f\d]{64}$/iu),
    textBasis: z.enum(['markdown-visible-v1', MESSAGE_ANCHOR_TEXT_BASIS, 'plain-visible-v1']),
    startOffset: z.number().int().nonnegative(),
    endOffset: z.number().int().positive(),
    quote: quoteSchema,
  })
  .refine((anchor) => anchor.endOffset > anchor.startOffset, {
    message: 'Message anchor range is invalid.',
    path: ['endOffset'],
  })
  .refine((anchor) => !(anchor.plan && anchor.report), 'A Comment has one immutable source.')
export type MessageCommentAnchor = z.infer<typeof messageCommentAnchorSchema>

export const fileCommentAnchorSchema = z
  .strictObject({
    type: z.literal('file'),
    trail: z
      // Match code-trail.ts bounds without importing its workspace dependency graph.
      .strictObject({
        trailId: z.string().uuid(),
        stepId: z.string().uuid().optional(),
        trailTitle: z.string().trim().min(1).max(120).optional(),
        stepNumber: z.number().int().min(1).max(12).optional(),
        totalSteps: z.number().int().min(1).max(12).optional(),
        stepTitle: z.string().trim().min(1).max(80).optional(),
        stepBody: z.string().trim().min(1).max(1600).optional(),
      })
      .superRefine(({ trailTitle, totalSteps, stepId, stepNumber, stepTitle, stepBody }, ctx) => {
        const noStepDetails =
          stepNumber === undefined && stepTitle === undefined && stepBody === undefined
        if (trailTitle === undefined && totalSteps === undefined && noStepDetails) return
        if (trailTitle !== undefined && totalSteps !== undefined) {
          if (stepId === undefined && noStepDetails) return
          if (
            stepId !== undefined &&
            stepNumber !== undefined &&
            stepNumber <= totalSteps &&
            stepTitle !== undefined &&
            stepBody !== undefined
          )
            return
        }
        ctx.addIssue({ code: 'custom', message: 'Invalid Code Trail snapshot.' })
      })
      .optional(),
    path: z
      .string()
      .min(1)
      .max(4096)
      .refine((path) => !path.includes('\\'), {
        message: 'File comment paths must use project-relative forward slashes.',
      }),
    contentHash: z.string().regex(/^[a-f\d]{64}$/iu),
    startLine: z.number().int().positive(),
    startColumn: z.number().int().positive(),
    endLine: z.number().int().positive(),
    endColumn: z.number().int().positive(),
    quote: quoteSchema,
  })
  .refine(
    (anchor) =>
      anchor.endLine > anchor.startLine ||
      (anchor.endLine === anchor.startLine && anchor.endColumn > anchor.startColumn),
    { message: 'File comment range is invalid.', path: ['endColumn'] },
  )
export type FileCommentAnchor = z.infer<typeof fileCommentAnchorSchema>

const FILE_CONTENT_HASH_PATTERN = /^[a-f\d]{64}$/iu

/**
 * Extracts the exact quoted slice for a `FileCommentAnchor` range using normalized LF line
 * indexing (`1`-based inclusive lines, `1`-based column offsets). Shared by anchor builders
 * and `ProjectFileReader.validateCommentAnchor` so built anchors always match validation.
 */
export function extractFileCommentQuote(
  content: string,
  range: Pick<FileCommentAnchor, 'startLine' | 'startColumn' | 'endLine' | 'endColumn'>,
): string | undefined {
  if (
    !Number.isSafeInteger(range.startLine) ||
    !Number.isSafeInteger(range.startColumn) ||
    !Number.isSafeInteger(range.endLine) ||
    !Number.isSafeInteger(range.endColumn)
  ) {
    return undefined
  }
  const lines = content.replace(/\r\n?/gu, '\n').split('\n')
  if (
    range.startLine < 1 ||
    range.endLine < range.startLine ||
    range.startLine > lines.length ||
    range.endLine > lines.length
  ) {
    return undefined
  }
  const start = lines[range.startLine - 1]
  const end = lines[range.endLine - 1]
  if (
    start === undefined ||
    end === undefined ||
    range.startColumn < 1 ||
    range.endColumn < 1 ||
    range.startColumn > start.length + 1 ||
    range.endColumn > end.length + 1
  ) {
    return undefined
  }
  if (range.startLine === range.endLine) {
    if (range.endColumn <= range.startColumn) return undefined
    return start.slice(range.startColumn - 1, range.endColumn - 1)
  }
  return [
    start.slice(range.startColumn - 1),
    ...lines.slice(range.startLine, range.endLine - 1),
    end.slice(0, range.endColumn - 1),
  ].join('\n')
}

export type FileLineRangeAnchorResult =
  | { ok: true; anchor: FileCommentAnchor; quoteTruncated: boolean }
  | {
      ok: false
      reason: 'external_file' | 'empty_file' | 'line_out_of_range' | 'invalid_path'
      message: string
    }

/**
 * Builds a schema-valid `FileCommentAnchor` from a live project file snapshot and 1-based
 * inclusive line range (`startLine..endLine`). Handles single empty lines (expanding across
 * an adjacent newline so the quote is non-empty), rejects 0-byte or external files honestly,
 * and narrows ranges exceeding `MAX_COMMENT_QUOTE_LENGTH` deterministically on surrogate-safe
 * boundaries so the anchor always passes `ProjectFileReader.validateCommentAnchor`.
 */
export function buildFileLineRangeCommentAnchor(
  file: {
    relativePath: string
    anchorPath?: string | undefined
    content: string
    contentHash: string
    isExternal?: boolean | undefined
  },
  startLine: number,
  endLine?: number,
  options?: { pathSeparator?: '/' | '\\' | undefined },
): FileLineRangeAnchorResult {
  if (file.isExternal) {
    return {
      ok: false,
      reason: 'external_file',
      message: 'File Comments must refer to a file inside this Project.',
    }
  }
  const path =
    file.anchorPath !== undefined
      ? file.anchorPath
      : options?.pathSeparator === '\\'
        ? file.relativePath.replace(/\\/gu, '/')
        : undefined
  if (
    !path ||
    path.length > 4096 ||
    path.includes('\\') ||
    !FILE_CONTENT_HASH_PATTERN.test(file.contentHash)
  ) {
    return {
      ok: false,
      reason: 'invalid_path',
      message: 'This file path or content hash cannot be anchored for a comment.',
    }
  }
  if (file.content.length === 0) {
    return {
      ok: false,
      reason: 'empty_file',
      message: 'Cannot create a file comment on an empty file.',
    }
  }
  const lines = file.content.replace(/\r\n?/gu, '\n').split('\n')
  const resolvedEnd = endLine ?? startLine
  if (
    !Number.isSafeInteger(startLine) ||
    !Number.isSafeInteger(resolvedEnd) ||
    startLine < 1 ||
    resolvedEnd < startLine ||
    resolvedEnd > lines.length
  ) {
    return {
      ok: false,
      reason: 'line_out_of_range',
      message: `The requested line range is outside this ${lines.length}-line file.`,
    }
  }

  let sLine = startLine
  let sCol = 1
  let eLine = resolvedEnd
  let eCol = lines[eLine - 1]!.length + 1

  // Single empty line: expand across an adjacent newline so quote is non-empty and valid.
  if (sLine === eLine && eCol === 1) {
    if (eLine < lines.length) {
      eLine = sLine + 1
      eCol = 1
    } else if (sLine > 1) {
      sLine = eLine - 1
      sCol = lines[sLine - 1]!.length + 1
      eCol = 1
    }
  }

  let quote = extractFileCommentQuote(file.content, {
    startLine: sLine,
    startColumn: sCol,
    endLine: eLine,
    endColumn: eCol,
  })
  let quoteTruncated = false

  if (quote && quote.length > MAX_COMMENT_QUOTE_LENGTH) {
    quoteTruncated = true
    let curLine = sLine
    let curStartIdx = sCol - 1
    let remaining = MAX_COMMENT_QUOTE_LENGTH
    while (curLine <= eLine) {
      const lineText = lines[curLine - 1]!
      const available = lineText.length - curStartIdx
      if (available >= remaining) {
        let cut = curStartIdx + remaining
        if (
          cut > curStartIdx &&
          cut < lineText.length &&
          lineText.charCodeAt(cut - 1) >= 0xd800 &&
          lineText.charCodeAt(cut - 1) <= 0xdbff &&
          lineText.charCodeAt(cut) >= 0xdc00 &&
          lineText.charCodeAt(cut) <= 0xdfff
        ) {
          cut -= 1
        }
        eLine = curLine
        eCol = cut + 1
        break
      }
      remaining -= available
      if (curLine === eLine || remaining === 0) {
        eLine = curLine
        eCol = lineText.length + 1
        break
      }
      // Consume the '\n' joining curLine and curLine + 1.
      remaining -= 1
      curLine += 1
      curStartIdx = 0
      if (remaining === 0) {
        eLine = curLine
        eCol = 1
        break
      }
    }
    quote = extractFileCommentQuote(file.content, {
      startLine: sLine,
      startColumn: sCol,
      endLine: eLine,
      endColumn: eCol,
    })
  }

  const parsed = fileCommentAnchorSchema.safeParse({
    type: 'file',
    path,
    contentHash: file.contentHash,
    startLine: sLine,
    startColumn: sCol,
    endLine: eLine,
    endColumn: eCol,
    quote: quote ?? '',
  })
  if (!parsed.success) {
    return {
      ok: false,
      reason: 'line_out_of_range',
      message: 'Could not construct a valid comment anchor for this line range.',
    }
  }
  return { ok: true, anchor: parsed.data, quoteTruncated }
}

const creatableCommentAnchorSchema = z.discriminatedUnion('type', [
  messageCommentAnchorSchema,
  fileCommentAnchorSchema,
])
export const cutoffMessageCommentAnchorSchema = z
  .strictObject({
    type: z.literal('cutoff_message'),
    sourceSessionId: z.string().uuid(),
    cutoffId: z.string().uuid(),
    messageId: z.string().uuid(),
    textBasis: z
      .enum(['markdown-visible-v1', MESSAGE_ANCHOR_TEXT_BASIS, 'plain-visible-v1'])
      .optional(),
    quote: quoteSchema,
    startOffset: z.number().int().nonnegative(),
    endOffset: z.number().int().positive(),
    contentSha256: z.string().regex(/^[a-f\d]{64}$/iu),
  })
  .refine((anchor) => anchor.endOffset > anchor.startOffset, {
    message: 'Cutoff message anchor range is invalid.',
    path: ['endOffset'],
  })
export type CutoffMessageCommentAnchor = z.infer<typeof cutoffMessageCommentAnchorSchema>
export const unavailableCommentAnchorSchema = z.strictObject({
  type: z.literal('unavailable'),
  quote: z.string().max(MAX_COMMENT_QUOTE_LENGTH),
  reason: z.string().min(1).max(512),
})
export const commentAnchorSchema = z.discriminatedUnion('type', [
  messageCommentAnchorSchema,
  fileCommentAnchorSchema,
  cutoffMessageCommentAnchorSchema,
  unavailableCommentAnchorSchema,
])
export type CommentAnchor = z.infer<typeof commentAnchorSchema>

/** Retired sources remain readable snapshots; this does not restore their capabilities. */
export function storedCommentAnchor(value: unknown): CommentAnchor {
  const current = commentAnchorSchema.safeParse(value)
  if (current.success) return current.data
  const quote =
    value && typeof value === 'object' && 'quote' in value && typeof value.quote === 'string'
      ? value.quote
      : ''
  return unavailableCommentAnchorSchema.parse({
    type: 'unavailable',
    quote,
    reason: 'This saved source cannot be opened in this version. Its original record is preserved.',
  })
}

function refineAnchoredCommentBody(
  value: { body: string; anchor: CommentAnchor },
  context: z.RefinementCtx,
): void {
  if (
    value.anchor.type !== 'cutoff_message' &&
    value.anchor.type !== 'unavailable' &&
    value.body.length === 0
  ) {
    context.addIssue({
      code: 'custom',
      message: 'Comment body is required.',
      path: ['body'],
    })
  }
}

const anchoredCommentBaseSchema = z.strictObject({
  id: z.string().uuid(),
  sessionId: z.string().uuid(),
  body: optionalCommentBodySchema,
  anchor: commentAnchorSchema,
  status: z.enum(['draft', 'sent']),
  position: z.number().int().nonnegative(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  sentWithMessageId: z.string().uuid().optional(),
})

export const anchoredCommentSchema =
  anchoredCommentBaseSchema.superRefine(refineAnchoredCommentBody)
export type AnchoredComment = z.infer<typeof anchoredCommentSchema>

export const anchoredCommentSummarySchema = anchoredCommentBaseSchema
  .pick({ id: true, body: true, anchor: true })
  .superRefine(refineAnchoredCommentBody)

export const commentDraftSaveInputSchema = z.discriminatedUnion('mode', [
  z.strictObject({
    mode: z.literal('create'),
    requestId: z.string().uuid().optional(),
    sessionId: z.string().uuid(),
    commentId: z.string().uuid(),
    expectedCommentsRevision: z.number().int().nonnegative(),
    body: commentBodySchema,
    anchor: creatableCommentAnchorSchema,
  }),
  z.strictObject({
    mode: z.literal('edit'),
    requestId: z.string().uuid().optional(),
    sessionId: z.string().uuid(),
    commentId: z.string().uuid(),
    expectedCommentsRevision: z.number().int().nonnegative(),
    body: commentBodySchema,
  }),
])
export type CommentDraftSaveInput = z.infer<typeof commentDraftSaveInputSchema>

export const commentDraftRemoveInputSchema = z.strictObject({
  sessionId: z.string().uuid(),
  commentId: z.string().uuid(),
  expectedCommentsRevision: z.number().int().nonnegative(),
})
export type CommentDraftRemoveInput = z.infer<typeof commentDraftRemoveInputSchema>

export const commentSourceResolutionSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('resolved'),
    commentId: z.string().uuid(),
    anchor: commentAnchorSchema,
  }),
  z.strictObject({
    status: z.literal('outdated'),
    commentId: z.string().uuid(),
    quote: quoteSchema,
    reason: z.string().min(1),
  }),
  z.strictObject({
    status: z.literal('unavailable'),
    commentId: z.string().uuid(),
    quote: z.string().max(MAX_COMMENT_QUOTE_LENGTH),
    reason: z.string().min(1),
  }),
])
export type CommentSourceResolution = z.infer<typeof commentSourceResolutionSchema>
