import Database from 'better-sqlite3'
import { eq, sql } from 'drizzle-orm'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  buildLeadCompactRosterPrompt,
  BUILTIN_ADVISOR_ROLE_ID,
  COLLABORATION_PROTOCOL,
  DEFAULT_COLLABORATION_LIMITS,
  defaultBuiltInAdvisorRole,
  defaultSessionSettingsSchema,
  deriveCollaborationDecision,
  hasActiveWritableRole,
  LEAD_ROLE_ID,
  resolveLeadDelegationPolicy,
  type SessionRoleInput,
} from '@pact/contracts'

import { NON_GIT_RECORDING_UNAVAILABLE_REASON } from './conversation-repository/collaboration-stage-queries.js'
import { PactDatabase } from './pact-database.js'
import { agentRuns, conversationInputBatches, workspaceChangeSets } from './schema/index.js'
import { SessionSettingsConflictError } from './session-repository.js'

const migrationsFolder = resolve(import.meta.dirname, '../drizzle')
const allMigrations = readMigrationFiles({ migrationsFolder })
const databases: PactDatabase[] = []
const directories: string[] = []
const now = '2026-12-06T12:00:00.000Z'

afterEach(async () => {
  for (const db of databases.splice(0)) db.close()
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function tempDbPath(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  directories.push(dir)
  return join(dir, 'pact.sqlite')
}

function makeCoderRole(overrides: Partial<SessionRoleInput> = {}): SessionRoleInput {
  return {
    id: overrides.id ?? randomUUID(),
    slug: overrides.slug ?? 'coder',
    isBuiltin: false,
    displayName: overrides.displayName ?? 'Coder',
    specialty: overrides.specialty ?? 'Implements code changes and tests',
    capability: overrides.capability ?? 'write',
    writeScope: overrides.writeScope ?? ['packages/**', 'apps/**'],
    agentId: overrides.agentId ?? 'codex',
    model: overrides.model ?? null,
    effort: overrides.effort ?? null,
    speed: overrides.speed ?? 'native',
    instructions: overrides.instructions ?? 'Implement approved changes carefully.',
    position: overrides.position ?? 1,
  }
}

async function openMemoryDb(options?: {
  leadAgentId?: 'claude' | 'codex' | 'agy'
  advisorAgentId?: 'claude' | 'codex' | 'agy'
  leadCapability?: 'read_only' | 'write'
  leadPermissionMode?: 'ask' | 'auto' | 'full' | 'native'
  extraRoles?: SessionRoleInput[]
  projectKind?: 'git' | 'directory'
}) {
  const db = await PactDatabase.open({
    filePath: ':memory:',
    migrationsFolder,
  })
  databases.push(db)
  const projectId = randomUUID()
  const sessionId = randomUUID()
  db.projectCatalogRepository.add({
    id: projectId,
    name: 'Lead Read-Only Test',
    directoryPath: '/tmp/pact-lead-ro',
    kind: options?.projectKind ?? 'git',
    createdAt: now,
  })
  db.sessionRepository.create(
    { id: sessionId, projectId, title: 'Read-only Session', createdAt: now },
    {
      lead: {
        agentId: options?.leadAgentId ?? 'codex',
        model: null,
        effort: null,
        speed: 'native',
        ...(options?.leadCapability ? { capability: options.leadCapability } : {}),
        ...(options?.leadPermissionMode ? { permissionMode: options.leadPermissionMode } : {}),
      },
      roles: [
        defaultBuiltInAdvisorRole(options?.advisorAgentId ?? 'claude'),
        ...(options?.extraRoles ?? []),
      ],
    },
    null,
    undefined,
    undefined,
    options?.leadPermissionMode === 'full' ? { confirmedFullAccess: true } : undefined,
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
  nativeSessionId?: string,
) {
  const runRow = db.drizzle.select().from(agentRuns).where(eq(agentRuns.id, runId)).get()
  const resolvedNativeId =
    nativeSessionId ??
    runRow?.nativeSessionId ??
    `native-${runRow?.roleId ?? agentId}-${sessionId.slice(0, 8)}`
  db.conversationRepository.applyEvent(sessionId, runId, {
    type: 'session.started',
    agentId,
    nativeSessionId: resolvedNativeId,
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

function expectSqliteCheckConstraint(work: () => unknown): void {
  let caught: unknown
  try {
    work()
  } catch (error) {
    caught = error
  }
  expect(caught).toBeDefined()
  const cause = caught instanceof Error && 'cause' in caught ? caught.cause : caught
  const detail = cause instanceof Error ? cause.message : String(cause)
  expect(detail).toMatch(/CHECK constraint/iu)
}

describe('Lead Read-only Mode: contracts, migration 0117, persistence guards & settlement', () => {
  it('upgrades a populated 0116 database cleanly through 0117_lead_capability with CHECK constraints and foreign_key_check=[]', async () => {
    const filePath = await tempDbPath('pact-0116-to-0117-')
    const upTo0116 = allMigrations.slice(0, 117)
    expect(upTo0116.length).toBe(117)

    const raw = new Database(filePath)
    const projectId = randomUUID()
    const sessionId = randomUUID()
    try {
      raw.exec(
        'CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY NOT NULL, hash TEXT NOT NULL, created_at NUMERIC)',
      )
      raw.pragma('foreign_keys = ON')
      raw.transaction(() => {
        for (const migration of upTo0116) {
          for (const stmt of migration.sql) raw.exec(stmt)
          raw
            .prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)')
            .run(migration.hash, migration.folderMillis)
        }
        raw
          .prepare(
            `INSERT INTO default_session_settings (
               id, lead_agent_id, lead_model, lead_effort, lead_speed,
               running_message_policy, updated_at
             ) VALUES (1, 'codex', NULL, NULL, 'native', 'immediate_safe_point', ?)`,
          )
          .run(now)
        raw
          .prepare(
            'INSERT INTO projects (id, name, directory_path, kind, created_at) VALUES (?, ?, ?, ?, ?)',
          )
          .run(projectId, 'Upgrade 0116', '/upgrade/0116', 'git', now)
        raw
          .prepare(
            `INSERT INTO sessions (id, project_id, title, status, settings_revision, last_seen_message_sequence, created_at, updated_at)
             VALUES (?, ?, 'Pre-0117 Session', 'idle', 1, 0, ?, ?)`,
          )
          .run(sessionId, projectId, now, now)
        raw
          .prepare(
            `INSERT INTO session_settings_revisions (
               session_id, revision, lead_agent_id, lead_model, lead_effort, lead_speed,
               lead_permission_mode, running_message_policy, created_at
             ) VALUES (?, 1, 'codex', NULL, NULL, 'native', 'full', 'immediate_safe_point', ?)`,
          )
          .run(sessionId, now)
        raw
          .prepare(
            `INSERT INTO session_roles (
               session_id, id, slug, is_builtin, display_name, specialty, capability,
               agent_id, model, effort, speed, instructions, position, definition_revision, created_at, updated_at
             ) VALUES (?, ?, 'advisor', 1, 'Chief Advisor', 'Reviews plans and code', 'read_only', 'claude', NULL, NULL, 'native', '', 0, 1, ?, ?)`,
          )
          .run(sessionId, BUILTIN_ADVISOR_ROLE_ID, now, now)
      })()
    } finally {
      raw.close()
    }

    const db = await PactDatabase.open({ filePath, migrationsFolder })
    databases.push(db)
    expect(db.drizzle.all(sql`PRAGMA foreign_key_check`)).toEqual([])
    expect(db.defaultSessionSettingsRepository.read()?.settings.lead.capability).toBe('write')
    expect(db.sessionRepository.find(sessionId)?.settings.lead.capability).toBe('write')

    // CHECK constraint rejects invalid lead_capability values
    expectSqliteCheckConstraint(() =>
      db.drizzle.run(
        sql`UPDATE default_session_settings SET lead_capability = 'invalid' WHERE id = 1`,
      ),
    )
    expectSqliteCheckConstraint(() =>
      db.drizzle.run(
        sql`UPDATE session_settings_revisions SET lead_capability = 'invalid' WHERE session_id = ${sessionId}`,
      ),
    )
  })

  it('evaluates resolveLeadDelegationPolicy across all stages, modes, and role kinds, and checks compact roster dual-mode budget', () => {
    expect(resolveLeadDelegationPolicy({ roleId: 'custom-role', isSideChat: false })).toBe('none')
    expect(resolveLeadDelegationPolicy({ roleId: LEAD_ROLE_ID, isSideChat: true })).toBe('none')
    expect(resolveLeadDelegationPolicy({ roleId: LEAD_ROLE_ID, subagentDepth: 1 })).toBe('none')
    expect(resolveLeadDelegationPolicy({ roleId: LEAD_ROLE_ID, isReviewCommand: true })).toBe(
      'none',
    )
    expect(resolveLeadDelegationPolicy({ roleId: LEAD_ROLE_ID, isSideChat: false })).toBe(
      'all_roles',
    )
    expect(
      resolveLeadDelegationPolicy({
        roleId: LEAD_ROLE_ID,
        isSideChat: false,
        stage: 'plan',
      }),
    ).toBe('read_only_only')
    for (const stage of ['implement', 'repair', 'collaborate'] as const) {
      expect(
        resolveLeadDelegationPolicy({
          roleId: LEAD_ROLE_ID,
          isSideChat: false,
          stage,
          openMode: true,
          replyIntentKind: stage === 'collaborate' ? 'explanation_only' : undefined,
        }),
      ).toBe('all_roles')
    }
    for (const stage of ['plan_review', 'code_review', 'reply'] as const) {
      expect(
        resolveLeadDelegationPolicy({
          roleId: LEAD_ROLE_ID,
          isSideChat: false,
          stage,
        }),
      ).toBe('none')
    }
    expect(
      resolveLeadDelegationPolicy({
        roleId: LEAD_ROLE_ID,
        isSideChat: false,
        stage: 'implement',
        replyIntentKind: 'ask_only',
      }),
    ).toBe('none')

    const advisor = defaultBuiltInAdvisorRole('claude')
    const coder = makeCoderRole()
    expect(hasActiveWritableRole([advisor])).toBe(false)
    expect(hasActiveWritableRole([advisor, coder])).toBe(true)

    const roPrompt = buildLeadCompactRosterPrompt([advisor, coder], { leadReadOnly: true })
    expect(roPrompt).toContain('Read-only coordinator')
    expect(roPrompt).toContain('@coder')
    const writePrompt = buildLeadCompactRosterPrompt([advisor, coder], { leadReadOnly: false })
    expect(writePrompt).not.toContain('Read-only coordinator')

    // defaultSessionSettingsSchema validates the 4 KiB UTF-8 compact roster budget under BOTH modes
    expect(
      defaultSessionSettingsSchema.safeParse({
        lead: {
          agentId: 'codex',
          model: null,
          effort: null,
          speed: 'native',
          capability: 'read_only',
        },
        roles: [advisor, coder],
      }).success,
    ).toBe(true)
  })

  it('preserves existing lead.capability when omitted on save and enforces safe switching guards without wiping Lead context', async () => {
    const { db, sessionId } = await openMemoryDb({
      leadCapability: 'read_only',
      leadPermissionMode: 'full',
    })

    // Default session settings preservation
    db.defaultSessionSettingsRepository.save({
      lead: {
        agentId: 'codex',
        model: null,
        effort: null,
        speed: 'native',
        capability: 'read_only',
      },
      roles: [defaultBuiltInAdvisorRole('claude')],
    })
    db.defaultSessionSettingsRepository.save({
      lead: { agentId: 'codex', model: 'gpt-5', effort: null, speed: 'native' },
      roles: [defaultBuiltInAdvisorRole('claude')],
    })
    expect(db.defaultSessionSettingsRepository.read()?.settings.lead.capability).toBe('read_only')

    // Session settings preservation when omitted
    const s1 = db.sessionRepository.find(sessionId)!
    db.sessionRepository.saveSettings(sessionId, {
      lead: {
        agentId: 'codex',
        model: 'gpt-5',
        effort: null,
        speed: 'native',
        permissionMode: 'full',
      },
      roles: s1.settings.roles,
    })
    const s2 = db.sessionRepository.find(sessionId)!
    expect(s2.settings.lead.capability).toBe('read_only')

    // Active Lead run blocks lead.capability switch
    const leadRun = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Analyze codebase',
      agentId: 'codex',
      roleId: LEAD_ROLE_ID,
      roleSlug: 'lead',
      roleDisplayName: 'Lead',
      roleCapability: 'read_only',
      rolePersistence: 'persistent',
      turnWriteAccess: 'write', // Should be clamped to 'read_only'!
      settingsRevision: s2.settingsRevision,
      model: null,
      effort: null,
      commentIds: [],
      expectedCommentsRevision: 0,
    })
    // Verify beginRun monotonically clamped turnWriteAccess and persisted read-only state
    expect(leadRun.run.turnWriteAccess).toBe('read_only')
    expect(leadRun.run.roleCapability).toBe('read_only')
    const storedLeadRun = db.drizzle
      .select()
      .from(agentRuns)
      .where(eq(agentRuns.id, leadRun.run.id))
      .get()
    expect(storedLeadRun?.turnWriteAccess).toBe('read_only')

    expect(() =>
      db.sessionRepository.saveSettings(sessionId, {
        lead: { ...s2.settings.lead, capability: 'write' },
        roles: s2.settings.roles,
      }),
    ).toThrow(SessionSettingsConflictError)

    // Complete Lead run with unsettled native effects ('pending') -> still blocks switch
    completeRun(db, sessionId, leadRun.run.id, 'codex', 'Report ready', 'pending')
    // Flip turnWriteAccess to write on that row to simulate unsettled Lead write effects
    db.drizzle
      .update(agentRuns)
      .set({ turnWriteAccess: 'write' })
      .where(eq(agentRuns.id, leadRun.run.id))
      .run()
    expect(() =>
      db.sessionRepository.saveSettings(sessionId, {
        lead: { ...s2.settings.lead, capability: 'write' },
        roles: s2.settings.roles,
      }),
    ).toThrow(SessionSettingsConflictError)

    // Settling native effects allows switching capability without breaking Lead native context
    db.conversationRepository.recordNativeEffects(leadRun.run.id, 'settled')
    const saved = db.sessionRepository.saveSettings(sessionId, {
      lead: { ...s2.settings.lead, capability: 'write' },
      roles: s2.settings.roles,
    })
    expect(saved.session.settings.lead.capability).toBe('write')
  })

  it('blocks execute and code-review fix under Read-only Lead with zero writers while allowing plan-review Update plan', async () => {
    const { db, sessionId } = await openMemoryDb({ leadCapability: 'read_only' })
    const taskId = randomUUID()
    const userMsgId = randomUUID()
    const planRun = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: userMsgId,
      content: '/plan Refactor parser',
      agentId: 'codex',
      roleId: LEAD_ROLE_ID,
      roleSlug: 'lead',
      roleDisplayName: 'Lead',
      roleCapability: 'read_only',
      rolePersistence: 'persistent',
      turnWriteAccess: 'read_only',
      settingsRevision: 1,
      model: null,
      effort: null,
      commentIds: [],
      expectedCommentsRevision: 0,
      collaboration: {
        protocol: COLLABORATION_PROTOCOL,
        id: taskId,
        sessionId,
        kind: 'plan',
        revision: 0,
        owner: 'codex',
        reviewer: 'claude',
        reviewerRoleId: BUILTIN_ADVISOR_ROLE_ID,
        reviewerRoleSlug: 'advisor',
        reviewerRoleDisplayName: 'Chief Advisor',
        task: 'Refactor parser',
        taskMessageId: userMsgId,
        stage: 'collaborate',
        actor: 'codex',
        status: 'running',
        automation: 'active',
        openMode: true,
        planAuthor: 'codex',
        runId: userMsgId,
        inputSequence: 0,
        handledInputSequence: 0,
        planVersion: 0,
        discussionRounds: 0,
        reviewCycles: 0,
        repairAttempts: 0,
      },
    })
    db.conversationRepository.recordWorkflowPlan(planRun.run.id, {
      nativeId: 'plan-1',
      text: '# Plan v1\n\nRefactor parser cleanly.',
    })
    completeRun(db, sessionId, planRun.run.id, 'codex', 'Plan v1 drafted.')
    db.conversationRepository.finishCollaboration(planRun.run.id, true)

    // Advisor requests changes on Plan v1 -> plan-review Update plan (`fix`) MUST still be allowed with 0 writers
    const afterPlan = db.conversationRepository.collaboration(sessionId)!
    const revMsgId = randomUUID()
    const prepRev = db.conversationRepository.prepareCollaborationAction(
      {
        sessionId,
        taskId: afterPlan.id,
        revision: afterPlan.revision,
        clientMessageId: revMsgId,
        action: 'review_plan',
      },
      DEFAULT_COLLABORATION_LIMITS,
    )
    const revRun = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: revMsgId,
      content: 'Review Plan v1.',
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
      commentIds: [],
      expectedCommentsRevision: 1,
      collaboration: prepRev.next!,
      expectedCollaborationRevision: afterPlan.revision,
      collaborationActionReceiptId: prepRev.receipt.id,
    })
    db.conversationRepository.recordWorkflowReview(revRun.run.id, {
      verdict: 'changes_requested',
    })
    completeRun(db, sessionId, revRun.run.id, 'claude', 'Please clarify edge cases.')
    db.conversationRepository.finishCollaboration(revRun.run.id, true)

    const afterChanges = db.conversationRepository.collaboration(sessionId)!
    const updatePlanMsgId = randomUUID()
    const prepUpdatePlan = db.conversationRepository.prepareCollaborationAction(
      {
        sessionId,
        taskId: afterChanges.id,
        revision: afterChanges.revision,
        clientMessageId: updatePlanMsgId,
        action: 'fix',
      },
      DEFAULT_COLLABORATION_LIMITS,
    )
    expect(prepUpdatePlan.next?.stage).toBe('collaborate')
    const updatePlanRun = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: updatePlanMsgId,
      content: 'Update plan v2.',
      agentId: 'codex',
      roleId: LEAD_ROLE_ID,
      roleSlug: 'lead',
      roleDisplayName: 'Lead',
      roleCapability: 'read_only',
      rolePersistence: 'persistent',
      turnWriteAccess: 'read_only',
      settingsRevision: 1,
      model: null,
      effort: null,
      commentIds: [],
      expectedCommentsRevision: 2,
      collaboration: prepUpdatePlan.next!,
      expectedCollaborationRevision: afterChanges.revision,
      collaborationActionReceiptId: prepUpdatePlan.receipt.id,
    })
    db.conversationRepository.recordWorkflowPlan(updatePlanRun.run.id, {
      nativeId: 'plan-2',
      text: '# Plan v2\n\nClarified edge cases.',
    })
    completeRun(db, sessionId, updatePlanRun.run.id, 'codex', 'Updated Plan v2.')
    db.conversationRepository.finishCollaboration(updatePlanRun.run.id, true)

    // Advisor accepts Plan v2 -> `execute` (Implement plan) MUST throw when 0 writable roles exist
    const afterPlanV2 = db.conversationRepository.collaboration(sessionId)!
    const acceptMsgId = randomUUID()
    const prepAccept = db.conversationRepository.prepareCollaborationAction(
      {
        sessionId,
        taskId: afterPlanV2.id,
        revision: afterPlanV2.revision,
        clientMessageId: acceptMsgId,
        action: 'review_plan',
      },
      DEFAULT_COLLABORATION_LIMITS,
    )
    const acceptRun = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: acceptMsgId,
      content: 'Review Plan v2.',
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
      commentIds: [],
      expectedCommentsRevision: 3,
      collaboration: prepAccept.next!,
      expectedCollaborationRevision: afterPlanV2.revision,
      collaborationActionReceiptId: prepAccept.receipt.id,
    })
    db.conversationRepository.recordWorkflowReview(acceptRun.run.id, { verdict: 'accepted' })
    completeRun(db, sessionId, acceptRun.run.id, 'claude', 'Approved.')
    db.conversationRepository.finishCollaboration(acceptRun.run.id, true)

    const approvedTask = db.conversationRepository.collaboration(sessionId)!
    expect(() =>
      db.conversationRepository.prepareCollaborationAction(
        {
          sessionId,
          taskId: approvedTask.id,
          revision: approvedTask.revision,
          clientMessageId: randomUUID(),
          action: 'execute',
        },
        DEFAULT_COLLABORATION_LIMITS,
      ),
    ).toThrow(/Read-only|writable/iu)

    // Adding a writable @coder immediately unblocks `execute`
    const cur = db.sessionRepository.find(sessionId)!
    db.sessionRepository.saveSettings(sessionId, {
      lead: cur.settings.lead,
      roles: [
        ...cur.settings.roles,
        { ...makeCoderRole(), definitionRevision: 1, retiredAt: null },
      ],
    })
    const prepExec = db.conversationRepository.prepareCollaborationAction(
      {
        sessionId,
        taskId: approvedTask.id,
        revision: approvedTask.revision,
        clientMessageId: randomUUID(),
        action: 'execute',
      },
      DEFAULT_COLLABORATION_LIMITS,
    )
    expect(prepExec.next?.stage).toBe('implement')
    db.conversationRepository.cancelPreparedCollaborationAction(prepExec.receipt.id)
  })

  it('enforces read-only settlement, multi-delegation review scope, inherited source auth, same-CLI routing, loop guard, and missing-batch fail-closed', async () => {
    const coder = makeCoderRole({ agentId: 'codex' }) // Same CLI as Lead ('codex')!
    const { db, projectId, sessionId } = await openMemoryDb({
      leadAgentId: 'codex',
      advisorAgentId: 'claude',
      leadCapability: 'read_only',
      extraRoles: [coder],
      projectKind: 'directory', // Non-Git!
    })

    // 1. Seed a Plan -> Approved -> Implement task in Open Mode so we test zero-delegation recovery too
    const taskId = randomUUID()
    const userMsgId = randomUUID()
    const planRun = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: userMsgId,
      content: 'Implement feature X cleanly',
      agentId: 'codex',
      roleId: LEAD_ROLE_ID,
      roleSlug: 'lead',
      roleDisplayName: 'Lead',
      roleCapability: 'read_only',
      rolePersistence: 'persistent',
      turnWriteAccess: 'read_only',
      settingsRevision: 1,
      model: null,
      effort: null,
      commentIds: [],
      expectedCommentsRevision: 0,
      collaboration: {
        protocol: COLLABORATION_PROTOCOL,
        id: taskId,
        sessionId,
        kind: 'plan',
        revision: 0,
        owner: 'codex',
        reviewer: 'claude',
        reviewerRoleId: BUILTIN_ADVISOR_ROLE_ID,
        reviewerRoleSlug: 'advisor',
        reviewerRoleDisplayName: 'Chief Advisor',
        task: 'Implement feature X cleanly',
        taskMessageId: userMsgId,
        stage: 'collaborate',
        actor: 'codex',
        status: 'running',
        automation: 'active',
        openMode: true,
        planAuthor: 'codex',
        runId: userMsgId,
        inputSequence: 0,
        handledInputSequence: 0,
        planVersion: 0,
        discussionRounds: 0,
        reviewCycles: 0,
        repairAttempts: 0,
      },
    })
    db.conversationRepository.recordWorkflowPlan(planRun.run.id, {
      nativeId: 'open-plan-1',
      text: '# Open Plan\n\nStep 1: edit a.ts\nStep 2: edit b.ts',
    })
    completeRun(db, sessionId, planRun.run.id, 'codex', 'Open plan ready.')
    db.conversationRepository.finishCollaboration(planRun.run.id, true)

    // Advisor accepts Open Plan
    const afterPlan = db.conversationRepository.collaboration(sessionId)!
    const revMsgId = randomUUID()
    const prepRev = db.conversationRepository.prepareCollaborationAction(
      {
        sessionId,
        taskId: afterPlan.id,
        revision: afterPlan.revision,
        clientMessageId: revMsgId,
        action: 'review_plan',
      },
      DEFAULT_COLLABORATION_LIMITS,
    )
    const revRun = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: revMsgId,
      content: 'Review Plan v1.',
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
      commentIds: [],
      expectedCommentsRevision: 1,
      collaboration: prepRev.next!,
      expectedCollaborationRevision: afterPlan.revision,
      collaborationActionReceiptId: prepRev.receipt.id,
    })
    db.conversationRepository.recordWorkflowReview(revRun.run.id, { verdict: 'accepted' })
    completeRun(db, sessionId, revRun.run.id, 'claude', 'Approved open plan.')
    db.conversationRepository.finishCollaboration(revRun.run.id, true)

    // Start Implement plan under Read-only Lead, complete WITHOUT delegating -> MUST remain recoverable!
    const approved = db.conversationRepository.collaboration(sessionId)!
    const zeroImplMsgId = randomUUID()
    const prepZeroImpl = db.conversationRepository.prepareCollaborationAction(
      {
        sessionId,
        taskId: approved.id,
        revision: approved.revision,
        clientMessageId: zeroImplMsgId,
        action: 'execute',
      },
      DEFAULT_COLLABORATION_LIMITS,
    )
    const zeroImplRun = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: zeroImplMsgId,
      content: 'Implement Plan v1.',
      agentId: 'codex',
      roleId: LEAD_ROLE_ID,
      roleSlug: 'lead',
      roleDisplayName: 'Lead',
      roleCapability: 'read_only',
      rolePersistence: 'persistent',
      turnWriteAccess: 'read_only',
      settingsRevision: 1,
      model: null,
      effort: null,
      commentIds: [],
      expectedCommentsRevision: 2,
      collaboration: prepZeroImpl.next!,
      expectedCollaborationRevision: approved.revision,
      collaborationActionReceiptId: prepZeroImpl.receipt.id,
    })
    completeRun(db, sessionId, zeroImplRun.run.id, 'codex', 'I forgot to delegate.')
    db.conversationRepository.finishCollaboration(zeroImplRun.run.id, true)

    const afterZeroImpl = db.conversationRepository.collaboration(sessionId)!
    expect(afterZeroImpl.review?.resolvedByRunId).toBeUndefined()
    expect(deriveCollaborationDecision(afterZeroImpl).availableActions).toContain('execute')

    // 2. Retry Implement plan: Read-only Lead delegates twice to same-CLI @coder, and also hits repeated-decline loop guard
    const realImplMsgId = randomUUID()
    const prepRealImpl = db.conversationRepository.prepareCollaborationAction(
      {
        sessionId,
        taskId: afterZeroImpl.id,
        revision: afterZeroImpl.revision,
        clientMessageId: realImplMsgId,
        action: 'execute',
      },
      DEFAULT_COLLABORATION_LIMITS,
    )
    const implRun1 = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: realImplMsgId,
      content: 'Implement Plan v1 now.',
      agentId: 'codex',
      roleId: LEAD_ROLE_ID,
      roleSlug: 'lead',
      roleDisplayName: 'Lead',
      roleCapability: 'read_only',
      rolePersistence: 'persistent',
      turnWriteAccess: 'read_only',
      settingsRevision: 1,
      model: null,
      effort: null,
      commentIds: [],
      expectedCommentsRevision: 3,
      collaboration: prepRealImpl.next!,
      expectedCollaborationRevision: afterZeroImpl.revision,
      collaborationActionReceiptId: prepRealImpl.receipt.id,
    })

    // First delegation to @coder (write) succeeds even though Lead's turnWriteAccess === 'read_only'!
    const del1 = db.conversationRepository.enqueueRoleDelegation({
      sessionId,
      rootUserMessageId: implRun1.run.userMessageId,
      parentRunId: implRun1.run.id,
      nativeCallId: 'call-1',
      roleSlug: 'coder',
      goal: 'Edit a.ts',
      doneCriteria: 'a.ts updated',
    })
    expect(del1.ok).toBe(true)
    if (!del1.ok) throw new Error('expected del1 ok')
    completeRun(db, sessionId, implRun1.run.id, 'codex', 'Delegating part 1 to @coder.')
    db.conversationRepository.reconcileLeadTurnDelegations(implRun1.run.id, {
      planSubmitted: false,
    })
    db.conversationRepository.markDelegationAwaitingApproval(del1.delegationId, 'write_non_git')
    db.conversationRepository.recordDelegationDecision({
      sessionId,
      delegationId: del1.delegationId,
      decision: 'allow_once',
      isGitRepo: false,
      expectedApprovalKind: 'write_non_git',
    })
    const spec1 = db.conversationRepository.beginDelegatedSpecialistRun({
      delegationId: del1.delegationId,
      effectivePermissionMode: 'ask',
      inheritWorkflowScope: true,
      authorization: { mode: 'user_approved', isGitRepo: false },
    })
    expect(spec1.ok).toBe(true)
    if (!spec1.ok) throw new Error('expected spec1 ok')

    // Delegated @coder inherits parent frozen Plan & workflow input read authorization!
    expect(
      db.conversationRepository.sourceDocumentAuthorized(
        spec1.run.id,
        afterZeroImpl.planReference!.document,
      ),
    ).toBe(true)
    const workflowInputs = db.conversationRepository.readWorkflowInputs(spec1.run.id)
    expect(workflowInputs.items.length).toBeGreaterThanOrEqual(1)

    db.conversationRepository.recordWorkspaceRecordingUnavailable(
      spec1.run.id,
      NON_GIT_RECORDING_UNAVAILABLE_REASON,
    )
    completeRun(db, sessionId, spec1.run.id, 'codex', 'Edited a.ts.')
    db.conversationRepository.settleDelegatedSpecialistRun({
      delegationId: del1.delegationId,
      status: 'completed',
      resultSummary: 'Edited a.ts',
    })

    // Resume Lead (still read_only) and delegate part 2 to @coder
    const resume1 = db.conversationRepository.beginDelegationResumeLeadRun({
      delegationId: del1.delegationId,
    })
    expect(resume1?.run).toBeTruthy()
    if (!resume1) throw new Error('expected resume1')
    expect(resume1.run.turnWriteAccess).toBe('read_only')

    const del2 = db.conversationRepository.enqueueRoleDelegation({
      sessionId,
      rootUserMessageId: resume1.run.userMessageId,
      parentRunId: resume1.run.id,
      nativeCallId: 'call-2',
      roleSlug: 'coder',
      goal: 'Edit b.ts',
      doneCriteria: 'b.ts updated',
    })
    expect(del2.ok).toBe(true)
    if (!del2.ok) throw new Error('expected del2 ok')
    completeRun(db, sessionId, resume1.run.id, 'codex', 'Delegating part 2 to @coder.')
    db.conversationRepository.reconcileLeadTurnDelegations(resume1.run.id, { planSubmitted: false })
    db.conversationRepository.markDelegationAwaitingApproval(del2.delegationId, 'write_non_git')
    db.conversationRepository.recordDelegationDecision({
      sessionId,
      delegationId: del2.delegationId,
      decision: 'allow_once',
      isGitRepo: false,
      expectedApprovalKind: 'write_non_git',
    })
    const spec2 = db.conversationRepository.beginDelegatedSpecialistRun({
      delegationId: del2.delegationId,
      effectivePermissionMode: 'ask',
      inheritWorkflowScope: true,
      authorization: { mode: 'user_approved', isGitRepo: false },
    })
    expect(spec2.ok).toBe(true)
    if (!spec2.ok) throw new Error('expected spec2 ok')
    db.conversationRepository.recordWorkspaceRecordingUnavailable(
      spec2.run.id,
      NON_GIT_RECORDING_UNAVAILABLE_REASON,
    )
    completeRun(db, sessionId, spec2.run.id, 'codex', 'Edited b.ts.')
    db.conversationRepository.settleDelegatedSpecialistRun({
      delegationId: del2.delegationId,
      status: 'completed',
      resultSummary: 'Edited b.ts',
    })

    const resume2 = db.conversationRepository.beginDelegationResumeLeadRun({
      delegationId: del2.delegationId,
    })
    expect(resume2?.run).toBeTruthy()
    if (!resume2) throw new Error('expected resume2')

    // Complete Lead after 2 completed write delegations on non-Git project -> code change detected even without workspaceChangeSets!
    completeRun(db, sessionId, resume2.run.id, 'codex', 'Both parts implemented.')
    db.conversationRepository.finishCollaboration(resume2.run.id, true)
    const afterImpl = db.conversationRepository.collaboration(sessionId)!
    expect(afterImpl.codeRunId).toBe(spec2.run.id)
    expect(afterImpl.unreviewedCodeActor).toBe('codex')

    // Record workspace change evidence for both specialist runs -> code_review scope aggregates both in `delegatedChanges`!
    for (const specRunId of [spec1.run.id, spec2.run.id]) {
      db.drizzle
        .insert(workspaceChangeSets)
        .values({
          id: specRunId,
          runId: specRunId,
          sessionId,
          projectId,
          agentId: 'codex',
          root: '/tmp/pact-lead-ro',
          state: 'ready',
          fileCount: 1,
          additions: 5,
          deletions: 1,
          createdAt: now,
          finalizedAt: now,
          projectionPending: false,
          revision: 1,
        })
        .run()
    }

    // Code review action aggregates both delegated runs in reviewScopeRef!
    const codeRevMsgId = randomUUID()
    const prepCodeRev = db.conversationRepository.prepareCollaborationAction(
      {
        sessionId,
        taskId: afterImpl.id,
        revision: afterImpl.revision,
        clientMessageId: codeRevMsgId,
        action: 'review_code',
      },
      DEFAULT_COLLABORATION_LIMITS,
    )
    expect(prepCodeRev.next?.stage).toBe('code_review')
    const codeRevRun = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: codeRevMsgId,
      content: 'Review code changes.',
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
      commentIds: [],
      expectedCommentsRevision: 4,
      collaboration: prepCodeRev.next!,
      expectedCollaborationRevision: afterImpl.revision,
      collaborationActionReceiptId: prepCodeRev.receipt.id,
    })
    const codeRevTask = db.conversationRepository.collaboration(sessionId)!
    expect(codeRevTask.reviewScopeRef).toBeDefined()
    const scopePage = db.conversationRepository.readPage({
      scope: 'collaboration-text',
      sessionId,
      runId: codeRevRun.run.id,
      document: codeRevTask.reviewScopeRef!,
      offset: 0,
    })
    expect(scopePage.scope).toBe('collaboration-text')
    if (scopePage.scope !== 'collaboration-text') throw new Error('expected collaboration-text')
    const parsedScope: unknown = JSON.parse(scopePage.text)
    const delegatedChanges =
      typeof parsedScope === 'object' &&
      parsedScope !== null &&
      'delegatedChanges' in parsedScope &&
      Array.isArray(parsedScope.delegatedChanges)
        ? parsedScope.delegatedChanges
        : []
    const delegatedRunIds = delegatedChanges.map((entry: unknown) =>
      typeof entry === 'object' && entry !== null && 'runId' in entry ? entry.runId : undefined,
    )
    expect(delegatedRunIds).toEqual([spec1.run.id, spec2.run.id])

    // Advisor requests changes on code review -> Read-only Lead starts Fix issues, @coder is declined ->
    // 1) re-delegating to @coder on same root message returns `role_declined_on_message`
    // 2) completing Fix issues without any completed write delegation NEVER marks `resolvedByRunId`!
    db.conversationRepository.recordWorkflowReview(codeRevRun.run.id, {
      verdict: 'changes_requested',
    })
    completeRun(db, sessionId, codeRevRun.run.id, 'claude', 'Fix edge case in b.ts.')
    db.conversationRepository.finishCollaboration(codeRevRun.run.id, true)

    const afterCodeChanges = db.conversationRepository.collaboration(sessionId)!
    const fixMsgId = randomUUID()
    const prepFix = db.conversationRepository.prepareCollaborationAction(
      {
        sessionId,
        taskId: afterCodeChanges.id,
        revision: afterCodeChanges.revision,
        clientMessageId: fixMsgId,
        action: 'fix',
      },
      DEFAULT_COLLABORATION_LIMITS,
    )
    const fixRun = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: fixMsgId,
      content: 'Fix issues found in code review.',
      agentId: 'codex',
      roleId: LEAD_ROLE_ID,
      roleSlug: 'lead',
      roleDisplayName: 'Lead',
      roleCapability: 'read_only',
      rolePersistence: 'persistent',
      turnWriteAccess: 'read_only',
      settingsRevision: 1,
      model: null,
      effort: null,
      commentIds: [],
      expectedCommentsRevision: 5,
      collaboration: prepFix.next!,
      expectedCollaborationRevision: afterCodeChanges.revision,
      collaborationActionReceiptId: prepFix.receipt.id,
    })
    const declinedDel = db.conversationRepository.enqueueRoleDelegation({
      sessionId,
      rootUserMessageId: fixRun.run.userMessageId,
      parentRunId: fixRun.run.id,
      nativeCallId: 'call-fix-decline',
      roleSlug: 'coder',
      goal: 'Fix edge case in b.ts',
      doneCriteria: 'Edge case handled',
    })
    expect(declinedDel.ok).toBe(true)
    if (!declinedDel.ok) throw new Error('expected declinedDel ok')
    completeRun(db, sessionId, fixRun.run.id, 'codex', 'Delegating fix to @coder.')
    db.conversationRepository.reconcileLeadTurnDelegations(fixRun.run.id, { planSubmitted: false })
    db.conversationRepository.markDelegationAwaitingApproval(
      declinedDel.delegationId,
      'write_non_git',
    )
    db.conversationRepository.recordDelegationDecision({
      sessionId,
      delegationId: declinedDel.delegationId,
      decision: 'decline',
      isGitRepo: false,
      expectedApprovalKind: 'write_non_git',
    })

    const resumeAfterDecline = db.conversationRepository.beginDelegationResumeLeadRun({
      delegationId: declinedDel.delegationId,
    })
    expect(resumeAfterDecline?.run).toBeTruthy()
    if (!resumeAfterDecline) throw new Error('expected resumeAfterDecline')

    // Loop guard rejects re-delegating to declined @coder on the same root message
    const loopAttempt = db.conversationRepository.enqueueRoleDelegation({
      sessionId,
      rootUserMessageId: resumeAfterDecline.run.userMessageId,
      parentRunId: resumeAfterDecline.run.id,
      nativeCallId: 'call-fix-loop',
      roleSlug: 'coder',
      goal: 'Try again to fix b.ts',
      doneCriteria: 'Edge case handled',
    })
    expect(loopAttempt).toMatchObject({
      ok: false,
      code: 'role_declined_on_message',
    })

    // Finishing the Fix run with zero completed write delegations keeps the finding UNRESOLVED!
    completeRun(
      db,
      sessionId,
      resumeAfterDecline.run.id,
      'codex',
      'User declined @coder so no files were modified.',
    )
    db.conversationRepository.finishCollaboration(resumeAfterDecline.run.id, true)
    const afterDeclinedFix = db.conversationRepository.collaboration(sessionId)!
    expect(afterDeclinedFix.review?.resolvedByRunId).toBeUndefined()

    // Missing root workflow batch fails closed on beginDelegationResumeLeadRun (pauses task with notice instead of picking an unrelated batch)
    const missingBatchFixMsgId = randomUUID()
    const prepMissingBatchFix = db.conversationRepository.prepareCollaborationAction(
      {
        sessionId,
        taskId: afterDeclinedFix.id,
        revision: afterDeclinedFix.revision,
        clientMessageId: missingBatchFixMsgId,
        action: 'fix',
      },
      DEFAULT_COLLABORATION_LIMITS,
    )
    const missingBatchRun = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: missingBatchFixMsgId,
      content: 'Missing batch check',
      agentId: 'codex',
      roleId: LEAD_ROLE_ID,
      roleSlug: 'lead',
      roleDisplayName: 'Lead',
      roleCapability: 'read_only',
      rolePersistence: 'persistent',
      turnWriteAccess: 'read_only',
      settingsRevision: 1,
      model: null,
      effort: null,
      commentIds: [],
      expectedCommentsRevision: 6,
      collaboration: prepMissingBatchFix.next!,
      expectedCollaborationRevision: afterDeclinedFix.revision,
      collaborationActionReceiptId: prepMissingBatchFix.receipt.id,
    })
    const missingBatchDel = db.conversationRepository.enqueueRoleDelegation({
      sessionId,
      rootUserMessageId: missingBatchRun.run.userMessageId,
      parentRunId: missingBatchRun.run.id,
      nativeCallId: 'call-missing-batch',
      roleSlug: 'advisor',
      goal: 'Quick review',
      doneCriteria: 'Summary',
    })
    expect(missingBatchDel.ok).toBe(true)
    if (!missingBatchDel.ok) throw new Error('expected missingBatchDel ok')
    completeRun(db, sessionId, missingBatchRun.run.id, 'codex', 'Waiting for advisor.')
    db.conversationRepository.finishCollaboration(missingBatchRun.run.id, true)
    db.conversationRepository.reconcileLeadTurnDelegations(missingBatchRun.run.id, {
      planSubmitted: false,
    })
    db.conversationRepository.markDelegationAwaitingApproval(
      missingBatchDel.delegationId,
      'read_only_ask',
    )
    db.conversationRepository.recordDelegationDecision({
      sessionId,
      delegationId: missingBatchDel.delegationId,
      decision: 'decline',
      isGitRepo: false,
      expectedApprovalKind: 'read_only_ask',
    })
    // Simulate corrupted/deleted workflow input batches for this session
    db.drizzle
      .delete(conversationInputBatches)
      .where(eq(conversationInputBatches.sessionId, sessionId))
      .run()
    const failedClosedResume = db.conversationRepository.beginDelegationResumeLeadRun({
      delegationId: missingBatchDel.delegationId,
    })
    expect(failedClosedResume).toBeUndefined()
    const pausedAfterMissingBatch = db.conversationRepository.collaboration(sessionId)!
    expect(pausedAfterMissingBatch.pauseReason).toBe('failure')
    expect(pausedAfterMissingBatch.notice).toMatch(/frozen workflow input batch/iu)
  })
})
