import {
  SESSION_WORKTREE_OPERATION_TIMEOUT_MS,
  WORKSPACE_OPERATION_TIMEOUT_MS,
  type ConversationPatch,
  type ProjectWorktreeListInput,
  type ProjectWorktreeOverview,
  type RpcResult,
  type SessionCheckpointRestoreAndForkInput,
  type SessionCheckpointRestoreAndForkResult,
  type SessionCheckpointRestoreInput,
  type SessionCheckpointRestorePreview,
  type SessionCheckpointRestorePreviewInput,
  type SessionCheckpointRestoreResult,
  type SessionCheckpointsList,
  type SessionCheckpointsListInput,
  type SessionDiffFileReadInput,
  type SessionDiffPage,
  type SessionDiffReadInput,
  type SessionWorktreeBindInput,
  type SessionWorktreeMutationResult,
  type SessionWorktreeRecreateInput,
  type UtilityResponse,
  type WorktreeCommitInput,
  type WorktreeCommitResult,
  type WorktreeDeliveryInspectInput,
  type WorktreeDeliveryStatus,
  type WorktreeSquashMergeInput,
  type WorktreeSquashMergeResult,
  type WorktreeUndoMergeInput,
  type WorktreeUndoMergeResult,
  type WorkspaceChangeFilePreview,
  type WorkspaceChangeFileReadInput,
  type WorkspaceChangesPage,
  type WorkspaceChangesReadInput,
  type WorkspaceChangesUndoInput,
} from '@pact/contracts'

import type { UtilityRequestPayload, UtilityTransportResult } from './client'

const WORKSPACE_IPC_READ_TIMEOUT_MS = WORKSPACE_OPERATION_TIMEOUT_MS + 5_000
const WORKSPACE_IPC_RESTORE_TIMEOUT_MS = WORKSPACE_OPERATION_TIMEOUT_MS + 10_000
const WORKSPACE_IPC_RESTORE_AND_FORK_TIMEOUT_MS = WORKSPACE_OPERATION_TIMEOUT_MS + 45_000
const WORKTREE_IPC_TIMEOUT_MS = SESSION_WORKTREE_OPERATION_TIMEOUT_MS + 10_000

type UtilityRequester = (
  request: UtilityRequestPayload,
  expectedResponseType: UtilityResponse['type'],
  timeoutMs?: number,
) => Promise<UtilityTransportResult>

export interface WorkspaceChangesUtilityClientMethods {
  readWorkspaceChanges(input: WorkspaceChangesReadInput): Promise<RpcResult<WorkspaceChangesPage>>
  readWorkspaceChangeFile(
    input: WorkspaceChangeFileReadInput,
  ): Promise<RpcResult<WorkspaceChangeFilePreview>>
  undoWorkspaceChanges(input: WorkspaceChangesUndoInput): Promise<RpcResult<ConversationPatch>>
  listSessionCheckpoints?(
    input: SessionCheckpointsListInput,
  ): Promise<RpcResult<SessionCheckpointsList>>
  previewSessionCheckpointRestore?(
    input: SessionCheckpointRestorePreviewInput,
  ): Promise<RpcResult<SessionCheckpointRestorePreview>>
  restoreSessionCheckpoint?(
    input: SessionCheckpointRestoreInput,
  ): Promise<RpcResult<SessionCheckpointRestoreResult>>
  restoreAndForkSessionCheckpoint?(
    input: SessionCheckpointRestoreAndForkInput,
  ): Promise<RpcResult<SessionCheckpointRestoreAndForkResult>>
  readSessionDiff?(input: SessionDiffReadInput): Promise<RpcResult<SessionDiffPage>>
  readSessionDiffFile?(
    input: SessionDiffFileReadInput,
  ): Promise<RpcResult<WorkspaceChangeFilePreview>>
  listProjectWorktrees?(
    input: ProjectWorktreeListInput,
  ): Promise<RpcResult<ProjectWorktreeOverview>>
  bindSessionWorktree?(
    input: SessionWorktreeBindInput,
  ): Promise<RpcResult<SessionWorktreeMutationResult>>
  recreateSessionWorktree?(
    input: SessionWorktreeRecreateInput,
  ): Promise<RpcResult<SessionWorktreeMutationResult>>
  inspectWorktreeDelivery?(
    input: WorktreeDeliveryInspectInput,
  ): Promise<RpcResult<WorktreeDeliveryStatus>>
  commitWorktree?(input: WorktreeCommitInput): Promise<RpcResult<WorktreeCommitResult>>
  squashMergeWorktree?(
    input: WorktreeSquashMergeInput,
  ): Promise<RpcResult<WorktreeSquashMergeResult>>
  undoWorktreeMerge?(input: WorktreeUndoMergeInput): Promise<RpcResult<WorktreeUndoMergeResult>>
}

export async function forwardReadWorkspaceChanges(
  request: UtilityRequester,
  input: WorkspaceChangesReadInput,
): Promise<RpcResult<WorkspaceChangesPage>> {
  const result = await request(
    { type: 'workspace-changes.read.request', input },
    'workspace-changes.response',
    WORKSPACE_IPC_READ_TIMEOUT_MS,
  )
  if (result.kind !== 'response') return { ok: false, error: result.error }
  return result.response.type === 'workspace-changes.response'
    ? result.response.result
    : { ok: false, error: { code: 'INTERNAL', message: 'Unexpected workspace changes response.' } }
}

export async function forwardReadWorkspaceChangeFile(
  request: UtilityRequester,
  input: WorkspaceChangeFileReadInput,
): Promise<RpcResult<WorkspaceChangeFilePreview>> {
  const result = await request(
    { type: 'workspace-changes.file-read.request', input },
    'workspace-changes.file-response',
    WORKSPACE_IPC_READ_TIMEOUT_MS,
  )
  if (result.kind !== 'response') return { ok: false, error: result.error }
  return result.response.type === 'workspace-changes.file-response'
    ? result.response.result
    : { ok: false, error: { code: 'INTERNAL', message: 'Unexpected saved preview response.' } }
}

export async function forwardListSessionCheckpoints(
  request: UtilityRequester,
  input: SessionCheckpointsListInput,
): Promise<RpcResult<SessionCheckpointsList>> {
  const result = await request(
    { type: 'session-checkpoints.list.request', input },
    'session-checkpoints.list.response',
    WORKSPACE_IPC_READ_TIMEOUT_MS,
  )
  if (result.kind !== 'response') return { ok: false, error: result.error }
  return result.response.type === 'session-checkpoints.list.response'
    ? result.response.result
    : { ok: false, error: { code: 'INTERNAL', message: 'Unexpected checkpoints list response.' } }
}

export async function forwardPreviewSessionCheckpointRestore(
  request: UtilityRequester,
  input: SessionCheckpointRestorePreviewInput,
): Promise<RpcResult<SessionCheckpointRestorePreview>> {
  const result = await request(
    { type: 'session-checkpoints.preview-restore.request', input },
    'session-checkpoints.preview-restore.response',
    WORKSPACE_IPC_RESTORE_TIMEOUT_MS,
  )
  if (result.kind !== 'response') return { ok: false, error: result.error }
  return result.response.type === 'session-checkpoints.preview-restore.response'
    ? result.response.result
    : { ok: false, error: { code: 'INTERNAL', message: 'Unexpected restore preview response.' } }
}

export async function forwardRestoreSessionCheckpoint(
  request: UtilityRequester,
  input: SessionCheckpointRestoreInput,
): Promise<RpcResult<SessionCheckpointRestoreResult>> {
  const result = await request(
    { type: 'session-checkpoints.restore.request', input },
    'session-checkpoints.restore.response',
    WORKSPACE_IPC_RESTORE_TIMEOUT_MS,
  )
  if (result.kind === 'not-sent') return { ok: false, error: result.error }
  if (result.kind === 'unknown-delivery') {
    return {
      ok: false,
      error: {
        code: 'UNCERTAIN',
        message:
          'Checkpoint restore timed out or disconnected before confirmation. Inspect your workspace files before retrying.',
      },
    }
  }
  return result.response.type === 'session-checkpoints.restore.response'
    ? result.response.result
    : { ok: false, error: { code: 'INTERNAL', message: 'Unexpected checkpoint restore response.' } }
}

export async function forwardRestoreAndForkSessionCheckpoint(
  request: UtilityRequester,
  input: SessionCheckpointRestoreAndForkInput,
): Promise<RpcResult<SessionCheckpointRestoreAndForkResult>> {
  const result = await request(
    { type: 'session-checkpoints.restore-and-fork.request', input },
    'session-checkpoints.restore-and-fork.response',
    WORKSPACE_IPC_RESTORE_AND_FORK_TIMEOUT_MS,
  )
  if (result.kind === 'not-sent') return { ok: false, error: result.error }
  if (result.kind === 'unknown-delivery') {
    return {
      ok: false,
      error: {
        code: 'UNCERTAIN',
        message:
          'Restore and fork timed out or disconnected before confirmation. Inspect your workspace files and sidebar before retrying.',
      },
    }
  }
  return result.response.type === 'session-checkpoints.restore-and-fork.response'
    ? result.response.result
    : { ok: false, error: { code: 'INTERNAL', message: 'Unexpected restore-and-fork response.' } }
}

export async function forwardReadSessionDiff(
  request: UtilityRequester,
  input: SessionDiffReadInput,
): Promise<RpcResult<SessionDiffPage>> {
  const result = await request(
    { type: 'session-diff.read.request', input },
    'session-diff.response',
    WORKSPACE_IPC_READ_TIMEOUT_MS,
  )
  if (result.kind !== 'response') return { ok: false, error: result.error }
  return result.response.type === 'session-diff.response'
    ? result.response.result
    : { ok: false, error: { code: 'INTERNAL', message: 'Unexpected session diff response.' } }
}

export async function forwardReadSessionDiffFile(
  request: UtilityRequester,
  input: SessionDiffFileReadInput,
): Promise<RpcResult<WorkspaceChangeFilePreview>> {
  const result = await request(
    { type: 'session-diff.file-read.request', input },
    'workspace-changes.file-response',
    WORKSPACE_IPC_READ_TIMEOUT_MS,
  )
  if (result.kind !== 'response') return { ok: false, error: result.error }
  return result.response.type === 'workspace-changes.file-response'
    ? result.response.result
    : { ok: false, error: { code: 'INTERNAL', message: 'Unexpected session diff file response.' } }
}

export async function forwardListProjectWorktrees(
  request: UtilityRequester,
  input: ProjectWorktreeListInput,
): Promise<RpcResult<ProjectWorktreeOverview>> {
  const result = await request(
    { type: 'project-worktrees.list.request', input },
    'project-worktrees.list.response',
    WORKSPACE_IPC_READ_TIMEOUT_MS,
  )
  if (result.kind !== 'response') return { ok: false, error: result.error }
  return result.response.type === 'project-worktrees.list.response'
    ? result.response.result
    : { ok: false, error: { code: 'INTERNAL', message: 'Unexpected project worktrees response.' } }
}

export async function forwardBindSessionWorktree(
  request: UtilityRequester,
  input: SessionWorktreeBindInput,
): Promise<RpcResult<SessionWorktreeMutationResult>> {
  const result = await request(
    { type: 'session-worktree.bind.request', input },
    'session-worktree.bind.response',
    WORKTREE_IPC_TIMEOUT_MS,
  )
  if (result.kind === 'not-sent') return { ok: false, error: result.error }
  if (result.kind === 'unknown-delivery') {
    return {
      ok: false,
      error: {
        code: 'UNCERTAIN',
        message:
          'Worktree switch timed out before confirmation. Refresh the Session before retrying.',
      },
    }
  }
  return result.response.type === 'session-worktree.bind.response'
    ? result.response.result
    : { ok: false, error: { code: 'INTERNAL', message: 'Unexpected session worktree response.' } }
}

export async function forwardRecreateSessionWorktree(
  request: UtilityRequester,
  input: SessionWorktreeRecreateInput,
): Promise<RpcResult<SessionWorktreeMutationResult>> {
  const result = await request(
    { type: 'session-worktree.recreate.request', input },
    'session-worktree.recreate.response',
    WORKTREE_IPC_TIMEOUT_MS,
  )
  if (result.kind === 'not-sent') return { ok: false, error: result.error }
  if (result.kind === 'unknown-delivery') {
    return {
      ok: false,
      error: {
        code: 'UNCERTAIN',
        message:
          'Worktree recreation timed out before confirmation. Refresh the Session before retrying.',
      },
    }
  }
  return result.response.type === 'session-worktree.recreate.response'
    ? result.response.result
    : { ok: false, error: { code: 'INTERNAL', message: 'Unexpected worktree recreate response.' } }
}

export async function forwardInspectWorktreeDelivery(
  request: UtilityRequester,
  input: WorktreeDeliveryInspectInput,
): Promise<RpcResult<WorktreeDeliveryStatus>> {
  const result = await request(
    { type: 'worktree-delivery.inspect.request', input },
    'worktree-delivery.inspect.response',
    WORKTREE_IPC_TIMEOUT_MS,
  )
  if (result.kind !== 'response') return { ok: false, error: result.error }
  return result.response.type === 'worktree-delivery.inspect.response'
    ? result.response.result
    : { ok: false, error: { code: 'INTERNAL', message: 'Unexpected worktree delivery response.' } }
}

export async function forwardCommitWorktree(
  request: UtilityRequester,
  input: WorktreeCommitInput,
): Promise<RpcResult<WorktreeCommitResult>> {
  const result = await request(
    { type: 'worktree-delivery.commit.request', input },
    'worktree-delivery.commit.response',
    WORKTREE_IPC_TIMEOUT_MS,
  )
  if (result.kind === 'not-sent') return { ok: false, error: result.error }
  if (result.kind === 'unknown-delivery') {
    return {
      ok: false,
      error: {
        code: 'UNCERTAIN',
        message: 'Commit timed out before confirmation. Recheck status before retrying.',
      },
    }
  }
  return result.response.type === 'worktree-delivery.commit.response'
    ? result.response.result
    : { ok: false, error: { code: 'INTERNAL', message: 'Unexpected worktree commit response.' } }
}

export async function forwardSquashMergeWorktree(
  request: UtilityRequester,
  input: WorktreeSquashMergeInput,
): Promise<RpcResult<WorktreeSquashMergeResult>> {
  const result = await request(
    { type: 'worktree-delivery.squash-merge.request', input },
    'worktree-delivery.squash-merge.response',
    WORKTREE_IPC_TIMEOUT_MS,
  )
  if (result.kind === 'not-sent') return { ok: false, error: result.error }
  if (result.kind === 'unknown-delivery') {
    return {
      ok: false,
      error: {
        code: 'UNCERTAIN',
        message: 'Squash merge timed out before confirmation. Recheck status before retrying.',
      },
    }
  }
  return result.response.type === 'worktree-delivery.squash-merge.response'
    ? result.response.result
    : { ok: false, error: { code: 'INTERNAL', message: 'Unexpected squash merge response.' } }
}

export async function forwardUndoWorktreeMerge(
  request: UtilityRequester,
  input: WorktreeUndoMergeInput,
): Promise<RpcResult<WorktreeUndoMergeResult>> {
  const result = await request(
    { type: 'worktree-delivery.undo-merge.request', input },
    'worktree-delivery.undo-merge.response',
    WORKTREE_IPC_TIMEOUT_MS,
  )
  if (result.kind === 'not-sent') return { ok: false, error: result.error }
  if (result.kind === 'unknown-delivery') {
    return {
      ok: false,
      error: {
        code: 'UNCERTAIN',
        message: 'Undo merge timed out before confirmation. Recheck status before retrying.',
      },
    }
  }
  return result.response.type === 'worktree-delivery.undo-merge.response'
    ? result.response.result
    : { ok: false, error: { code: 'INTERNAL', message: 'Unexpected undo merge response.' } }
}

export function createWorkspaceChangesClientMethods(
  request: UtilityRequester,
  toPatch: (result: UtilityTransportResult) => RpcResult<ConversationPatch>,
  undoTimeoutMs: number,
): Required<WorkspaceChangesUtilityClientMethods> {
  return {
    readWorkspaceChanges: (input) => forwardReadWorkspaceChanges(request, input),
    readWorkspaceChangeFile: (input) => forwardReadWorkspaceChangeFile(request, input),
    undoWorkspaceChanges: async (input) =>
      toPatch(
        await request(
          { type: 'workspace-changes.undo.request', input },
          'conversation.patch.response',
          undoTimeoutMs,
        ),
      ),
    listSessionCheckpoints: (input) => forwardListSessionCheckpoints(request, input),
    previewSessionCheckpointRestore: (input) =>
      forwardPreviewSessionCheckpointRestore(request, input),
    restoreSessionCheckpoint: (input) => forwardRestoreSessionCheckpoint(request, input),
    restoreAndForkSessionCheckpoint: (input) =>
      forwardRestoreAndForkSessionCheckpoint(request, input),
    readSessionDiff: (input) => forwardReadSessionDiff(request, input),
    readSessionDiffFile: (input) => forwardReadSessionDiffFile(request, input),
    listProjectWorktrees: (input) => forwardListProjectWorktrees(request, input),
    bindSessionWorktree: (input) => forwardBindSessionWorktree(request, input),
    recreateSessionWorktree: (input) => forwardRecreateSessionWorktree(request, input),
    inspectWorktreeDelivery: (input) => forwardInspectWorktreeDelivery(request, input),
    commitWorktree: (input) => forwardCommitWorktree(request, input),
    squashMergeWorktree: (input) => forwardSquashMergeWorktree(request, input),
    undoWorktreeMerge: (input) => forwardUndoWorktreeMerge(request, input),
  }
}
