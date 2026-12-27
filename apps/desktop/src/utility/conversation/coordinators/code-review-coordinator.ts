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

export class CodeReviewCoordinator {
  constructor(private readonly core: ConversationRuntimeCore) {}

  private requireAccessibleRootSession(sessionId: string): void {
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
  }

  readCodeTrail(input: ReadCodeTrailInput): RpcResult<ReadCodeTrailResult> {
    try {
      this.requireAccessibleRootSession(input.sessionId)
      const value = this.core.conversations.readCodeTrail(input)
      return value
        ? { ok: true, value }
        : { ok: false, error: { code: 'NOT_FOUND', message: 'Code Trail not found.' } }
    } catch (error) {
      return this.core.sendFailure(error)
    }
  }

  listDecisions(input: CodeReviewDecisionsListInput): RpcResult<CodeReviewDecisionsListResult> {
    try {
      this.requireAccessibleRootSession(input.sessionId)
      return { ok: true, value: this.core.conversations.listCodeReviewDecisions(input) }
    } catch (error) {
      return this.core.sendFailure(error)
    }
  }

  setDecision(input: CodeReviewDecisionSetInput): RpcResult<CodeReviewDecisionSetResult> {
    try {
      this.requireAccessibleRootSession(input.sessionId)
      return { ok: true, value: this.core.conversations.setCodeReviewDecision(input) }
    } catch (error) {
      return this.core.sendFailure(error)
    }
  }

  clearDecisions(input: CodeReviewDecisionsClearInput): RpcResult<CodeReviewDecisionsClearResult> {
    try {
      this.requireAccessibleRootSession(input.sessionId)
      return { ok: true, value: this.core.conversations.clearCodeReviewDecisions(input) }
    } catch (error) {
      return this.core.sendFailure(error)
    }
  }

  async rejectHunk(input: WorkspaceHunkRejectInput): Promise<RpcResult<WorkspaceHunkRejectResult>> {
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
