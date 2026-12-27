import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { defaultBuiltInAdvisorRole, LEAD_ROLE_ID } from '@pact/contracts'

import {
  hasCompletedRunOutput,
  hasCompleteOutputForSessionIssue,
} from './conversation-output-snapshots.js'
import { PactDatabase } from './index.js'
import {
  agentRuns,
  conversationMessages,
  nativeAgentContexts,
  roleDelegations,
} from './schema/index.js'
import { projectSessionIssues } from './session-issues.js'

const migrationsFolder = resolve(import.meta.dirname, '../drizzle')

describe('empty_completed_reply notice & delegating Lead exemption', () => {
  const dirs: string[] = []
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  async function openDb() {
    const dir = await mkdtemp(join(tmpdir(), 'pact-empty-reply-test-'))
    dirs.push(dir)
    const db = await PactDatabase.open({ filePath: join(dir, 'pact.db'), migrationsFolder })
    const projectId = randomUUID()
    const sessionId = randomUUID()
    const createdAt = '2026-12-23T08:25:00.000Z'
    db.projectCatalogRepository.add({
      id: projectId,
      name: 'Empty Reply Test',
      directoryPath: dir,
      kind: 'directory',
      createdAt,
    })
    db.sessionRepository.create(
      { id: sessionId, projectId, title: 'Empty reply', createdAt },
      {
        lead: { agentId: 'agy', model: 'gemini-4-carbon', effort: 'high' },
        roles: [defaultBuiltInAdvisorRole('agy')],
      },
    )
    return { db, sessionId, createdAt }
  }

  it('projects empty_completed_reply for a cleanly completed 0-text run, keeps interrupted_network for failed/unhealthy/failed-rebuild runs', () => {
    const sessionId = randomUUID()
    const runId = randomUUID()
    const baseRun = {
      id: runId,
      sessionId,
      userMessageId: randomUUID(),
      agentId: 'agy' as const,
      roleId: LEAD_ROLE_ID,
      roleSlug: LEAD_ROLE_ID,
      roleDisplayName: 'Lead',
      contextMode: 'incremental_handoff' as const,
      status: 'completed' as const,
      attemptCount: 1,
      settingsRevision: 1,
      bindingGeneration: 1,
      model: 'gemini-4-carbon',
      effort: 'high',
      nativeSessionId: 'native-1',
      nativeTurnId: 'turn-1',
      nativeOutcome: 'completed' as const,
      nativeEffectsState: 'settled' as const,
      dispatchPhase: 'ended' as const,
      createdAt: '2026-12-23T08:25:00.000Z',
      updatedAt: '2026-12-23T08:26:51.000Z',
    }
    const baseContext = {
      sessionId,
      agentId: 'agy' as const,
      roleId: LEAD_ROLE_ID,
      roleSlug: LEAD_ROLE_ID,
      roleDisplayName: 'Lead',
      nativeSessionId: 'native-1',
      bindingGeneration: 1,
      state: 'active' as const,
      continuationState: 'ready' as const,
      lastRunId: runId,
      updatedAt: '2026-12-23T08:26:51.000Z',
    }

    // 1. Cleanly completed 0-text run -> quiet above Composer (empty_completed_reply removed; rendered in transcript HistoricalRunOutcomeLine)
    const emptyProjection = projectSessionIssues(
      sessionId,
      [baseContext],
      [baseRun],
      [baseRun],
      [runId],
      [],
    )
    expect(emptyProjection.agents).toEqual([])

    // 2. Failed run with settled effects -> quiet above Composer (rendered in transcript HistoricalRunOutcomeLine);
    //    failed run with unknown/unconfirmed write effects -> surfaces interrupted_unconfirmed warn notice.
    const failedSettledProjection = projectSessionIssues(
      sessionId,
      [baseContext],
      [{ ...baseRun, status: 'failed', failureKind: 'transient_transport' }],
      [{ ...baseRun, status: 'failed', failureKind: 'transient_transport' }],
      [runId],
      [],
    )
    expect(failedSettledProjection.agents).toEqual([])
    const failedUnconfirmedProjection = projectSessionIssues(
      sessionId,
      [baseContext],
      [
        {
          ...baseRun,
          status: 'failed',
          failureKind: 'transient_transport',
          nativeEffectsState: 'unknown',
          nativeEffectsReason: 'pact_restarted',
        },
      ],
      [],
      [],
      [],
    )
    expect(failedUnconfirmedProjection.agents[0]?.titleKey).toBe(
      'conversation.notice.interrupted_unconfirmed',
    )

    // 3. Uncertain effects -> background_unknown_incomplete (NOT empty_completed_reply)
    const uncertainProjection = projectSessionIssues(
      sessionId,
      [baseContext],
      [{ ...baseRun, nativeEffectsState: 'unknown' }],
      [{ ...baseRun, nativeEffectsState: 'unknown' }],
      [runId],
      [],
    )
    expect(uncertainProjection.agents[0]?.titleKey).toBe(
      'conversation.issue.background_unknown_incomplete.title',
    )

    // 4. Unhealthy context + failed rebuild operation with completed run -> NOT empty_completed_reply
    const failedRebuildProjection = projectSessionIssues(
      sessionId,
      [{ ...baseContext, recoveryReason: 'Rebuild failed before completing.' }],
      [baseRun],
      [baseRun],
      [runId],
      [
        {
          roleId: LEAD_ROLE_ID,
          agentId: 'agy',
          operation: {
            id: randomUUID(),
            stage: 'failed',
            checkAction: 'rebuild',
            failureReason: 'rebuild failed',
          },
        },
      ],
    )
    expect(failedRebuildProjection.agents[0]?.titleKey).not.toBe(
      'conversation.notice.empty_completed_reply',
    )
  })

  it('exempts zero-prose delegating Lead runs from hasCompleteOutputForSessionIssue while keeping hasCompletedRunOutput false', async () => {
    const { db, sessionId, createdAt } = await openDb()
    try {
      const userMsgId = randomUUID()
      const parentRunId = randomUUID()
      const synthRunId = randomUUID()
      db.drizzle
        .insert(agentRuns)
        .values([
          {
            id: parentRunId,
            sessionId,
            userMessageId: userMsgId,
            agentId: 'agy',
            roleId: LEAD_ROLE_ID,
            roleSlug: LEAD_ROLE_ID,
            roleDisplayName: 'Lead',
            contextMode: 'incremental_handoff',
            status: 'completed',
            attemptCount: 1,
            settingsRevision: 1,
            nativeOutcome: 'completed',
            nativeEffectsState: 'settled',
            dispatchPhase: 'ended',
            createdAt,
            updatedAt: createdAt,
          },
          {
            id: synthRunId,
            sessionId,
            userMessageId: userMsgId,
            agentId: 'agy',
            roleId: LEAD_ROLE_ID,
            roleSlug: LEAD_ROLE_ID,
            roleDisplayName: 'Lead',
            runPurpose: 'delegation_synthesis',
            contextMode: 'incremental_handoff',
            status: 'completed',
            attemptCount: 1,
            settingsRevision: 1,
            nativeOutcome: 'completed',
            nativeEffectsState: 'settled',
            dispatchPhase: 'ended',
            createdAt,
            updatedAt: createdAt,
          },
        ])
        .run()
      db.drizzle
        .insert(conversationMessages)
        .values({
          id: userMsgId,
          sessionId,
          runId: parentRunId,
          role: 'user',
          content: 'Delegate work',
          state: 'complete',
          sequence: 0,
          createdAt,
          updatedAt: createdAt,
        })
        .run()
      db.drizzle
        .insert(nativeAgentContexts)
        .values({
          sessionId,
          agentId: 'agy',
          roleId: LEAD_ROLE_ID,
          nativeSessionId: 'native-lead-1',
          bindingGeneration: 1,
          state: 'active',
          continuationState: 'ready',
          lastRunId: parentRunId,
          updatedAt: createdAt,
        })
        .run()
      const advisorRole = db.sessionRepository
        .find(sessionId)!
        .settings.roles.find((r) => r.slug === 'advisor')!
      db.drizzle
        .insert(roleDelegations)
        .values({
          id: randomUUID(),
          sessionId,
          parentRunId,
          rootUserMessageId: userMsgId,
          nativeCallId: 'call-1',
          targetRoleId: advisorRole.id,
          targetRoleSlug: advisorRole.slug,
          targetRoleDisplayName: advisorRole.displayName,
          targetRoleRevision: 1,
          targetAgentId: advisorRole.agentId,
          capability: advisorRole.capability,
          turnWriteAccess: 'read_only',
          rolePersistence: 'ephemeral_cold',
          contextMode: 'clean_brief',
          goal: 'Audit',
          doneCriteria: 'Done',
          turnSequenceOrdinal: 0,
          status: 'running',
          intentRevision: 0,
          resumeLeadRunId: synthRunId,
          createdAt,
          updatedAt: createdAt,
        })
        .run()

      // Delegating Lead turn (parent_run_id = parentRunId) has no false session-issue banner,
      // while hasCompletedRunOutput stays false for steer/handoff contracts.
      expect(hasCompletedRunOutput(db.drizzle, parentRunId)).toBe(false)
      expect(hasCompleteOutputForSessionIssue(db.drizzle, parentRunId)).toBe(true)

      // Auto-settlement synthesis run (resume_lead_run_id = synthRunId, NOT parent_run_id) with 0 text
      // is NOT exempted and still surfaces empty_completed_reply!
      expect(hasCompletedRunOutput(db.drizzle, synthRunId)).toBe(false)
      expect(hasCompleteOutputForSessionIssue(db.drizzle, synthRunId)).toBe(false)
    } finally {
      db.close()
    }
  })
})
