import Database from 'better-sqlite3'
import { and, eq } from 'drizzle-orm'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  defaultBuiltInAdvisorRole,
  LEAD_ROLE_ID,
  MAX_ROLE_INSTRUCTIONS_BYTES,
} from '@pact/contracts'

import { PactDatabase } from './pact-database.js'
import { agentRuns, nativeAgentContexts } from './schema/index.js'
import { sha256InstructionsHex } from './session-repository/session-role-queries.js'

const migrationsFolder = resolve(import.meta.dirname, '../drizzle')
const databases: PactDatabase[] = []
const directories: string[] = []
const now = '2026-12-23T06:00:00.000Z'

afterEach(async () => {
  for (const db of databases.splice(0)) db.close()
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function createTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  directories.push(dir)
  return dir
}

async function openDb(filePath = ':memory:'): Promise<PactDatabase> {
  const db = await PactDatabase.open({ filePath, migrationsFolder })
  databases.push(db)
  return db
}

async function createPre0146MigrationsDir(targetDir: string): Promise<void> {
  const metaDir = join(targetDir, 'meta')
  await mkdir(metaDir, { recursive: true })
  const rawJournal: unknown = JSON.parse(
    await readFile(join(migrationsFolder, 'meta/_journal.json'), 'utf8'),
  )
  if (typeof rawJournal !== 'object' || rawJournal === null) {
    throw new Error('Invalid Drizzle journal JSON')
  }
  const rawEntries: unknown = Reflect.get(rawJournal, 'entries')
  if (!Array.isArray(rawEntries)) throw new Error('Invalid Drizzle journal entries')
  const sliced = rawEntries.filter(
    (entry): entry is { idx: number; tag: string } =>
      typeof entry === 'object' &&
      entry !== null &&
      typeof Reflect.get(entry, 'idx') === 'number' &&
      typeof Reflect.get(entry, 'tag') === 'string' &&
      Number(Reflect.get(entry, 'idx')) < 146,
  )
  expect(sliced.length).toBeGreaterThan(100)
  await writeFile(
    join(metaDir, '_journal.json'),
    JSON.stringify({ ...rawJournal, entries: sliced }, null, 2),
  )
  await Promise.all(
    sliced.map((entry) =>
      copyFile(join(migrationsFolder, `${entry.tag}.sql`), join(targetDir, `${entry.tag}.sql`)),
    ),
  )
}

function seedProject(db: PactDatabase, projectId = randomUUID()): string {
  db.projectCatalogRepository.add({
    id: projectId,
    name: 'Lead Instructions Repo',
    directoryPath: `/tmp/lead-instr-${projectId}`,
    kind: 'git',
    createdAt: now,
  })
  return projectId
}

describe('Lead Agent instructions persistence & migration 0146 (R05, R11, R13, R15, R16, R19, R20)', () => {
  it('upgrades a closed 0145 database through 0146 with intact FKs, default empty strings, nullable cursor, and 16 KiB CHECK constraints (R19)', async () => {
    const dir = await createTempDir('pact-0146-upgrade-')
    const pre0146Dir = join(dir, 'pre-0146-drizzle')
    const dbFile = join(dir, 'pact.sqlite')
    await createPre0146MigrationsDir(pre0146Dir)

    const legacy = await PactDatabase.open({ filePath: dbFile, migrationsFolder: pre0146Dir })
    legacy.close()

    const rawSeed = new Database(dbFile)
    const projectId = randomUUID()
    const sessionId = randomUUID()
    try {
      rawSeed
        .prepare(
          `INSERT INTO default_session_settings (id, lead_agent_id, lead_model, lead_effort, lead_speed, running_message_policy, updated_at, lead_capability, permission_mode)
           VALUES (1, 'codex', NULL, NULL, 'native', 'next_round', ?, 'write', 'ask')`,
        )
        .run(now)
      rawSeed
        .prepare(
          `INSERT INTO projects (id, name, directory_path, kind, created_at)
           VALUES (?, 'Legacy Project', '/tmp/legacy-0145', 'git', ?)`,
        )
        .run(projectId, now)
      rawSeed
        .prepare(
          `INSERT INTO project_session_defaults (project_id, lead_agent_id, lead_model, lead_effort, lead_speed, lead_capability, permission_mode, updated_at)
           VALUES (?, 'claude', NULL, NULL, 'native', 'write', 'ask', ?)`,
        )
        .run(projectId, now)
      rawSeed
        .prepare(
          `INSERT INTO sessions (id, project_id, title, title_source, status, settings_revision, created_at, updated_at)
           VALUES (?, ?, 'Legacy Session', 'user', 'idle', 1, ?, ?)`,
        )
        .run(sessionId, projectId, now, now)
      rawSeed
        .prepare(
          `INSERT INTO session_settings_revisions (session_id, revision, lead_agent_id, lead_model, lead_effort, lead_speed, lead_permission_mode, running_message_policy, created_at, lead_capability)
           VALUES (?, 1, 'codex', NULL, NULL, 'native', 'ask', 'next_round', ?, 'write')`,
        )
        .run(sessionId, now)
      rawSeed
        .prepare(
          `INSERT INTO native_agent_contexts (session_id, role_id, agent_id, native_session_id, state, binding_generation, updated_at)
           VALUES (?, 'lead', 'codex', 'legacy-thread-1', 'ready', 1, ?)`,
        )
        .run(sessionId, now)
    } finally {
      rawSeed.close()
    }

    const upgraded = await openDb(dbFile)
    expect(readMigrationFiles({ migrationsFolder }).length).toBeGreaterThanOrEqual(147)

    const defaults = upgraded.defaultSessionSettingsRepository.read()
    expect(defaults?.settings.lead.instructions).toBe('')
    const projectOverride = upgraded.defaultSessionSettingsRepository.readProjectOverride(projectId)
    expect(projectOverride?.settings.lead.instructions).toBe('')
    const session = upgraded.sessionRepository.find(sessionId)
    expect(session?.settings.lead.instructions).toBe('')
    expect(
      upgraded.conversationRepository.getDeliveredInstructionsSha256(sessionId, LEAD_ROLE_ID),
    ).toBeNull()

    const rawCheck = new Database(dbFile)
    try {
      expect(rawCheck.pragma('foreign_key_check')).toEqual([])
      const oversized = 'x'.repeat(MAX_ROLE_INSTRUCTIONS_BYTES + 1)
      expect(() =>
        rawCheck
          .prepare('UPDATE default_session_settings SET lead_instructions = ? WHERE id = 1')
          .run(oversized),
      ).toThrow(/CHECK constraint failed/u)
      expect(() =>
        rawCheck
          .prepare('UPDATE project_session_defaults SET lead_instructions = ? WHERE project_id = ?')
          .run(oversized, projectId),
      ).toThrow(/CHECK constraint failed/u)
      expect(() =>
        rawCheck
          .prepare(
            'UPDATE session_settings_revisions SET lead_instructions = ? WHERE session_id = ? AND revision = 1',
          )
          .run(oversized, sessionId),
      ).toThrow(/CHECK constraint failed/u)
    } finally {
      rawCheck.close()
    }
  })

  it('persists three-tier Lead instructions, preserves on undefined, clears on empty string, and inherits cleanly into Side Chats (R11, R16, R19, R20)', async () => {
    const db = await openDb()
    const projectId = seedProject(db)

    // 1. App defaults save, partial-update preserve, and explicit clear
    const savedApp = db.defaultSessionSettingsRepository.save({
      lead: {
        agentId: 'codex',
        model: null,
        effort: null,
        instructions: '  ### App Rule\n- Prefer small PRs  ',
      },
      roles: [defaultBuiltInAdvisorRole('claude')],
      permissionMode: 'ask',
    })
    expect(savedApp.settings.lead.instructions).toBe('### App Rule\n- Prefer small PRs')

    const preservedApp = db.defaultSessionSettingsRepository.save({
      lead: {
        agentId: 'codex',
        model: 'gpt-5.4',
        effort: 'high',
      },
      roles: [defaultBuiltInAdvisorRole('claude')],
      permissionMode: 'ask',
    })
    expect(preservedApp.settings.lead.instructions).toBe('### App Rule\n- Prefer small PRs')

    // 2. Project override inherits / overrides / preserves on undefined / clears on ''
    const savedProject = db.defaultSessionSettingsRepository.saveProjectOverride(projectId, {
      lead: {
        agentId: 'codex',
        model: null,
        effort: null,
        instructions: '### Project Rule\n- Run `pnpm check`',
      },
      roles: [defaultBuiltInAdvisorRole('claude')],
      permissionMode: 'ask',
    })
    expect(savedProject.projectOverride?.settings.lead.instructions).toBe(
      '### Project Rule\n- Run `pnpm check`',
    )
    expect(savedProject.effective?.settings.lead.instructions).toBe(
      '### Project Rule\n- Run `pnpm check`',
    )

    const preservedProject = db.defaultSessionSettingsRepository.saveProjectOverride(projectId, {
      lead: {
        agentId: 'codex',
        model: 'gpt-5.4',
        effort: null,
      },
      roles: [defaultBuiltInAdvisorRole('claude')],
      permissionMode: 'ask',
    })
    expect(preservedProject.effective?.settings.lead.instructions).toBe(
      '### Project Rule\n- Run `pnpm check`',
    )

    // 3. New Session copies effective instructions; mid-session save does not block on active run
    const sessionId = randomUUID()
    const created = db.sessionRepository.create(
      {
        id: sessionId,
        projectId,
        title: 'Lead instructions session',
        createdAt: new Date().toISOString(),
      },
      preservedProject.effective!.settings,
    ).session
    expect(created.settings.lead.instructions).toBe('### Project Rule\n- Run `pnpm check`')

    // Partial save (instructions omitted) preserves current Lead instructions
    const rev2 = db.sessionRepository.saveSettings(
      sessionId,
      {
        lead: {
          agentId: 'codex',
          model: 'gpt-5.4',
          effort: 'medium',
        },
        roles: [defaultBuiltInAdvisorRole('claude')],
      },
      created.settingsRevision,
    )
    expect(rev2.session.settings.lead.instructions).toBe('### Project Rule\n- Run `pnpm check`')

    // Side Chat snapshots rev2 Lead instructions and stays isolated from rev3 parent edits
    const sideReceipt = db.conversationRepository.createSideChat({
      origin: 'btw',
      operationId: randomUUID(),
      parentSessionId: sessionId,
      initialTitleHint: 'Audit side chat',
    })
    const sideSession = db.sessionRepository.find(sideReceipt.sideChat.id)
    expect(sideSession?.settings.lead.instructions).toBe('### Project Rule\n- Run `pnpm check`')

    // Explicit clear (`""`) clears parent Lead instructions without affecting Side Chat
    const rev3 = db.sessionRepository.saveSettings(
      sessionId,
      {
        lead: {
          agentId: 'codex',
          model: 'gpt-5.4',
          effort: 'medium',
          instructions: '',
        },
        roles: [defaultBuiltInAdvisorRole('claude')],
      },
      rev2.session.settingsRevision,
    )
    expect(rev3.session.settings.lead.instructions).toBe('')
    expect(db.sessionRepository.find(sideReceipt.sideChat.id)?.settings.lead.instructions).toBe(
      '### Project Rule\n- Run `pnpm check`',
    )

    // App clear works too
    const clearedApp = db.defaultSessionSettingsRepository.save({
      lead: { agentId: 'codex', model: null, effort: null, instructions: '' },
      roles: [defaultBuiltInAdvisorRole('claude')],
      permissionMode: 'ask',
    })
    expect(clearedApp.settings.lead.instructions).toBe('')
  })

  it('tracks and resets delivered_instructions_sha256 across session.started, CAS mismatch, CLI switch, rebuild, unmaterialized rollback, and historical Fork cutpoint (R02, R05, R13, R15)', async () => {
    const db = await openDb()
    const projectId = seedProject(db)
    const sessionId = randomUUID()
    const v1 = '### V1\n- Rule one'
    const v2 = '### V2\n- Rule two'
    const createdAt = new Date().toISOString()

    const created = db.sessionRepository.create(
      { id: sessionId, projectId, title: 'Cursor test', createdAt },
      {
        lead: { agentId: 'codex', model: null, effort: null, instructions: v1 },
        roles: [defaultBuiltInAdvisorRole('claude')],
      },
    ).session

    const startTurn = (content: string, settingsRevision: number) => {
      const drafts = db.conversationRepository.readPage({ scope: 'drafts', sessionId })
      if (drafts.scope !== 'drafts') throw new Error('Missing drafts revision')
      return db.conversationRepository.beginRun({
        sessionId,
        clientMessageId: randomUUID(),
        content,
        commentIds: [],
        expectedCommentsRevision: drafts.commentsRevision,
        agentId: 'codex',
        roleId: LEAD_ROLE_ID,
        roleCapability: 'write',
        turnWriteAccess: 'write',
        rolePersistence: 'persistent',
        model: null,
        effort: null,
        settingsRevision,
      }).run
    }

    // Turn 1 under V1
    const turn1 = startTurn('Turn 1 prompt', created.settingsRevision)
    const turn1NativeId = randomUUID()
    db.conversationRepository.applyEvent(sessionId, turn1.id, {
      agentId: 'codex',
      type: 'session.started',
      nativeSessionId: 'codex-thread-1',
    })
    expect(
      db.conversationRepository.recordDeliveredInstructionsSha256({
        sessionId,
        roleId: LEAD_ROLE_ID,
        bindingGeneration: 1,
        nativeSessionId: 'codex-thread-1',
        sha256: sha256InstructionsHex(v1),
      }),
    ).toBe(true)

    // CAS mismatch (wrong generation / wrong nativeSessionId) must not overwrite
    expect(
      db.conversationRepository.recordDeliveredInstructionsSha256({
        sessionId,
        roleId: LEAD_ROLE_ID,
        bindingGeneration: 99,
        nativeSessionId: 'codex-thread-1',
        sha256: sha256InstructionsHex(v2),
      }),
    ).toBe(false)
    expect(
      db.conversationRepository.getDeliveredInstructionsSha256(sessionId, LEAD_ROLE_ID, {
        bindingGeneration: 1,
        nativeSessionId: 'codex-thread-1',
      }),
    ).toBe(sha256InstructionsHex(v1))

    // Complete Turn 1 cleanly
    db.conversationRepository.applyEvent(sessionId, turn1.id, {
      agentId: 'codex',
      type: 'turn.started',
      turnId: turn1NativeId,
    })
    db.conversationRepository.applyEvent(sessionId, turn1.id, {
      agentId: 'codex',
      type: 'text.completed',
      turnId: turn1NativeId,
      outputId: randomUUID(),
      text: 'Turn 1 answer',
    })
    db.conversationRepository.applyEvent(sessionId, turn1.id, {
      agentId: 'codex',
      type: 'turn.completed',
      turnId: turn1NativeId,
      outcome: 'completed',
    })
    db.conversationRepository.recordNativeEffects(turn1.id, 'settled')

    // Re-emitting session.started on the SAME nativeSessionId preserves delivered_instructions_sha256
    const turn1b = startTurn('Turn 1b prompt', created.settingsRevision)
    const turn1bNativeId = randomUUID()
    db.conversationRepository.applyEvent(sessionId, turn1b.id, {
      agentId: 'codex',
      type: 'session.started',
      nativeSessionId: 'codex-thread-1',
    })
    expect(
      db.conversationRepository.getDeliveredInstructionsSha256(sessionId, LEAD_ROLE_ID, {
        bindingGeneration: 1,
        nativeSessionId: 'codex-thread-1',
      }),
    ).toBe(sha256InstructionsHex(v1))
    db.conversationRepository.applyEvent(sessionId, turn1b.id, {
      agentId: 'codex',
      type: 'turn.started',
      turnId: turn1bNativeId,
    })
    db.conversationRepository.applyEvent(sessionId, turn1b.id, {
      agentId: 'codex',
      type: 'text.completed',
      turnId: turn1bNativeId,
      outputId: randomUUID(),
      text: 'Turn 1b answer',
    })
    db.conversationRepository.applyEvent(sessionId, turn1b.id, {
      agentId: 'codex',
      type: 'turn.completed',
      turnId: turn1bNativeId,
      outcome: 'completed',
    })
    db.conversationRepository.recordNativeEffects(turn1b.id, 'settled')

    // Update Session settings to V2, then fork historically from Turn 1 (which ran under V1!)
    const rev2 = db.sessionRepository.saveSettings(
      sessionId,
      {
        lead: { agentId: 'codex', model: null, effort: null, instructions: v2 },
        roles: [defaultBuiltInAdvisorRole('claude')],
      },
      created.settingsRevision,
    )
    expect(rev2.session.settings.lead.instructions).toBe(v2)

    const turn1Finished = db.conversationRepository.findRun(turn1.id)!
    const turn1AssistantMsgId = turn1Finished.responseMessageId!
    expect(turn1AssistantMsgId).toBeTruthy()

    const latestSource = db.sessionRepository.find(sessionId)!
    const forkSource = db.conversationRepository.selectForkSource(
      sessionId,
      turn1AssistantMsgId,
      latestSource.settings,
      latestSource.settingsRevision,
    )
    const forkOperationId = randomUUID()
    const committedFork = db.conversationRepository.commitFork(
      forkOperationId,
      forkSource,
      {
        codex: {
          nativeSessionId: 'codex-thread-1',
          nativeCutId: turn1NativeId,
          nativeTurnId: turn1NativeId,
          bindingGeneration: 1,
          throughSequence: forkSource.prepared.sequence,
          deliveryCursor: forkSource.prepared.sequence,
          prefixHash: 'a'.repeat(64),
          prefixRecords: 2,
          prefixBytes: 128,
        },
      },
      ['codex'],
    )
    const forkWitness = {
      version: 'pact-native-fork-v1' as const,
      sourceNativeSessionId: 'codex-thread-1',
      nativeSessionId: 'codex-forked-thread-1',
      sourceCutId: turn1NativeId,
      sourcePrefixHash: 'a'.repeat(64),
      candidatePrefixHash: 'a'.repeat(64),
      idMap: [[turn1NativeId, turn1NativeId] as [string, string]],
      model: null,
      effort: null,
      permissionMode: 'ask' as const,
      initializedAt: createdAt,
      initializedPrefixHash: 'b'.repeat(64),
      initializedPrefixBytes: 128,
      initializedPrefixRecords: 2,
    }
    // Seed both a newer rev-2 ephemeral_cold clarification run and a newer rev-2 unmaterialized failed run
    // on the forked session prior to completeForkSide: neither belongs to the forked persistent Codex thread,
    // so delivered_instructions_sha256 MUST still resolve sha256(V1) from the materialized cutpoint run!
    const forkedUserMsgId = db.conversationRepository
      .read(committedFork.sessionId)
      .messages.find((msg) => msg.role === 'user')!.id
    const laterTimestamp = new Date(Date.now() + 60_000).toISOString()
    db.drizzle
      .insert(agentRuns)
      .values([
        {
          id: randomUUID(),
          sessionId: committedFork.sessionId,
          userMessageId: forkedUserMsgId,
          agentId: 'codex',
          roleId: LEAD_ROLE_ID,
          rolePersistence: 'ephemeral_cold',
          runPurpose: 'delegation_clarification',
          contextMode: 'brief_on_demand',
          status: 'completed',
          attemptCount: 1,
          settingsRevision: rev2.session.settingsRevision,
          model: null,
          effort: null,
          nativeSessionId: 'cold-clarification-thread',
          nativeTurnId: 'cold-turn-1',
          nativeOutcome: 'completed',
          nativeEffectsState: 'settled',
          dispatchPhase: 'ended',
          createdAt: laterTimestamp,
          updatedAt: laterTimestamp,
        },
        {
          id: randomUUID(),
          sessionId: committedFork.sessionId,
          userMessageId: forkedUserMsgId,
          agentId: 'codex',
          roleId: LEAD_ROLE_ID,
          rolePersistence: 'persistent',
          runPurpose: 'ordinary',
          contextMode: 'incremental_handoff',
          status: 'failed',
          attemptCount: 1,
          settingsRevision: rev2.session.settingsRevision,
          model: null,
          effort: null,
          nativeSessionId: 'codex-forked-thread-1',
          nativeTurnId: null,
          nativeOutcome: null,
          nativeEffectsState: 'settled',
          dispatchPhase: 'not_sent',
          createdAt: laterTimestamp,
          updatedAt: laterTimestamp,
        },
      ])
      .run()
    db.conversationRepository.updateForkIntent(committedFork.sessionId, forkOperationId, 'codex', {
      nativeSessionId: forkWitness.nativeSessionId,
      witnessJson: JSON.stringify(forkWitness),
      nativeWorkState: 'settled',
    })
    db.conversationRepository.completeForkSide(
      committedFork.sessionId,
      forkOperationId,
      'codex',
      forkWitness.nativeSessionId,
      forkWitness,
    )
    // Forked session inherits latest V2 settings, while its native rollout cutpoint ran under V1 ->
    // delivered_instructions_sha256 MUST equal sha256(V1) so Turn 1 on the fork injects V2!
    expect(db.sessionRepository.find(committedFork.sessionId)?.settings.lead.instructions).toBe(v2)
    expect(
      db.conversationRepository.getDeliveredInstructionsSha256(
        committedFork.sessionId,
        LEAD_ROLE_ID,
        {
          bindingGeneration: 1,
          nativeSessionId: 'codex-forked-thread-1',
        },
      ),
    ).toBe(sha256InstructionsHex(v1))

    // Native rebuild resets delivered_instructions_sha256 to NULL (R13)
    db.conversationRepository.markNativeContextsMissing(sessionId, ['codex'])
    const rebuildOperationId = randomUUID()
    const rebuildExecutorId = randomUUID()
    const rebuiltNativeSessionId = 'codex-rebuilt-thread-2'
    db.conversationRepository.beginNativeRebuild({
      id: rebuildOperationId,
      sessionId,
      roleId: LEAD_ROLE_ID,
      agentId: 'codex',
      expectedGeneration: 1,
      abandon: false,
    })
    const sourceRevisions = new Map<string, number>()
    const chunks = []
    for await (const chunk of db.conversationRepository.nativeContextRebuildSource(
      sessionId,
      new AbortController().signal,
      rebuildOperationId,
      sourceRevisions,
    )) {
      chunks.push(chunk)
    }
    db.conversationRepository.freezeNativeRebuildSource(rebuildOperationId, chunks, sourceRevisions)
    db.conversationRepository.markNativeRebuildDispatched(rebuildOperationId, rebuildExecutorId)
    db.conversationRepository.recordNativeRebuildIdentity(
      rebuildOperationId,
      rebuiltNativeSessionId,
    )
    db.conversationRepository.completeNativeRebuild(
      rebuildOperationId,
      rebuiltNativeSessionId,
      undefined,
      {
        kind: 'codex_rollout_v1',
        nativeSessionId: rebuiltNativeSessionId,
        verifiedPrefixBytes: 1024,
        verifiedPrefixSha256: 'c'.repeat(64),
        recordCount: 2,
      },
    )
    db.conversationRepository.recordNativeRebuildWork(
      rebuildOperationId,
      rebuildExecutorId,
      rebuiltNativeSessionId,
      'settled',
    )
    expect(
      db.conversationRepository.getDeliveredInstructionsSha256(sessionId, LEAD_ROLE_ID),
    ).toBeNull()

    // Recording cursor on rebuilt generation works, and switching Lead CLI clears it back to NULL (R05, R13)
    const ctxAfterRebuild = db.drizzle
      .select({ bindingGeneration: nativeAgentContexts.bindingGeneration })
      .from(nativeAgentContexts)
      .where(
        and(
          eq(nativeAgentContexts.sessionId, sessionId),
          eq(nativeAgentContexts.roleId, LEAD_ROLE_ID),
        ),
      )
      .get()
    const nextGen = ctxAfterRebuild!.bindingGeneration
    expect(
      db.conversationRepository.recordDeliveredInstructionsSha256({
        sessionId,
        roleId: LEAD_ROLE_ID,
        bindingGeneration: nextGen,
        nativeSessionId: rebuiltNativeSessionId,
        sha256: sha256InstructionsHex(v2),
      }),
    ).toBe(true)
    db.sessionRepository.saveSettings(
      sessionId,
      {
        lead: { agentId: 'claude', model: null, effort: null, instructions: v2 },
        roles: [defaultBuiltInAdvisorRole('codex')],
      },
      rev2.session.settingsRevision,
    )
    expect(
      db.conversationRepository.getDeliveredInstructionsSha256(sessionId, LEAD_ROLE_ID),
    ).toBeNull()
  })
})
