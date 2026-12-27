import Database from 'better-sqlite3'
import { eq, sql } from 'drizzle-orm'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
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
  nativeRebuildOperations,
  sessionForkOperations,
  sessions,
} from './schema/index.js'
import { projectSessionIssues } from './session-issues.js'
import { SessionSettingsConflictError } from './session-repository.js'

const migrationsFolder = resolve(import.meta.dirname, '../drizzle')
const allMigrations = readMigrationFiles({ migrationsFolder })
const databases: PactDatabase[] = []
const directories: string[] = []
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

afterEach(async () => {
  for (const db of databases.splice(0)) db.close()
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function tempDbPath(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  directories.push(dir)
  return join(dir, 'pact.sqlite')
}

function build0115Database(filePath: string): {
  projectId: string
  sessionId: string
  claudeRunId: string
  codexRunId: string
  userMessageId: string
  claudeReplyId: string
  codexReplyId: string
} {
  const upTo0115 = allMigrations.slice(0, 116)
  expect(upTo0115.length).toBe(116)
  const raw = new Database(filePath)
  const projectId = randomUUID()
  const sessionId = randomUUID()
  const claudeRunId = randomUUID()
  const codexRunId = randomUUID()
  const userMessageId = randomUUID()
  const claudeReplyId = randomUUID()
  const codexReplyId = randomUUID()
  try {
    raw.exec(
      'CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY NOT NULL, hash TEXT NOT NULL, created_at NUMERIC)',
    )
    raw.pragma('foreign_keys = ON')
    raw.transaction(() => {
      for (const migration of upTo0115) {
        for (const stmt of migration.sql) raw.exec(stmt)
        raw
          .prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)')
          .run(migration.hash, migration.folderMillis)
      }
      raw
        .prepare(
          `INSERT INTO default_session_settings (
             id, primary_agent_id, secondary_agent_id,
             claude_model, claude_effort, claude_speed,
             codex_model, codex_effort, codex_speed,
             agy_model, agy_effort, agy_speed,
             max_discussion_rounds, running_message_policy,
             max_review_cycles, max_repair_attempts, updated_at
           ) VALUES (1, 'claude', 'codex', 'claude-opus-4-6', 'high', 'native', 'gpt-5.4', 'medium', 'fast', NULL, NULL, 'native', 6, 'immediate_safe_point', 3, 3, ?)`,
        )
        .run(now)
      raw
        .prepare(
          'INSERT INTO projects (id, name, directory_path, kind, created_at) VALUES (?, ?, ?, ?, ?)',
        )
        .run(projectId, 'Upgrade Project', '/upgrade/0115', 'git', now)
      raw
        .prepare(
          `INSERT INTO sessions (id, project_id, title, status, settings_revision, last_seen_message_sequence, created_at, updated_at)
           VALUES (?, ?, 'Legacy 0115 Session', 'idle', 1, 2, ?, ?)`,
        )
        .run(sessionId, projectId, now, now)
      raw
        .prepare(
          `INSERT INTO session_settings_revisions (
             session_id, revision, primary_agent_id, secondary_agent_id,
             claude_model, claude_effort, claude_speed,
             codex_model, codex_effort, codex_speed,
             agy_model, agy_effort, agy_speed,
             claude_permission_mode, codex_permission_mode, agy_permission_mode,
             max_discussion_rounds, running_message_policy,
             max_review_cycles, max_repair_attempts, created_at
           ) VALUES (?, 1, 'claude', 'codex', 'claude-opus-4-6', 'high', 'native', 'gpt-5.4', 'medium', 'native', NULL, NULL, 'native', 'full', 'native', 'ask', 6, 'immediate_safe_point', 3, 3, ?)`,
        )
        .run(sessionId, now)
      raw
        .prepare(
          `INSERT INTO conversation_messages (id, session_id, role, content, state, sequence, created_at, updated_at)
           VALUES (?, ?, 'user', 'Check schema upgrade', 'complete', 0, ?, ?)`,
        )
        .run(userMessageId, sessionId, now, now)
      raw
        .prepare(
          `INSERT INTO agent_runs (id, session_id, user_message_id, agent_id, status, attempt_count, settings_revision, native_session_id, native_turn_id, dispatch_phase, native_outcome, native_effects_state, created_at, updated_at)
           VALUES (?, ?, ?, 'claude', 'completed', 1, 1, 'native-claude-0115', 'turn-claude', 'ended', 'completed', 'settled', ?, ?)`,
        )
        .run(claudeRunId, sessionId, userMessageId, now, now)
      raw
        .prepare(
          `INSERT INTO agent_runs (id, session_id, user_message_id, agent_id, status, attempt_count, settings_revision, native_session_id, native_turn_id, dispatch_phase, native_outcome, native_effects_state, created_at, updated_at)
           VALUES (?, ?, ?, 'codex', 'completed', 1, 1, 'native-codex-0115', 'turn-codex', 'ended', 'completed', 'settled', ?, ?)`,
        )
        .run(codexRunId, sessionId, userMessageId, now, now)
      raw
        .prepare(
          `INSERT INTO conversation_messages (id, session_id, role, agent_id, run_id, content, state, sequence, created_at, updated_at)
           VALUES (?, ?, 'assistant', 'claude', ?, 'Claude answer', 'complete', 1, ?, ?)`,
        )
        .run(claudeReplyId, sessionId, claudeRunId, now, now)
      raw
        .prepare(
          `INSERT INTO conversation_messages (id, session_id, role, agent_id, run_id, content, state, sequence, created_at, updated_at)
           VALUES (?, ?, 'assistant', 'codex', ?, 'Codex answer', 'complete', 2, ?, ?)`,
        )
        .run(codexReplyId, sessionId, codexRunId, now, now)
      raw
        .prepare(
          `INSERT INTO native_agent_contexts (session_id, agent_id, native_session_id, binding_generation, last_run_id, state, continuation_state, updated_at)
           VALUES (?, 'claude', 'native-claude-0115', 1, ?, 'active', 'ready', ?)`,
        )
        .run(sessionId, claudeRunId, now)
      raw
        .prepare(
          `INSERT INTO native_agent_contexts (session_id, agent_id, native_session_id, binding_generation, last_run_id, state, continuation_state, updated_at)
           VALUES (?, 'codex', 'native-codex-0115', 1, ?, 'active', 'ready', ?)`,
        )
        .run(sessionId, codexRunId, now)
    })()
  } finally {
    raw.close()
  }
  return {
    projectId,
    sessionId,
    claudeRunId,
    codexRunId,
    userMessageId,
    claudeReplyId,
    codexReplyId,
  }
}

describe('Slice 2 persistence: 0116 Lead + Custom Roles, (session_id, role_id) isolation, triggers & single-side Fork', () => {
  it('upgrades a populated 0115 database cleanly to 0116 with foreign_key_check=[] and provable-primary-only native_agent_contexts migration', async () => {
    const filePath = await tempDbPath('pact-0115-to-0116-')
    const seeded = build0115Database(filePath)
    const db = await PactDatabase.open({ filePath, migrationsFolder })
    databases.push(db)

    // Foreign key integrity must be spotless after 0116
    expect(db.drizzle.all(sql`PRAGMA foreign_key_check`)).toEqual([])

    // 0107 distinct-pair triggers are gone; built-in advisor protection triggers exist
    const triggers = db.drizzle
      .all<{ name: string }>(sql`SELECT name FROM sqlite_master WHERE type = 'trigger'`)
      .map((row) => row.name)
    expect(triggers.some((name) => name.includes('distinct_pair'))).toBe(false)
    expect(triggers).toContain('default_roles_protect_builtin_delete')
    expect(triggers).toContain('default_roles_protect_builtin_update')
    expect(triggers).toContain('session_roles_protect_builtin_delete')
    expect(triggers).toContain('session_roles_protect_builtin_update')

    // Default settings backfilled lead + built-in @advisor from secondary
    const defaults = db.defaultSessionSettingsRepository.read()
    expect(defaults?.settings.lead).toEqual({
      agentId: 'claude',
      model: 'claude-opus-4-6',
      effort: 'high',
      speed: 'native',
      capability: 'write',
      instructions: '',
    })
    expect(defaults?.settings.roles).toHaveLength(1)
    expect(defaults?.settings.roles[0]).toMatchObject({
      id: BUILTIN_ADVISOR_ROLE_ID,
      slug: 'advisor',
      isBuiltin: true,
      capability: 'read_only',
      agentId: 'codex',
      model: 'gpt-5.4',
      effort: 'medium',
      speed: 'fast',
    })

    // Session settings backfilled lead permissionMode='full' and @advisor role
    const session = db.sessionRepository.find(seeded.sessionId)!
    expect(session.settings.lead).toEqual({
      agentId: 'claude',
      model: 'claude-opus-4-6',
      effort: 'high',
      speed: 'native',
      permissionMode: 'full',
      capability: 'write',
      instructions: '',
    })
    expect(session.settings.roles).toHaveLength(1)
    expect(session.settings.roles[0]).toMatchObject({
      id: BUILTIN_ADVISOR_ROLE_ID,
      slug: 'advisor',
      agentId: 'codex',
      model: 'gpt-5.4',
      effort: 'medium',
      definitionRevision: 1,
      retiredAt: null,
    })

    // Provable-primary-only migration: ONLY primary ('claude') moved to role_id='lead';
    // legacy secondary ('codex') MUST NOT be attached to 'builtin:advisor'
    const contexts = db.drizzle
      .select()
      .from(nativeAgentContexts)
      .where(eq(nativeAgentContexts.sessionId, seeded.sessionId))
      .all()
    expect(contexts.find((c) => c.roleId === LEAD_ROLE_ID)).toMatchObject({
      agentId: 'claude',
      nativeSessionId: 'native-claude-0115',
    })
    expect(contexts.find((c) => c.roleId === BUILTIN_ADVISOR_ROLE_ID)).toBeUndefined()
    expect(contexts.find((c) => c.agentId === 'codex')?.roleId).toBe('legacy:codex')

    // Same-CLI Lead + @advisor is now permitted without trigger abort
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
    completeForkSide(db.drizzle, legacyForkSessionId, forkOpId, 'codex', 'fork-codex-1', witness)
    const forkCtxs = db.drizzle
      .select()
      .from(nativeAgentContexts)
      .where(eq(nativeAgentContexts.sessionId, legacyForkSessionId))
      .all()
    expect(forkCtxs.some((c) => c.roleId === BUILTIN_ADVISOR_ROLE_ID)).toBe(false)
    expect(forkCtxs.some((c) => c.roleId === 'legacy:codex')).toBe(true)

    // Guard #4c: 0115-upgraded DB with 'legacy:codex' + newly added codex write role resolves to new role UUID, not 'legacy:codex'
    const upgradedPath = await tempDbPath('pact-0115-resolve-')
    const seeded = build0115Database(upgradedPath)
    const upgradedDb = await PactDatabase.open({ filePath: upgradedPath, migrationsFolder })
    databases.push(upgradedDb)
    const upgradedSession = upgradedDb.sessionRepository.find(seeded.sessionId)!
    const newCodexWriteRoleId = randomUUID()
    upgradedDb.sessionRepository.saveSettings(seeded.sessionId, {
      lead: upgradedSession.settings.lead,
      roles: [
        ...upgradedSession.settings.roles,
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
    expect(resolvePersistentRoleId(upgradedDb.drizzle, seeded.sessionId, 'codex')).toBe(
      newCodexWriteRoleId,
    )
  })

  it('S1-F3 / S1-F4 / S1-F6: enforces bidirectional builtin CHECK constraints, honest unresolved Secondary rebuild migration, and Open Mode /review reviewer reconciliation', async () => {
    // 1. S1-F3: 0115 -> 0116 migration preserves unresolved legacy Secondary rebuild honestly as failed/unconfirmed/unknown,
    //    while superseding settled/not_dispatched Secondary rebuilds.
    const filePath = await tempDbPath('pact-0115-rebuild-honest-')
    const seeded = build0115Database(filePath)
    const unresolvedRebuildId = randomUUID()
    const settledRebuildId = randomUUID()
    const raw = new Database(filePath)
    try {
      raw.pragma('foreign_keys = ON')
      raw
        .prepare(
          `INSERT INTO native_rebuild_operations
           (id, session_id, agent_id, old_generation, abandon, stage, check_action, native_work_state, created_at, updated_at)
           VALUES (?, ?, 'codex', 1, 0, 'seeding', 'unconfirmed', 'unknown', ?, ?)`,
        )
        .run(unresolvedRebuildId, seeded.sessionId, now, now)
      raw
        .prepare(
          `INSERT INTO native_rebuild_operations
           (id, session_id, agent_id, old_generation, abandon, stage, check_action, native_work_state, created_at, updated_at)
           VALUES (?, ?, 'agy', 1, 0, 'preparing', 'retry_available', 'not_dispatched', ?, ?)`,
        )
        .run(settledRebuildId, seeded.sessionId, now, now)
    } finally {
      raw.close()
    }

    const db = await PactDatabase.open({ filePath, migrationsFolder })
    databases.push(db)
    expect(db.drizzle.all(sql`PRAGMA foreign_key_check`)).toEqual([])

    const unresolvedRow = db.drizzle
      .select()
      .from(nativeRebuildOperations)
      .where(eq(nativeRebuildOperations.id, unresolvedRebuildId))
      .get()!
    expect(unresolvedRow).toMatchObject({
      stage: 'unconfirmed',
      checkAction: 'unconfirmed',
      nativeWorkState: 'unknown',
    })
    const settledRow = db.drizzle
      .select()
      .from(nativeRebuildOperations)
      .where(eq(nativeRebuildOperations.id, settledRebuildId))
      .get()!
    expect(settledRow.stage).toBe('superseded')

    // 2. S1-F4: Bidirectional CHECK constraints block spoofed builtin rows, reserved 'advisor' non-builtin rows, and 'lead' slug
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

    // 3. S1-F6: Retiring a custom reviewer role on an unfinished Open Mode /review task falls back cleanly to builtin:advisor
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

    // 4. R1-F1: saveSettings NEVER mutates leadPermissionMode (even if stale settings object passes 'full')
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

    // 5. R1-F2: Migration 0116 inserted valid continuation_state = 'ready' (never invalid 'idle')
    const invalidStates = db.drizzle.all<{ continuation_state: string }>(
      sql`SELECT continuation_state FROM native_agent_contexts WHERE continuation_state = 'idle'`,
    )
    expect(invalidStates).toHaveLength(0)
  })

  it('0135 preserves actual deliveries, expires unstarted scope changes and leaves message bytes intact', async () => {
    const raw = new Database(await tempDbPath('pact-upgrade-0135-'))
    try {
      raw.pragma('foreign_keys = ON')
      raw.transaction(() => {
        for (const m of allMigrations.slice(0, 135)) for (const stmt of m.sql) raw.exec(stmt)
      })()
      raw.exec(`
        INSERT INTO projects(id,name,directory_path,kind,created_at) VALUES ('p','p','/p','directory','${now}');
        INSERT INTO sessions(id,project_id,title,title_source,status,settings_revision,comments_revision,created_at,updated_at) VALUES ('s','p','Session','local','discussing',1,0,'${now}','${now}');
        INSERT INTO conversation_messages(id,session_id,role,content,state,sequence,created_at,updated_at) VALUES
          ('user','s','user','original','complete',1,'${now}','${now}'),('notice','s','system','retained','complete',2,'${now}','${now}');
      `)
      const insert =
        raw.prepare(`INSERT INTO agent_runs(id,session_id,user_message_id,role_id,role_capability,agent_id,status,attempt_count,settings_revision,context_mode,resume_from_run_id,delegation_id,dispatch_phase,created_at,updated_at)
         VALUES (?,'s','user',?,?,'codex','completed',1,1,?,?,?,?,'${now}','${now}')`)
      insert.run('lead', 'lead', 'write', null, null, null, 'ended')
      insert.run('old', 'writer', 'write', 'incremental_handoff', null, 'executed', 'ended')
      insert.run('uncertain', 'writer', 'write', null, null, 'uncertain', 'possibly_sent')
      insert.run('reader', 'advisor', 'read_only', 'clean_brief', null, null, 'ended')
      insert.run('resume', 'advisor', 'read_only', null, 'reader', null, 'ended')
      const delegate =
        raw.prepare(`INSERT INTO role_delegations(id,session_id,root_user_message_id,parent_run_id,native_call_id,turn_sequence_ordinal,target_role_id,target_role_slug,target_role_display_name,target_role_revision,target_agent_id,capability,role_persistence,turn_write_access,goal,done_criteria,status,specialist_run_id,context_mode,created_at,updated_at)
        VALUES (?,'s','user','lead',?,?,'writer','writer','Writer',1,'codex','write','persistent','write','goal','done',?,?,?,'${now}','${now}')`)
      delegate.run('executed', 'a', 1, 'completed', 'old', null)
      delegate.run('uncertain', 'b', 2, 'approved', null, 'incremental_handoff')
      delegate.run('pending', 'c', 3, 'awaiting_approval', null, 'incremental_handoff')
      delegate.run('approved', 'd', 4, 'approved', null, null)
      delegate.run('workflow-reader', 'e', 5, 'completed', 'reader', 'clean_brief')
      raw.exec(`
        UPDATE role_delegations SET target_role_id='advisor',capability='read_only',turn_write_access='read_only',role_persistence='ephemeral_cold' WHERE id='workflow-reader';
        UPDATE agent_runs SET native_thread_persisted=1 WHERE id IN ('reader','resume');
        UPDATE agent_runs SET delegation_id='workflow-reader' WHERE id='reader';
        INSERT INTO collaboration_tasks(id,session_id,state_json,active,updated_at) VALUES('wf','s','{}',0,'${now}');
        INSERT INTO workflow_turns(run_id,task_id,stage,actor,input_sequence,authorization_json,state_json,created_at)
          VALUES('lead','wf','implement','codex',1,'{}','{}','${now}');
      `)
      const messages = raw.prepare('SELECT * FROM conversation_messages ORDER BY sequence')
      const before = messages.all()
      raw.transaction(() => {
        for (const stmt of allMigrations[135]!.sql) raw.exec(stmt)
      })()
      expect(messages.all()).toEqual(before)
      expect(
        raw.prepare('SELECT id,context_mode FROM agent_runs ORDER BY rowid').raw().all(),
      ).toEqual([
        ['lead', 'incremental_handoff'],
        ['old', 'incremental_handoff'],
        ['uncertain', 'incremental_handoff'],
        ['reader', 'clean_brief'],
        ['resume', 'clean_brief'],
      ])
      expect(
        raw
          .prepare('SELECT id,status,outcome_code FROM role_delegations ORDER BY rowid')
          .raw()
          .all(),
      ).toEqual([
        ['executed', 'completed', null],
        ['uncertain', 'approved', null],
        ['pending', 'cancelled', null],
        ['approved', 'cancelled', null],
        ['workflow-reader', 'completed', null],
      ])
      expect(
        raw
          .prepare(
            "SELECT native_thread_persisted FROM agent_runs WHERE id IN ('reader','resume') ORDER BY id",
          )
          .pluck()
          .all(),
      ).toEqual([0, 1])
      expect(() => raw.exec('UPDATE agent_runs SET context_mode=NULL')).toThrow(/NOT NULL/u)
      expect(raw.pragma('foreign_key_check')).toEqual([])
    } finally {
      raw.close()
    }
  })

  it('0134 backfill stays conservative for unproved pre-0133 Codex delegations while preserving proved 0133 Codex chains and historical Claude delegations', async () => {
    const filePath = await tempDbPath('pact-upgrade-0132-0134-')
    const upTo0133 = allMigrations.slice(0, 134)
    expect(upTo0133.length).toBe(134)

    const raw = new Database(filePath)
    const projectId = randomUUID()
    const sessionId = randomUUID()
    const leadMsgId = randomUUID()
    const leadRunId = randomUUID()
    const claudeRoleId = randomUUID()
    const codexRoleId = BUILTIN_ADVISOR_ROLE_ID
    const legacyCodexDelId = randomUUID()
    const legacyCodexRunId = randomUUID()
    const claudeDelId = randomUUID()
    const claudeDelRunId = randomUUID()
    const codexChainRootDelId = randomUUID()
    const codexChainRootRunId = randomUUID()
    const codexChainChildDelId = randomUUID()
    const codexChainChildRunId = randomUUID()

    try {
      raw.exec(
        'CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY NOT NULL, hash TEXT NOT NULL, created_at NUMERIC)',
      )
      raw.pragma('foreign_keys = ON')
      raw.transaction(() => {
        for (const migration of upTo0133) {
          for (const stmt of migration.sql) raw.exec(stmt)
          raw
            .prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)')
            .run(migration.hash, migration.folderMillis)
        }
        raw
          .prepare(
            'INSERT INTO projects (id, name, directory_path, kind, created_at) VALUES (?, ?, ?, ?, ?)',
          )
          .run(projectId, 'Upgrade 0134 Project', '/upgrade/0134', 'git', now)
        raw
          .prepare(
            `INSERT INTO sessions (id, project_id, title, title_source, status, settings_revision, comments_revision, created_at, updated_at)
             VALUES (?, ?, 'Upgrade 0134', 'local', 'discussing', 1, 0, ?, ?)`,
          )
          .run(sessionId, projectId, now, now)
        raw
          .prepare(
            `INSERT INTO session_settings_revisions (session_id, revision, lead_agent_id, lead_capability, lead_permission_mode, lead_speed, running_message_policy, created_at)
             VALUES (?, 1, 'claude', 'write', 'ask', 'native', 'immediate_safe_point', ?)`,
          )
          .run(sessionId, now)
        raw
          .prepare(
            `INSERT INTO session_roles (id, session_id, slug, is_builtin, display_name, specialty, capability, agent_id, speed, instructions, position, definition_revision, created_at, updated_at)
             VALUES (?, ?, 'advisor', 1, 'Chief Advisor', 'Reviews', 'read_only', 'codex', 'native', '', 0, 1, ?, ?),
                    (?, ?, 'auditor', 0, 'Claude Auditor', 'Audits', 'read_only', 'claude', 'native', '', 1, 1, ?, ?)`,
          )
          .run(codexRoleId, sessionId, now, now, claudeRoleId, sessionId, now, now)
        raw
          .prepare(
            `INSERT INTO conversation_messages (id, session_id, role, content, content_revision, state, sequence, created_at, updated_at)
             VALUES (?, ?, 'user', 'Audit auth', 0, 'complete', 1, ?, ?)`,
          )
          .run(leadMsgId, sessionId, now, now)
        raw
          .prepare(
            `INSERT INTO agent_runs (id, session_id, user_message_id, agent_id, role_id, role_slug, role_capability, role_persistence, turn_write_access, status, attempt_count, settings_revision, native_session_id, native_effects_state, dispatch_phase, native_outcome, created_at, updated_at)
             VALUES (?, ?, ?, 'claude', 'lead', 'lead', 'write', 'persistent', 'write', 'completed', 1, 1, 'lead-th-1', 'settled', 'ended', 'completed', ?, ?)`,
          )
          .run(leadRunId, sessionId, leadMsgId, now, now)

        const insertDelegated = (params: {
          delId: string
          runId: string
          agentId: 'codex' | 'claude'
          roleId: string
          roleSlug: string
          nativeSessionId: string
          resumeFromDelegationId?: string
          ordinal: number
          timestamp?: string
        }) => {
          const ts = params.timestamp ?? now
          raw
            .prepare(
              `INSERT INTO role_delegations (
                 id, session_id, parent_run_id, root_user_message_id, native_call_id, turn_sequence_ordinal,
                 target_role_id, target_role_slug, target_role_display_name, target_role_revision, target_agent_id,
                 capability, turn_write_access, role_persistence, context_mode, resume_from_delegation_id,
                 goal, done_criteria, status, specialist_run_id, created_at, updated_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 'read_only', 'read_only', 'ephemeral_cold', 'clean_brief', ?, 'Goal', 'Done', 'completed', NULL, ?, ?)`,
            )
            .run(
              params.delId,
              sessionId,
              leadRunId,
              leadMsgId,
              `call-${params.ordinal}`,
              params.ordinal,
              params.roleId,
              params.roleSlug,
              params.roleSlug,
              params.agentId,
              params.resumeFromDelegationId ?? null,
              ts,
              ts,
            )
          raw
            .prepare(
              `INSERT INTO agent_runs (
                 id, session_id, user_message_id, agent_id, role_id, role_slug, role_capability, role_persistence,
                 turn_write_access, delegation_id, status, attempt_count, settings_revision,
                 native_session_id, native_effects_state, dispatch_phase, native_outcome, created_at, updated_at
               ) VALUES (?, ?, ?, ?, ?, ?, 'read_only', 'ephemeral_cold', 'read_only', ?, 'completed', 1, 1, ?, 'settled', 'ended', 'completed', ?, ?)`,
            )
            .run(
              params.runId,
              sessionId,
              leadMsgId,
              params.agentId,
              params.roleId,
              params.roleSlug,
              params.delId,
              params.nativeSessionId,
              ts,
              ts,
            )
          raw
            .prepare('UPDATE role_delegations SET specialist_run_id = ? WHERE id = ?')
            .run(params.runId, params.delId)
        }

        // 1. Unproved historical Codex delegation (indistinguishable from pre-0133 ephemeral:true) -> MUST stay 0!
        insertDelegated({
          delId: legacyCodexDelId,
          runId: legacyCodexRunId,
          agentId: 'codex',
          roleId: codexRoleId,
          roleSlug: 'advisor',
          nativeSessionId: 'codex-legacy-ephemeral',
          ordinal: 1,
          timestamp: '2026-12-04T12:00:01.000Z',
        })
        // 2. Historical Claude delegation (always persistSession:true) -> backfilled to 1!
        insertDelegated({
          delId: claudeDelId,
          runId: claudeDelRunId,
          agentId: 'claude',
          roleId: claudeRoleId,
          roleSlug: 'auditor',
          nativeSessionId: 'claude-hist-1',
          ordinal: 2,
          timestamp: '2026-12-04T12:00:02.000Z',
        })
        // 3. Provably persisted 0133 Codex chain (root + completed child with resume_from_delegation_id) -> BOTH backfilled to 1!
        insertDelegated({
          delId: codexChainRootDelId,
          runId: codexChainRootRunId,
          agentId: 'codex',
          roleId: codexRoleId,
          roleSlug: 'advisor',
          nativeSessionId: 'codex-proved-0133',
          ordinal: 3,
          timestamp: '2026-12-04T12:00:03.000Z',
        })
        insertDelegated({
          delId: codexChainChildDelId,
          runId: codexChainChildRunId,
          agentId: 'codex',
          roleId: codexRoleId,
          roleSlug: 'advisor',
          nativeSessionId: 'codex-proved-0133',
          resumeFromDelegationId: codexChainRootDelId,
          ordinal: 4,
          timestamp: '2026-12-04T12:00:05.000Z',
        })
      })()
    } finally {
      raw.close()
    }

    const upgraded = await PactDatabase.open({ filePath, migrationsFolder })
    databases.push(upgraded)
    expect(upgraded.drizzle.all(sql`PRAGMA foreign_key_check`)).toEqual([])

    const repo = upgraded.conversationRepository
    expect(repo.findRun(legacyCodexRunId)?.resumable).toBeUndefined()
    expect(repo.findRun(legacyCodexRunId)?.nativeSessionId).toBe('codex-legacy-ephemeral')
    expect(repo.findRun(claudeDelRunId)?.resumable).toBe(true)
    expect(repo.findRun(codexChainRootRunId)?.resumable).toBe(true)
    expect(repo.findRun(codexChainChildRunId)?.resumable).toBe(true)

    const codexPage = repo.readPage({
      scope: 'resumable-readonly-threads',
      sessionId,
      roleId: codexRoleId,
      agentId: 'codex',
    })
    if (codexPage.scope !== 'resumable-readonly-threads') {
      throw new Error(`Expected resumable-readonly-threads page, got ${codexPage.scope}`)
    }
    expect(codexPage.threads.map((item) => item.runId)).toEqual([codexChainChildRunId])
  })
})
