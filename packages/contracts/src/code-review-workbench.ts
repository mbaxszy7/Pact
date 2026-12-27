import { z } from 'zod'

import { workspaceContentHashSchema } from './workspace-changes.js'

export const PROJECT_DIRECTORY_LIST_DEFAULT_LIMIT = 500
export const PROJECT_DIRECTORY_LIST_MAX_LIMIT = 500
export const CODE_REVIEW_MAX_DECISIONS_PER_SCOPE = 2048
export const CODE_REVIEW_MAX_SYMBOL_CANDIDATES = 12
export const CODE_REVIEW_SYMBOL_SEARCH_TIMEOUT_MS = 1_500
export const CODE_REVIEW_SYMBOL_SEARCH_MAX_BYTES = 128 * 1024

export const codeReviewScopeKeySchema = z
  .string()
  .min(1)
  .max(256)
  .regex(
    /^(?:baseline:[a-f0-9-]{36}|uncommitted:(?:[a-f\d]{40}(?:[a-f\d]{24})?|unborn))$/u,
    'Invalid code review scope key.',
  )
export type CodeReviewScopeKey = z.infer<typeof codeReviewScopeKeySchema>

export const projectDirectoryRelativePathSchema = z
  .string()
  .max(4096)
  .refine(
    (value) =>
      value === '' ||
      (!value.startsWith('/') &&
        !/^[A-Za-z][A-Za-z0-9+.-]*:/u.test(value) &&
        !value.endsWith('/') &&
        !value.includes('\\') &&
        !value.includes('\0') &&
        value
          .split('/')
          .every(
            (segment) =>
              segment.length > 0 &&
              segment !== '.' &&
              segment !== '..' &&
              segment.toLowerCase() !== '.git',
          )),
    'Invalid relative directory path.',
  )

export const projectDirectoryListInputSchema = z.strictObject({
  sessionId: z.string().uuid(),
  relativePath: projectDirectoryRelativePathSchema.optional(),
  includeIgnored: z.boolean().optional(),
  cursor: z.string().min(1).max(255).optional(),
  limit: z.number().int().min(1).max(PROJECT_DIRECTORY_LIST_MAX_LIMIT).optional(),
})
export type ProjectDirectoryListInput = z.infer<typeof projectDirectoryListInputSchema>

export const projectDirectoryEntrySchema = z.strictObject({
  name: z.string().min(1).max(255),
  relativePath: z.string().min(1).max(4096),
  kind: z.enum(['directory', 'file']),
  ignored: z.boolean(),
  size: z.number().int().nonnegative().optional(),
})
export type ProjectDirectoryEntry = z.infer<typeof projectDirectoryEntrySchema>

export const projectDirectoryListResultSchema = z.strictObject({
  sessionId: z.string().uuid(),
  scopeRootLabel: z.string().min(1).max(255),
  relativePath: projectDirectoryRelativePathSchema,
  entries: z.array(projectDirectoryEntrySchema).max(PROJECT_DIRECTORY_LIST_MAX_LIMIT),
  nextCursor: z.string().min(1).max(255).nullable(),
  truncated: z.boolean(),
})
export type ProjectDirectoryListResult = z.infer<typeof projectDirectoryListResultSchema>

export const workspaceReviewDecisionValueSchema = z.enum(['accepted', 'rejected', 'pending'])
export type WorkspaceReviewDecisionValue = z.infer<typeof workspaceReviewDecisionValueSchema>

export const workspaceReviewDecisionSchema = z.strictObject({
  sessionId: z.string().uuid(),
  scopeKey: codeReviewScopeKeySchema,
  filePath: z.string().min(1).max(4096),
  hunkKey: z.string().min(1).max(128),
  decision: workspaceReviewDecisionValueSchema,
  baseHash: workspaceContentHashSchema.nullable(),
  modifiedHash: workspaceContentHashSchema.nullable(),
  updatedAt: z.string().datetime(),
})
export type WorkspaceReviewDecision = z.infer<typeof workspaceReviewDecisionSchema>

export const codeReviewDecisionsListInputSchema = z.strictObject({
  sessionId: z.string().uuid(),
  scopeKey: codeReviewScopeKeySchema,
})
export type CodeReviewDecisionsListInput = z.infer<typeof codeReviewDecisionsListInputSchema>

export const codeReviewDecisionsListResultSchema = z.strictObject({
  sessionId: z.string().uuid(),
  scopeKey: codeReviewScopeKeySchema,
  decisions: z.array(workspaceReviewDecisionSchema).max(CODE_REVIEW_MAX_DECISIONS_PER_SCOPE),
  unqueuedDraftCounts: z
    .strictObject({
      total: z.number().int().nonnegative(),
      file: z.number().int().nonnegative(),
      chat: z.number().int().nonnegative(),
    })
    .optional(),
})
export type CodeReviewDecisionsListResult = z.infer<typeof codeReviewDecisionsListResultSchema>

export const codeReviewDecisionSetInputSchema = z.strictObject({
  sessionId: z.string().uuid(),
  scopeKey: codeReviewScopeKeySchema,
  filePath: z.string().min(1).max(4096),
  hunkKeys: z.array(z.string().min(1).max(128)).min(1).max(512),
  decision: workspaceReviewDecisionValueSchema,
  baseHash: workspaceContentHashSchema.nullable(),
  modifiedHash: workspaceContentHashSchema.nullable(),
})
export type CodeReviewDecisionSetInput = z.infer<typeof codeReviewDecisionSetInputSchema>

export const codeReviewDecisionSetResultSchema = z.strictObject({
  sessionId: z.string().uuid(),
  scopeKey: codeReviewScopeKeySchema,
  filePath: z.string().min(1).max(4096),
  decisions: z.array(workspaceReviewDecisionSchema).max(CODE_REVIEW_MAX_DECISIONS_PER_SCOPE),
})
export type CodeReviewDecisionSetResult = z.infer<typeof codeReviewDecisionSetResultSchema>

export const codeReviewDecisionsClearInputSchema = z.strictObject({
  sessionId: z.string().uuid(),
  scopeKey: codeReviewScopeKeySchema.optional(),
  filePath: z.string().min(1).max(4096).optional(),
})
export type CodeReviewDecisionsClearInput = z.infer<typeof codeReviewDecisionsClearInputSchema>

export const codeReviewDecisionsClearResultSchema = z.strictObject({
  clearedCount: z.number().int().nonnegative(),
})
export type CodeReviewDecisionsClearResult = z.infer<typeof codeReviewDecisionsClearResultSchema>

export const workspaceHunkRejectScopeSchema = z.enum(['session', 'uncommitted'])
export type WorkspaceHunkRejectScope = z.infer<typeof workspaceHunkRejectScopeSchema>

export const workspaceHunkRejectInputSchema = z
  .strictObject({
    sessionId: z.string().uuid(),
    scope: workspaceHunkRejectScopeSchema,
    scopeKey: codeReviewScopeKeySchema,
    path: z.string().min(1).max(4096),
    hunkKey: z.string().min(1).max(128).optional(),
    wholeFile: z.boolean().optional(),
    origStartLine: z.number().int().min(1),
    origLineCount: z.number().int().min(0),
    modStartLine: z.number().int().min(1),
    modLineCount: z.number().int().min(0),
    expectedBeforeSha256: workspaceContentHashSchema.nullable(),
    expectedLiveSha256: workspaceContentHashSchema.nullable(),
    expectedLiveExecutable: z.boolean().optional(),
    hunkBeforeSha256: workspaceContentHashSchema.optional(),
    hunkAfterSha256: workspaceContentHashSchema.optional(),
    expectedCommentsRevision: z.number().int().nonnegative().optional(),
    discardOverlappingDraftCommentIds: z.array(z.string().uuid()).max(128).optional(),
  })
  .refine((input) => input.wholeFile || input.origLineCount > 0 || input.modLineCount > 0, {
    message: 'A partial reject requires a non-empty hunk.',
    path: ['modLineCount'],
  })
  .refine(
    (input) =>
      !input.discardOverlappingDraftCommentIds?.length ||
      input.expectedCommentsRevision !== undefined,
    {
      message: 'Discarding draft comments requires the confirmed comments revision.',
      path: ['expectedCommentsRevision'],
    },
  )
  .refine(
    (input) =>
      Boolean(input.wholeFile) ||
      (input.hunkBeforeSha256 !== undefined && input.hunkAfterSha256 !== undefined),
    {
      message: 'Hunk before/after hashes are required for partial hunk rejection.',
      path: ['hunkBeforeSha256'],
    },
  )
export type WorkspaceHunkRejectInput = z.infer<typeof workspaceHunkRejectInputSchema>

export const workspaceHunkOverlapCommentSchema = z.strictObject({
  id: z.string().uuid(),
  startLine: z.number().int().positive(),
  endLine: z.number().int().positive(),
  bodyPreview: z.string().max(160),
})
export type WorkspaceHunkOverlapComment = z.infer<typeof workspaceHunkOverlapCommentSchema>

export const workspaceHunkRejectResultSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('applied'),
    path: z.string().min(1).max(4096),
    newLiveSha256: workspaceContentHashSchema.nullable(),
    discardedCommentIds: z.array(z.string().uuid()).max(128),
    reanchoredCommentCount: z.number().int().nonnegative(),
    commentsRevision: z.number().int().nonnegative().optional(),
  }),
  z.strictObject({
    status: z.literal('confirm_comment_discard'),
    path: z.string().min(1).max(4096),
    commentsRevision: z.number().int().nonnegative(),
    overlappingDraftCommentIds: z.array(z.string().uuid()).min(1).max(128),
    overlappingComments: z.array(workspaceHunkOverlapCommentSchema).min(1).max(128),
  }),
])
export type WorkspaceHunkRejectResult = z.infer<typeof workspaceHunkRejectResultSchema>

export const workspaceSymbolIdentifierSchema = z
  .string()
  .regex(/^[A-Za-z_$][A-Za-z0-9_$]{1,127}$/u, 'Invalid symbol identifier.')

export const workspaceSymbolDefinitionsInputSchema = z.strictObject({
  sessionId: z.string().uuid(),
  symbol: workspaceSymbolIdentifierSchema,
  fromPath: projectDirectoryRelativePathSchema
    .min(1)
    .refine(
      (path) => !path.startsWith('-') && !/^[a-z]:\//iu.test(path),
      'Invalid workspace source path.',
    ),
  importHints: z.array(z.string().min(1).max(512)).max(64).optional(),
})
export type WorkspaceSymbolDefinitionsInput = z.infer<typeof workspaceSymbolDefinitionsInputSchema>

export const workspaceSymbolDefinitionKindSchema = z.enum([
  'function',
  'class',
  'interface',
  'type',
  'const',
  'method',
  'export',
  'definition',
])
export type WorkspaceSymbolDefinitionKind = z.infer<typeof workspaceSymbolDefinitionKindSchema>

export const workspaceSymbolDefinitionCandidateSchema = z.strictObject({
  path: projectDirectoryRelativePathSchema.min(1),
  line: z.number().int().positive(),
  column: z.number().int().positive(),
  kind: workspaceSymbolDefinitionKindSchema,
  preview: z.string().max(240),
  sameFile: z.boolean(),
  importMatch: z.boolean(),
})
export type WorkspaceSymbolDefinitionCandidate = z.infer<
  typeof workspaceSymbolDefinitionCandidateSchema
>

export const workspaceSymbolDefinitionsResultSchema = z.strictObject({
  symbol: workspaceSymbolIdentifierSchema,
  candidates: z
    .array(workspaceSymbolDefinitionCandidateSchema)
    .max(CODE_REVIEW_MAX_SYMBOL_CANDIDATES),
  truncated: z.boolean(),
  unsupportedReason: z.string().max(256).nullable(),
})
export type WorkspaceSymbolDefinitionsResult = z.infer<
  typeof workspaceSymbolDefinitionsResultSchema
>
