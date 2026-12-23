import Database from 'better-sqlite3'
import { eq, sql } from 'drizzle-orm'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  BUILTIN_ADVISOR_ROLE_ID,
  defaultBuiltInAdvisorRole,
  MAX_PINNED_SESSIONS_PER_PROJECT,
  projectSchema,
  type DefaultSessionSettings,
} from '@pact/contracts'

import { PactDatabase } from './pact-database.js'
import { projectDefaultRoles, projectSessionDefaults, sessions } from './schema/index.js'
import {
  SessionPermissionConfirmationError,
  SessionPinLimitError,
  SessionSettingsConflictError,
  StaleSessionGroupError,
} from './session-repository.js'
import { WorkspaceArchiveConflictError } from './workspace-archive-repository.js'

const migrationsFolder = resolve(import.meta.dirname, '../drizzle')
const tempDirs: string[] = []

function makeSettings(overrides: Partial<DefaultSessionSettings> = {}): DefaultSessionSettings {
  return {
    lead: {
      agentId: 'claude',
      model: 'claude-sonnet-4-5',
      effort: 'medium',
      speed: 'native',
      capability: 'write',
      instructions: '',
    },
    roles: [defaultBuiltInAdvisorRole('codex')],
    permissionMode: 'ask',
    ...overrides,
  }
}

function seedProject(db: PactDatabase, name = 'Demo Repo') {
  const id = randomUUID()
  db.projectCatalogRepository.add({
    id,
    directoryPath: `/tmp/pact-m5-test-${id}`,
    name,
    kind: 'git',
    createdAt: new Date().toISOString(),
  })
  return db.projectCatalogRepository.find(id)!
}

function seedSession(
  db: PactDatabase,
  projectId: string,
  options?: {
    title?: string
    createdAt?: string
    settings?: DefaultSessionSettings
    groupId?: string | null
    expectedGroupRevision?: number
    confirmedFullAccess?: boolean
    saveAsProjectDefaults?: boolean
  },
) {
  return db.sessionRepository.create(
    {
      id: randomUUID(),
      projectId,
      title: options?.title ?? 'Test Session',
      createdAt: options?.createdAt ?? new Date().toISOString(),
    },
    options?.settings ?? makeSettings(),
    options?.groupId ?? null,
    options?.expectedGroupRevision,
    undefined,
    {
      ...(options?.confirmedFullAccess !== undefined
        ? { confirmedFullAccess: options.confirmedFullAccess }
        : {}),
      ...(options?.saveAsProjectDefaults !== undefined
        ? { saveAsProjectDefaults: options.saveAsProjectDefaults }
        : {}),
    },
  )
}

describe('M5-1 persistence: 5B session pinning & 5C project session defaults', () => {
  let db: PactDatabase | undefined

  afterEach(async () => {
    db?.close()
    db = undefined
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  it('0120 upgrade from 0119 preserves existing data, enforces constraints/triggers, and uses sessions_project_pinned_idx without temp sort', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pact-m5-upgrade-'))
    tempDirs.push(dir)
    const filePath = join(dir, 'pact.sqlite')
    const allMigrations = readMigrationFiles({ migrationsFolder })
    expect(allMigrations.length).toBeGreaterThanOrEqual(121)

    // Seed a database stopped at 0119 (one migration before 0120).
    const prior = new Database(filePath)
    const existingProjectId = randomUUID()
    const existingSessionId = randomUUID()
    const now = '2026-12-08T01:00:00.000Z'
    try {
      prior.pragma('foreign_keys = ON')
      prior.exec(
        'CREATE TABLE __drizzle_migrations (id SERIAL PRIMARY KEY, hash TEXT NOT NULL, created_at NUMERIC)',
      )
      prior.transaction(() => {
        for (const migration of allMigrations.slice(0, 120)) {
          for (const statement of migration.sql) prior.exec(statement)
          prior
            .prepare('INSERT INTO __drizzle_migrations(hash, created_at) VALUES (?, ?)')
            .run(migration.hash, migration.folderMillis)
        }
        prior
          .prepare(
            `INSERT INTO projects(id, name, directory_path, kind, created_at) VALUES (?, 'Legacy Repo', '/tmp/legacy-repo', 'git', ?)`,
          )
          .run(existingProjectId, now)
        prior
          .prepare(
            `INSERT INTO sessions(id, project_id, title, title_source, status, settings_revision, created_at, updated_at) VALUES (?, ?, 'Pre-0120 Session', 'user', 'idle', 1, ?, ?)`,
          )
          .run(existingSessionId, existingProjectId, now, now)
        prior
          .prepare(
            `INSERT INTO session_settings_revisions(session_id, revision, lead_agent_id, lead_speed, lead_permission_mode, lead_capability, running_message_policy, created_at) VALUES (?, 1, 'claude', 'native', 'ask', 'write', 'next_round', ?)`,
          )
          .run(existingSessionId, now)
        prior
          .prepare(
            `INSERT INTO session_roles(id, session_id, slug, is_builtin, definition_revision, display_name, specialty, capability, agent_id, speed, instructions, position, created_at, updated_at) VALUES ('builtin:advisor', ?, 'advisor', 1, 1, 'Chief Advisor', 'Review', 'read_only', 'codex', 'native', '', 0, ?, ?)`,
          )
          .run(existingSessionId, now, now)
      })()
    } finally {
      prior.close()
    }

    db = await PactDatabase.open({ filePath, migrationsFolder })
    const project = db.projectCatalogRepository.find(existingProjectId)
    expect(project).toBeDefined()
    expect(project?.hasCustomSessionDefaults).toBeUndefined()
    const session = db.sessionRepository.find(existingSessionId)
    expect(session).toBeDefined()
    expect(session?.pinnedAt).toBeUndefined()

    // Save a custom project override, then verify SQLite triggers guard @advisor while cascade reset succeeds.
    db.defaultSessionSettingsRepository.saveProjectOverride(existingProjectId, makeSettings())
    let deleteTriggerMessage = ''
    try {
      db.drizzle.run(
        sql`DELETE FROM project_default_roles WHERE project_id = ${existingProjectId} AND is_builtin = 1`,
      )
    } catch (error) {
      deleteTriggerMessage = String(
        error instanceof Error && error.cause instanceof Error ? error.cause.message : error,
      )
    }
    expect(deleteTriggerMessage).toMatch(/cannot delete built-in advisor role/u)

    let updateTriggerMessage = ''
    try {
      db.drizzle.run(
        sql`UPDATE project_default_roles SET capability = 'write' WHERE project_id = ${existingProjectId} AND is_builtin = 1`,
      )
    } catch (error) {
      updateTriggerMessage = String(
        error instanceof Error && error.cause instanceof Error ? error.cause.message : error,
      )
    }
    expect(updateTriggerMessage).toMatch(/cannot mutate protected built-in advisor fields/u)
    expect(() =>
      db!.drizzle.run(
        sql`UPDATE project_session_defaults SET permission_mode = 'invalid' WHERE project_id = ${existingProjectId}`,
      ),
    ).toThrow(/Failed to run the query/u)

    // Deleting project_session_defaults cascades cleanly even past the BEFORE DELETE trigger.
    db.defaultSessionSettingsRepository.resetProjectOverride(existingProjectId)
    expect(
      db.drizzle
        .select({ id: projectDefaultRoles.id })
        .from(projectDefaultRoles)
        .where(eq(projectDefaultRoles.projectId, existingProjectId))
        .all(),
    ).toEqual([])

    // Verify EXPLAIN QUERY PLAN uses sessions_project_pinned_idx with ZERO TEMP B-TREE sort.
    const planForward = db.drizzle.all<{ detail: string }>(sql`
      EXPLAIN QUERY PLAN
      SELECT id FROM sessions
      WHERE project_id = ${existingProjectId}
        AND pinned_at IS NOT NULL
        AND parent_session_id IS NULL
        AND status <> 'archived'
        AND archived_at IS NULL
        AND sidebar_hidden = 0
      ORDER BY pinned_at DESC, id DESC
      LIMIT 6
    `)
    const planText = planForward.map((row) => row.detail).join('\n')
    expect(planText).toContain('sessions_project_pinned_idx')
    expect(planText).not.toContain('TEMP B-TREE')
  })

  it('5B: preserves group_id when pinning/unpinning, avoids duplicates across scopes, and supports locateSessionNavigation', async () => {
    db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
    const project = seedProject(db, 'Pact')

    const s1 = seedSession(db, project.id, {
      title: 'Ungrouped A',
      createdAt: '2026-12-08T01:00:00.000Z',
    }).session
    const s2 = seedSession(db, project.id, {
      title: 'Grouped B',
      createdAt: '2026-12-08T02:00:00.000Z',
    }).session
    const s3 = seedSession(db, project.id, {
      title: 'Grouped C',
      createdAt: '2026-12-08T03:00:00.000Z',
    }).session

    const groupId = randomUUID()
    const createdGroup = db.sessionRepository.createSessionGroup({
      projectId: project.id,
      groupId,
      name: 'Architecture',
      color: 'blue',
      expectedRevision: 0,
      sessionId: s2.id,
    })
    const addedThird = db.sessionRepository.setSessionGroup({
      projectId: project.id,
      sessionId: s3.id,
      groupId,
      placement: { kind: 'after', sessionId: s2.id },
      expectedRevision: createdGroup.revision,
    })
    expect(addedThird.revision).toBe(2)

    // Initially no pinned sessions; group contains [s2, s3] in order.
    const initialUngrouped = db.sessionRepository.readSessionPage({
      projectId: project.id,
      scope: { kind: 'ungrouped' },
    })
    expect(initialUngrouped.hasPinned).toBe(false)
    expect(initialUngrouped.sessions.map((s) => s.id)).toEqual([s1.id])

    const initialGroup = db.sessionRepository.readSessionPage({
      projectId: project.id,
      scope: { kind: 'group', groupId },
    })
    expect(initialGroup.sessions.map((s) => s.id)).toEqual([s2.id, s3.id])

    // Pin s2 (grouped) and s1 (ungrouped).
    const pinnedS2 = db.sessionRepository.setPinned({ sessionId: s2.id, pinned: true })
    expect(pinnedS2.session.pinnedAt).toBeDefined()
    expect(pinnedS2.session.groupId).toBe(groupId)
    expect(pinnedS2.groupRevision).toBe(3)

    // Pinning s2 removes it from the group page (no duplication), while keeping the group intact.
    const groupWhilePinned = db.sessionRepository.readSessionPage({
      projectId: project.id,
      scope: { kind: 'group', groupId },
    })
    expect(groupWhilePinned.hasPinned).toBe(true)
    expect(groupWhilePinned.sessions.map((s) => s.id)).toEqual([s3.id])

    // Pin s3 too — even with all members pinned, the group is NOT dissolved.
    db.sessionRepository.setPinned({ sessionId: s3.id, pinned: true })
    const groupAllPinned = db.sessionRepository.readSessionPage({
      projectId: project.id,
      scope: { kind: 'group', groupId },
    })
    expect(groupAllPinned.sessions).toEqual([])
    expect(db.sessionRepository.readSessionGroup({ projectId: project.id, groupId }).exists).toBe(
      true,
    )

    // Pinned scope returns pinned sessions preserving groupId.
    const pinnedPage = db.sessionRepository.readSessionPage({
      projectId: project.id,
      scope: { kind: 'pinned' },
    })
    expect(pinnedPage.hasPinned).toBe(true)
    expect(pinnedPage.sessions.map((s) => s.id).toSorted()).toEqual([s2.id, s3.id].toSorted())
    expect(pinnedPage.sessions.find((s) => s.id === s2.id)?.groupId).toBe(groupId)

    // locateSessionNavigation locates pinned session in pinned scope.
    const locatedPinned = db.sessionRepository.locateSessionNavigation({
      projectId: project.id,
      sessionId: s2.id,
    })
    expect(locatedPinned.hasPinned).toBe(true)
    expect(locatedPinned.membership.pinnedAt).toBe(pinnedS2.session.pinnedAt)
    expect(locatedPinned.membership.groupId).toBe(groupId)
    expect(locatedPinned.sessions.some((s) => s.id === s2.id)).toBe(true)

    // Flat readPage (used by search hydration) still includes pinned sessions with pinnedAt set.
    const flatCatalog = db.sessionRepository.readPage(project.id)
    expect(flatCatalog.sessions.find((s) => s.id === s2.id)?.pinnedAt).toBe(
      pinnedS2.session.pinnedAt,
    )

    // Unpin both s2 and s3 — they return to their EXACT original group positions [s2, s3].
    const unpinnedS2 = db.sessionRepository.setPinned({ sessionId: s2.id, pinned: false })
    expect(unpinnedS2.session.pinnedAt).toBeUndefined()
    expect(unpinnedS2.session.groupId).toBe(groupId)
    db.sessionRepository.setPinned({ sessionId: s3.id, pinned: false })

    const restoredGroup = db.sessionRepository.readSessionPage({
      projectId: project.id,
      scope: { kind: 'group', groupId },
    })
    expect(restoredGroup.hasPinned).toBe(false)
    expect(restoredGroup.sessions.map((s) => s.id)).toEqual([s2.id, s3.id])
  })

  it('5B: enforces per-project limit of 12, paginates pinned scope cleanly, clears pin on archive/hide, and rejects side chats/archived sessions', async () => {
    db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
    const projectA = seedProject(db, 'Project A')
    const projectB = seedProject(db, 'Project B')

    const sessionsA: string[] = []
    for (let i = 0; i < MAX_PINNED_SESSIONS_PER_PROJECT + 1; i++) {
      const created = seedSession(db, projectA.id, {
        title: `Session ${i + 1}`,
        createdAt: `2026-12-08T01:${String(i).padStart(2, '0')}:00.000Z`,
      })
      sessionsA.push(created.session.id)
    }
    const sessionB = seedSession(db, projectB.id, { title: 'Other Project Session' }).session

    for (let i = 0; i < MAX_PINNED_SESSIONS_PER_PROJECT; i++) {
      db.sessionRepository.setPinned({ sessionId: sessionsA[i]!, pinned: true })
    }

    // Re-pinning an already-pinned session at the limit is idempotent.
    const idempotent = db.sessionRepository.setPinned({
      sessionId: sessionsA[0]!,
      pinned: true,
    })
    expect(idempotent.session.pinnedAt).toBeDefined()

    // 13th pin in Project A throws SessionPinLimitError.
    expect(() =>
      db!.sessionRepository.setPinned({
        sessionId: sessionsA[MAX_PINNED_SESSIONS_PER_PROJECT]!,
        pinned: true,
      }),
    ).toThrow(SessionPinLimitError)

    // Pinning in Project B is completely independent.
    expect(
      db.sessionRepository.setPinned({ sessionId: sessionB.id, pinned: true }).session.pinnedAt,
    ).toBeDefined()

    // Paginate through all 12 pinned sessions in Project A (5 + 5 + 2) both older and newer.
    const page1 = db.sessionRepository.readSessionPage({
      projectId: projectA.id,
      scope: { kind: 'pinned' },
    })
    expect(page1.sessions).toHaveLength(5)
    expect(page1.nextCursor?.scope).toEqual({ kind: 'pinned' })
    expect(page1.nextCursor?.pinnedAt).toBeDefined()

    const page2 = db.sessionRepository.readSessionPage({
      projectId: projectA.id,
      scope: { kind: 'pinned' },
      cursor: page1.nextCursor,
    })
    expect(page2.sessions).toHaveLength(5)
    expect(page2.nextCursor).toBeDefined()
    expect(page2.previousCursor).toBeDefined()

    const page3 = db.sessionRepository.readSessionPage({
      projectId: projectA.id,
      scope: { kind: 'pinned' },
      cursor: page2.nextCursor,
    })
    expect(page3.sessions).toHaveLength(2)
    expect(page3.nextCursor).toBeUndefined()

    const allPagedIds = [
      ...page1.sessions.map((s) => s.id),
      ...page2.sessions.map((s) => s.id),
      ...page3.sessions.map((s) => s.id),
    ]
    expect(new Set(allPagedIds).size).toBe(MAX_PINNED_SESSIONS_PER_PROJECT)

    // Reverse pagination ('newer') from page2 returns page1 in exact order.
    const backToPage1 = db.sessionRepository.readSessionPage({
      projectId: projectA.id,
      scope: { kind: 'pinned' },
      cursor: page2.previousCursor,
    })
    expect(backToPage1.sessions.map((s) => s.id)).toEqual(page1.sessions.map((s) => s.id))

    // Archiving a pinned session clears pinned_at in the same transaction & frees a slot.
    const archived = db.sessionRepository.archive(sessionsA[0]!)
    expect(archived.session.pinnedAt).toBeUndefined()
    const rawArchivedRow = db.drizzle
      .select({ pinnedAt: sessions.pinnedAt })
      .from(sessions)
      .where(eq(sessions.id, sessionsA[0]!))
      .get()
    expect(rawArchivedRow?.pinnedAt).toBeNull()

    // Now the 13th session can be pinned!
    expect(
      db.sessionRepository.setPinned({
        sessionId: sessionsA[MAX_PINNED_SESSIONS_PER_PROJECT]!,
        pinned: true,
      }).session.pinnedAt,
    ).toBeDefined()

    // Pinning an archived session is rejected.
    expect(() =>
      db!.sessionRepository.setPinned({ sessionId: sessionsA[0]!, pinned: true }),
    ).toThrow(SessionSettingsConflictError)

    // Restoring the archived session keeps it unpinned.
    const restored = db.sessionRepository.restore(sessionsA[0]!)
    expect(restored.session.pinnedAt).toBeUndefined()

    // Hiding a pinned session clears pinned_at atomically and blocks re-pinning while hidden.
    const hidden = db.sessionRepository.setSidebarHidden({
      sessionId: sessionsA[1]!,
      hidden: true,
    })
    expect(hidden.session.pinnedAt).toBeUndefined()
    expect(() =>
      db!.sessionRepository.setPinned({ sessionId: sessionsA[1]!, pinned: true }),
    ).toThrow(SessionSettingsConflictError)

    // Side chats cannot be pinned.
    const sideChatId = randomUUID()
    const cutoffId = randomUUID()
    const now = new Date().toISOString()
    db.drizzle.run(
      sql`INSERT INTO sessions(id, project_id, title, title_source, status, settings_revision, parent_session_id, side_chat_origin, anchor_cutoff_id, sidebar_hidden, created_at, updated_at) VALUES (${sideChatId}, ${projectA.id}, 'Side chat', 'placeholder', 'draft', 1, ${sessionsA[2]!}, 'btw', ${cutoffId}, 1, ${now}, ${now})`,
    )
    expect(() => db!.sessionRepository.setPinned({ sessionId: sideChatId, pinned: true })).toThrow(
      SessionSettingsConflictError,
    )
  })

  it('5C: manages two-state project session defaults, enforces confirmedFullAccess, preserves existing sessions, and supports atomic saveAsProjectDefaults', async () => {
    db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
    const projectA = seedProject(db, 'Pact')
    const projectB = seedProject(db, 'WebApp')

    const appDefaults = makeSettings({
      lead: {
        agentId: 'claude',
        model: 'claude-sonnet-4-5',
        effort: 'medium',
        speed: 'native',
        capability: 'write',
        instructions: '',
      },
      roles: [defaultBuiltInAdvisorRole('codex')],
      permissionMode: 'ask',
    })
    db.defaultSessionSettingsRepository.save(appDefaults)

    // Existing session created before any project override.
    const existingSession = seedSession(db, projectA.id, {
      title: 'Existing Session',
      settings: appDefaults,
    }).session

    // Initial state: both projects inherit App defaults.
    const initialA = db.defaultSessionSettingsRepository.readProjectDefaultsState(projectA.id)
    expect(initialA.mode).toBe('inherit')
    expect(initialA.projectOverride).toBeUndefined()
    expect(initialA.effective?.settings).toEqual(appDefaults)
    expect(db.projectCatalogRepository.find(projectA.id)?.hasCustomSessionDefaults).toBeUndefined()

    // Full access without confirmation is rejected.
    const customRoleId = randomUUID()
    const projectACustomFull = makeSettings({
      lead: {
        agentId: 'codex',
        model: 'gpt-6.2-astra',
        effort: 'high',
        speed: 'native',
        capability: 'write',
      },
      roles: [
        defaultBuiltInAdvisorRole('claude', { model: 'claude-opus-4-6', effort: 'high' }),
        {
          id: customRoleId,
          slug: 'electron-ui',
          isBuiltin: false,
          displayName: 'Electron UI',
          specialty: 'Desktop renderer views',
          capability: 'write',
          writeScope: ['apps/desktop/**'],
          agentId: 'agy',
          model: 'gemini-4-neon',
          effort: 'medium',
          speed: 'native',
          instructions: 'Keep UI minimal.',
          position: 1,
        },
      ],
      permissionMode: 'full',
    })
    expect(() =>
      db!.defaultSessionSettingsRepository.saveProjectOverride(projectA.id, projectACustomFull),
    ).toThrow(SessionPermissionConfirmationError)

    // Saving with confirmedFullAccess: true succeeds and isolates Project A from Project B and App defaults.
    const savedA = db.defaultSessionSettingsRepository.saveProjectOverride(
      projectA.id,
      projectACustomFull,
      { confirmedFullAccess: true },
    )
    expect(savedA.mode).toBe('custom')
    expect(savedA.projectOverride?.settings.lead.agentId).toBe('codex')
    expect(savedA.projectOverride?.settings.permissionMode).toBe('full')
    expect(savedA.projectOverride?.settings.roles.map((r) => r.slug)).toEqual([
      'advisor',
      'electron-ui',
    ])
    expect(savedA.appDefaults?.settings.lead.agentId).toBe('claude')
    expect(db.projectCatalogRepository.find(projectA.id)?.hasCustomSessionDefaults).toBe(true)
    expect(db.projectCatalogRepository.find(projectB.id)?.hasCustomSessionDefaults).toBeUndefined()
    // F2 guard: projectSchema accepts literal true or omitted, and rejects false.
    const validProjectA = db.projectCatalogRepository.find(projectA.id)!
    expect(projectSchema.safeParse(validProjectA).success).toBe(true)
    expect(
      projectSchema.safeParse({ ...validProjectA, hasCustomSessionDefaults: undefined }).success,
    ).toBe(true)
    expect(
      projectSchema.safeParse({ ...validProjectA, hasCustomSessionDefaults: false }).success,
    ).toBe(false)
    expect(db.defaultSessionSettingsRepository.readProjectDefaultsState(projectB.id).mode).toBe(
      'inherit',
    )

    // Existing sessions in Project A were NOT mutated.
    const existingAfter = db.sessionRepository.find(existingSession.id)!
    expect(existingAfter.settingsRevision).toBe(1)
    expect(existingAfter.settings.lead.agentId).toBe('claude')
    expect(existingAfter.settings.lead.permissionMode).toBe('ask')
    expect(existingAfter.settings.roles.map((r) => r.slug)).toEqual(['advisor'])

    // New session in Project A inherits Project A's confirmed 'full' permission without re-confirmation.
    const inheritedFullSession = seedSession(db, projectA.id, {
      title: 'Inherited Full Session',
      settings: savedA.effective!.settings,
    }).session
    expect(inheritedFullSession.settings.lead.permissionMode).toBe('full')
    expect(inheritedFullSession.settings.lead.agentId).toBe('codex')

    // Downgrading Project A override by omitting permissionMode clears DB permission_mode to NULL
    // (never silently retains 'full') — AND does NOT fall back to App default even if App default is 'full'!
    db.defaultSessionSettingsRepository.save(makeSettings({ permissionMode: 'full' }), {
      confirmedFullAccess: true,
    })
    const downgradedSettings: DefaultSessionSettings = {
      lead: projectACustomFull.lead,
      roles: [defaultBuiltInAdvisorRole('claude')],
    }
    const downgradedA = db.defaultSessionSettingsRepository.saveProjectOverride(
      projectA.id,
      downgradedSettings,
    )
    expect(downgradedA.projectOverride?.settings.permissionMode).toBeUndefined()
    expect(db.defaultSessionSettingsRepository.readEffectivePermissionMode(projectA.id)).toEqual({
      source: 'project',
      permissionMode: undefined,
    })
    // Because Project A's override does NOT grant 'full', creating a 'full' session in Project A
    // without explicit confirmation MUST fail even though App default is 'full'!
    expect(() =>
      seedSession(db!, projectA.id, {
        settings: makeSettings({ permissionMode: 'full' }),
      }),
    ).toThrow(SessionPermissionConfirmationError)

    // Resetting Project A restores inheritance from App defaults and clears hasCustomSessionDefaults.
    const resetA = db.defaultSessionSettingsRepository.resetProjectOverride(projectA.id)
    expect(resetA.mode).toBe('inherit')
    expect(resetA.projectOverride).toBeUndefined()
    expect(resetA.effective?.settings.permissionMode).toBe('full')
    expect(db.projectCatalogRepository.find(projectA.id)?.hasCustomSessionDefaults).toBeUndefined()
    expect(
      db.drizzle
        .select({ projectId: projectSessionDefaults.projectId })
        .from(projectSessionDefaults)
        .where(eq(projectSessionDefaults.projectId, projectA.id))
        .all(),
    ).toEqual([])
    expect(
      db.drizzle
        .select({ id: projectDefaultRoles.id })
        .from(projectDefaultRoles)
        .where(eq(projectDefaultRoles.projectId, projectA.id))
        .all(),
    ).toEqual([])

    // Atomic saveAsProjectDefaults on SessionRepository.create:
    // 1) Rejecting unconfirmed full access rolls back BOTH session and project override.
    const sessionIdBeforeFail = randomUUID()
    expect(() =>
      db!.sessionRepository.create(
        {
          id: sessionIdBeforeFail,
          projectId: projectB.id,
          title: 'Unconfirmed Full Save',
          createdAt: new Date().toISOString(),
        },
        makeSettings({ permissionMode: 'full' }),
        null,
        undefined,
        undefined,
        { saveAsProjectDefaults: true },
      ),
    ).toThrow(SessionPermissionConfirmationError)
    expect(db.sessionRepository.find(sessionIdBeforeFail)).toBeUndefined()
    expect(db.defaultSessionSettingsRepository.readProjectOverride(projectB.id)).toBeUndefined()

    // 2) Stale group revision failure rolls back BOTH session and project override atomically.
    const groupB = randomUUID()
    db.sessionRepository.createSessionGroup({
      projectId: projectB.id,
      groupId: groupB,
      name: 'Feature',
      color: 'green',
      expectedRevision: 0,
    })
    expect(() =>
      seedSession(db!, projectB.id, {
        settings: makeSettings({ permissionMode: 'auto' }),
        groupId: groupB,
        expectedGroupRevision: 999,
        saveAsProjectDefaults: true,
      }),
    ).toThrow(StaleSessionGroupError)
    expect(db.defaultSessionSettingsRepository.readProjectOverride(projectB.id)).toBeUndefined()

    // 3) Valid create with saveAsProjectDefaults commits BOTH session and project override atomically.
    const customB = makeSettings({
      lead: {
        agentId: 'agy',
        model: 'gemini-4-neon',
        effort: 'high',
        speed: 'native',
        capability: 'read_only',
      },
      roles: [
        defaultBuiltInAdvisorRole('codex'),
        {
          id: randomUUID(),
          slug: 'coder',
          isBuiltin: false,
          displayName: 'Coder',
          specialty: 'TypeScript implementation',
          capability: 'write',
          agentId: 'codex',
          model: 'gpt-6.2-sol',
          effort: 'medium',
          speed: 'native',
          instructions: '',
          position: 1,
        },
      ],
      permissionMode: 'auto',
    })
    const createdWithSave = seedSession(db, projectB.id, {
      settings: customB,
      saveAsProjectDefaults: true,
    })
    expect(createdWithSave.session.settings.lead.agentId).toBe('agy')
    expect(createdWithSave.session.settings.lead.capability).toBe('read_only')
    expect(createdWithSave.session.settings.lead.permissionMode).toBe('auto')
    const savedOverrideB = db.defaultSessionSettingsRepository.readProjectOverride(projectB.id)
    expect(savedOverrideB?.settings.lead.agentId).toBe('agy')
    expect(savedOverrideB?.settings.permissionMode).toBe('auto')
    expect(savedOverrideB?.settings.roles.map((r) => r.id)).toContain(BUILTIN_ADVISOR_ROLE_ID)
    expect(db.projectCatalogRepository.find(projectB.id)?.hasCustomSessionDefaults).toBe(true)

    // F1 guard 1: App default is 'full', project is 'inherit'; create with saveAsProjectDefaults: true
    // and omitted permissionMode must NOT leak App's 'full' into the created session or saved override.
    const projectC = seedProject(db, 'InheritFullGuard')
    const settingsOmitPerm: DefaultSessionSettings = {
      lead: {
        agentId: 'claude',
        model: 'claude-sonnet-4-5',
        effort: 'medium',
        speed: 'native',
        capability: 'write',
      },
      roles: [defaultBuiltInAdvisorRole('codex')],
    }
    const createdC = seedSession(db, projectC.id, {
      settings: settingsOmitPerm,
      saveAsProjectDefaults: true,
    })
    expect(createdC.session.settings.lead.permissionMode).toBe('ask')
    expect(
      db.defaultSessionSettingsRepository.readProjectOverride(projectC.id)?.settings.permissionMode,
    ).toBeUndefined()

    // F1 guard 2: Project already had custom 'full' override; create with saveAsProjectDefaults: true
    // and omitted permissionMode downgrades BOTH the project override and the new session away from 'full'.
    db.defaultSessionSettingsRepository.saveProjectOverride(
      projectC.id,
      makeSettings({ permissionMode: 'full' }),
      { confirmedFullAccess: true },
    )
    const downgradedC = seedSession(db, projectC.id, {
      settings: settingsOmitPerm,
      saveAsProjectDefaults: true,
    })
    expect(downgradedC.session.settings.lead.permissionMode).toBe('ask')
    expect(
      db.defaultSessionSettingsRepository.readProjectOverride(projectC.id)?.settings.permissionMode,
    ).toBeUndefined()

    // Archived projects reject saving/resetting project defaults.
    db.projectCatalogRepository.archive(projectB.id)
    expect(() =>
      db!.defaultSessionSettingsRepository.saveProjectOverride(projectB.id, makeSettings()),
    ).toThrow(WorkspaceArchiveConflictError)
    expect(() => db!.defaultSessionSettingsRepository.resetProjectOverride(projectB.id)).toThrow(
      WorkspaceArchiveConflictError,
    )
  })

  it('5B: rolls back pinnedAt, sessionGroupRevision, and catalogRevision atomically when pin response exceeds 1 MiB', async () => {
    db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
    const project = seedProject(db, 'Oversized Pin Project')
    const created = seedSession(db, project.id, {
      title: 'Normal Title',
      createdAt: '2026-12-08T01:00:00.000Z',
    })
    const beforeChange = db.sessionRepository.change(created.session.id)
    const beforeGroupRev = db.sessionRepository.readSessionGroups({
      projectId: project.id,
    }).revision

    // Pad title in SQLite directly so adding pinnedAt + groupRevision pushes the SessionCatalogChange over 1 MiB.
    const rawSize = Buffer.byteLength(JSON.stringify(beforeChange), 'utf8')
    const padLength = Math.max(1024, 1024 * 1024 - rawSize + 2048)
    db.drizzle.run(
      sql`UPDATE sessions SET title = ${'x'.repeat(padLength)} WHERE id = ${created.session.id}`,
    )

    expect(() =>
      db!.sessionRepository.setPinned({ sessionId: created.session.id, pinned: true }),
    ).toThrow(/1 MiB Catalog limit/u)

    // Verify all three persistent fields rolled back cleanly inside the transaction.
    const [row] = db.drizzle.all<{ pinned_at: string | null }>(
      sql`SELECT pinned_at FROM sessions WHERE id = ${created.session.id}`,
    )
    expect(row?.pinned_at).toBeNull()
    expect(db.sessionRepository.readSessionGroups({ projectId: project.id }).revision).toBe(
      beforeGroupRev,
    )
    const [catRow] = db.drizzle.all<{ revision: number }>(
      sql`SELECT revision FROM session_catalog_revisions WHERE id = 1`,
    )
    expect(catRow?.revision).toBe(beforeChange.revision)
  })
})
