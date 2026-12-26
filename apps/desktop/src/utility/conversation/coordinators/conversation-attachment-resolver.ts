import type {
  ConversationAttachmentDraft,
  ConversationAttachmentSnapshot,
  ConversationMentionPreviewUnavailableReason,
} from '@pact/contracts'

import { fitConversationSnapshotsJsonBudget, RunOperationConflictError } from '@pact/persistence'

import type { ConversationRuntimeCore } from '../conversation-runtime-core'

function unavailableConversationReasonMessage(
  reason: ConversationMentionPreviewUnavailableReason,
): string {
  switch (reason) {
    case 'self_reference':
      return 'A session cannot attach itself as a referenced conversation.'
    case 'side_chat':
      return 'Side chats cannot be attached as referenced conversations.'
    case 'archived':
      return 'An attached referenced conversation is archived. Remove it and try again.'
    case 'empty':
      return 'An attached referenced conversation has no visible messages. Remove it and try again.'
    case 'not_found':
    default:
      return 'An attached referenced conversation is no longer available. Remove it and try again.'
  }
}

export function resolveConversationAttachments(
  core: ConversationRuntimeCore,
  sessionId: string,
  drafts: ReadonlyArray<ConversationAttachmentDraft>,
  returnContext?: {
    returnedInputOperationId?: string | undefined
    queueReturnOperationId?: string | undefined
  },
): ConversationAttachmentSnapshot[] {
  const session = core.sessions.find(sessionId)
  if (!session || session.status === 'archived') {
    throw new RunOperationConflictError('The Session is unavailable.')
  }
  if (session.parentSessionId) {
    throw new RunOperationConflictError(
      'Referenced conversations are only supported in Main Sessions.',
    )
  }

  const verifiedReturnedBySessionId = new Map<string, ConversationAttachmentSnapshot>()
  if (returnContext?.returnedInputOperationId || returnContext?.queueReturnOperationId) {
    const verified = core.conversations.verifiedReturnedConversationAttachments(
      sessionId,
      returnContext,
    )
    for (const snapshot of verified) {
      if (!verifiedReturnedBySessionId.has(snapshot.sessionId)) {
        verifiedReturnedBySessionId.set(snapshot.sessionId, snapshot)
      }
    }
  }

  const snapshots: ConversationAttachmentSnapshot[] = []
  for (const draft of drafts) {
    if (draft.sessionId === sessionId) {
      throw new RunOperationConflictError(unavailableConversationReasonMessage('self_reference'))
    }
    const preview = core.sessions.buildConversationAttachmentSnapshot({
      activeProjectId: session.projectId,
      activeSessionId: sessionId,
      targetSessionId: draft.sessionId,
    })
    if (preview.status === 'available') {
      snapshots.push(preview.snapshot)
      continue
    }
    const verifiedSnapshot = verifiedReturnedBySessionId.get(draft.sessionId)
    if (verifiedSnapshot) {
      snapshots.push({ ...verifiedSnapshot })
      continue
    }
    throw new RunOperationConflictError(unavailableConversationReasonMessage(preview.reason))
  }

  return fitConversationSnapshotsJsonBudget(snapshots)
}
