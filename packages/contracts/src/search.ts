import { z } from 'zod'

import { titlePlaceholderKindSchema } from './locale.js'
import { sessionCatalogChangeSchema } from './runtime-and-sessions.js'
import { SESSION_WORKTREE_BRANCH_LIMIT, sessionWorktreeStatusSchema } from './session-worktrees.js'

/** Total hits returned across SQLite entities and workspace files for one query. */
export const WORKSPACE_SEARCH_MAX_RESULTS = 25
/** Maximum workspace file hits merged into a single search response. */
export const WORKSPACE_SEARCH_MAX_FILE_RESULTS = 10
/** Maximum UTF-16 code units in a single hit title or subtitle. */
export const WORKSPACE_SEARCH_MAX_TITLE_CHARS = 160
/** Maximum UTF-16 code units in a single hit plain-text snippet. */
export const WORKSPACE_SEARCH_MAX_SNIPPET_CHARS = 240
/** Maximum query length accepted across IPC. */
export const WORKSPACE_SEARCH_QUERY_MAX_CHARS = 200
/** Maximum serialized UTF-8 byte budget for the full search response payload. */
export const WORKSPACE_SEARCH_WIRE_BUDGET_BYTES = 32 * 1024
/** Total end-to-end deadline for one search query inside Utility. */
export const WORKSPACE_SEARCH_TIMEOUT_MS = 500
/** Maximum indexed UTF-8 bytes stored per search_documents.body_text row (source tables remain untouched). */
export const WORKSPACE_SEARCH_DOC_MAX_BYTES = 32 * 1024

export const workspaceSearchDbEntityKindSchema = z.enum([
  'session',
  'message',
  'plan',
  'review_finding',
  'comment',
  'worktree',
])
export type WorkspaceSearchDbEntityKind = z.infer<typeof workspaceSearchDbEntityKindSchema>

export const workspaceSearchHitKindSchema = z.enum([
  'session',
  'message',
  'plan',
  'review_finding',
  'comment',
  'worktree',
  'file',
])
export type WorkspaceSearchHitKind = z.infer<typeof workspaceSearchHitKindSchema>

export const workspaceSearchInputSchema = z.strictObject({
  projectId: z.string().uuid(),
  /** Active session used to resolve worktree-aware file search root; falls back to project root when omitted. */
  activeSessionId: z.string().uuid().optional(),
  query: z.string().max(WORKSPACE_SEARCH_QUERY_MAX_CHARS),
  limit: z.number().int().min(1).max(WORKSPACE_SEARCH_MAX_RESULTS).optional(),
})
export type WorkspaceSearchInput = z.infer<typeof workspaceSearchInputSchema>

export const workspaceSearchResolveInputSchema = z.strictObject({
  projectId: z.string().uuid(),
  sessionId: z.string().uuid(),
})
export type WorkspaceSearchResolveInput = z.infer<typeof workspaceSearchResolveInputSchema>

export const workspaceSearchResolutionSchema = z.strictObject({
  change: sessionCatalogChangeSchema,
  recreateWorktree: z.boolean(),
})
export type WorkspaceSearchResolution = z.infer<typeof workspaceSearchResolutionSchema>

export const workspaceSearchHitSchema = z
  .strictObject({
    id: z.string().min(1).max(256),
    kind: workspaceSearchHitKindSchema,
    projectId: z.string().uuid(),
    sessionId: z.string().uuid().optional(),
    /** Denormalized parent session ID when the hit belongs to a Side Chat. */
    parentSessionId: z.string().uuid().optional(),
    archived: z.literal(true).optional(),
    messageId: z.string().uuid().optional(),
    messageSequence: z.number().int().min(0).optional(),
    runId: z.string().uuid().optional(),
    worktreeId: z.string().uuid().optional(),
    filePath: z.string().min(1).max(4096).optional(),
    line: z.number().int().min(1).optional(),
    title: z.string().max(WORKSPACE_SEARCH_MAX_TITLE_CHARS),
    titlePlaceholderKind: titlePlaceholderKindSchema.optional(),
    subtitle: z.string().max(WORKSPACE_SEARCH_MAX_TITLE_CHARS).optional(),
    subtitlePlaceholderKind: titlePlaceholderKindSchema.optional(),
    subtitleKind: z.enum(['side_chat']).optional(),
    snippet: z.string().max(WORKSPACE_SEARCH_MAX_SNIPPET_CHARS),
    snippetIsFallback: z.literal(true).optional(),
    worktreeBaseRef: z.string().min(1).max(SESSION_WORKTREE_BRANCH_LIMIT).optional(),
    worktreeOwnerTitle: z.string().min(1).max(WORKSPACE_SEARCH_MAX_TITLE_CHARS).optional(),
    worktreeOwnerPlaceholderKind: titlePlaceholderKindSchema.optional(),
    worktreeStatus: sessionWorktreeStatusSchema.optional(),
    /** UTF-16 start offset inside `snippet` for safe text-range highlighting (never HTML). */
    matchStart: z.number().int().min(0).max(WORKSPACE_SEARCH_MAX_SNIPPET_CHARS).optional(),
    /** UTF-16 length inside `snippet` for safe text-range highlighting (never HTML). */
    matchLength: z.number().int().min(1).max(WORKSPACE_SEARCH_MAX_SNIPPET_CHARS).optional(),
    updatedAt: z.string().max(64).optional(),
  })
  .refine(
    (hit) =>
      (hit.matchStart === undefined && hit.matchLength === undefined) ||
      (hit.matchStart !== undefined &&
        hit.matchLength !== undefined &&
        hit.matchStart + hit.matchLength <= hit.snippet.length),
    { message: 'Search hit highlight bounds must fall within snippet length.' },
  )
export type WorkspaceSearchHit = z.infer<typeof workspaceSearchHitSchema>

export const workspaceSearchResultSchema = z.strictObject({
  query: z.string().max(WORKSPACE_SEARCH_QUERY_MAX_CHARS),
  hits: z.array(workspaceSearchHitSchema).max(WORKSPACE_SEARCH_MAX_RESULTS),
  truncated: z.boolean(),
})
export type WorkspaceSearchResult = z.infer<typeof workspaceSearchResultSchema>

/** Maximum workspace files returned for a single Composer `@` mention query. */
export const WORKSPACE_FILE_MENTION_MAX_RESULTS = 20

export const workspaceFileMentionStatusSchema = z.enum(['M', 'A', 'D', 'R'])
export type WorkspaceFileMentionStatus = z.infer<typeof workspaceFileMentionStatusSchema>

export const workspaceFileSearchInputSchema = z.strictObject({
  projectId: z.string().uuid(),
  /** Active session used to resolve worktree-aware file root; falls back to project root when omitted. */
  activeSessionId: z.string().uuid().optional(),
  query: z.string().max(WORKSPACE_SEARCH_QUERY_MAX_CHARS),
  limit: z.number().int().min(1).max(WORKSPACE_FILE_MENTION_MAX_RESULTS).optional(),
})
export type WorkspaceFileSearchInput = z.infer<typeof workspaceFileSearchInputSchema>

export const workspaceFileSearchHitSchema = z
  .strictObject({
    path: z.string().min(1).max(4096),
    name: z.string().min(1).max(WORKSPACE_SEARCH_MAX_TITLE_CHARS),
    parentDir: z.string().max(WORKSPACE_SEARCH_MAX_TITLE_CHARS),
    gitStatus: workspaceFileMentionStatusSchema.optional(),
    /** UTF-16 start offset inside `name` for safe Filename-First bold highlighting. */
    matchStart: z.number().int().min(0).max(WORKSPACE_SEARCH_MAX_TITLE_CHARS).optional(),
    /** UTF-16 length inside `name` for safe Filename-First bold highlighting. */
    matchLength: z.number().int().min(1).max(WORKSPACE_SEARCH_MAX_TITLE_CHARS).optional(),
  })
  .refine(
    (hit) =>
      (hit.matchStart === undefined && hit.matchLength === undefined) ||
      (hit.matchStart !== undefined &&
        hit.matchLength !== undefined &&
        hit.matchStart + hit.matchLength <= hit.name.length),
    { message: 'File mention highlight bounds must fall within file name length.' },
  )
export type WorkspaceFileSearchHit = z.infer<typeof workspaceFileSearchHitSchema>

export const workspaceFileSearchResultSchema = z.strictObject({
  query: z.string().max(WORKSPACE_SEARCH_QUERY_MAX_CHARS),
  hits: z.array(workspaceFileSearchHitSchema).max(WORKSPACE_FILE_MENTION_MAX_RESULTS),
  truncated: z.boolean(),
})
export type WorkspaceFileSearchResult = z.infer<typeof workspaceFileSearchResultSchema>
