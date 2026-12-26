import type { UtilityRequest, UtilityResponse } from '@pact/contracts'

import type { SessionWorktreeManager } from './session-worktree-manager'
import type { WorktreeDeliveryService } from './worktree-delivery-service'

type WorktreeUtilityResponse = Extract<
  UtilityResponse,
  {
    type:
      | 'project-worktrees.list.response'
      | 'session-worktree.inspect-main.response'
      | 'session-worktree.inspect-exit.response'
      | 'session-worktree.bind.response'
      | 'session-worktree.recreate.response'
      | 'worktree-delivery.inspect.response'
      | 'worktree-delivery.commit.response'
      | 'worktree-delivery.squash-merge.response'
      | 'worktree-delivery.undo-merge.response'
  }
>
type WorktreeResultPayloadOf<TType extends WorktreeUtilityResponse['type']> = Extract<
  WorktreeUtilityResponse,
  { type: TType }
>['result']

export interface WorktreeRpcContext {
  readonly sessionWorktrees: SessionWorktreeManager
  readonly worktreeDelivery: WorktreeDeliveryService
  readonly onNativeMetadataChanged: () => void
  readonly replyAsync: <TType extends WorktreeUtilityResponse['type']>(
    type: TType,
    requestId: string,
    work: () => Promise<WorktreeResultPayloadOf<TType>>,
  ) => void
}

export type WorktreeUtilityRequest = Extract<
  UtilityRequest,
  {
    type:
      | 'project-worktrees.list.request'
      | 'session-worktree.inspect-main.request'
      | 'session-worktree.inspect-exit.request'
      | 'session-worktree.bind.request'
      | 'session-worktree.recreate.request'
      | 'worktree-delivery.inspect.request'
      | 'worktree-delivery.commit.request'
      | 'worktree-delivery.squash-merge.request'
      | 'worktree-delivery.undo-merge.request'
  }
>

/**
 * Handles all worktree lifecycle and local delivery RPC requests for the Utility process,
 * keeping `utility/index.ts` focused on composition and lifecycle.
 */
export function handleWorktreeRpcRequest(
  request: UtilityRequest,
  context: WorktreeRpcContext,
): request is WorktreeUtilityRequest {
  switch (request.type) {
    case 'project-worktrees.list.request': {
      const { input, requestId } = request
      context.replyAsync('project-worktrees.list.response', requestId, () =>
        context.sessionWorktrees.listProjectWorktrees(input.projectId, input.sessionId),
      )
      return true
    }

    case 'session-worktree.inspect-main.request': {
      context.replyAsync('session-worktree.inspect-main.response', request.requestId, () =>
        context.sessionWorktrees.inspectMainForWorktreePromotion(request.input),
      )
      return true
    }
    case 'session-worktree.inspect-exit.request': {
      context.replyAsync('session-worktree.inspect-exit.response', request.requestId, () =>
        context.sessionWorktrees.inspectWorktreeForExit(request.input),
      )
      return true
    }
    case 'session-worktree.bind.request': {
      const { input, requestId } = request
      context.replyAsync('session-worktree.bind.response', requestId, async () => {
        const result = await context.sessionWorktrees.bindSessionWorktree(
          input,
          request.remoteRestricted ? { remoteRestricted: true } : undefined,
        )
        if (result.ok) context.onNativeMetadataChanged()
        return result
      })
      return true
    }

    case 'session-worktree.recreate.request': {
      const { input, requestId, remoteRestricted } = request
      context.replyAsync('session-worktree.recreate.response', requestId, async () => {
        const result = await context.sessionWorktrees.recreateMissingWorktree(
          input,
          remoteRestricted ? { remoteRestricted: true } : undefined,
        )
        if (result.ok) context.onNativeMetadataChanged()
        return result
      })
      return true
    }

    case 'worktree-delivery.inspect.request': {
      const { input, requestId } = request
      context.replyAsync('worktree-delivery.inspect.response', requestId, () =>
        context.worktreeDelivery.inspectDelivery(input),
      )
      return true
    }

    case 'worktree-delivery.commit.request': {
      const { input, requestId, remoteRestricted } = request
      context.replyAsync('worktree-delivery.commit.response', requestId, async () => {
        const result = await context.worktreeDelivery.commitWorktree(
          input,
          remoteRestricted ? { remoteRestricted: true } : undefined,
        )
        if (result.ok) context.onNativeMetadataChanged()
        return result
      })
      return true
    }

    case 'worktree-delivery.squash-merge.request': {
      const { input, requestId, remoteRestricted } = request
      context.replyAsync('worktree-delivery.squash-merge.response', requestId, async () => {
        const result = await context.worktreeDelivery.squashMergeWorktree(
          input,
          remoteRestricted ? { remoteRestricted: true } : undefined,
        )
        if (result.ok) context.onNativeMetadataChanged()
        return result
      })
      return true
    }

    case 'worktree-delivery.undo-merge.request': {
      const { input, requestId, remoteRestricted } = request
      context.replyAsync('worktree-delivery.undo-merge.response', requestId, async () => {
        const result = await context.worktreeDelivery.undoWorktreeMerge(
          input,
          remoteRestricted ? { remoteRestricted: true } : undefined,
        )
        if (result.ok) context.onNativeMetadataChanged()
        return result
      })
      return true
    }

    default:
      return false
  }
}
