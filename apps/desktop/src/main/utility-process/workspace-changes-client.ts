import {
  WORKSPACE_OPERATION_TIMEOUT_MS,
  type ConversationPatch,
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
  type UtilityResponse,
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
