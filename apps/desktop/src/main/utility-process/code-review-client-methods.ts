import {
  SESSION_LINE_ORIGINS_TIMEOUT_MS,
  WORKSPACE_OPERATION_TIMEOUT_MS as WORKSPACE_UNDO_TIMEOUT_MS,
  type CodeReviewDecisionsClearInput,
  type CodeReviewDecisionsClearResult,
  type ReadCodeTrailInput,
  type ReadCodeTrailResult,
  type CodeReviewDecisionsListInput,
  type CodeReviewDecisionsListResult,
  type CodeReviewDecisionSetInput,
  type CodeReviewDecisionSetResult,
  type ProjectDirectoryListInput,
  type ProjectDirectoryListResult,
  type RpcResult,
  type SessionChangeStepsListInput,
  type SessionChangeStepsPage,
  type SessionDiffFileReadInput,
  type SessionDiffPage,
  type SessionDiffReadInput,
  type SessionLineOrigins,
  type SessionLineOriginsReadInput,
  type WorkingTreeDiffFileReadInput,
  type WorkingTreeDiffPage,
  type WorkingTreeDiffReadInput,
  type WorkspaceHunkRejectInput,
  type WorkspaceHunkRejectResult,
  type WorkspaceSymbolDefinitionsInput,
  type WorkspaceSymbolDefinitionsResult,
  type WorkspaceChangeFilePreview,
} from '@pact/contracts'

import type { UtilityTransportCore } from './transport-core'

export const WORKSPACE_IPC_READ_TIMEOUT_MS = WORKSPACE_UNDO_TIMEOUT_MS + 5_000
export const WORKSPACE_IPC_RESTORE_TIMEOUT_MS = WORKSPACE_UNDO_TIMEOUT_MS + 10_000

export abstract class CodeReviewClientMethods {
  protected abstract readonly transport: UtilityTransportCore

  readSessionLineOrigins(
    input: SessionLineOriginsReadInput,
    remoteRestricted?: boolean,
  ): Promise<RpcResult<SessionLineOrigins>> {
    return this.transport.callResult(
      {
        type: 'workspace-changes.read-line-origins.request',
        input,
        ...(remoteRestricted ? { remoteRestricted: true } : {}),
      },
      'workspace-changes.read-line-origins.response',
      SESSION_LINE_ORIGINS_TIMEOUT_MS + 5_000,
      'Unexpected session line origins response.',
    )
  }

  listSessionChangeSteps(
    input: SessionChangeStepsListInput,
  ): Promise<RpcResult<SessionChangeStepsPage>> {
    return this.transport.callResult(
      { type: 'session-change-steps.list.request', input },
      'session-change-steps.list.response',
      WORKSPACE_IPC_READ_TIMEOUT_MS,
      'Unexpected session change steps response.',
    )
  }
  readSessionDiff(input: SessionDiffReadInput): Promise<RpcResult<SessionDiffPage>> {
    return this.transport.callResult(
      { type: 'session-diff.read.request', input },
      'session-diff.response',
      WORKSPACE_IPC_READ_TIMEOUT_MS,
      'Unexpected session diff response.',
    )
  }
  readSessionDiffFile(
    input: SessionDiffFileReadInput,
    remoteRestricted?: boolean,
  ): Promise<RpcResult<WorkspaceChangeFilePreview>> {
    return this.transport.callResult(
      {
        type: 'session-diff.file-read.request',
        input,
        ...(remoteRestricted ? { remoteRestricted: true } : {}),
      },
      'workspace-changes.file-response',
      WORKSPACE_IPC_READ_TIMEOUT_MS,
      'Unexpected session diff file response.',
    )
  }
  readWorkingTreeDiff(input: WorkingTreeDiffReadInput): Promise<RpcResult<WorkingTreeDiffPage>> {
    return this.transport.callResult(
      { type: 'working-tree-diff.read.request', input },
      'working-tree-diff.response',
      WORKSPACE_IPC_READ_TIMEOUT_MS,
      'Unexpected working tree diff response.',
    )
  }
  readWorkingTreeDiffFile(
    input: WorkingTreeDiffFileReadInput,
    remoteRestricted?: boolean,
  ): Promise<RpcResult<WorkspaceChangeFilePreview>> {
    return this.transport.callResult(
      {
        type: 'working-tree-diff.file-read.request',
        input,
        ...(remoteRestricted ? { remoteRestricted: true } : {}),
      },
      'workspace-changes.file-response',
      WORKSPACE_IPC_READ_TIMEOUT_MS,
      'Unexpected working tree diff file response.',
    )
  }
  listProjectDirectory(
    input: ProjectDirectoryListInput,
    remoteRestricted?: boolean,
  ): Promise<RpcResult<ProjectDirectoryListResult>> {
    return this.transport.callResult(
      {
        type: 'project-directory.list.request',
        input,
        ...(remoteRestricted ? { remoteRestricted } : {}),
      },
      'project-directory.list.response',
      WORKSPACE_IPC_READ_TIMEOUT_MS,
      'Unexpected project directory listing response.',
    )
  }
  readCodeTrail(
    input: ReadCodeTrailInput,
    remoteRestricted?: boolean,
  ): Promise<RpcResult<ReadCodeTrailResult>> {
    return this.transport.callResult(
      {
        type: 'code-trail.read.request',
        input,
        ...(remoteRestricted ? { remoteRestricted: true } : {}),
      },
      'code-trail.read.response',
      WORKSPACE_IPC_READ_TIMEOUT_MS,
      'Unexpected Code Trail response.',
    )
  }
  listCodeReviewDecisions(
    input: CodeReviewDecisionsListInput,
    remoteRestricted?: boolean,
  ): Promise<RpcResult<CodeReviewDecisionsListResult>> {
    return this.transport.callResult(
      {
        type: 'code-review-decisions.list.request',
        input,
        ...(remoteRestricted ? { remoteRestricted: true } : {}),
      },
      'code-review-decisions.list.response',
      WORKSPACE_IPC_READ_TIMEOUT_MS,
      'Unexpected code review decisions response.',
    )
  }
  setCodeReviewDecision(
    input: CodeReviewDecisionSetInput,
    remoteRestricted?: boolean,
  ): Promise<RpcResult<CodeReviewDecisionSetResult>> {
    return this.transport.callUncertain(
      {
        type: 'code-review-decisions.set.request',
        input,
        ...(remoteRestricted ? { remoteRestricted: true } : {}),
      },
      'code-review-decisions.set.response',
      WORKSPACE_IPC_READ_TIMEOUT_MS,
      'Unexpected code review decision response.',
      'Review decision changes could not be confirmed. Refresh the review before retrying.',
    )
  }
  clearCodeReviewDecisions(
    input: CodeReviewDecisionsClearInput,
    remoteRestricted?: boolean,
  ): Promise<RpcResult<CodeReviewDecisionsClearResult>> {
    return this.transport.callUncertain(
      {
        type: 'code-review-decisions.clear.request',
        input,
        ...(remoteRestricted ? { remoteRestricted: true } : {}),
      },
      'code-review-decisions.clear.response',
      WORKSPACE_IPC_READ_TIMEOUT_MS,
      'Unexpected code review clear response.',
      'Review decision changes could not be confirmed. Refresh the review before retrying.',
    )
  }
  rejectWorkspaceHunk(
    input: WorkspaceHunkRejectInput,
    remoteRestricted?: boolean,
  ): Promise<RpcResult<WorkspaceHunkRejectResult>> {
    return this.transport.callUncertain(
      {
        type: 'workspace-hunk.reject.request',
        input,
        ...(remoteRestricted ? { remoteRestricted } : {}),
      },
      'workspace-hunk.reject.response',
      WORKSPACE_IPC_RESTORE_TIMEOUT_MS,
      'Unexpected hunk reject response.',
      'Hunk reject timed out or disconnected before confirmation. Refresh the diff and inspect your workspace files before retrying.',
    )
  }
  findWorkspaceSymbolDefinitions(
    input: WorkspaceSymbolDefinitionsInput,
    remoteRestricted?: boolean,
    callerKey?: string,
  ): Promise<RpcResult<WorkspaceSymbolDefinitionsResult>> {
    return this.transport.callResult(
      {
        type: 'workspace-symbol.definitions.request',
        input,
        ...(callerKey ? { callerKey } : {}),
        ...(remoteRestricted ? { remoteRestricted } : {}),
      },
      'workspace-symbol.definitions.response',
      WORKSPACE_IPC_READ_TIMEOUT_MS,
      'Unexpected symbol definition response.',
    )
  }
}
