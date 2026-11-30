import { z } from 'zod'

export const SESSION_WORKTREE_BRANCH_LIMIT = 255
export const SESSION_WORKTREE_PATH_LIMIT = 4096
export const PROJECT_WORKTREE_LIST_LIMIT = 64
export const PROJECT_BRANCH_LIST_LIMIT = 100
export const SESSION_WORKTREE_ENV_MAX_FILES = 32
export const SESSION_WORKTREE_ENV_FILE_MAX_BYTES = 1024 * 1024
export const SESSION_WORKTREE_ENV_TOTAL_MAX_BYTES = 4 * 1024 * 1024
export const SESSION_WORKTREE_OPERATION_TIMEOUT_MS = 30_000

/** Default synchronous env-copy allowlist for Phase 1 isolated worktrees (regular files only, never symlinks or node_modules). */
export const SESSION_WORKTREE_ENV_COPY_PATTERNS = ['.env', '.env.local', '.env.*.local'] as const

export const sessionWorktreeStatusSchema = z.enum([
  'creating',
  'active',
  'preserved',
  'missing',
  'removing',
  'removed',
])
export type SessionWorktreeStatus = z.infer<typeof sessionWorktreeStatusSchema>

export const sessionWorktreeArchiveDispositionSchema = z.enum(['keep', 'remove'])
export type SessionWorktreeArchiveDisposition = z.infer<
  typeof sessionWorktreeArchiveDispositionSchema
>

export const sessionWorktreeRefNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(SESSION_WORKTREE_BRANCH_LIMIT)
  .regex(/^[^\s\p{Cc}~^:?*\\[\]]+$/u, 'Use a valid Git branch or ref name.')
  .refine(
    (value) =>
      !value.startsWith('-') &&
      !value.startsWith('/') &&
      !value.endsWith('/') &&
      !value.endsWith('.') &&
      !value.includes('..') &&
      !value.includes('//') &&
      !value.includes('@{') &&
      !value.endsWith('.lock'),
    'Use a valid Git branch or ref name.',
  )

export const sessionWorktreeSummarySchema = z.strictObject({
  id: z.string().uuid(),
  branchName: z.string().min(1).max(SESSION_WORKTREE_BRANCH_LIMIT),
  baseRef: z.string().min(1).max(SESSION_WORKTREE_BRANCH_LIMIT),
  canonicalPath: z.string().min(1).max(SESSION_WORKTREE_PATH_LIMIT),
  status: sessionWorktreeStatusSchema,
})
export type SessionWorktreeSummary = z.infer<typeof sessionWorktreeSummarySchema>

export const sessionCreateWorktreeInputSchema = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('main') }),
  z.strictObject({
    mode: z.literal('new'),
    baseRef: sessionWorktreeRefNameSchema.optional(),
    branchName: sessionWorktreeRefNameSchema.optional(),
  }),
  z.strictObject({
    mode: z.literal('reuse'),
    worktreeId: z.string().uuid(),
  }),
])
export type SessionCreateWorktreeInput = z.infer<typeof sessionCreateWorktreeInputSchema>

export const projectWorktreeListInputSchema = z.strictObject({
  projectId: z.string().uuid(),
})
export type ProjectWorktreeListInput = z.infer<typeof projectWorktreeListInputSchema>

export const projectWorktreeListItemSchema = z.strictObject({
  id: z.string().uuid(),
  projectId: z.string().uuid(),
  branchName: z.string().min(1).max(SESSION_WORKTREE_BRANCH_LIMIT),
  baseRef: z.string().min(1).max(SESSION_WORKTREE_BRANCH_LIMIT),
  canonicalPath: z.string().min(1).max(SESSION_WORKTREE_PATH_LIMIT),
  status: sessionWorktreeStatusSchema,
  activeSessionId: z.string().uuid().nullable(),
  activeSessionTitle: z.string().min(1).max(256).nullable(),
  dirtyFileCount: z.number().int().nonnegative().nullable().optional(),
  aheadCommitCount: z.number().int().nonnegative().nullable().optional(),
  updatedAt: z.string().datetime(),
})
export type ProjectWorktreeListItem = z.infer<typeof projectWorktreeListItemSchema>

export const projectWorktreeOverviewSchema = z.strictObject({
  projectId: z.string().uuid(),
  isGitRepo: z.boolean(),
  currentBranch: z.string().min(1).max(SESSION_WORKTREE_BRANCH_LIMIT).nullable(),
  detachedCommit: z
    .string()
    .regex(/^[a-f0-9]{4,64}$/u)
    .nullable(),
  branches: z
    .array(z.string().min(1).max(SESSION_WORKTREE_BRANCH_LIMIT))
    .max(PROJECT_BRANCH_LIST_LIMIT),
  worktrees: z.array(projectWorktreeListItemSchema).max(PROJECT_WORKTREE_LIST_LIMIT),
})
export type ProjectWorktreeOverview = z.infer<typeof projectWorktreeOverviewSchema>

export const sessionWorktreeBindInputSchema = z.strictObject({
  sessionId: z.string().uuid(),
  target: sessionCreateWorktreeInputSchema,
})
export type SessionWorktreeBindInput = z.infer<typeof sessionWorktreeBindInputSchema>

export const sessionWorktreeRecreateInputSchema = z.strictObject({
  sessionId: z.string().uuid(),
})
export type SessionWorktreeRecreateInput = z.infer<typeof sessionWorktreeRecreateInputSchema>

export const workspaceArchiveWorktreeInfoSchema = z.strictObject({
  id: z.string().uuid(),
  branchName: z.string().min(1).max(SESSION_WORKTREE_BRANCH_LIMIT),
  baseRef: z.string().min(1).max(SESSION_WORKTREE_BRANCH_LIMIT),
  canonicalPath: z.string().min(1).max(SESSION_WORKTREE_PATH_LIMIT),
  status: sessionWorktreeStatusSchema,
  dirtyFileCount: z.number().int().nonnegative().nullable(),
  aheadCommitCount: z.number().int().nonnegative().nullable(),
  statusUnavailableReason: z.string().max(512).optional(),
})
export type WorkspaceArchiveWorktreeInfo = z.infer<typeof workspaceArchiveWorktreeInfoSchema>
