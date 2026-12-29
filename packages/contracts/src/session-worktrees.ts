import { z } from 'zod'

import {
  errorMessageKeySchema,
  errorMessageParamsSchema,
  titlePlaceholderKindSchema,
} from './locale.js'
import { jsonUtf8WithinBytes } from './utf8.js'

export const SESSION_WORKTREE_BRANCH_LIMIT = 255
export const SESSION_WORKTREE_PATH_LIMIT = 4096
export const PROJECT_WORKTREE_LIST_LIMIT = 64
export const PROJECT_BRANCH_LIST_LIMIT = 100
export const SESSION_WORKTREE_ENV_MAX_FILES = 32
export const SESSION_WORKTREE_ENV_FILE_MAX_BYTES = 1024 * 1024
export const SESSION_WORKTREE_ENV_TOTAL_MAX_BYTES = 4 * 1024 * 1024
export const SESSION_WORKTREE_OPERATION_TIMEOUT_MS = 30_000
export const WORKTREE_DELIVERY_COMMIT_MESSAGE_LIMIT = 4096
export const WORKTREE_DELIVERY_CONFLICT_PATH_LIMIT = 64
export const WORKTREE_DELIVERY_STATUS_BYTES = 64 * 1024

const gitHexOidSchema = z.string().regex(/^[a-f0-9]{40,64}$/u)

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
      value !== 'HEAD' &&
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
  mergedCommitOid: gitHexOidSchema.nullable().optional(),
  mergedAt: z.string().datetime().nullable().optional(),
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

export const workspaceTransitionAvailabilitySchema = z.enum([
  'empty_switch',
  'promote_from_main',
  'exit_to_main',
  'locked_in_worktree',
  'blocked_active_work',
  'blocked_side_chat',
  'blocked_collaboration_task',
  'not_git',
])
export type WorkspaceTransitionAvailability = z.infer<typeof workspaceTransitionAvailabilitySchema>

export const projectWorktreeListInputSchema = z.strictObject({
  sessionId: z.uuid().optional(),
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
  activeSessionTitlePlaceholderKind: titlePlaceholderKindSchema.optional(),
  dirtyFileCount: z.number().int().nonnegative().nullable().optional(),
  aheadCommitCount: z.number().int().nonnegative().nullable().optional(),
  updatedAt: z.string().datetime(),
})
export type ProjectWorktreeListItem = z.infer<typeof projectWorktreeListItemSchema>

export const projectWorktreeOverviewSchema = z.strictObject({
  workspaceTransitionAvailability: workspaceTransitionAvailabilitySchema.optional(),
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

export const sessionWorktreeInspectMainInputSchema = z.strictObject({
  sessionId: z.string().uuid(),
  target: z.discriminatedUnion('mode', [
    z.strictObject({ mode: z.literal('new'), baseRef: sessionWorktreeRefNameSchema.optional() }),
    z.strictObject({ mode: z.literal('reuse'), worktreeId: z.string().uuid() }),
  ]),
})
export type SessionWorktreeInspectMainInput = z.infer<typeof sessionWorktreeInspectMainInputSchema>

export const sessionWorktreeMainInspectionSchema = z.strictObject({
  isDirty: z.boolean(),
  dirtyFileCount: z.number().int().nonnegative(),
  stagedCount: z.number().int().nonnegative(),
  unstagedCount: z.number().int().nonnegative(),
  untrackedCount: z.number().int().nonnegative(),
  mainHeadOid: gitHexOidSchema.nullable(),
  targetBaseOid: gitHexOidSchema.nullable(),
  canCopyLosslessly: z.boolean(),
  copyBlockedReason: z
    .enum([
      'different_base',
      'unmerged_conflicts',
      'submodule_dirty',
      'reuse_worktree_dirty',
      'unborn_head',
    ])
    .nullable(),
})
export type SessionWorktreeMainInspection = z.infer<typeof sessionWorktreeMainInspectionSchema>

export const sessionWorktreeInspectExitInputSchema = z.strictObject({
  sessionId: z.string().uuid(),
})
export type SessionWorktreeInspectExitInput = z.infer<typeof sessionWorktreeInspectExitInputSchema>

export const sessionWorktreeExitInspectionSchema = z.strictObject({
  worktreeId: z.string().uuid(),
  branchName: z.string().min(1).max(SESSION_WORKTREE_BRANCH_LIMIT),
  baseRef: z.string().min(1).max(SESSION_WORKTREE_BRANCH_LIMIT),
  mainBranch: z.string().min(1).max(SESSION_WORKTREE_BRANCH_LIMIT).nullable(),
  mainDetachedCommit: z
    .string()
    .regex(/^[a-f0-9]{4,64}$/u)
    .nullable(),
  dirtyFileCount: z.number().int().nonnegative().nullable(),
  aheadCommitCount: z.number().int().nonnegative().nullable(),
  mergedIntoBase: z.boolean(),
  hasUnverifiedIgnoredFiles: z.boolean(),
  canAutoClean: z.boolean(),
  statusUnavailableReason: z.string().min(1).max(256).nullable(),
  inspectionFingerprint: z.string().min(1).max(256).nullable(),
})
export type SessionWorktreeExitInspection = z.infer<typeof sessionWorktreeExitInspectionSchema>

export const sessionBindWorktreeTargetSchema = z.discriminatedUnion('mode', [
  sessionCreateWorktreeInputSchema.options[0].extend({
    exitAction: z.enum(['keep', 'remove']).optional(),
    discardChanges: z.boolean().optional(),
    expectedWorktreeId: z.string().uuid().optional(),
    expectedWorkspaceGeneration: z.number().int().nonnegative().optional(),
    inspectionFingerprint: z.string().min(1).max(256).optional(),
  }),
  sessionCreateWorktreeInputSchema.options[1],
  sessionCreateWorktreeInputSchema.options[2],
])
export type SessionBindWorktreeTarget = z.infer<typeof sessionBindWorktreeTargetSchema>

export const sessionWorktreeBindInputSchema = z.strictObject({
  dirtyTransferMode: z.enum(['clean', 'copy']).optional(),
  expectedMainHeadOid: gitHexOidSchema.optional(),
  sessionId: z.string().uuid(),
  target: sessionBindWorktreeTargetSchema,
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
  mergedCommitOid: gitHexOidSchema.nullable().optional(),
  statusUnavailableReason: z.string().max(512).optional(),
  statusUnavailableReasonKey: errorMessageKeySchema.optional(),
  statusUnavailableReasonParams: errorMessageParamsSchema.optional(),
})
export type WorkspaceArchiveWorktreeInfo = z.infer<typeof workspaceArchiveWorktreeInfoSchema>

export const worktreeDeliveryMergeStateSchema = z.enum([
  'none',
  'merged_undoable',
  'merged_superseded',
])
export type WorktreeDeliveryMergeState = z.infer<typeof worktreeDeliveryMergeStateSchema>

export const worktreeDeliveryMergeBlockCodeSchema = z.enum([
  'worktree_missing',
  'workspace_busy',
  'recovery_required',
  'worktree_dirty',
  'nothing_to_merge',
  'main_wrong_branch',
  'main_dirty',
  'conflicts',
  'git_too_old_behind',
  'author_missing',
  'base_ref_missing',
])
export type WorktreeDeliveryMergeBlockCode = z.infer<typeof worktreeDeliveryMergeBlockCodeSchema>

const commitMessageSchema = z
  .string()
  .transform((value) => value.replace(/\r\n?/gu, '\n').trim())
  .pipe(
    z
      .string()
      .min(1, 'Enter a commit message.')
      .max(WORKTREE_DELIVERY_COMMIT_MESSAGE_LIMIT, 'Commit message is too long.')
      .refine((value) => !value.includes('\0'), 'Commit message contains invalid characters.'),
  )

export const worktreeDeliveryInspectInputSchema = z.strictObject({
  sessionId: z.string().uuid(),
})
export type WorktreeDeliveryInspectInput = z.infer<typeof worktreeDeliveryInspectInputSchema>

export const worktreeDeliveryStatusSchema = z
  .strictObject({
    sessionId: z.string().uuid(),
    worktreeId: z.string().uuid(),
    branchName: z.string().min(1).max(SESSION_WORKTREE_BRANCH_LIMIT),
    baseRef: z.string().min(1).max(SESSION_WORKTREE_BRANCH_LIMIT),
    worktreePath: z.string().min(1).max(SESSION_WORKTREE_PATH_LIMIT),
    worktreeStatus: sessionWorktreeStatusSchema,
    dirtyFileCount: z.number().int().nonnegative(),
    modifiedCount: z.number().int().nonnegative(),
    addedCount: z.number().int().nonnegative(),
    deletedCount: z.number().int().nonnegative(),
    aheadCommitCount: z.number().int().nonnegative(),
    behindCommitCount: z.number().int().nonnegative(),
    worktreeHeadOid: gitHexOidSchema.nullable(),
    baseHeadOid: gitHexOidSchema.nullable(),
    mainCurrentBranch: z.string().min(1).max(SESSION_WORKTREE_BRANCH_LIMIT).nullable(),
    mainDetachedCommit: z
      .string()
      .regex(/^[a-f0-9]{4,64}$/u)
      .nullable(),
    mainDirtyFileCount: z.number().int().nonnegative(),
    authorConfigured: z.boolean(),
    authorName: z.string().max(256).nullable(),
    authorEmail: z.string().max(256).nullable(),
    mergeState: worktreeDeliveryMergeStateSchema,
    preMergeBaseOid: gitHexOidSchema.nullable(),
    mergedCommitOid: gitHexOidSchema.nullable(),
    mergedAt: z.string().datetime().nullable(),
    canCommit: z.boolean(),
    commitBlockReason: z.string().max(512).nullable(),
    canSquashMerge: z.boolean(),
    mergeBlockCode: worktreeDeliveryMergeBlockCodeSchema.nullable(),
    mergeBlockReason: z.string().max(1024).nullable(),
    conflictPaths: z
      .array(z.string().min(1).max(SESSION_WORKTREE_PATH_LIMIT))
      .max(WORKTREE_DELIVERY_CONFLICT_PATH_LIMIT),
    canUndoMerge: z.boolean(),
    undoBlockReason: z.string().max(512).nullable(),
    defaultCommitMessage: z.string().max(512),
  })
  .refine(
    (status) => jsonUtf8WithinBytes(status, WORKTREE_DELIVERY_STATUS_BYTES),
    'Worktree delivery status exceeds the byte limit.',
  )
export type WorktreeDeliveryStatus = z.infer<typeof worktreeDeliveryStatusSchema>

export const worktreeCommitInputSchema = z.strictObject({
  sessionId: z.string().uuid(),
  message: commitMessageSchema,
  expectedWorktreeId: z.string().uuid().optional(),
  expectedWorktreeHeadOid: gitHexOidSchema.optional(),
})
export type WorktreeCommitInput = z.infer<typeof worktreeCommitInputSchema>

export const worktreeCommitResultSchema = z.strictObject({
  commitOid: gitHexOidSchema,
  branchName: z.string().min(1).max(SESSION_WORKTREE_BRANCH_LIMIT),
  status: worktreeDeliveryStatusSchema,
})
export type WorktreeCommitResult = z.infer<typeof worktreeCommitResultSchema>

export const worktreeSquashMergeInputSchema = z.strictObject({
  sessionId: z.string().uuid(),
  message: commitMessageSchema,
  expectedWorktreeId: z.string().uuid().optional(),
  expectedWorktreeHeadOid: gitHexOidSchema.optional(),
  expectedBaseOid: gitHexOidSchema.optional(),
})
export type WorktreeSquashMergeInput = z.infer<typeof worktreeSquashMergeInputSchema>

export const worktreeSquashMergeResultSchema = z.strictObject({
  preMergeBaseOid: gitHexOidSchema,
  mergedCommitOid: gitHexOidSchema,
  baseRef: z.string().min(1).max(SESSION_WORKTREE_BRANCH_LIMIT),
  branchName: z.string().min(1).max(SESSION_WORKTREE_BRANCH_LIMIT),
  status: worktreeDeliveryStatusSchema,
})
export type WorktreeSquashMergeResult = z.infer<typeof worktreeSquashMergeResultSchema>

export const worktreeUndoMergeInputSchema = z.strictObject({
  sessionId: z.string().uuid(),
  expectedWorktreeId: z.string().uuid().optional(),
  expectedMergedCommitOid: gitHexOidSchema.optional(),
})
export type WorktreeUndoMergeInput = z.infer<typeof worktreeUndoMergeInputSchema>

export const worktreeUndoMergeResultSchema = z.strictObject({
  restoredBaseOid: gitHexOidSchema,
  baseRef: z.string().min(1).max(SESSION_WORKTREE_BRANCH_LIMIT),
  status: worktreeDeliveryStatusSchema,
})
export type WorktreeUndoMergeResult = z.infer<typeof worktreeUndoMergeResultSchema>
