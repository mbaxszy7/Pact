import { sql } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

import { LOCAL_TELEMETRY_MAX_RECENT_RUNS } from '@pact/contracts'

import { PactDatabase, readLocalTelemetrySessionState } from './index.js'
import {
  agentRunActivities,
  agentRuns,
  collaborationInputs,
  conversationBodyInputs,
  nativeAgentContexts,
  projects,
  roleDelegations,
  sessions,
} from './schema/index.js'

const migrationsFolder = fileURLToPath(new URL('../drizzle', import.meta.url))

describe('readLocalTelemetrySessionState', () => {
  it('returns bounded metadata-only session state, redacts dynamic error prose in reason fields, and uses indexes', async () => {
    const db = await PactDatabase.open({
      filePath: ':memory:',
      migrationsFolder,
    })

    try {
      const now = new Date().toISOString()
      const projectId = randomUUID()
      const sessionId = randomUUID()
      const secretMarker = 'TOP_SECRET_USER_GOAL_AND_API_KEY_sk-1234567890abcdef'

      db.drizzle
        .insert(projects)
        .values({
          id: projectId,
          name: 'Test Project',
          directoryPath: '/tmp/test-project',
          kind: 'git',
          createdAt: now,
        })
        .run()

      db.drizzle
        .insert(sessions)
        .values({
          id: sessionId,
          projectId,
          title: 'Private Title',
          status: 'building',
          queuePauseReason: `Free-form dynamic error ${secretMarker}`,
          settingsRevision: 1,
          createdAt: now,
          updatedAt: now,
        })
        .run()

      let firstRunId = ''
      for (let i = 0; i < LOCAL_TELEMETRY_MAX_RECENT_RUNS + 5; i += 1) {
        const runId = randomUUID()
        if (i === 0) firstRunId = runId
        const stamp = new Date(Date.now() + i * 1000).toISOString()
        db.drizzle
          .insert(agentRuns)
          .values({
            contextMode: 'incremental_handoff' as const,
            id: runId,
            sessionId,
            userMessageId: randomUUID(),
            agentId: 'claude',
            roleId: 'lead',
            status: i === LOCAL_TELEMETRY_MAX_RECENT_RUNS + 4 ? 'running' : 'completed',
            attemptCount: 1,
            settingsRevision: 1,
            dispatchPhase: 'ended',
            nativeEffectsState: 'settled',
            nativeEffectsReason:
              i === 0 ? `Dynamic native reason ${secretMarker}` : 'native_work_drained',
            failureMessage: secretMarker,
            createdAt: stamp,
            updatedAt: stamp,
          })
          .run()
      }

      db.drizzle
        .insert(roleDelegations)
        .values([
          {
            contextMode: 'clean_brief' as const,
            id: randomUUID(),
            sessionId,
            rootUserMessageId: randomUUID(),
            parentRunId: firstRunId,
            nativeCallId: 'call-1',
            turnSequenceOrdinal: 1,
            targetRoleId: 'role-1',
            targetRoleSlug: 'reviewer',
            targetRoleDisplayName: 'Reviewer',
            targetRoleRevision: 1,
            targetAgentId: 'agy',
            capability: 'read_only',
            turnWriteAccess: 'read_only',
            rolePersistence: 'ephemeral_cold',
            goal: secretMarker,
            doneCriteria: secretMarker,
            brief: secretMarker,
            resultSummary: secretMarker,
            declineReason: `Specialist failed with ${secretMarker}`,
            resumeFailureReason: 'loop_breaker_paused',
            status: 'failed',
            outcomeKind: 'blocked',
            createdAt: now,
            updatedAt: now,
          },
          {
            contextMode: 'clean_brief' as const,
            id: randomUUID(),
            sessionId,
            rootUserMessageId: randomUUID(),
            parentRunId: firstRunId,
            nativeCallId: 'call-2',
            turnSequenceOrdinal: 2,
            targetRoleId: 'role-2',
            targetRoleSlug: 'auditor',
            targetRoleDisplayName: 'Auditor',
            targetRoleRevision: 1,
            targetAgentId: 'codex',
            capability: 'read_only',
            turnWriteAccess: 'read_only',
            rolePersistence: 'ephemeral_cold',
            goal: secretMarker,
            doneCriteria: secretMarker,
            brief: secretMarker,
            status: 'cancelled',
            declineCode: 'background_work_active',
            createdAt: now,
            updatedAt: now,
          },
          {
            contextMode: 'clean_brief' as const,
            id: randomUUID(),
            sessionId,
            rootUserMessageId: randomUUID(),
            parentRunId: firstRunId,
            nativeCallId: 'call-3',
            turnSequenceOrdinal: 3,
            targetRoleId: 'role-3',
            targetRoleSlug: 'builder',
            targetRoleDisplayName: 'Builder',
            targetRoleRevision: 1,
            targetAgentId: 'claude',
            capability: 'read_only',
            turnWriteAccess: 'read_only',
            rolePersistence: 'ephemeral_cold',
            goal: secretMarker,
            doneCriteria: secretMarker,
            brief: secretMarker,
            status: 'failed',
            declineReason: 'private_build_name',
            createdAt: now,
            updatedAt: now,
          },
        ])
        .run()

      const fingerprint = 'a'.repeat(64)
      const promptId = randomUUID()
      db.drizzle.run(sql`UPDATE role_delegations SET status='awaiting_approval', capability='write',
        turn_write_access='write', role_persistence='persistent', approval_prompt_json=${JSON.stringify(
          {
            promptId,
            baseKind: 'write_non_git',
            noGitUndo: true,
            unconfirmedPriorWrite: true,
            risk: { bindingGeneration: 1, fingerprint },
          },
        )} WHERE target_role_slug='builder'`)
      const approval = readLocalTelemetrySessionState(db.drizzle, sessionId)
      expect(approval.recentDelegations.find((d) => d.targetRoleSlug === 'builder')).toMatchObject({
        approvalBaseKind: 'write_non_git',
        unconfirmedPriorWrite: true,
        noGitUndo: true,
      })
      expect(JSON.stringify(approval)).not.toContain(fingerprint)
      expect(JSON.stringify(approval)).not.toContain(promptId)
      db.drizzle.run(
        sql`UPDATE role_delegations SET status='failed',approval_prompt_json=NULL WHERE target_role_slug='builder'`,
      )

      const snapshot = readLocalTelemetrySessionState(db.drizzle, sessionId)
      expect(snapshot.session?.id).toBe(sessionId)
      expect(snapshot.session?.queuePauseReason).toBe('dynamic_error_redacted')
      expect(snapshot.activeRunsCount).toBe(1)
      expect(snapshot.recentRuns).toHaveLength(LOCAL_TELEMETRY_MAX_RECENT_RUNS)
      expect(snapshot.recentDelegations).toHaveLength(3)

      const failedDelegation = snapshot.recentDelegations.find(
        (d) => d.targetRoleSlug === 'reviewer',
      )
      const cancelledDelegation = snapshot.recentDelegations.find(
        (d) => d.targetRoleSlug === 'auditor',
      )
      const snakeCaseDynamicDelegation = snapshot.recentDelegations.find(
        (d) => d.targetRoleSlug === 'builder',
      )
      expect(failedDelegation?.declineReason).toBe('dynamic_error_redacted')
      expect(failedDelegation?.resumeFailureReason).toBe('loop_breaker_paused')
      expect(cancelledDelegation?.declineReason).toBe('background_work_active')
      // Even lowercase snake_case strings outside the finite canonical set must be redacted.
      expect(snakeCaseDynamicDelegation?.declineReason).toBe('dynamic_error_redacted')
      expect(snapshot.recentRuns[0]?.nativeEffectsReason).toBe('native_work_drained')

      const serialized = JSON.stringify(snapshot)
      expect(serialized).not.toContain(secretMarker)
      expect(serialized).not.toContain('private_build_name')
      expect(serialized).not.toContain('Private Title')

      // M3b (30 / R3): sentinel outcome_reason redaction — SQL projects boolean hasOutcomeReason only, zero raw text or length leaks.
      const reasonSentinel = 'SECRET_REASON_SENTINEL_991'
      db.drizzle
        .insert(roleDelegations)
        .values([
          {
            contextMode: 'clean_brief' as const,
            id: randomUUID(),
            sessionId,
            rootUserMessageId: randomUUID(),
            parentRunId: firstRunId,
            nativeCallId: 'call-sentinel-partial',
            turnSequenceOrdinal: 4,
            targetRoleId: 'role-4',
            targetRoleSlug: 'sentinel-partial',
            targetRoleDisplayName: 'Sentinel Partial',
            targetRoleRevision: 1,
            targetAgentId: 'claude',
            capability: 'read_only',
            turnWriteAccess: 'read_only',
            rolePersistence: 'ephemeral_cold',
            goal: 'Check partial redaction',
            doneCriteria: 'Done',
            status: 'completed',
            outcomeKind: 'partial',
            outcomeReason: `Failure detail: ${reasonSentinel}`,
            createdAt: now,
            updatedAt: now,
          },
          {
            contextMode: 'clean_brief' as const,
            id: randomUUID(),
            sessionId,
            rootUserMessageId: randomUUID(),
            parentRunId: firstRunId,
            nativeCallId: 'call-sentinel-blocked',
            turnSequenceOrdinal: 5,
            targetRoleId: 'role-5',
            targetRoleSlug: 'sentinel-blocked',
            targetRoleDisplayName: 'Sentinel Blocked',
            targetRoleRevision: 1,
            targetAgentId: 'codex',
            capability: 'write',
            turnWriteAccess: 'write',
            rolePersistence: 'persistent',
            goal: 'Check blocked redaction',
            doneCriteria: 'Done',
            status: 'completed',
            outcomeKind: 'blocked',
            outcomeCode: 'brief_conflict',
            outcomeReason: `Conflict detail: ${reasonSentinel}`,
            createdAt: now,
            updatedAt: now,
          },
        ])
        .run()
      const sentinelSnapshot = readLocalTelemetrySessionState(db.drizzle, sessionId)
      const partialMeta = sentinelSnapshot.recentDelegations.find(
        (d) => d.targetRoleSlug === 'sentinel-partial',
      )
      const blockedMeta = sentinelSnapshot.recentDelegations.find(
        (d) => d.targetRoleSlug === 'sentinel-blocked',
      )
      expect(partialMeta).toMatchObject({
        delegationOutcomeKind: 'partial',
        hasOutcomeReason: true,
      })
      expect(blockedMeta).toMatchObject({
        delegationOutcomeKind: 'blocked',
        outcomeCode: 'brief_conflict',
        hasOutcomeReason: true,
      })
      const sentinelSerialized = JSON.stringify(sentinelSnapshot)
      expect(sentinelSerialized).not.toContain(reasonSentinel)
      expect(sentinelSerialized).not.toContain('outcomeReasonChars')

      // Verify SQLite query plans hit indexes with zero full-table scans or temp B-trees.
      const activePlan = db.drizzle.all<{ detail: string }>(sql`
        EXPLAIN QUERY PLAN
        SELECT COUNT(*) AS count
        FROM ${agentRuns} INDEXED BY agent_runs_active_per_session_idx
        WHERE ${agentRuns.status} IN ('starting', 'running', 'recovering')
          AND ${agentRuns.controlDisposition} <> 'abandoned'
      `)
      expect(activePlan.map((row) => row.detail).join('\n')).toContain(
        'agent_runs_active_per_session_idx',
      )

      const delegationPlan = db.drizzle.all<{ detail: string }>(sql`
        EXPLAIN QUERY PLAN
        SELECT id FROM ${roleDelegations}
        WHERE ${roleDelegations.sessionId} = ${sessionId}
          AND ${roleDelegations.status} = 'failed'
        ORDER BY ${roleDelegations.createdAt} DESC
        LIMIT 32
      `)
      const delegationPlanText = delegationPlan.map((row) => row.detail).join('\n')
      expect(delegationPlanText).toContain('role_delegations_session_status_created_idx')
      expect(delegationPlanText).not.toContain('TEMP B-TREE')

      const nullSession = readLocalTelemetrySessionState(db.drizzle, null)
      expect(nullSession.session).toBeNull()
      expect(nullSession.activeRunsCount).toBe(1)
      expect(nullSession.recentRuns).toEqual([])
      expect(nullSession.unsettledRuns).toEqual([])
      expect(nullSession.nativeBindings).toEqual([])

      // Verify static pause reasons, post-restart precedence over stale metadata, prototype-key safety,
      // prep_timeout/handoff_failed decline decoding, and collaboration_inputs_pending_session index plan.
      const queueSessionId = randomUUID()
      db.drizzle
        .insert(sessions)
        .values({
          id: queueSessionId,
          projectId,
          title: 'Paused Session',
          status: 'paused',
          queuePauseReason: 'Application restarted. Resume the queue when ready.',
          settingsRevision: 1,
          createdAt: now,
          updatedAt: now,
        })
        .run()
      const bodyInputId = randomUUID()
      db.drizzle
        .insert(conversationBodyInputs)
        .values({
          id: bodyInputId,
          sessionId: queueSessionId,
          clientMessageId: randomUUID(),
          ownerKey: 'win-1',
          purpose: 'input',
          createdAt: now,
          updatedAt: now,
        })
        .run()
      db.drizzle
        .insert(collaborationInputs)
        .values({
          id: randomUUID(),
          sessionId: queueSessionId,
          anchorRunId: firstRunId,
          inputId: bodyInputId,
          metadataJson: JSON.stringify({
            pauseReasonCode: 'cross_session_permission',
            pauseReasonKey: 'conversation.queue.paused_cross_session_permission',
          }),
          digest: 'sha256-test',
          actor: 'claude',
          policy: 'next_round',
          state: 'blocked',
          queueState: 'paused',
          createdAt: now,
          deadline: now,
        })
        .run()

      // Application restart reason in sessions.queuePauseReason MUST beat stale metadataJson!
      expect(
        readLocalTelemetrySessionState(db.drizzle, queueSessionId).session?.queuePauseReason,
      ).toBe('application_restarted')

      // Localized session pause text falls back to metadataJson pauseReasonKey when paused.
      db.drizzle
        .update(sessions)
        .set({ queuePauseReason: '由较低权限会话接收，请确认后继续' })
        .run()
      expect(
        readLocalTelemetrySessionState(db.drizzle, queueSessionId).session?.queuePauseReason,
      ).toBe('cross_session_permission')

      // Static stop reason maps to execution_stopped when metadata is absent; prototype names are redacted.
      db.drizzle.delete(collaborationInputs).run()
      db.drizzle
        .update(sessions)
        .set({
          queuePauseReason: 'The execution was stopped. Resume the queued message when ready.',
        })
        .run()
      expect(
        readLocalTelemetrySessionState(db.drizzle, queueSessionId).session?.queuePauseReason,
      ).toBe('execution_stopped')
      db.drizzle.update(sessions).set({ queuePauseReason: '__proto__' }).run()
      expect(
        readLocalTelemetrySessionState(db.drizzle, queueSessionId).session?.queuePauseReason,
      ).toBe('dynamic_error_redacted')

      db.drizzle
        .insert(roleDelegations)
        .values([
          {
            contextMode: 'clean_brief' as const,
            id: randomUUID(),
            sessionId: queueSessionId,
            rootUserMessageId: randomUUID(),
            parentRunId: firstRunId,
            nativeCallId: 'call-p1',
            turnSequenceOrdinal: 1,
            targetRoleId: 'role-p1',
            targetRoleSlug: 'reviewer',
            targetRoleDisplayName: 'Reviewer',
            targetRoleRevision: 1,
            targetAgentId: 'codex',
            capability: 'read_only',
            turnWriteAccess: 'read_only',
            rolePersistence: 'ephemeral_cold',
            goal: 'g',
            doneCriteria: 'd',
            brief: 'b',
            declineCode: 'prep_timeout',
            status: 'failed',
            createdAt: now,
            updatedAt: now,
          },
          {
            contextMode: 'clean_brief' as const,
            id: randomUUID(),
            sessionId: queueSessionId,
            rootUserMessageId: randomUUID(),
            parentRunId: firstRunId,
            nativeCallId: 'call-p2',
            turnSequenceOrdinal: 2,
            targetRoleId: 'role-p2',
            targetRoleSlug: 'auditor',
            targetRoleDisplayName: 'Auditor',
            targetRoleRevision: 1,
            targetAgentId: 'codex',
            capability: 'read_only',
            turnWriteAccess: 'read_only',
            rolePersistence: 'ephemeral_cold',
            goal: 'g',
            doneCriteria: 'd',
            brief: 'b',
            declineCode: 'handoff_failed',
            declineReason: 'Worktree missing',
            status: 'failed',
            createdAt: now,
            updatedAt: now,
          },
          {
            contextMode: 'clean_brief' as const,
            id: randomUUID(),
            sessionId: queueSessionId,
            rootUserMessageId: randomUUID(),
            parentRunId: firstRunId,
            nativeCallId: 'call-p3',
            turnSequenceOrdinal: 3,
            targetRoleId: 'role-p3',
            targetRoleSlug: 'resume-dispatch',
            targetRoleDisplayName: 'Resume Dispatch',
            targetRoleRevision: 1,
            targetAgentId: 'codex',
            capability: 'read_only',
            turnWriteAccess: 'read_only',
            rolePersistence: 'ephemeral_cold',
            goal: 'g',
            doneCriteria: 'd',
            brief: 'b',
            status: 'completed',
            resumeFailureReason: 'dispatch_not_started: worker exited early',
            resumeFailedAt: now,
            createdAt: now,
            updatedAt: now,
          },
          {
            contextMode: 'clean_brief' as const,
            id: randomUUID(),
            sessionId: queueSessionId,
            rootUserMessageId: randomUUID(),
            parentRunId: firstRunId,
            nativeCallId: 'call-p4',
            turnSequenceOrdinal: 4,
            targetRoleId: 'role-p4',
            targetRoleSlug: 'resume-record',
            targetRoleDisplayName: 'Resume Record',
            targetRoleRevision: 1,
            targetAgentId: 'codex',
            capability: 'write',
            turnWriteAccess: 'write',
            rolePersistence: 'persistent',
            goal: 'g',
            doneCriteria: 'd',
            brief: 'b',
            status: 'failed',
            resumeFailureReason: 'Delegated changes could not be recorded safely: dirty tree',
            resumeFailedAt: now,
            createdAt: now,
            updatedAt: now,
          },
          {
            contextMode: 'clean_brief' as const,
            id: randomUUID(),
            sessionId: queueSessionId,
            rootUserMessageId: randomUUID(),
            parentRunId: firstRunId,
            nativeCallId: 'call-p5',
            turnSequenceOrdinal: 5,
            targetRoleId: 'role-p5',
            targetRoleSlug: 'resume-unknown',
            targetRoleDisplayName: 'Resume Unknown',
            targetRoleRevision: 1,
            targetAgentId: 'codex',
            capability: 'read_only',
            turnWriteAccess: 'read_only',
            rolePersistence: 'ephemeral_cold',
            goal: 'g',
            doneCriteria: 'd',
            brief: 'b',
            status: 'failed',
            resumeFailureReason: 'unrecognized dynamic failure prose',
            resumeFailedAt: now,
            createdAt: now,
            updatedAt: now,
          },
        ])
        .run()
      const decodedDelegations = readLocalTelemetrySessionState(
        db.drizzle,
        queueSessionId,
      ).recentDelegations
      expect(
        decodedDelegations
          .filter((d) => d.declineReason !== null)
          .map((d) => d.declineReason)
          .toSorted((left, right) => (left ?? '').localeCompare(right ?? '')),
      ).toEqual(['handoff_failed', 'prep_timeout'])
      expect(
        decodedDelegations.find((d) => d.targetRoleSlug === 'resume-dispatch')?.resumeFailureReason,
      ).toBe('dispatch_not_started')
      expect(
        decodedDelegations.find((d) => d.targetRoleSlug === 'resume-record')?.resumeFailureReason,
      ).toBe('workspace_record_failed')
      expect(
        decodedDelegations.find((d) => d.targetRoleSlug === 'resume-unknown')?.resumeFailureReason,
      ).toBe('dynamic_error_redacted')

      const pendingPlan = db.drizzle.all<{ detail: string }>(sql`
        EXPLAIN QUERY PLAN
        SELECT ${collaborationInputs.queueState} AS queueState,
               ${collaborationInputs.metadataJson} AS metadataJson
        FROM ${collaborationInputs} INDEXED BY collaboration_inputs_pending_session
        WHERE ${collaborationInputs.sessionId} = ${queueSessionId}
          AND ${collaborationInputs.state} IN ('accepted', 'blocked')
        LIMIT 1
      `)
      expect(pendingPlan.map((row) => row.detail).join('\n')).toContain(
        'collaboration_inputs_pending_session',
      )
    } finally {
      db.close()
    }
  })

  it('retains older unsettled runs outside recentRuns and projects nativeBindings without leaking prose or nativeSessionId', async () => {
    const db = await PactDatabase.open({
      filePath: ':memory:',
      migrationsFolder,
    })

    try {
      const baseTime = Date.parse('2026-12-14T06:30:00.000Z')
      const projectId = randomUUID()
      const sessionId = randomUUID()
      const secretMarker = 'SECRET_NATIVE_SESSION_OR_RECOVERY_PROSE_987654'

      db.drizzle
        .insert(projects)
        .values({
          id: projectId,
          name: 'Telemetry Project',
          directoryPath: '/tmp/telemetry-project',
          kind: 'git',
          createdAt: new Date(baseTime).toISOString(),
        })
        .run()

      db.drizzle
        .insert(sessions)
        .values({
          id: sessionId,
          projectId,
          title: 'Long Session',
          status: 'idle',
          settingsRevision: 1,
          createdAt: new Date(baseTime).toISOString(),
          updatedAt: new Date(baseTime).toISOString(),
        })
        .run()

      const historicalUnknownId = randomUUID()
      db.drizzle
        .insert(agentRuns)
        .values({
          contextMode: 'incremental_handoff' as const,
          id: historicalUnknownId,
          sessionId,
          userMessageId: randomUUID(),
          agentId: 'claude',
          roleId: 'lead',
          rolePersistence: 'persistent',
          turnWriteAccess: 'write',
          status: 'interrupted',
          attemptCount: 1,
          settingsRevision: 1,
          dispatchPhase: 'accepted',
          nativeOutcome: null,
          nativeEffectsState: 'unknown',
          nativeEffectsReason: 'pact_restarted',
          bindingGeneration: 2,
          controlDisposition: 'retained',
          createdAt: new Date(baseTime).toISOString(),
          updatedAt: new Date(baseTime + 1_000).toISOString(),
        })
        .run()

      let latestSettledId = ''
      for (let i = 1; i <= LOCAL_TELEMETRY_MAX_RECENT_RUNS + 5; i += 1) {
        const runId = randomUUID()
        latestSettledId = runId
        const stamp = new Date(baseTime + i * 60_000).toISOString()
        db.drizzle
          .insert(agentRuns)
          .values({
            contextMode: 'incremental_handoff' as const,
            id: runId,
            sessionId,
            userMessageId: randomUUID(),
            agentId: 'claude',
            roleId: 'lead',
            rolePersistence: 'persistent',
            turnWriteAccess: 'write',
            status: 'completed',
            attemptCount: 1,
            settingsRevision: 1,
            dispatchPhase: 'ended',
            nativeOutcome: 'completed',
            nativeEffectsState: 'settled',
            nativeEffectsReason: 'native_observation_released',
            bindingGeneration: 2,
            controlDisposition: 'retained',
            createdAt: stamp,
            updatedAt: stamp,
          })
          .run()
      }

      db.drizzle
        .insert(nativeAgentContexts)
        .values({
          sessionId,
          roleId: 'lead',
          agentId: 'claude',
          nativeSessionId: `native-secret-${secretMarker}`,
          bindingGeneration: 2,
          continuationState: 'ready',
          state: 'active',
          recoveryReason: `Private recovery reason ${secretMarker}`,
          recoveryFailureMessage: `Private failure detail ${secretMarker}`,
          lastRunId: latestSettledId,
          rebuildMessageCount: 24,
          updatedAt: new Date(baseTime + 30 * 60_000).toISOString(),
        })
        .run()

      const snapshot = readLocalTelemetrySessionState(db.drizzle, sessionId)
      expect(snapshot.recentRuns).toHaveLength(LOCAL_TELEMETRY_MAX_RECENT_RUNS)
      expect(snapshot.recentRuns.some((run) => run.id === historicalUnknownId)).toBe(false)
      expect(snapshot.unsettledRuns).toEqual([
        expect.objectContaining({
          id: historicalUnknownId,
          rolePersistence: 'persistent',
          bindingGeneration: 2,
          controlDisposition: 'retained',
          nativeEffectsState: 'unknown',
          nativeEffectsReason: 'pact_restarted',
        }),
      ])
      expect(snapshot.nativeBindings).toEqual([
        expect.objectContaining({
          roleId: 'lead',
          agentId: 'claude',
          hasNativeSession: true,
          bindingGeneration: 2,
          state: 'active',
          continuationState: 'ready',
          lastRunId: latestSettledId,
          rebuildMessageCount: 24,
        }),
      ])

      const serialized = JSON.stringify(snapshot)
      expect(serialized).not.toContain(secretMarker)

      const unsettledPlan = db.drizzle.all<{ detail: string }>(sql`
        EXPLAIN QUERY PLAN
        SELECT id FROM ${agentRuns} INDEXED BY agent_runs_native_quit_unsettled_idx
        WHERE ${agentRuns.sessionId} = ${sessionId}
          AND ${agentRuns.forkSourceRunId} IS NULL
          AND ((${agentRuns.status} IN ('starting', 'running', 'recovering') AND ${agentRuns.controlDisposition} <> 'abandoned')
            OR ${agentRuns.nativeEffectsState} IN ('pending', 'unknown')
            OR (${agentRuns.dispatchPhase} IN ('possibly_sent', 'accepted', 'ended') AND ${agentRuns.nativeOutcome} IS NULL))
        LIMIT ${LOCAL_TELEMETRY_MAX_RECENT_RUNS}
      `)
      const unsettledPlanText = unsettledPlan.map((row) => row.detail).join('\n')
      expect(unsettledPlanText).toContain('agent_runs_native_quit_unsettled_idx')
      expect(unsettledPlanText).not.toMatch(/\bSCAN agent_runs\b/u)
      expect(unsettledPlanText).not.toContain('TEMP B-TREE')
    } finally {
      db.close()
    }
  })

  it('bounds recentFailedActivities to <=24 descending by sequence using agent_run_activities_run_status_idx without leaking prose, and passes through loopBreaker', async () => {
    const db = await PactDatabase.open({
      filePath: ':memory:',
      migrationsFolder,
    })

    try {
      const baseTime = Date.parse('2026-12-14T08:00:00.000Z')
      const projectId = randomUUID()
      const sessionId = randomUUID()
      const runId = randomUUID()
      const secretMarker = 'SECRET_ACTIVITY_TITLE_OR_DETAIL_xyz987'

      db.drizzle
        .insert(projects)
        .values({
          id: projectId,
          name: 'Activity Telemetry Project',
          directoryPath: '/tmp/activity-telemetry',
          kind: 'git',
          createdAt: new Date(baseTime).toISOString(),
        })
        .run()

      db.drizzle
        .insert(sessions)
        .values({
          id: sessionId,
          projectId,
          title: 'Activity Session',
          status: 'idle',
          settingsRevision: 1,
          createdAt: new Date(baseTime).toISOString(),
          updatedAt: new Date(baseTime).toISOString(),
        })
        .run()

      db.drizzle
        .insert(agentRuns)
        .values({
          contextMode: 'incremental_handoff' as const,
          id: runId,
          sessionId,
          userMessageId: randomUUID(),
          agentId: 'codex',
          roleId: 'lead',
          status: 'completed',
          attemptCount: 1,
          settingsRevision: 1,
          dispatchPhase: 'ended',
          nativeEffectsState: 'settled',
          createdAt: new Date(baseTime).toISOString(),
          updatedAt: new Date(baseTime + 10_000).toISOString(),
        })
        .run()

      const rowsToInsert: Array<typeof agentRunActivities.$inferInsert> = []
      for (let seq = 1; seq <= 70; seq += 1) {
        const status = seq % 3 === 0 ? 'completed' : seq % 2 === 0 ? 'failed' : 'interrupted'
        const stamp = new Date(baseTime + seq * 1_000).toISOString()
        rowsToInsert.push({
          id: randomUUID(),
          sessionId,
          runId,
          agentId: 'codex',
          nativeId: `native-call-${seq}-${secretMarker}`,
          kind: 'tool',
          toolName: seq === 70 ? 'Bash --secret token' : 'bash',
          title: `Failed step ${seq} ${secretMarker}`,
          detail: `Detailed stderr ${secretMarker}`,
          detailRevision: 1,
          status,
          segmentOrdinal: 0,
          sequence: seq,
          createdAt: stamp,
          updatedAt: stamp,
        })
      }
      db.drizzle.insert(agentRunActivities).values(rowsToInsert).run()

      const loopBreaker = {
        status: 'warning' as const,
        autoPauseEnabled: false,
        reason: 'repeat_error' as const,
        toolName: 'bash',
        roleSlug: 'aide',
        repeatCount: 3,
        updatedAt: new Date(baseTime + 70_000).toISOString(),
        lastAlert: null,
      }
      const snapshot = readLocalTelemetrySessionState(db.drizzle, sessionId, { loopBreaker })
      expect(snapshot.recentFailedActivities).toHaveLength(24)
      expect(
        snapshot.recentFailedActivities.every(
          (a) => a.status === 'failed' || a.status === 'interrupted',
        ),
      ).toBe(true)
      expect(snapshot.recentFailedActivities[0]?.sequence).toBe(70)
      expect(snapshot.recentFailedActivities[0]?.toolName).toBe('redacted_tool')
      expect(snapshot.recentFailedActivities[1]?.toolName).toBe('bash')
      for (let i = 1; i < snapshot.recentFailedActivities.length; i += 1) {
        expect(snapshot.recentFailedActivities[i - 1]!.sequence).toBeGreaterThan(
          snapshot.recentFailedActivities[i]!.sequence,
        )
      }
      for (const act of snapshot.recentFailedActivities) {
        expect('title' in act).toBe(false)
        expect('detail' in act).toBe(false)
        expect('nativeId' in act).toBe(false)
      }
      expect(snapshot.loopBreaker).toEqual(loopBreaker)
      expect(JSON.stringify(snapshot)).not.toContain(secretMarker)

      const activityPlan = db.drizzle.all<{ detail: string }>(sql`
        EXPLAIN QUERY PLAN
        SELECT id, sequence FROM ${agentRunActivities}
        WHERE ${agentRunActivities.runId} = ${runId}
          AND ${agentRunActivities.status} = 'failed'
        ORDER BY rowid DESC
        LIMIT 24
      `)
      const activityPlanText = activityPlan.map((row) => row.detail).join('\n')
      expect(activityPlanText).toContain('agent_run_activities_run_status_idx')
      expect(activityPlanText).not.toContain('TEMP B-TREE')
    } finally {
      db.close()
    }
  })
})
