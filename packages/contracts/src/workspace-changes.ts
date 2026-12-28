import { z } from 'zod'

import { runtimeAgentIdSchema } from './runtime-and-sessions.js'

export const SESSION_LINE_ORIGINS_MAX_CHECKPOINTS = 16
export const SESSION_LINE_ORIGINS_MAX_FILE_BYTES = 1024 * 1024
export const SESSION_LINE_ORIGINS_MAX_LINES = 100_000
export const SESSION_LINE_ORIGINS_MAX_TOTAL_BLOB_BYTES = 8 * 1024 * 1024
export const SESSION_LINE_ORIGINS_MAX_RESPONSE_BYTES = 256 * 1024
export const SESSION_LINE_ORIGINS_TIMEOUT_MS = 2_000

export const WORKSPACE_CHANGE_FILES = 256
export const WORKSPACE_CHANGE_PAGE_FILES = 20
export const WORKSPACE_CHANGES_PAGE_BYTES = 256 * 1024
export const CHECKPOINT_RESTORE_PREVIEW_BYTES = 256 * 1024
export const WORKSPACE_EVIDENCE_BYTES = 64 * 1024 * 1024
export const WORKSPACE_FILE_BYTES = 64 * 1024 * 1024
export const WORKSPACE_ROUND_BYTES = 1024 * 1024 * 1024
export const WORKSPACE_OPERATION_TIMEOUT_MS = 30_000
export const WORKSPACE_PREVIEW_BYTES = 1024 * 1024
export const SESSION_CHECKPOINT_RETENTION = 10
export const SESSION_CHECKPOINT_PINNED_LIMIT = 32
export const SESSION_CHECKPOINT_PAGE_ITEMS = 64
export const SESSION_CHANGE_STEPS_PAGE_ITEMS = 64
export const WORKSPACE_STATE_SYNC_MAX_EVENTS = 4
export const WORKSPACE_STATE_SYNC_MAX_FILES_PER_EVENT = 32
export const WORKSPACE_STATE_SYNC_MAX_BYTES = 4 * 1024
export const workspaceStorageRootSchema = z.string().min(1).max(4096)
export const worktreesRootCandidatesSchema = z.array(workspaceStorageRootSchema).max(2)

/** Standard Git SHA-1 (40-hex) or SHA-256 (64-hex) object identifier. */
export const gitOidSchema = z.string().regex(/^[a-f\d]{40}(?:[a-f\d]{24})?$/u)
export type GitOid = z.infer<typeof gitOidSchema>

/** 64-character lowercase SHA-256 content digest matching ProjectFile.contentHash. */
export const workspaceContentHashSchema = z.string().regex(/^[a-f\d]{64}$/u)

export const checkpointRefNameSchema = z
  .string()
  .regex(/^refs\/pact\/checkpoints\/[a-f0-9-]{36}\/\d+$/u)

export const workspaceFileVersionSchema = z.strictObject({
  hash: workspaceContentHashSchema.nullable(),
  bytes: z.number().int().nonnegative().max(WORKSPACE_FILE_BYTES),
  mode: z.number().int().nonnegative(),
})
export type WorkspaceFileVersion = z.infer<typeof workspaceFileVersionSchema>

export const workspaceUndoUnavailableCodeSchema = z.enum([
  'concurrent_write_overlap',
  'inherited_history',
  'earlier_workspace',
  'file_limit_exceeded',
  'recording_interrupted',
  'snapshot_aged_out',
  'snapshot_unavailable',
])
export type WorkspaceUndoUnavailableCode = z.infer<typeof workspaceUndoUnavailableCodeSchema>

export const workspaceChangeSetSchema = z.strictObject({
  workspaceGeneration: z.number().int().nonnegative().optional(),
  id: z.string().uuid(),
  runId: z.string().uuid(),
  sessionId: z.string().uuid(),
  projectId: z.string().uuid(),
  agentId: z.enum(['claude', 'codex', 'agy']),
  state: z.enum(['recording', 'ready', 'mixed', 'undone', 'recovery_required']),
  revision: z.number().int().positive().optional(),
  preCheckpointId: z.string().uuid().nullable().optional(),
  postCheckpointId: z.string().uuid().nullable().optional(),
  fileCount: z.number().int().nonnegative().max(WORKSPACE_CHANGE_FILES),
  undoableFileCount: z.number().int().nonnegative().max(WORKSPACE_CHANGE_FILES).optional(),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  countsAvailable: z.boolean().optional(),
  undoUnavailableCode: workspaceUndoUnavailableCodeSchema.nullable().optional(),
  undoUnavailableReason: z.string().max(1024).nullable(),
  effectsUncertain: z.boolean().optional(),
  createdAt: z.string().datetime(),
  finalizedAt: z.string().datetime().nullable(),
})
export type WorkspaceChangeSet = z.infer<typeof workspaceChangeSetSchema>

export const workspaceFileChangeSchema = z.strictObject({
  path: z.string().min(1).max(4096),
  previousPath: z.string().min(1).max(4096).nullable(),
  kind: z.enum(['added', 'modified', 'deleted', 'renamed']),
  before: workspaceFileVersionSchema,
  after: workspaceFileVersionSchema,
  additions: z.number().int().nonnegative().nullable(),
  deletions: z.number().int().nonnegative().nullable(),
  hidden: z.boolean(),
  reason: z.string().max(1024).nullable(),
  beforeAvailable: z.boolean().optional(),
  afterAvailable: z.boolean().optional(),
  modeKnown: z.boolean().optional(),
  undoStrategy: z.enum(['three_way', 'patch', 'unavailable']).optional(),
  undone: z.boolean().optional(),
  patchVersions: z.array(workspaceFileVersionSchema).max(64).optional(),
})
export type WorkspaceFileChange = z.infer<typeof workspaceFileChangeSchema>

export const workspaceChangesReadInputSchema = z.strictObject({
  changeSetId: z.string().uuid(),
  afterPath: z.string().min(1).max(4096).optional(),
  ignoreWhitespace: z.boolean().optional(),
})
export type WorkspaceChangesReadInput = z.infer<typeof workspaceChangesReadInputSchema>

export const workspaceChangesPageSchema = z
  .strictObject({
    changeSet: workspaceChangeSetSchema,
    files: z.array(workspaceFileChangeSchema).max(WORKSPACE_CHANGE_PAGE_FILES),
    nextPath: z.string().nullable(),
  })
  .refine(
    (page) =>
      new TextEncoder().encode(JSON.stringify(page)).byteLength <= WORKSPACE_CHANGES_PAGE_BYTES,
    'Workspace metadata exceeds the page byte limit.',
  )
export type WorkspaceChangesPage = z.infer<typeof workspaceChangesPageSchema>

export const workspaceChangeFileReadInputSchema = z
  .strictObject({
    changeSetId: z.string().uuid(),
    path: z.string().min(1).max(4096),
    side: z.enum(['before', 'after', 'patch']),
    patchIndex: z.number().int().min(0).max(63).optional(),
  })
  .refine((input) => input.side === 'patch' || input.patchIndex === undefined, {
    message: 'A patch index is only valid when reading a recorded patch.',
    path: ['patchIndex'],
  })
export type WorkspaceChangeFileReadInput = z.infer<typeof workspaceChangeFileReadInputSchema>

export const workspaceChangesUndoInputSchema = z.strictObject({
  changeSetId: z.string().uuid(),
  path: z.string().min(1).max(4096).optional(),
})
export type WorkspaceChangesUndoInput = z.infer<typeof workspaceChangesUndoInputSchema>

// ---------------------------------------------------------------------------
// Automatic Hidden Git Ref Session Checkpoints & Cumulative Session Diff
// ---------------------------------------------------------------------------

export const sessionCheckpointKindSchema = z.enum([
  'task_baseline',
  'turn_settled',
  'protective_restore',
])
export type SessionCheckpointKind = z.infer<typeof sessionCheckpointKindSchema>

export const sessionCheckpointSchema = z.strictObject({
  workspaceGeneration: z.number().int().nonnegative().optional(),
  id: z.string().uuid(),
  sessionId: z.string().uuid(),
  projectId: z.string().uuid(),
  runId: z.string().uuid().nullable(),
  sequence: z.number().int().positive(),
  kind: sessionCheckpointKindSchema,
  refName: checkpointRefNameSchema,
  commitOid: gitOidSchema,
  treeOid: gitOidSchema,
  headCommitOid: gitOidSchema.nullable(),
  pinned: z.boolean(),
  sourceCheckpointId: z.string().uuid().nullable(),
  createdAt: z.string().datetime(),
})
export type SessionCheckpoint = z.infer<typeof sessionCheckpointSchema>

export const sessionCheckpointsListInputSchema = z.strictObject({
  sessionId: z.string().uuid(),
  afterSequence: z.number().int().nonnegative().optional(),
})
export type SessionCheckpointsListInput = z.infer<typeof sessionCheckpointsListInputSchema>

export const sessionCheckpointsListSchema = z.strictObject({
  sessionId: z.string().uuid(),
  gitSupported: z.boolean(),
  unavailableReason: z.string().max(1024).nullable(),
  checkpoints: z.array(sessionCheckpointSchema).max(SESSION_CHECKPOINT_PAGE_ITEMS),
  nextSequence: z.number().int().positive().nullable().optional(),
})
export type SessionCheckpointsList = z.infer<typeof sessionCheckpointsListSchema>

export const sessionCheckpointRestorePreviewInputSchema = z.strictObject({
  sessionId: z.string().uuid(),
  checkpointId: z.string().uuid(),
})
export type SessionCheckpointRestorePreviewInput = z.infer<
  typeof sessionCheckpointRestorePreviewInputSchema
>

export const sessionCheckpointRestorePreviewFileSchema = z.strictObject({
  path: z.string().min(1).max(4096),
  previousPath: z.string().min(1).max(4096).nullable(),
  action: z.enum(['modify', 'restore', 'delete']),
  additions: z.number().int().nonnegative().nullable(),
  deletions: z.number().int().nonnegative().nullable(),
})
export type SessionCheckpointRestorePreviewFile = z.infer<
  typeof sessionCheckpointRestorePreviewFileSchema
>

export const sessionCheckpointForkEligibilitySchema = z.strictObject({
  eligible: z.boolean(),
  reason: z.string().min(1).max(512).nullable(),
  targetMessageId: z.string().uuid().nullable(),
  sourceRevision: z.string().min(1).max(128).optional(),
  messageRevision: z.number().int().min(0).optional(),
  settingsRevision: z.number().int().min(0).optional(),
  fullAccessAgents: z
    .array(z.enum(['claude', 'codex', 'agy']))
    .max(2)
    .optional(),
})
export type SessionCheckpointForkEligibility = z.infer<
  typeof sessionCheckpointForkEligibilitySchema
>

export const sessionCheckpointTargetAnchorSchema = z.strictObject({
  agentId: z.enum(['claude', 'codex', 'agy']),
  createdAt: z.string().datetime(),
  preview: z.string().max(256),
  messageId: z.string().uuid(),
})
export type SessionCheckpointTargetAnchor = z.infer<typeof sessionCheckpointTargetAnchorSchema>

export const workspaceStateSyncFileSchema = z.strictObject({
  path: z.string().min(1).max(4096),
  action: z.enum(['modify', 'restore', 'delete', 'undo', 'hunk_reject']),
})
export type WorkspaceStateSyncFile = z.infer<typeof workspaceStateSyncFileSchema>

const workspaceEvent = {
  sequence: z.number().int().nonnegative(),
  createdAt: z.string().datetime(),
}
const fileMutation = {
  ...workspaceEvent,
  appliedFileCount: z.number().int().positive(),
  truncatedFileCount: z.number().int().positive().optional(),
  files: z.array(workspaceStateSyncFileSchema).max(WORKSPACE_STATE_SYNC_MAX_FILES_PER_EVENT),
}
export const workspaceStateSyncEventSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    ...fileMutation,
    kind: z.literal('checkpoint_restored'),
    checkpointId: z.string().uuid(),
  }),
  z.strictObject({
    ...fileMutation,
    kind: z.literal('round_undone'),
    changeSetId: z.string().uuid(),
  }),
  z.strictObject({ ...fileMutation, kind: z.literal('hunk_rejected') }),
  z.strictObject({
    ...workspaceEvent,
    kind: z.literal('checkpoint_worktree_forked'),
    checkpointId: z.string().uuid(),
    sourceWorkspaceRoot: workspaceStorageRootSchema,
    targetWorkspaceRoot: workspaceStorageRootSchema,
    branchName: z.string().min(1).max(256),
  }),
])
export type WorkspaceStateSyncEvent = z.infer<typeof workspaceStateSyncEventSchema>

export const workspaceRestoreMessageMetaSchema = z.strictObject({
  targetCheckpointId: z.string().uuid(),
  protectiveCheckpointId: z.string().uuid().nullable(),
  protectiveCheckpointAvailable: z.boolean().optional(),
  appliedFileCount: z.number().int().positive(),
  forkedSessionId: z.string().uuid().optional(),
})
export type WorkspaceRestoreMessageMeta = z.infer<typeof workspaceRestoreMessageMetaSchema>

export const sessionCheckpointRestorePreviewSchema = z
  .strictObject({
    checkpoint: sessionCheckpointSchema,
    liveTreeOid: gitOidSchema,
    alreadyMatches: z.boolean(),
    fileCount: z.number().int().nonnegative(),
    modifiedCount: z.number().int().nonnegative(),
    restoredCount: z.number().int().nonnegative(),
    deletedCount: z.number().int().nonnegative(),
    files: z.array(sessionCheckpointRestorePreviewFileSchema).max(WORKSPACE_CHANGE_FILES),
    truncated: z.boolean(),
    nativeContextPolicy: z.literal('workspace_files_only'),
    notice: z.string().min(1).max(1024),
    blockers: z.array(z.string().min(1).max(512)).max(16),
    forkEligibility: sessionCheckpointForkEligibilitySchema.optional(),
    targetAnchor: sessionCheckpointTargetAnchorSchema.nullable().optional(),
  })
  .refine(
    (preview) =>
      new TextEncoder().encode(JSON.stringify(preview)).byteLength <=
      CHECKPOINT_RESTORE_PREVIEW_BYTES,
    'Checkpoint restore preview exceeds the byte limit.',
  )
export type SessionCheckpointRestorePreview = z.infer<typeof sessionCheckpointRestorePreviewSchema>

export const sessionCheckpointRestoreInputSchema = z.strictObject({
  sessionId: z.string().uuid(),
  checkpointId: z.string().uuid(),
  expectedLiveTreeOid: gitOidSchema.optional(),
})
export type SessionCheckpointRestoreInput = z.infer<typeof sessionCheckpointRestoreInputSchema>

export const sessionCheckpointRestoreResultSchema = z.strictObject({
  restoredCheckpoint: sessionCheckpointSchema,
  protectiveCheckpoint: sessionCheckpointSchema.nullable(),
  appliedFileCount: z.number().int().nonnegative(),
  nativeContextPolicy: z.literal('workspace_files_only'),
  notice: z.string().min(1).max(1024),
})
export type SessionCheckpointRestoreResult = z.infer<typeof sessionCheckpointRestoreResultSchema>

export const sessionChangeStepCursorSchema = z.strictObject({
  createdAt: z.string().datetime(),
  rowId: z.number().int().positive(),
})
export type SessionChangeStepCursor = z.infer<typeof sessionChangeStepCursorSchema>

export const sessionChangeStepPromptKindSchema = z.enum([
  'text',
  'image',
  'terminal',
  'conversation',
  'empty',
])
export type SessionChangeStepPromptKind = z.infer<typeof sessionChangeStepPromptKindSchema>

export const sessionChangeCheckpointStateSchema = z.enum(['available', 'incomplete', 'pruned'])
export type SessionChangeCheckpointState = z.infer<typeof sessionChangeCheckpointStateSchema>

export const sessionChangeStepSchema = z.strictObject({
  runId: z.string().uuid(),
  changeSetId: z.string().uuid(),
  userMessageId: z.string().uuid().nullable(),
  agentId: z.enum(['claude', 'codex', 'agy']),
  roleId: z.string().min(1).max(128),
  roleSlug: z.string().min(1).max(128).nullable(),
  roleDisplayName: z.string().min(1).max(128).nullable(),
  promptSummary: z.string().max(140),
  promptKind: sessionChangeStepPromptKindSchema,
  createdAt: z.string().datetime(),
  finalizedAt: z.string().datetime().nullable(),
  fileCount: z.number().int().positive().max(WORKSPACE_CHANGE_FILES),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  state: z.enum(['ready', 'mixed', 'recovery_required']),
  preCheckpointId: z.string().uuid().nullable(),
  postCheckpointId: z.string().uuid().nullable(),
  preCheckpointState: sessionChangeCheckpointStateSchema,
  postCheckpointState: sessionChangeCheckpointStateSchema,
})
export type SessionChangeStep = z.infer<typeof sessionChangeStepSchema>

export const sessionChangeStepsListInputSchema = z.strictObject({
  sessionId: z.string().uuid(),
  cursor: sessionChangeStepCursorSchema.optional(),
})
export type SessionChangeStepsListInput = z.infer<typeof sessionChangeStepsListInputSchema>

export const sessionChangeStepsPageSchema = z
  .strictObject({
    sessionId: z.string().uuid(),
    steps: z.array(sessionChangeStepSchema).max(SESSION_CHANGE_STEPS_PAGE_ITEMS),
    nextCursor: sessionChangeStepCursorSchema.nullable(),
  })
  .refine(
    (page) =>
      new TextEncoder().encode(JSON.stringify(page)).byteLength <= WORKSPACE_CHANGES_PAGE_BYTES,
    'Session change steps metadata exceeds the page byte limit.',
  )
export type SessionChangeStepsPage = z.infer<typeof sessionChangeStepsPageSchema>

export const sessionDiffTargetSchema = z.enum([
  'latest_checkpoint',
  'working_tree',
  'checkpoint_range',
])
export type SessionDiffTarget = z.infer<typeof sessionDiffTargetSchema>

const diffSnapshotRequest = {
  snapshotId: z.string().uuid().optional(),
  lookupPath: z.string().min(1).max(4096).optional(),
}
const diffSnapshotMetadata = {
  snapshotId: z.string().uuid().optional(),
  completeness: z.enum(['complete', 'truncated', 'unavailable']).optional(),
  lookedUpFile: workspaceFileChangeSchema.nullable().optional(),
}

function sessionDiffRequest<T extends z.ZodRawShape>(fields: T) {
  const base = { ...fields, sessionId: z.string().uuid() }
  return z.discriminatedUnion('target', [
    z.strictObject({ ...base, target: z.literal('latest_checkpoint') }),
    z.strictObject({ ...base, target: z.literal('working_tree') }),
    z.strictObject({
      ...base,
      target: z.literal('checkpoint_range'),
      fromCheckpointId: z.string().uuid(),
      toCheckpointId: z.string().uuid().nullable(),
    }),
  ])
}

export const sessionDiffReadInputSchema = sessionDiffRequest({
  ...diffSnapshotRequest,
  afterPath: z.string().min(1).max(4096).optional(),
  ignoreWhitespace: z.boolean().optional(),
})
export type SessionDiffReadInput = z.infer<typeof sessionDiffReadInputSchema>

export const sessionDiffPageSchema = z
  .strictObject({
    ...diffSnapshotMetadata,
    sessionId: z.string().uuid(),
    baselineCheckpointId: z.string().uuid().nullable(),
    headCheckpointId: z.string().uuid().nullable(),
    fromCheckpointId: z.string().uuid().nullable(),
    toCheckpointId: z.string().uuid().nullable(),
    target: sessionDiffTargetSchema,
    fileCount: z.number().int().nonnegative().max(WORKSPACE_CHANGE_FILES),
    additions: z.number().int().nonnegative(),
    deletions: z.number().int().nonnegative(),
    files: z.array(workspaceFileChangeSchema).max(WORKSPACE_CHANGE_PAGE_FILES),
    nextPath: z.string().nullable(),
    unavailableReason: z.string().max(1024).nullable(),
  })
  .refine(
    (page) =>
      new TextEncoder().encode(JSON.stringify(page)).byteLength <= WORKSPACE_CHANGES_PAGE_BYTES,
    'Session diff metadata exceeds the page byte limit.',
  )
export type SessionDiffPage = z.infer<typeof sessionDiffPageSchema>

export const sessionDiffFileReadInputSchema = sessionDiffRequest({
  path: z.string().min(1).max(4096),
  side: z.enum(['before', 'after']),
})
export type SessionDiffFileReadInput = z.infer<typeof sessionDiffFileReadInputSchema>

export const workspaceRelativePathSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine(
    (path) =>
      !/^[a-z]:/iu.test(path) &&
      !path.includes('\\') &&
      !path.includes('\0') &&
      path
        .split('/')
        .every((part) => part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git'),
    'Invalid workspace relative path.',
  )

export const sessionLineOriginMetadataSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('recorded_step'),
    runId: z.string().uuid(),
    changeSetId: z.string().uuid(),
    userMessageId: z.string().uuid(),
    agentId: runtimeAgentIdSchema,
    roleId: z.string().nullable(),
    roleSlug: z.string().nullable(),
    roleDisplayName: z.string().nullable(),
    promptSummary: z.string(),
    promptKind: sessionChangeStepPromptKindSchema,
    timestampIso: z.string().datetime(),
  }),
  z.strictObject({ kind: z.literal('before_retained_window') }),
  z.strictObject({ kind: z.literal('external_or_unrecorded') }),
  z.strictObject({ kind: z.literal('untracked_or_unavailable') }),
])
export type SessionLineOriginMetadata = z.infer<typeof sessionLineOriginMetadataSchema>

export const sessionLineOriginBlockSchema = z.strictObject({
  startLine: z.number().int().min(1),
  endLine: z.number().int().min(1),
  sourceKey: z.string().min(1),
  origin: sessionLineOriginMetadataSchema,
})
export type SessionLineOriginBlock = z.infer<typeof sessionLineOriginBlockSchema>

export const sessionLineOriginsReadInputSchema = sessionDiffRequest({
  path: workspaceRelativePathSchema,
})
export type SessionLineOriginsReadInput = z.infer<typeof sessionLineOriginsReadInputSchema>

export const sessionLineOriginsReasonCodeSchema = z.enum([
  'non_git',
  'file_missing',
  'binary_file',
  'too_large',
  'too_many_lines',
  'cancelled',
  'timed_out',
  'checkpoint_unavailable',
  'edit_distance_exceeded',
  'blob_budget_exceeded',
  'history_truncated',
  'unavailable',
])
export type SessionLineOriginsReasonCode = z.infer<typeof sessionLineOriginsReasonCodeSchema>

export const sessionLineOriginsSchema = z
  .strictObject({
    sessionId: z.string().uuid(),
    path: workspaceRelativePathSchema,
    contentHash: workspaceContentHashSchema.nullable(),
    lineCount: z.number().int().min(0).max(SESSION_LINE_ORIGINS_MAX_LINES),
    completeness: z.enum(['complete', 'partial', 'unavailable']),
    unavailableReason: z.string().nullable(),
    unavailableReasonCode: sessionLineOriginsReasonCodeSchema.nullable(),
    inspectedSteps: z.number().int().min(0).max(SESSION_LINE_ORIGINS_MAX_CHECKPOINTS),
    blocks: z.array(sessionLineOriginBlockSchema).max(SESSION_LINE_ORIGINS_MAX_LINES),
  })
  .refine(
    (result) =>
      new TextEncoder().encode(JSON.stringify(result)).byteLength <=
      SESSION_LINE_ORIGINS_MAX_RESPONSE_BYTES,
    'Session line origins exceed the response byte limit.',
  )
export type SessionLineOrigins = z.infer<typeof sessionLineOriginsSchema>

// ---------------------------------------------------------------------------
// Live Uncommitted Working Tree Diff (HEAD -> Working tree)
// ---------------------------------------------------------------------------

export const workingTreeDiffReadInputSchema = z.strictObject({
  ...diffSnapshotRequest,
  sessionId: z.string().uuid(),
  afterPath: z.string().min(1).max(4096).optional(),
  ignoreWhitespace: z.boolean().optional(),
})
export type WorkingTreeDiffReadInput = z.infer<typeof workingTreeDiffReadInputSchema>

export const workingTreeDiffPageSchema = z
  .strictObject({
    ...diffSnapshotMetadata,
    sessionId: z.string().uuid(),
    gitSupported: z.boolean(),
    branchName: z.string().min(1).max(256).nullable(),
    headCommitOid: gitOidSchema.nullable(),
    fileCount: z.number().int().nonnegative().max(WORKSPACE_CHANGE_FILES),
    additions: z.number().int().nonnegative(),
    deletions: z.number().int().nonnegative(),
    files: z.array(workspaceFileChangeSchema).max(WORKSPACE_CHANGE_PAGE_FILES),
    nextPath: z.string().nullable(),
    unavailableReason: z.string().max(1024).nullable(),
  })
  .refine(
    (page) =>
      new TextEncoder().encode(JSON.stringify(page)).byteLength <= WORKSPACE_CHANGES_PAGE_BYTES,
    'Working tree diff metadata exceeds the page byte limit.',
  )
export type WorkingTreeDiffPage = z.infer<typeof workingTreeDiffPageSchema>

export const workingTreeDiffFileReadInputSchema = z.strictObject({
  sessionId: z.string().uuid(),
  path: z.string().min(1).max(4096),
  side: z.enum(['before', 'after']),
})
export type WorkingTreeDiffFileReadInput = z.infer<typeof workingTreeDiffFileReadInputSchema>
