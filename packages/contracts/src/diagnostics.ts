import { z } from 'zod'

import { codeUnsupportedReasonSchema, codePartialReasonSchema } from './code-intelligence.js'

export const LOG_RECORD_BYTES = 4096
export const LOG_PRODUCER_ITEMS = 64
export const LOG_WORKER_ITEMS = 128
export const LOG_FILE_BYTES = 5 * 1024 * 1024
export const LOG_FILE_SLOTS = 10
export const LOG_DIRECTORY_BYTES = 50 * 1024 * 1024
export const LOG_METADATA_BYTES = 16 * 1024
export const LOG_SLOT_BYTES = Math.floor(
  (LOG_DIRECTORY_BYTES - LOG_METADATA_BYTES) / LOG_FILE_SLOTS,
)
export const LOG_RETENTION_MS = 7 * 24 * 60 * 60 * 1000
export const LOG_DEBUG_MS = 30 * 60 * 1000
export const LOG_CLOSE_MS = 2000
export const LOG_IO_MS = 5000
export const LOG_RETRY_MS = 30_000
export const LOG_MAINTENANCE_MS = 60_000

export const diagnosticRequestTypeSchema = z.enum([
  'updates.get.request',
  'updates.check.request',
  'updates.preferences.request',
  'updates.notice.request',
  'native-presence.read.request',
  'native-attention.read.request',
  'native-session.resolve.request',
  'native-session.opened.request',
  'native-jump-list.suppression.request',
  'native-quit.prepare.request',
  'native-quit.cancel.request',
  'collaboration.action.request',
  'delegation.respond.request',
  'delegation.policy.revoke.request',
  'session.fork.request',
  'conversation.interests.request',
  'conversation.resolve-lead-handoff.request',
  'runtime.shutdown.request',
  'runtime.health.request',
  'comment-draft.save.request',
  'comment-draft.remove.request',
  'comment-source.resolve.request',
  'appearance.get.request',
  'appearance.update.request',
  'appearance.reset.request',
  'keybindings.get.request',
  'keybindings.update.request',
  'locale.get.request',
  'locale.update.request',
  'runtime-preparation.get.request',
  'runtime-preparation.path.update.request',
  'runtime-preparation.enabled.set.request',
  'runtime-preparation.path.reset.request',
  'default-session-settings.get.request',
  'default-session-settings.save.request',
  'project-catalog.get.request',
  'project-context.read.request',
  'workspace-archive.prepare.request',
  'workspace-archive.read.request',
  'workspace-archive.cancel.request',
  'project-catalog.add.request',
  'project-catalog.archive.request',
  'project-catalog.restore.request',
  'project-catalog.rename.request',
  'session-catalog.get.request',
  'session-page.get.request',
  'session-groups.get.request',
  'session-group.get.request',
  'session-membership.get.request',
  'session-navigation.locate.request',
  'session-creation.state.request',
  'session-group.create.request',
  'session-group.update.request',
  'session-group.move.request',
  'session-group.dissolve.request',
  'session-group.set.request',
  'session-creation.prepare.request',
  'session.create.request',
  'session.rename.request',
  'session.mark-read.request',
  'session.archive.request',
  'session.restore.request',
  'session.delete.prepare.request',
  'session.delete.confirm.request',
  'session-sidebar-hidden.set.request',
  'session-settings.get.request',
  'session-settings.save.request',
  'session-permission.save.request',
  'session-speed.save.request',
  'session-lead-model.save.request',
  'conversation.get.request',
  'universal-skills.list.request',
  'universal-skill-preview.read.request',
  'universal-skill.set-enabled.request',
  'universal-skill.approve.request',
  'universal-skill-proposal.read.request',
  'universal-skill-proposal.resolve.request',
  'universal-skill.delete.request',
  'universal-skill.create-blank.request',
  'universal-skill-import.inspect-remote.request',
  'universal-skill-import.inspect-local.request',
  'universal-skill-import.read-file.request',
  'universal-skill-import.install.request',
  'universal-skill-import.discard.request',
  'skills.read.request',
  'skill-document.read.request',
  'skill-document.cancel.request',
  'skills.cancel.request',
  'conversation.send.request',
  'conversation.queue.steer.request',
  'conversation.queue.return.request',
  'conversation.queue.remove.request',
  'conversation.queue.resume.request',
  'conversation.queue.enabled.request',
  'conversation.input.request',
  'conversation.image.write.request',
  'conversation.image.choose.request',
  'conversation.image.read.request',
  'conversation.input.release-owner.request',
  'conversation.returned-input.request',
  'native-permission.respond.request',
  'native-input.read.request',
  'native-input.respond.request',
  'native-input.opened.request',
  'conversation.stop.request',
  'conversation.recover-occupied-context.request',
  'project-file.read.request',
  'project-image.read.request',
  'project-preview.cancel.request',
  'workspace-changes.read.request',
  'workspace-changes.file-read.request',
  'workspace-changes.undo.request',
  'session-checkpoints.list.request',
  'session-checkpoints.preview-restore.request',
  'session-checkpoints.restore.request',
  'session-checkpoints.restore-and-fork.request',
  'workspace-changes.read-line-origins.request',
  'session-change-steps.list.request',
  'session-diff.read.request',
  'session-diff.file-read.request',
  'working-tree-diff.read.request',
  'working-tree-diff.file-read.request',
  'project-directory.list.request',
  'code-trail.read.request',
  'code-review-decisions.list.request',
  'code-review-decisions.set.request',
  'code-review-decisions.clear.request',
  'workspace-hunk.reject.request',
  'code-intelligence.attach.request',
  'code-intelligence.release.request',
  'code-intelligence.status.request',
  'code-intelligence.reprobe.request',
  'code-intelligence.configure.request',
  'code-intelligence.sync.request',
  'code-intelligence.locations.request',
  'code-intelligence.hover.request',
  'code-intelligence.symbols.request',
  'code-intelligence.search.request',
  'code-intelligence.target.request',
  'code-intelligence.cancel.request',
  'code-intelligence.release-owner.request',
  'preferred-editor.get.request',
  'preferred-editor.set.request',
  'external-editor.resolve-root.request',
  'session-worktree.inspect-main.request',
  'session-worktree.inspect-exit.request',
  'project-worktrees.list.request',
  'session-worktree.bind.request',
  'session-worktree.recreate.request',
  'worktree-delivery.inspect.request',
  'worktree-delivery.commit.request',
  'worktree-delivery.squash-merge.request',
  'worktree-delivery.undo-merge.request',
  'provider-usage.get.request',
  'provider-usage.refresh.request',
  'provider-usage.cancel.request',
  'provider-usage.release-owner.request',
  'side-chat.create.request',
  'side-chat.create-receipt.request',
  'side-chat.list.request',
  'side-chat.discard-empty.request',
  'terminal.list.request',
  'terminal.create.request',
  'terminal.visibility.request',
  'terminal.write.request',
  'terminal.resize.request',
  'terminal.close.request',
  'terminal.snapshot.request',
  'terminal.remote-view.request',
  'terminal.claim-control.request',
  'terminal.release-remote-control.request',
  'terminal.tail.request',
  'conversation.usage.get.request',
  'conversation.breaker.respond.request',
  'project-scripts.list.request',
  'project-scripts.save.request',
  'project-scripts.delete.request',
  'project-scripts.reorder.request',
  'project-scripts.preview-package-json.request',
  'project-scripts.run.request',
  'session-pin.set.request',
  'project-session-defaults.get.request',
  'project-session-defaults.save.request',
  'project-session-defaults.reset.request',
  'workspace-search.query.request',
  'workspace-search.resolve.request',
  'workspace-search.files.request',
  'workspace-search.conversations.request',
  'workspace-search.conversation-preview.request',
  'local-telemetry.session-state.request',
])
export const diagnosticNativeMethodSchema = z.enum([
  'initialize',
  'account/read',
  'account/rateLimits/read',
  'config/read',
  'model/list',
  'thread/start',
  'thread/resume',
  'thread/read',
  'thread/fork',
  'thread/unsubscribe',
  'thread/items/list',
  'thread/inject_items',
  'thread/name/set',
  'thread/settings/update',
  'turn/start',
  'turn/interrupt',
  'turn/steer',
  'session/new',
  'session/load',
  'session/prompt',
  'session/cancel',
  'session/close',
  'session/set_mode',
  'session/set_config_option',
  'session/request_permission',
  'elicitation/create',
  'unrecognized',
])
export const diagnosticFailureSourceSchema = z.enum([
  'native_rpc_rejection',
  'transport_failure',
  'timeout',
  'cancelled',
  'process_exit',
  'classified_error',
])
export type DiagnosticFailureSource = z.infer<typeof diagnosticFailureSourceSchema>

const boundedCount = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
export const sourceReadStageSchema = z.enum([
  'file_verify',
  'decode',
  'encode',
  'vision_prepare',
  'revalidate',
  'queue',
  'revision',
  'response',
  'entry_owner',
  'request_parse',
  'native_root',
  'native_current',
  'reader_current',
  'original_capture',
  'repository_scope',
  'page_read',
  'navigation',
  'page_validation',
  'cursor',
  'page_budget',
  'unknown',
])
const sourceCheckSchema = z.enum(['passed', 'rejected', 'not_checked'])
export const sourceReadDiagnosticSchema = z
  .strictObject({
    version: z.enum(['source-read-failure-v1', 'source-read-vision-v1']),
    form: z.enum(['nativeRoot', 'sourceReference', 'explicitGrant', 'unknown']),
    source: z.enum([
      'document',
      'batch',
      'root_batch',
      'root_document',
      'inputs',
      'handoff_sources',
      'search',
      'session_history',
      'cutoff',
      'unknown',
    ]),
    offset: boundedCount.nullable(),
    nativeCallSha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/u)
      .nullable(),
    requestSha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/u)
      .nullable(),
    entryOwner: sourceCheckSchema,
    rootBinding: sourceCheckSchema,
    currentBeforeRead: sourceCheckSchema,
    readerEntered: z.boolean().nullable(),
    stage: sourceReadStageSchema,
    part: z
      .enum([
        'body',
        'comment',
        'comments',
        'terminal',
        'conversation',
        'image',
        'images',
        'message',
        'catalog',
        'clarification_answer',
      ])
      .optional(),
    reason: z
      .enum([
        'unauthorized',
        'expired_grant',
        'queue_full',
        'cancelled',
        'timeout',
        'invalid_selection',
        'source_missing',
        'revision_changed',
        'source_corrupt',
        'file_changed',
        'too_large',
        'decode_failed',
        'encode_failed',
        'cap_exceeded',
        'busy',
        'invalid_offset',
        'page_budget',
        'unknown',
      ])
      .optional(),
    durationMs: boundedCount.optional(),
    queueWaitMs: boundedCount.optional(),
    imageRawBytes: boundedCount.optional(),
    imageDeliveredBytes: z
      .number()
      .int()
      .min(0)
      .max(512 * 1024)
      .optional(),
    originalWidth: boundedCount.optional(),
    originalHeight: boundedCount.optional(),
    deliveredWidth: boundedCount.optional(),
    deliveredHeight: boundedCount.optional(),
    downscaled: z.boolean().optional(),
    cache: z.enum(['hit', 'miss', 'shared']).optional(),
    delivery: z.enum(['overview', 'detail', 'preparing']).optional(),
  })
  .refine(
    (facts) => facts.source !== 'search' || facts.requestSha256 === null,
    'Search requests cannot carry a diagnostic query digest.',
  )
export type SourceReadDiagnostic = z.infer<typeof sourceReadDiagnosticSchema>
export type SourceReadStage = z.infer<typeof sourceReadStageSchema>

/** Canonical, domain-separated input for diagnostics only; never grants source authority. */
export function sourceReadCallIdentity(
  threadId: unknown,
  turnId: unknown,
  callId: unknown,
): string | undefined {
  if (
    ![threadId, turnId, callId].every(
      (value) => typeof value === 'string' && value.length > 0 && value.length <= 1024,
    )
  )
    return undefined
  return `pact-source-read-call-v1\0${JSON.stringify([threadId, turnId, callId])}`
}

export const resumeFailureSchema = z.enum([
  'source_not_completed',
  'source_abandoned',
  'source_cli_changed',
  'source_role_changed',
  'native_effects_unsettled',
  'thread_busy',
  'adapter_cleanup_pending',
  'native_thread_missing',
  'native_resume_rejected',
  'workspace_basis_missing',
])
export type ResumeFailure = z.infer<typeof resumeFailureSchema>
const sequence = z.number().int().min(-1).max(Number.MAX_SAFE_INTEGER)
export const contextDeliveryDiagnosticSchema = z.strictObject({
  invocation: z.enum(['lead', 'direct', 'delegated', 'lead_clarification']),
  contextMode: z.enum(['clean_brief', 'incremental_handoff', 'brief_on_demand']).optional(),
  threadMode: z.enum(['role_session', 'fresh_thread', 'resume_delegation']).optional(),
  rolePersistence: z.enum(['persistent', 'ephemeral_cold']).optional(),
  historyAccess: z.enum(['none', 'search', 'session_history', 'workflow']).optional(),
  workflowStage: z
    .enum([
      'plan',
      'plan_review',
      'implement',
      'code_review',
      'repair',
      'collaborate',
      'respond',
      'reply',
    ])
    .optional(),
  afterSequence: sequence.optional(),
  throughSequence: sequence.optional(),
  inlineCount: boundedCount.optional(),
  spineCount: boundedCount.optional(),
  peerRunCount: boundedCount.optional(),
  peerFileCount: boundedCount.optional(),
  workspaceEventCount: boundedCount.optional(),
  rootImageCount: boundedCount.optional(),
  foldedImageOmittedCount: boundedCount.optional(),
  skippedHistoryBytesEstimate: boundedCount.optional(),
  workspaceBasis: z.enum(['initial', 'role_session', 'resume_run', 'missing', 'none']).optional(),
  workspaceAfterJournalSeq: sequence.optional(),
  workspaceThroughJournalSeq: sequence.optional(),
  workspaceCoverage: z.enum(['complete', 'partial', 'missing', 'none']).optional(),
  failure: resumeFailureSchema.optional(),
})
export type ContextDeliveryDiagnostic = z.infer<typeof contextDeliveryDiagnosticSchema>

export const fanoutDispatchFailureSchema = z.strictObject({
  kind: z.literal('direct'),
  targetOrdinal: boundedCount.min(1),
  stage: z.enum([
    'history',
    'budget',
    'capacity',
    'create_run',
    'publish',
    'sandbox',
    'execute',
    'adapter',
    'preflight',
  ]),
  runCreated: z.boolean(),
  reason: z.enum([
    'handoff_too_large',
    'source_unavailable',
    'run_conflict',
    'role_changed',
    'slot_failed',
    'sandbox_blocked',
    'budget_failed',
    'publish_failed',
    'adapter_failed',
    'dispatch_failed',
  ]),
})
export type FanoutDispatchFailure = z.infer<typeof fanoutDispatchFailureSchema>
export const fanoutPreparationSchema = z.union([
  z.strictObject({
    kind: z.literal('direct'),
    targets: boundedCount.min(2),
    historySelections: boundedCount.max(1),
    snapshotBytes: boundedCount,
    sharedTargets: boundedCount,
    throughSequence: sequence,
    imageCount: boundedCount,
  }),
  fanoutDispatchFailureSchema,
])

export const delegationOutcomeSchema = z
  .strictObject({
    kind: z.literal('blocked'),
    conflictCount: z.number().int().min(1).max(2),
    writeUsed: boundedCount,
    changedFileCount: boundedCount.nullable(),
    workspaceEvidence: z.enum(['recorded', 'unavailable', 'none']),
  })
  .refine((value) =>
    value.workspaceEvidence === 'unavailable'
      ? value.changedFileCount === null
      : value.workspaceEvidence === 'none'
        ? value.changedFileCount === 0
        : value.changedFileCount !== null && value.changedFileCount > 0,
  )
export type DelegationOutcome = z.infer<typeof delegationOutcomeSchema>

export const delegationSettlementMetadataSchema = z.strictObject({
  delegationOutcomeKind: z.enum(['done', 'partial', 'blocked']).optional(),
  outcomeCode: z.literal('brief_conflict').optional(),
  hasOutcomeReason: z.boolean(),
})
export type DelegationSettlementMetadata = z.infer<typeof delegationSettlementMetadataSchema>

const scrollPxInt = z.number().int().min(-100_000_000).max(100_000_000)
const scrollViewportInt = z.number().int().min(0).max(1_000_000)
const scrollIndexInt = z.number().int().min(-1).max(1_000_000)
const scrollCountInt = z.number().int().min(0).max(1_000_000)
const scrollDeltaMsInt = z.number().int().min(-600_000).max(600_000)
const scrollFlagsInt = z.number().int().min(0).max(1023)

export const transcriptScrollAnomalyKindSchema = z.enum([
  'unexplained_upward_scroll',
  'anchor_visual_jump',
  'virtual_index_leap',
  'virtual_dom_desync',
  'manual_dump',
])
export type TranscriptScrollAnomalyKind = z.infer<typeof transcriptScrollAnomalyKindSchema>

export const transcriptScrollModeKindSchema = z.enum([
  'follow_tail',
  'reading',
  'window_slide',
  'prepend_older',
  'gap_or_visibility',
  'target_converge',
])
export type TranscriptScrollModeKind = z.infer<typeof transcriptScrollModeKindSchema>

export const transcriptScrollDirectionSchema = z.enum(['older', 'newer'])
export type TranscriptScrollDirection = z.infer<typeof transcriptScrollDirectionSchema>

export const transcriptScrollTraceOpSchema = z.enum([
  'session_init',
  'settle_tail',
  'wheel',
  'key',
  'pointer',
  'scroll',
  'item_resize',
  'item_resize_skip',
  'window_slide_render',
  'window_commit',
  'layout_commit',
  'layout_clamp_reconcile',
  'layout_window_slide',
  'layout_prepend_older',
  'layout_gap_restore',
  'layout_follow_tail',
  'container_resize',
  'mode_change',
  'page_req',
  'visibility',
])
export type TranscriptScrollTraceOp = z.infer<typeof transcriptScrollTraceOpSchema>

export const transcriptScrollTraceEntrySchema = z.strictObject({
  dt: scrollDeltaMsInt,
  op: transcriptScrollTraceOpSchema,
  m: transcriptScrollModeKindSchema,
  d: transcriptScrollDirectionSchema.optional(),
  top: scrollPxInt,
  vOff: scrollPxInt,
  sh: scrollPxInt,
  ch: scrollViewportInt,
  r0: scrollIndexInt,
  r1: scrollIndexInt,
  idx: scrollIndexInt.optional(),
  seq: scrollIndexInt.optional(),
  aSeq: scrollIndexInt.optional(),
  aOff: scrollPxInt.optional(),
  oSz: scrollViewportInt.optional(),
  nSz: scrollViewportInt.optional(),
  dSz: scrollPxInt.optional(),
  fl: scrollFlagsInt.optional(),
})
export type TranscriptScrollTraceEntry = z.infer<typeof transcriptScrollTraceEntrySchema>

export const transcriptScrollDiagnosticPayloadSchema = z.strictObject({
  kind: transcriptScrollAnomalyKindSchema,
  mode: transcriptScrollModeKindSchema,
  dir: transcriptScrollDirectionSchema.optional(),
  top: scrollPxInt,
  prevTop: scrollPxInt,
  vOff: scrollPxInt,
  sh: scrollPxInt,
  prevSh: scrollPxInt,
  ch: scrollViewportInt,
  listOff: scrollViewportInt,
  msgs: scrollCountInt,
  rows: scrollCountInt,
  oldSeq: scrollIndexInt,
  newSeq: scrollIndexInt,
  r0: scrollIndexInt,
  r1: scrollIndexInt,
  aIdx: scrollIndexInt,
  aSeq: scrollIndexInt,
  aExpOff: scrollPxInt.optional(),
  aActOff: scrollPxInt.optional(),
  unmeasAbove: scrollCountInt,
  dropped: scrollCountInt,
  trace: z.array(transcriptScrollTraceEntrySchema).min(1).max(10),
})
export type TranscriptScrollDiagnosticPayload = z.infer<
  typeof transcriptScrollDiagnosticPayloadSchema
>

export const transcriptScrollDiagnosticInputSchema = transcriptScrollDiagnosticPayloadSchema
  .extend({
    sessionId: z.uuid().optional(),
  })
  .strict()
export type TranscriptScrollDiagnosticInput = z.infer<typeof transcriptScrollDiagnosticInputSchema>

export const diagnosticEventSchema = z.strictObject({
  runAccess: z
    .strictObject({
      purpose: z.enum([
        'ordinary',
        'delegation_synthesis',
        'delegated_specialist',
        'delegation_clarification',
        'incremental_triage',
      ]),
      writeAccess: z.enum(['write', 'read_only']),
      readOnlyTier: z.enum(['none', 'role_read_only', 'strict_frozen']),
      reason: z.enum([
        'writable',
        'role_configured_readonly',
        'parent_readonly',
        'workflow_or_side_chat',
        'live_background_handoff',
        'write_lease_unavailable',
        'freshness_narrowed',
        'unhandled_user_input',
        'pending_write_delegation',
      ]),
      intentChanged: z.boolean().optional(),
    })
    .optional(),
  sendTiming: z
    .strictObject({
      freshnessMs: boundedCount.optional(),
      writesStartMs: boundedCount.optional(),
      adapterMs: boundedCount.optional(),
      readOnlyBaselineMs: boundedCount.optional(),
      turnStartedMs: boundedCount.optional(),
      firstDeltaMs: boundedCount.optional(),
    })
    .optional(),
  capacity: z
    .strictObject({
      resource: z.enum(['execution', 'adapter', 'provider']),
      active: boundedCount,
      preparing: boundedCount,
      background: boundedCount,
      pinned: boundedCount,
      idle: boundedCount,
      retiring: boundedCount,
      limit: boundedCount,
    })
    .optional(),
  conflictReason: z
    .enum([
      'active_execution',
      'pending_delegation',
      'live_background',
      'archive_blocked',
      'session_operation',
    ])
    .optional(),
  inputAdviceResult: z
    .enum([
      'clarify_prepared_input',
      'route_codex',
      'route_claude',
      'route_agy',
      'no_advice',
      'other_candidate',
      'disabled',
      'busy',
      'duplicate',
      'invalid_input',
      'invalid_output',
      'cancelled',
      'timeout',
      'stale',
      'runtime_unavailable',
    ])
    .optional(),
  informationAdviceRefusal: z
    .enum(['missing_field', 'unavailable_field', 'field_mismatch', 'host_validation'])
    .optional(),
  contextDelivery: contextDeliveryDiagnosticSchema.optional(),
  sourceRead: sourceReadDiagnosticSchema.optional(),
  sourceReadSummary: z
    .strictObject({
      reads: boundedCount,
      failures: boundedCount,
      pageBytes: boundedCount,
      maxDurationMs: boundedCount,
    })
    .optional(),
  protocolAnomaly: z
    .strictObject({
      audience: z.enum(['direct', 'delegated', 'lead']),
      tag: z.enum(['outcome', 'needs_lead', 'needs_user', 'lead_clarification']),
      form: z.enum([
        'unexpected_audience',
        'invalid_status',
        'extra_attribute',
        'paired_tag',
        'markdown_wrapped',
        'incomplete_tail',
        'duplicate_tag',
        'invalid_payload',
      ]),
      strictAccepted: z.boolean(),
      displayHidden: z.boolean(),
      resumed: z.boolean(),
    })
    .optional(),
  planStage: z.enum(['capture', 'submission']).optional(),
  fanoutPreparation: fanoutPreparationSchema.optional(),
  delegationStage: z
    .enum([
      'fanout_prepare',
      'fanout_dispatch',
      'admit',
      'evaluate',
      'dispatch',
      'skip',
      'settlement',
      'resume',
      'retry_resume',
      'readonly_audit',
    ])
    .optional(),
  readonlyAuditStage: z.enum(['baseline', 'final']).optional(),
  readonlyAuditReason: z
    .string()
    .regex(/^[a-z0-9_]{1,64}$/u)
    .optional(),
  readinessReason: z
    .enum([
      'version_timeout',
      'auth_timeout',
      'not_signed_in',
      'startup_failed',
      'unsupported_version',
      'missing',
      'cannot_verify',
      'close_unconfirmed',
      'timeout_absorbed',
    ])
    .optional(),
  delegationOutcome: delegationOutcomeSchema.optional(),
  triageFailure: z
    .strictObject({
      batchId: z.uuid(),
      stage: z.enum([
        'admission',
        'prepare',
        'input',
        'begin',
        'adapter',
        'run',
        'output',
        'drain',
        'finish',
        'wake',
      ]),
      reason: z.enum([
        'capacity_deferred',
        'prepare_failed',
        'timeout',
        'invalid_output',
        'oversized_output',
        'tool_requested',
        'invalidated',
        'failed',
      ]),
    })
    .optional(),
  ...delegationSettlementMetadataSchema.partial().shape,
  delegationReason: z
    .enum([
      'brief_conflict',
      'duplicate_brief_conflict',
      'prep_timeout',
      'role_cli_unavailable',
      'codex_unverified_version',
      'codex_unrecognized_actor',
      'role_definition_changed',
      'background_work_active',
      'background_work_unconfirmed',
      'native_recovery_required',
      'dispatch_failed',
      'handoff_failed',
      'settings_changed',
      'loop_breaker_paused',
      'resume_failed',
      'capacity_deferred',
      'approval_required',
      'user_skipped_queued',
    ])
    .optional(),
  planReason: z
    .enum([
      'captured',
      'submitted',
      'retained',
      'hook_prompt_missing',
      'hook_prompt_mismatch',
      'history_binding_missing',
      'history_lookup_failed',
      'history_operation_missing',
      'history_operation_duplicate',
      'plan_capture_failed',
      'submission_hook_unverified',
      'plan_pending',
      'plan_unavailable',
      'plan_missing',
      'retained_basis_mismatch',
    ])
    .optional(),
  planCapture: z
    .strictObject({
      code: z.enum([
        'hook_prompt_missing',
        'hook_prompt_mismatch',
        'history_binding_missing',
        'history_lookup_failed',
        'history_operation_missing',
        'history_operation_duplicate',
        'plan_capture_failed',
      ]),
      tool: z.enum(['Write', 'Edit', 'ExitPlanMode', 'write_file', 'edit_file']),
      phase: z.enum(['begin', 'success', 'failure']),
    })
    .optional(),
  settingsCatalogPhase: z
    .enum([
      'admission',
      'readiness',
      'catalogs',
      'claude_close',
      'codex_close',
      'agy_close',
      'post_catalog',
      'repository_read',
    ])
    .optional(),
  settingsCatalogFailure: z
    .enum([
      'readiness_failed',
      'disposed',
      'catalog_deadline',
      'cancelled',
      'capacity',
      'root_identity',
      'anchor_lost',
      'identity_changed',
      'os_observation',
      'invalid_observation',
      'physical_cleanup_deadline',
      'input_cleanup_deadline',
      'other',
    ])
    .optional(),
  settingsCatalogIdentity: z
    .strictObject({
      reason: z.enum(['missing', 'ppid_mismatch', 'pgid_mismatch', 'ppid_and_pgid_mismatch']),
      initialPresent: z.boolean(),
      refreshed: z.boolean(),
      captureExited: z.boolean(),
      captureClosed: z.boolean(),
      cleanupExited: z.boolean(),
      cleanupClosed: z.boolean(),
      pidZero: z.enum(['success', 'ESRCH', 'EPERM', 'other_error', 'not_observed']),
      groupZero: z.enum(['success', 'ESRCH', 'EPERM', 'other_error', 'not_observed']),
    })
    .optional(),
  claudeWake: z
    .strictObject({
      stage: z.enum([
        'root_result',
        'background_level_empty',
        'task_notification',
        'awaiting_wake',
        'wake_started',
        'wake_result',
        'wake_timeout',
        'wake_stop',
        'close_input',
        'hook_callback',
        'eof',
        'actor_close',
      ]),
      phase: z.enum([
        'foreground',
        'background_active',
        'awaiting_wake',
        'wake_running',
        'draining',
        'settled',
      ]),
      trigger: z
        .enum([
          'session_state',
          'stream_event',
          'assistant',
          'control_callback',
          'task_started',
          'task_notification',
          'background_level',
          'result',
          'empty_result',
          'timeout',
          'stop',
          'abort',
          'eof',
          'close',
        ])
        .optional(),
      inputOpen: z.boolean(),
      stdinWritableEnded: z.boolean().optional(),
      activeTaskCount: boundedCount,
      wakeRound: boundedCount,
    })
    .optional(),
  runTelemetry: z
    .strictObject({
      roleKind: z.enum(['lead', 'read_only_role', 'write_role']),
      roleSlug: z
        .string()
        .regex(/^[a-z0-9_-]{1,64}$/u)
        .optional(),
      fanoutBatchId: z.uuid().optional(),
      delegationId: z.uuid().optional(),
      status: z.enum(['completed', 'failed', 'interrupted']),
      dispatchPhase: z.enum(['not_sent', 'possibly_sent', 'accepted', 'ended', 'rejected']),
      nativeOutcome: z.enum(['completed', 'failed', 'interrupted']).optional(),
      nativeEffectsState: z.enum(['not_dispatched', 'pending', 'settled', 'unknown']),
      attemptCount: boundedCount,
      firstTokenMs: boundedCount.optional(),
      inputTokens: boundedCount.optional(),
      outputTokens: boundedCount.optional(),
      cacheReadTokens: boundedCount.optional(),
    })
    .optional(),
  fanoutTelemetry: z
    .strictObject({
      fanoutBatchId: z.uuid(),
      totalSiblings: boundedCount,
      completedCount: boundedCount,
      partialCount: boundedCount,
      blockedCount: boundedCount,
      failedCount: boundedCount,
      declinedCount: boundedCount,
      cancelledCount: boundedCount,
      peakActiveCount: boundedCount.optional(),
      wallMs: boundedCount.optional(),
    })
    .refine(
      (v) =>
        v.partialCount + v.blockedCount <= v.completedCount &&
        v.completedCount + v.failedCount + v.declinedCount + v.cancelledCount === v.totalSiblings,
    )
    .optional(),
  codeIntelligence: z
    .strictObject({
      serverId: z
        .enum(['typescript', 'angular', 'vue', 'python', 'go', 'rust', 'cpp', 'java', 'custom'])
        .optional(),
      engineKind: z.enum(['tsgo', 'ts-legacy']).optional(),
      stage: z.enum([
        'discover',
        'startup',
        'project_load',
        'sync',
        'query',
        'watchdog',
        'shutdown',
      ]),
      queryKind: z
        .enum([
          'hover',
          'definition',
          'typeDefinition',
          'implementation',
          'references',
          'document_symbols',
          'workspace_symbols',
          'search',
        ])
        .optional(),
      outcome: z.enum([
        'ok',
        'empty',
        'timeout',
        'cancelled',
        'busy',
        'unsupported',
        'partial',
        'failed',
      ]),
      stopReason: z
        .enum([
          'idle',
          'evicted',
          'reconfigured',
          'shutdown',
          'startup_failed',
          'process_exit',
          'transport_error',
          'watchdog',
        ])
        .optional(),
      cold: z.boolean().optional(),
      acquireMs: boundedCount.optional(),
      remoteRestricted: z.boolean().optional(),
      unsupportedReason: codeUnsupportedReasonSchema.optional(),
      partialReason: codePartialReasonSchema.optional(),
    })
    .optional(),
  mediaPreview: z
    .strictObject({
      failureReason: z
        .enum([
          'network_share_blocked',
          'device_path_blocked',
          'internal_path_blocked',
          'unsupported_format',
          'too_large',
          'decode_budget_exceeded',
          'outside_workspace',
          'not_found',
          'timeout',
          'busy',
          'io_error',
        ])
        .optional(),
      isExternalTarget: z.boolean().optional(),
      transportKind: z.enum(['pact_media', 'data_url']).optional(),
    })
    .optional(),
  codexOccupied: z
    .strictObject({
      nativeSessionHash: z
        .string()
        .regex(/^[a-f\d]{16,64}$/u)
        .optional(),
      bindingGeneration: boundedCount.optional(),
      occupiedRecoveryMode: z
        .enum([
          'internal_retry',
          'auto_fork',
          'manual_fork',
          'carryover_detach',
          'fresh_thread_auto',
        ])
        .optional(),
      occupiedRemoteStatus: z
        .enum(['idle', 'active', 'not_loaded', 'system_error', 'unknown'])
        .optional(),
      evictionReason: z
        .enum(['idle_timeout', 'capacity_eviction', 'connection_replace', 'shutdown', 'other'])
        .optional(),
    })
    .optional(),
  scrollJump: transcriptScrollDiagnosticPayloadSchema.optional(),
  scope: z.enum(['request', 'run', 'process']).optional(),
  requestType: diagnosticRequestTypeSchema.optional(),
  nativeMethod: diagnosticNativeMethodSchema.optional(),
  nativeErrorCode: z.number().int().min(-0x80000000).max(0x7fffffff).optional(),
  failureSource: diagnosticFailureSourceSchema.optional(),
  runtimeBoundary: z
    .enum([
      'native_notification',
      'foreground',
      'projection',
      'source_read',
      'archive',
      'workflow_reconcile',
    ])
    .optional(),
  runtimeErrorType: z
    .enum([
      'AgentExecutionError',
      'Error',
      'TypeError',
      'RangeError',
      'SyntaxError',
      'AbortError',
      'other',
    ])
    .optional(),
  nativeWillRetry: z.boolean().optional(),
  admissionDecision: z
    .enum(['immediate', 'handoff', 'queue', 'blocked', 'concurrent_read', 'deferred'])
    .optional(),
  blockingReason: z
    .string()
    .regex(/^[a-z0-9_:-]{1,64}$/u)
    .optional(),
  blockingRunId: z.uuid().optional(),
  delegationId: z.uuid().optional(),
  roleSlug: z
    .string()
    .regex(/^[a-z0-9_-]{1,64}$/u)
    .optional(),
  nativeCheckOutcome: z
    .enum([
      'ended',
      'running',
      'missing',
      'no_evidence',
      'timeout',
      'error',
      'preempted',
      'negative_cached',
      'local_converged',
    ])
    .optional(),
  executorId: z.uuid().optional(),
  operation: z.enum([
    'app',
    'utility',
    'ipc',
    'readiness',
    'send',
    'stop',
    'native_check',
    'source_read',
    'context_delivery',
    'claude_plan',
    'agy_plan',
    'native_rebuild',
    'fork',
    'undo',
    'renderer',
    'debug',
    'queue',
    'delegation',
    'loop_breaker',
    'shutdown',
    'process',
    'media_preview',
    'code_intelligence',
  ]),
  phase: z.enum([
    'started',
    'ready',
    'dispatched',
    'completed',
    'failed',
    'timeout',
    'closed',
    'interrupted',
    'unknown_delivery',
    'blocked',
    'dropped',
  ]),
  level: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  sessionId: z.uuid().optional(),
  runId: z.uuid().optional(),
  operationId: z.uuid().optional(),
  agentId: z.enum(['claude', 'codex', 'agy']).optional(),
  cliVersion: z
    .string()
    .regex(/^\d{1,5}\.\d{1,5}\.\d{1,5}(?:\.\d{1,5})?$/u)
    .optional(),
  durationMs: boundedCount.optional(),
  count: boundedCount.optional(),
  pid: z.number().int().positive().max(0x7fffffff).optional(),
  exitCode: z.number().int().min(-0x7fffffff).max(0x7fffffff).optional(),
  code: z
    .enum([
      'VALIDATION',
      'PERMISSION_DENIED',
      'CONFLICT',
      'AGENT_CAPACITY',
      'NATIVE_CONTEXT_RECOVERY_REQUIRED',
      'NATIVE_CONTEXT_CHECK_FAILED',
      'VALIDATION_ERROR',
      'COMMENT_LIMIT',
      'NOT_FOUND',
      'RATE_LIMITED',
      'RUNTIME_UNAVAILABLE',
      'TIMEOUT',
      'CONTEXT_TOO_LARGE',
      'CONTEXT_UNAVAILABLE',
      'WORKSPACE_BUSY',
      'WORKSPACE_CONFLICT',
      'WORKSPACE_UNDO_UNAVAILABLE',
      'WORKSPACE_RECOVERY_REQUIRED',
      'UNCERTAIN',
      'INTERNAL',
      'agent_process_crash',
      'native_rpc_rejected',
      'transport_failure',
      'request_cancelled',
      'protocol_error',
      'context_limit',
      'context_resume_failed',
      'user_stopped',
      'lead_cancelled',
      'authentication_required',
      'quota_or_rate_limit',
      'permission_blocked',
      'transient_transport',
      'runtime_incompatible',
      'response_too_large',
      'native_session_occupied',
      'unknown_delivery',
      'ENOSPC',
      'EACCES',
      'EPERM',
      'EIO',
      'NO_SLOT',
      'INVALID_RECORD',
      'WORKER_EXIT',
      'RENDERER_CRASH',
      'RENDERER_VIEW',
      'UNHANDLED_ERROR',
      'UNHANDLED_REJECTION',
      'DATABASE_IN_USE',
      'DATABASE_INCOMPATIBLE',
      'DATABASE_BACKUP_FAILED',
      'DATABASE_MIGRATION_FAILED',
      'DATABASE_STORAGE_FAILED',
      'STARTUP_FAILURE_DISPLAY_FAILED',
    ])
    .optional(),
})
export type DiagnosticEvent = z.input<typeof diagnosticEventSchema>
export const diagnosticIdentitySchema = z.strictObject({
  launchId: z.uuid(),
  appVersion: z.string().regex(/^\d{1,5}\.\d{1,5}\.\d{1,5}$/u),
  process: z.enum(['main', 'utility', 'renderer']),
  pid: z.number().int().positive().max(0x7fffffff),
})
export type DiagnosticIdentity = z.infer<typeof diagnosticIdentitySchema>
export const diagnosticRecordSchema = diagnosticEventSchema.extend({
  timestamp: z.iso.datetime(),
  identity: diagnosticIdentitySchema,
})
export type DiagnosticRecord = z.infer<typeof diagnosticRecordSchema>
export const diagnosticStatusSchema = z.strictObject({
  state: z.enum(['starting', 'ready', 'unavailable', 'closed']),
  dropped: boundedCount,
  debugUntil: boundedCount,
})
export type DiagnosticStatus = z.infer<typeof diagnosticStatusSchema>
export const rendererFaultSchema = z.enum(['view', 'error', 'rejection'])
export type RendererFault = z.infer<typeof rendererFaultSchema>
export const diagnosticPacketSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('diagnostic.record'),
    id: z.uuid(),
    record: diagnosticRecordSchema,
  }),
  z.strictObject({ type: z.literal('diagnostic.ack'), id: z.uuid(), written: z.boolean() }),
  z.strictObject({ type: z.literal('diagnostic.debug'), until: boundedCount }),
  z.strictObject({ type: z.literal('diagnostic.close') }),
  z.strictObject({ type: z.literal('diagnostic.closed') }),
  z.strictObject({ type: z.literal('diagnostic.busy'), busy: z.boolean() }),
  z.strictObject({ type: z.literal('diagnostic.state'), state: z.enum(['ready', 'unavailable']) }),
])
export type DiagnosticPacket = z.infer<typeof diagnosticPacketSchema>

const DIAGNOSTIC_HEADER_LINE_SECRET_PATTERNS: readonly RegExp[] = [
  /(?:^|[\r\n])\s*["']?(?:set-cookie|cookie|(?:proxy-)?authorization|(?:www|proxy)-authenticate|x-api-key|x-auth-token)["']?\s*[:=]\s*[^\r\n]+/giu,
  /["']?(?:set-cookie|cookie|(?:proxy-)?authorization|(?:www|proxy)-authenticate|x-api-key|x-auth-token)["']?\s*[:=]\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?:[^\r\n"'}\]{[]|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\{[^}\r\n]*\}|\[[^\]\r\n]*\])+)/giu,
]

const DIAGNOSTIC_REDACT_SECRET_PATTERNS: readonly RegExp[] = [
  /\b(?:Bearer|Basic|Digest|ApiKey)\s+(?:[A-Za-z0-9._-]+=(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}\]]+)|[A-Za-z0-9._~+/=-]{4,})(?:\s*,\s*[A-Za-z0-9._-]+=(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}\]]+))*/giu,
  /\bToken\s+(?=[A-Za-z0-9._~+/=-]*[0-9._+/=-])[A-Za-z0-9._~+/=-]{8,}/gu,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9._-]{8,}\b/gu,
  /\b(?:github_pat_[A-Za-z0-9_]{12,}|glpat-[A-Za-z0-9_-]{12,}|AKIA[0-9A-Z]{16})\b/gu,
  /\b(?:sk|pk|ghp|gho|ghu|ghs|xoxb|xoxp)-[A-Za-z0-9_-]{12,}\b/gu,
  /\b(?:sk|pk|ghp|gho|ghu|ghs|xoxb|xoxp|AIza)[A-Za-z0-9_-]{12,}\b/gu,
  /["']?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|client[_-]?secret|session[_-]?token|session[_-]?id|x-api-key|x-auth-token|password|passwd|pwd|secret|token|cookie)["']?\s*[:=]\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s"',;}\]]+)/giu,
]

/**
 * Single authoritative sanitizer for provider terminal failures and diagnostic failure summaries:
 * redacts full sensitive header lines before collapsing newlines, redacts scheme/structured/
 * standalone/URL credentials, and caps output length safely.
 */
export function sanitizeDiagnosticFailureText(
  source: string,
  maxChars: number,
  replacement = '[redacted]',
): string {
  let linePreserving = ''
  for (const ch of source) {
    const code = ch.charCodeAt(0)
    if (ch === '\n' || ch === '\r') {
      linePreserving += ch
    } else {
      linePreserving += code < 32 || code === 127 ? ' ' : ch
    }
  }
  for (const pattern of DIAGNOSTIC_HEADER_LINE_SECRET_PATTERNS) {
    linePreserving = linePreserving.replace(pattern, (match) =>
      match.startsWith('\n') || match.startsWith('\r') ? `${match[0]}${replacement}` : replacement,
    )
  }
  let cleaned = linePreserving.replaceAll(/\s+/gu, ' ').trim()
  cleaned = cleaned
    .replaceAll(/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/giu, `$1${replacement}@`)
    .replaceAll(
      /([?&](?:token|key|secret|apikey|api_key|sig|signature|auth)=)[^&\s]+/giu,
      `$1${replacement}`,
    )
  for (const pattern of DIAGNOSTIC_REDACT_SECRET_PATTERNS) {
    cleaned = cleaned.replace(pattern, replacement)
  }
  const bound = Math.max(1, maxChars)
  const chars = Array.from(cleaned)
  if (chars.length <= bound) return cleaned
  if (bound <= 1) return chars.slice(0, bound).join('')
  return `${chars
    .slice(0, bound - 1)
    .join('')
    .trimEnd()}…`
}
