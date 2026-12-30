import type {
  CreateSideChatInput,
  CreateSideChatReceipt,
  DiscardEmptySideChatInput,
  DiscardEmptySideChatResult,
  ListSideChatsInput,
  ListSideChatsPage,
  ReadSideChatReceiptInput,
  RpcResult,
} from '@pact/contracts'

import { collaborationInputGate } from '@pact/contracts'
import { RunOperationConflictError } from '@pact/persistence'

import type { ConversationRuntimeCore } from '../conversation-runtime-core'

import { BACKGROUND_INPUT_REASON } from '../conversation-types'

export class SideChatCoordinator {
  constructor(private readonly core: ConversationRuntimeCore) {}

  private assertParentReadyForSideChatCreation({
    parentSessionId,
    origin,
    operationId,
  }: CreateSideChatInput): RpcResult<never> | undefined {
    if (this.core.disposed) return this.core.shuttingDown()
    if (this.core.gate.nativeQuitSealed()) return this.core.quitPrepared()
    if (this.core.conversations.archives.blocksSession(parentSessionId)) {
      return this.core.archiveBusy()
    }
    const parent = this.core.sessions.find(parentSessionId)
    if (!parent || parent.status === 'archived') {
      throw new RunOperationConflictError('The parent Session is unavailable.')
    }
    if (parent.parentSessionId) {
      throw new RunOperationConflictError('Side chats cannot be nested inside another side chat.')
    }
    if (origin !== 'btw' || this.core.conversations.readCreateSideChatReceipt(operationId))
      return undefined

    if (this.core.conversations.rebuildInputRecovery(parentSessionId))
      throw new RunOperationConflictError(
        'Resolve the unsent Rebuild message before starting a side chat.',
      )
    if (this.core.conversations.forkOperation(parentSessionId)?.ready === false) {
      throw new RunOperationConflictError('Finish or recover the active Fork before running /btw.')
    }
    const parentBackground = this.core.gate.activeBackgroundOwner(parentSessionId, {
      includeEndingForeground: true,
    })
    const parentLive =
      Boolean(parentBackground) || this.core.activeExecutions.hasAnyExecution(parentSessionId)
    if (
      this.core.conversations.nativeRecoveryBlocksInput(
        parentSessionId,
        parentLive ? 'live_background_queue' : 'interactive_send',
      )
    ) {
      return this.core.nativeRecoveryRequired()
    }
    if (
      parentBackground?.stopping ||
      parentBackground?.stopUnconfirmed ||
      (!parentLive && this.core.gate.hasBlockingBackgroundWork(parentSessionId))
    ) {
      throw new RunOperationConflictError(BACKGROUND_INPUT_REASON)
    }
    const issues = this.core.liveProjection.sessionIssues(
      parentSessionId,
      this.core.conversations.nativeContexts(parentSessionId),
      false,
    )
    if (issues.inputGate === 'send_blocked') {
      throw new RunOperationConflictError('Resolve the pending Session issue before running /btw.')
    }
    if (this.core.interactions.pendingNativeInteractions(parentSessionId).length > 0) {
      throw new RunOperationConflictError(
        'Respond to the pending native permission or question before running /btw.',
      )
    }
    // Creating a side chat captures a cutoff. Sending from it checks execution access separately.
    if (
      this.core.gate.hasForegroundStop(parentSessionId) ||
      this.core.executor.isSessionFinalizingWorkspaceChanges(parentSessionId) ||
      this.core.executor.hasFailedWorkspaceFinalization(parentSessionId) ||
      issues.leadDelivery === 'blocked' ||
      issues.agents.some(
        ({ phase }) =>
          phase === 'background_stopping' ||
          phase === 'background_check' ||
          phase === 'background_checking',
      )
    ) {
      throw new RunOperationConflictError(BACKGROUND_INPUT_REASON)
    }
    const received = this.core.conversations.receivedCollaborationInput(parentSessionId)
    if (received?.state === 'blocked') {
      throw new RunOperationConflictError('Resolve the blocked queued message before running /btw.')
    }
    this.core.conversations.assertDecisionInput({
      sessionId: parentSessionId,
      content: '',
      imageIds: [],
      commentIds: [],
      route: { type: 'primary' },
    })
    const savedTask = this.core.conversations.collaboration(parentSessionId)
    const task = savedTask?.status === 'complete' ? undefined : savedTask
    const taskGate = task ? collaborationInputGate(task) : undefined
    if (taskGate === 'needs_reply' || taskGate === 'incomplete') {
      throw new RunOperationConflictError(
        'Respond to the current workflow question or recovery prompt before running /btw.',
      )
    }
    return undefined
  }

  async createSideChat(input: CreateSideChatInput): Promise<RpcResult<CreateSideChatReceipt>> {
    try {
      const blocked = this.assertParentReadyForSideChatCreation(input)
      if (blocked) return blocked
      const { markdownVisibleProjection } = await import('@pact/shared/message-anchor-text')
      const rechecked = this.assertParentReadyForSideChatCreation(input)
      if (rechecked) return rechecked
      this.core.sessionWorktrees?.assertSessionWorkspaceAdmissibleSync(input.parentSessionId)
      const receipt = this.core.conversations.createSideChat(input, {
        resolveVisibleText: markdownVisibleProjection,
      })
      this.core.archiveAndQuit.nativeMetadataChanged()
      return { ok: true, value: receipt }
    } catch (error) {
      return this.core.sendFailure(error)
    }
  }

  readCreateSideChatReceipt(
    input: ReadSideChatReceiptInput,
  ): RpcResult<CreateSideChatReceipt | null> {
    if (this.core.disposed) return this.core.shuttingDown()
    try {
      return {
        ok: true,
        value: this.core.conversations.readCreateSideChatReceipt(input.operationId) ?? null,
      }
    } catch (error) {
      return this.core.sendFailure(error)
    }
  }

  listSideChats(input: ListSideChatsInput): RpcResult<ListSideChatsPage> {
    if (this.core.disposed) return this.core.shuttingDown()
    try {
      const parent = this.core.sessions.find(input.parentSessionId)
      if (!parent) {
        throw new RunOperationConflictError('The parent Session does not exist.')
      }
      if (parent.parentSessionId) {
        throw new RunOperationConflictError('Side chats cannot contain nested side chats.')
      }
      const liveProjection = this.core.liveProjection.liveBackgroundSideChatProjection(
        input.parentSessionId,
      )
      const page = this.core.sessions.listSideChatsPage(
        input,
        liveProjection.liveBackgroundIds.size > 0 ? liveProjection : undefined,
      )
      return { ok: true, value: page }
    } catch (error) {
      return this.core.sendFailure(error)
    }
  }

  discardEmptySideChat(input: DiscardEmptySideChatInput): RpcResult<DiscardEmptySideChatResult> {
    if (this.core.disposed || this.core.gate.nativeQuitSealed()) {
      return { ok: true, value: { discarded: false } }
    }
    const hasCachedAdapter = [...this.core.adapters.values()].some(
      (entry) => entry.sessionId === input.sideChatId,
    )
    if (
      this.core.conversations.archives.blocksSession(input.sideChatId) ||
      this.core.gate.hasSessionOperation(input.sideChatId, { includeBackground: true }) ||
      hasCachedAdapter
    ) {
      return { ok: true, value: { discarded: false } }
    }
    try {
      const discarded = this.core.conversations.discardEmptySideChat(input.sideChatId)
      if (discarded) this.core.archiveAndQuit.nativeMetadataChanged()
      return { ok: true, value: { discarded } }
    } catch (error) {
      return this.core.sendFailure(error)
    }
  }
}
