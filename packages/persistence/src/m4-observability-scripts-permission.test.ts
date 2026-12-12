import { eq } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  BUILTIN_ADVISOR_ROLE_ID,
  defaultBuiltInAdvisorRole,
  LEAD_ROLE_ID,
  MAX_PROJECT_SCRIPTS,
} from '@pact/contracts'

import { PactDatabase } from './pact-database.js'
import { ProjectScriptsLimitError } from './project-scripts-repository.js'
import { projects } from './schema/index.js'
import { SessionPermissionConfirmationError } from './session-repository.js'

const migrationsFolder = resolve(import.meta.dirname, '../drizzle')

function seedProject(db: PactDatabase, name = 'Demo Repo') {
  const result = db.projectCatalogRepository.add({
    id: randomUUID(),
    directoryPath: `/tmp/pact-m4-test-${randomUUID()}`,
    name,
    kind: 'git',
    createdAt: new Date().toISOString(),
  })
  return result.projects.find((p) => p.name === name)!
}

function seedSession(
  db: PactDatabase,
  projectId: string,
  settings: Parameters<PactDatabase['sessionRepository']['create']>[1],
) {
  return db.sessionRepository.create(
    {
      id: randomUUID(),
      projectId,
      title: 'Test Session',
      createdAt: new Date().toISOString(),
    },
    settings,
  )
}

describe('M4-1 persistence: 4A usage snapshot, 4C project scripts, 4D default & unified permission', () => {
  let db: PactDatabase | undefined

  afterEach(() => {
    db?.close()
    db = undefined
  })

  it('4A: persists run.usage.updated, isolates persistent role contexts from cold read-only roles, and keeps missing windows honest', async () => {
    db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
    const project = seedProject(db)
    const frontendRoleId = randomUUID()
    const created = seedSession(db, project.id, {
      permissionMode: 'auto',
      lead: {
        agentId: 'claude',
        model: 'claude-sonnet-4-5',
        effort: 'medium',
        speed: 'native',
        capability: 'write',
      },
      roles: [
        defaultBuiltInAdvisorRole('codex'),
        {
          id: frontendRoleId,
          slug: 'frontend',
          isBuiltin: false,
          displayName: 'Frontend',
          specialty: 'UI implementation',
          capability: 'write',
          agentId: 'codex',
          model: 'gpt-5',
          effort: 'medium',
          speed: 'native',
          instructions: '',
          position: 1,
        },
      ],
    })
    const sessionId = created.session.id
    const persistedFrontendId4A = created.session.settings.roles.find(
      (r) => r.slug === 'frontend',
    )!.id

    // Lead run with explicit context window.
    const leadStart = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      expectedCommentsRevision: 0,
      commentIds: [],
      content: 'Implement feature',
      agentId: 'claude',
      roleId: LEAD_ROLE_ID,
      roleSlug: LEAD_ROLE_ID,
      roleDisplayName: 'Lead',
      roleCapability: 'write',
      rolePersistence: 'persistent',
      turnWriteAccess: 'write',
      settingsRevision: 1,
      model: 'claude-sonnet-4-5',
      effort: 'medium',
      route: { type: 'agent', agentId: 'claude' },
    })
    db.conversationRepository.applyEvent(sessionId, leadStart.run.id, {
      agentId: 'claude',
      turnId: 't-lead-1',
      type: 'run.usage.updated',
      usage: {
        inputTokens: 4_000,
        outputTokens: 1_200,
        cacheReadTokens: 30_000,
        cacheWriteTokens: 2_000,
        contextUsedTokens: 36_000,
        contextWindowTokens: 200_000,
        durationMs: 2_500,
      },
    })
    db.conversationRepository.applyEvent(sessionId, leadStart.run.id, {
      agentId: 'claude',
      turnId: 't-lead-1',
      type: 'turn.completed',
      outcome: 'completed',
    })

    // Cold read-only @advisor run — must appear in roleTotals ONLY, NEVER in roleContexts.
    const advisorStart = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      expectedCommentsRevision: 1,
      commentIds: [],
      content: '@advisor review this',
      agentId: 'codex',
      roleId: BUILTIN_ADVISOR_ROLE_ID,
      roleSlug: 'advisor',
      roleDisplayName: 'Advisor',
      roleCapability: 'read_only',
      rolePersistence: 'ephemeral_cold',
      turnWriteAccess: 'read_only',
      settingsRevision: 1,
      model: 'gpt-5',
      effort: 'high',
      route: { type: 'agent', agentId: 'codex' },
    })
    db.conversationRepository.applyEvent(sessionId, advisorStart.run.id, {
      agentId: 'codex',
      turnId: 't-adv-1',
      type: 'run.usage.updated',
      usage: {
        inputTokens: 9_000,
        outputTokens: 800,
        contextUsedTokens: 9_000,
        contextWindowTokens: 258_400,
        durationMs: 1_800,
      },
    })
    db.conversationRepository.applyEvent(sessionId, advisorStart.run.id, {
      agentId: 'codex',
      turnId: 't-adv-1',
      type: 'turn.completed',
      outcome: 'completed',
    })

    // Persistent writable @frontend run WITHOUT contextWindowTokens (honest missing denominator).
    const frontendStart = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      expectedCommentsRevision: 2,
      commentIds: [],
      content: '@frontend build card',
      agentId: 'codex',
      roleId: persistedFrontendId4A,
      roleSlug: 'frontend',
      roleDisplayName: 'Frontend',
      roleCapability: 'write',
      rolePersistence: 'persistent',
      turnWriteAccess: 'write',
      settingsRevision: 1,
      model: 'gpt-5',
      effort: 'medium',
      route: { type: 'agent', agentId: 'codex' },
    })
    db.conversationRepository.applyEvent(sessionId, frontendStart.run.id, {
      agentId: 'codex',
      turnId: 't-fe-1',
      type: 'run.usage.updated',
      usage: {
        inputTokens: 2_500,
        outputTokens: 600,
        contextUsedTokens: 12_345,
      },
    })
    db.conversationRepository.applyEvent(sessionId, frontendStart.run.id, {
      agentId: 'codex',
      turnId: 't-fe-1',
      type: 'turn.completed',
      outcome: 'completed',
    })

    const snapshot = db.conversationRepository.readSessionUsageSnapshot(sessionId)
    expect(snapshot.sessionId).toBe(sessionId)

    // roleContexts includes ONLY persistent roles (Lead + @frontend); cold @advisor is excluded.
    expect(snapshot.roleContexts.map((c) => c.roleId)).toEqual([
      LEAD_ROLE_ID,
      persistedFrontendId4A,
    ])
    expect(snapshot.roleContexts[0]).toMatchObject({
      roleId: LEAD_ROLE_ID,
      contextUsedTokens: 36_000,
      contextWindowTokens: 200_000,
    })
    expect(snapshot.roleContexts[1]?.contextUsedTokens).toBe(12_345)
    expect(snapshot.roleContexts[1]?.contextWindowTokens).toBeUndefined()

    // roleTotals includes ALL 3 roles (Lead first) with accurate sums and backfilled duration.
    expect(snapshot.roleTotals.map((t) => t.roleId)).toContain(LEAD_ROLE_ID)
    expect(snapshot.roleTotals.map((t) => t.roleId)).toContain(BUILTIN_ADVISOR_ROLE_ID)
    expect(snapshot.roleTotals.map((t) => t.roleId)).toContain(persistedFrontendId4A)
    expect(snapshot.roleTotals[0]?.roleId).toBe(LEAD_ROLE_ID)
    const advisorTotal = snapshot.roleTotals.find((t) => t.roleId === BUILTIN_ADVISOR_ROLE_ID)!
    expect(advisorTotal).toMatchObject({
      runCount: 1,
      inputTokens: 9_000,
      outputTokens: 800,
      durationMs: 1_800,
    })

    // Run projection exposes usage cleanly.
    const savedLeadRun = db.conversationRepository.findRun(leadStart.run.id)
    expect(savedLeadRun?.usage).toMatchObject({
      inputTokens: 4_000,
      outputTokens: 1_200,
      contextUsedTokens: 36_000,
      contextWindowTokens: 200_000,
      durationMs: 2_500,
    })
  })

  it('4C: enforces project_scripts CRUD, 16-script cap, reorder, lastUsedAt, and ON DELETE CASCADE', async () => {
    db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
    const project = seedProject(db, 'Scripts Project')
    const repo = db.projectScriptsRepository

    expect(repo.list(project.id)).toEqual([])

    const first = repo.save({
      projectId: project.id,
      name: 'Test',
      command: 'pnpm test',
      icon: 'test',
    })
    const second = repo.save({
      projectId: project.id,
      name: 'Lint',
      command: 'pnpm lint',
      icon: 'lint',
    })
    expect(repo.list(project.id).map((s) => s.id)).toEqual([first.id, second.id])

    // Update existing script in place.
    const updated = repo.save({
      id: first.id,
      projectId: project.id,
      name: 'Unit Tests',
      command: 'pnpm test:unit',
      icon: 'test',
    })
    expect(updated.id).toBe(first.id)
    expect(updated.name).toBe('Unit Tests')

    // Reorder reverses order.
    const reordered = repo.reorder({ projectId: project.id, orderedIds: [second.id, first.id] })
    expect(reordered.map((s) => s.id)).toEqual([second.id, first.id])

    // touchLastUsed updates lastUsedAt.
    const touched = repo.touchLastUsed(project.id, second.id, '2026-12-07T10:00:00.000Z')
    expect(touched?.lastUsedAt).toBe('2026-12-07T10:00:00.000Z')

    // Rejects multiline commands.
    expect(() =>
      repo.save({
        projectId: project.id,
        name: 'Bad',
        command: 'echo a\nrm -rf /',
        icon: 'play',
      }),
    ).toThrow(/single line/u)

    // Fill to MAX_PROJECT_SCRIPTS (16) and verify 17th throws ProjectScriptsLimitError.
    for (let i = 2; i < MAX_PROJECT_SCRIPTS; i += 1) {
      repo.save({
        projectId: project.id,
        name: `Script ${i}`,
        command: `echo ${i}`,
        icon: 'play',
      })
    }
    expect(repo.list(project.id)).toHaveLength(MAX_PROJECT_SCRIPTS)
    expect(() =>
      repo.save({
        projectId: project.id,
        name: 'Overflow',
        command: 'echo overflow',
        icon: 'play',
      }),
    ).toThrow(ProjectScriptsLimitError)

    // Delete works and returns remaining list.
    const del = repo.delete({ projectId: project.id, scriptId: first.id })
    expect(del.deleted).toBe(true)
    expect(del.scripts).toHaveLength(MAX_PROJECT_SCRIPTS - 1)

    // ON DELETE CASCADE cleans up project_scripts when project row is deleted.
    db.drizzle.delete(projects).where(eq(projects.id, project.id)).run()
    expect(repo.list(project.id)).toEqual([])
  })

  it('4D: enforces confirmedFullAccess for default permission, inherits on new sessions only, and preserves session permission while recording read-only turnWriteAccess', async () => {
    db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
    const project = seedProject(db, 'Perm Project')
    const defaultsRepo = db.defaultSessionSettingsRepository

    // Existing session created before changing default permission (starts at 'ask').
    const frontendRoleId = randomUUID()
    const existingSession = seedSession(db, project.id, {
      permissionMode: 'ask',
      lead: {
        agentId: 'codex',
        model: 'gpt-5',
        effort: 'medium',
        speed: 'native',
        capability: 'write',
      },
      roles: [defaultBuiltInAdvisorRole('claude')],
    }).session

    // Saving default permission 'full' without confirmedFullAccess MUST fail.
    const defaultSettingsBase = {
      lead: {
        agentId: 'codex' as const,
        model: 'gpt-5',
        effort: 'medium',
        speed: 'native' as const,
        capability: 'write' as const,
      },
      roles: [defaultBuiltInAdvisorRole('claude')],
      permissionMode: 'full' as const,
    }
    expect(() => defaultsRepo.save(defaultSettingsBase)).toThrow(/explicit confirmation/iu)

    // Saving with confirmedFullAccess: true succeeds and persists permissionMode = 'full'.
    const savedDefaults = defaultsRepo.save(defaultSettingsBase, { confirmedFullAccess: true })
    expect(savedDefaults.settings.permissionMode).toBe('full')
    expect(defaultsRepo.read()?.settings.permissionMode).toBe('full')

    // Existing session's Revision 1 permission MUST remain untouched ('ask').
    expect(db.sessionRepository.find(existingSession.id)?.settings.lead.permissionMode).toBe('ask')

    // New session inherits 'full' as Revision 1, and cross-CLI writable role inherits 'full' via runSettingsAt.
    const newSession = seedSession(db, project.id, {
      permissionMode: 'full',
      lead: {
        agentId: 'codex',
        model: 'gpt-5',
        effort: 'medium',
        speed: 'native',
        capability: 'write',
      },
      roles: [
        defaultBuiltInAdvisorRole('claude'),
        {
          id: frontendRoleId,
          slug: 'frontend',
          isBuiltin: false,
          displayName: 'Frontend',
          specialty: 'UI',
          capability: 'write',
          agentId: 'claude',
          model: 'claude-sonnet-4-5',
          effort: 'medium',
          speed: 'native',
          instructions: '',
          position: 1,
        },
      ],
    }).session
    expect(newSession.settings.lead.permissionMode).toBe('full')
    const persistedFrontendId4D = newSession.settings.roles.find((r) => r.slug === 'frontend')!.id

    // Writable cross-CLI @frontend inherits session 'full' via beginRun -> runSettingsAt.
    const writableSpecialistRun = db.conversationRepository.beginRun({
      sessionId: newSession.id,
      clientMessageId: randomUUID(),
      expectedCommentsRevision: 0,
      commentIds: [],
      content: '@frontend implement card',
      agentId: 'claude',
      roleId: persistedFrontendId4D,
      roleSlug: 'frontend',
      roleDisplayName: 'Frontend',
      roleCapability: 'write',
      rolePersistence: 'persistent',
      turnWriteAccess: 'write',
      settingsRevision: 1,
      model: 'claude-sonnet-4-5',
      effort: 'medium',
      route: { type: 'agent', agentId: 'claude' },
    }).run
    expect(writableSpecialistRun.permissionMode).toBe('full')
    db.conversationRepository.applyEvent(newSession.id, writableSpecialistRun.id, {
      agentId: 'claude',
      turnId: 't-fe-perm',
      type: 'turn.completed',
      outcome: 'completed',
    })

    // Read-only @advisor preserves session 'full' permission while recording turnWriteAccess='read_only'
    // so 3-CLI read-only isolation guards workspace writes without spurious command prompts.
    const advisorRun = db.conversationRepository.beginRun({
      sessionId: newSession.id,
      clientMessageId: randomUUID(),
      expectedCommentsRevision: 1,
      commentIds: [],
      content: '@advisor check diff',
      agentId: 'claude',
      roleId: BUILTIN_ADVISOR_ROLE_ID,
      roleSlug: 'advisor',
      roleDisplayName: 'Advisor',
      roleCapability: 'read_only',
      rolePersistence: 'ephemeral_cold',
      turnWriteAccess: 'read_only',
      settingsRevision: 1,
      model: 'claude-sonnet-4-5',
      effort: 'medium',
      route: { type: 'agent', agentId: 'claude' },
    }).run
    expect(advisorRun.permissionMode).toBe('full')
    expect(advisorRun.roleCapability).toBe('read_only')
    expect(advisorRun.turnWriteAccess).toBe('read_only')
    db.conversationRepository.applyEvent(newSession.id, advisorRun.id, {
      agentId: 'claude',
      turnId: 't-adv-perm',
      type: 'turn.completed',
      outcome: 'completed',
    })

    // Read-only turn on a writable role also preserves session permission while recording read_only turnWriteAccess.
    const readOnlyTurnRun = db.conversationRepository.beginRun({
      sessionId: newSession.id,
      clientMessageId: randomUUID(),
      expectedCommentsRevision: 2,
      commentIds: [],
      content: '@frontend inspect only',
      agentId: 'claude',
      roleId: persistedFrontendId4D,
      roleSlug: 'frontend',
      roleDisplayName: 'Frontend',
      roleCapability: 'write',
      rolePersistence: 'persistent',
      turnWriteAccess: 'read_only',
      settingsRevision: 1,
      model: 'claude-sonnet-4-5',
      effort: 'medium',
      route: { type: 'agent', agentId: 'claude' },
    }).run
    expect(readOnlyTurnRun.permissionMode).toBe('full')
    expect(readOnlyTurnRun.turnWriteAccess).toBe('read_only')

    // Read-only Lead preserves session permission while recording read_only capability and turnWriteAccess.
    const readOnlyLeadSession = seedSession(db, project.id, {
      permissionMode: 'full',
      lead: {
        agentId: 'codex',
        model: 'gpt-5',
        effort: 'medium',
        speed: 'native',
        capability: 'read_only',
      },
      roles: [defaultBuiltInAdvisorRole('claude')],
    }).session
    const readOnlyLeadRun = db.conversationRepository.beginRun({
      sessionId: readOnlyLeadSession.id,
      clientMessageId: randomUUID(),
      expectedCommentsRevision: 0,
      commentIds: [],
      content: 'Analyze repo',
      agentId: 'codex',
      roleId: LEAD_ROLE_ID,
      roleSlug: LEAD_ROLE_ID,
      roleDisplayName: 'Lead',
      roleCapability: 'read_only',
      rolePersistence: 'persistent',
      turnWriteAccess: 'read_only',
      settingsRevision: 1,
      model: 'gpt-5',
      effort: 'medium',
      route: { type: 'agent', agentId: 'codex' },
    }).run
    expect(readOnlyLeadRun.permissionMode).toBe('full')
    expect(readOnlyLeadRun.roleCapability).toBe('read_only')
    expect(readOnlyLeadRun.turnWriteAccess).toBe('read_only')

    // Downgrading default permission to 'ask':
    // 1) A Codex session creation omitting permissionMode MUST inherit persisted default 'ask' (NOT 'native').
    // 2) An explicit 'full' session creation without confirmedFullAccess MUST fail inside the creation transaction.
    defaultsRepo.save({ ...defaultSettingsBase, permissionMode: 'ask' })
    const omittedPermSession = seedSession(db, project.id, {
      lead: {
        agentId: 'codex',
        model: 'gpt-5',
        effort: 'medium',
        speed: 'native',
        capability: 'write',
      },
      roles: [defaultBuiltInAdvisorRole('claude')],
    }).session
    expect(omittedPermSession.settings.lead.permissionMode).toBe('ask')

    expect(() =>
      seedSession(db!, project.id, {
        permissionMode: 'full',
        lead: {
          agentId: 'codex',
          model: 'gpt-5',
          effort: 'medium',
          speed: 'native',
          capability: 'write',
        },
        roles: [defaultBuiltInAdvisorRole('claude')],
      }),
    ).toThrow(SessionPermissionConfirmationError)

    // With explicit confirmedFullAccess: true in options, explicit 'full' succeeds even when default is 'ask'.
    const explicitlyConfirmed = db.sessionRepository.create(
      {
        id: randomUUID(),
        projectId: project.id,
        title: 'Confirmed Full Session',
        createdAt: new Date().toISOString(),
      },
      {
        permissionMode: 'full',
        lead: {
          agentId: 'codex',
          model: 'gpt-5',
          effort: 'medium',
          speed: 'native',
          capability: 'write',
        },
        roles: [defaultBuiltInAdvisorRole('claude')],
      },
      null,
      undefined,
      undefined,
      { confirmedFullAccess: true },
    ).session
    expect(explicitlyConfirmed.settings.lead.permissionMode).toBe('full')
  })
})
