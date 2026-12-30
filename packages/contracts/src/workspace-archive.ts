import { z } from 'zod'

import {
  errorMessageKeySchema,
  errorMessageParamsSchema,
  titlePlaceholderKindSchema,
  type ErrorMessageParams,
} from './locale.js'
import { targetHostKeySchema } from './runtime-and-sessions.js'
import { workspaceArchiveWorktreeInfoSchema } from './session-worktrees.js'
import { MAX_TOTAL_TERMINALS, terminalQuitSummaryRowSchema } from './terminal.js'
import { utf8ByteLength } from './utf8.js'

export const WORKSPACE_ARCHIVE_TASK_LIMIT = 5
export const WORKSPACE_ARCHIVE_IDENTITY_MAX_BYTES = 2_048
export const WORKSPACE_ARCHIVE_PREVIEW_MS = 120_000
export const WORKSPACE_ARCHIVE_STOP_MS = 15_000

export const workspaceArchiveScopeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('session'), sessionId: z.string().uuid() }),
  z.strictObject({ kind: z.literal('project'), projectId: z.string().uuid() }),
])
export type WorkspaceArchiveScope = z.infer<typeof workspaceArchiveScopeSchema>

export const workspaceArchivePrepareInputSchema = z.strictObject({
  operationId: z.string().uuid(),
  scope: workspaceArchiveScopeSchema,
  targetHostKey: targetHostKeySchema,
})
export type WorkspaceArchivePrepareInput = z.infer<typeof workspaceArchivePrepareInputSchema>
export const workspaceArchiveOperationInputSchema = z.strictObject({
  reconcile: z.boolean().optional(),
  operationId: z.string().uuid(),
  targetHostKey: targetHostKeySchema,
})
export type WorkspaceArchiveOperationInput = z.infer<typeof workspaceArchiveOperationInputSchema>

export const workspaceArchiveTaskSchema = z.strictObject({
  sessionId: z.string().uuid(),
  title: z.string().min(1).max(120),
  titlePlaceholderKind: titlePlaceholderKindSchema.optional(),
  state: z.enum(['running', 'preparing', 'continuing']),
  identity: z
    .string()
    .min(1)
    .max(WORKSPACE_ARCHIVE_IDENTITY_MAX_BYTES)
    .refine(
      (value) => utf8ByteLength(value) <= WORKSPACE_ARCHIVE_IDENTITY_MAX_BYTES,
      `Workspace archive task identity must not exceed ${WORKSPACE_ARCHIVE_IDENTITY_MAX_BYTES} UTF-8 bytes.`,
    ),
})
export type WorkspaceArchiveTask = z.infer<typeof workspaceArchiveTaskSchema>
export const workspaceArchivePreviewSchema = z.strictObject({
  operationId: z.string().uuid(),
  scope: workspaceArchiveScopeSchema,
  title: z.string().min(1).max(4096),
  titlePlaceholderKind: titlePlaceholderKindSchema.optional(),
  projectId: z.string().uuid(),
  tasks: z.array(workspaceArchiveTaskSchema).max(WORKSPACE_ARCHIVE_TASK_LIMIT),
  terminals: z.array(terminalQuitSummaryRowSchema).max(MAX_TOTAL_TERMINALS).optional(),
  worktree: workspaceArchiveWorktreeInfoSchema.optional(),
  blockedReason: z.string().max(1024).optional(),
  blockedReasonKey: errorMessageKeySchema.optional(),
  blockedReasonParams: errorMessageParamsSchema.optional(),
  expiresAt: z.string().datetime(),
})
export type WorkspaceArchivePreview = z.infer<typeof workspaceArchivePreviewSchema>

export const workspaceArchiveReceiptSchema = z.strictObject({
  preview: workspaceArchivePreviewSchema,
  state: z.enum(['prepared', 'stopping', 'archived', 'cancelled', 'not_archived', 'unresolved']),
  tasks: z
    .array(
      z.strictObject({
        sessionId: z.string().uuid(),
        outcome: z.enum(['stopped', 'finished', 'failed', 'unresolved']),
      }),
    )
    .max(WORKSPACE_ARCHIVE_TASK_LIMIT),
  message: z.string().max(2048).optional(),
  messageKey: errorMessageKeySchema.optional(),
  messageParams: errorMessageParamsSchema.optional(),
  worktreeRemoved: z.boolean().optional(),
})
export type WorkspaceArchiveReceipt = z.infer<typeof workspaceArchiveReceiptSchema>

export interface ClassifiedWorkspaceArchiveMessage {
  readonly messageKey: string
  readonly messageParams?: ErrorMessageParams
}

const EXACT_WORKSPACE_ARCHIVE_MESSAGES: Readonly<Record<string, string>> = {
  'More than 5 tasks are active across this Session and its side chats. Wait for tasks to finish before archiving. Nothing was stopped.':
    'archive.blocked.too_many_active_tasks',
  'Wait for active agent work (recovery, fork, rebuild, background tasks, or unconfirmed endings) to finish before archiving. Nothing was stopped.':
    'archive.blocked.unsupported_active_work',
  'Wait for active worktree Git operations to finish before archiving. Nothing was stopped.':
    'archive.blocked.worktree_busy',
  'Close running project terminals before archiving this project. Nothing was stopped.':
    'archive.blocked.terminals_running',
  'Pact closed before this archive finished. It has not been resumed. Check the remaining native work.':
    'archive.receipt.interrupted_on_close',
  'The remaining work has ended. Nothing was archived; review the item again to archive it.':
    'archive.receipt.remaining_work_ended',
  'Nothing was archived.': 'archive.receipt.nothing_archived',
  'The archive result could not be saved. Check this operation after restarting Pact; it will not automatically repeat.':
    'archive.error.receipt_save_failed',
}

export function classifyWorkspaceArchiveMessage(
  message: string | undefined,
): ClassifiedWorkspaceArchiveMessage | undefined {
  if (!message) return undefined
  const messageKey = EXACT_WORKSPACE_ARCHIVE_MESSAGES[message]
  return messageKey ? { messageKey } : undefined
}
