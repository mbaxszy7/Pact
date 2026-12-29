import { eq, sql } from 'drizzle-orm'
import { createHash, randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  BUILTIN_ADVISOR_ROLE_ID,
  defaultBuiltInAdvisorRole,
  LEAD_ROLE_ID,
  type AgentNativeForkBoundary,
  type AgentNativeForkWitness,
  type DefaultSessionSettings,
} from '@pact/contracts'

import { completeForkSide } from './conversation-fork.js'
import { resolvePersistentRoleId } from './conversation-repository/native-control-queries.js'
import { PactDatabase } from './pact-database.js'
import {
  agentEventJournal,
  agentRuns,
  collaborationTasks,
  conversationMessages,
  nativeAgentContexts,
  nativeForkIntents,
  sessionForkOperations,
  sessions,
} from './schema/index.js'
import { projectSessionIssues } from './session-issues.js'
import { SessionSettingsConflictError } from './session-repository.js'

const migrationsFolder = resolve(import.meta.dirname, '../drizzle')
const databases: PactDatabase[] = []
const now = '2026-12-04T12:00:00.000Z'
const hash = (value: string): string => createHash('sha256').update(value).digest('hex')

function expectSqliteAbort(work: () => unknown): void {
  let caught: unknown
  try {
    work()
  } catch (error) {
    caught = error
  }
  expect(caught).toBeDefined()
  const cause = caught instanceof Error && 'cause' in caught ? caught.cause : caught
  const detail = cause instanceof Error ? cause.message : String(cause)
  expect(detail).toMatch(/advisor|CHECK constraint/iu)
}

afterEach(() => {
  for (const db of databases.splice(0)) db.close()
})

describe('Slice 2 persistence: Lead + Custom Roles, (session_id, role_id) isolation, triggers & single-side Fork', () => {
  it('provisions built-in @advisor protection triggers and permits same-CLI Lead + @advisor on baseline schema', async () => {
    const db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
    databases.push(db)

    expect(db.drizzle.all(sql`PRAGMA foreign_key_check`)).toEqual([])
    const triggers = db.drizzle
      .all<{ name: string }>(sql`SELECT name FROM sqlite_master WHERE type = 'trigger'`)
      .map((row) => row.name)
    expect(triggers.some((name) => name.includes('distinct_pair'))).toBe(false)
    expect(triggers).toContain('default_roles_protect_builtin_delete')
    expect(triggers).toContain('default_roles_protect_builtin_update')
    expect(triggers).toContain('session_roles_protect_builtin_delete')
    expect(triggers).toContain('session_roles_protect_builtin_update')

    const sameCliDefaults: DefaultSessionSettings = {
      lead: { agentId: 'claude', model: null, effort: null },
      roles: [defaultBuiltInAdvisorRole('claude')],
    }
    const savedSameCli = db.defaultSessionSettingsRepository.save(sameCliDefaults)
    expect(savedSameCli.settings.lead.agentId).toBe('claude')
    expect(savedSameCli.settings.roles[0]?.agentId).toBe('claude')
  })

  it('physically protects built-in @advisor from direct DELETE/UPDATE while allowing parent Session cascade delete', async () => {
    const db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
    databases.push(db)
    const projectId = randomUUID()
    const sessionId = randomUUID()
    db.projectCatalogRepository.add({
      id: projectId,
      name: 'Triggers',
      directoryPath: '/triggers',
      kind: 'git',
      createdAt: now,
    })
    db.defaultSessionSettingsRepository.save({
      lead: { agentId: 'claude', model: null, effort: null },
      roles: [defaultBuiltInAdvisorRole('claude')],
    })
    db.sessionRepository.create(
      { id: sessionId, projectId, title: 'Protected Advisor', createdAt: now },
      {
        lead: { agentId: 'claude', model: null, effort: null },
        roles: [defaultBuiltInAdvisorRole('claude')],
      },
    )

    // Direct deletion / demotion of built-in @advisor MUST abort at SQLite trigger/CHECK level
    expectSqliteAbort(() =>
      db.drizzle.run(sql`DELETE FROM default_roles WHERE id = ${BUILTIN_ADVISOR_ROLE_ID}`),
    )
    expectSqliteAbort(() =>
      db.drizzle.run(
        sql`UPDATE default_roles SET capability = 'write' WHERE id = ${BUILTIN_ADVISOR_ROLE_ID}`,
      ),
    )
    expectSqliteAbort(() =>
      db.drizzle.run(
        sql`DELETE FROM session_roles WHERE session_id = ${sessionId} AND id = ${BUILTIN_ADVISOR_ROLE_ID}`,
      ),
    )
    expectSqliteAbort(() =>
      db.drizzle.run(
        sql`UPDATE session_roles SET retired_at = ${now} WHERE session_id = ${sessionId} AND id = ${BUILTIN_ADVISOR_ROLE_ID}`,
      ),
    )
    expectSqliteAbort(() =>
      db.drizzle.run(
        sql`UPDATE session_roles SET capability = 'write' WHERE session_id = ${sessionId} AND id = ${BUILTIN_ADVISOR_ROLE_ID}`,
      ),
    )

    // Deleting the parent Session MUST cascade cleanly (trigger checks EXISTS parent session!)
    const sideReceipt = db.conversationRepository.createSideChat({
      origin: 'btw',
      operationId: randomUUID(),
      parentSessionId: sessionId,
    })
    expect(db.sessionRepository.find(sideReceipt.sideChat.id)?.settings.roles).toHaveLength(1)
    expect(() =>
      db.conversationRepository.discardEmptySideChat(sideReceipt.sideChat.id),
    ).not.toThrow()
    expect(db.sessionRepository.find(sideReceipt.sideChat.id)).toBeUndefined()
    expect(() => db.drizzle.delete(sessions).where(eq(sessions.id, sessionId)).run()).not.toThrow()
    expect(db.drizzle.all(sql`PRAGMA foreign_key_check`)).toEqual([])
  })

  it('handles soft-retire + same-slug recreate (I1), role CLI switch generation bump, and post-fork Lead CLI switch without false Fork Error', async () => {
    const db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
    databases.push(db)
    const projectId = randomUUID()
    const sessionId = randomUUID()
    db.projectCatalogRepository.add({
      id: projectId,
      name: 'Roles Lifecycle',
      directoryPath: '/roles-lifecycle',
      kind: 'git',
      createdAt: now,
    })
    const writerIdV1 = randomUUID()
    db.sessionRepository.create(
      { id: sessionId, projectId, title: 'Roles Session', createdAt: now },
      {
        lead: { agentId: 'claude', model: null, effort: null },
        roles: [
          defaultBuiltInAdvisorRole('claude'),
          {
            id: writerIdV1,
            slug: 'frontend',
            isBuiltin: false,
            displayName: 'Frontend V1',
            specialty: 'React components',
            capability: 'write',
            writeScope: ['apps/desktop/src/renderer/**'],
            agentId: 'claude',
            model: null,
            effort: null,
            instructions: 'Keep UI minimal.',
            position: 1,
          },
        ],
      },
    )

    const createdFrontendRoleId = db.sessionRepository
      .find(sessionId)!
      .settings.roles.find((r) => r.slug === 'frontend')!.id

    // Establish persistent runs for BOTH Lead (claude) and @frontend V1 (same CLI: claude!)
    const leadStart = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Lead task',
      expectedCommentsRevision: 0,
      commentIds: [],
      agentId: 'claude',
      roleId: LEAD_ROLE_ID,
      roleSlug: LEAD_ROLE_ID,
      roleDisplayName: 'Lead',
      roleCapability: 'write',
      rolePersistence: 'persistent',
      turnWriteAccess: 'write',
      settingsRevision: 1,
      model: null,
      effort: null,
    })
    db.conversationRepository.applyEvent(sessionId, leadStart.run.id, {
      agentId: 'claude',
      type: 'session.started',
      nativeSessionId: 'native-lead-1',
    })
    db.conversationRepository.applyEvent(sessionId, leadStart.run.id, {
      agentId: 'claude',
      type: 'turn.started',
      turnId: 'lead-turn-1',
    })
    db.conversationRepository.applyEvent(sessionId, leadStart.run.id, {
      agentId: 'claude',
      type: 'text.completed',
      turnId: 'lead-turn-1',
      outputId: 'lead-out-1',
      text: 'Lead done',
    })
    db.conversationRepository.applyEvent(sessionId, leadStart.run.id, {
      agentId: 'claude',
      type: 'turn.completed',
      turnId: 'lead-turn-1',
      outcome: 'completed',
    })
    db.conversationRepository.recordNativeEffects(leadStart.run.id, 'settled')

    const draftsAfterLead = db.conversationRepository.readPage({ scope: 'drafts', sessionId })
    const frontendStart = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Frontend work',
      expectedCommentsRevision:
        draftsAfterLead.scope === 'drafts' ? draftsAfterLead.commentsRevision : 0,
      commentIds: [],
      agentId: 'claude',
      roleId: createdFrontendRoleId,
      roleSlug: 'frontend',
      roleDisplayName: 'Frontend V1',
      roleCapability: 'write',
      rolePersistence: 'persistent',
      turnWriteAccess: 'write',
      settingsRevision: 1,
      model: null,
      effort: null,
    })
    db.conversationRepository.applyEvent(sessionId, frontendStart.run.id, {
      agentId: 'claude',
      type: 'session.started',
      nativeSessionId: 'native-frontend-v1',
    })
    db.conversationRepository.applyEvent(sessionId, frontendStart.run.id, {
      agentId: 'claude',
      type: 'turn.started',
      turnId: 'fe-turn-1',
    })
    db.conversationRepository.applyEvent(sessionId, frontendStart.run.id, {
      agentId: 'claude',
      type: 'text.completed',
      turnId: 'fe-turn-1',
      outputId: 'fe-out-1',
      text: 'Frontend V1 done',
    })
    db.conversationRepository.applyEvent(sessionId, frontendStart.run.id, {
      agentId: 'claude',
      type: 'turn.completed',
      turnId: 'fe-turn-1',
      outcome: 'completed',
    })
    db.conversationRepository.recordNativeEffects(frontendStart.run.id, 'settled')

    // Both same-CLI persistent roles must coexist independently in native_agent_contexts!
    expect(
      db.conversationRepository.nativeContext(sessionId, 'claude', LEAD_ROLE_ID)?.nativeSessionId,
    ).toBe('native-lead-1')
    expect(
      db.conversationRepository.nativeContext(sessionId, 'claude', createdFrontendRoleId)
        ?.nativeSessionId,
    ).toBe('native-frontend-v1')

    // Soft-retire @frontend V1, then create fresh @frontend V2 with a new UUID
    db.sessionRepository.saveSettings(sessionId, {
      lead: { agentId: 'claude', model: null, effort: null },
      roles: [defaultBuiltInAdvisorRole('claude')],
    })
    const writerIdV2 = randomUUID()
    db.sessionRepository.saveSettings(sessionId, {
      lead: { agentId: 'claude', model: null, effort: null },
      roles: [
        defaultBuiltInAdvisorRole('claude'),
        {
          id: writerIdV2,
          slug: 'frontend',
          isBuiltin: false,
          displayName: 'Frontend V2',
          specialty: 'New React architecture',
          capability: 'write',
          writeScope: ['apps/desktop/src/renderer/**'],
          agentId: 'codex',
          model: null,
          effort: null,
          instructions: 'V2 instructions.',
          position: 1,
        },
      ],
    })

    // Historical run & message still preserve original Frontend V1 role_id & display name
    const historicalRun = db.conversationRepository.findRun(frontendStart.run.id)!
    expect(historicalRun.roleId).toBe(createdFrontendRoleId)
    expect(historicalRun.roleDisplayName).toBe('Frontend V1')
    const currentSession = db.sessionRepository.find(sessionId)!
    expect(currentSession.settings.roles.find((r) => r.slug === 'frontend')?.id).toBe(writerIdV2)

    // Fork at Lead reply: single-side Lead Fork, concurrent @advisor edit invalidates stale selection
    const leadReply = db.conversationRepository
      .read(sessionId)
      .messages.find((m) => m.runId === leadStart.run.id && m.role === 'assistant')!
    const staleSelection = db.conversationRepository.selectForkSource(
      sessionId,
      leadReply.id,
      currentSession.settings,
      currentSession.settingsRevision,
    )
    expect(staleSelection.leadAgentId).toBe('claude')

    // Edit @advisor concurrently -> bumps settings_revision -> stale fork confirmation MUST fail
    db.sessionRepository.saveSettings(sessionId, {
      lead: currentSession.settings.lead,
      roles: currentSession.settings.roles.map((r) =>
        r.id === BUILTIN_ADVISOR_ROLE_ID
          ? Object.assign({}, r, {
              displayName: 'Principal Advisor',
              instructions: 'Updated instructions',
            })
          : r,
      ),
    })
    const boundary: AgentNativeForkBoundary = {
      nativeSessionId: 'native-lead-1',
      nativeCutId: 'lead-turn-1',
      nativeTurnId: 'lead-turn-1',
      bindingGeneration: 1,
      throughSequence: leadReply.sequence,
      deliveryCursor: 0,
      prefixHash: hash('lead-prefix'),
      prefixRecords: 2,
      prefixBytes: 64,
    }
    expect(() =>
      db.conversationRepository.commitFork(randomUUID(), staleSelection, { claude: boundary }, []),
    ).toThrow(/settings changed/i)

    // Re-select with latest settingsRevision and commit 1-side Lead Fork
    const updatedSource = db.sessionRepository.find(sessionId)!
    db.sessionRepository.setDelegationPolicy(sessionId, {
      autoApproveReadOnlyDelegations: true,
      delegationLimitDisabled: true,
      autoApproveWriteGrants: [{ roleId: writerIdV2, definitionRevision: 1, agentId: 'codex' }],
    })
    const freshSelection = db.conversationRepository.selectForkSource(
      sessionId,
      leadReply.id,
      updatedSource.settings,
      updatedSource.settingsRevision,
    )
    const forkOp = db.conversationRepository.commitFork(
      randomUUID(),
      freshSelection,
      { claude: boundary },
      [],
    )
    expect(forkOp.sides).toHaveLength(1)
    expect(forkOp.sides[0]?.agentId).toBe('claude')

    // Forked session cloned active roles AND reset all delegation policy grants/flags!
    const forkedSession = db.sessionRepository.find(forkOp.sessionId)!
    expect(forkedSession.settings.roles.map((r) => r.slug)).toEqual(['advisor', 'frontend'])
    expect(forkedSession.settings.roles[0]?.displayName).toBe('Principal Advisor')
    const forkedPolicy = db.sessionRepository.readDelegationPolicy(forkOp.sessionId)
    expect(forkedPolicy).toEqual({
      autoApproveReadOnlyDelegations: false,
      autoApproveWriteGrants: [],
      delegationLimitDisabled: false,
    })

    // Complete 1-side Lead Fork witness
    const witness: AgentNativeForkWitness = {
      version: 'pact-native-fork-v1',
      sourceNativeSessionId: 'native-lead-1',
      nativeSessionId: 'native-fork-lead-1',
      sourceCutId: 'lead-turn-1',
      sourcePrefixHash: boundary.prefixHash,
      candidatePrefixHash: boundary.prefixHash,
      idMap: [['lead-turn-1', 'lead-turn-1']],
      model: null,
      effort: null,
      permissionMode: 'ask',
      initializedAt: now,
      initializedPrefixHash: hash('fork-init'),
      initializedPrefixBytes: 64,
      initializedPrefixRecords: 2,
    }
    db.conversationRepository.updateForkIntent(forkOp.sessionId, forkOp.id, 'claude', {
      nativeSessionId: 'native-fork-lead-1',
      witnessJson: JSON.stringify(witness),
      nativeWorkState: 'settled',
    })
    const completedFork = db.conversationRepository.completeForkSide(
      forkOp.sessionId,
      forkOp.id,
      'claude',
      'native-fork-lead-1',
      witness,
    )
    expect(completedFork.forkOperation?.ready).toBe(true)

    // Switch Lead CLI on the ready forked session (claude -> codex):
    // binding_generation increments to 2, native_session_id clears to NULL, and session MUST NOT become a Fork Error!
    db.sessionRepository.saveSettings(forkOp.sessionId, {
      lead: { agentId: 'codex', model: null, effort: null },
      roles: forkedSession.settings.roles,
    })
    const postSwitchCtx = db.conversationRepository.nativeContext(
      forkOp.sessionId,
      'codex',
      LEAD_ROLE_ID,
    )
    expect(postSwitchCtx?.bindingGeneration).toBe(2)
    expect(postSwitchCtx?.nativeSessionId).toBeUndefined()
    expect(db.conversationRepository.forkOperation(forkOp.sessionId)?.ready).toBe(true)
    expect(db.sessionRepository.find(forkOp.sessionId)?.activity.state).not.toBe('error')

    // Side Chat remains strictly immutable on settings
    const side = db.conversationRepository.createSideChat({
      origin: 'btw',
      operationId: randomUUID(),
      parentSessionId: forkOp.sessionId,
    })
    expect(() =>
      db.sessionRepository.saveSettings(side.sideChat.id, {
        lead: { agentId: 'claude', model: null, effort: null },
        roles: [defaultBuiltInAdvisorRole('claude')],
      }),
    ).toThrow(SessionSettingsConflictError)
  })

  it('isolates ephemeral_cold runs (I3), allows same-CLI dual visible replies per userMessageId (I10), and verifies indexed EXPLAIN QUERY PLAN', async () => {
    const db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
    databases.push(db)
    const projectId = randomUUID()
    const sessionId = randomUUID()
    db.projectCatalogRepository.add({
      id: projectId,
      name: 'Cold Isolation & I10',
      directoryPath: '/cold-i10',
      kind: 'git',
      createdAt: now,
    })
    db.sessionRepository.create(
      { id: sessionId, projectId, title: 'Same CLI Session', createdAt: now },
      {
        lead: { agentId: 'claude', model: null, effort: null },
        roles: [defaultBuiltInAdvisorRole('claude')],
      },
    )

    // 1. Ephemeral cold @advisor run MUST NOT create/mutate native_agent_contexts
    const advisorStart = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Ask advisor',
      expectedCommentsRevision: 0,
      commentIds: [],
      agentId: 'claude',
      roleId: BUILTIN_ADVISOR_ROLE_ID,
      roleSlug: 'advisor',
      roleDisplayName: 'Chief Advisor',
      roleCapability: 'read_only',
      rolePersistence: 'ephemeral_cold',
      turnWriteAccess: 'read_only',
      settingsRevision: 1,
      model: null,
      effort: null,
    })
    db.conversationRepository.applyEvent(sessionId, advisorStart.run.id, {
      agentId: 'claude',
      type: 'session.started',
      nativeSessionId: 'ephemeral-claude-session',
    })
    db.conversationRepository.applyEvent(sessionId, advisorStart.run.id, {
      agentId: 'claude',
      type: 'turn.started',
      turnId: 'advisor-turn-1',
    })
    db.conversationRepository.applyEvent(sessionId, advisorStart.run.id, {
      agentId: 'claude',
      type: 'text.completed',
      turnId: 'advisor-turn-1',
      outputId: 'advisor-out-1',
      text: 'Advisor critique',
    })
    expect(db.conversationRepository.ownsNativeControl(advisorStart.run.id)).toBe(true)
    expect(db.conversationRepository.nativeContexts(sessionId)).toEqual([])

    // Cold run with uncertain write effects projects into its own SessionIssues bucket without mutating Lead,
    // while read-only cold runs stay quiet above Composer (M2).
    const coldRunRow = db.conversationRepository.findRun(advisorStart.run.id)!
    const quietReadOnlyIssues = projectSessionIssues(
      sessionId,
      [],
      [
        {
          ...coldRunRow,
          status: 'interrupted',
          nativeEffectsState: 'unknown',
          dispatchPhase: 'possibly_sent',
        },
      ],
      [],
      [],
      [],
      { activeRoleIds: [LEAD_ROLE_ID, BUILTIN_ADVISOR_ROLE_ID] },
    )
    expect(quietReadOnlyIssues.agents).toEqual([])
    const projectedIssues = projectSessionIssues(
      sessionId,
      [],
      [
        {
          ...coldRunRow,
          turnWriteAccess: 'write',
          status: 'interrupted',
          nativeEffectsState: 'unknown',
          dispatchPhase: 'possibly_sent',
        },
      ],
      [],
      [],
      [],
      { activeRoleIds: [LEAD_ROLE_ID, BUILTIN_ADVISOR_ROLE_ID] },
    )
    expect(projectedIssues.agents).toHaveLength(1)
    expect(projectedIssues.agents[0]?.runId).toBe(advisorStart.run.id)

    db.conversationRepository.applyEvent(sessionId, advisorStart.run.id, {
      agentId: 'claude',
      type: 'turn.completed',
      turnId: 'advisor-turn-1',
      outcome: 'completed',
    })
    db.conversationRepository.recordNativeEffects(advisorStart.run.id, 'settled')

    // 2. I10: Two visible assistant replies for the SAME (user_message_id, agent_id='claude') with distinct run_id MUST succeed!
    const secondRunId = randomUUID()
    db.drizzle
      .insert(agentRuns)
      .values({
        contextMode: 'incremental_handoff' as const,
        id: secondRunId,
        sessionId,
        userMessageId: advisorStart.run.userMessageId,
        agentId: 'claude',
        roleId: LEAD_ROLE_ID,
        roleSlug: LEAD_ROLE_ID,
        roleDisplayName: 'Lead',
        roleCapability: 'write',
        rolePersistence: 'persistent',
        turnWriteAccess: 'write',
        status: 'running',
        attemptCount: 1,
        settingsRevision: 1,
        createdAt: new Date(Date.now() + 1_000).toISOString(),
        updatedAt: new Date(Date.now() + 1_000).toISOString(),
      })
      .run()
    db.conversationRepository.applyEvent(sessionId, secondRunId, {
      agentId: 'claude',
      type: 'session.started',
      nativeSessionId: 'lead-resume-session',
    })
    db.conversationRepository.applyEvent(sessionId, secondRunId, {
      agentId: 'claude',
      type: 'text.completed',
      turnId: 'lead-resume-turn',
      outputId: 'lead-resume-out',
      text: 'Lead synthesized answer',
    })
    const replies = db.drizzle
      .select()
      .from(conversationMessages)
      .where(eq(conversationMessages.sessionId, sessionId))
      .all()
      .filter((m) => m.role === 'assistant')
    expect(replies).toHaveLength(2)
    expect(new Set(replies.map((r) => r.runId)).size).toBe(2)

    // 3. EXPLAIN QUERY PLAN on hot role-keyed queries MUST use indexes (no full table scan)
    const explain = (query: ReturnType<typeof sql>) =>
      db.drizzle
        .all<{ detail: string }>(query)
        .map((row) => row.detail)
        .join('\n')

    const ctxPlan = explain(sql`
      EXPLAIN QUERY PLAN
      SELECT * FROM native_agent_contexts WHERE session_id = ${sessionId} AND role_id = ${LEAD_ROLE_ID}
    `)
    expect(ctxPlan).toMatch(/SEARCH native_agent_contexts USING (?:INDEX|PRIMARY KEY)/u)

    const rolePlan = explain(sql`
      EXPLAIN QUERY PLAN
      SELECT * FROM session_roles WHERE session_id = ${sessionId} AND retired_at IS NULL
    `)
    expect(rolePlan).toMatch(/SEARCH session_roles USING INDEX/u)

    const delPlan = explain(sql`
      EXPLAIN QUERY PLAN
      SELECT * FROM role_delegations WHERE session_id = ${sessionId} AND status = 'awaiting_approval'
    `)
    expect(delPlan).toMatch(/SEARCH role_delegations USING INDEX/u)
  })

  it('enforces Slice 2 review regression guards: cold isolation, 1-CLI handoff, multi-run visibility, cold recovery, legacy fork, and write->read_only downgrade', async () => {
    const db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
    databases.push(db)
    const projectId = randomUUID()
    const sessionId = randomUUID()
    db.projectCatalogRepository.add({
      id: projectId,
      name: 'Regression Guards',
      directoryPath: '/guards',
      kind: 'git',
      createdAt: now,
    })
    db.sessionRepository.create(
      { id: sessionId, projectId, title: 'Single-CLI Session', createdAt: now },
      {
        lead: { agentId: 'claude', model: null, effort: null },
        roles: [defaultBuiltInAdvisorRole('claude')],
      },
    )

    // Seed 2 completed Lead turns on claude + an unseen workspace.checkpoint_restored event
    const commentsRev = () => db.conversationRepository.read(sessionId).commentsRevision
    const leadTurn1 = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Lead question 1',
      expectedCommentsRevision: commentsRev(),
      commentIds: [],
      agentId: 'claude',
      roleId: LEAD_ROLE_ID,
      roleSlug: LEAD_ROLE_ID,
      roleDisplayName: 'Lead',
      roleCapability: 'write',
      rolePersistence: 'persistent',
      turnWriteAccess: 'write',
      settingsRevision: 1,
      model: null,
      effort: null,
    })
    db.conversationRepository.applyEvent(sessionId, leadTurn1.run.id, {
      agentId: 'claude',
      type: 'session.started',
      nativeSessionId: 'native-lead-1',
    })
    db.conversationRepository.applyEvent(sessionId, leadTurn1.run.id, {
      agentId: 'claude',
      type: 'turn.started',
      turnId: 'lead-t1',
    })
    db.conversationRepository.applyEvent(sessionId, leadTurn1.run.id, {
      agentId: 'claude',
      type: 'text.completed',
      turnId: 'lead-t1',
      outputId: 'lead-o1',
      text: 'Lead answer 1',
    })
    db.conversationRepository.applyEvent(sessionId, leadTurn1.run.id, {
      agentId: 'claude',
      type: 'turn.completed',
      turnId: 'lead-t1',
      outcome: 'completed',
    })
    db.conversationRepository.recordNativeEffects(leadTurn1.run.id, 'settled')

    const leadTurn2 = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Lead question 2',
      expectedCommentsRevision: commentsRev(),
      commentIds: [],
      agentId: 'claude',
      roleId: LEAD_ROLE_ID,
      roleSlug: LEAD_ROLE_ID,
      roleDisplayName: 'Lead',
      roleCapability: 'write',
      rolePersistence: 'persistent',
      turnWriteAccess: 'write',
      settingsRevision: 1,
      model: null,
      effort: null,
    })
    db.conversationRepository.applyEvent(sessionId, leadTurn2.run.id, {
      agentId: 'claude',
      type: 'turn.started',
      turnId: 'lead-t2',
    })
    db.conversationRepository.applyEvent(sessionId, leadTurn2.run.id, {
      agentId: 'claude',
      type: 'text.completed',
      turnId: 'lead-t2',
      outputId: 'lead-o2',
      text: 'Lead answer 2',
    })
    db.conversationRepository.applyEvent(sessionId, leadTurn2.run.id, {
      agentId: 'claude',
      type: 'turn.completed',
      turnId: 'lead-t2',
      outcome: 'completed',
    })
    db.conversationRepository.recordNativeEffects(leadTurn2.run.id, 'settled')

    const restoreCheckpointId = randomUUID()
    db.drizzle
      .insert(agentEventJournal)
      .values({
        sessionId,
        runId: `checkpoint_restore:${restoreCheckpointId}`,
        sequence: 999,
        eventType: 'workspace.checkpoint_restored',
        payload: JSON.stringify({
          checkpointId: restoreCheckpointId,
          appliedFileCount: 1,
          files: [{ path: 'src/a.ts', action: 'restore' }],
        }),
        createdAt: now,
      })
      .run()

    // Guard #2: 1-CLI @advisor cold run 1 handoff includes both Lead Q&As
    const advRange1 = db.conversationRepository.handoffRange(
      sessionId,
      'claude',
      BUILTIN_ADVISOR_ROLE_ID,
      'ephemeral_cold',
    )
    expect(advRange1.afterSequence).toBe(-1)
    const advPage1 = db.conversationRepository.readHandoffPage(
      sessionId,
      'claude',
      advRange1.afterSequence,
      advRange1.throughSequence,
      BUILTIN_ADVISOR_ROLE_ID,
      'ephemeral_cold',
    )
    expect(advPage1.messages.map((m) => m.content)).toEqual([
      'Lead question 1',
      'Lead answer 1',
      'Lead question 2',
      'Lead answer 2',
    ])

    // Complete 1st @advisor cold run
    const advRun1 = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Advisor prompt 1',
      expectedCommentsRevision: commentsRev(),
      commentIds: [],
      agentId: 'claude',
      roleId: BUILTIN_ADVISOR_ROLE_ID,
      roleSlug: 'advisor',
      roleDisplayName: 'Chief Advisor',
      roleCapability: 'read_only',
      rolePersistence: 'ephemeral_cold',
      turnWriteAccess: 'read_only',
      settingsRevision: 1,
      model: null,
      effort: null,
    })
    db.conversationRepository.applyEvent(sessionId, advRun1.run.id, {
      agentId: 'claude',
      type: 'turn.started',
      turnId: 'adv-t1',
    })
    db.conversationRepository.applyEvent(sessionId, advRun1.run.id, {
      agentId: 'claude',
      type: 'text.completed',
      turnId: 'adv-t1',
      outputId: 'adv-o1',
      text: 'Advisor critique 1',
    })
    db.conversationRepository.applyEvent(sessionId, advRun1.run.id, {
      agentId: 'claude',
      type: 'turn.completed',
      turnId: 'adv-t1',
      outcome: 'completed',
    })
    db.conversationRepository.recordNativeEffects(advRun1.run.id, 'settled')

    // Guard #2 (2nd cold run): handoff includes both Lead turns AND 1st @advisor turn
    const advRange2 = db.conversationRepository.handoffRange(
      sessionId,
      'claude',
      BUILTIN_ADVISOR_ROLE_ID,
      'ephemeral_cold',
    )
    expect(advRange2.afterSequence).toBe(-1)
    const advPage2 = db.conversationRepository.readHandoffPage(
      sessionId,
      'claude',
      advRange2.afterSequence,
      advRange2.throughSequence,
      BUILTIN_ADVISOR_ROLE_ID,
      'ephemeral_cold',
    )
    expect(advPage2.messages.map((m) => m.content)).toEqual([
      'Lead question 1',
      'Lead answer 1',
      'Lead question 2',
      'Lead answer 2',
      'Advisor prompt 1',
      'Advisor critique 1',
    ])

    // Guard #1b: interruptRun on a cold @advisor run leaves Lead's native_agent_contexts untouched
    const advInterruptRun = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Advisor prompt interrupted',
      expectedCommentsRevision: commentsRev(),
      commentIds: [],
      agentId: 'claude',
      roleId: BUILTIN_ADVISOR_ROLE_ID,
      roleSlug: 'advisor',
      roleDisplayName: 'Chief Advisor',
      roleCapability: 'read_only',
      rolePersistence: 'ephemeral_cold',
      turnWriteAccess: 'read_only',
      settingsRevision: 1,
      model: null,
      effort: null,
    })
    db.conversationRepository.interruptRun(advInterruptRun.run.id, false)
    db.conversationRepository.recordNativeEffects(advInterruptRun.run.id, 'settled')
    const leadCtxAfterInterrupt = db.drizzle
      .select()
      .from(nativeAgentContexts)
      .where(eq(nativeAgentContexts.sessionId, sessionId))
      .all()
    expect(leadCtxAfterInterrupt).toHaveLength(1)
    expect(leadCtxAfterInterrupt[0]).toMatchObject({
      roleId: LEAD_ROLE_ID,
      state: 'active',
      continuationState: 'ready',
      nativeSessionId: 'native-lead-1',
      workspaceSyncJournalSeq: -1,
      deliveredCutoffIdsJson: null,
    })
    expect(
      db.conversationRepository.unseenWorkspaceStateEvents(sessionId, 'claude', 1, {
        roleId: LEAD_ROLE_ID,
      }).events,
    ).toHaveLength(1)

    // Guard #3: Same user_message_id + same roleId ('lead' and 'builtin:advisor') keeps BOTH completed replies visible
    const leadSecondSameUserId = randomUUID()
    db.drizzle
      .insert(agentRuns)
      .values({
        contextMode: 'incremental_handoff' as const,
        id: leadSecondSameUserId,
        sessionId,
        userMessageId: leadTurn2.run.userMessageId,
        agentId: 'claude',
        roleId: LEAD_ROLE_ID,
        roleSlug: LEAD_ROLE_ID,
        roleDisplayName: 'Lead',
        roleCapability: 'write',
        rolePersistence: 'persistent',
        turnWriteAccess: 'write',
        status: 'running',
        attemptCount: 1,
        settingsRevision: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      })
      .run()
    const leadDeltaPatch = db.conversationRepository.applyEvent(sessionId, leadSecondSameUserId, {
      agentId: 'claude',
      type: 'text.delta',
      turnId: 'lead-t2-resume',
      outputId: 'lead-o2-resume',
      text: 'Lead follow-up summary',
    })
    expect(leadDeltaPatch.messages).toHaveLength(1)
    expect(leadDeltaPatch.removedMessageIds ?? []).toEqual([])
    const leadResumeDone = db.conversationRepository.applyEvent(sessionId, leadSecondSameUserId, {
      agentId: 'claude',
      type: 'turn.completed',
      turnId: 'lead-t2-resume',
      outcome: 'completed',
    })
    expect(leadResumeDone.removedMessageIds ?? []).toEqual([])
    db.conversationRepository.recordNativeEffects(leadSecondSameUserId, 'settled')

    const visibleLeadRepliesForMsg2 = db.drizzle
      .select()
      .from(conversationMessages)
      .where(eq(conversationMessages.replyToMessageId, leadTurn2.run.userMessageId))
      .all()
      .filter((m) => m.role === 'assistant' && m.roleId === LEAD_ROLE_ID)
    expect(visibleLeadRepliesForMsg2).toHaveLength(2)
    expect(visibleLeadRepliesForMsg2.every((m) => m.isVisible && m.state === 'complete')).toBe(true)

    const advSecondSameUserId = randomUUID()
    db.drizzle
      .insert(agentRuns)
      .values({
        contextMode: 'incremental_handoff' as const,
        id: advSecondSameUserId,
        sessionId,
        userMessageId: advRun1.run.userMessageId,
        agentId: 'claude',
        roleId: BUILTIN_ADVISOR_ROLE_ID,
        roleSlug: 'advisor',
        roleDisplayName: 'Chief Advisor',
        roleCapability: 'read_only',
        rolePersistence: 'ephemeral_cold',
        turnWriteAccess: 'read_only',
        status: 'running',
        attemptCount: 1,
        settingsRevision: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      })
      .run()
    const advDeltaPatch = db.conversationRepository.applyEvent(sessionId, advSecondSameUserId, {
      agentId: 'claude',
      type: 'text.delta',
      turnId: 'adv-t1-second',
      outputId: 'adv-o1-second',
      text: 'Advisor follow-up critique',
    })
    expect(advDeltaPatch.messages).toHaveLength(1)
    expect(advDeltaPatch.removedMessageIds ?? []).toEqual([])
    const advSecondDone = db.conversationRepository.applyEvent(sessionId, advSecondSameUserId, {
      agentId: 'claude',
      type: 'turn.completed',
      turnId: 'adv-t1-second',
      outcome: 'completed',
    })
    expect(advSecondDone.removedMessageIds ?? []).toEqual([])
    db.conversationRepository.recordNativeEffects(advSecondSameUserId, 'settled')

    const visibleAdvRepliesForAdv1 = db.drizzle
      .select()
      .from(conversationMessages)
      .where(eq(conversationMessages.replyToMessageId, advRun1.run.userMessageId))
      .all()
      .filter((m) => m.role === 'assistant' && m.roleId === BUILTIN_ADVISOR_ROLE_ID)
    expect(visibleAdvRepliesForAdv1).toHaveLength(2)
    expect(visibleAdvRepliesForAdv1.every((m) => m.isVisible && m.state === 'complete')).toBe(true)

    // Guard #4a: Unconfirmed cold run blocks input, abandonColdUnacknowledgedRun unblocks without touching native_agent_contexts
    const coldStuck = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Cold possibly sent',
      expectedCommentsRevision: commentsRev(),
      commentIds: [],
      agentId: 'claude',
      roleId: BUILTIN_ADVISOR_ROLE_ID,
      roleSlug: 'advisor',
      roleDisplayName: 'Chief Advisor',
      roleCapability: 'read_only',
      rolePersistence: 'ephemeral_cold',
      turnWriteAccess: 'read_only',
      settingsRevision: 1,
      model: null,
      effort: null,
    })
    db.conversationRepository.recordDispatch(coldStuck.run.id, 'possibly_sent')
    db.conversationRepository.failRun(
      coldStuck.run.id,
      'unknown_delivery',
      'Cold delivery unknown',
      true,
    )
    expect(db.conversationRepository.nativeRecoveryBlocksInput(sessionId, 'strict')).toBe(true)
    db.conversationRepository.abandonColdUnacknowledgedRun({
      sessionId,
      runId: coldStuck.run.id,
      agentId: 'claude',
      abandon: true,
    })
    expect(db.conversationRepository.nativeRecoveryBlocksInput(sessionId, 'strict')).toBe(false)
    expect(
      db.drizzle
        .select()
        .from(nativeAgentContexts)
        .where(eq(nativeAgentContexts.sessionId, sessionId))
        .all()
        .map((c) => c.roleId),
    ).toEqual([LEAD_ROLE_ID])

    // Guard #5: Custom write role runs 1 turn, then downgrades write -> read_only -> resets native_agent_contexts & increments generation
    const currentSession = db.sessionRepository.find(sessionId)!
    const customRoleId = randomUUID()
    db.sessionRepository.saveSettings(sessionId, {
      lead: currentSession.settings.lead,
      roles: [
        ...currentSession.settings.roles,
        {
          id: customRoleId,
          slug: 'frontend',
          isBuiltin: false,
          definitionRevision: 1,
          displayName: 'Frontend',
          specialty: 'UI implementation',
          capability: 'write',
          writeScope: ['apps/desktop/src'],
          agentId: 'claude',
          model: null,
          effort: null,
          instructions: 'Work on frontend files.',
          position: 1,
          retiredAt: null,
        },
      ],
    })
    const addedRoleSession = db.sessionRepository.find(sessionId)!
    const customRun = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Custom write run',
      expectedCommentsRevision: commentsRev(),
      commentIds: [],
      agentId: 'claude',
      roleId: customRoleId,
      roleSlug: 'frontend',
      roleDisplayName: 'Frontend',
      roleCapability: 'write',
      rolePersistence: 'persistent',
      turnWriteAccess: 'write',
      settingsRevision: addedRoleSession.settingsRevision,
      model: null,
      effort: null,
    })
    db.conversationRepository.applyEvent(sessionId, customRun.run.id, {
      agentId: 'claude',
      type: 'session.started',
      nativeSessionId: 'native-frontend-1',
    })
    db.conversationRepository.applyEvent(sessionId, customRun.run.id, {
      agentId: 'claude',
      type: 'turn.completed',
      turnId: 'fe-t1',
      outcome: 'completed',
    })
    db.conversationRepository.recordNativeEffects(customRun.run.id, 'settled')
    expect(
      db.conversationRepository.nativeContext(sessionId, 'claude', customRoleId),
    ).toMatchObject({
      nativeSessionId: 'native-frontend-1',
      bindingGeneration: 1,
    })

    const downgradedRoles = []
    for (const r of addedRoleSession.settings.roles) {
      downgradedRoles.push(
        r.id === customRoleId ? { ...r, capability: 'read_only' as const, writeScope: null } : r,
      )
    }
    db.sessionRepository.saveSettings(sessionId, {
      lead: addedRoleSession.settings.lead,
      roles: downgradedRoles,
    })
    const downgradedCtx = db.drizzle
      .select()
      .from(nativeAgentContexts)
      .where(
        sql`${nativeAgentContexts.sessionId} = ${sessionId} AND ${nativeAgentContexts.roleId} = ${customRoleId}`,
      )
      .get()
    expect(downgradedCtx).toMatchObject({
      nativeSessionId: null,
      bindingGeneration: 2,
      state: 'superseded',
    })
    const headerPage = db.conversationRepository.readPage({ scope: 'messages', sessionId })
    if (headerPage.scope !== 'messages') throw new Error('Expected messages page')
    expect((headerPage.header.nativeContexts ?? []).map((c) => c.roleId)).toEqual([LEAD_ROLE_ID])

    // Guard #4b: Legacy 2-side unfinished fork completeForkSide writes 'legacy:<agentId>', never 'builtin:advisor'
    const legacyForkSessionId = randomUUID()
    db.sessionRepository.create(
      { id: legacyForkSessionId, projectId, title: 'Legacy 2-Side Fork', createdAt: now },
      {
        lead: { agentId: 'claude', model: null, effort: null },
        roles: [defaultBuiltInAdvisorRole('codex')],
      },
    )
    const forkOpId = randomUUID()
    const boundary: AgentNativeForkBoundary = {
      nativeSessionId: 'src-codex',
      nativeTurnId: 'src-turn-1',
      nativeCutId: 'src-turn-1',
      bindingGeneration: 1,
      throughSequence: 1,
      deliveryCursor: 1,
      prefixHash: hash('src-codex'),
      prefixRecords: 1,
      prefixBytes: 32,
    }
    db.drizzle
      .insert(sessionForkOperations)
      .values({
        id: forkOpId,
        sourceSessionId: sessionId,
        sessionId: legacyForkSessionId,
        sourceMessageId: leadTurn1.run.userMessageId,
        sourceSequence: 1,
        sourceRevision: hash('src-rev'),
        settingsRevision: 1,
        fullConsentJson: '[]',
        createdAt: now,
      })
      .run()
    db.drizzle
      .insert(nativeForkIntents)
      .values([
        {
          operationId: forkOpId,
          agentId: 'claude',
          state: 'ready',
          sourceJson: JSON.stringify(boundary),
          nativeSessionId: 'fork-claude-1',
          updatedAt: now,
        },
        {
          operationId: forkOpId,
          agentId: 'codex',
          state: 'forking',
          candidateVerified: true,
          nativeWorkState: 'settled',
          sourceJson: JSON.stringify(boundary),
          nativeSessionId: 'fork-codex-1',
          updatedAt: now,
        },
      ])
      .run()
    const witness: AgentNativeForkWitness = {
      version: 'pact-native-fork-v1',
      sourceNativeSessionId: 'src-codex',
      nativeSessionId: 'fork-codex-1',
      sourceCutId: 'src-turn-1',
      sourcePrefixHash: boundary.prefixHash,
      candidatePrefixHash: boundary.prefixHash,
      idMap: [['src-turn-1', 'src-turn-1']],
      model: null,
      effort: null,
      permissionMode: 'native',
      initializedAt: now,
      initializedPrefixHash: boundary.prefixHash,
      initializedPrefixBytes: 32,
      initializedPrefixRecords: 1,
    }
    expect(() =>
      completeForkSide(db.drizzle, legacyForkSessionId, forkOpId, 'codex', 'fork-codex-1', witness),
    ).toThrow(/Fork candidate must match the Session Lead/u)

    // Guard #4c: adding a codex write role resolves resolvePersistentRoleId to the new role UUID.
    const resolveSessionId = randomUUID()
    db.sessionRepository.create(
      { id: resolveSessionId, projectId, title: 'Resolve Role', createdAt: now },
      {
        lead: { agentId: 'claude', model: null, effort: null },
        roles: [defaultBuiltInAdvisorRole('codex')],
      },
    )
    const resolveSession = db.sessionRepository.find(resolveSessionId)!
    const newCodexWriteRoleId = randomUUID()
    db.sessionRepository.saveSettings(resolveSessionId, {
      lead: resolveSession.settings.lead,
      roles: [
        ...resolveSession.settings.roles,
        {
          id: newCodexWriteRoleId,
          slug: 'codex-builder',
          isBuiltin: false,
          definitionRevision: 1,
          displayName: 'Codex Builder',
          specialty: 'Backend tasks',
          capability: 'write',
          writeScope: null,
          agentId: 'codex',
          model: null,
          effort: null,
          instructions: 'Implement backend modules.',
          position: 1,
          retiredAt: null,
        },
      ],
    })
    expect(resolvePersistentRoleId(db.drizzle, resolveSessionId, 'codex')).toBe(newCodexWriteRoleId)
  })

  it('S1-F4 / S1-F6: enforces bidirectional builtin CHECK constraints, Open Mode /review reviewer reconciliation, and saveSettings permission invariance', async () => {
    const db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
    databases.push(db)
    const projectId = randomUUID()
    const sessionId = randomUUID()
    db.projectCatalogRepository.add({
      id: projectId,
      name: 'Checks Project',
      directoryPath: '/checks',
      kind: 'git',
      createdAt: now,
    })
    db.sessionRepository.create(
      { id: sessionId, projectId, title: 'Checks Session', createdAt: now },
      {
        lead: { agentId: 'claude', model: null, effort: null },
        roles: [defaultBuiltInAdvisorRole('codex')],
      },
    )
    const started = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Start check run',
      commentIds: [],
      expectedCommentsRevision: 0,
      agentId: 'claude',
      settingsRevision: 1,
      model: null,
      effort: null,
    })
    db.conversationRepository.applyEvent(sessionId, started.run.id, {
      agentId: 'claude',
      type: 'turn.completed',
      turnId: 'turn-check',
      outcome: 'completed',
    })
    const seeded = {
      sessionId,
      userMessageId: started.run.userMessageId,
      claudeRunId: started.run.id,
    }

    // 1. S1-F4: Bidirectional CHECK constraints block spoofed builtin rows, reserved 'advisor' non-builtin rows, and 'lead' slug
    expectSqliteAbort(() =>
      db.drizzle.run(
        sql`INSERT INTO default_roles (id, slug, is_builtin, display_name, specialty, capability, agent_id, instructions, position, created_at, updated_at)
            VALUES ('fake-builtin', 'fake-builtin', 1, 'Fake', 'Fake', 'read_only', 'codex', '', 9, ${now}, ${now})`,
      ),
    )
    expectSqliteAbort(() =>
      db.drizzle.run(
        sql`INSERT INTO default_roles (id, slug, is_builtin, display_name, specialty, capability, agent_id, instructions, position, created_at, updated_at)
            VALUES ('non-builtin-advisor', 'advisor', 0, 'Spoof Advisor', 'Fake', 'read_only', 'codex', '', 10, ${now}, ${now})`,
      ),
    )
    expectSqliteAbort(() =>
      db.drizzle.run(
        sql`INSERT INTO default_roles (id, slug, is_builtin, display_name, specialty, capability, agent_id, instructions, position, created_at, updated_at)
            VALUES ('lead-role', 'lead', 0, 'Lead', 'Fake', 'write', 'codex', '', 11, ${now}, ${now})`,
      ),
    )
    expectSqliteAbort(() =>
      db.drizzle.run(
        sql`INSERT INTO session_roles (session_id, id, slug, is_builtin, definition_revision, display_name, specialty, capability, agent_id, instructions, position, created_at, updated_at)
            VALUES (${seeded.sessionId}, 'fake-builtin', 'fake-builtin', 1, 1, 'Fake', 'Fake', 'read_only', 'codex', '', 9, ${now}, ${now})`,
      ),
    )
    expectSqliteAbort(() =>
      db.drizzle.run(
        sql`INSERT INTO session_roles (session_id, id, slug, is_builtin, definition_revision, display_name, specialty, capability, agent_id, instructions, position, created_at, updated_at)
            VALUES (${seeded.sessionId}, 'non-builtin-advisor', 'advisor', 0, 1, 'Spoof', 'Fake', 'read_only', 'codex', '', 10, ${now}, ${now})`,
      ),
    )
    expectSqliteAbort(() =>
      db.drizzle.run(
        sql`INSERT INTO session_roles (session_id, id, slug, is_builtin, definition_revision, display_name, specialty, capability, agent_id, instructions, position, created_at, updated_at)
            VALUES (${seeded.sessionId}, 'lead-role', 'lead', 0, 1, 'Lead', 'Fake', 'write', 'codex', '', 11, ${now}, ${now})`,
      ),
    )

    // 2. S1-F6: Retiring a custom reviewer role on an unfinished Open Mode /review task falls back cleanly to builtin:advisor
    const customRevId = randomUUID()
    const currentSession = db.sessionRepository.find(seeded.sessionId)!
    db.sessionRepository.saveSettings(seeded.sessionId, {
      lead: currentSession.settings.lead,
      roles: [
        ...currentSession.settings.roles,
        {
          id: customRevId,
          slug: 'sec-rev',
          isBuiltin: false,
          definitionRevision: 1,
          displayName: 'Security Reviewer',
          specialty: 'Security audits',
          capability: 'read_only',
          writeScope: null,
          agentId: 'agy',
          model: null,
          effort: null,
          instructions: 'Check security.',
          position: 1,
          retiredAt: null,
        },
      ],
    })
    const openReviewTaskId = randomUUID()
    db.drizzle
      .insert(collaborationTasks)
      .values({
        id: openReviewTaskId,
        sessionId: seeded.sessionId,
        active: true,
        updatedAt: now,
        stateJson: JSON.stringify({
          id: openReviewTaskId,
          sessionId: seeded.sessionId,
          kind: 'review',
          protocol: 'native-workflow-v1',
          openMode: true,
          revision: 1,
          owner: 'claude',
          reviewer: 'codex',
          reviewerRoleId: customRevId,
          reviewerRoleSlug: 'sec-rev',
          reviewerRoleDisplayName: 'Security Reviewer',
          automation: 'active',
          inputSequence: 0,
          handledInputSequence: 0,
          stage: 'code_review',
          actor: 'agy',
          status: 'waiting',
          task: '/review @sec-rev audit auth',
          taskMessageId: seeded.userMessageId,
          runId: seeded.claudeRunId,
          planVersion: 0,
          discussionRounds: 0,
          reviewCycles: 0,
          repairAttempts: 0,
        }),
      })
      .run()

    // Retire @sec-rev -> Open Mode /review task must fall back to builtin:advisor cleanly
    const updatedSession = db.sessionRepository.find(seeded.sessionId)!
    db.sessionRepository.saveSettings(seeded.sessionId, {
      lead: updatedSession.settings.lead,
      roles: updatedSession.settings.roles.filter((r) => r.id !== customRevId),
    })
    const reconciledReview = db.conversationRepository.collaboration(seeded.sessionId)!
    expect(reconciledReview.reviewerRoleId).toBe(BUILTIN_ADVISOR_ROLE_ID)
    expect(reconciledReview.reviewerRoleSlug).toBe('advisor')
    expect(reconciledReview.actor).toBe('codex')

    // 3. R1-F1: saveSettings NEVER mutates leadPermissionMode (even if stale settings object passes 'full')
    const beforePerm = db.sessionRepository.find(seeded.sessionId)!
    db.sessionRepository.savePermission({
      sessionId: seeded.sessionId,
      agentId: beforePerm.settings.lead.agentId,
      mode: 'ask',
      confirmedFullAccess: false,
      expectedRevision: beforePerm.settingsRevision,
    })
    const afterPerm = db.sessionRepository.find(seeded.sessionId)!
    expect(afterPerm.settings.lead.permissionMode).toBe('ask')
    db.sessionRepository.saveSettings(seeded.sessionId, {
      lead: { ...afterPerm.settings.lead, permissionMode: 'full' },
      roles: afterPerm.settings.roles,
    })
    expect(db.sessionRepository.find(seeded.sessionId)!.settings.lead.permissionMode).toBe('ask')
  })
})
