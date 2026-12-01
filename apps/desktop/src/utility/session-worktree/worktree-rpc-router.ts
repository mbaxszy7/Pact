import { utilityResponseSchema, type UtilityRequest, type UtilityResponse } from '@pact/contracts'

import type { SessionWorktreeManager } from './session-worktree-manager'
import type { WorktreeDeliveryService } from './worktree-delivery-service'

export interface WorktreeRpcContext {
  readonly sessionWorktrees: SessionWorktreeManager
  readonly worktreeDelivery: WorktreeDeliveryService
  readonly onNativeMetadataChanged: () => void
  readonly postResponse: (response: UtilityResponse) => void
  readonly runRequest: (task: () => Promise<void>) => void
}

/**
 * Handles all worktree lifecycle and local delivery RPC requests for the Utility process,
 * keeping `utility/index.ts` focused on composition and lifecycle.
 */
export function handleWorktreeRpcRequest(
  request: UtilityRequest,
  context: WorktreeRpcContext,
): boolean {
  switch (request.type) {
    case 'project-worktrees.list.request': {
      const { input, requestId } = request
      context.runRequest(async () => {
        context.postResponse(
          utilityResponseSchema.parse({
            type: 'project-worktrees.list.response',
            requestId,
            result: await context.sessionWorktrees.listProjectWorktrees(input.projectId),
          }),
        )
      })
      return true
    }

    case 'session-worktree.bind.request': {
      const { input, requestId } = request
      context.runRequest(async () => {
        const result = await context.sessionWorktrees.bindSessionWorktree(input)
        if (result.ok) context.onNativeMetadataChanged()
        context.postResponse(
          utilityResponseSchema.parse({
            type: 'session-worktree.bind.response',
            requestId,
            result,
          }),
        )
      })
      return true
    }

    case 'session-worktree.recreate.request': {
      const { input, requestId } = request
      context.runRequest(async () => {
        const result = await context.sessionWorktrees.recreateMissingWorktree(input)
        if (result.ok) context.onNativeMetadataChanged()
        context.postResponse(
          utilityResponseSchema.parse({
            type: 'session-worktree.recreate.response',
            requestId,
            result,
          }),
        )
      })
      return true
    }

    case 'worktree-delivery.inspect.request': {
      const { input, requestId } = request
      context.runRequest(async () => {
        context.postResponse(
          utilityResponseSchema.parse({
            type: 'worktree-delivery.inspect.response',
            requestId,
            result: await context.worktreeDelivery.inspectDelivery(input),
          }),
        )
      })
      return true
    }

    case 'worktree-delivery.commit.request': {
      const { input, requestId } = request
      context.runRequest(async () => {
        const result = await context.worktreeDelivery.commitWorktree(input)
        if (result.ok) context.onNativeMetadataChanged()
        context.postResponse(
          utilityResponseSchema.parse({
            type: 'worktree-delivery.commit.response',
            requestId,
            result,
          }),
        )
      })
      return true
    }

    case 'worktree-delivery.squash-merge.request': {
      const { input, requestId } = request
      context.runRequest(async () => {
        const result = await context.worktreeDelivery.squashMergeWorktree(input)
        if (result.ok) context.onNativeMetadataChanged()
        context.postResponse(
          utilityResponseSchema.parse({
            type: 'worktree-delivery.squash-merge.response',
            requestId,
            result,
          }),
        )
      })
      return true
    }

    case 'worktree-delivery.undo-merge.request': {
      const { input, requestId } = request
      context.runRequest(async () => {
        const result = await context.worktreeDelivery.undoWorktreeMerge(input)
        if (result.ok) context.onNativeMetadataChanged()
        context.postResponse(
          utilityResponseSchema.parse({
            type: 'worktree-delivery.undo-merge.response',
            requestId,
            result,
          }),
        )
      })
      return true
    }

    default:
      return false
  }
}
