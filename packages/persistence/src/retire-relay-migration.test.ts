import Database from 'better-sqlite3'
import { eq, sql } from 'drizzle-orm'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { collaborationActor, defaultTaskStageRoles } from '@pact/contracts'

import { PactDatabase } from './pact-database.js'
import {
  agentRuns,
  collaborationActionReceipts,
  collaborationInputs,
  collaborationTasks,
  conversationInputBatches,
  conversationQueueOperations,
  workflowTurns,
} from './schema/index.js'

const migrationsFolder = resolve(import.meta.dirname, '../drizzle')
const directories: string[] = []

function asJsonRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Expected JSON object')
  }
  return Object.fromEntries(Object.entries(value))
}

function parseJsonRecord(raw: string): Record<string, unknown> {
  return asJsonRecord(JSON.parse(raw))
}

const RETIRED_TABLES = [
  'scheduling_activity',
  'run_reexecution_operations',
  'scheduling_recovery_attempts',
  'scheduling_physical_receipts',
  'scheduling_budget_reservations',
  'scheduling_recovery_faults',
  'scheduling_runtime_owners',
  'scheduling_evaluations',
  'scheduling_handoffs',
  'scheduling_budget_counters',
  'relay_decisions',
  'relay_credential_receipts',
  'relay_credentials',
  'scheduling_settings',
] as const

afterEach(async () => {
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

function build0114Database(filePath: string) {
  const legacy = new Database(filePath)
  legacy.pragma('foreign_keys = ON')
  const allMigrations = readMigrationFiles({ migrationsFolder })
  const idx0115 = allMigrations.findIndex((m) =>
    m.sql.join('\n').includes('DROP TABLE IF EXISTS `scheduling_settings`'),
  )
  expect(idx0115).toBeGreaterThan(100)

  legacy.exec(
    'CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY NOT NULL, hash TEXT NOT NULL, created_at NUMERIC)',
  )
  legacy.transaction(() => {
    for (const [index, migration] of allMigrations.slice(0, idx0115).entries()) {
      for (const statement of migration.sql) legacy.exec(statement)
      legacy
        .prepare('INSERT INTO __drizzle_migrations (id, hash, created_at) VALUES (?, ?, ?)')
        .run(index + 1, migration.hash, migration.folderMillis)
    }
  })()
  return legacy
}

describe('0115 retire Relay and scheduling migration (real 0114 -> 0115 upgrade)', () => {
  it('migrates a populated 0114 database with FKs, backup, read-only /build reports, settled history, legacy_write SHA-256, unknown-delivery inspection, and zero auto-continuation', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pact-retire-0115-'))
    directories.push(dir)
    const filePath = join(dir, 'pact.sqlite')
    const backupPath = join(dir, 'pact.before-migrate.sqlite')

    const now = new Date().toISOString()
    const projectId = randomUUID()
    const buildSessionId = randomUUID()
    const settledBuildSessionId = randomUUID()
    const planSessionId = randomUUID()
    const legacyWriteSessionId = randomUUID()

    const buildUserMessageId = randomUUID()
    const buildAssistantMessageId = randomUUID()
    const settledBuildUserMessageId = randomUUID()
    const planUserMessageId = randomUUID()
    const legacyWriteUserMessageId = randomUUID()

    const buildRunId = randomUUID()
    const settledBuildRunId = randomUUID()
    const unknownDeliveryRunId = randomUUID()
    const legacyWriteRunId = randomUUID()

    const buildTaskId = randomUUID()
    const settledBuildTaskId = randomUUID()
    const planTaskId = randomUUID()
    const legacyWriteTaskId = randomUUID()

    const buildReportBodyId = randomUUID()
    const buildReportText = '# Historical /build report\n\nAll migration steps recorded safely.'
    const buildReportBytes = Buffer.byteLength(buildReportText, 'utf8')
    const buildReportSha = createHash('sha256').update(buildReportText).digest('hex')
    const buildReportDocument = {
      id: buildReportBodyId,
      sha256: buildReportSha,
      bytes: buildReportBytes,
      chars: buildReportText.length,
    }

    const legacyTaskBodyId = randomUUID()
    const legacyTaskText = 'Finish legacy split-stage implementation'
    const legacyTaskBytes = Buffer.byteLength(legacyTaskText, 'utf8')
    const legacyTaskSha = createHash('sha256').update(legacyTaskText).digest('hex')
    const legacyPlanBodyId = randomUUID()
    const legacyPlanText = '# Approved legacy plan\n\n1. Ship safely.'
    const legacyPlanBytes = Buffer.byteLength(legacyPlanText, 'utf8')
    const legacyPlanSha = createHash('sha256').update(legacyPlanText).digest('hex')
    const legacyBatchId = randomUUID()
    const legacyPlanSourceRunId = randomUUID()
    const legacyPlanReviewRunId = randomUUID()

    const queuedBodyId = randomUUID()
    const queuedInputId = randomUUID()
    const steerOpId = randomUUID()

    const decisionId = randomUUID()
    const handoffId = randomUUID()
    const evalId = randomUUID()
    const runtimeOwnerId = randomUUID()
    const faultId = randomUUID()
    const resParentId = randomUUID()
    const resChildId = randomUUID()
    const attemptId = runtimeOwnerId
    const reexecOpId = randomUUID()
    const receiptId = randomUUID()
    const availableReceiptId = randomUUID()
    const legacyWriteReceiptId = randomUUID()
    const preparedBatchId = randomUUID()
    const pausedBatchId = randomUUID()
    const dispatchedBatchId = randomUUID()
    const digest = 'a'.repeat(64)

    const validStageRoles = defaultTaskStageRoles('codex', 'claude')
    const swappedStageRoles = {
      version: 'task-stage-roles-v1' as const,
      revision: 1,
      planAuthor: 'codex' as const,
      planReviewer: 'claude' as const,
      codeAuthor: 'codex' as const,
      codeReviewer: 'claude' as const,
    }

    const legacyTaskDocument = {
      id: legacyTaskBodyId,
      sha256: legacyTaskSha,
      bytes: legacyTaskBytes,
      chars: legacyTaskText.length,
    }
    const legacyPlanDocument = {
      id: legacyPlanBodyId,
      sha256: legacyPlanSha,
      bytes: legacyPlanBytes,
      chars: legacyPlanText.length,
    }
    const legacyPlanReference = {
      version: 1,
      sourceRunId: legacyPlanSourceRunId,
      sourceMessageId: legacyWriteUserMessageId,
      document: legacyPlanDocument,
    }
    const legacyInputBatchRef = {
      id: legacyBatchId,
      revision: 0,
      memberCount: 1,
    }
    const legacyWriteAuth = {
      runId: legacyWriteRunId,
      taskId: legacyWriteTaskId,
      taskRevision: 2,
      stage: 'implement' as const,
      actor: 'claude' as const,
      inputSequence: 0,
      inputBatchRef: legacyInputBatchRef,
      planReference: legacyPlanReference,
      stageRoles: validStageRoles,
      relayWorkRef: 'relay-legacy-write-ref',
    }
    const legacyWriteAuthJson = JSON.stringify(legacyWriteAuth)
    const legacyWriteAuthSha = createHash('sha256').update(legacyWriteAuthJson).digest('hex')
    const legacyWriteBasis = {
      version: 'legacy-native-workflow-write-v1',
      sourceRunId: legacyWriteRunId,
      authorizationSha256: legacyWriteAuthSha,
      taskId: legacyWriteTaskId,
      actor: 'claude',
      stage: 'implement',
      inputSequence: 0,
      taskMessageId: legacyWriteUserMessageId,
      taskDocument: legacyTaskDocument,
      planReference: legacyPlanReference,
      reviewScopeRef: null,
    }
    const legacyWriteBasisJson = JSON.stringify(legacyWriteBasis)

    const legacy = build0114Database(filePath)
    try {
      legacy.transaction(() => {
        legacy
          .prepare(
            'INSERT INTO projects (id, name, directory_path, kind, created_at) VALUES (?, ?, ?, ?, ?)',
          )
          .run(projectId, 'Upgrade Fixture', '/upgrade-fixture', 'directory', now)

        for (const [sid, title] of [
          [buildSessionId, 'Legacy Build Session'],
          [settledBuildSessionId, 'Settled Build Session'],
          [planSessionId, 'Legacy Plan Session'],
          [legacyWriteSessionId, 'Legacy Unfinished Write Session'],
        ] as const) {
          legacy
            .prepare(
              'INSERT INTO sessions (id, project_id, title, status, settings_revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
            )
            .run(sid, projectId, title, 'idle', 1, now, now)
          legacy
            .prepare(
              `INSERT INTO session_settings_revisions
               (session_id, revision, primary_agent_id, secondary_agent_id, max_discussion_rounds, running_message_policy, max_review_cycles, max_repair_attempts, created_at)
               VALUES (?, 1, 'codex', 'claude', 6, 'immediate_safe_point', 3, 3, ?)`,
            )
            .run(sid, now)
        }

        // Messages across sessions
        legacy
          .prepare(
            `INSERT INTO conversation_messages
             (id, session_id, role, content, state, sequence, created_at, updated_at)
             VALUES (?, ?, 'user', '/build ship it', 'complete', 1, ?, ?)`,
          )
          .run(buildUserMessageId, buildSessionId, now, now)
        legacy
          .prepare(
            `INSERT INTO conversation_messages
             (id, session_id, role, content, state, sequence, created_at, updated_at)
             VALUES (?, ?, 'user', '/build completed historical work', 'complete', 1, ?, ?)`,
          )
          .run(settledBuildUserMessageId, settledBuildSessionId, now, now)
        legacy
          .prepare(
            `INSERT INTO conversation_messages
             (id, session_id, role, content, state, sequence, created_at, updated_at)
             VALUES (?, ?, 'user', '/plan architecture', 'complete', 1, ?, ?)`,
          )
          .run(planUserMessageId, planSessionId, now, now)
        legacy
          .prepare(
            `INSERT INTO conversation_messages
             (id, session_id, role, content, state, sequence, created_at, updated_at)
             VALUES (?, ?, 'user', '/plan continue legacy write', 'complete', 1, ?, ?)`,
          )
          .run(legacyWriteUserMessageId, legacyWriteSessionId, now, now)

        // Runs
        legacy
          .prepare(
            `INSERT INTO agent_runs
             (id, session_id, user_message_id, agent_id, status, attempt_count, settings_revision, dispatch_phase, native_effects_state, collaboration_task_id, collaboration_kind, collaboration_stage, created_at, updated_at)
             VALUES (?, ?, ?, 'claude', 'completed', 1, 1, 'ended', 'settled', ?, 'build', 'implement', ?, ?)`,
          )
          .run(buildRunId, buildSessionId, buildUserMessageId, buildTaskId, now, now)
        legacy
          .prepare(
            `INSERT INTO conversation_messages
             (id, session_id, run_id, reply_to_message_id, role, agent_id, content, state, sequence, is_visible, created_at, updated_at)
             VALUES (?, ?, ?, ?, 'assistant', 'claude', 'Implemented legacy build task.', 'complete', 2, 1, ?, ?)`,
          )
          .run(buildAssistantMessageId, buildSessionId, buildRunId, buildUserMessageId, now, now)
        legacy
          .prepare(
            `INSERT INTO agent_runs
             (id, session_id, user_message_id, agent_id, status, attempt_count, settings_revision, dispatch_phase, native_effects_state, collaboration_task_id, collaboration_kind, collaboration_stage, created_at, updated_at)
             VALUES (?, ?, ?, 'codex', 'completed', 1, 1, 'ended', 'settled', ?, 'build', 'code_review', ?, ?)`,
          )
          .run(
            settledBuildRunId,
            settledBuildSessionId,
            settledBuildUserMessageId,
            settledBuildTaskId,
            now,
            now,
          )
        legacy
          .prepare(
            `INSERT INTO agent_runs
             (id, session_id, user_message_id, agent_id, status, attempt_count, settings_revision, dispatch_phase, native_effects_state, created_at, updated_at)
             VALUES (?, ?, ?, 'codex', 'interrupted', 1, 1, 'possibly_sent', 'unknown', ?, ?)`,
          )
          .run(unknownDeliveryRunId, planSessionId, planUserMessageId, now, now)
        legacy
          .prepare(
            `INSERT INTO native_agent_contexts
             (session_id, agent_id, native_session_id, state, binding_generation, continuation_state, recovery_reason, last_run_id, updated_at)
             VALUES (?, 'codex', 'native-codex-unknown', 'interrupted', 1, 'recovery_required', 'Unknown delivery after restart', ?, ?)`,
          )
          .run(planSessionId, unknownDeliveryRunId, now)
        legacy
          .prepare(
            `INSERT INTO agent_runs
             (id, session_id, user_message_id, agent_id, status, attempt_count, settings_revision, dispatch_phase, native_outcome, native_effects_state, collaboration_task_id, collaboration_kind, collaboration_stage, created_at, updated_at)
             VALUES (?, ?, ?, 'claude', 'interrupted', 1, 1, 'ended', 'interrupted', 'settled', ?, 'plan', 'implement', ?, ?)`,
          )
          .run(
            legacyWriteRunId,
            legacyWriteSessionId,
            legacyWriteUserMessageId,
            legacyWriteTaskId,
            now,
            now,
          )

        // Real collaboration report body for /build replay + task doc for legacyWrite + queued input body.
        legacy
          .prepare(
            `INSERT INTO conversation_body_inputs
             (id, session_id, client_message_id, owner_key, purpose, bytes, chars, parts, sealed, hash, source_run_id, projection_basis, created_at, updated_at)
             VALUES (?, ?, ?, 'pact-collaboration', 'collaboration', ?, ?, 1, 1, ?, ?, 'plain-visible-v1', ?, ?)`,
          )
          .run(
            buildReportBodyId,
            buildSessionId,
            randomUUID(),
            buildReportBytes,
            buildReportText.length,
            buildReportSha,
            buildRunId,
            now,
            now,
          )
        legacy
          .prepare(
            'INSERT INTO conversation_body_parts (input_id, offset, text, end_bytes) VALUES (?, 0, ?, ?)',
          )
          .run(buildReportBodyId, buildReportText, buildReportBytes)

        legacy
          .prepare(
            `INSERT INTO conversation_body_inputs
             (id, session_id, client_message_id, owner_key, purpose, bytes, chars, parts, sealed, hash, source_run_id, projection_basis, created_at, updated_at)
             VALUES (?, ?, ?, 'pact-collaboration', 'collaboration', ?, ?, 1, 1, ?, ?, 'plain-visible-v1', ?, ?)`,
          )
          .run(
            legacyTaskBodyId,
            legacyWriteSessionId,
            randomUUID(),
            legacyTaskBytes,
            legacyTaskText.length,
            legacyTaskSha,
            legacyWriteRunId,
            now,
            now,
          )
        legacy
          .prepare(
            'INSERT INTO conversation_body_parts (input_id, offset, text, end_bytes) VALUES (?, 0, ?, ?)',
          )
          .run(legacyTaskBodyId, legacyTaskText, legacyTaskBytes)

        legacy
          .prepare(
            `INSERT INTO conversation_body_inputs
             (id, session_id, client_message_id, owner_key, purpose, bytes, chars, parts, sealed, hash, source_run_id, projection_basis, created_at, updated_at)
             VALUES (?, ?, ?, 'pact-collaboration', 'collaboration', ?, ?, 1, 1, ?, ?, 'plain-visible-v1', ?, ?)`,
          )
          .run(
            legacyPlanBodyId,
            legacyWriteSessionId,
            randomUUID(),
            legacyPlanBytes,
            legacyPlanText.length,
            legacyPlanSha,
            legacyWriteRunId,
            now,
            now,
          )
        legacy
          .prepare(
            'INSERT INTO conversation_body_parts (input_id, offset, text, end_bytes) VALUES (?, 0, ?, ?)',
          )
          .run(legacyPlanBodyId, legacyPlanText, legacyPlanBytes)

        legacy
          .prepare(
            `INSERT INTO conversation_body_inputs
             (id, session_id, client_message_id, owner_key, purpose, bytes, chars, parts, sealed, hash, pending_receipt_id, created_at, updated_at)
             VALUES (?, ?, ?, 'pact-queue', 'input', 12, 12, 1, 1, ?, ?, ?, ?)`,
          )
          .run(queuedBodyId, planSessionId, randomUUID(), digest, queuedInputId, now, now)
        legacy
          .prepare(
            'INSERT INTO conversation_body_parts (input_id, offset, text, end_bytes) VALUES (?, 0, ?, 12)',
          )
          .run(queuedBodyId, 'Queued note.')

        const buildState = {
          id: buildTaskId,
          sessionId: buildSessionId,
          kind: 'build',
          revision: 2,
          protocol: 'native-workflow-v1',
          rolePolicy: 'split-stages-v1',
          stageRoles: validStageRoles,
          relayWorkRef: 'relay-work-build-1',
          owner: 'codex',
          reviewer: 'claude',
          automation: 'active',
          inputSequence: 1,
          handledInputSequence: 1,
          stage: 'implement',
          actor: 'claude',
          status: 'waiting',
          task: 'Ship legacy build task',
          taskMessageId: buildUserMessageId,
          planVersion: 0,
          discussionRounds: 0,
          reviewCycles: 0,
          repairAttempts: 0,
          runId: buildRunId,
          authorization: {
            runId: buildRunId,
            taskId: buildTaskId,
            taskRevision: 2,
            stage: 'implement',
            actor: 'claude',
            inputSequence: 1,
            stageRoles: validStageRoles,
            relayWorkRef: 'relay-auth-1',
            replyIntentBasis: {
              kind: 'ask_only',
              inputId: randomUUID(),
              inputDigest: digest,
              priorInputSequence: 0,
              taskRevision: 2,
              stageRoles: validStageRoles,
            },
          },
        }
        const settledBuildState = {
          id: settledBuildTaskId,
          sessionId: settledBuildSessionId,
          kind: 'build',
          revision: 4,
          protocol: 'native-workflow-v1',
          rolePolicy: 'split-stages-v1',
          stageRoles: swappedStageRoles,
          owner: 'codex',
          reviewer: 'claude',
          automation: 'paused',
          inputSequence: 1,
          handledInputSequence: 1,
          stage: 'code_review',
          actor: 'claude',
          status: 'complete',
          task: 'Settled swapped build history',
          taskMessageId: settledBuildUserMessageId,
          planVersion: 0,
          discussionRounds: 0,
          reviewCycles: 1,
          repairAttempts: 0,
          runId: settledBuildRunId,
        }
        const planState = {
          id: planTaskId,
          sessionId: planSessionId,
          kind: 'plan',
          revision: 1,
          protocol: 'native-workflow-v1',
          rolePolicy: 'split-stages-v1',
          stageRoles: validStageRoles,
          relayWorkRef: 'relay-work-plan-1',
          owner: 'codex',
          reviewer: 'claude',
          automation: 'active',
          inputSequence: 1,
          handledInputSequence: 1,
          stage: 'plan',
          actor: 'codex',
          status: 'waiting',
          task: 'Design schema',
          taskMessageId: planUserMessageId,
          planVersion: 0,
          discussionRounds: 0,
          reviewCycles: 0,
          repairAttempts: 0,
          runId: unknownDeliveryRunId,
        }
        const legacyWriteState = {
          id: legacyWriteTaskId,
          sessionId: legacyWriteSessionId,
          kind: 'plan',
          revision: 2,
          protocol: 'native-workflow-v1',
          rolePolicy: 'split-stages-v1',
          stageRoles: validStageRoles,
          owner: 'codex',
          reviewer: 'claude',
          automation: 'active',
          inputSequence: 0,
          handledInputSequence: 0,
          stage: 'implement',
          actor: 'claude',
          status: 'failed',
          task: legacyTaskText,
          taskMessageId: legacyWriteUserMessageId,
          taskDocument: legacyTaskDocument,
          planVersion: 1,
          planReference: legacyPlanReference,
          planInputSequence: 0,
          review: {
            runId: legacyPlanReviewRunId,
            actor: 'claude',
            stage: 'plan_review',
            verdict: 'accepted',
            inputSequence: 0,
            planReference: legacyPlanReference,
            document: legacyPlanDocument,
          },
          discussionRounds: 1,
          reviewCycles: 0,
          repairAttempts: 0,
          runId: legacyWriteRunId,
          pendingWork: { stage: 'implement', runId: legacyWriteRunId, inputSequence: 0 },
        }

        for (const [tid, sid, state] of [
          [buildTaskId, buildSessionId, buildState],
          [settledBuildTaskId, settledBuildSessionId, settledBuildState],
          [planTaskId, planSessionId, planState],
          [legacyWriteTaskId, legacyWriteSessionId, legacyWriteState],
        ] as const) {
          legacy
            .prepare(
              'INSERT INTO collaboration_tasks (id, session_id, state_json, active, updated_at) VALUES (?, ?, ?, 1, ?)',
            )
            .run(tid, sid, JSON.stringify(state), now)
        }

        legacy
          .prepare(
            `INSERT INTO workflow_turns
             (run_id, task_id, stage, actor, input_sequence, task_revision, authorization_json, state_json, report_body_id, applied, created_at)
             VALUES (?, ?, 'implement', 'claude', 1, 2, ?, ?, ?, 1, ?)`,
          )
          .run(
            buildRunId,
            buildTaskId,
            JSON.stringify(buildState.authorization),
            JSON.stringify(buildState),
            buildReportBodyId,
            now,
          )
        legacy
          .prepare(
            `INSERT INTO workflow_turns
             (run_id, task_id, stage, actor, input_sequence, task_revision, authorization_json, state_json, applied, created_at)
             VALUES (?, ?, 'implement', 'claude', 0, 2, ?, ?, 1, ?)`,
          )
          .run(
            legacyWriteRunId,
            legacyWriteTaskId,
            legacyWriteAuthJson,
            JSON.stringify(legacyWriteState),
            now,
          )

        // Queued collaboration input and prepared steer op must be paused/refused by 0115.
        legacy
          .prepare(
            `INSERT INTO collaboration_inputs
             (id, session_id, task_id, anchor_run_id, input_id, metadata_json, digest, actor, policy, state, created_at, deadline, queue_state, preview)
             VALUES (?, ?, ?, ?, ?, '{}', ?, 'codex', 'immediate_safe_point', 'accepted', ?, ?, 'queued', 'Queued note.')`,
          )
          .run(
            queuedInputId,
            planSessionId,
            planTaskId,
            unknownDeliveryRunId,
            queuedBodyId,
            digest,
            now,
            now,
          )
        legacy
          .prepare(
            `INSERT INTO conversation_queue_operations
             (id, session_id, input_id, kind, state, expected_revision, created_at, updated_at)
             VALUES (?, ?, ?, 'steer', 'prepared', 0, ?, ?)`,
          )
          .run(steerOpId, planSessionId, queuedInputId, now, now)

        // Populate all 14 retired tables including FKs & self-referencing reservations.
        legacy
          .prepare(
            `INSERT INTO scheduling_settings (id, enabled, show_indicator, revision, configuration_generation, updated_at)
             VALUES (1, 1, 1, 3, 2, ?)`,
          )
          .run(now)
        legacy
          .prepare(
            `INSERT INTO relay_credentials (id, ciphertext, revision, updated_at)
             VALUES (1, 'enc-blob', 2, ?)`,
          )
          .run(now)
        legacy
          .prepare(
            `INSERT INTO relay_credential_receipts
             (nonce, operation, expected_revision, revision, configured, request_fingerprint, created_at)
             VALUES ('nonce-1', 'save', 1, 2, 1, ?, ?)`,
          )
          .run(digest, now)
        legacy
          .prepare(
            `INSERT INTO scheduling_budget_counters
             (subject_id, session_id, evaluation_calls, extra_plan_turns, extra_code_turns, automatic_checks, automatic_resends)
             VALUES (?, ?, 2, 1, 1, 1, 1)`,
          )
          .run(buildTaskId, buildSessionId)
        legacy
          .prepare(
            `INSERT INTO scheduling_handoffs
             (id, session_id, budget_subject_id, event_id, slot, fact_fingerprint, freshness_guard_json, action, run_id, created_at)
             VALUES (?, ?, ?, 'evt-1', 'slot-1', ?, '{}', 'execute', ?, ?)`,
          )
          .run(handoffId, buildSessionId, buildTaskId, digest, buildRunId, now)
        legacy
          .prepare(
            `INSERT INTO relay_decisions
             (id, session_id, task_id, matter_key, kind, state, revision, after_run_id, handoff_id, proof_json, active, created_at, updated_at)
             VALUES (?, ?, ?, 'matter-1', 'execute', 'resolved', 1, ?, ?, '{}', 1, ?, ?)`,
          )
          .run(decisionId, buildSessionId, buildTaskId, buildRunId, handoffId, now, now)
        legacy
          .prepare(
            `INSERT INTO scheduling_evaluations
             (id, session_id, handoff_id, budget_subject_id, fact_fingerprint, provider, model, configuration_fingerprint, handoff_json, active, called, outcome, created_at, deadline)
             VALUES (?, ?, ?, ?, ?, 'openai', 'gpt-5', ?, '{}', 0, 1, 'resolved', ?, ?)`,
          )
          .run(evalId, buildSessionId, handoffId, buildTaskId, digest, digest, now, now)
        legacy
          .prepare(
            `INSERT INTO scheduling_runtime_owners
             (id, kind, session_id, evaluation_id, provider, model, configuration_fingerprint, active, phase, created_at, deadline)
             VALUES (?, 'evaluation', ?, ?, 'openai', 'gpt-5', ?, 0, 'settled', ?, ?)`,
          )
          .run(runtimeOwnerId, buildSessionId, evalId, digest, now, now)
        legacy
          .prepare(
            `INSERT INTO scheduling_physical_receipts
             (receipt_id, runtime_owner_id, native_generation, witness_json, state, entry_bytes)
             VALUES ('phys-1', ?, 1, '{}', 'released', 2)`,
          )
          .run(runtimeOwnerId)
        legacy
          .prepare(
            `INSERT INTO scheduling_recovery_faults
             (id, session_id, fault_kind, fault_id, run_id, agent_id, utility_epoch, configuration_generation, origin_sequence, observed_fingerprint, created_at, activity_at)
             VALUES (?, ?, 'unsent', 'fault-key-1', ?, 'codex', 'epoch-1', 2, 1, ?, ?, ?)`,
          )
          .run(faultId, planSessionId, unknownDeliveryRunId, digest, now, now)
        // Self-referencing reservation chain (child references parent via replaces_reservation_id).
        legacy
          .prepare(
            `INSERT INTO scheduling_budget_reservations
             (id, session_id, handoff_id, budget_subject_id, fact_fingerprint, budget, state, created_at)
             VALUES (?, ?, ?, ?, ?, 'automatic_checks', 'released', ?)`,
          )
          .run(resParentId, buildSessionId, handoffId, buildTaskId, digest, now)
        legacy
          .prepare(
            `INSERT INTO scheduling_budget_reservations
             (id, session_id, handoff_id, budget_subject_id, fact_fingerprint, budget, replaces_reservation_id, state, created_at)
             VALUES (?, ?, ?, ?, ?, 'automatic_resends', ?, 'consumed', ?)`,
          )
          .run(resChildId, buildSessionId, handoffId, buildTaskId, digest, resParentId, now)
        legacy
          .prepare(
            `INSERT INTO scheduling_recovery_attempts
             (id, fault_id, reservation_id, handoff_json, utility_pid, physical_owner_json, started, result, physical_released, created_at, deadline)
             VALUES (?, ?, ?, '{}', 1234, '{}', 1, 'confirmed_unsent', 1, ?, ?)`,
          )
          .run(attemptId, faultId, resParentId, now, now)
        legacy
          .prepare(
            `INSERT INTO run_reexecution_operations
             (id, fault_id, original_run_id, replacement_run_id, budget_reservation_id, handoff_json, result, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, '{}', 'skipped', ?, ?)`,
          )
          .run(reexecOpId, faultId, unknownDeliveryRunId, buildRunId, resChildId, now, now)
        legacy
          .prepare(
            `INSERT INTO scheduling_activity
             (id, session_id, evaluation_id, fault_id, decision_id, handoff_id, reason, suggestion_state, unresolved, activity_at)
             VALUES (?, ?, ?, ?, ?, ?, 'legacy_activity', 'none', 0, ?)`,
          )
          .run(randomUUID(), buildSessionId, evalId, faultId, decisionId, handoffId, now)

        // Action receipts:
        // 1) bound receipt referencing relay_decisions(id) & scheduling_budget_reservations(id)
        legacy
          .prepare(
            `INSERT INTO collaboration_action_receipts
             (id, session_id, task_id, client_nonce, request_digest, action, actor, handoff_id, decision_id, root_receipt_id, basis_json, state, bound_run_id, budget_reservation_id, active, created_at, updated_at)
             VALUES (?, ?, ?, 'client-nonce-1', ?, 'execute', 'claude', ?, ?, ?, ?, 'bound', ?, ?, 1, ?, ?)`,
          )
          .run(
            receiptId,
            buildSessionId,
            buildTaskId,
            digest,
            handoffId,
            decisionId,
            receiptId,
            JSON.stringify({
              taskRevision: 2,
              inputSequence: 1,
              relayWorkRef: 'relay-receipt-ref',
              sourceRunId: buildRunId,
            }),
            buildRunId,
            resChildId,
            now,
            now,
          )
        // 2) available receipt must be cancelled by 0115
        legacy
          .prepare(
            `INSERT INTO collaboration_action_receipts
             (id, session_id, task_id, client_nonce, request_digest, action, actor, handoff_id, root_receipt_id, basis_json, state, active, created_at, updated_at)
             VALUES (?, ?, ?, 'client-nonce-avail', ?, 'resume', 'codex', ?, ?, '{}', 'available', 1, ?, ?)`,
          )
          .run(
            availableReceiptId,
            planSessionId,
            planTaskId,
            digest,
            randomUUID(),
            availableReceiptId,
            now,
            now,
          )
        // 3) legacy_write receipt with SHA-256 bound to workflow_turns.authorization_json
        legacy
          .prepare(
            `INSERT INTO collaboration_action_receipts
             (id, session_id, task_id, client_nonce, request_digest, action, actor, handoff_id, root_receipt_id, basis_json, state, bound_run_id, active, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, 'legacy_write', 'claude', ?, ?, ?, 'settled', ?, 0, ?, ?)`,
          )
          .run(
            legacyWriteReceiptId,
            legacyWriteSessionId,
            legacyWriteTaskId,
            legacyWriteRunId,
            digest,
            randomUUID(),
            legacyWriteReceiptId,
            legacyWriteBasisJson,
            legacyWriteRunId,
            now,
            now,
          )

        legacy
          .prepare(
            `INSERT INTO conversation_input_batches
             (id, session_id, task_id, sequence, client_message_id, comments_revision, actor, dispatch_state, member_count, run_id, message_id, body_document_json, body_state, created_at)
             VALUES (?, ?, ?, 1, ?, 0, 'claude', 'dispatched', 1, ?, ?, ?, 'complete', ?)`,
          )
          .run(
            legacyBatchId,
            legacyWriteSessionId,
            legacyWriteTaskId,
            randomUUID(),
            legacyWriteRunId,
            legacyWriteUserMessageId,
            JSON.stringify(legacyTaskDocument),
            now,
          )

        // Input batches: prepared & paused must cancel; dispatched stays dispatched.
        for (const [bid, seq, state] of [
          [preparedBatchId, 1, 'prepared'],
          [pausedBatchId, 2, 'paused'],
          [dispatchedBatchId, 3, 'dispatched'],
        ] as const) {
          legacy
            .prepare(
              `INSERT INTO conversation_input_batches
               (id, session_id, task_id, sequence, client_message_id, comments_revision, actor, dispatch_state, member_count, created_at)
               VALUES (?, ?, ?, ?, ?, 0, 'codex', ?, 1, ?)`,
            )
            .run(bid, planSessionId, planTaskId, seq, randomUUID(), state, now)
        }
      })()

      expect(legacy.pragma('foreign_key_check')).toEqual([])
    } finally {
      legacy.close()
    }

    // Run real 0114 -> 0115 upgrade via PactDatabase.open.
    const upgraded = await PactDatabase.open({
      filePath,
      migrationsFolder,
      backupFilePath: backupPath,
    })
    try {
      const backupInfo = await stat(backupPath)
      expect(backupInfo.size).toBeGreaterThan(0)
      expect(upgraded.drizzle.all(sql`PRAGMA foreign_key_check`)).toEqual([])

      // All 14 retired tables are gone.
      const existingTables = new Set(
        upgraded.drizzle
          .all<{ name: string }>(sql`SELECT name FROM sqlite_master WHERE type = 'table'`)
          .map((row) => row.name),
      )
      for (const retired of RETIRED_TABLES) {
        expect(existingTables.has(retired)).toBe(false)
      }

      // collaboration_action_receipts rebuilt cleanly; available receipt cancelled; relayWorkRef scrubbed.
      const receiptCols = new Set(
        upgraded.drizzle
          .all<{ name: string }>(sql`PRAGMA table_info(collaboration_action_receipts)`)
          .map((row) => row.name),
      )
      expect(receiptCols.has('decision_id')).toBe(false)
      expect(receiptCols.has('budget_reservation_id')).toBe(false)
      const receiptRow = upgraded.drizzle
        .select()
        .from(collaborationActionReceipts)
        .where(eq(collaborationActionReceipts.id, receiptId))
        .get()!
      expect(parseJsonRecord(receiptRow.basisJson).relayWorkRef).toBeUndefined()
      expect(parseJsonRecord(receiptRow.basisJson).sourceRunId).toBe(buildRunId)

      const availableRow = upgraded.drizzle
        .select()
        .from(collaborationActionReceipts)
        .where(eq(collaborationActionReceipts.id, availableReceiptId))
        .get()!
      expect(availableRow).toMatchObject({ state: 'cancelled', active: false })

      // 1) Unsettled legacy /build task: paused, read-only (availableActions = []), real report replay works via readPage.
      const parsedBuildTask = upgraded.conversationRepository.collaboration(buildSessionId)
      expect(parsedBuildTask).toMatchObject({
        id: buildTaskId,
        kind: 'build',
        automation: 'paused',
        pauseReason: 'restart',
        revision: 3,
      })
      const buildMessagesPage = upgraded.conversationRepository.readPage({
        scope: 'messages',
        sessionId: buildSessionId,
      })
      if (buildMessagesPage.scope !== 'messages') throw new Error('Expected messages page')
      expect(
        buildMessagesPage.messages.map((m) =>
          m.kind === 'complete' ? m.message.content : m.preview,
        ),
      ).toEqual(['/build ship it', 'Implemented legacy build task.'])
      const buildCollabPage = upgraded.conversationRepository.readPage({
        scope: 'collaboration',
        sessionId: buildSessionId,
        runId: buildRunId,
        projection: 'report',
      })
      if (buildCollabPage.scope !== 'collaboration') throw new Error('Expected collaboration page')
      expect(buildCollabPage.view.task?.kind).toBe('build')
      expect(buildCollabPage.view.availableActions).toEqual([])
      const buildMarkdownPage = upgraded.conversationRepository.readPage({
        scope: 'collaboration-markdown',
        sessionId: buildSessionId,
        runId: buildRunId,
        document: buildReportDocument,
        offset: 0,
      })
      if (buildMarkdownPage.scope !== 'collaboration-markdown')
        throw new Error('Expected collaboration-markdown page')
      expect(JSON.stringify(buildMarkdownPage.tree)).toContain('Historical /build report')

      // 2) Settled active=1 status=complete historical /build task: NOT mutated to pauseReason='restart', preserves split-stages-v1 attribution.
      const settledTask = upgraded.conversationRepository.collaboration(settledBuildSessionId)
      expect(settledTask).toMatchObject({
        id: settledBuildTaskId,
        kind: 'build',
        status: 'complete',
        rolePolicy: 'split-stages-v1',
        stageRoles: swappedStageRoles,
      })
      expect(settledTask?.pauseReason).toBeUndefined()

      // 3) Unsettled active /plan task (no pendingWork): paused with incremented revision, rolePolicy/stageRoles stripped, queue paused, steer refused.
      const rawPlanRow = upgraded.drizzle
        .select()
        .from(collaborationTasks)
        .where(eq(collaborationTasks.id, planTaskId))
        .get()!
      const rawPlanJson = parseJsonRecord(rawPlanRow.stateJson)
      expect(rawPlanJson.rolePolicy).toBeUndefined()
      expect(rawPlanJson.stageRoles).toBeUndefined()
      expect(rawPlanJson.relayWorkRef).toBeUndefined()
      const parsedPlanTask = upgraded.conversationRepository.collaboration(planSessionId)
      expect(parsedPlanTask).toMatchObject({
        id: planTaskId,
        kind: 'plan',
        automation: 'paused',
        pauseReason: 'restart',
        revision: 2,
      })
      const pausedInput = upgraded.drizzle
        .select()
        .from(collaborationInputs)
        .where(eq(collaborationInputs.id, queuedInputId))
        .get()!
      expect(pausedInput.queueState).toBe('paused')
      const refusedSteer = upgraded.drizzle
        .select()
        .from(conversationQueueOperations)
        .where(eq(conversationQueueOperations.id, steerOpId))
        .get()!
      expect(refusedSteer.state).toBe('refused')

      // 4) Unfinished legacy_write with Secondary pendingWork: workflow_turns.authorization_json bytes intact, SHA-256 receipt & actor valid!
      const legacyTurnRow = upgraded.drizzle
        .select()
        .from(workflowTurns)
        .where(eq(workflowTurns.runId, legacyWriteRunId))
        .get()!
      expect(legacyTurnRow.authorizationJson).toBe(legacyWriteAuthJson)
      const legacyWriteTask = upgraded.conversationRepository.collaboration(legacyWriteSessionId)!
      expect(legacyWriteTask.rolePolicy).toBe('split-stages-v1')
      expect(legacyWriteTask.stageRoles).toEqual(validStageRoles)
      expect(collaborationActor(legacyWriteTask, 'implement')).toBe('claude')
      // Preparing retry on the unfinished legacy_write must validate SHA-256 & actor without throwing!
      const preparedRetry = upgraded.conversationRepository.prepareCollaborationAction(
        {
          sessionId: legacyWriteSessionId,
          taskId: legacyWriteTaskId,
          revision: legacyWriteTask.revision,
          clientMessageId: randomUUID(),
          action: 'retry',
        },
        {
          maxDiscussionRounds: 6,
          maxReviewCycles: 3,
          maxRepairAttempts: 3,
        },
      )
      expect(preparedRetry.receipt.action).toBe('retry')
      expect(preparedRetry.receipt.actor).toBe('claude')

      // 5) Input batches: prepared & paused cancelled, dispatched preserved.
      const batches = new Map(
        upgraded.drizzle
          .select({
            id: conversationInputBatches.id,
            dispatchState: conversationInputBatches.dispatchState,
          })
          .from(conversationInputBatches)
          .all()
          .map((row) => [row.id, row.dispatchState]),
      )
      expect(batches.get(preparedBatchId)).toBe('cancelled')
      expect(batches.get(pausedBatchId)).toBe('cancelled')
      expect(batches.get(dispatchedBatchId)).toBe('dispatched')

      // 6) Unknown-delivery run preserved with manual recovery issue projection & zero auto-dispatch on cold recovery.
      const runCountBeforeRecovery = upgraded.drizzle.select().from(agentRuns).all().length
      upgraded.conversationRepository.recoverCollaborationTasks()
      expect(upgraded.drizzle.select().from(agentRuns).all().length).toBe(runCountBeforeRecovery)
      const issues = upgraded.conversationRepository.nativeIssueMetadata(planSessionId)
      expect(issues.agents.some((entry) => entry.agentId === 'codex')).toBe(true)
      const preservedRun = upgraded.drizzle
        .select()
        .from(agentRuns)
        .where(eq(agentRuns.id, unknownDeliveryRunId))
        .get()!
      expect(preservedRun).toMatchObject({
        status: 'interrupted',
        dispatchPhase: 'possibly_sent',
        nativeEffectsState: 'unknown',
      })
    } finally {
      upgraded.close()
    }

    // Cold reopen confirms idempotent startup on migrated DB.
    const reopened = await PactDatabase.open({ filePath, migrationsFolder })
    try {
      expect(reopened.drizzle.all(sql`PRAGMA foreign_key_check`)).toEqual([])
      expect(reopened.conversationRepository.collaboration(buildSessionId)).toMatchObject({
        id: buildTaskId,
        kind: 'build',
        automation: 'paused',
        pauseReason: 'restart',
      })
      expect(
        reopened.conversationRepository.collaboration(settledBuildSessionId)?.pauseReason,
      ).toBeUndefined()
    } finally {
      reopened.close()
    }
  })

  it('S1-F2: transitions dispatching collaboration_inputs linked to retired prepared steer ops into paused during 0115 migration', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pact-retire-0115-dispatching-'))
    directories.push(dir)
    const filePath = join(dir, 'pact.sqlite')
    const now = new Date().toISOString()
    const projectId = randomUUID()
    const sessionId = randomUUID()
    const userMsgId = randomUUID()
    const runId = randomUUID()
    const inputId = randomUUID()
    const inputBodyId = randomUUID()
    const steerOpId = randomUUID()
    const digest = 'b'.repeat(64)

    const legacy = build0114Database(filePath)
    try {
      legacy.transaction(() => {
        legacy
          .prepare(
            'INSERT INTO projects (id, name, directory_path, kind, created_at) VALUES (?, ?, ?, ?, ?)',
          )
          .run(projectId, 'Dispatching Fixture', '/dispatching-fixture', 'directory', now)
        legacy
          .prepare(
            `INSERT INTO sessions (id, project_id, title, status, settings_revision, created_at, updated_at)
             VALUES (?, ?, 'Dispatching Steer Session', 'idle', 1, ?, ?)`,
          )
          .run(sessionId, projectId, now, now)
        legacy
          .prepare(
            `INSERT INTO session_settings_revisions
             (session_id, revision, primary_agent_id, secondary_agent_id, max_discussion_rounds, running_message_policy, max_review_cycles, max_repair_attempts, created_at)
             VALUES (?, 1, 'codex', 'claude', 6, 'immediate_safe_point', 3, 3, ?)`,
          )
          .run(sessionId, now)
        legacy
          .prepare(
            `INSERT INTO conversation_messages (id, session_id, role, content, state, sequence, created_at, updated_at)
             VALUES (?, ?, 'user', 'Active task', 'complete', 1, ?, ?)`,
          )
          .run(userMsgId, sessionId, now, now)
        legacy
          .prepare(
            `INSERT INTO agent_runs (id, session_id, user_message_id, agent_id, status, attempt_count, settings_revision, dispatch_phase, native_effects_state, created_at, updated_at)
             VALUES (?, ?, ?, 'codex', 'completed', 1, 1, 'ended', 'settled', ?, ?)`,
          )
          .run(runId, sessionId, userMsgId, now, now)
        legacy
          .prepare(
            `INSERT INTO conversation_body_inputs
             (id, session_id, client_message_id, owner_key, purpose, bytes, chars, parts, sealed, hash, pending_receipt_id, created_at, updated_at)
             VALUES (?, ?, ?, 'pact-queue', 'input', 24, 24, 1, 1, ?, ?, ?, ?)`,
          )
          .run(inputBodyId, sessionId, randomUUID(), digest, inputId, now, now)
        legacy
          .prepare(
            `INSERT INTO collaboration_inputs
             (id, session_id, anchor_run_id, input_id, metadata_json, digest, actor, policy, state, created_at, deadline, queue_state, preview)
             VALUES (?, ?, ?, ?, '{}', ?, 'codex', 'immediate_safe_point', 'accepted', ?, ?, 'dispatching', 'In-flight prepared steer')`,
          )
          .run(inputId, sessionId, runId, inputBodyId, digest, now, now)
        legacy
          .prepare(
            `INSERT INTO conversation_queue_operations
             (id, session_id, input_id, kind, state, expected_revision, created_at, updated_at)
             VALUES (?, ?, ?, 'steer', 'prepared', 0, ?, ?)`,
          )
          .run(steerOpId, sessionId, inputId, now, now)
      })()
    } finally {
      legacy.close()
    }

    const upgraded = await PactDatabase.open({ filePath, migrationsFolder })
    try {
      expect(upgraded.drizzle.all(sql`PRAGMA foreign_key_check`)).toEqual([])
      const migratedInput = upgraded.drizzle
        .select()
        .from(collaborationInputs)
        .where(eq(collaborationInputs.id, inputId))
        .get()!
      expect(migratedInput.queueState).toBe('paused')
      const migratedOp = upgraded.drizzle
        .select()
        .from(conversationQueueOperations)
        .where(eq(conversationQueueOperations.id, steerOpId))
        .get()!
      expect(migratedOp.state).toBe('refused')
    } finally {
      upgraded.close()
    }
  })
})
