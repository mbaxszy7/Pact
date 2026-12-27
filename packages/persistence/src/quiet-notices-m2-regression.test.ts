import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

import { defaultBuiltInAdvisorRole, LEAD_ROLE_ID } from '@pact/contracts'

import { nativeSessionIssueMetadata } from './native-presence-metadata.js'
import { PactDatabase } from './pact-database.js'
import { agentRuns, nativeAgentContexts } from './schema/index.js'
import {
  projectSessionIssues,
  type SessionIssueContext,
  type SessionIssueRun,
} from './session-issues.js'

const migrationsFolder = resolve(import.meta.dirname, '../drizzle')

describe('M2 Quiet Notices persistence & projection regression guards', () => {
  it('enforces same-ms tie-break, read_only unack non-shadowing, context_limit exclusion, and live rebuilding checking phase', () => {
    const sessionId = randomUUID()
    const sameTs = '2026-12-26T10:00:00.000Z'
    const baseContext: SessionIssueContext = {
      agentId: 'codex',
      roleId: LEAD_ROLE_ID,
      roleDisplayName: 'Lead',
      nativeSessionId: 'native-codex-1',
      bindingGeneration: 2,
      state: 'active',
      continuationState: 'ready',
    }

    // 1. Same-millisecond runs: strict > tie-break keeps the first (ordered-newest) run rather than overwriting with an older tie.
    const newerRunId = randomUUID()
    const olderTieRunId = randomUUID()
    const newerRun: SessionIssueRun = {
      id: newerRunId,
      agentId: 'codex',
      roleId: LEAD_ROLE_ID,
      rolePersistence: 'persistent',
      turnWriteAccess: 'write',
      status: 'completed',
      dispatchPhase: 'ended',
      nativeOutcome: 'completed',
      nativeEffectsState: 'settled',
      bindingGeneration: 2,
      createdAt: sameTs,
    }
    const olderTieRun: SessionIssueRun = {
      id: olderTieRunId,
      agentId: 'codex',
      roleId: LEAD_ROLE_ID,
      rolePersistence: 'persistent',
      turnWriteAccess: 'write',
      status: 'failed',
      dispatchPhase: 'ended',
      nativeOutcome: 'failed',
      nativeEffectsState: 'unknown',
      nativeEffectsReason: 'pact_restarted',
      failureKind: 'transient_transport',
      bindingGeneration: 2,
      createdAt: sameTs,
    }
    const tieProjection = projectSessionIssues(
      sessionId,
      [baseContext],
      [newerRun, olderTieRun],
      [],
      [],
      [],
    )
    expect(tieProjection.agents).toEqual([])

    // 2. context_limit NEVER emits interrupted_unconfirmed or interrupted_network, even with recovery_required or unknown effects.
    const contextLimitRun: SessionIssueRun = {
      ...olderTieRun,
      id: randomUUID(),
      failureKind: 'context_limit',
      failureMessage: 'Context window limit reached.',
    }
    const contextLimitProjection = projectSessionIssues(
      sessionId,
      [
        {
          ...baseContext,
          continuationState: 'recovery_required',
          recoveryFailureKind: 'context_limit',
        },
      ],
      [contextLimitRun],
      [],
      [],
      [],
    )
    expect(contextLimitProjection.agents).toEqual([])

    // 3. interrupted_unconfirmed requires write-capable + unsuperseded generation + warn tone;
    //    read_only run with pact_restarted unknown effects stays quiet above Composer.
    const writeUnconfirmed = projectSessionIssues(
      sessionId,
      [baseContext],
      [olderTieRun],
      [],
      [],
      [],
    )
    expect(writeUnconfirmed.agents).toHaveLength(1)
    expect(writeUnconfirmed.agents[0]).toMatchObject({
      phase: 'notice',
      noticeTone: 'warn',
      titleKey: 'conversation.notice.interrupted_unconfirmed',
    })

    const readOnlyUnconfirmed = projectSessionIssues(
      sessionId,
      [baseContext],
      [
        {
          ...olderTieRun,
          id: randomUUID(),
          turnWriteAccess: 'read_only',
          roleCapability: 'read_only',
        },
      ],
      [],
      [],
      [],
    )
    expect(readOnlyUnconfirmed.agents).toEqual([])

    const supersededWriteUnconfirmed = projectSessionIssues(
      sessionId,
      [baseContext],
      [{ ...olderTieRun, id: randomUUID(), bindingGeneration: 1 }],
      [],
      [],
      [],
    )
    expect(supersededWriteUnconfirmed.agents).toEqual([])

    // 4. Live rebuilding / pending rebuild operation emits non-dismissible phase: 'checking' with session_recovering titleKey,
    //    whereas a crashed rebuild persisted as stage='unconfirmed' emits non-busy phase: 'notice' (never perpetual checking).
    const rebuildingProjection = projectSessionIssues(
      sessionId,
      [{ ...baseContext, continuationState: 'rebuilding' }],
      [],
      [],
      [],
      [
        {
          roleId: LEAD_ROLE_ID,
          agentId: 'codex',
          operation: {
            id: randomUUID(),
            stage: 'seeding',
            checkAction: 'rebuild',
          },
        },
      ],
    )
    expect(rebuildingProjection.agents).toHaveLength(1)
    expect(rebuildingProjection.agents[0]).toMatchObject({
      phase: 'checking',
      titleKey: 'conversation.issue.session_recovering.title',
      titleParams: { agent: 'Codex' },
    })

    const unconfirmedRebuildProjection = projectSessionIssues(
      sessionId,
      [{ ...baseContext, continuationState: 'recovery_required' }],
      [],
      [],
      [],
      [
        {
          roleId: LEAD_ROLE_ID,
          agentId: 'codex',
          operation: {
            id: randomUUID(),
            stage: 'unconfirmed',
            checkAction: 'rebuild',
          },
        },
      ],
    )
    expect(unconfirmedRebuildProjection.agents).toHaveLength(1)
    expect(unconfirmedRebuildProjection.agents[0]).toMatchObject({
      phase: 'notice',
      titleKey: 'conversation.notice.session_needs_attention',
    })
  })

  it('keeps nativeSessionIssueMetadata, unacknowledgedNativeRun, and unsupersededWriteIssueRun in parity (read_only vs write SQL guards + bound write retained across read_only successor)', async () => {
    const db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
    const projectId = randomUUID()
    const unboundSessionId = randomUUID()
    const boundSessionId = randomUUID()
    const t0 = '2026-12-26T10:00:00.000Z'
    const t1 = '2026-12-26T10:01:00.000Z'
    const t2 = '2026-12-26T10:02:00.000Z'
    try {
      db.projectCatalogRepository.add({
        id: projectId,
        name: 'Parity Project',
        directoryPath: '/tmp/parity-project',
        kind: 'directory',
        createdAt: t0,
      })
      for (const sid of [unboundSessionId, boundSessionId]) {
        db.sessionRepository.create(
          { id: sid, projectId, title: `Parity ${sid.slice(0, 4)}`, createdAt: t0 },
          {
            lead: { agentId: 'codex', model: null, effort: null },
            roles: [defaultBuiltInAdvisorRole('claude')],
          },
        )
      }

      // Case A (unbound context): read_only possibly_sent/null-outcome run must be skipped by SQL
      // turnWriteAccess='write' guard, whereas an identical write control run MUST be returned.
      db.drizzle
        .insert(nativeAgentContexts)
        .values({
          sessionId: unboundSessionId,
          roleId: LEAD_ROLE_ID,
          agentId: 'codex',
          nativeSessionId: null,
          bindingGeneration: 1,
          state: 'active',
          continuationState: 'ready',
          updatedAt: t1,
        })
        .run()

      const readOnlyUnackId = randomUUID()
      const newerAuthFailId = randomUUID()
      db.drizzle
        .insert(agentRuns)
        .values([
          {
            id: readOnlyUnackId,
            sessionId: unboundSessionId,
            userMessageId: randomUUID(),
            agentId: 'codex',
            roleId: LEAD_ROLE_ID,
            rolePersistence: 'persistent',
            roleCapability: 'read_only',
            turnWriteAccess: 'read_only',
            contextMode: 'incremental_handoff',
            status: 'interrupted',
            attemptCount: 1,
            settingsRevision: 1,
            bindingGeneration: 1,
            dispatchPhase: 'possibly_sent',
            nativeOutcome: null,
            nativeEffectsState: 'unknown',
            nativeEffectsReason: 'pact_restarted',
            createdAt: t0,
            updatedAt: t0,
          },
          {
            id: newerAuthFailId,
            sessionId: unboundSessionId,
            userMessageId: randomUUID(),
            agentId: 'codex',
            roleId: LEAD_ROLE_ID,
            rolePersistence: 'persistent',
            roleCapability: 'write',
            turnWriteAccess: 'write',
            contextMode: 'incremental_handoff',
            status: 'failed',
            attemptCount: 1,
            settingsRevision: 1,
            bindingGeneration: 1,
            dispatchPhase: 'not_sent',
            nativeOutcome: null,
            nativeEffectsState: 'not_dispatched',
            failureKind: 'authentication_required',
            failureMessage: 'Please sign in again.',
            createdAt: t1,
            updatedAt: t1,
          },
        ])
        .run()

      expect(
        db.conversationRepository.unacknowledgedNativeRun(unboundSessionId, 'codex', LEAD_ROLE_ID),
      ).toBeUndefined()
      expect(
        db.conversationRepository.unsupersededWriteIssueRun(
          unboundSessionId,
          'codex',
          LEAD_ROLE_ID,
        ),
      ).toBeUndefined()
      const presenceUnbound = nativeSessionIssueMetadata(db.drizzle, unboundSessionId)
      expect(presenceUnbound.issues.agents).toHaveLength(1)
      expect(presenceUnbound.issues.agents[0]).toMatchObject({
        runId: newerAuthFailId,
        titleKey: 'conversation.notice.auth_expired',
      })

      // Write control on the exact same unbound shape: MUST be detected by both SQL queries.
      const writeUnackControlId = randomUUID()
      db.drizzle
        .insert(agentRuns)
        .values({
          id: writeUnackControlId,
          sessionId: unboundSessionId,
          userMessageId: randomUUID(),
          agentId: 'codex',
          roleId: LEAD_ROLE_ID,
          rolePersistence: 'persistent',
          roleCapability: 'write',
          turnWriteAccess: 'write',
          contextMode: 'incremental_handoff',
          status: 'interrupted',
          attemptCount: 1,
          settingsRevision: 1,
          bindingGeneration: 1,
          dispatchPhase: 'possibly_sent',
          nativeOutcome: null,
          nativeEffectsState: 'unknown',
          nativeEffectsReason: 'pact_restarted',
          createdAt: t2,
          updatedAt: t2,
        })
        .run()
      expect(
        db.conversationRepository.unacknowledgedNativeRun(unboundSessionId, 'codex', LEAD_ROLE_ID)
          ?.id,
      ).toBe(writeUnackControlId)
      expect(
        db.conversationRepository.unsupersededWriteIssueRun(unboundSessionId, 'codex', LEAD_ROLE_ID)
          ?.id,
      ).toBe(writeUnackControlId)

      // Case B (bound context + read_only successor on same generation): unsuperseded write risk stays visible
      // in both unsupersededWriteIssueRun and nativeSessionIssueMetadata while unacknowledgedNativeRun stays undefined.
      const boundWriteId = randomUUID()
      const boundReadOnlyId = randomUUID()
      db.drizzle
        .insert(nativeAgentContexts)
        .values({
          sessionId: boundSessionId,
          roleId: LEAD_ROLE_ID,
          agentId: 'codex',
          nativeSessionId: 'native-bound-1',
          lastRunId: boundReadOnlyId,
          bindingGeneration: 1,
          state: 'active',
          continuationState: 'ready',
          updatedAt: t1,
        })
        .run()
      db.drizzle
        .insert(agentRuns)
        .values([
          {
            id: boundWriteId,
            sessionId: boundSessionId,
            userMessageId: randomUUID(),
            agentId: 'codex',
            roleId: LEAD_ROLE_ID,
            rolePersistence: 'persistent',
            roleCapability: 'write',
            turnWriteAccess: 'write',
            contextMode: 'incremental_handoff',
            status: 'interrupted',
            attemptCount: 1,
            settingsRevision: 1,
            bindingGeneration: 1,
            nativeSessionId: 'native-bound-1',
            dispatchPhase: 'accepted',
            nativeOutcome: null,
            nativeEffectsState: 'unknown',
            nativeEffectsReason: 'pact_restarted',
            createdAt: t0,
            updatedAt: t0,
          },
          {
            id: boundReadOnlyId,
            sessionId: boundSessionId,
            userMessageId: randomUUID(),
            agentId: 'codex',
            roleId: LEAD_ROLE_ID,
            rolePersistence: 'persistent',
            roleCapability: 'write',
            turnWriteAccess: 'read_only',
            contextMode: 'incremental_handoff',
            status: 'completed',
            attemptCount: 1,
            settingsRevision: 1,
            bindingGeneration: 1,
            nativeSessionId: 'native-bound-1',
            dispatchPhase: 'ended',
            nativeOutcome: 'completed',
            nativeEffectsState: 'settled',
            createdAt: t1,
            updatedAt: t1,
          },
        ])
        .run()

      expect(
        db.conversationRepository.unacknowledgedNativeRun(boundSessionId, 'codex', LEAD_ROLE_ID),
      ).toBeUndefined()
      expect(
        db.conversationRepository.unsupersededWriteIssueRun(boundSessionId, 'codex', LEAD_ROLE_ID)
          ?.id,
      ).toBe(boundWriteId)
      const presenceBound = nativeSessionIssueMetadata(db.drizzle, boundSessionId)
      expect(presenceBound.issues.agents).toHaveLength(1)
      expect(presenceBound.issues.agents[0]).toMatchObject({
        runId: boundWriteId,
        noticeTone: 'warn',
        titleKey: 'conversation.notice.interrupted_unconfirmed',
      })

      // Active/pending background successor MUST take precedence over historical unconfirmed write
      // so stoppable background work is never shadowed, then fall back to the historical write if settled as read_only.
      const pendingBgRun: SessionIssueRun = {
        id: randomUUID(),
        agentId: 'codex',
        roleId: LEAD_ROLE_ID,
        rolePersistence: 'persistent',
        roleCapability: 'write',
        turnWriteAccess: 'read_only',
        status: 'completed',
        dispatchPhase: 'ended',
        nativeOutcome: 'completed',
        nativeEffectsState: 'pending',
        bindingGeneration: 1,
        nativeSessionId: 'native-bound-1',
        createdAt: t2,
      }
      const histWriteRun: SessionIssueRun = {
        id: boundWriteId,
        agentId: 'codex',
        roleId: LEAD_ROLE_ID,
        rolePersistence: 'persistent',
        roleCapability: 'write',
        turnWriteAccess: 'write',
        status: 'interrupted',
        dispatchPhase: 'accepted',
        nativeOutcome: undefined,
        nativeEffectsState: 'unknown',
        nativeEffectsReason: 'pact_restarted',
        bindingGeneration: 1,
        nativeSessionId: 'native-bound-1',
        createdAt: t0,
      }
      const boundCtx: SessionIssueContext = {
        agentId: 'codex',
        roleId: LEAD_ROLE_ID,
        roleDisplayName: 'Lead',
        nativeSessionId: 'native-bound-1',
        lastRunId: pendingBgRun.id,
        bindingGeneration: 1,
        state: 'active',
        continuationState: 'ready',
      }
      const pendingProjection = projectSessionIssues(
        boundSessionId,
        [boundCtx],
        [histWriteRun, pendingBgRun],
        [pendingBgRun],
        [],
        [],
      )
      expect(pendingProjection.agents).toHaveLength(1)
      expect(pendingProjection.agents[0]).toMatchObject({
        runId: pendingBgRun.id,
        phase: 'background_check',
      })
    } finally {
      db.close()
    }
  })
})
