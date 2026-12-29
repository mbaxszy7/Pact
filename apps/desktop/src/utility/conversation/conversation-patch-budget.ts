import {
  CONVERSATION_PATCH_BYTES,
  conversationPatchSchema,
  stripOversizedPatchRunFields,
  type ConversationPatch,
  type RpcResult,
} from '@pact/contracts'

export function boundConversationPatchToBudget(patch: ConversationPatch): ConversationPatch {
  if (Buffer.byteLength(JSON.stringify(patch), 'utf8') <= CONVERSATION_PATCH_BYTES) return patch

  const bounded = { ...patch }
  if (patch.receivedInputIds) bounded.receivedInputIds = [...patch.receivedInputIds]
  const fits = (): boolean =>
    Buffer.byteLength(JSON.stringify(bounded), 'utf8') <= CONVERSATION_PATCH_BYTES
  const activityRunIds = [
    ...new Set([
      ...bounded.activities.map((item) => item.activity.runId),
      ...(bounded.resync?.activityRunIds ?? []),
    ]),
  ].slice(0, 4)
  const hadMessages = bounded.messages.length > 0 || (bounded.removedMessageIds?.length ?? 0) > 0
  // Preserve durable user send ACK identity before clearing message deltas so background sessions
  // still settle pending submissions when a patch shrinks to resync mode.
  if (!bounded.receivedInputIds?.length) {
    for (let i = bounded.messages.length - 1; i >= 0; i -= 1) {
      const change = bounded.messages[i]
      if (change?.message.role === 'user') {
        bounded.receivedInputIds = [change.message.id]
        break
      }
    }
  }
  // Align with persistence createPatch: drop message/activity deltas (forcing message resync)
  // while retaining bounded run summaries (keeping workspaceChanges unless budget forces stripping).
  bounded.messages = []
  delete bounded.removedMessageIds
  bounded.runs = bounded.runs.slice(0, 4).map((run) => {
    const { failureMessage: _failureMessage, speedDetail: _speedDetail, ...summary } = run
    return summary
  })
  bounded.activities = []
  if (bounded.comments) {
    bounded.comments = {
      revision: bounded.comments.revision,
      upserts: [],
      removedIds: [],
      ...(bounded.comments.sent ? { sent: bounded.comments.sent } : {}),
    }
  }
  bounded.resync = {
    ...patch.resync,
    messages: hadMessages || bounded.runs.length > 0 || Boolean(bounded.resync?.messages),
    drafts: Boolean(bounded.comments) || Boolean(bounded.resync?.drafts),
    activityRunIds,
  }

  stripOversizedPatchRunFields(bounded, fits)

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
  ] as const
  for (const key of sheddableKeys) {
    const value = bounded[key]
    if (value === undefined || value === null || (Array.isArray(value) && value.length === 0)) {
      continue
    }
    if (fits()) break
    delete bounded[key]
    bounded.resync.messages = true
    if (key === 'comments') bounded.resync.drafts = true
  }
  if (bounded.runs.length > 1 && !fits()) {
    bounded.runs = bounded.runs.slice(-1)
    bounded.resync.messages = true
  }
  if (bounded.runs.length > 0 && !fits()) {
    bounded.runs = []
    bounded.resync.messages = true
  }
  // The schema also enforces the final serialized byte ceiling.
  return conversationPatchSchema.parse(bounded)
}

// A failed projection must not abort post-commit work or leak the original oversized DTO.
export function patchReply(patch: ConversationPatch | undefined): RpcResult<ConversationPatch> {
  return patch
    ? { ok: true, value: patch }
    : {
        ok: false,
        error: { code: 'INTERNAL', message: 'Could not prepare the conversation update.' },
      }
}
