import type {
  CodeReviewDecisionsClearInput,
  CodeReviewDecisionsClearResult,
  ReadCodeTrailInput,
  ReadCodeTrailResult,
  CodeReviewDecisionsListInput,
  CodeReviewDecisionsListResult,
  CodeReviewDecisionSetInput,
  CodeReviewDecisionSetResult,
  RpcResult,
  WorkspaceHunkRejectInput,
  WorkspaceHunkRejectResult,
} from '@pact/contracts'

import type { ConversationRuntimeCore } from '../conversation-runtime-core'

import {
  validateRemoteScopedRelativePath,
  verifyGitWorktreeRoot,
} from '../../workspace-changes/git-checkpoint-store'
import { WorkspaceChangeError } from '../../workspace-changes/workspace-restore-engine'

const hiddenFile: RpcResult<never> = {
  ok: false,
  error: { code: 'PERMISSION_DENIED', message: 'This file cannot be reviewed remotely.' },
}

export class CodeReviewCoordinator {
  constructor(private readonly core: ConversationRuntimeCore) {}

  private requireAccessibleRootSession(sessionId: string) {
    if (this.core.disposed) throw new Error('Code review is unavailable.')
    const session = this.core.sessions.find(sessionId)
    if (!session || session.status === 'archived') {
      throw new Error('This Session is unavailable.')
    }
    if (session.parentSessionId) {
      throw new Error('Code Review Workbench is only available for root Sessions.')
    }
    const project = this.core.projects.find(session.projectId)
    if (!project || project.archivedAt) {
      throw new Error('This Project is unavailable.')
    }
    return { session, project }
  }

  private async resolveRemotePathVisibility(sessionId: string, remoteRestricted: boolean) {
    const { session, project } = this.requireAccessibleRootSession(sessionId)
    if (!remoteRestricted) return undefined
    const { effectiveCwd } = this.core.resolveSessionWorkspaceRoot(session, project)
    let repoPrefix = ''
    if (project.kind === 'git') {
      const signal = AbortSignal.timeout(5_000)
      const root = await verifyGitWorktreeRoot(effectiveCwd, signal, {
        allowSubdirectory: true,
        requireCanonicalMatch: true,
      })
      signal.throwIfAborted()
      const current = this.requireAccessibleRootSession(sessionId)
      if (
        current.session.workspaceGeneration !== session.workspaceGeneration ||
        current.project.id !== project.id ||
        root.scopeRoot !== effectiveCwd ||
        this.core.resolveSessionWorkspaceRoot(current.session, current.project).effectiveCwd !==
          effectiveCwd
      ) {
        throw new WorkspaceChangeError(
          'CONFLICT',
          'The Session workspace changed during code review.',
        )
      }
      repoPrefix = root.repoPrefix
    }
    return (filePath: string) => validateRemoteScopedRelativePath(filePath, repoPrefix).ok
  }

  async readCodeTrail(
    input: ReadCodeTrailInput,
    remoteRestricted = false,
  ): Promise<RpcResult<ReadCodeTrailResult>> {
    try {
      const isPathVisible = await this.resolveRemotePathVisibility(
        input.sessionId,
        remoteRestricted,
      )
      const value = this.core.conversations.readCodeTrail(input)
      if (!value)
        return { ok: false, error: { code: 'NOT_FOUND', message: 'Code Trail not found.' } }
      if (!isPathVisible) return { ok: true, value }
      if (value.trail.steps.some((step) => !isPathVisible(step.filePath))) return hiddenFile
      const threads = value.threads.filter((thread) => isPathVisible(thread.filePath))
      return { ok: true, value: { ...value, threads } }
    } catch (error) {
      return this.core.sendFailure(error)
    }
  }

  async listDecisions(
    input: CodeReviewDecisionsListInput,
    remoteRestricted = false,
  ): Promise<RpcResult<CodeReviewDecisionsListResult>> {
    try {
      const isPathVisible = await this.resolveRemotePathVisibility(
        input.sessionId,
        remoteRestricted,
      )
      return {
        ok: true,
        value: this.core.conversations.listCodeReviewDecisions(
          input,
          isPathVisible ? { isPathVisible } : undefined,
        ),
      }
    } catch (error) {
      return this.core.sendFailure(error)
    }
  }

  async setDecision(
    input: CodeReviewDecisionSetInput,
    remoteRestricted = false,
  ): Promise<RpcResult<CodeReviewDecisionSetResult>> {
    try {
      const isPathVisible = await this.resolveRemotePathVisibility(
        input.sessionId,
        remoteRestricted,
      )
      if (isPathVisible && !isPathVisible(input.filePath)) return hiddenFile
      return { ok: true, value: this.core.conversations.setCodeReviewDecision(input) }
    } catch (error) {
      return this.core.sendFailure(error)
    }
  }

  async clearDecisions(
    input: CodeReviewDecisionsClearInput,
    remoteRestricted = false,
  ): Promise<RpcResult<CodeReviewDecisionsClearResult>> {
    try {
      const isPathVisible = await this.resolveRemotePathVisibility(
        input.sessionId,
        remoteRestricted,
      )
      if (isPathVisible && input.filePath !== undefined && !isPathVisible(input.filePath))
        return hiddenFile
      return {
        ok: true,
        value: this.core.conversations.clearCodeReviewDecisions(
          input,
          isPathVisible ? { isPathVisible } : undefined,
        ),
      }
    } catch (error) {
      return this.core.sendFailure(error)
    }
  }

  async rejectHunk(
    input: WorkspaceHunkRejectInput,
    remoteRestricted = false,
  ): Promise<RpcResult<WorkspaceHunkRejectResult>> {
    if (this.core.gate.nativeQuitSealed()) return this.core.quitPrepared()
    try {
      this.requireAccessibleRootSession(input.sessionId)
      if (!this.core.workspaceChanges || this.core.disposed) {
        throw new Error('Workspace hunk rejection is unavailable.')
      }
      if (
        this.core.workspaceChanges.hasActiveSessionWrite(input.sessionId) ||
        this.core.gate.hasSessionOperation(input.sessionId, { includeBackground: true })
      ) {
        return {
          ok: false,
          error: {
            code: 'WORKSPACE_BUSY',
            message:
              'Wait for active operations in this session to finish before modifying workspace files.',
          },
        }
      }

      let syncOutcome:
        | ReturnType<ConversationRuntimeCore['conversations']['applyHunkRejectPostCommitInTx']>
        | undefined

      const value = await this.core.workspaceChanges.rejectHunk(input, {
        remoteRestricted,
        workspaceBusy: (projectId, canonicalRoot) =>
          this.core.gate.workspaceRootHasNativeWork(projectId, canonicalRoot),
        findOverlappingDrafts: ({ filePath, modStartLine, modLineCount, wholeFile }) =>
          this.core.conversations.findOverlappingUnqueuedFileDrafts({
            sessionId: input.sessionId,
            filePath,
            modStartLine,
            modLineCount,
            wholeFile,
          }),
        onCommittedInTransaction: (tx, now, params) => {
          syncOutcome = this.core.conversations.applyHunkRejectPostCommitInTx(tx, {
            sessionId: input.sessionId,
            scopeKey: input.scopeKey,
            filePath: params.filePath,
            hunkKey: input.hunkKey,
            origLineCount: input.origLineCount,
            modStartLine: input.modStartLine,
            modLineCount: input.modLineCount,
            wholeFile: Boolean(input.wholeFile),
            preRejectLiveSha256: params.preRejectLiveSha256,
            expectedCommentsRevision: params.expectedCommentsRevision,
            newLiveContent: params.newLiveContent,
            newLiveSha256: params.newLiveSha256,
            discardCommentIds: params.discardCommentIds,
            now,
          })
          return {
            discardedCommentIds: syncOutcome.discardedCommentIds,
            reanchoredCommentCount: syncOutcome.reanchoredCommentCount,
            commentsRevision: syncOutcome.commentsRevision,
          }
        },
      })

      if (syncOutcome) {
        const patch = this.core.conversations.createHunkRejectSyncPatch(
          input.sessionId,
          syncOutcome,
        )
        if (patch) this.core.publish(patch)
      }

      return { ok: true, value }
    } catch (error) {
      return this.core.sendFailure(error)
    }
  }
}
