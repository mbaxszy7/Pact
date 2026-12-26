import { and, eq } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  BUILTIN_ADVISOR_ROLE_ID,
  COLLABORATION_PROTOCOL,
  defaultBuiltInAdvisorRole,
  LEAD_ROLE_ID,
  type SessionRole,
  type SessionRoleInput,
} from '@pact/contracts'

import { PactDatabase } from './pact-database.js'
import {
  agentRuns,
  collaborationInputs,
  collaborationTasks,
  conversationBodyInputs,
  conversationQueueOperations,
  nativeAgentContexts,
  nativeRebuildOperations,
  roleDelegations,
  sessions,
} from './schema/index.js'
import { SessionSettingsConflictError } from './session-repository.js'

const migrationsFolder = resolve(import.meta.dirname, '../drizzle')
const databases: PactDatabase[] = []
const now = '2026-12-22T05:00:00.000Z'

afterEach(() => {
  for (const db of databases.splice(0)) db.close()
})

function makeCustomRole(overrides: Partial<SessionRoleInput> & { slug: string }): SessionRoleInput {
  return {
    id: overrides.id ?? randomUUID(),
    slug: overrides.slug,
    isBuiltin: false,
    displayName: overrides.displayName ?? `Role ${overrides.slug}`,
    specialty: overrides.specialty ?? `Specialist for ${overrides.slug}`,
    capability: overrides.capability ?? 'read_only',
    ...(overrides.writeScope !== undefined ? { writeScope: overrides.writeScope } : {}),
    agentId: overrides.agentId ?? 'claude',
    model: overrides.model ?? null,
    effort: overrides.effort ?? null,
    speed: overrides.speed ?? 'native',
    instructions: overrides.instructions ?? `Act as @${overrides.slug}.`,
    position: overrides.position ?? 1,
  }
}

async function openFixture(options?: {
  leadAgentId?: 'claude' | 'codex' | 'agy'
  advisorAgentId?: 'claude' | 'codex' | 'agy'
  leadCapability?: 'read_only' | 'write'
  extraRoles?: SessionRoleInput[]
}) {
  const db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
  databases.push(db)
  const projectId = randomUUID()
  const sessionId = randomUUID()
  db.projectCatalogRepository.add({
    id: projectId,
    name: 'Mid-Session Gates Project',
    directoryPath: '/tmp/pact-mid-session-gates',
    kind: 'git',
    createdAt: now,
  })
  db.sessionRepository.create(
    { id: sessionId, projectId, title: 'Gates Session', createdAt: now },
    {
      lead: {
        agentId: options?.leadAgentId ?? 'codex',
        model: null,
        effort: null,
        speed: 'native',
        ...(options?.leadCapability ? { capability: options.leadCapability } : {}),
      },
      roles: [
        defaultBuiltInAdvisorRole(options?.advisorAgentId ?? 'claude'),
        ...(options?.extraRoles ?? []),
      ],
    },
  )
  return { db, projectId, sessionId }
}

function completeRun(
  db: PactDatabase,
  sessionId: string,
  runId: string,
  agentId: 'claude' | 'codex' | 'agy',
  text = 'Done.',
  nativeEffects: 'settled' | 'pending' | 'unknown' = 'settled',
) {
  const runRow = db.drizzle.select().from(agentRuns).where(eq(agentRuns.id, runId)).get()
  const nativeSessionId =
    runRow?.nativeSessionId ?? `native-${runRow?.roleId ?? agentId}-${sessionId.slice(0, 8)}`
  db.conversationRepository.applyEvent(sessionId, runId, {
    type: 'session.started',
    agentId,
    nativeSessionId,
  })
  db.conversationRepository.applyEvent(sessionId, runId, {
    type: 'turn.started',
    agentId,
    turnId: `turn-${runId.slice(0, 8)}`,
  })
  db.conversationRepository.applyEvent(sessionId, runId, {
    type: 'text.completed',
    agentId,
    turnId: `turn-${runId.slice(0, 8)}`,
    outputId: `out-${runId.slice(0, 8)}`,
    text,
  })
  db.conversationRepository.applyEvent(sessionId, runId, {
    type: 'turn.completed',
    agentId,
    turnId: `turn-${runId.slice(0, 8)}`,
    outcome: 'completed',
  })
  db.conversationRepository.recordNativeEffects(runId, nativeEffects)
}

function toRoleInputs(roles: readonly SessionRole[]): SessionRoleInput[] {
  const result: SessionRoleInput[] = []
  for (const r of roles) {
    if (r.retiredAt) continue
    result.push({
      id: r.id,
      slug: r.slug,
      isBuiltin: r.isBuiltin,
      displayName: r.displayName,
      specialty: r.specialty,
      capability: r.capability,
      ...(r.writeScope ? { writeScope: r.writeScope } : {}),
      agentId: r.agentId,
      model: r.model,
      effort: r.effort,
      speed: r.speed ?? 'native',
      instructions: r.instructions,
      position: r.position,
    })
  }
  return result
}

describe('mid-session settings mutation gates (H1, M1, M4)', () => {
  it('H1: enforces Lead pending-write capability gate even when combined with retiring or switching an unrelated role', async () => {
    const helperRole = makeCustomRole({
      slug: 'helper',
      capability: 'read_only',
      agentId: 'claude',
      position: 1,
    })
    const { db, sessionId } = await openFixture({
      leadAgentId: 'codex',
      leadCapability: 'write',
      extraRoles: [helperRole],
    })

    const session = db.sessionRepository.find(sessionId)!
    const leadRun = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Edit files in background',
      agentId: 'codex',
      roleId: LEAD_ROLE_ID,
      roleSlug: 'lead',
      roleDisplayName: 'Lead',
      roleCapability: 'write',
      rolePersistence: 'persistent',
      turnWriteAccess: 'write',
      settingsRevision: session.settingsRevision,
      model: null,
      effort: null,
      commentIds: [],
      expectedCommentsRevision: 0,
    })
    completeRun(db, sessionId, leadRun.run.id, 'codex', 'Background edit running', 'pending')

    const activeRoles = toRoleInputs(session.settings.roles)
    // 1. Combined Lead capability change (write -> read_only) + retiring unrelated @helper must reject atomically.
    expect(() =>
      db.sessionRepository.saveSettings(sessionId, {
        lead: { ...session.settings.lead, capability: 'read_only' },
        roles: activeRoles.filter((role) => role.slug !== 'helper'),
      }),
    ).toThrow(SessionSettingsConflictError)

    // 2. Combined Lead capability change + switching CLI on unrelated @helper must also reject atomically.
    const switchedHelperRoles = activeRoles.slice()
    for (let idx = 0; idx < switchedHelperRoles.length; idx += 1) {
      if (switchedHelperRoles[idx]!.slug === 'helper') {
        switchedHelperRoles[idx] = { ...switchedHelperRoles[idx]!, agentId: 'agy' as const }
      }
    }
    expect(() =>
      db.sessionRepository.saveSettings(sessionId, {
        lead: { ...session.settings.lead, capability: 'read_only' },
        roles: switchedHelperRoles,
      }),
    ).toThrow(SessionSettingsConflictError)

    // Verify neither Lead capability nor @helper was mutated.
    const unchanged = db.sessionRepository.find(sessionId)!
    expect(unchanged.settings.lead.capability).toBe('write')
    expect(unchanged.settings.roles.find((r) => r.slug === 'helper' && !r.retiredAt)?.agentId).toBe(
      'claude',
    )

    // 3. Once Lead native effects settle, the combined save succeeds cleanly.
    db.conversationRepository.recordNativeEffects(leadRun.run.id, 'settled')
    const saved = db.sessionRepository.saveSettings(sessionId, {
      lead: { ...session.settings.lead, capability: 'read_only' },
      roles: activeRoles.filter((role) => role.slug !== 'helper'),
    })
    expect(saved.session.settings.lead.capability).toBe('read_only')
    expect(
      saved.session.settings.roles.find((r) => r.slug === 'helper' && !r.retiredAt),
    ).toBeUndefined()
  })

  it('M1: blocks upgrading an active /plan or /review reviewer from read_only to write mid-run, and auto-rebinds to @advisor once settled', async () => {
    const securityRole = makeCustomRole({
      slug: 'security',
      capability: 'read_only',
      agentId: 'agy',
      position: 1,
    })
    const { db, sessionId } = await openFixture({
      leadAgentId: 'codex',
      advisorAgentId: 'claude',
      extraRoles: [securityRole],
    })
    const session = db.sessionRepository.find(sessionId)!
    const persistedSecurity = session.settings.roles.find((r) => r.slug === 'security')!

    const taskId = randomUUID()
    const reviewRun = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: '/plan @security Harden auth',
      agentId: 'agy',
      roleId: persistedSecurity.id,
      roleSlug: persistedSecurity.slug,
      roleDisplayName: persistedSecurity.displayName,
      roleCapability: 'read_only',
      rolePersistence: 'persistent',
      turnWriteAccess: 'read_only',
      settingsRevision: session.settingsRevision,
      model: null,
      effort: null,
      commentIds: [],
      expectedCommentsRevision: 0,
    })

    const runningTaskState = {
      protocol: COLLABORATION_PROTOCOL,
      id: taskId,
      sessionId,
      kind: 'plan',
      revision: 2,
      owner: 'codex',
      reviewer: 'agy',
      reviewerRoleId: persistedSecurity.id,
      reviewerRoleSlug: 'security',
      reviewerRoleDisplayName: persistedSecurity.displayName,
      task: 'Harden auth',
      taskMessageId: reviewRun.run.userMessageId,
      stage: 'plan_review',
      actor: 'agy',
      status: 'running',
      automation: 'active',
      openMode: false,
      runId: reviewRun.run.id,
      inputSequence: 1,
      handledInputSequence: 1,
      planVersion: 1,
      discussionRounds: 1,
      reviewCycles: 0,
      repairAttempts: 0,
    }
    db.drizzle
      .insert(collaborationTasks)
      .values({
        id: taskId,
        sessionId,
        active: true,
        stateJson: JSON.stringify(runningTaskState),
        updatedAt: now,
      })
      .run()

    const upgradeRoles = toRoleInputs(session.settings.roles)
    for (let idx = 0; idx < upgradeRoles.length; idx += 1) {
      if (upgradeRoles[idx]!.id === persistedSecurity.id) {
        upgradeRoles[idx] = { ...upgradeRoles[idx]!, capability: 'write' as const }
      }
    }
    const upgradePayload = {
      lead: session.settings.lead,
      roles: upgradeRoles,
    }

    // Active plan_review run blocks read_only -> write upgrade.
    expect(() => db.sessionRepository.saveSettings(sessionId, upgradePayload)).toThrow(
      SessionSettingsConflictError,
    )
    expect(db.conversationRepository.collaboration(sessionId)?.reviewerRoleId).toBe(
      persistedSecurity.id,
    )

    // Complete review run with pending native effects -> still blocked even if task moved to waiting.
    completeRun(db, sessionId, reviewRun.run.id, 'agy', 'Needs revision', 'pending')
    db.drizzle
      .update(collaborationTasks)
      .set({
        stateJson: JSON.stringify({
          ...runningTaskState,
          status: 'waiting',
          automation: 'paused',
          pauseReason: 'user',
        }),
      })
      .where(eq(collaborationTasks.id, taskId))
      .run()

    expect(() => db.sessionRepository.saveSettings(sessionId, upgradePayload)).toThrow(
      SessionSettingsConflictError,
    )

    // Astra XHigh #3: changing ONLY model or effort on an active/unsettled Reviewer must also be rejected.
    const modelOnlyEditPayload = {
      lead: session.settings.lead,
      roles: toRoleInputs(session.settings.roles).map((r) =>
        r.id === persistedSecurity.id
          ? Object.assign({}, r, { model: 'gpt-6.3-astra', effort: 'high' })
          : r,
      ),
    }
    expect(() => db.sessionRepository.saveSettings(sessionId, modelOnlyEditPayload)).toThrow(
      SessionSettingsConflictError,
    )
    expect(db.sessionRepository.find(sessionId)!.settingsRevision).toBe(session.settingsRevision)

    // Settle native effects -> upgrade succeeds and auto-rebinds task reviewer to @advisor.
    db.conversationRepository.recordNativeEffects(reviewRun.run.id, 'settled')
    const saved = db.sessionRepository.saveSettings(sessionId, upgradePayload)
    expect(
      saved.session.settings.roles.find((r) => r.id === persistedSecurity.id)?.capability,
    ).toBe('write')
    const rebound = db.conversationRepository.collaboration(sessionId)!
    expect(rebound.reviewerRoleId).toBe(BUILTIN_ADVISOR_ROLE_ID)
    expect(rebound.reviewer).toBe('claude')
    expect(rebound.reviewerRebindRequired).toBeUndefined()
  })

  it('M4: settles retired role native contexts on retirement and filters only fully settled retired bindings', async () => {
    const { db, sessionId } = await openFixture({
      leadAgentId: 'codex',
      advisorAgentId: 'claude',
    })

    // Seed Lead active native context so we verify Lead is never filtered out.
    const initial = db.sessionRepository.find(sessionId)!
    const leadRun = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Init lead',
      agentId: 'codex',
      roleId: LEAD_ROLE_ID,
      roleSlug: 'lead',
      roleDisplayName: 'Lead',
      roleCapability: 'write',
      rolePersistence: 'persistent',
      turnWriteAccess: 'write',
      settingsRevision: initial.settingsRevision,
      model: null,
      effort: null,
      commentIds: [],
      expectedCommentsRevision: 0,
    })
    completeRun(db, sessionId, leadRun.run.id, 'codex', 'Lead ready', 'settled')

    // Create and retire 40 custom write roles that each accumulated a persistent native context.
    const retiredIds: string[] = []
    for (let batch = 0; batch < 4; batch += 1) {
      const current = db.sessionRepository.find(sessionId)!
      const newRoles = Array.from({ length: 10 }, (_, idx) =>
        makeCustomRole({
          slug: `worker-${batch}-${idx}`,
          capability: 'write',
          agentId: 'codex',
          position: idx + 1,
        }),
      )
      const added = db.sessionRepository.saveSettings(sessionId, {
        lead: current.settings.lead,
        roles: [...toRoleInputs(current.settings.roles), ...newRoles],
      })
      for (const role of newRoles) {
        const run = db.conversationRepository.beginRun({
          sessionId,
          clientMessageId: randomUUID(),
          content: `@${role.slug} work`,
          agentId: 'codex',
          roleId: role.id,
          roleSlug: role.slug,
          roleDisplayName: role.displayName,
          roleCapability: 'write',
          rolePersistence: 'persistent',
          turnWriteAccess: 'write',
          settingsRevision: added.session.settingsRevision,
          model: null,
          effort: null,
          commentIds: [],
          expectedCommentsRevision: db.conversationRepository.read(sessionId).commentsRevision,
        })
        completeRun(db, sessionId, run.run.id, 'codex', 'Worker done', 'settled')
        retiredIds.push(role.id)
      }
      // Retire all 10 roles from this batch.
      const beforeRetire = db.sessionRepository.find(sessionId)!
      db.sessionRepository.saveSettings(sessionId, {
        lead: beforeRetire.settings.lead,
        roles: toRoleInputs(beforeRetire.settings.roles).filter(
          (r) => !newRoles.some((created) => created.id === r.id),
        ),
      })
    }

    // All 40 retired rows are still stored as superseded audit rows, but operational nativeContexts() returns only Lead.
    const rawRows = db.drizzle
      .select()
      .from(nativeAgentContexts)
      .where(eq(nativeAgentContexts.sessionId, sessionId))
      .all()
    expect(rawRows.length).toBe(41)
    for (const retiredId of retiredIds) {
      const row = rawRows.find((r) => r.roleId === retiredId)!
      expect(row.state).toBe('superseded')
      expect(row.nativeSessionId).toBeNull()
      expect(row.continuationState).toBe('ready')
    }
    expect(db.conversationRepository.nativeContexts(sessionId).map((ctx) => ctx.roleId)).toEqual([
      LEAD_ROLE_ID,
    ])

    // Unsettled retired bindings (recovery_required, live nativeSessionId, pending permission, active rebuild) MUST stay visible!
    const recoveryRoleId = retiredIds[0]!
    const liveNativeRoleId = retiredIds[1]!
    const pendingPermRoleId = retiredIds[2]!
    const rebuildingRoleId = retiredIds[3]!

    db.drizzle
      .update(nativeAgentContexts)
      .set({ continuationState: 'recovery_required', recoveryAction: 'rebuild' })
      .where(
        and(
          eq(nativeAgentContexts.sessionId, sessionId),
          eq(nativeAgentContexts.roleId, recoveryRoleId),
        ),
      )
      .run()
    db.drizzle
      .update(nativeAgentContexts)
      .set({ nativeSessionId: 'stale-live-thread' })
      .where(
        and(
          eq(nativeAgentContexts.sessionId, sessionId),
          eq(nativeAgentContexts.roleId, liveNativeRoleId),
        ),
      )
      .run()
    db.drizzle
      .update(nativeAgentContexts)
      .set({
        permissionRequestsJson: JSON.stringify([
          { id: randomUUID(), title: 'Approve command', detail: 'echo ok', createdAt: now },
        ]),
      })
      .where(
        and(
          eq(nativeAgentContexts.sessionId, sessionId),
          eq(nativeAgentContexts.roleId, pendingPermRoleId),
        ),
      )
      .run()
    db.drizzle
      .insert(nativeRebuildOperations)
      .values({
        id: randomUUID(),
        sessionId,
        agentId: 'codex',
        roleId: rebuildingRoleId,
        oldGeneration: 1,
        abandon: false,
        stage: 'preparing',
        nativeWorkState: 'pending',
        messageCount: 1,
        throughSequence: 1,
        createdAt: now,
        updatedAt: now,
      })
      .run()

    const visibleRoleIds = new Set(
      db.conversationRepository.nativeContexts(sessionId).map((ctx) => ctx.roleId),
    )
    expect(visibleRoleIds).toEqual(
      new Set([
        LEAD_ROLE_ID,
        recoveryRoleId,
        liveNativeRoleId,
        pendingPermRoleId,
        rebuildingRoleId,
      ]),
    )
  }, 20_000)

  it('P1 saveLeadModel: allows active-run model/effort updates without resetting native context or active run snapshot, skips no-op revisions, enforces optimistic concurrency, and rejects Side Chats', async () => {
    const { db, sessionId } = await openFixture({ leadAgentId: 'codex' })
    const initial = db.sessionRepository.find(sessionId)!
    const leadRun = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Long running Codex task',
      agentId: 'codex',
      roleId: LEAD_ROLE_ID,
      roleSlug: 'lead',
      roleDisplayName: 'Lead',
      roleCapability: 'write',
      rolePersistence: 'persistent',
      turnWriteAccess: 'write',
      settingsRevision: initial.settingsRevision,
      model: 'gpt-6.2-astra',
      effort: 'medium',
      commentIds: [],
      expectedCommentsRevision: 0,
    })
    db.conversationRepository.applyEvent(sessionId, leadRun.run.id, {
      type: 'session.started',
      agentId: 'codex',
      nativeSessionId: 'codex-live-thread-1',
    })
    db.conversationRepository.applyEvent(sessionId, leadRun.run.id, {
      type: 'turn.started',
      agentId: 'codex',
      turnId: 'turn-live-1',
    })

    // 1. Mid-run saveLeadModel succeeds even while Lead run is active!
    const saved = db.sessionRepository.saveLeadModel({
      sessionId,
      expectedRevision: initial.settingsRevision,
      model: 'gpt-6.3-astra',
      effort: 'high',
    })
    expect(saved.session.settingsRevision).toBe(initial.settingsRevision + 1)
    expect(saved.session.settings.lead.model).toBe('gpt-6.3-astra')
    expect(saved.session.settings.lead.effort).toBe('high')
    expect(saved.session.settings.lead.permissionMode).toBe(initial.settings.lead.permissionMode)

    // Active run keeps its original snapshotted model/effort and native context stays intact.
    const activeRunRow = db.drizzle
      .select()
      .from(agentRuns)
      .where(eq(agentRuns.id, leadRun.run.id))
      .get()!
    expect(activeRunRow.model).toBe('gpt-6.2-astra')
    expect(activeRunRow.effort).toBe('medium')
    const nativeCtx = db.drizzle
      .select()
      .from(nativeAgentContexts)
      .where(
        and(
          eq(nativeAgentContexts.sessionId, sessionId),
          eq(nativeAgentContexts.roleId, LEAD_ROLE_ID),
        ),
      )
      .get()!
    expect(nativeCtx.nativeSessionId).toBe('codex-live-thread-1')
    expect(nativeCtx.bindingGeneration).toBe(1)

    // 2. No-op save does NOT bump settingsRevision.
    const noop = db.sessionRepository.saveLeadModel({
      sessionId,
      expectedRevision: saved.session.settingsRevision,
      model: 'gpt-6.3-astra',
      effort: 'high',
    })
    expect(noop.session.settingsRevision).toBe(saved.session.settingsRevision)

    // 3. Stale expectedRevision throws SessionSettingsConflictError.
    expect(() =>
      db.sessionRepository.saveLeadModel({
        sessionId,
        expectedRevision: initial.settingsRevision,
        model: null,
        effort: null,
      }),
    ).toThrow(SessionSettingsConflictError)

    // 4. Side Chat rejects saveLeadModel.
    const sideChatId = randomUUID()
    db.sessionRepository.create(
      {
        id: sideChatId,
        projectId: initial.projectId,
        title: 'Side chat',
        createdAt: now,
      },
      {
        lead: initial.settings.lead,
        roles: toRoleInputs(initial.settings.roles),
      },
    )
    db.drizzle
      .update(sessions)
      .set({ parentSessionId: sessionId, sideChatOrigin: 'btw', anchorCutoffId: randomUUID() })
      .where(eq(sessions.id, sideChatId))
      .run()
    expect(() =>
      db.sessionRepository.saveLeadModel({
        sessionId: sideChatId,
        model: 'gpt-6.3-astra',
        effort: null,
      }),
    ).toThrow(SessionSettingsConflictError)
  })

  it('P1 getLeadSwitchBlockReason: classifies all 5 block reasons accurately and returns null for awaiting_approval delegation when Lead is settled', async () => {
    const { db, sessionId } = await openFixture({ leadAgentId: 'codex' })
    expect(db.sessionRepository.getLeadSwitchBlockReason(sessionId)).toBeNull()

    // 1. Active Lead run -> active_lead_run
    const leadRun = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Active run',
      agentId: 'codex',
      roleId: LEAD_ROLE_ID,
      roleSlug: 'lead',
      roleDisplayName: 'Lead',
      roleCapability: 'write',
      rolePersistence: 'persistent',
      turnWriteAccess: 'write',
      settingsRevision: 1,
      model: null,
      effort: null,
      commentIds: [],
      expectedCommentsRevision: 0,
    })
    expect(db.sessionRepository.getLeadSwitchBlockReason(sessionId)).toBe('active_lead_run')

    // 2. Settled Lead run with pending native effects -> pending_permission_or_recovery
    completeRun(db, sessionId, leadRun.run.id, 'codex', 'Done', 'pending')
    expect(db.sessionRepository.getLeadSwitchBlockReason(sessionId)).toBe(
      'pending_permission_or_recovery',
    )
    db.conversationRepository.recordNativeEffects(leadRun.run.id, 'settled')
    expect(db.sessionRepository.getLeadSwitchBlockReason(sessionId)).toBeNull()

    // 3. Delegation awaiting_approval while Lead run is settled -> MUST remain null!
    db.drizzle
      .insert(roleDelegations)
      .values({
        id: randomUUID(),
        sessionId,
        parentRunId: leadRun.run.id,
        rootUserMessageId: leadRun.run.userMessageId,
        nativeCallId: 'call-1',
        turnSequenceOrdinal: 0,
        targetRoleId: BUILTIN_ADVISOR_ROLE_ID,
        targetRoleSlug: 'advisor',
        targetRoleDisplayName: 'Chief Advisor',
        targetRoleRevision: 1,
        targetAgentId: 'claude',
        capability: 'read_only',
        turnWriteAccess: 'read_only',
        rolePersistence: 'ephemeral_cold',
        contextMode: 'clean_brief',
        goal: 'Review patch',
        doneCriteria: 'Return review',
        status: 'awaiting_approval',
        createdAt: now,
        updatedAt: now,
      })
      .run()
    expect(db.sessionRepository.getLeadSwitchBlockReason(sessionId)).toBeNull()

    // 4. Queued Lead work -> queued_lead_work
    const queueId = randomUUID()
    db.drizzle
      .insert(conversationQueueOperations)
      .values({
        id: queueId,
        sessionId,
        kind: 'steer',
        state: 'prepared',
        expectedRevision: 1,
        createdAt: now,
        updatedAt: now,
      })
      .run()
    expect(db.sessionRepository.getLeadSwitchBlockReason(sessionId)).toBe('queued_lead_work')
    db.drizzle
      .delete(conversationQueueOperations)
      .where(eq(conversationQueueOperations.id, queueId))
      .run()

    // 5. Active native rebuild -> active_native_rebuild
    const rebuildId = randomUUID()
    db.drizzle
      .insert(nativeRebuildOperations)
      .values({
        id: rebuildId,
        sessionId,
        agentId: 'codex',
        roleId: LEAD_ROLE_ID,
        oldGeneration: 1,
        abandon: false,
        stage: 'preparing',
        nativeWorkState: 'pending',
        messageCount: 1,
        throughSequence: 1,
        createdAt: now,
        updatedAt: now,
      })
      .run()
    expect(db.sessionRepository.getLeadSwitchBlockReason(sessionId)).toBe('active_native_rebuild')
    db.drizzle
      .delete(nativeRebuildOperations)
      .where(eq(nativeRebuildOperations.id, rebuildId))
      .run()

    // 6. Active collaboration workflow -> active_collaboration_workflow
    const taskId = randomUUID()
    db.drizzle
      .insert(collaborationTasks)
      .values({
        id: taskId,
        sessionId,
        active: true,
        stateJson: JSON.stringify({ protocol: COLLABORATION_PROTOCOL, id: taskId }),
        updatedAt: now,
      })
      .run()
    expect(db.sessionRepository.getLeadSwitchBlockReason(sessionId)).toBe(
      'active_collaboration_workflow',
    )
  })

  it('Astra XHigh #1 & #2: unlocks explicitly removed unknown Steer, superseded unknown Rebuild, and confirmed-unstarted not_dispatched auth/quota failure', async () => {
    const { db, sessionId } = await openFixture({ leadAgentId: 'codex', advisorAgentId: 'claude' })
    const initial = db.sessionRepository.find(sessionId)!

    // Establish an active healthy Codex binding first.
    const run1 = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Healthy turn 1',
      agentId: 'codex',
      roleId: LEAD_ROLE_ID,
      roleSlug: 'lead',
      roleDisplayName: 'Lead',
      roleCapability: 'write',
      rolePersistence: 'persistent',
      turnWriteAccess: 'write',
      settingsRevision: initial.settingsRevision,
      model: null,
      effort: null,
      commentIds: [],
      expectedCommentsRevision: 0,
    })
    completeRun(db, sessionId, run1.run.id, 'codex', 'Healthy reply', 'settled')

    // 1. Unknown Steer blocks until explicitly released by a completed remove receipt for the same (sessionId, inputId, targetRunId).
    const bodyInputId = randomUUID()
    const inputId = randomUUID()
    db.drizzle
      .insert(conversationBodyInputs)
      .values({
        id: bodyInputId,
        sessionId,
        clientMessageId: randomUUID(),
        ownerKey: `test-steer-${bodyInputId}`,
        purpose: 'input',
        bytes: 5,
        chars: 5,
        parts: 1,
        sealed: true,
        hash: 'a'.repeat(64),
        createdAt: now,
        updatedAt: now,
      })
      .run()
    db.drizzle
      .insert(collaborationInputs)
      .values({
        id: inputId,
        sessionId,
        anchorRunId: run1.run.id,
        inputId: bodyInputId,
        metadataJson: '{}',
        digest: 'a'.repeat(64),
        actor: 'codex',
        policy: 'immediate_safe_point',
        state: 'cancelled',
        createdAt: now,
        deadline: now,
        queueState: 'removed',
      })
      .run()
    db.drizzle
      .insert(conversationQueueOperations)
      .values({
        id: randomUUID(),
        sessionId,
        inputId,
        targetRunId: run1.run.id,
        kind: 'steer',
        state: 'unknown',
        expectedRevision: 1,
        createdAt: now,
        updatedAt: now,
      })
      .run()
    expect(db.sessionRepository.getLeadSwitchBlockReason(sessionId)).toBe('queued_lead_work')
    db.drizzle
      .insert(conversationQueueOperations)
      .values({
        id: randomUUID(),
        sessionId,
        inputId,
        targetRunId: run1.run.id,
        kind: 'remove',
        state: 'complete',
        expectedRevision: 1,
        createdAt: now,
        updatedAt: now,
      })
      .run()
    expect(db.sessionRepository.getLeadSwitchBlockReason(sessionId)).toBeNull()

    // 2. Superseded Rebuild retaining historical unknown nativeWorkState must NOT block Lead CLI switch.
    db.drizzle
      .insert(nativeRebuildOperations)
      .values({
        id: randomUUID(),
        sessionId,
        agentId: 'codex',
        roleId: LEAD_ROLE_ID,
        oldGeneration: 1,
        abandon: false,
        stage: 'superseded',
        nativeWorkState: 'unknown',
        messageCount: 1,
        throughSequence: 1,
        createdAt: now,
        updatedAt: now,
      })
      .run()
    expect(db.sessionRepository.getLeadSwitchBlockReason(sessionId)).toBeNull()

    // 3. Confirmed-unstarted not_dispatched auth/quota failure (ready + recoveryAction='none' + retained failureKind) unlocks Lead CLI switch!
    const failedRun = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Pre-dispatch quota failure',
      agentId: 'codex',
      roleId: LEAD_ROLE_ID,
      roleSlug: 'lead',
      roleDisplayName: 'Lead',
      roleCapability: 'write',
      rolePersistence: 'persistent',
      turnWriteAccess: 'write',
      settingsRevision: initial.settingsRevision,
      model: null,
      effort: null,
      commentIds: [],
      expectedCommentsRevision: db.conversationRepository.read(sessionId).commentsRevision,
    })
    db.conversationRepository.recordNativeEffects(failedRun.run.id, 'not_dispatched')
    db.conversationRepository.failRun(
      failedRun.run.id,
      'quota_or_rate_limit',
      'Quota exhausted before dispatch',
      false,
    )
    expect(db.sessionRepository.getLeadSwitchBlockReason(sessionId)).toBeNull()
    const switched = db.sessionRepository.saveSettings(sessionId, {
      lead: { ...initial.settings.lead, agentId: 'claude', model: null, effort: null },
      roles: toRoleInputs(initial.settings.roles),
    })
    expect(switched.session.settings.lead.agentId).toBe('claude')
  })

  it('Targeted closure #3: blocks model-only and effort-only edits on implicit default @advisor when native-workflow-v1 omits reviewerRoleId', async () => {
    const { db, sessionId } = await openFixture({ leadAgentId: 'claude', advisorAgentId: 'codex' })
    const initial = db.sessionRepository.find(sessionId)!
    const seeded = db.sessionRepository.saveSettings(sessionId, {
      lead: initial.settings.lead,
      roles: toRoleInputs(initial.settings.roles).map((role) =>
        role.isBuiltin
          ? Object.assign({}, role, { model: 'gpt-6.2-astra', effort: 'medium' })
          : role,
      ),
    }).session
    const taskId = randomUUID()

    // Insert active native-workflow-v1 task with reviewerRoleId OMITTED (defaults to BUILTIN_ADVISOR_ROLE_ID).
    db.drizzle
      .insert(collaborationTasks)
      .values({
        id: taskId,
        sessionId,
        active: true,
        stateJson: JSON.stringify({
          protocol: COLLABORATION_PROTOCOL,
          id: taskId,
          status: 'running',
          stage: 'plan_review',
        }),
        updatedAt: now,
      })
      .run()

    // Model-only edit on @advisor must be rejected with revision unchanged.
    expect(() =>
      db.sessionRepository.saveSettings(sessionId, {
        lead: seeded.settings.lead,
        roles: toRoleInputs(seeded.settings.roles).map((role) =>
          role.isBuiltin ? Object.assign({}, role, { model: 'gpt-6.3-astra' }) : role,
        ),
      }),
    ).toThrow(/review turn finishes/u)
    expect(db.sessionRepository.find(sessionId)!.settingsRevision).toBe(seeded.settingsRevision)

    // Effort-only edit on @advisor must also be rejected.
    expect(() =>
      db.sessionRepository.saveSettings(sessionId, {
        lead: seeded.settings.lead,
        roles: toRoleInputs(seeded.settings.roles).map((role) =>
          role.isBuiltin ? Object.assign({}, role, { effort: 'high' }) : role,
        ),
      }),
    ).toThrow(/review turn finishes/u)
    expect(db.sessionRepository.find(sessionId)!.settingsRevision).toBe(seeded.settingsRevision)

    // Once the workflow settles, editing @advisor model & effort succeeds cleanly.
    db.drizzle
      .update(collaborationTasks)
      .set({
        active: false,
        stateJson: JSON.stringify({
          protocol: COLLABORATION_PROTOCOL,
          id: taskId,
          status: 'complete',
          stage: 'plan_review',
        }),
      })
      .where(eq(collaborationTasks.id, taskId))
      .run()

    const updated = db.sessionRepository.saveSettings(sessionId, {
      lead: seeded.settings.lead,
      roles: toRoleInputs(seeded.settings.roles).map((role) =>
        role.isBuiltin ? Object.assign({}, role, { model: 'gpt-6.3-astra', effort: 'high' }) : role,
      ),
    })
    expect(updated.session.settingsRevision).toBe(seeded.settingsRevision + 1)
    expect(updated.session.settings.roles.find((r) => r.isBuiltin)?.model).toBe('gpt-6.3-astra')
  })
})
