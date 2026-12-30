import Database from 'better-sqlite3'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  defaultBuiltInAdvisorRole,
  LEAD_ROLE_ID,
  type DefaultSessionSettings,
} from '@pact/contracts'

import { ConversationRepository } from './conversation-repository.js'
import {
  nativeSessionIssueMetadata,
  refreshNativeSessionMetadata,
} from './native-presence-metadata.js'
import { PactDatabase } from './pact-database.js'
import * as schema from './schema/index.js'
import {
  agentRuns,
  collaborationInputs,
  conversationMessages,
  conversationQueueOperations,
  nativeAgentContexts,
  nativeForkIntents,
  nativeRebuildOperations,
  sessionForkOperations,
  sessionWorktrees,
  sessions,
  workspaceArchiveOperations,
} from './schema/index.js'
import { WorkspaceArchiveConflictError } from './workspace-archive-repository.js'

const createdDirs: string[] = []

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

const migrationsFolder = resolve(import.meta.dirname, '../drizzle')

async function createFixture(extraRoles: DefaultSessionSettings['roles'] = []) {
  const dir = mkdtempSync(join(tmpdir(), 'pact-native-work-gates-'))
  createdDirs.push(dir)
  const db = await PactDatabase.open({ filePath: join(dir, 'pact.sqlite'), migrationsFolder })
  const now = new Date().toISOString()
  const projectId = randomUUID()
  const sessionId = randomUUID()
  db.projectCatalogRepository.add({
    id: projectId,
    name: 'Native Work Repo',
    directoryPath: dir,
    kind: 'git',
    createdAt: now,
  })
  const settings: DefaultSessionSettings = {
    lead: { agentId: 'claude', model: null, effort: null },
    roles: [defaultBuiltInAdvisorRole('codex'), ...extraRoles],
  }
  db.sessionRepository.create(
    { id: sessionId, projectId, title: 'Target Session', createdAt: now },
    settings,
  )
  return { db, dir, now, projectId, sessionId, settings }
}

describe('Stage 1 native-work four-tier exception gates', () => {
  it('unblocks Worktree, Fork, Checkout, Settings, and Issue strip for State X (ended + outcome + unknown, later = 0) while preserving raw unknown audit & strict binding gate', async () => {
    const f = await createFixture()
    try {
      const started = f.db.conversationRepository.beginRun({
        sessionId: f.sessionId,
        clientMessageId: randomUUID(),
        content: 'Foreground turn completed then stopped',
        expectedCommentsRevision: 0,
        commentIds: [],
        agentId: 'claude',
        settingsRevision: 1,
        model: null,
        effort: null,
      })
      f.db.conversationRepository.applyEvent(f.sessionId, started.run.id, {
        type: 'session.started',
        agentId: 'claude',
        nativeSessionId: 'claude-sid-96ca32cc',
      })
      f.db.conversationRepository.applyEvent(f.sessionId, started.run.id, {
        type: 'turn.started',
        agentId: 'claude',
        turnId: 'turn-1',
      })
      f.db.conversationRepository.applyEvent(f.sessionId, started.run.id, {
        type: 'text.completed',
        agentId: 'claude',
        turnId: 'turn-1',
        outputId: 'out-1',
        text: 'Completed foreground answer.',
      })
      f.db.conversationRepository.applyEvent(f.sessionId, started.run.id, {
        type: 'turn.completed',
        agentId: 'claude',
        turnId: 'turn-1',
        outcome: 'completed',
      })
      f.db.conversationRepository.recordNativeEffects(
        started.run.id,
        'unknown',
        'native_observation_released',
      )

      // Raw audit fact is preserved and automatic binding continuation remains strict.
      expect(f.db.conversationRepository.findRun(started.run.id)).toMatchObject({
        status: 'completed',
        dispatchPhase: 'ended',
        nativeOutcome: 'completed',
        nativeEffectsState: 'unknown',
      })
      expect(
        f.db.conversationRepository.bindingHasUnsettledWork(f.sessionId, 'claude', 1, LEAD_ROLE_ID),
      ).toBe(true)

      // User-initiated controls unblock immediately even with later = 0.
      expect(f.db.sessionWorktreeRepository.transitionScope(f.sessionId).availability).toBe(
        'promote_from_main',
      )
      expect(f.db.conversationRepository.sessionHasNativeWork(f.sessionId)).toBe(false)
      expect(f.db.conversationRepository.projectHasNativeWork(f.projectId)).toBe(false)
      expect(f.db.conversationRepository.listSessionIdsWithNativeWorkPage()).toEqual({
        sessionIds: [],
      })
      expect(f.db.sessionRepository.getLeadSwitchBlockReason(f.sessionId)).toBeNull()
      expect(nativeSessionIssueMetadata(f.db.drizzle, f.sessionId).issues.agents).toEqual([])
    } finally {
      f.db.close()
    }
  })

  it('protects Checkout/Worktree for unbound non-Lead State Y while allowing Main Lead Fork and unlocking via role retirement escape hatch (3e53b80a)', async () => {
    const customRoleId = randomUUID()
    const customWriter: DefaultSessionSettings['roles'][number] = {
      id: customRoleId,
      slug: 'worker',
      displayName: 'Worker',
      isBuiltin: false,
      specialty: 'Edits code',
      capability: 'write',
      writeScope: null,
      agentId: 'claude',
      model: null,
      effort: null,
      speed: 'native',
      instructions: 'Implement feature',
      position: 1,
    }
    const f = await createFixture([customWriter])
    try {
      const savedWorker = f.db.sessionRepository
        .find(f.sessionId)!
        .settings.roles.find((r) => r.slug === 'worker')!
      // Unbound persistent sub-role (NO native_agent_contexts row!) crashes in accepted + NULL outcome + unknown.
      const subRun = f.db.conversationRepository.beginRun({
        sessionId: f.sessionId,
        clientMessageId: randomUUID(),
        content: 'Delegated write turn',
        expectedCommentsRevision: 0,
        commentIds: [],
        agentId: 'claude',
        roleId: savedWorker.id,
        roleSlug: savedWorker.slug,
        roleDisplayName: savedWorker.displayName,
        roleCapability: 'write',
        rolePersistence: 'persistent',
        turnWriteAccess: 'write',
        settingsRevision: 1,
        model: null,
        effort: null,
      }).run
      f.db.drizzle
        .update(agentRuns)
        .set({
          status: 'interrupted',
          dispatchPhase: 'accepted',
          nativeOutcome: null,
          nativeEffectsState: 'unknown',
          nativeEffectsReason: 'pact_restarted',
        })
        .where(eq(agentRuns.id, subRun.id))
        .run()

      // Seed a legacy unconfirmed rebuild on the same sub-role too.
      const rebuildId = randomUUID()
      f.db.drizzle
        .insert(nativeRebuildOperations)
        .values({
          id: rebuildId,
          sessionId: f.sessionId,
          roleId: savedWorker.id,
          agentId: 'claude',
          oldGeneration: 1,
          abandon: true,
          stage: 'unconfirmed',
          nativeWorkState: 'unknown',
          createdAt: f.now,
          updatedAt: f.now,
        })
        .run()

      // State Y protects Worktree & Checkout, while Main Lead Fork remains available!
      expect(f.db.sessionWorktreeRepository.transitionScope(f.sessionId).availability).toBe(
        'blocked_active_work',
      )
      expect(f.db.conversationRepository.projectHasNativeWork(f.projectId)).toBe(true)
      expect(f.db.conversationRepository.listSessionIdsWithNativeWorkPage().sessionIds).toEqual([
        f.sessionId,
      ])
      expect(f.db.conversationRepository.sessionHasNativeWork(f.sessionId)).toBe(false)

      // Escape hatch: retire the sub-role in Session Settings even though no native_agent_contexts row exists.
      const current = f.db.sessionRepository.find(f.sessionId)!
      const saved = f.db.sessionRepository.saveSettings(
        f.sessionId,
        {
          ...current.settings,
          roles: current.settings.roles.filter((r) => r.id !== savedWorker.id),
        },
        current.settingsRevision,
      )
      expect(
        saved.session.settings.roles.some((r) => r.id === savedWorker.id && !r.retiredAt),
      ).toBe(false)

      // Unbound sub-role run is abandoned (raw unknown preserved!), rebuild superseded, and gates unlock!
      expect(f.db.conversationRepository.findRun(subRun.id)).toMatchObject({
        controlDisposition: 'abandoned',
        nativeEffectsState: 'unknown',
      })
      expect(
        f.db.drizzle
          .select({ stage: nativeRebuildOperations.stage })
          .from(nativeRebuildOperations)
          .where(eq(nativeRebuildOperations.id, rebuildId))
          .get()?.stage,
      ).toBe('superseded')
      expect(f.db.sessionWorktreeRepository.transitionScope(f.sessionId).availability).toBe(
        'promote_from_main',
      )
      expect(f.db.conversationRepository.projectHasNativeWork(f.projectId)).toBe(false)
      expect(f.db.conversationRepository.listSessionIdsWithNativeWorkPage()).toEqual({
        sessionIds: [],
      })
    } finally {
      f.db.close()
    }
  })

  it('ignores terminal ephemeral_cold read_only unknown runs across all workspace gates (0ba834b1)', async () => {
    const f = await createFixture()
    try {
      const advisorRole = f.settings.roles[0]!
      const coldRun = f.db.conversationRepository.beginRun({
        sessionId: f.sessionId,
        clientMessageId: randomUUID(),
        content: 'Cold read-only advisor',
        expectedCommentsRevision: 0,
        commentIds: [],
        agentId: 'codex',
        roleId: advisorRole.id,
        roleSlug: advisorRole.slug,
        roleDisplayName: advisorRole.displayName,
        roleCapability: 'read_only',
        rolePersistence: 'ephemeral_cold',
        turnWriteAccess: 'read_only',
        settingsRevision: 1,
        model: null,
        effort: null,
      }).run
      f.db.drizzle
        .update(agentRuns)
        .set({
          status: 'failed',
          dispatchPhase: 'accepted',
          nativeOutcome: null,
          nativeEffectsState: 'unknown',
          nativeEffectsReason: 'pact_restarted',
        })
        .where(eq(agentRuns.id, coldRun.id))
        .run()

      expect(f.db.sessionWorktreeRepository.transitionScope(f.sessionId).availability).toBe(
        'promote_from_main',
      )
      expect(f.db.conversationRepository.sessionHasNativeWork(f.sessionId)).toBe(false)
      expect(f.db.conversationRepository.projectHasNativeWork(f.projectId)).toBe(false)
      expect(f.db.conversationRepository.listSessionIdsWithNativeWorkPage()).toEqual({
        sessionIds: [],
      })
    } finally {
      f.db.close()
    }
  })

  it('prevents a dead unready child Fork (unconfirmed + unknown) from bricking source session while still blocking the unready child itself', async () => {
    const f = await createFixture()
    try {
      const childSessionId = randomUUID()
      f.db.sessionRepository.create(
        { id: childSessionId, projectId: f.projectId, title: 'Unready Fork', createdAt: f.now },
        f.settings,
      )
      const opId = randomUUID()
      f.db.drizzle
        .insert(sessionForkOperations)
        .values({
          id: opId,
          sessionId: childSessionId,
          sourceSessionId: f.sessionId,
          sourceMessageId: randomUUID(),
          sourceSequence: 1,
          sourceRevision: 'rev-1',
          settingsRevision: 1,
          fullConsentJson: '[]',
          revision: 1,
          ready: false,
          createdAt: f.now,
        })
        .run()
      f.db.drizzle
        .update(sessions)
        .set({ queueRevision: 1 })
        .where(eq(sessions.id, f.sessionId))
        .run()
      f.db.drizzle
        .insert(nativeForkIntents)
        .values({
          operationId: opId,
          agentId: 'claude',
          sourceJson: '{}',
          state: 'unconfirmed',
          dispatched: true,
          candidateMissing: false,
          candidateVerified: false,
          phase: 'fork',
          settingsRevision: 1,
          nativeWorkState: 'unknown',
          updatedAt: f.now,
        })
        .run()

      // Source session is NOT bricked by the dead unready child Fork.
      expect(f.db.conversationRepository.sourceHasPendingFork(f.sessionId)).toBe(false)
      expect(f.db.sessionWorktreeRepository.transitionScope(f.sessionId).availability).toBe(
        'empty_switch',
      )
      expect(f.db.conversationRepository.projectHasNativeWork(f.projectId)).toBe(false)
      expect(f.db.sessionRepository.getLeadSwitchBlockReason(f.sessionId)).toBeNull()

      // The unready child Fork itself stays blocked from Worktree promotion & Lead replacement.
      expect(f.db.sessionWorktreeRepository.transitionScope(childSessionId).availability).toBe(
        'blocked_active_work',
      )
      expect(f.db.sessionRepository.getLeadSwitchBlockReason(childSessionId)).toBe(
        'active_native_rebuild',
      )

      // Live in-flight fork intent (pending) DOES block both source and project!
      f.db.drizzle
        .update(nativeForkIntents)
        .set({ state: 'forking', nativeWorkState: 'pending' })
        .where(eq(nativeForkIntents.operationId, opId))
        .run()
      expect(f.db.conversationRepository.sourceHasPendingFork(f.sessionId)).toBe(true)
      expect(f.db.sessionWorktreeRepository.transitionScope(f.sessionId).availability).toBe(
        'blocked_active_work',
      )
      expect(f.db.conversationRepository.projectHasNativeWork(f.projectId)).toBe(true)

      // Capture real production Drizzle SQL from listSessionIdsWithNativeWorkPage (page 1 & cursor page 2)
      // and projectHasNativeWork and verify EXPLAIN QUERY PLAN uses partial indexes with zero table SCAN!
      const page = f.db.conversationRepository.listSessionIdsWithNativeWorkPage(128, '')
      expect(page.sessionIds).toEqual([childSessionId])

      const sqlite = new Database(join(f.dir, 'pact.sqlite'))
      const captured: Array<{ query: string; params: unknown[] }> = []
      try {
        const traced = drizzle(sqlite, {
          schema,
          logger: {
            logQuery: (query, params) => {
              captured.push({ query, params })
            },
          },
        })
        const tracedConv = new ConversationRepository(traced)
        expect(tracedConv.listSessionIdsWithNativeWorkPage(1, '').sessionIds).toEqual([
          childSessionId,
        ])
        expect(tracedConv.listSessionIdsWithNativeWorkPage(1, childSessionId).sessionIds).toEqual(
          [],
        )
        expect(tracedConv.projectHasNativeWork(f.projectId)).toBe(true)

        const plans = captured
          .filter(({ query }) => /^\s*SELECT\b/iu.test(query))
          .map(({ query, params }) => ({
            query,
            details: sqlite
              .prepare<unknown[], { detail: string }>(`EXPLAIN QUERY PLAN ${query}`)
              .all(...params)
              .map((row) => row.detail),
          }))
        expect(plans.length).toBeGreaterThanOrEqual(3)
        const allDetails = plans.flatMap((entry) => entry.details).join('\n')
        expect(allDetails).toContain('agent_runs_native_quit_unsettled_idx')
        expect(allDetails).toContain('native_rebuild_operations_one_pending_idx')
        expect(allDetails).toContain('native_rebuild_operations_unsettled_work_idx')
        expect(allDetails).toContain('native_fork_intents_work_idx')
        expect(allDetails).not.toMatch(
          /SCAN (agent_runs|native_rebuild_operations|native_fork_intents)\b/u,
        )
      } finally {
        sqlite.close()
      }
    } finally {
      f.db.close()
    }
  })

  it('Finding #1: never classifies nativeOutcome=failed runs as incomplete output or traps them in background_check', async () => {
    const f = await createFixture()
    try {
      const advisorRole = f.settings.roles[0]!
      // (a) Cold read-only failed + ended + nativeOutcome='failed' + unknown without reply -> quiet & needs_attention = 0
      const coldRoFailed = f.db.conversationRepository.beginRun({
        sessionId: f.sessionId,
        clientMessageId: randomUUID(),
        content: 'Cold ro fail',
        expectedCommentsRevision: 0,
        commentIds: [],
        agentId: 'codex',
        roleId: advisorRole.id,
        roleSlug: advisorRole.slug,
        roleDisplayName: advisorRole.displayName,
        roleCapability: 'read_only',
        rolePersistence: 'ephemeral_cold',
        turnWriteAccess: 'read_only',
        settingsRevision: 1,
        model: null,
        effort: null,
      }).run
      f.db.drizzle
        .update(agentRuns)
        .set({
          status: 'failed',
          dispatchPhase: 'ended',
          nativeOutcome: 'failed',
          nativeEffectsState: 'unknown',
          failureKind: 'agent_process_crash',
          failureMessage: 'Process exited.',
        })
        .where(eq(agentRuns.id, coldRoFailed.id))
        .run()
      refreshNativeSessionMetadata(f.db.drizzle, f.sessionId)
      const roMeta = nativeSessionIssueMetadata(f.db.drizzle, f.sessionId)
      expect(roMeta.issues.agents).toEqual([])
      expect(
        f.db.drizzle
          .select({ needsAttention: sessions.needsAttention })
          .from(sessions)
          .where(eq(sessions.id, f.sessionId))
          .get()?.needsAttention,
      ).toBe(false)

      // (b) Cold write failed + ended + nativeOutcome='failed' + unknown -> interrupted_unconfirmed, NEVER background_check
      const coldWriteFailed = f.db.conversationRepository.beginRun({
        sessionId: f.sessionId,
        clientMessageId: randomUUID(),
        content: 'Cold write fail',
        expectedCommentsRevision: f.db.conversationRepository.read(f.sessionId).commentsRevision,
        commentIds: [],
        agentId: 'codex',
        roleId: advisorRole.id,
        roleSlug: advisorRole.slug,
        roleDisplayName: advisorRole.displayName,
        roleCapability: 'read_only',
        rolePersistence: 'ephemeral_cold',
        turnWriteAccess: 'read_only',
        settingsRevision: 1,
        model: null,
        effort: null,
      }).run
      f.db.drizzle
        .update(agentRuns)
        .set({
          roleCapability: 'write',
          turnWriteAccess: 'write',
          status: 'failed',
          dispatchPhase: 'ended',
          nativeOutcome: 'failed',
          nativeEffectsState: 'unknown',
          failureKind: 'agent_process_crash',
          failureMessage: 'Process exited.',
        })
        .where(eq(agentRuns.id, coldWriteFailed.id))
        .run()
      const writeMeta = nativeSessionIssueMetadata(f.db.drizzle, f.sessionId)
      expect(writeMeta.issues.agents.find((a) => a.runId === coldWriteFailed.id)).toMatchObject({
        phase: 'notice',
        noticeTone: 'warn',
      })

      // (c) Persistent Lead failed + ended + nativeOutcome='failed' + unknown (State X) -> NEVER trapped in background_check
      const leadFailed = f.db.conversationRepository.beginRun({
        sessionId: f.sessionId,
        clientMessageId: randomUUID(),
        content: 'Lead failed',
        expectedCommentsRevision: f.db.conversationRepository.read(f.sessionId).commentsRevision,
        commentIds: [],
        agentId: 'claude',
        settingsRevision: 1,
        model: null,
        effort: null,
      }).run
      f.db.conversationRepository.applyEvent(f.sessionId, leadFailed.id, {
        type: 'session.started',
        agentId: 'claude',
        nativeSessionId: 'claude-sid-failed',
      })
      f.db.drizzle
        .update(agentRuns)
        .set({
          status: 'failed',
          dispatchPhase: 'ended',
          nativeOutcome: 'failed',
          nativeEffectsState: 'unknown',
          failureKind: 'agent_process_crash',
          failureMessage: 'Exited with error.',
        })
        .where(eq(agentRuns.id, leadFailed.id))
        .run()
      const leadIssue = nativeSessionIssueMetadata(f.db.drizzle, f.sessionId).issues.agents.find(
        (a) => a.runId === leadFailed.id,
      )
      expect(leadIssue?.phase).not.toBe('background_check')
    } finally {
      f.db.close()
    }
  })

  it('Finding #2: treats rejected + NULL outcome + unknown write run (background_inherited) as State Y until Lead replacement', async () => {
    const f = await createFixture()
    try {
      const inheritedRejected = f.db.conversationRepository.beginRun({
        sessionId: f.sessionId,
        clientMessageId: randomUUID(),
        content: 'Inherited background then rejected',
        expectedCommentsRevision: 0,
        commentIds: [],
        agentId: 'claude',
        settingsRevision: 1,
        model: null,
        effort: null,
      }).run
      f.db.drizzle
        .update(agentRuns)
        .set({
          status: 'failed',
          dispatchPhase: 'rejected',
          nativeOutcome: null,
          nativeEffectsState: 'unknown',
          nativeEffectsReason: 'background_inherited',
        })
        .where(eq(agentRuns.id, inheritedRejected.id))
        .run()

      expect(f.db.sessionWorktreeRepository.transitionScope(f.sessionId).availability).toBe(
        'blocked_active_work',
      )
      expect(f.db.conversationRepository.sessionHasNativeWork(f.sessionId)).toBe(true)
      expect(f.db.conversationRepository.projectHasNativeWork(f.projectId)).toBe(true)
      expect(f.db.conversationRepository.listSessionIdsWithNativeWorkPage().sessionIds).toEqual([
        f.sessionId,
      ])

      const current = f.db.sessionRepository.find(f.sessionId)!
      f.db.sessionRepository.saveSettings(
        f.sessionId,
        {
          lead: { agentId: 'codex', model: null, effort: null },
          roles: [defaultBuiltInAdvisorRole('codex')],
        },
        current.settingsRevision,
      )
      expect(f.db.sessionWorktreeRepository.transitionScope(f.sessionId).availability).toBe(
        'promote_from_main',
      )
      expect(f.db.conversationRepository.projectHasNativeWork(f.projectId)).toBe(false)
    } finally {
      f.db.close()
    }
  })

  it('Finding #3: isolates unbound persistent read_only crashed runs across Lead CLI switch and custom role retirement', async () => {
    const customRoleId = randomUUID()
    const customWriter: DefaultSessionSettings['roles'][number] = {
      id: customRoleId,
      slug: 'worker',
      displayName: 'Worker',
      isBuiltin: false,
      specialty: 'Edits code',
      capability: 'write',
      writeScope: null,
      agentId: 'claude',
      model: null,
      effort: null,
      speed: 'native',
      instructions: 'Implement feature',
      position: 1,
    }
    const f = await createFixture([customWriter])
    try {
      // (a) Unbound Lead read_only persistent run crashes before session.started (no native_agent_contexts row!)
      const leadRoCrash = f.db.conversationRepository.beginRun({
        sessionId: f.sessionId,
        clientMessageId: randomUUID(),
        content: 'Read-only Lead crash before session.started',
        expectedCommentsRevision: 0,
        commentIds: [],
        agentId: 'claude',
        roleId: LEAD_ROLE_ID,
        roleCapability: 'write',
        rolePersistence: 'persistent',
        turnWriteAccess: 'read_only',
        settingsRevision: 1,
        model: null,
        effort: null,
      }).run
      f.db.drizzle
        .update(agentRuns)
        .set({
          status: 'interrupted',
          dispatchPhase: 'possibly_sent',
          nativeOutcome: null,
          nativeEffectsState: 'unknown',
        })
        .where(eq(agentRuns.id, leadRoCrash.id))
        .run()

      // Switch Lead to codex -> MUST insert native_agent_contexts at bindingGeneration = 2!
      const current1 = f.db.sessionRepository.find(f.sessionId)!
      f.db.sessionRepository.saveSettings(
        f.sessionId,
        {
          lead: { agentId: 'codex', model: null, effort: null },
          roles: current1.settings.roles.map((r) => ({ ...r, retiredAt: undefined })),
        },
        current1.settingsRevision,
      )
      expect(
        f.db.conversationRepository.nativeContext(f.sessionId, 'codex', LEAD_ROLE_ID)
          ?.bindingGeneration,
      ).toBe(2)
      expect(f.db.conversationRepository.bindingWriteGate(f.sessionId, LEAD_ROLE_ID).kind).toBe(
        'clear',
      )
      expect(f.db.conversationRepository.nativeRecoveryBlocksInput(f.sessionId, 'strict')).toBe(
        false,
      )

      // (b) Unbound persistent sub-role read_only crash -> retire sub-role -> binding_generation=2 clears strict & delegated_write!
      const savedWorker = f.db.sessionRepository
        .find(f.sessionId)!
        .settings.roles.find((r) => r.slug === 'worker')!
      const subRoCrash = f.db.conversationRepository.beginRun({
        sessionId: f.sessionId,
        clientMessageId: randomUUID(),
        content: 'Unbound sub-role read_only crash',
        expectedCommentsRevision: f.db.conversationRepository.read(f.sessionId).commentsRevision,
        commentIds: [],
        agentId: 'claude',
        roleId: savedWorker.id,
        roleSlug: savedWorker.slug,
        roleDisplayName: savedWorker.displayName,
        roleCapability: 'write',
        rolePersistence: 'persistent',
        turnWriteAccess: 'read_only',
        settingsRevision: f.db.sessionRepository.find(f.sessionId)!.settingsRevision,
        model: null,
        effort: null,
      }).run
      f.db.drizzle
        .update(agentRuns)
        .set({
          rolePersistence: 'persistent',
          turnWriteAccess: 'read_only',
          status: 'interrupted',
          dispatchPhase: 'possibly_sent',
          nativeOutcome: null,
          nativeEffectsState: 'unknown',
        })
        .where(eq(agentRuns.id, subRoCrash.id))
        .run()
      const current2 = f.db.sessionRepository.find(f.sessionId)!
      f.db.sessionRepository.saveSettings(
        f.sessionId,
        {
          lead: current2.settings.lead,
          roles: current2.settings.roles
            .filter((r) => r.id !== savedWorker.id)
            .map((r) => {
              const copy = Object.assign({}, r)
              delete copy.retiredAt
              return copy
            }),
        },
        current2.settingsRevision,
      )
      expect(f.db.conversationRepository.nativeRecoveryBlocksInput(f.sessionId, 'strict')).toBe(
        false,
      )
      expect(
        f.db.conversationRepository.nativeRecoveryBlocksInput(f.sessionId, 'delegated_write'),
      ).toBe(false)
      expect(nativeSessionIssueMetadata(f.db.drizzle, f.sessionId).issues.agents).toEqual([])
    } finally {
      f.db.close()
    }
  })

  it('Stage 1 R2 Finding: finishWorkspaceTransition supersedes unconfirmed rebuilds and advances unbound persistent roles', async () => {
    const customWriter: DefaultSessionSettings['roles'][number] = {
      id: randomUUID(),
      slug: 'worker',
      displayName: 'Worker',
      isBuiltin: false,
      specialty: 'Edits code',
      capability: 'write',
      writeScope: null,
      agentId: 'claude',
      model: null,
      effort: null,
      speed: 'native',
      instructions: 'Implement feature',
      position: 1,
    }
    const f = await createFixture([customWriter])
    try {
      const savedWorker = f.db.sessionRepository
        .find(f.sessionId)!
        .settings.roles.find((r) => r.slug === 'worker')!
      // Seed unconfirmed rebuilds on both Lead and non-Lead persistent role + unbound persistent read_only crash
      const leadRebuildId = randomUUID()
      const subRebuildId = randomUUID()
      for (const [id, roleId] of [
        [leadRebuildId, LEAD_ROLE_ID],
        [subRebuildId, savedWorker.id],
      ] as const) {
        f.db.drizzle
          .insert(nativeRebuildOperations)
          .values({
            id,
            sessionId: f.sessionId,
            roleId,
            agentId: 'claude',
            oldGeneration: 1,
            abandon: false,
            stage: 'unconfirmed',
            nativeWorkState: 'unknown',
            createdAt: f.now,
            updatedAt: f.now,
          })
          .run()
      }
      const unboundRoRun = f.db.conversationRepository.beginRun({
        sessionId: f.sessionId,
        clientMessageId: randomUUID(),
        content: 'Unbound persistent read-only crash',
        expectedCommentsRevision: 0,
        commentIds: [],
        agentId: 'claude',
        roleId: savedWorker.id,
        roleSlug: savedWorker.slug,
        roleDisplayName: savedWorker.displayName,
        roleCapability: 'write',
        rolePersistence: 'persistent',
        turnWriteAccess: 'write',
        settingsRevision: 1,
        model: null,
        effort: null,
      }).run
      f.db.drizzle
        .update(agentRuns)
        .set({
          rolePersistence: 'persistent',
          turnWriteAccess: 'read_only',
          status: 'interrupted',
          dispatchPhase: 'possibly_sent',
          nativeOutcome: null,
          nativeEffectsState: 'unknown',
        })
        .where(eq(agentRuns.id, unboundRoRun.id))
        .run()

      const scope = f.db.sessionWorktreeRepository.transitionScope(f.sessionId)
      expect(scope.availability).toBe('promote_from_main')
      const wtId = randomUUID()
      const target = f.db.sessionWorktreeRepository.beginCreate({
        id: wtId,
        projectId: f.projectId,
        branchName: 'feat/wt-symmetry',
        baseRef: 'main',
        baseCommitOid: 'a'.repeat(40),
        canonicalPath: join(f.dir, 'wt-symmetry'),
        createdAt: f.now,
      })
      f.db.sessionWorktreeRepository.promoteFromMain({
        sessionId: f.sessionId,
        family: scope.family,
        generation: scope.generation,
        target,
        assertIdleInTx: () => undefined,
        saveBaseline: () => ({
          id: randomUUID(),
          sessionId: f.sessionId,
          projectId: f.projectId,
          runId: null,
          sequence: 1,
          kind: 'task_baseline',
          workspaceGeneration: scope.generation + 1,
          refName: 'refs/pact/test',
          commitOid: 'a'.repeat(40),
          headCommitOid: 'a'.repeat(40),
          treeOid: 'b'.repeat(40),
          rootDevice: '1',
          rootInode: '1',
          incomplete: false,
          pinned: false,
          sourceCheckpointId: null,
          skippedPaths: [],
          createdAt: f.now,
        }),
        copiedDirtyFileCount: 0,
      })

      for (const id of [leadRebuildId, subRebuildId]) {
        expect(
          f.db.drizzle
            .select({
              stage: nativeRebuildOperations.stage,
              nativeWorkState: nativeRebuildOperations.nativeWorkState,
            })
            .from(nativeRebuildOperations)
            .where(eq(nativeRebuildOperations.id, id))
            .get(),
        ).toEqual({ stage: 'superseded', nativeWorkState: 'unknown' })
      }
      expect(
        f.db.conversationRepository.nativeContext(f.sessionId, 'claude', savedWorker.id)
          ?.bindingGeneration,
      ).toBeGreaterThanOrEqual(2)
      expect(f.db.conversationRepository.bindingWriteGate(f.sessionId, savedWorker.id).kind).toBe(
        'clear',
      )
      expect(f.db.conversationRepository.nativeRecoveryBlocksInput(f.sessionId, 'strict')).toBe(
        false,
      )
      expect(
        f.db.conversationRepository.nativeRecoveryBlocksInput(f.sessionId, 'delegated_write'),
      ).toBe(false)
      expect(nativeSessionIssueMetadata(f.db.drizzle, f.sessionId).issues.agents).toEqual([])
      expect(
        f.db.drizzle
          .select({ needsAttention: sessions.needsAttention })
          .from(sessions)
          .where(eq(sessions.id, f.sessionId))
          .get()?.needsAttention,
      ).toBe(false)
    } finally {
      f.db.close()
    }
  })

  it('Stage 2 R09/R13: permanently deletes dead unready child Fork & State Y Keep-worktree sessions and allows symmetric Restore on State X', async () => {
    const f = await createFixture()
    try {
      // 1. Dead unready child Fork can be permanently deleted, cascading fork rows & refreshing source metadata
      const childSessionId = randomUUID()
      f.db.sessionRepository.create(
        { id: childSessionId, projectId: f.projectId, title: 'Dead Child Fork', createdAt: f.now },
        f.settings,
      )
      const forkOpId = randomUUID()
      f.db.drizzle
        .insert(sessionForkOperations)
        .values({
          id: forkOpId,
          sessionId: childSessionId,
          sourceSessionId: f.sessionId,
          sourceMessageId: randomUUID(),
          sourceSequence: 1,
          sourceRevision: 'rev-1',
          settingsRevision: 1,
          fullConsentJson: '[]',
          revision: 1,
          ready: false,
          createdAt: f.now,
        })
        .run()
      f.db.drizzle
        .update(sessions)
        .set({ queueRevision: 1 })
        .where(eq(sessions.id, f.sessionId))
        .run()
      f.db.drizzle
        .insert(nativeForkIntents)
        .values({
          operationId: forkOpId,
          agentId: 'claude',
          sourceJson: '{}',
          state: 'unconfirmed',
          dispatched: true,
          candidateMissing: false,
          candidateVerified: false,
          phase: 'fork',
          settingsRevision: 1,
          nativeWorkState: 'unknown',
          updatedAt: f.now,
        })
        .run()

      const delChildOp = randomUUID()
      f.db.conversationRepository.archives.prepare(
        {
          operationId: delChildOp,
          scope: { kind: 'session', sessionId: childSessionId },
          title: 'Dead Child Fork',
          projectId: f.projectId,
          tasks: [],
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        },
        'utility-1',
      )
      f.db.conversationRepository.archives.claim(delChildOp, 'utility-1', [], [], () => undefined, {
        destructive: true,
        deleteKeep: true,
      })
      f.db.sessionRepository.deletePermanently({
        sessionId: childSessionId,
        operationId: delChildOp,
        removeWorktree: false,
      })
      expect(f.db.sessionRepository.find(childSessionId)).toBeUndefined()
      expect(
        f.db.drizzle
          .select({ id: sessionForkOperations.id })
          .from(sessionForkOperations)
          .where(eq(sessionForkOperations.id, forkOpId))
          .get(),
      ).toBeUndefined()

      // 2. State Y session: Keep-worktree Permanent Delete succeeds, while removeWorktree refuses!
      const stateYSession = randomUUID()
      f.db.sessionRepository.create(
        { id: stateYSession, projectId: f.projectId, title: 'State Y Delete', createdAt: f.now },
        f.settings,
      )
      const stateYRun = f.db.conversationRepository.beginRun({
        sessionId: stateYSession,
        clientMessageId: randomUUID(),
        content: 'State Y write',
        expectedCommentsRevision: 0,
        commentIds: [],
        agentId: 'claude',
        settingsRevision: 1,
        model: null,
        effort: null,
      }).run
      f.db.drizzle
        .update(agentRuns)
        .set({
          status: 'interrupted',
          dispatchPhase: 'accepted',
          nativeOutcome: null,
          nativeEffectsState: 'unknown',
        })
        .where(eq(agentRuns.id, stateYRun.id))
        .run()
      expect(() =>
        f.db.sessionRepository.archive(stateYSession, undefined, { removeWorktree: true }),
      ).toThrow(WorkspaceArchiveConflictError)
      const delStateYOp = randomUUID()
      f.db.conversationRepository.archives.prepare(
        {
          operationId: delStateYOp,
          scope: { kind: 'session', sessionId: stateYSession },
          title: 'State Y Delete',
          projectId: f.projectId,
          tasks: [],
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        },
        'utility-1',
      )
      f.db.conversationRepository.archives.claim(
        delStateYOp,
        'utility-1',
        [],
        [],
        () => undefined,
        { destructive: true, deleteKeep: true },
      )
      f.db.sessionRepository.deletePermanently({
        sessionId: stateYSession,
        operationId: delStateYOp,
        removeWorktree: false,
      })
      expect(f.db.sessionRepository.find(stateYSession)).toBeUndefined()

      // 3. R13: State X session archives and restores symmetrically!
      const stateXRun = f.db.conversationRepository.beginRun({
        sessionId: f.sessionId,
        clientMessageId: randomUUID(),
        content: 'State X archive/restore',
        expectedCommentsRevision: 0,
        commentIds: [],
        agentId: 'claude',
        settingsRevision: 1,
        model: null,
        effort: null,
      }).run
      f.db.drizzle
        .update(agentRuns)
        .set({
          status: 'completed',
          dispatchPhase: 'ended',
          nativeOutcome: 'completed',
          nativeEffectsState: 'unknown',
        })
        .where(eq(agentRuns.id, stateXRun.id))
        .run()
      f.db.sessionRepository.archive(f.sessionId)
      expect(f.db.sessionRepository.find(f.sessionId)?.status).toBe('archived')
      expect(() => f.db.sessionRepository.restore(f.sessionId)).not.toThrow()
      expect(f.db.sessionRepository.find(f.sessionId)?.status).not.toBe('archived')
    } finally {
      f.db.close()
    }
  })

  it('Stage 2 R10/R12/F05: unlocks Claude post-terminal successor unknown Remove through archive unresolved fence with full-identity CAS while blocking stopping', async () => {
    const f = await createFixture()
    try {
      const started = f.db.conversationRepository.beginRun({
        sessionId: f.sessionId,
        clientMessageId: randomUUID(),
        content: 'Predecessor claude turn',
        expectedCommentsRevision: 0,
        commentIds: [],
        agentId: 'claude',
        settingsRevision: 1,
        model: null,
        effort: null,
      })
      const execId = randomUUID()
      f.db.conversationRepository.applyEvent(f.sessionId, started.run.id, {
        type: 'session.started',
        agentId: 'claude',
        nativeSessionId: 'claude-sid-succ-1',
      })
      f.db.conversationRepository.recordDispatch(
        started.run.id,
        'accepted',
        'claude-sid-succ-1',
        execId,
      )
      f.db.conversationRepository.applyEvent(f.sessionId, started.run.id, {
        type: 'turn.completed',
        agentId: 'claude',
        turnId: 't1',
        outcome: 'completed',
      })
      f.db.conversationRepository.recordNativeEffects(started.run.id, 'unknown')

      // Seed queued collaboration_input in unknown state with claudeSuccessor receipt
      const queuedInputId = randomUUID()
      const { inputId: bodyInputId } = f.db.conversationRepository.writeConversationInput(
        { type: 'begin', sessionId: f.sessionId, clientMessageId: randomUUID() },
        'sender',
      )
      f.db.conversationRepository.writeConversationInput(
        {
          type: 'append',
          sessionId: f.sessionId,
          inputId: bodyInputId,
          offset: 0,
          text: 'Queued claude successor',
        },
        'sender',
      )
      const reservedRunId = randomUUID()
      const digest = 'a'.repeat(64)
      f.db.drizzle
        .insert(collaborationInputs)
        .values({
          id: queuedInputId,
          sessionId: f.sessionId,
          anchorRunId: started.run.id,
          actor: 'claude',
          policy: 'next_round',
          state: 'accepted',
          queueState: 'unknown',
          queueRevision: 1,
          inputId: bodyInputId,
          digest,
          deadline: new Date(Date.now() + 60_000).toISOString(),
          metadataJson: JSON.stringify({
            claudeSuccessor: {
              phase: 'possibly_sent',
              targetRunId: started.run.id,
              reservedRunId,
              bindingGeneration: 1,
              nativeSessionId: 'claude-sid-succ-1',
              executorId: execId,
              bodyInputId,
              settingsRevision: 1,
              digest,
            },
          }),
          createdAt: f.now,
        })
        .run()
      f.db.drizzle
        .update(sessions)
        .set({ queueRevision: 1 })
        .where(eq(sessions.id, f.sessionId))
        .run()

      // Seed an active workspace_archive_operations fence in 'stopping' first -> MUST block Remove & Settings!
      const archOpId = randomUUID()
      const previewObj = {
        operationId: archOpId,
        scope: { kind: 'session' as const, sessionId: f.sessionId },
        title: 'Target Session',
        projectId: f.projectId,
        tasks: [],
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }
      f.db.conversationRepository.archives.prepare(previewObj, 'utility-1')
      f.db.drizzle
        .update(workspaceArchiveOperations)
        .set({
          state: 'stopping',
          resultsJson: JSON.stringify({ tasks: [], destructive: false, strictRunIds: [] }),
        })
        .where(eq(workspaceArchiveOperations.id, archOpId))
        .run()
      expect(() =>
        f.db.conversationRepository.removeQueuedConversationMessage({
          operationId: randomUUID(),
          sessionId: f.sessionId,
          inputId: queuedInputId,
          expectedRevision: 1,
        }),
      ).toThrow(WorkspaceArchiveConflictError)

      // Flip archive fence to 'unresolved' -> explicit unknown Remove MUST pass through (F05),
      // while normal Resume stays blocked by unresolved!
      f.db.drizzle
        .update(workspaceArchiveOperations)
        .set({ state: 'unresolved' })
        .where(eq(workspaceArchiveOperations.id, archOpId))
        .run()
      expect(() =>
        f.db.conversationRepository.resumeConversationQueue({
          operationId: randomUUID(),
          sessionId: f.sessionId,
          inputId: queuedInputId,
          expectedRevision: 1,
        }),
      ).toThrow(WorkspaceArchiveConflictError)

      const qState = f.db.conversationRepository.queueState(f.sessionId)
      expect(qState.input?.delivery?.canRemove).toBe(true)
      f.db.conversationRepository.removeQueuedConversationMessage({
        operationId: randomUUID(),
        sessionId: f.sessionId,
        inputId: queuedInputId,
        expectedRevision: 1,
      })

      // Full-identity CAS bumped binding_generation 1 -> 2, cleared nativeSessionId, abandoned old run!
      const ctxAfter = f.db.drizzle
        .select()
        .from(nativeAgentContexts)
        .where(eq(nativeAgentContexts.sessionId, f.sessionId))
        .get()
      expect(ctxAfter?.bindingGeneration).toBe(2)
      expect(ctxAfter?.nativeSessionId).toBeNull()
      expect(f.db.conversationRepository.findRun(started.run.id)).toMatchObject({
        controlDisposition: 'abandoned',
        nativeEffectsState: 'unknown',
      })
      expect(f.db.conversationRepository.queueState(f.sessionId).input).toBeNull()

      // F02: releaseInactiveFailure transitions unresolved -> not_archived preserving unresolved task entries!
      const storedTasks = [{ sessionId: f.sessionId, outcome: 'unresolved' as const }]
      f.db.drizzle
        .update(workspaceArchiveOperations)
        .set({
          resultsJson: JSON.stringify({
            tasks: storedTasks,
            destructive: false,
            strictRunIds: [started.run.id],
          }),
        })
        .where(eq(workspaceArchiveOperations.id, archOpId))
        .run()
      const beforeReceipt = f.db.conversationRepository.archives.read(archOpId)!
      const scopeSnap = f.db.conversationRepository.archives.readUnresolvedScopeOptions(archOpId)
      f.db.conversationRepository.archives.releaseInactiveFailure(archOpId, beforeReceipt, {
        resultsJson: scopeSnap.resultsJson,
        removeWorktreeId: scopeSnap.removeWorktreeId,
      })
      const afterReceipt = f.db.conversationRepository.archives.read(archOpId)!
      expect(afterReceipt.state).toBe('not_archived')
      expect(afterReceipt.tasks).toEqual(storedTasks)
      expect(afterReceipt.message).toBe('Nothing was archived.')
      expect(f.db.conversationRepository.archives.blocksSession(f.sessionId)).toBe(false)
    } finally {
      f.db.close()
    }
  })

  it('Stage 2 Review Findings #2/#3/#4: guards releaseInactiveFailure on State Y/non-active worktree and guards Claude unknown Remove against checking/creating rebuild', async () => {
    const f = await createFixture()
    try {
      // 1. Finding #2 & #3: State Y blocks normal releaseInactiveFailure (deleteKeep: false),
      //    allows deleteKeep: true, and refuses non-active ('removing') worktree!
      const stateYRun = f.db.conversationRepository.beginRun({
        sessionId: f.sessionId,
        clientMessageId: randomUUID(),
        content: 'State Y run',
        expectedCommentsRevision: 0,
        commentIds: [],
        agentId: 'claude',
        settingsRevision: 1,
        model: null,
        effort: null,
      }).run
      f.db.drizzle
        .update(agentRuns)
        .set({
          status: 'interrupted',
          dispatchPhase: 'accepted',
          nativeOutcome: null,
          nativeEffectsState: 'unknown',
        })
        .where(eq(agentRuns.id, stateYRun.id))
        .run()
      const archOpId = randomUUID()
      const previewObj = {
        operationId: archOpId,
        scope: { kind: 'session' as const, sessionId: f.sessionId },
        title: 'Target Session',
        projectId: f.projectId,
        tasks: [],
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }
      f.db.conversationRepository.archives.prepare(previewObj, 'utility-1')
      f.db.drizzle
        .update(workspaceArchiveOperations)
        .set({
          state: 'unresolved',
          resultsJson: JSON.stringify({
            tasks: [{ sessionId: f.sessionId, outcome: 'unresolved' }],
            destructive: true,
            strictRunIds: [stateYRun.id],
          }),
        })
        .where(eq(workspaceArchiveOperations.id, archOpId))
        .run()
      const before = f.db.conversationRepository.archives.read(archOpId)!
      const snap = f.db.conversationRepository.archives.readUnresolvedScopeOptions(archOpId)
      // Normal Check status / Archive (deleteKeep: false) MUST stay unresolved under State Y.
      f.db.conversationRepository.archives.releaseInactiveFailure(archOpId, before, {
        resultsJson: snap.resultsJson,
        removeWorktreeId: snap.removeWorktreeId,
        deleteKeep: false,
      })
      expect(f.db.conversationRepository.archives.read(archOpId)?.state).toBe('unresolved')
      // Same-family Permanent Delete Keep (deleteKeep: true) transitions to not_archived preserving unresolved task!
      f.db.conversationRepository.archives.releaseInactiveFailure(archOpId, before, {
        resultsJson: snap.resultsJson,
        removeWorktreeId: snap.removeWorktreeId,
        deleteKeep: true,
      })
      expect(f.db.conversationRepository.archives.read(archOpId)?.state).toBe('not_archived')
      expect(f.db.conversationRepository.archives.read(archOpId)?.tasks).toEqual([
        { sessionId: f.sessionId, outcome: 'unresolved' },
      ])

      // 2. Finding #4: Claude successor unknown Remove MUST reject while continuationState='checking' or stage='creating' rebuild!
      const f2 = await createFixture()
      try {
        const started = f2.db.conversationRepository.beginRun({
          sessionId: f2.sessionId,
          clientMessageId: randomUUID(),
          content: 'Claude turn',
          expectedCommentsRevision: 0,
          commentIds: [],
          agentId: 'claude',
          settingsRevision: 1,
          model: null,
          effort: null,
        })
        const execId = randomUUID()
        f2.db.conversationRepository.applyEvent(f2.sessionId, started.run.id, {
          type: 'session.started',
          agentId: 'claude',
          nativeSessionId: 'claude-sid-f4',
        })
        f2.db.conversationRepository.recordDispatch(
          started.run.id,
          'accepted',
          'claude-sid-f4',
          execId,
        )
        f2.db.conversationRepository.applyEvent(f2.sessionId, started.run.id, {
          type: 'turn.completed',
          agentId: 'claude',
          turnId: 't-f4',
          outcome: 'completed',
        })
        f2.db.conversationRepository.recordNativeEffects(started.run.id, 'unknown')
        const queuedId = randomUUID()
        const { inputId: bodyInputId } = f2.db.conversationRepository.writeConversationInput(
          { type: 'begin', sessionId: f2.sessionId, clientMessageId: randomUUID() },
          'sender',
        )
        f2.db.conversationRepository.writeConversationInput(
          { type: 'append', sessionId: f2.sessionId, inputId: bodyInputId, offset: 0, text: 'q' },
          'sender',
        )
        const digest = 'b'.repeat(64)
        f2.db.drizzle
          .insert(collaborationInputs)
          .values({
            id: queuedId,
            sessionId: f2.sessionId,
            anchorRunId: started.run.id,
            actor: 'claude',
            policy: 'next_round',
            state: 'accepted',
            queueState: 'unknown',
            queueRevision: 1,
            inputId: bodyInputId,
            digest,
            deadline: new Date(Date.now() + 60_000).toISOString(),
            metadataJson: JSON.stringify({
              claudeSuccessor: {
                phase: 'possibly_sent',
                targetRunId: started.run.id,
                reservedRunId: randomUUID(),
                bindingGeneration: 1,
                nativeSessionId: 'claude-sid-f4',
                executorId: execId,
                bodyInputId,
                settingsRevision: 1,
                digest,
              },
            }),
            createdAt: f2.now,
          })
          .run()
        f2.db.drizzle
          .update(sessions)
          .set({ queueRevision: 1 })
          .where(eq(sessions.id, f2.sessionId))
          .run()
        // Active continuation_state = 'checking' MUST block Remove without advancing generation!
        f2.db.drizzle
          .update(nativeAgentContexts)
          .set({ continuationState: 'checking' })
          .where(eq(nativeAgentContexts.sessionId, f2.sessionId))
          .run()
        expect(() =>
          f2.db.conversationRepository.removeQueuedConversationMessage({
            operationId: randomUUID(),
            sessionId: f2.sessionId,
            inputId: queuedId,
            expectedRevision: 1,
          }),
        ).toThrow(/native operation to finish/)
        expect(
          f2.db.conversationRepository.nativeContext(f2.sessionId, 'claude', LEAD_ROLE_ID)
            ?.bindingGeneration,
        ).toBe(1)

        // Reset continuation to ready, seed stage='creating' rebuild -> MUST also block Remove!
        f2.db.drizzle
          .update(nativeAgentContexts)
          .set({ continuationState: 'ready' })
          .where(eq(nativeAgentContexts.sessionId, f2.sessionId))
          .run()
        const rebuildId = randomUUID()
        f2.db.drizzle
          .insert(nativeRebuildOperations)
          .values({
            id: rebuildId,
            sessionId: f2.sessionId,
            roleId: LEAD_ROLE_ID,
            agentId: 'claude',
            oldGeneration: 1,
            abandon: false,
            stage: 'creating',
            nativeWorkState: 'pending',
            createdAt: f2.now,
            updatedAt: f2.now,
          })
          .run()
        expect(() =>
          f2.db.conversationRepository.removeQueuedConversationMessage({
            operationId: randomUUID(),
            sessionId: f2.sessionId,
            inputId: queuedId,
            expectedRevision: 1,
          }),
        ).toThrow(/native operation to finish/)
        expect(
          f2.db.conversationRepository.nativeContext(f2.sessionId, 'claude', LEAD_ROLE_ID)
            ?.bindingGeneration,
        ).toBe(1)
      } finally {
        f2.db.close()
      }
    } finally {
      f.db.close()
    }
  })

  it('Astra R1/R2 regressions: saveSessionLeadModel archive fence, dispatching Steer claim block, pre-upgrade paused Steer release, non-user interrupted partial text, and >256 paginated attention healing + restore', async () => {
    const f = await createFixture()
    try {
      // 1. saveSessionLeadModel is blocked during unresolved archive
      const anchorRun = f.db.conversationRepository.beginRun({
        sessionId: f.sessionId,
        clientMessageId: randomUUID(),
        content: 'Anchor settled run',
        expectedCommentsRevision: 0,
        commentIds: [],
        agentId: 'claude',
        settingsRevision: 1,
        model: null,
        effort: null,
      }).run
      f.db.drizzle
        .update(agentRuns)
        .set({
          status: 'completed',
          dispatchPhase: 'ended',
          nativeOutcome: 'completed',
          nativeEffectsState: 'settled',
        })
        .where(eq(agentRuns.id, anchorRun.id))
        .run()
      const { inputId: pausedBodyInputId } = f.db.conversationRepository.writeConversationInput(
        { type: 'begin', sessionId: f.sessionId, clientMessageId: randomUUID() },
        'sender',
      )
      const archiveOpId = randomUUID()
      const archivePreview = {
        operationId: archiveOpId,
        scope: { kind: 'session' as const, sessionId: f.sessionId },
        title: 'Main Session',
        projectId: f.projectId,
        tasks: [],
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }
      f.db.conversationRepository.archives.prepare(archivePreview, 'utility-a')
      f.db.conversationRepository.archives.claim(archiveOpId, 'utility-a', [], [], () => undefined)
      f.db.conversationRepository.archives.fail(archiveOpId, [], 'interrupted', true)

      expect(() =>
        f.db.sessionRepository.saveLeadModel({
          sessionId: f.sessionId,
          expectedRevision: 1,
          model: 'sonnet',
          effort: null,
        }),
      ).toThrow(WorkspaceArchiveConflictError)

      // 2. Pre-upgrade unresolved archive + proven-undelivered paused/refused Steer settles cleanly to not_archived
      const pausedInputId = randomUUID()
      f.db.drizzle
        .insert(collaborationInputs)
        .values({
          id: pausedInputId,
          sessionId: f.sessionId,
          anchorRunId: anchorRun.id,
          actor: 'claude',
          policy: 'next_round',
          state: 'accepted',
          queueState: 'paused',
          queueRevision: 1,
          inputId: pausedBodyInputId,
          digest: 'a'.repeat(64),
          deadline: new Date(Date.now() + 60_000).toISOString(),
          metadataJson: '{}',
          createdAt: f.now,
        })
        .run()
      f.db.drizzle
        .insert(conversationQueueOperations)
        .values({
          id: randomUUID(),
          sessionId: f.sessionId,
          inputId: pausedInputId,
          kind: 'steer',
          state: 'refused',
          expectedRevision: 1,
          createdAt: f.now,
          updatedAt: f.now,
        })
        .run()

      const receiptBefore = f.db.conversationRepository.archives.read(archiveOpId)!
      const snapshot = f.db.conversationRepository.archives.readUnresolvedScopeOptions(archiveOpId)
      f.db.conversationRepository.archives.releaseInactiveFailure(archiveOpId, receiptBefore, {
        resultsJson: snapshot.resultsJson,
      })
      expect(f.db.conversationRepository.archives.read(archiveOpId)?.state).toBe('not_archived')
      // Paused user input remains intact (never deleted or auto-sent)
      expect(
        f.db.drizzle
          .select({ queueState: collaborationInputs.queueState })
          .from(collaborationInputs)
          .where(eq(collaborationInputs.id, pausedInputId))
          .get()?.queueState,
      ).toBe('paused')

      // 3. Dispatching Steer blocks WorkspaceArchiveRepository.claim before stopping
      f.db.drizzle
        .update(collaborationInputs)
        .set({ queueState: 'dispatching' })
        .where(eq(collaborationInputs.id, pausedInputId))
        .run()
      const claimOpId = randomUUID()
      f.db.conversationRepository.archives.prepare(
        {
          operationId: claimOpId,
          scope: { kind: 'session', sessionId: f.sessionId },
          title: 'Main Session',
          projectId: f.projectId,
          tasks: [],
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        },
        'utility-a',
      )
      expect(() =>
        f.db.conversationRepository.archives.claim(claimOpId, 'utility-a', [], [], () => undefined),
      ).toThrow(/Other native work/)
      f.db.drizzle
        .delete(conversationQueueOperations)
        .where(eq(conversationQueueOperations.inputId, pausedInputId))
        .run()
      f.db.drizzle
        .delete(collaborationInputs)
        .where(eq(collaborationInputs.id, pausedInputId))
        .run()

      // 4. Non-user interrupted run with visible incomplete partial assistant body (no pact.output_unavailable)
      const partialSessionId = randomUUID()
      f.db.sessionRepository.create(
        {
          id: partialSessionId,
          projectId: f.projectId,
          title: 'Partial Interrupted',
          createdAt: f.now,
        },
        f.settings,
      )
      const partialStarted = f.db.conversationRepository.beginRun({
        sessionId: partialSessionId,
        clientMessageId: randomUUID(),
        content: 'Run interrupted with partial output',
        expectedCommentsRevision: 0,
        commentIds: [],
        agentId: 'claude',
        settingsRevision: 1,
        model: null,
        effort: null,
      })
      f.db.drizzle
        .update(agentRuns)
        .set({
          status: 'interrupted',
          dispatchPhase: 'ended',
          nativeOutcome: 'interrupted',
          nativeEffectsState: 'unknown',
          failureKind: 'agent_process_crash',
        })
        .where(eq(agentRuns.id, partialStarted.run.id))
        .run()
      f.db.drizzle
        .insert(conversationMessages)
        .values({
          id: randomUUID(),
          sessionId: partialSessionId,
          runId: partialStarted.run.id,
          role: 'assistant',
          agentId: 'claude',
          content: 'Partial answer before crash',
          state: 'incomplete',
          isVisible: true,
          sequence: 2,
          createdAt: f.now,
          updatedAt: f.now,
        })
        .run()
      expect(
        f.db.conversationRepository.hasIncompleteVisibleOutputForSessionIssue(
          partialStarted.run.id,
        ),
      ).toBe(true)
      const partialIssues = nativeSessionIssueMetadata(f.db.drizzle, partialSessionId).issues
      expect(partialIssues.agents.length).toBeGreaterThan(0)

      // 5. >256 sessions paginated attention healing (25/page) + archived State X restore() recomputation
      const staleIds: string[] = []
      for (let i = 0; i < 260; i += 1) {
        const sid = randomUUID()
        f.db.sessionRepository.create(
          { id: sid, projectId: f.projectId, title: `Heal-${i}`, createdAt: f.now },
          f.settings,
        )
        // Simulate pre-upgrade stale needs_attention = 1 on an idle/State-X session
        f.db.drizzle
          .update(sessions)
          .set({ needsAttention: true })
          .where(eq(sessions.id, sid))
          .run()
        staleIds.push(sid)
      }
      // Archive one stale needs_attention = 1 session before paginated refresh
      const archivedStaleId = staleIds.pop()!
      f.db.sessionRepository.archive(archivedStaleId)
      f.db.drizzle
        .update(sessions)
        .set({ needsAttention: true })
        .where(eq(sessions.id, archivedStaleId))
        .run()

      let cursor = ''
      let pages = 0
      while (true) {
        const batch = f.db.sessionRepository.nativeAttentionRefreshPage(cursor)
        if (batch.length === 0) break
        expect(batch.length).toBeLessThanOrEqual(25)
        f.db.conversationRepository.initializeNativeAttention(batch)
        cursor = batch.at(-1)!
        pages += 1
      }
      expect(pages).toBeGreaterThanOrEqual(11)
      for (const sid of staleIds) {
        expect(
          f.db.drizzle
            .select({ needsAttention: sessions.needsAttention })
            .from(sessions)
            .where(eq(sessions.id, sid))
            .get()?.needsAttention,
        ).toBe(false)
      }
      // Restoring the archived pre-upgrade stale State X session recomputes needs_attention = false!
      f.db.sessionRepository.restore(archivedStaleId)
      expect(
        f.db.drizzle
          .select({ needsAttention: sessions.needsAttention })
          .from(sessions)
          .where(eq(sessions.id, archivedStaleId))
          .get()?.needsAttention,
      ).toBe(false)

      // 6. markWorktreeRemovalStarted separates pre-removal failure from post-removal fail-closed + legacy intact worktree release
      const wtSessionId = randomUUID()
      f.db.sessionRepository.create(
        { id: wtSessionId, projectId: f.projectId, title: 'WT Pre-Removal', createdAt: f.now },
        f.settings,
      )
      const wtId = randomUUID()
      const wtPath = join(f.dir, 'wt-pre-removal')
      f.db.drizzle
        .insert(sessionWorktrees)
        .values({
          id: wtId,
          projectId: f.projectId,
          branchName: 'feat/wt-pre-removal',
          baseRef: 'main',
          baseCommitOid: 'a'.repeat(40),
          canonicalPath: wtPath,
          status: 'missing',
          createdAt: f.now,
          updatedAt: f.now,
        })
        .run()
      f.db.drizzle
        .update(sessions)
        .set({ worktreeId: wtId })
        .where(eq(sessions.id, wtSessionId))
        .run()
      const stateXWtRun = f.db.conversationRepository.beginRun({
        sessionId: wtSessionId,
        clientMessageId: randomUUID(),
        content: 'State X on legacy worktree',
        expectedCommentsRevision: 0,
        commentIds: [],
        agentId: 'claude',
        settingsRevision: 1,
        model: null,
        effort: null,
      }).run
      f.db.drizzle
        .update(agentRuns)
        .set({
          status: 'completed',
          dispatchPhase: 'ended',
          nativeOutcome: 'completed',
          nativeEffectsState: 'unknown',
        })
        .where(eq(agentRuns.id, stateXWtRun.id))
        .run()
      // (a) Failure BEFORE markWorktreeRemovalStarted leaves removeWorktreeId undefined so missing worktree recovers cleanly
      const preRemovalOpId = randomUUID()
      f.db.conversationRepository.archives.prepare(
        {
          operationId: preRemovalOpId,
          scope: { kind: 'session', sessionId: wtSessionId },
          title: 'WT Pre-Removal',
          projectId: f.projectId,
          worktree: {
            id: wtId,
            branchName: 'feat/wt-pre-removal',
            baseRef: 'main',
            canonicalPath: wtPath,
            status: 'missing',
            dirtyFileCount: 0,
            aheadCommitCount: 0,
          },
          tasks: [],
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        },
        'utility-a',
      )
      f.db.conversationRepository.archives.claim(
        preRemovalOpId,
        'utility-a',
        [],
        [],
        () => undefined,
        { destructive: true },
      )
      f.db.conversationRepository.archives.fail(preRemovalOpId, [], 'failed before removal', true, {
        destructive: true,
      })
      const preRemovalSnap =
        f.db.conversationRepository.archives.readUnresolvedScopeOptions(preRemovalOpId)
      expect(preRemovalSnap.removeWorktreeId).toBeUndefined()
      f.db.conversationRepository.archives.releaseInactiveFailure(
        preRemovalOpId,
        f.db.conversationRepository.archives.read(preRemovalOpId)!,
        { resultsJson: preRemovalSnap.resultsJson },
      )
      expect(f.db.conversationRepository.archives.read(preRemovalOpId)?.state).toBe('not_archived')

      // (b) Failure AFTER markWorktreeRemovalStarted records removeWorktreeId and refuses missing worktree
      const postRemovalOpId = randomUUID()
      f.db.conversationRepository.archives.prepare(
        {
          operationId: postRemovalOpId,
          scope: { kind: 'session', sessionId: wtSessionId },
          title: 'WT Pre-Removal',
          projectId: f.projectId,
          worktree: {
            id: wtId,
            branchName: 'feat/wt-pre-removal',
            baseRef: 'main',
            canonicalPath: wtPath,
            status: 'missing',
            dirtyFileCount: 0,
            aheadCommitCount: 0,
          },
          tasks: [],
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        },
        'utility-a',
      )
      f.db.conversationRepository.archives.claim(
        postRemovalOpId,
        'utility-a',
        [],
        [],
        () => undefined,
        { destructive: true },
      )
      f.db.conversationRepository.archives.markWorktreeRemovalStarted(postRemovalOpId, wtId)
      f.db.conversationRepository.archives.fail(
        postRemovalOpId,
        [],
        'failed during removal',
        true,
        {
          destructive: true,
        },
      )
      const postRemovalSnap =
        f.db.conversationRepository.archives.readUnresolvedScopeOptions(postRemovalOpId)
      expect(postRemovalSnap.removeWorktreeId).toBe(wtId)
      f.db.conversationRepository.archives.releaseInactiveFailure(
        postRemovalOpId,
        f.db.conversationRepository.archives.read(postRemovalOpId)!,
        { resultsJson: postRemovalSnap.resultsJson, removeWorktreeId: wtId },
      )
      expect(f.db.conversationRepository.archives.read(postRemovalOpId)?.state).toBe('unresolved')

      // (c) Once worktree is active & physically verified (matching removeWorktreeId), legacy receipt with State X releases
      f.db.drizzle
        .update(sessionWorktrees)
        .set({ status: 'active' })
        .where(eq(sessionWorktrees.id, wtId))
        .run()
      f.db.drizzle
        .update(workspaceArchiveOperations)
        .set({ resultsJson: '[]' })
        .where(eq(workspaceArchiveOperations.id, postRemovalOpId))
        .run()
      const legacySnap =
        f.db.conversationRepository.archives.readUnresolvedScopeOptions(postRemovalOpId)
      expect(legacySnap.legacy).toBe(true)
      f.db.conversationRepository.archives.releaseInactiveFailure(
        postRemovalOpId,
        f.db.conversationRepository.archives.read(postRemovalOpId)!,
        { resultsJson: legacySnap.resultsJson, removeWorktreeId: wtId },
      )
      expect(f.db.conversationRepository.archives.read(postRemovalOpId)?.state).toBe('not_archived')
    } finally {
      f.db.close()
    }
  })
})
