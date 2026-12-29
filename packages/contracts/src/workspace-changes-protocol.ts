import { z } from 'zod'

import {
  workspaceChangeFilePreviewSchema,
  sessionCheckpointRestoreAndForkInputSchema,
  sessionCheckpointRestoreAndForkResultSchema,
} from './conversation-contracts.js'
import { rpcResultSchema } from './ipc-and-health.js'
import {
  sessionCheckpointRestoreInputSchema,
  sessionCheckpointRestorePreviewInputSchema,
  sessionCheckpointRestorePreviewSchema,
  sessionCheckpointRestoreResultSchema,
  sessionCheckpointsListInputSchema,
  sessionCheckpointsListSchema,
  sessionChangeStepsListInputSchema,
  sessionChangeStepsPageSchema,
  sessionLineOriginsReadInputSchema,
  sessionLineOriginsSchema,
  sessionDiffFileReadInputSchema,
  sessionDiffPageSchema,
  sessionDiffReadInputSchema,
  workingTreeDiffFileReadInputSchema,
  workingTreeDiffPageSchema,
  workingTreeDiffReadInputSchema,
  workspaceChangeFileReadInputSchema,
  workspaceChangesReadInputSchema,
  workspaceChangesPageSchema,
  workspaceChangesUndoInputSchema,
} from './workspace-changes.js'

export const workspaceChangeRequests = [
  z.strictObject({
    type: z.literal('workspace-changes.read.request'),
    requestId: z.string().uuid(),
    input: workspaceChangesReadInputSchema,
  }),
  z.strictObject({
    type: z.literal('workspace-changes.file-read.request'),
    requestId: z.string().uuid(),
    input: workspaceChangeFileReadInputSchema,
    remoteRestricted: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal('workspace-changes.undo.request'),
    requestId: z.string().uuid(),
    input: workspaceChangesUndoInputSchema,
    remoteRestricted: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal('session-checkpoints.list.request'),
    requestId: z.string().uuid(),
    input: sessionCheckpointsListInputSchema,
  }),
  z.strictObject({
    type: z.literal('session-checkpoints.preview-restore.request'),
    requestId: z.string().uuid(),
    input: sessionCheckpointRestorePreviewInputSchema,
  }),
  z.strictObject({
    type: z.literal('session-checkpoints.restore.request'),
    requestId: z.string().uuid(),
    input: sessionCheckpointRestoreInputSchema,
    remoteRestricted: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal('session-checkpoints.restore-and-fork.request'),
    requestId: z.string().uuid(),
    input: sessionCheckpointRestoreAndForkInputSchema,
    remoteRestricted: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal('workspace-changes.read-line-origins.request'),
    requestId: z.string().uuid(),
    input: sessionLineOriginsReadInputSchema,
    remoteRestricted: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal('session-change-steps.list.request'),
    requestId: z.string().uuid(),
    input: sessionChangeStepsListInputSchema,
  }),
  z.strictObject({
    type: z.literal('session-diff.read.request'),
    requestId: z.string().uuid(),
    input: sessionDiffReadInputSchema,
  }),
  z.strictObject({
    type: z.literal('session-diff.file-read.request'),
    requestId: z.string().uuid(),
    input: sessionDiffFileReadInputSchema,
    remoteRestricted: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal('working-tree-diff.read.request'),
    requestId: z.string().uuid(),
    input: workingTreeDiffReadInputSchema,
  }),
  z.strictObject({
    type: z.literal('working-tree-diff.file-read.request'),
    requestId: z.string().uuid(),
    input: workingTreeDiffFileReadInputSchema,
    remoteRestricted: z.boolean().optional(),
  }),
] as const

export const workspaceChangeResponses = [
  z.strictObject({
    type: z.literal('workspace-changes.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(workspaceChangesPageSchema),
  }),
  z.strictObject({
    type: z.literal('workspace-changes.file-response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(workspaceChangeFilePreviewSchema),
  }),
  z.strictObject({
    type: z.literal('session-checkpoints.list.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(sessionCheckpointsListSchema),
  }),
  z.strictObject({
    type: z.literal('session-checkpoints.preview-restore.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(sessionCheckpointRestorePreviewSchema),
  }),
  z.strictObject({
    type: z.literal('session-checkpoints.restore.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(sessionCheckpointRestoreResultSchema),
  }),
  z.strictObject({
    type: z.literal('session-checkpoints.restore-and-fork.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(sessionCheckpointRestoreAndForkResultSchema),
  }),
  z.strictObject({
    type: z.literal('workspace-changes.read-line-origins.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(sessionLineOriginsSchema),
  }),
  z.strictObject({
    type: z.literal('session-change-steps.list.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(sessionChangeStepsPageSchema),
  }),
  z.strictObject({
    type: z.literal('session-diff.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(sessionDiffPageSchema),
  }),
  z.strictObject({
    type: z.literal('working-tree-diff.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(workingTreeDiffPageSchema),
  }),
] as const
