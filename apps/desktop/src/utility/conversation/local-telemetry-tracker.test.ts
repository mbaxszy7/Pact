import { sql } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  defaultBuiltInAdvisorRole,
  diagnosticEventSchema,
  type AgentRun,
  type DefaultSessionSettings,
  type DiagnosticEvent,
} from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'

const diagnosticHarness = vi.hoisted(() => ({
  recorded: [] as DiagnosticEvent[],
}))

vi.mock('../../diagnostics/utility-log', () => ({
  recordDiagnostic: (event: DiagnosticEvent) => {
    diagnosticHarness.recorded.push(event)
  },
}))

import { ProjectFileReader } from '../project-file/project-file-reader'
import { RuntimePreparation } from '../runtime-preparation/runtime-preparation'
import { Conversation } from './conversation'
import {
  configureLocalTelemetryTracker,
  emitLocalTelemetryFanoutSettled,
  emitLocalTelemetryRunSettled,
  noteLocalTelemetryDirectFanoutLaunchDone,
  noteLocalTelemetryDirectFanoutPreExecFailure,
  noteLocalTelemetryFanoutActivity,
  noteLocalTelemetryFirstOutput,
  noteLocalTelemetryRunStarted,
  observeLocalTelemetryDelta,
  observeLocalTelemetryExecutionStart,
  observeLocalTelemetrySettledFanoutBatches,
} from './local-telemetry-tracker'

const migrationsFolder = resolve(import.meta.dirname, '../../../../../packages/persistence/drizzle')
const defaultTestSessionSettings: DefaultSessionSettings = {
  lead: { agentId: 'claude', model: null, effort: null },
  roles: [defaultBuiltInAdvisorRole('agy')],
}

function makeSettledRun(overrides: Partial<AgentRun> = {}): AgentRun {
  const now = new Date().toISOString()
  return {
    id: randomUUID(),
    sessionId: randomUUID(),
    contextMode: 'incremental_handoff' as const,
    userMessageId: randomUUID(),
    agentId: 'agy',
    roleId: 'role-reviewer',
    roleSlug: 'reviewer',
    turnWriteAccess: 'read_only',
    status: 'completed',
    attemptCount: 1,
    settingsRevision: 1,
    model: 'gemini-4-neon-xhigh',
    effort: null,
    dispatchPhase: 'ended',
    nativeOutcome: 'completed',
    nativeEffectsState: 'settled',
    usage: {
      inputTokens: 1200,
      outputTokens: 340,
      cacheReadTokens: 800,
      durationMs: 2500,
    },
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

afterEach(() => {
  configureLocalTelemetryTracker(false)
  diagnosticHarness.recorded.length = 0
  vi.restoreAllMocks()
})

describe('local-telemetry-tracker (config-gated emission)', () => {
  it('emits zero diagnostic events when disabled', () => {
    configureLocalTelemetryTracker(false)
    const emitted: DiagnosticEvent[] = []
    const run = makeSettledRun()
    const batchId = randomUUID()

    noteLocalTelemetryRunStarted(run.id, 1000)
    noteLocalTelemetryFirstOutput(run.id, 1300)
    emitLocalTelemetryRunSettled(run, (event) => emitted.push(event), 3000)

    noteLocalTelemetryFanoutActivity(batchId, 3, 1000)
    emitLocalTelemetryFanoutSettled(
      run.sessionId,
      batchId,
      [{ status: 'completed' }, { status: 'failed' }],
      (event) => emitted.push(event),
      5000,
    )

    expect(emitted).toEqual([])
  })

  it('emits schema-valid runTelemetry and idempotent fanoutTelemetry summaries when enabled', () => {
    configureLocalTelemetryTracker(true)
    const emitted: DiagnosticEvent[] = []
    const batchId = randomUUID()
    const run = makeSettledRun({ fanoutBatchId: batchId })

    noteLocalTelemetryRunStarted(run.id, 1000)
    noteLocalTelemetryFirstOutput(run.id, 1450)
    emitLocalTelemetryRunSettled(run, (event) => emitted.push(event), 3500)

    noteLocalTelemetryFanoutActivity(batchId, 2, 1000)
    noteLocalTelemetryFanoutActivity(batchId, 4, 1500)
    emitLocalTelemetryFanoutSettled(
      run.sessionId,
      batchId,
      [
        { status: 'completed' },
        { status: 'completed' },
        { status: 'failed' },
        { status: 'cancelled' },
      ],
      (event) => emitted.push(event),
      6200,
    )
    // Deferred Lead-resume retry for the same batch must NOT emit a duplicate summary.
    emitLocalTelemetryFanoutSettled(
      run.sessionId,
      batchId,
      [
        { status: 'completed' },
        { status: 'completed' },
        { status: 'failed' },
        { status: 'cancelled' },
      ],
      (event) => emitted.push(event),
      9000,
    )

    // Untracked post-restart batch omits wallMs & peakActiveCount instead of fabricating 0 / 1.
    const untrackedBatchId = randomUUID()
    emitLocalTelemetryFanoutSettled(
      run.sessionId,
      untrackedBatchId,
      [{ status: 'cancelled' }, { status: 'cancelled' }],
      (event) => emitted.push(event),
      9500,
    )

    expect(emitted).toHaveLength(3)
    const runEvent = diagnosticEventSchema.parse(emitted[0])
    expect(runEvent.runTelemetry).toMatchObject({
      roleKind: 'read_only_role',
      roleSlug: 'reviewer',
      fanoutBatchId: batchId,
      status: 'completed',
      firstTokenMs: 450,
      inputTokens: 1200,
      outputTokens: 340,
      cacheReadTokens: 800,
    })

    const fanoutEvent = diagnosticEventSchema.parse(emitted[1])
    expect(fanoutEvent.fanoutTelemetry).toEqual({
      fanoutBatchId: batchId,
      totalSiblings: 4,
      completedCount: 2,
      partialCount: 0,
      blockedCount: 0,
      failedCount: 1,
      declinedCount: 0,
      cancelledCount: 1,
      peakActiveCount: 4,
      wallMs: 5200,
    })

    const untrackedEvent = diagnosticEventSchema.parse(emitted[2])
    expect(untrackedEvent.fanoutTelemetry).toEqual({
      fanoutBatchId: untrackedBatchId,
      totalSiblings: 2,
      completedCount: 0,
      partialCount: 0,
      blockedCount: 0,
      failedCount: 0,
      declinedCount: 0,
      cancelledCount: 2,
    })

    // M3b (17, 20, 28): early subset settlement must NOT mark settledFanoutIds before all siblings finish;
    // final full-batch settlement emits exactly once with partialCount + blockedCount <= completedCount.
    const stagedSessionId = randomUUID()
    const stagedBatchId = randomUUID()
    const stagedEvents: DiagnosticEvent[] = []
    emitLocalTelemetryFanoutSettled(
      stagedSessionId,
      stagedBatchId,
      [{ status: 'completed', outcomeKind: 'done' }, { status: 'running' }, { status: 'running' }],
      (event) => stagedEvents.push(event),
      10_000,
    )
    expect(stagedEvents).toHaveLength(0)

    emitLocalTelemetryFanoutSettled(
      stagedSessionId,
      stagedBatchId,
      [
        { status: 'completed', outcomeKind: 'done' },
        { status: 'completed', outcomeKind: 'partial' },
        { status: 'completed', outcomeKind: 'blocked' },
        { status: 'cancelled' },
      ],
      (event) => stagedEvents.push(event),
      20_000,
    )
    expect(stagedEvents).toHaveLength(1)
    expect(diagnosticEventSchema.parse(stagedEvents[0]).fanoutTelemetry).toEqual({
      fanoutBatchId: stagedBatchId,
      totalSiblings: 4,
      completedCount: 3,
      partialCount: 1,
      blockedCount: 1,
      failedCount: 0,
      declinedCount: 0,
      cancelledCount: 1,
    })
    // Subsequent duplicate call for the same settled batch is ignored.
    emitLocalTelemetryFanoutSettled(
      stagedSessionId,
      stagedBatchId,
      [{ status: 'completed', outcomeKind: 'done' }],
      (event) => stagedEvents.push(event),
      25_000,
    )
    expect(stagedEvents).toHaveLength(1)

    // Direct multi-@role fanout records firstTokenMs from reasoning/tool deltas, includes committed pre-exec sibling failures,
    // and never fabricates failed runTelemetry when the DB run is absent.
    const directEmitted: DiagnosticEvent[] = []
    const directBatchId = randomUUID()
    const startedRun = makeSettledRun({ fanoutBatchId: directBatchId, delegationId: undefined })
    const failedSibling = makeSettledRun({
      fanoutBatchId: directBatchId,
      delegationId: undefined,
      status: 'failed',
      dispatchPhase: 'not_sent',
      nativeEffectsState: 'not_dispatched',
    })
    noteLocalTelemetryRunStarted(startedRun.id, 2000)
    observeLocalTelemetryDelta(startedRun.id, { type: 'reasoning.summary.delta', text: 'thinking' })
    observeLocalTelemetryExecutionStart(startedRun, () => 2)
    noteLocalTelemetryDirectFanoutPreExecFailure(undefined, failedSibling, false, (event) =>
      directEmitted.push(event),
    )
    expect(directEmitted).toEqual([])
    noteLocalTelemetryDirectFanoutPreExecFailure(failedSibling, failedSibling, false, (event) =>
      directEmitted.push(event),
    )
    emitLocalTelemetryRunSettled(startedRun, (event) => directEmitted.push(event), 4000)
    noteLocalTelemetryDirectFanoutLaunchDone(startedRun.sessionId, directBatchId, (event) =>
      directEmitted.push(event),
    )

    const directFanoutEvent = directEmitted.find((e) => e.fanoutTelemetry !== undefined)
    expect(directFanoutEvent?.fanoutTelemetry).toMatchObject({
      fanoutBatchId: directBatchId,
      totalSiblings: 2,
      completedCount: 1,
      failedCount: 1,
      declinedCount: 0,
      cancelledCount: 0,
    })
    const startedRunEvent = directEmitted.find((e) => e.runId === startedRun.id)
    expect(startedRunEvent?.runTelemetry?.firstTokenMs).toBeGreaterThanOrEqual(0)

    // Delayed archive release: skipped while execution still active, emitted once once last execution drains!
    const delayedArchiveBatchId = randomUUID()
    let activeStillDraining = true
    diagnosticHarness.recorded.length = 0
    observeLocalTelemetrySettledFanoutBatches({
      sessionId: startedRun.sessionId,
      fanoutBatchIds: [delayedArchiveBatchId],
      inactive: false,
      listActiveExecutions: () =>
        activeStillDraining ? [{ run: { fanoutBatchId: delayedArchiveBatchId } }] : [],
      hasActivePreparation: () => false,
      hasBatchDraining: () => false,
      listSiblings: () => [{ status: 'cancelled' }, { status: 'cancelled' }],
      isUnsettled: (s) => s.status !== 'completed' && s.status !== 'cancelled',
    })
    expect(diagnosticHarness.recorded.filter((e) => e.fanoutTelemetry !== undefined)).toHaveLength(
      0,
    )

    activeStillDraining = false
    observeLocalTelemetrySettledFanoutBatches({
      sessionId: startedRun.sessionId,
      fanoutBatchIds: [delayedArchiveBatchId],
      inactive: false,
      listActiveExecutions: () => [],
      hasActivePreparation: () => false,
      hasBatchDraining: () => false,
      listSiblings: () => [{ status: 'cancelled' }, { status: 'cancelled' }],
      isUnsettled: (s) => s.status !== 'completed' && s.status !== 'cancelled',
    })
    const delayedEvents = diagnosticHarness.recorded.filter(
      (e) => e.fanoutTelemetry?.fanoutBatchId === delayedArchiveBatchId,
    )
    expect(delayedEvents).toHaveLength(1)
    expect(delayedEvents[0]?.fanoutTelemetry).toMatchObject({
      fanoutBatchId: delayedArchiveBatchId,
      totalSiblings: 2,
      cancelledCount: 2,
    })
  })

  it('emits exactly one fanoutTelemetry summary without Lead resumption when Conversation.stop cancels an unlaunched batch', async () => {
    const db = await PactDatabase.open({
      filePath: ':memory:',
      migrationsFolder,
    })
    const runtimePreparation = new RuntimePreparation(db.runtimePreparationRepository)
    const projectFiles = new ProjectFileReader(
      db.sessionRepository,
      db.projectCatalogRepository,
      () => Promise.reject(new Error('unused')),
    )
    const conversation = new Conversation(
      db.conversationRepository,
      db.sessionRepository,
      db.projectCatalogRepository,
      runtimePreparation,
      projectFiles,
    )
    try {
      const now = new Date().toISOString()
      const projectId = randomUUID()
      const sessionId = randomUUID()
      db.projectCatalogRepository.add({
        id: projectId,
        directoryPath: '/tmp/lt-stop-project',
        name: 'LT Stop Project',
        kind: 'directory',
        createdAt: now,
      })
      db.sessionRepository.create(
        { id: sessionId, projectId, title: 'Stop Fanout Test', createdAt: now },
        defaultTestSessionSettings,
      )
      const userMessageId = randomUUID()
      const leadRunId = randomUUID()
      const fanoutBatchId = randomUUID()

      db.drizzle.run(sql`
        INSERT INTO agent_runs (context_mode,
          id, session_id, user_message_id, agent_id, role_id, status, attempt_count,
          settings_revision, dispatch_phase, native_effects_state, created_at, updated_at
        ) VALUES ('incremental_handoff',
          ${leadRunId}, ${sessionId}, ${userMessageId}, 'claude', 'lead', 'completed', 1,
          1, 'ended', 'settled', ${now}, ${now}
        )
      `)

      for (const [idx, slug] of ['reviewer', 'auditor'].entries()) {
        db.drizzle.run(sql`
          INSERT INTO role_delegations (context_mode,
            id, session_id, root_user_message_id, parent_run_id, fanout_batch_id,
            native_call_id, turn_sequence_ordinal, target_role_id, target_role_slug,
            target_role_display_name, target_role_revision, target_agent_id,
            capability, turn_write_access, role_persistence, goal, done_criteria,
            brief, status, created_at, updated_at
          ) VALUES ('clean_brief',
            ${randomUUID()}, ${sessionId}, ${userMessageId}, ${leadRunId}, ${fanoutBatchId},
            ${`call-${idx + 1}`}, ${idx + 1}, ${randomUUID()}, ${slug},
            ${slug}, 1, 'agy', 'read_only', 'read_only',
            'ephemeral_cold', 'Check', 'Done', 'Brief', 'queued_on_turn', ${now}, ${now}
          )
        `)
      }

      diagnosticHarness.recorded.length = 0

      configureLocalTelemetryTracker(true)
      const stopResult = conversation.stop({ sessionId })
      if (!stopResult.ok) throw new Error(`${stopResult.error.code}: ${stopResult.error.message}`)

      const fanoutEvents = diagnosticHarness.recorded.filter(
        (event) => event.fanoutTelemetry !== undefined,
      )
      expect(fanoutEvents).toHaveLength(1)
      expect(fanoutEvents[0]?.fanoutTelemetry).toEqual({
        fanoutBatchId,
        totalSiblings: 2,
        completedCount: 0,
        partialCount: 0,
        blockedCount: 0,
        failedCount: 0,
        declinedCount: 0,
        cancelledCount: 2,
      })

      const rows = db.conversationRepository.listDelegationsForFanoutBatch(sessionId, fanoutBatchId)
      expect(rows).toHaveLength(2)
      expect(rows.every((row) => row.status === 'cancelled')).toBe(true)
      expect(rows.every((row) => !row.specialistRunId && !row.resumeLeadRunId)).toBe(true)

      expect(conversation.stop({ sessionId }).ok).toBe(true)
      expect(
        diagnosticHarness.recorded.filter(
          (event) => event.fanoutTelemetry?.fanoutBatchId === fanoutBatchId,
        ),
      ).toHaveLength(1)

      // When disabled, a stop with queued delegations emits ZERO fanoutTelemetry records.
      configureLocalTelemetryTracker(false)
      diagnosticHarness.recorded.length = 0
      const disabledBatchId = randomUUID()
      db.drizzle.run(sql`
        INSERT INTO role_delegations (context_mode,
          id, session_id, root_user_message_id, parent_run_id, fanout_batch_id,
          native_call_id, turn_sequence_ordinal, target_role_id, target_role_slug,
          target_role_display_name, target_role_revision, target_agent_id,
          capability, turn_write_access, role_persistence, goal, done_criteria,
          brief, status, created_at, updated_at
        ) VALUES ('clean_brief',
          ${randomUUID()}, ${sessionId}, ${userMessageId}, ${leadRunId}, ${disabledBatchId},
          'call-3', 3, ${randomUUID()}, 'reviewer', 'reviewer', 1, 'agy',
          'read_only', 'read_only', 'ephemeral_cold', 'Check', 'Done', 'Brief', 'queued_on_turn',
          ${now}, ${now}
        )
      `)
      const stopDisabled = conversation.stop({ sessionId })
      expect(stopDisabled.ok).toBe(true)
      expect(
        diagnosticHarness.recorded.filter((event) => event.fanoutTelemetry !== undefined),
      ).toHaveLength(0)

      // Injecting an exception inside telemetry observation MUST NOT break Conversation.stop()!
      configureLocalTelemetryTracker(true)
      const throwingBatchId = randomUUID()
      db.drizzle.run(sql`
        INSERT INTO role_delegations (context_mode,
          id, session_id, root_user_message_id, parent_run_id, fanout_batch_id,
          native_call_id, turn_sequence_ordinal, target_role_id, target_role_slug,
          target_role_display_name, target_role_revision, target_agent_id,
          capability, turn_write_access, role_persistence, goal, done_criteria,
          brief, status, created_at, updated_at
        ) VALUES ('clean_brief',
          ${randomUUID()}, ${sessionId}, ${userMessageId}, ${leadRunId}, ${throwingBatchId},
          'call-4', 4, ${randomUUID()}, 'reviewer', 'reviewer', 1, 'agy',
          'read_only', 'read_only', 'ephemeral_cold', 'Check', 'Done', 'Brief', 'queued_on_turn',
          ${now}, ${now}
        )
      `)
      const spy = vi
        .spyOn(db.conversationRepository, 'listDelegationsForFanoutBatch')
        .mockImplementationOnce(() => {
          throw new Error('simulated telemetry db read failure')
        })
      const stopDespiteTelemetryThrow = conversation.stop({ sessionId })
      expect(stopDespiteTelemetryThrow.ok).toBe(true)
      expect(spy).toHaveBeenCalledTimes(1)

      // Lazy pre-exec failure reader: never invoked while telemetry disabled, and errors are caught when enabled.
      let lazyReaderCalls = 0
      configureLocalTelemetryTracker(false)
      noteLocalTelemetryDirectFanoutPreExecFailure(
        () => {
          lazyReaderCalls += 1
          throw new Error('should not query db while disabled')
        },
        { sessionId, fanoutBatchId: randomUUID() },
        false,
        (event) => diagnosticHarness.recorded.push(event),
      )
      expect(lazyReaderCalls).toBe(0)

      configureLocalTelemetryTracker(true)
      expect(() =>
        noteLocalTelemetryDirectFanoutPreExecFailure(
          () => {
            lazyReaderCalls += 1
            throw new Error('simulated pre-exec reader failure')
          },
          { sessionId, fanoutBatchId: randomUUID() },
          false,
          (event) => diagnosticHarness.recorded.push(event),
        ),
      ).not.toThrow()
      expect(lazyReaderCalls).toBe(1)
    } finally {
      await conversation.dispose()
      await runtimePreparation.dispose()
      db.close()
    }
  })
})
