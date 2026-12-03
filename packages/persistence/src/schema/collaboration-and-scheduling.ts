import { sql } from 'drizzle-orm'
import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
  type AnySQLiteColumn,
} from 'drizzle-orm/sqlite-core'

import {
  agentRuns,
  anchoredComments,
  conversationBodyInputs,
  conversationMessages,
  nativeRebuildOperations,
} from './conversation-and-runs.js'
import { sessions } from './projects-and-sessions.js'

export const collaborationTasks = sqliteTable(
  'collaboration_tasks',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    stateJson: text('state_json').notNull(),
    ledgerRevision: integer('ledger_revision').notNull().default(0),
    inputSequence: integer('input_sequence').notNull().default(0),
    processedWatermark: integer('processed_watermark').notNull().default(0),
    active: integer('active', { mode: 'boolean' }).notNull().default(true),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    uniqueIndex('collaboration_tasks_active_session')
      .on(table.sessionId)
      .where(sql`${table.active} = 1`),
    index('collaboration_tasks_pending_workflow')
      .on(table.updatedAt, table.id)
      .where(
        sql`${table.active} = 1 AND json_extract(${table.stateJson}, '$.protocol') = 'native-workflow-v1' AND (json_extract(${table.stateJson}, '$.automation') = 'active' OR (json_extract(${table.stateJson}, '$.automation') = 'paused' AND json_extract(${table.stateJson}, '$.pauseReason') = 'limit' AND json_extract(${table.stateJson}, '$.kind') = 'plan' AND json_extract(${table.stateJson}, '$.stage') IN ('plan','reply'))) AND json_extract(${table.stateJson}, '$.status') IN ('waiting','ready')`,
      ),
  ],
)
/** User decisions stay durable across lost acknowledgements, cancellation and restart. */

export const relayDecisions = sqliteTable(
  'relay_decisions',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    taskId: text('task_id').references(() => collaborationTasks.id, { onDelete: 'cascade' }),
    matterKey: text('matter_key').notNull(),
    kind: text('kind', {
      enum: [
        'supplement_plan',
        'supplement_code_response',
        'repair',
        'rebuild_native_context',
        'scheduling_information',
        'prepared_input_continue',
        'reassign_roles',
        'extend_plan_review',
        'repair_role_request',
      ],
    }).notNull(),
    formatVersion: integer('format_version').notNull().default(1),
    state: text('state', {
      enum: [
        'requested',
        'awaiting_answer',
        'available',
        'bound',
        'cancelled',
        'invalid',
        'closed',
      ],
    }).notNull(),
    revision: integer('revision').notNull().default(0),
    afterRunId: text('after_run_id').references(() => agentRuns.id),
    handoffId: text('handoff_id'),
    proofJson: text('proof_json').notNull(),
    answerNonce: text('answer_nonce'),
    answerDigest: text('answer_digest'),
    answerJson: text('answer_json'),
    resultJson: text('result_json'),
    active: integer('active', { mode: 'boolean' }).notNull().default(true),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [
    uniqueIndex('relay_decisions_active_matter')
      .on(t.sessionId, t.matterKey)
      .where(sql`${t.active} = 1`),
    index('relay_decisions_session_active').on(t.sessionId, t.active),
    index('relay_decisions_task_state').on(t.taskId, t.state),
    index('relay_decisions_handoff_created').on(t.handoffId, t.createdAt, t.id),
    index('relay_decisions_matter_history').on(t.sessionId, t.matterKey, t.formatVersion),
  ],
)

/** One immutable user action, with a single Run binding; no receipt is a replay queue. */

export const collaborationActionReceipts = sqliteTable(
  'collaboration_action_receipts',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    taskId: text('task_id')
      .notNull()
      .references(() => collaborationTasks.id, { onDelete: 'cascade' }),
    clientNonce: text('client_nonce').notNull(),
    requestDigest: text('request_digest').notNull(),
    action: text('action').notNull(),
    actor: text('actor', { enum: ['claude', 'codex', 'agy'] }).notNull(),
    handoffId: text('handoff_id').notNull(),
    decisionId: text('decision_id').references(() => relayDecisions.id),
    rootReceiptId: text('root_receipt_id').notNull(),
    basisJson: text('basis_json').notNull(),
    selectedFindingIdsJson: text('selected_finding_ids_json'),
    state: text('state', {
      enum: ['available', 'bound', 'settled', 'unknown', 'not_sent', 'cancelled'],
    }).notNull(),
    boundRunId: text('bound_run_id').references(() => agentRuns.id),
    budgetReservationId: text('budget_reservation_id'),
    reviewState: text('review_state', { enum: ['pending', 'fulfilled', 'not_required'] }),
    reviewRunId: text('review_run_id').references(() => agentRuns.id),
    active: integer('active', { mode: 'boolean' }).notNull().default(true),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [
    uniqueIndex('collaboration_action_receipts_nonce').on(t.sessionId, t.clientNonce),
    uniqueIndex('collaboration_action_receipts_handoff')
      .on(t.handoffId)
      .where(sql`${t.active} = 1`),
    uniqueIndex('collaboration_action_receipts_run').on(t.boundRunId),
    index('collaboration_action_receipts_session_state').on(t.sessionId, t.state),
    index('collaboration_action_receipts_task_state').on(t.taskId, t.state),
    index('collaboration_action_receipts_pending_review')
      .on(t.taskId, t.id)
      .where(sql`${t.reviewState} = 'pending'`),
    uniqueIndex('collaboration_action_receipts_review_run').on(t.reviewRunId),
    index('collaboration_action_receipts_unsettled')
      .on(t.id)
      .where(sql`${t.boundRunId} IS NOT NULL AND ${t.state} IN ('bound', 'unknown')`),
  ],
)

/** Durable dispatch facts; configuration and task revisions never form the identity. */
export const schedulingHandoffs = sqliteTable(
  'scheduling_handoffs',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    budgetSubjectId: text('budget_subject_id').notNull(),
    eventId: text('event_id').notNull(),
    slot: text('slot').notNull(),
    faultSubjectId: text('fault_subject_id'),
    factFingerprint: text('fact_fingerprint').notNull(),
    freshnessGuardJson: text('freshness_guard_json').notNull(),
    action: text('action'),
    runId: text('run_id').references(() => agentRuns.id, { onDelete: 'restrict' }),
    operationId: text('operation_id'),
    createdAt: text('created_at').notNull(),
  },
  (t) => [
    uniqueIndex('scheduling_handoffs_event_slot').on(t.budgetSubjectId, t.eventId, t.slot),
    uniqueIndex('scheduling_handoffs_run').on(t.runId),
  ],
)

export const schedulingBudgetCounters = sqliteTable('scheduling_budget_counters', {
  subjectId: text('subject_id').primaryKey(),
  sessionId: text('session_id')
    .notNull()
    .references(() => sessions.id, { onDelete: 'cascade' }),
  evaluationCalls: integer('evaluation_calls').notNull().default(0),
  extraPlanTurns: integer('extra_plan_turns').notNull().default(0),
  extraCodeTurns: integer('extra_code_turns').notNull().default(0),
  automaticChecks: integer('automatic_checks').notNull().default(0),
  automaticResends: integer('automatic_resends').notNull().default(0),
})

export const schedulingEvaluations = sqliteTable(
  'scheduling_evaluations',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    handoffId: text('handoff_id')
      .notNull()
      .references(() => schedulingHandoffs.id),
    budgetSubjectId: text('budget_subject_id').notNull(),
    factFingerprint: text('fact_fingerprint').notNull(),
    provider: text('provider', { enum: ['codex', 'claude', 'agy', 'openai'] }).notNull(),
    model: text('model').notNull(),
    configurationFingerprint: text('configuration_fingerprint').notNull(),
    inputSha256: text('input_sha256'),
    remoteOutcome: text('remote_outcome', {
      enum: ['not_sent', 'unknown', 'responded'],
    }),
    selectedCandidateId: text('selected_candidate_id'),
    handoffJson: text('handoff_json').notNull(),
    active: integer('active', { mode: 'boolean' }).notNull().default(true),
    called: integer('called', { mode: 'boolean' }).notNull().default(false),
    outcome: text('outcome', {
      enum: ['reserved', 'possibly_sent', 'completed', 'failed', 'not_sent'],
    }).notNull(),
    usageJson: text('usage_json'),
    physicalWitnessJson: text('physical_witness_json'),
    createdAt: text('created_at').notNull(),
    deadline: text('deadline').notNull(),
    settledAt: text('settled_at'),
  },
  (t) => [
    uniqueIndex('scheduling_evaluations_fact').on(t.budgetSubjectId, t.factFingerprint),
    index('scheduling_evaluations_activity_created').on(t.createdAt, t.id),
    index('scheduling_evaluations_activity_unresolved').on(t.active, t.createdAt, t.id),
    uniqueIndex('scheduling_evaluations_active_app')
      .on(t.active)
      .where(sql`${t.active} = 1`),
    index('scheduling_evaluations_handoff').on(t.handoffId),
  ],
)

/** The sole App-wide physical admission; evaluation.active is a compatibility projection. */

export const schedulingRuntimeOwners = sqliteTable(
  'scheduling_runtime_owners',
  {
    id: text('id').primaryKey(),
    kind: text('kind', { enum: ['probe', 'evaluation', 'check'] }).notNull(),
    sessionId: text('session_id').references(() => sessions.id),
    evaluationId: text('evaluation_id').references(() => schedulingEvaluations.id),
    provider: text('provider', { enum: ['codex', 'claude', 'agy', 'openai'] }).notNull(),
    model: text('model').notNull(),
    configurationFingerprint: text('configuration_fingerprint').notNull(),
    physicalWitnessJson: text('physical_witness_json'),
    httpOwnerJson: text('http_owner_json'),
    nativeGeneration: integer('native_generation').notNull().default(0),
    nativeStage: text('native_stage', {
      enum: [
        'host_metadata',
        'project_metadata',
        'guarded_context',
        'project_verification',
        'native_context',
      ],
    }),
    active: integer('active', { mode: 'boolean' }).notNull().default(true),
    phase: text('phase', {
      enum: ['reserved', 'preparing', 'running', 'cleanup_unconfirmed', 'released'],
    })
      .notNull()
      .default('reserved'),
    createdAt: text('created_at').notNull(),
    deadline: text('deadline').notNull(),
    settledAt: text('settled_at'),
  },
  (t) => [
    uniqueIndex('scheduling_runtime_owners_active_app')
      .on(t.active)
      .where(sql`${t.active} = 1`),
    uniqueIndex('scheduling_runtime_owners_evaluation').on(t.evaluationId),
  ],
)

/** Already-closed native receipt files awaiting retirement; never an execution admission. */

export const schedulingPhysicalReceipts = sqliteTable(
  'scheduling_physical_receipts',
  {
    receiptId: text('receipt_id').primaryKey(),
    runtimeOwnerId: text('runtime_owner_id')
      .notNull()
      .references(() => schedulingRuntimeOwners.id, { onDelete: 'restrict' }),
    nativeGeneration: integer('native_generation').notNull(),
    witnessJson: text('witness_json').notNull(),
    state: text('state', { enum: ['pending', 'retiring'] }).notNull(),
    entryBytes: integer('entry_bytes').notNull(),
  },
  (t) => [
    uniqueIndex('scheduling_physical_receipts_generation').on(t.runtimeOwnerId, t.nativeGeneration),
  ],
)

export const schedulingBudgetReservations = sqliteTable(
  'scheduling_budget_reservations',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    handoffId: text('handoff_id')
      .notNull()
      .references(() => schedulingHandoffs.id),
    budgetSubjectId: text('budget_subject_id').notNull(),
    faultSubjectId: text('fault_subject_id'),
    factFingerprint: text('fact_fingerprint').notNull(),
    budget: text('budget', {
      enum: ['extra_plan_turn', 'extra_code_turn', 'automatic_check', 'automatic_resend'],
    }).notNull(),
    authorizationId: text('authorization_id'),
    replacesReservationId: text('replaces_reservation_id').references(
      (): AnySQLiteColumn => schedulingBudgetReservations.id,
    ),
    state: text('state', { enum: ['reserved', 'possibly_sent', 'settled', 'not_sent'] }).notNull(),
    createdAt: text('created_at').notNull(),
  },
  (t) => [
    uniqueIndex('scheduling_budget_reservations_handoff')
      .on(t.handoffId, t.budget)
      .where(sql`${t.replacesReservationId} IS NULL`),
    uniqueIndex('scheduling_budget_reservations_replacement')
      .on(t.replacesReservationId)
      .where(sql`${t.replacesReservationId} IS NOT NULL`),
    uniqueIndex('scheduling_budget_reservations_fault_fact').on(
      t.faultSubjectId,
      t.budget,
      t.factFingerprint,
    ),
  ],
)

/** Immutable fault origin; settings changes/restarts cannot create new recovery eligibility. */

export const schedulingRecoveryFaults = sqliteTable(
  'scheduling_recovery_faults',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    faultKind: text('fault_kind', { enum: ['run', 'queue', 'rebuild'] }).notNull(),
    faultId: text('fault_id').notNull(),
    runId: text('run_id')
      .notNull()
      .references(() => agentRuns.id, { onDelete: 'restrict' }),
    agentId: text('agent_id', { enum: ['codex', 'claude', 'agy'] }).notNull(),
    utilityEpoch: text('utility_epoch').notNull(),
    configurationGeneration: integer('configuration_generation').notNull(),
    originSequence: integer('origin_sequence').notNull(),
    observedFingerprint: text('observed_fingerprint').notNull(),
    consideredFingerprint: text('considered_fingerprint'),
    armed: integer('armed', { mode: 'boolean' }).notNull().default(false),
    pending: integer('pending', { mode: 'boolean' }).notNull().default(false),
    active: integer('active', { mode: 'boolean' }).notNull().default(true),
    latestAction: text('latest_action', { enum: ['check', 'resend'] })
      .notNull()
      .default('check'),
    result: text('result', {
      enum: ['reserved', 'possibly_sent', 'completed', 'failed', 'not_sent'],
    })
      .notNull()
      .default('not_sent'),
    physicalUnconfirmed: integer('physical_unconfirmed', { mode: 'boolean' })
      .notNull()
      .default(false),
    createdAt: text('created_at').notNull(),
    activityAt: text('activity_at').notNull(),
  },
  (t) => [
    uniqueIndex('scheduling_recovery_faults_origin').on(t.faultKind, t.faultId),
    index('scheduling_recovery_faults_eligible').on(
      t.utilityEpoch,
      t.configurationGeneration,
      t.active,
      t.pending,
      t.id,
    ),
    index('scheduling_recovery_faults_session').on(
      t.sessionId,
      t.active,
      t.utilityEpoch,
      t.configurationGeneration,
      t.agentId,
      t.faultKind,
    ),
    index('scheduling_recovery_faults_activity').on(t.activityAt, t.id),
    index('scheduling_recovery_faults_unresolved').on(t.physicalUnconfirmed, t.activityAt, t.id),
    index('scheduling_recovery_faults_run').on(t.runId, t.id),
  ],
)

/** Attempts own the existing App lease and original budget; no queued or restart replay intent. */

export const schedulingRecoveryAttempts = sqliteTable(
  'scheduling_recovery_attempts',
  {
    id: text('id')
      .primaryKey()
      .references(() => schedulingRuntimeOwners.id, { onDelete: 'restrict' }),
    faultId: text('fault_id')
      .notNull()
      .references(() => schedulingRecoveryFaults.id, { onDelete: 'restrict' }),
    reservationId: text('reservation_id')
      .notNull()
      .references(() => schedulingBudgetReservations.id, { onDelete: 'restrict' }),
    handoffJson: text('handoff_json').notNull(),
    utilityPid: integer('utility_pid').notNull(),
    physicalOwnerJson: text('physical_owner_json').notNull(),
    started: integer('started', { mode: 'boolean' }).notNull().default(false),
    result: text('result', {
      enum: ['reserved', 'possibly_sent', 'completed', 'failed', 'not_sent'],
    })
      .notNull()
      .default('reserved'),
    physicalReleased: integer('physical_released', { mode: 'boolean' }).notNull().default(false),
    createdAt: text('created_at').notNull(),
    deadline: text('deadline').notNull(),
  },
  (t) => [index('scheduling_recovery_attempts_fault').on(t.faultId, t.createdAt, t.id)],
)

/** One independently identified replacement per original fault. Startup never dispatches these rows. */
export const runReexecutionOperations = sqliteTable(
  'run_reexecution_operations',
  {
    id: text('id').primaryKey(),
    faultId: text('fault_id')
      .notNull()
      .references(() => schedulingRecoveryFaults.id),
    originalRunId: text('original_run_id')
      .notNull()
      .references(() => agentRuns.id),
    replacementRunId: text('replacement_run_id')
      .notNull()
      .references(() => agentRuns.id),
    budgetReservationId: text('budget_reservation_id')
      .notNull()
      .references(() => schedulingBudgetReservations.id),
    handoffJson: text('handoff_json').notNull(),
    dispatchGuardJson: text('dispatch_guard_json'),
    result: text('result', {
      enum: ['reserved', 'possibly_sent', 'completed', 'failed', 'not_sent'],
    })
      .notNull()
      .default('reserved'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    uniqueIndex('run_reexecution_operations_fault').on(table.faultId),
    uniqueIndex('run_reexecution_operations_replacement').on(table.replacementRunId),
    index('run_reexecution_operations_original').on(table.originalRunId),
  ],
)

/** Durable metadata projection of existing scheduling facts; never execution authority. */
export const schedulingActivity = sqliteTable(
  'scheduling_activity',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    evaluationId: text('evaluation_id').references(() => schedulingEvaluations.id),
    faultId: text('fault_id').references(() => schedulingRecoveryFaults.id),
    decisionId: text('decision_id').references(() => relayDecisions.id),
    rebuildId: text('rebuild_id').references(() => nativeRebuildOperations.id),
    handoffId: text('handoff_id').references(() => schedulingHandoffs.id),
    reason: text('reason', {
      enum: [
        'workflow',
        'input',
        'native_check',
        'queue_check',
        'rebuild_check',
        'confirmed_resend',
        'native_rebuild',
      ],
    }).notNull(),
    suggestionState: text('suggestion_state').notNull().default('none'),
    action: text('action'),
    actionResult: text('action_result'),
    unresolved: integer('unresolved', { mode: 'boolean' }).notNull().default(true),
    activityAt: text('activity_at').notNull(),
  },
  (t) => [
    index('scheduling_activity_created').on(t.activityAt, t.id),
    index('scheduling_activity_unresolved').on(t.unresolved, t.activityAt, t.id),
    uniqueIndex('scheduling_activity_evaluation').on(t.evaluationId),
    uniqueIndex('scheduling_activity_fault').on(t.faultId),
    index('scheduling_activity_handoff').on(t.handoffId),
    uniqueIndex('scheduling_activity_decision').on(t.decisionId),
    uniqueIndex('scheduling_activity_rebuild').on(t.rebuildId),
  ],
)

/** Native workflow turns bind small metadata to an immutable host-owned root. */
export const workflowTurns = sqliteTable(
  'workflow_turns',
  {
    runId: text('run_id')
      .primaryKey()
      .references(() => agentRuns.id, { onDelete: 'cascade' }),
    taskId: text('task_id')
      .notNull()
      .references(() => collaborationTasks.id, { onDelete: 'cascade' }),
    stage: text('stage', {
      enum: [
        'plan',
        'plan_review',
        'implement',
        'code_review',
        'collaborate',
        'respond',
        'repair',
        'reply',
      ],
    }).notNull(),
    actor: text('actor', { enum: ['claude', 'codex', 'agy'] }).notNull(),
    inputSequence: integer('input_sequence').notNull(),
    taskRevision: integer('task_revision').notNull().default(0),
    authorizationJson: text('authorization_json').notNull(),
    stateJson: text('state_json').notNull(),
    planBodyId: text('plan_body_id').references(() => conversationBodyInputs.id),
    planNativeId: text('plan_native_id'),
    verdict: text('verdict', {
      enum: ['accepted', 'changes_requested', 'needs_user', 'incomplete'],
    }),
    verdictConflict: integer('verdict_conflict', { mode: 'boolean' }).notNull().default(false),
    reservation: text('reservation', {
      enum: ['discussionRounds', 'reviewCycles', 'repairAttempts'],
    }),
    reportBodyId: text('report_body_id').references(() => conversationBodyInputs.id),
    applied: integer('applied', { mode: 'boolean' }).notNull().default(false),
    createdAt: text('created_at').notNull(),
  },
  (t) => [
    index('workflow_turns_task_created_idx').on(t.taskId, t.createdAt),
    index('workflow_turns_task_stage_revision_idx').on(t.taskId, t.stage, t.taskRevision),
  ],
)

/** Settled structured findings bound 1-to-1 to a completed independent review Turn. */
export const workflowReviewFindings = sqliteTable('workflow_review_findings', {
  runId: text('run_id')
    .primaryKey()
    .references(() => workflowTurns.runId, { onDelete: 'cascade' }),
  findingsJson: text('findings_json').notNull(),
  totalCount: integer('total_count').notNull(),
  blockingCount: integer('blocking_count').notNull(),
  truncated: integer('truncated', { mode: 'boolean' }).notNull().default(false),
  droppedCount: integer('dropped_count').notNull().default(0),
  settledJournalSeq: integer('settled_journal_seq'),
  createdAt: text('created_at').notNull(),
})

export const collaborationTurns = sqliteTable(
  'collaboration_turns',
  {
    runId: text('run_id')
      .primaryKey()
      .references(() => agentRuns.id, { onDelete: 'cascade' }),
    taskId: text('task_id')
      .notNull()
      .references(() => collaborationTasks.id, { onDelete: 'cascade' }),
    stateJson: text('state_json').notNull(),
    resultJson: text('result_json'),
    completedFailureRevision: integer('completed_failure_revision'),
    pendingEnvelopeBodyId: text('pending_envelope_body_id').references(
      () => conversationBodyInputs.id,
    ),
    nativeEnvelopeBodyId: text('native_envelope_body_id').references(
      () => conversationBodyInputs.id,
    ),
    answerProjectionBodyId: text('answer_projection_body_id').references(
      () => conversationBodyInputs.id,
    ),
  },
  (table) => [index('collaboration_turns_task').on(table.taskId)],
)

/** Run authorization is immutable; the mutable Turn projection is never its basis. */

export const collaborationTurnAuthorizations = sqliteTable(
  'collaboration_turn_authorizations',
  {
    runId: text('run_id')
      .primaryKey()
      .references(() => agentRuns.id, { onDelete: 'cascade' }),
    taskId: text('task_id')
      .notNull()
      .references(() => collaborationTasks.id, { onDelete: 'cascade' }),
    actor: text('actor', { enum: ['claude', 'codex', 'agy'] }).notNull(),
    duty: text('duty').notNull(),
    ledgerRevision: integer('ledger_revision').notNull(),
    inputWatermark: integer('input_watermark').notNull(),
    inputSequence: integer('input_sequence').notNull(),
    inputBatchId: text('input_batch_id'),
    basisJson: text('basis_json').notNull(),
    authorizationJson: text('authorization_json').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (t) => [index('collaboration_turn_authorizations_task_idx').on(t.taskId, t.createdAt)],
)

export const collaborationTodos = sqliteTable(
  'collaboration_todos',
  {
    taskId: text('task_id')
      .notNull()
      .references(() => collaborationTasks.id, { onDelete: 'cascade' }),
    todoId: text('todo_id').notNull(),
    revision: integer('revision').notNull(),
    ledgerRevision: integer('ledger_revision').notNull(),
    ordinal: integer('ordinal').notNull(),
    kind: text('kind', { enum: ['opinion', 'decision', 'information'] }).notNull(),
    status: text('status', { enum: ['open', 'awaiting_review', 'done'] }).notNull(),
    titlePreview: text('title_preview').notNull(),
    author: text('author', { enum: ['claude', 'codex', 'agy'] }).notNull(),
    sourceRunId: text('source_run_id')
      .notNull()
      .references(() => agentRuns.id, { onDelete: 'cascade' }),
    documentJson: text('document_json').notNull(),
    documentId: text('document_id').notNull(),
    contentDocumentJson: text('content_document_json').notNull(),
    contentDocumentId: text('content_document_id').notNull(),
    reasonDocumentJson: text('reason_document_json'),
    reasonDocumentId: text('reason_document_id'),
    resolutionKind: text('resolution_kind', {
      enum: ['resolved', 'merged', 'not_adopted', 'withdrawn'],
    }),
    mergedInto: text('merged_into'),
    questionId: text('question_id'),
    questionRevision: integer('question_revision'),
    questionJson: text('question_json'),
    answerResolver: text('answer_resolver', { enum: ['claude', 'codex', 'agy'] }),
    confirmedBy: text('confirmed_by', { enum: ['claude', 'codex', 'agy'] }),
    confirmedRunId: text('confirmed_run_id'),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.taskId, t.todoId] }),
    uniqueIndex('collaboration_todos_task_ordinal_idx').on(t.taskId, t.ordinal),
    index('collaboration_todos_task_status_ordinal_idx').on(t.taskId, t.status, t.ordinal),
    index('collaboration_todos_question_idx').on(t.taskId, t.questionId, t.questionRevision),
  ],
)

export const collaborationTodoRevisions = sqliteTable(
  'collaboration_todo_revisions',
  {
    taskId: text('task_id')
      .notNull()
      .references(() => collaborationTasks.id, { onDelete: 'cascade' }),
    todoId: text('todo_id').notNull(),
    revision: integer('revision').notNull(),
    ledgerRevision: integer('ledger_revision').notNull(),
    ordinal: integer('ordinal').notNull(),
    kind: text('kind', { enum: ['opinion', 'decision', 'information'] }).notNull(),
    status: text('status', { enum: ['open', 'awaiting_review', 'done'] }).notNull(),
    titlePreview: text('title_preview').notNull(),
    author: text('author', { enum: ['claude', 'codex', 'agy'] }).notNull(),
    sourceRunId: text('source_run_id')
      .notNull()
      .references(() => agentRuns.id, { onDelete: 'cascade' }),
    documentJson: text('document_json').notNull(),
    documentId: text('document_id').notNull(),
    contentDocumentJson: text('content_document_json').notNull(),
    contentDocumentId: text('content_document_id').notNull(),
    reasonDocumentJson: text('reason_document_json'),
    reasonDocumentId: text('reason_document_id'),
    resolutionKind: text('resolution_kind', {
      enum: ['resolved', 'merged', 'not_adopted', 'withdrawn'],
    }),
    mergedInto: text('merged_into'),
    questionId: text('question_id'),
    questionRevision: integer('question_revision'),
    questionJson: text('question_json'),
    answerResolver: text('answer_resolver', { enum: ['claude', 'codex', 'agy'] }),
    confirmedBy: text('confirmed_by', { enum: ['claude', 'codex', 'agy'] }),
    confirmedRunId: text('confirmed_run_id'),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.taskId, t.todoId, t.revision] }),
    index('collaboration_todo_revisions_snapshot_idx').on(
      t.taskId,
      t.todoId,
      t.ledgerRevision,
      t.revision,
    ),
    index('collaboration_todo_revisions_frozen_page_idx').on(t.taskId, t.ordinal, t.ledgerRevision),
    index('collaboration_todo_revisions_document_idx').on(t.taskId, t.documentId, t.ledgerRevision),
    index('collaboration_todo_revisions_reason_idx').on(
      t.taskId,
      t.reasonDocumentId,
      t.ledgerRevision,
    ),
    index('collaboration_todo_revisions_content_idx').on(
      t.taskId,
      t.contentDocumentId,
      t.ledgerRevision,
    ),
  ],
)

/** One Send freezes all persisted draft members, independently of Renderer paging. */

export const conversationInputBatches = sqliteTable(
  'conversation_input_batches',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    taskId: text('task_id').references(() => collaborationTasks.id, { onDelete: 'cascade' }),
    sequence: integer('sequence').notNull(),
    clientMessageId: text('client_message_id').notNull(),
    commentsRevision: integer('comments_revision').notNull(),
    actor: text('actor', { enum: ['claude', 'codex', 'agy'] }).notNull(),
    /** Prepared retains the frozen default actor; only Run admission binds the recipient. */
    dispatchState: text('dispatch_state', {
      enum: ['prepared', 'paused', 'superseded', 'cancelled', 'dispatched'],
    }),
    dispatchMetadataJson: text('dispatch_metadata_json'),
    dispatchInformationJson: text('dispatch_information_json'),
    userInformationDocumentJson: text('user_information_document_json'),
    runId: text('run_id').references(() => agentRuns.id, { onDelete: 'cascade' }),
    messageId: text('message_id').references(() => conversationMessages.id, {
      onDelete: 'cascade',
    }),
    inputId: text('input_id').references(() => conversationBodyInputs.id),
    memberCount: integer('member_count').notNull(),
    bodyDocumentJson: text('body_document_json'),
    bodyState: text('body_state', {
      enum: ['pending_response', 'responded', 'awaiting_confirmation', 'resolved', 'withdrawn'],
    })
      .notNull()
      .default('pending_response'),
    state: text('state', { enum: ['open', 'closed'] })
      .notNull()
      .default('open'),
    createdAt: text('created_at').notNull(),
    closedAt: text('closed_at'),
  },
  (t) => [
    uniqueIndex('conversation_input_batches_nonce_idx').on(t.sessionId, t.clientMessageId),
    uniqueIndex('conversation_input_batches_task_sequence_idx').on(t.taskId, t.sequence),
    index('conversation_input_batches_task_state_sequence_idx').on(t.taskId, t.state, t.sequence),
    index('conversation_input_batches_run_idx').on(t.runId),
    uniqueIndex('conversation_input_batches_preparing_session_idx')
      .on(t.sessionId)
      .where(sql`${t.dispatchState} = 'prepared'`),
    uniqueIndex('conversation_input_batches_paused_session_idx')
      .on(t.sessionId)
      .where(sql`${t.dispatchState} = 'paused'`),
  ],
)

export const conversationInputBatchMembers = sqliteTable(
  'conversation_input_batch_members',
  {
    batchId: text('batch_id')
      .notNull()
      .references(() => conversationInputBatches.id, { onDelete: 'cascade' }),
    memberId: text('member_id').notNull(),
    ordinal: integer('ordinal').notNull(),
    commentId: text('comment_id')
      .notNull()
      .references(() => anchoredComments.id, { onDelete: 'restrict' }),
    commentRevision: integer('comment_revision').notNull(),
    anchorJson: text('anchor_json').notNull(),
    anchorDocumentJson: text('anchor_document_json'),
    sourceTaskId: text('source_task_id'),
    sourceTodoId: text('source_todo_id'),
    questionId: text('question_id'),
    questionRevision: integer('question_revision'),
    bodySha256: text('body_sha256').notNull(),
    bodyDocumentJson: text('body_document_json'),
    answerResolver: text('answer_resolver', { enum: ['claude', 'codex', 'agy'] }),
    state: text('state', {
      enum: ['pending_response', 'responded', 'awaiting_confirmation', 'resolved', 'withdrawn'],
    })
      .notNull()
      .default('pending_response'),
    responseRunId: text('response_run_id'),
    responseDocumentJson: text('response_document_json'),
    todoId: text('todo_id'),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.batchId, t.memberId] }),
    uniqueIndex('conversation_input_batch_members_ordinal_idx').on(t.batchId, t.ordinal),
    index('conversation_input_batch_members_state_idx').on(t.batchId, t.state, t.ordinal),
    index('conversation_input_batch_members_question_idx').on(
      t.sourceTaskId,
      t.sourceTodoId,
      t.questionId,
      t.questionRevision,
      t.state,
    ),
  ],
)

export const collaborationRequiredInputMembers = sqliteTable(
  'collaboration_required_input_members',
  {
    runId: text('run_id')
      .notNull()
      .references(() => agentRuns.id, { onDelete: 'cascade' }),
    batchId: text('batch_id')
      .notNull()
      .references(() => conversationInputBatches.id, { onDelete: 'cascade' }),
    memberId: text('member_id').notNull(),
    inputRevision: integer('input_revision').notNull().default(0),
    active: integer('active', { mode: 'boolean' }).notNull().default(true),
  },
  (t) => [primaryKey({ columns: [t.runId, t.batchId, t.memberId] })],
)

/** Frozen quoted-source access for ordinary, collaboration, handoff, and rebuilt Runs. */

export const conversationRunSourceRefs = sqliteTable(
  'conversation_run_source_refs',
  {
    runId: text('run_id')
      .notNull()
      .references(() => agentRuns.id, { onDelete: 'cascade' }),
    sourceMessageId: text('source_message_id')
      .notNull()
      .references(() => conversationMessages.id, { onDelete: 'cascade' }),
    sourceRevision: integer('source_revision').notNull(),
    batchId: text('batch_id').references(() => conversationInputBatches.id, {
      onDelete: 'cascade',
    }),
    documentsJson: text('documents_json').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.runId, t.sourceMessageId] }),
    index('conversation_run_source_refs_batch_idx').on(t.runId, t.batchId),
  ],
)

export const conversationRebuildSourceRefs = sqliteTable(
  'conversation_rebuild_source_refs',
  {
    operationId: text('operation_id')
      .notNull()
      .references(() => nativeRebuildOperations.id, { onDelete: 'cascade' }),
    sourceMessageId: text('source_message_id')
      .notNull()
      .references(() => conversationMessages.id, { onDelete: 'cascade' }),
    sourceRevision: integer('source_revision').notNull(),
    batchId: text('batch_id').references(() => conversationInputBatches.id, {
      onDelete: 'cascade',
    }),
    documentsJson: text('documents_json').notNull(),
  },
  (t) => [primaryKey({ columns: [t.operationId, t.sourceMessageId] })],
)

export const collaborationReviewFacts = sqliteTable(
  'collaboration_review_facts',
  {
    id: text('id').primaryKey(),
    taskId: text('task_id')
      .notNull()
      .references(() => collaborationTasks.id, { onDelete: 'cascade' }),
    runId: text('run_id')
      .notNull()
      .references(() => agentRuns.id, { onDelete: 'cascade' }),
    reviewer: text('reviewer', { enum: ['claude', 'codex', 'agy'] }).notNull(),
    phase: text('phase', { enum: ['plan', 'code'] }).notNull(),
    basisJson: text('basis_json').notNull(),
    ledgerRevision: integer('ledger_revision').notNull(),
    inputWatermark: integer('input_watermark').notNull(),
    verdict: text('verdict').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (t) => [
    uniqueIndex('collaboration_review_facts_run_idx').on(t.runId),
    index('collaboration_review_facts_task_phase_idx').on(t.taskId, t.phase, t.createdAt),
  ],
)

export const collaborationResultApplications = sqliteTable(
  'collaboration_result_applications',
  {
    runId: text('run_id')
      .primaryKey()
      .references(() => agentRuns.id, { onDelete: 'cascade' }),
    taskId: text('task_id')
      .notNull()
      .references(() => collaborationTasks.id, { onDelete: 'cascade' }),
    resultId: text('result_id').notNull(),
    manifestJson: text('manifest_json').notNull(),
    sourceJson: text('source_json').notNull(),
    digest: text('digest').notNull(),
    state: text('state', { enum: ['archived', 'applied', 'invalid', 'stale'] })
      .notNull()
      .default('archived'),
    settlementRevision: integer('settlement_revision'),
    reason: text('reason'),
    createdAt: text('created_at').notNull(),
    appliedAt: text('applied_at'),
  },
  (t) => [uniqueIndex('collaboration_result_applications_identity_idx').on(t.taskId, t.resultId)],
)

export const collaborationResultOperations = sqliteTable(
  'collaboration_result_operations',
  {
    runId: text('run_id')
      .notNull()
      .references(() => collaborationResultApplications.runId, { onDelete: 'cascade' }),
    ordinal: integer('ordinal').notNull(),
    todoId: text('todo_id').notNull(),
    expectedRevision: integer('expected_revision').notNull(),
    operation: text('operation').notNull(),
    titlePreview: text('title_preview').notNull(),
    documentJson: text('document_json').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.runId, t.ordinal] }),
    uniqueIndex('collaboration_result_operations_todo_idx').on(t.runId, t.todoId),
  ],
)

export const collaborationResultInputResponses = sqliteTable(
  'collaboration_result_input_responses',
  {
    runId: text('run_id')
      .notNull()
      .references(() => collaborationResultApplications.runId, { onDelete: 'cascade' }),
    batchId: text('batch_id').notNull(),
    memberId: text('member_id').notNull(),
    disposition: text('disposition').notNull(),
    todoId: text('todo_id'),
    documentJson: text('document_json').notNull(),
  },
  (t) => [primaryKey({ columns: [t.runId, t.batchId, t.memberId] })],
)

export const collaborationMarkdownPages = sqliteTable(
  'collaboration_markdown_pages',
  {
    documentId: text('document_id')
      .notNull()
      .references(() => conversationBodyInputs.id, { onDelete: 'cascade' }),
    ordinal: integer('ordinal').notNull(),
    visibleStart: integer('visible_start').notNull(),
    visibleEnd: integer('visible_end').notNull(),
    treeJson: text('tree_json').notNull(),
    visibleText: text('visible_text').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.documentId, t.ordinal] }),
    index('collaboration_markdown_pages_range').on(t.documentId, t.visibleStart, t.visibleEnd),
  ],
)

export const collaborationReportItems = sqliteTable(
  'collaboration_report_items',
  {
    runId: text('run_id')
      .notNull()
      .references(() => collaborationTurns.runId, { onDelete: 'cascade' }),
    ordinal: integer('ordinal').notNull(),
    itemId: text('item_id').notNull(),
    category: text('category', { enum: ['blocking', 'suggestion', 'decision'] }).notNull(),
    disposition: text('disposition', {
      enum: ['open', 'addressed', 'declined', 'needs_user'],
    }).notNull(),
    documentJson: text('document_json').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.runId, t.ordinal] }),
    uniqueIndex('collaboration_report_items_identity').on(t.runId, t.itemId),
  ],
)

export const collaborationInputs = sqliteTable(
  'collaboration_inputs',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    taskId: text('task_id').references(() => collaborationTasks.id, { onDelete: 'cascade' }),
    anchorRunId: text('anchor_run_id').notNull(),
    inputId: text('input_id')
      .notNull()
      .references(() => conversationBodyInputs.id),
    metadataJson: text('metadata_json').notNull(),
    digest: text('digest').notNull(),
    actor: text('actor', { enum: ['claude', 'codex', 'agy'] }).notNull(),
    policy: text('policy', { enum: ['immediate_safe_point', 'next_round'] }).notNull(),
    state: text('state', { enum: ['accepted', 'blocked', 'cancelled', 'materialized'] }).notNull(),
    materializedRunId: text('materialized_run_id'),
    createdAt: text('created_at').notNull(),
    deadline: text('deadline').notNull(),
    queueState: text('queue_state', {
      enum: ['queued', 'paused', 'dispatching', 'unknown', 'returned', 'removed', 'delivered'],
    })
      .notNull()
      .default('queued'),
    queueReason: text('queue_reason'),
    queueRevision: integer('queue_revision').notNull().default(0),
    preview: text('preview').notNull().default(''),
  },
  (t) => [
    uniqueIndex('collaboration_inputs_pending_session')
      .on(t.sessionId)
      .where(sql`${t.state} IN ('accepted','blocked')`),
    index('collaboration_inputs_state').on(t.state, t.createdAt),
    index('collaboration_inputs_session_created').on(t.sessionId, t.createdAt),
  ],
)

/** Durable queue operation receipts and append-only same-Run input grants. */

export const conversationQueueOperations = sqliteTable(
  'conversation_queue_operations',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    inputId: text('input_id').references(() => collaborationInputs.id),
    kind: text('kind', { enum: ['enabled', 'resume', 'remove', 'return', 'steer'] }).notNull(),
    state: text('state', {
      enum: [
        'complete',
        'returned',
        'installed',
        'consumed',
        'prepared',
        'possibly_sent',
        'accepted',
        'unknown',
        'refused',
      ],
    }).notNull(),
    expectedRevision: integer('expected_revision').notNull(),
    claimId: text('claim_id'),
    claimExpectedCommentsRevision: integer('claim_expected_comments_revision'),
    installedCommentsRevision: integer('installed_comments_revision'),
    enabled: integer('enabled', { mode: 'boolean' }),
    targetRunId: text('target_run_id').references(() => agentRuns.id),
    bindingGeneration: integer('binding_generation'),
    nativeTurnId: text('native_turn_id'),
    executorId: text('executor_id'),
    inputRevision: integer('input_revision'),
    resultNonce: text('result_nonce'),
    inputScopeJson: text('input_scope_json'),
    candidateCarrierJson: text('candidate_carrier_json'),
    batchId: text('batch_id').references(() => conversationInputBatches.id),
    messageId: text('message_id'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [
    index('conversation_queue_operations_session_idx').on(t.sessionId, t.createdAt),
    index('conversation_queue_operations_run_idx').on(t.targetRunId, t.inputRevision),
    index('conversation_queue_operations_kind_state_idx').on(t.kind, t.state, t.createdAt),
    index('conversation_queue_operations_input_kind_idx').on(t.inputId, t.kind, t.createdAt),
    index('conversation_queue_operations_active_grant_idx')
      .on(t.targetRunId, t.inputRevision)
      .where(
        sql`${t.kind} = 'steer' AND ${t.state} IN ('prepared','possibly_sent','accepted','consumed','unknown')`,
      ),
    uniqueIndex('conversation_queue_operations_returned_idx')
      .on(t.sessionId)
      .where(sql`${t.state} IN ('returned','installed')`),
  ],
)
