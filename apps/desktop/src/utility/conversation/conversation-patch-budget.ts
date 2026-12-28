import {
  CONVERSATION_PATCH_BYTES,
  conversationPatchSchema,
  stripOversizedPatchRunFields,
  type ConversationPatch,
} from '@pact/contracts'

export function boundConversationPatchToBudget(patch: ConversationPatch): ConversationPatch {
  const fits = (): boolean =>
    Buffer.byteLength(JSON.stringify(patch), 'utf8') <= CONVERSATION_PATCH_BYTES
  if (fits()) return patch

  const activityRunIds = [
    ...new Set([
      ...patch.activities.map((item) => item.activity.runId),
      ...(patch.resync?.activityRunIds ?? []),
    ]),
  ].slice(0, 4)
  const hadMessages = patch.messages.length > 0 || (patch.removedMessageIds?.length ?? 0) > 0
  // Preserve durable user send ACK identity before clearing message deltas so background sessions
  // still settle pending submissions when a patch shrinks to resync mode.
  if (!patch.receivedInputIds?.length) {
    for (let i = patch.messages.length - 1; i >= 0; i -= 1) {
      const change = patch.messages[i]
      if (change?.message.role === 'user') {
        patch.receivedInputIds = [change.message.id]
        break
      }
    }
  }
  // Align with persistence createPatch: drop message/activity deltas (forcing message resync)
  // while retaining bounded run summaries (keeping workspaceChanges unless budget forces stripping).
  patch.messages = []
  delete patch.removedMessageIds
  patch.runs = patch.runs.slice(0, 4).map((run) => {
    const { failureMessage: _failureMessage, speedDetail: _speedDetail, ...bounded } = run
    return bounded
  })
  patch.activities = []
  if (patch.comments) {
    patch.comments = {
      revision: patch.comments.revision,
      upserts: [],
      removedIds: [],
      ...(patch.comments.sent ? { sent: patch.comments.sent } : {}),
    }
  }
  patch.resync = {
    messages: hadMessages || patch.runs.length > 0 || Boolean(patch.resync?.messages),
    drafts: Boolean(patch.comments) || Boolean(patch.resync?.drafts),
    activityRunIds,
  }

  stripOversizedPatchRunFields(patch, fits)

  // If stacked runtime overlays still push the patch past 64 KiB, progressively shed non-empty
  // re-readable optional fields while preserving tiny explicit clearing sentinels (`null` / `[]`).
  const sheddableKeys = [
    'documentProjection',
    'comments',
    'fanoutBatch',
    'delegations',
    'terminalPreStartDelegations',
    'collaborationNotification',
    'queue',
    'rebuildInputRecovery',
    'pendingNativeInteractions',
    'forkOperation',
    'rebuildOperations',
    'nativeContexts',
    'sessionIssues',
    'loopBreaker',
    'activeWriteLease',
    'workspaceMutationBlocked',
  ] as const
  for (const key of sheddableKeys) {
    if (fits()) break
    const value = patch[key]
    if (value === undefined || value === null || (Array.isArray(value) && value.length === 0)) {
      continue
    }
    delete patch[key]
    patch.resync.messages = true
    if (key === 'comments') patch.resync.drafts = true
  }
  if (!fits() && patch.runs.length > 1) {
    patch.runs = patch.runs.slice(-1)
    patch.resync.messages = true
  }
  if (!fits() && patch.runs.length > 0) {
    patch.runs = []
    patch.resync.messages = true
  }
  conversationPatchSchema.parse(patch)
  return patch
}
