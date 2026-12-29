import { z } from 'zod'

import { utf8ByteLength } from './utf8.js'
import { workspaceContentHashSchema } from './workspace-changes.js'

export const CODE_TRAIL_MAX_STEPS = 12
export const CODE_TRAIL_MAX_INPUT_BYTES = 32 * 1024
export const CODE_TRAIL_SUMMARY_MAX_BYTES = 2560
export const CODE_TRAIL_MAX_THREADS = 64
export const CODE_TRAIL_REPLY_EXCERPT_MAX_CHARS = 800
export const CODE_TRAIL_READ_MAX_BYTES = 64 * 1024

const bytes = (value: unknown) => utf8ByteLength(JSON.stringify(value))
const title = z.string().trim().min(1).max(120)
const stepTitle = z.string().trim().min(1).max(80)
const mode = z.enum(['explore', 'changes'])
const scope = z.enum(['session', 'uncommitted', 'files'])
const viewMode = z.enum(['diff', 'file'])
const line = z.number().int().positive()
const filePath = z
  .string()
  .min(1)
  .max(4096)
  .refine(
    (path) =>
      path === path.trim() &&
      !/^(?:[a-z][a-z\d+.-]*:|~)/iu.test(path) &&
      !/[\\\0\r\n]/u.test(path) &&
      path
        .split('/')
        .every(
          (part) => part !== '' && part !== '.' && part !== '..' && part.toLowerCase() !== '.git',
        ),
    'Use a relative workspace file path with forward slashes.',
  )
const range = { startLine: line, endLine: line }
const ordered = (step: { startLine: number; endLine: number }) => step.endLine >= step.startLine
const rangeError = { message: 'endLine must be at least startLine.', path: ['endLine'] }
const step = { title: stepTitle, body: z.string().trim().min(1).max(1600), filePath, ...range }

export const presentCodeTrailToolInputSchema = z
  .strictObject({
    title,
    mode: mode.optional(),
    scope: scope.optional(),
    steps: z
      .array(
        z
          .strictObject({
            ...step,
            viewMode: viewMode.optional(),
            anchorSnippet: z.string().max(1200).optional(),
          })
          .refine(ordered, rangeError),
      )
      .min(1)
      .max(CODE_TRAIL_MAX_STEPS),
  })
  .refine((value) => bytes(value) <= CODE_TRAIL_MAX_INPUT_BYTES, 'Code Trail exceeds 32 KiB.')
export type PresentCodeTrailToolInput = z.infer<typeof presentCodeTrailToolInputSchema>

const identity = {
  trailId: z.string().uuid(),
  segmentOrdinal: z.number().int().nonnegative(),
  title,
  mode,
  scope,
}
export const codeTrailStepSchema = z
  .strictObject({
    stepId: z.string().uuid(),
    ...step,
    viewMode,
    contentHash: workspaceContentHashSchema,
  })
  .refine(ordered, rangeError)
export type CodeTrailStep = z.infer<typeof codeTrailStepSchema>
export const codeTrailSchema = z
  .strictObject({
    ...identity,
    createdAt: z.string().datetime(),
    steps: z.array(codeTrailStepSchema).min(1).max(CODE_TRAIL_MAX_STEPS),
  })
  .refine((value) => bytes(value) <= CODE_TRAIL_READ_MAX_BYTES - 1024)
export type CodeTrail = z.infer<typeof codeTrailSchema>

export const codeTrailSummaryStepSchema = z
  .strictObject({
    stepId: z.string().uuid(),
    title: stepTitle,
    filePath: z.string().min(1).max(4096),
    ...range,
    viewMode,
  })
  .refine(ordered, rangeError)
export type CodeTrailSummaryStep = z.infer<typeof codeTrailSummaryStepSchema>
export const codeTrailSummarySchema = z
  .strictObject({
    ...identity,
    fileCount: z.number().int().min(1).max(CODE_TRAIL_MAX_STEPS).optional(),
    steps: z.array(codeTrailSummaryStepSchema).min(1).max(CODE_TRAIL_MAX_STEPS),
  })
  .refine((value) => bytes(value) <= CODE_TRAIL_SUMMARY_MAX_BYTES)
export type CodeTrailSummary = z.infer<typeof codeTrailSummarySchema>

const clip = (text: string, limit: number, suffix = false) => {
  if (text.length <= limit) return text
  const chars = Array.from(text)
  if (chars.length <= limit) return text
  if (limit <= 1) return '…'
  return suffix ? '…' + chars.slice(1 - limit).join('') : chars.slice(0, limit - 1).join('') + '…'
}

// Directory paths are display-only. Resolve clicks by stepId against the full trail.
export function projectCodeTrailSummary(trail: CodeTrail): CodeTrailSummary {
  const fileCount = new Set(trail.steps.map((s) => s.filePath)).size
  for (const limit of [4096, 80, 48, 32, 20, 12, 8, 4, 1]) {
    const summary = {
      trailId: trail.trailId,
      fileCount,
      segmentOrdinal: trail.segmentOrdinal,
      mode: trail.mode,
      scope: trail.scope,
      title: clip(trail.title, limit),
      steps: trail.steps.map((entry) => ({
        stepId: entry.stepId,
        title: clip(entry.title, limit),
        filePath: clip(entry.filePath, limit, true),
        viewMode: entry.viewMode,
        startLine: entry.startLine,
        endLine: entry.endLine,
      })),
    }
    if (bytes(summary) <= CODE_TRAIL_SUMMARY_MAX_BYTES) return summary
  }
  throw new Error('Code Trail directory exceeds its byte budget.')
}

export const readCodeTrailInputSchema = z.strictObject({
  sessionId: z.string().uuid(),
  runId: z.string().uuid().optional(),
  trailId: z.string().uuid(),
})
export type ReadCodeTrailInput = z.infer<typeof readCodeTrailInputSchema>
export const codeTrailThreadItemSchema = z
  .strictObject({
    commentId: z.string().uuid(),
    sentWithMessageId: z.string().uuid(),
    stepId: z.string().uuid().optional(),
    filePath: z.string().min(1).max(4096),
    ...range,
    contentHash: workspaceContentHashSchema,
    questionBody: z.string(),
    assistantMessageId: z.string().uuid().optional(),
    assistantReplyExcerpt: z.string().max(CODE_TRAIL_REPLY_EXCERPT_MAX_CHARS).optional(),
    createdAt: z.string().datetime(),
  })
  .refine(ordered, rangeError)
export type CodeTrailThreadItem = z.infer<typeof codeTrailThreadItemSchema>
export const readCodeTrailResultSchema = z
  .strictObject({
    trail: codeTrailSchema,
    threads: z.array(codeTrailThreadItemSchema).max(CODE_TRAIL_MAX_THREADS),
    hasOlder: z.boolean(),
  })
  .refine((value) => bytes(value) < CODE_TRAIL_READ_MAX_BYTES)
export type ReadCodeTrailResult = z.infer<typeof readCodeTrailResultSchema>
