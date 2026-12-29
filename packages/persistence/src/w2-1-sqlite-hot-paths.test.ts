import Database from 'better-sqlite3'
import { and, eq, sql } from 'drizzle-orm'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  CONVERSATION_PAGE_BYTES,
  CONVERSATION_PATCH_BYTES,
  SESSION_CATALOG_PAGE_ITEMS,
  defaultBuiltInAdvisorRole,
  type DefaultSessionSettings,
} from '@pact/contracts'

import {
  DatabaseOpenError,
  HandoffSourceUnavailableError,
  PactDatabase,
  RunOperationConflictError,
} from './index.js'
import {
  agentRuns,
  conversationBodyInputs,
  conversationBodyParts,
  conversationCutoffs,
  conversationInputBatches,
  conversationMessages,
  nativeAgentContexts,
  searchBackfillState,
  sessions,
} from './schema/index.js'
import {
  readCutoffMessageBoundedText,
  readCutoffMessageSha256,
  readFrozenMessageByteInfo,
} from './side-chat-cutoff-storage.js'
import {
  SideChatPersistenceError,
  preserveMessagesBeforeCutoffMutation,
} from './side-chat-persistence.js'

const migrationsFolder = resolve(import.meta.dirname, '../drizzle')
const DEFAULT_SETTINGS: DefaultSessionSettings = {
  lead: { agentId: 'codex', model: 'gpt-5.4', effort: 'medium' },
  roles: [defaultBuiltInAdvisorRole('claude', { model: 'claude-sonnet-4-5', effort: 'high' })],
}

const ownedDatabases: PactDatabase[] = []
const ownedDirectories: string[] = []

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pact-w2-1-test-'))
  ownedDirectories.push(dir)
  return dir
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function seedProjectAndSession(db: PactDatabase, title = 'W2.1 Session') {
  const projectId = randomUUID()
  const sessionId = randomUUID()
  const now = '2026-12-28T00:00:00.000Z'
  db.projectCatalogRepository.add({
    id: projectId,
    name: 'W2.1 Project',
    directoryPath: `/tmp/pact-w2-1-${projectId}`,
    kind: 'git',
    createdAt: now,
  })
  db.sessionRepository.create({ id: sessionId, projectId, title, createdAt: now }, DEFAULT_SETTINGS)
  return { projectId, sessionId, now }
}

afterEach(async () => {
  for (const db of ownedDatabases.splice(0)) {
    if (db.isHealthy()) db.close()
  }
  await Promise.all(
    ownedDirectories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  )
})

describe('W2.1 PactDatabase explicit WAL+FULL durability and close() state machine', () => {
  it('enforces journal_mode=WAL, foreign_keys=ON, and synchronous=FULL on both fresh and reopened disk DBs', async () => {
    const dir = await createTempDir()
    const filePath = join(dir, 'durability.sqlite')

    const first = await PactDatabase.open({ filePath, migrationsFolder })
    try {
      expect(first.drizzle.get<{ journal_mode: string }>(sql`PRAGMA journal_mode`)).toEqual({
        journal_mode: 'wal',
      })
      expect(first.drizzle.get<{ foreign_keys: number }>(sql`PRAGMA foreign_keys`)).toEqual({
        foreign_keys: 1,
      })
      expect(first.drizzle.get<{ synchronous: number }>(sql`PRAGMA synchronous`)).toEqual({
        synchronous: 2,
      })
    } finally {
      first.close()
    }

    // better-sqlite3@13 compiles with SQLITE_DEFAULT_WAL_SYNCHRONOUS=1; reopening an
    // existing WAL DB would silently downgrade to NORMAL (1) without explicit PRAGMA synchronous=FULL.
    const reopened = await PactDatabase.open({ filePath, migrationsFolder })
    try {
      expect(reopened.drizzle.get<{ journal_mode: string }>(sql`PRAGMA journal_mode`)).toEqual({
        journal_mode: 'wal',
      })
      expect(reopened.drizzle.get<{ foreign_keys: number }>(sql`PRAGMA foreign_keys`)).toEqual({
        foreign_keys: 1,
      })
      expect(reopened.drizzle.get<{ synchronous: number }>(sql`PRAGMA synchronous`)).toEqual({
        synchronous: 2,
      })
    } finally {
      reopened.close()
    }
  })

  it('closes sqlite and releases .pact-writer.sqlite even when performanceProbe.dispose throws', async () => {
    const dir = await createTempDir()
    const filePath = join(dir, 'probe-throw.sqlite')
    const db = await PactDatabase.open({
      filePath,
      migrationsFolder,
      measurePerformance: true,
    })

    const rawProbe: unknown = Reflect.get(db, 'performanceProbe')
    if (
      typeof rawProbe !== 'object' ||
      rawProbe === null ||
      !('dispose' in rawProbe) ||
      typeof rawProbe.dispose !== 'function'
    ) {
      throw new Error('Expected performanceProbe.dispose to exist.')
    }
    const originalDispose = rawProbe.dispose
    Reflect.set(rawProbe, 'dispose', (drizzle: unknown) => {
      Reflect.apply(originalDispose, rawProbe, [drizzle])
      throw new Error('simulated-probe-dispose-failure')
    })

    expect(() => db.close()).toThrow('simulated-probe-dispose-failure')
    expect(db.isHealthy()).toBe(false)
    // Subsequent close() on a closed instance is idempotent and does not rethrow.
    expect(() => db.close()).not.toThrow()

    // Writer reservation was released, so a fresh open succeeds cleanly.
    const reopened = await PactDatabase.open({ filePath, migrationsFolder })
    ownedDatabases.push(reopened)
    expect(reopened.isHealthy()).toBe(true)
  })

  it('transitions to close-unconfirmed, keeps .pact-writer.sqlite locked, and blocks reopening when sqlite.close fails', async () => {
    const dir = await createTempDir()
    const filePath = join(dir, 'close-unconfirmed.sqlite')
    const lockPath = join(dir, '.pact-writer.sqlite')
    const db = await PactDatabase.open({ filePath, migrationsFolder })
    const sqliteField: unknown = Reflect.get(db, 'sqlite')
    const writerField: unknown = Reflect.get(db, 'writer')
    if (!(sqliteField instanceof Database) || !(writerField instanceof Database)) {
      throw new Error('Expected sqlite and writer Database handles.')
    }
    const rawSqlite = sqliteField
    const rawWriter = writerField
    const realClose = rawSqlite.close.bind(rawSqlite)

    rawSqlite.close = () => {
      throw new Error('simulated-sqlite-close-failure')
    }

    try {
      expect(() => db.close()).toThrow('simulated-sqlite-close-failure')
      expect(db.isHealthy()).toBe(false)
      expect(rawSqlite.open).toBe(true)
      expect(rawWriter.open).toBe(true)

      // Calling close() again in close-unconfirmed fails closed instead of silently succeeding.
      expect(() => db.close()).toThrow(/already pending or unconfirmed/)

      // The exclusive writer lock on .pact-writer.sqlite must STILL be held.
      const contender = new Database(lockPath, { timeout: 0 })
      try {
        expect(() => contender.exec('BEGIN EXCLUSIVE')).toThrow(/SQLITE_BUSY|database is locked/)
      } finally {
        contender.close()
      }

      // Process-wide fail-closed admission gate blocks any subsequent PactDatabase.open.
      await expect(PactDatabase.open({ filePath: ':memory:', migrationsFolder })).rejects.toThrow(
        DatabaseOpenError,
      )
      await expect(
        PactDatabase.open({ filePath: ':memory:', migrationsFolder }),
      ).rejects.toMatchObject({ reason: 'writer-cleanup-unconfirmed' })
    } finally {
      rawSqlite.close = realClose
      if (rawSqlite.open) realClose()
      if (rawWriter.open) rawWriter.close()
      const failed: unknown = Reflect.get(PactDatabase, 'failedOpenCleanup')
      if (failed instanceof Set) failed.clear()
    }
  })

  it('transitions to close-unconfirmed and blocks reopening when writer.close throws after sqlite.close succeeds', async () => {
    const dir = await createTempDir()
    const filePath = join(dir, 'writer-close-fail.sqlite')
    const db = await PactDatabase.open({ filePath, migrationsFolder })
    const sqliteField: unknown = Reflect.get(db, 'sqlite')
    const writerField: unknown = Reflect.get(db, 'writer')
    if (!(sqliteField instanceof Database) || !(writerField instanceof Database)) {
      throw new Error('Expected sqlite and writer Database handles.')
    }
    const rawSqlite = sqliteField
    const rawWriter = writerField
    const realWriterClose = rawWriter.close.bind(rawWriter)

    rawWriter.close = () => {
      throw new Error('simulated-writer-close-failure')
    }

    try {
      expect(() => db.close()).toThrow('simulated-writer-close-failure')
      expect(rawSqlite.open).toBe(false)
      expect(rawWriter.open).toBe(true)
      expect(db.isHealthy()).toBe(false)
      await expect(
        PactDatabase.open({ filePath: ':memory:', migrationsFolder }),
      ).rejects.toMatchObject({ reason: 'writer-cleanup-unconfirmed' })
    } finally {
      rawWriter.close = realWriterClose
      if (rawWriter.open) realWriterClose()
      const failed: unknown = Reflect.get(PactDatabase, 'failedOpenCleanup')
      if (failed instanceof Set) failed.clear()
    }
  })
})

describe('W2.1 SessionRepository.readPage and queueState index query plans', () => {
  it('uses indexed active/latest run subqueries with zero USE TEMP B-TREE FOR ORDER BY and exact eligibility parity', async () => {
    const db = await PactDatabase.open({
      filePath: ':memory:',
      migrationsFolder,
      measurePerformance: true,
    })
    ownedDatabases.push(db)
    const { projectId, sessionId: sActive } = seedProjectAndSession(db, 'Active Session')
    const sTerminal = randomUUID()
    const sFiltered = randomUUID()
    db.sessionRepository.create(
      {
        id: sTerminal,
        projectId,
        title: 'Terminal Session',
        createdAt: '2026-12-28T00:01:00.000Z',
      },
      DEFAULT_SETTINGS,
    )
    db.sessionRepository.create(
      {
        id: sFiltered,
        projectId,
        title: 'Filtered Session',
        createdAt: '2026-12-28T00:02:00.000Z',
      },
      DEFAULT_SETTINGS,
    )
    // Set non-draft session status so SessionRepository projects latestRun into `activity`.
    for (const sid of [sActive, sTerminal, sFiltered]) {
      db.drizzle.update(sessions).set({ status: 'discussing' }).where(eq(sessions.id, sid)).run()
    }

    // Session 1: older active runs MUST beat a newer completed run; tie on created_at broken by rowid DESC.
    // Use real concurrent shape: one persistent lead read-only run + one read-only delegated specialist run.
    db.drizzle
      .insert(agentRuns)
      .values([
        {
          id: randomUUID(),
          sessionId: sActive,
          userMessageId: randomUUID(),
          agentId: 'claude',
          roleId: 'lead',
          rolePersistence: 'persistent',
          runPurpose: 'ordinary',
          turnWriteAccess: 'read_only',
          bindingGeneration: 1,
          contextMode: 'incremental_handoff',
          status: 'running',
          attemptCount: 1,
          settingsRevision: 1,
          createdAt: '2026-12-28T01:00:00.000Z',
          updatedAt: '2026-12-28T01:00:00.000Z',
        },
        {
          id: randomUUID(),
          sessionId: sActive,
          userMessageId: randomUUID(),
          agentId: 'codex',
          roleId: 'reviewer',
          roleCapability: 'read_only',
          rolePersistence: 'ephemeral_cold',
          runPurpose: 'delegated_specialist',
          delegationId: randomUUID(),
          turnWriteAccess: 'read_only',
          bindingGeneration: 1,
          contextMode: 'incremental_handoff',
          status: 'recovering',
          attemptCount: 2,
          settingsRevision: 1,
          createdAt: '2026-12-28T01:00:00.000Z',
          updatedAt: '2026-12-28T01:00:00.000Z',
        },
        {
          id: randomUUID(),
          sessionId: sActive,
          userMessageId: randomUUID(),
          agentId: 'claude',
          roleId: 'lead',
          rolePersistence: 'persistent',
          bindingGeneration: 1,
          contextMode: 'incremental_handoff',
          status: 'completed',
          attemptCount: 9,
          settingsRevision: 1,
          createdAt: '2026-12-28T02:00:00.000Z',
          updatedAt: '2026-12-28T02:00:00.000Z',
        },
      ])
      .run()

    // Session 2: only terminal runs — latest by (created_at DESC, rowid DESC) wins.
    db.drizzle
      .insert(agentRuns)
      .values([
        {
          id: randomUUID(),
          sessionId: sTerminal,
          userMessageId: randomUUID(),
          agentId: 'claude',
          contextMode: 'incremental_handoff',
          status: 'completed',
          attemptCount: 1,
          settingsRevision: 1,
          createdAt: '2026-12-28T03:00:00.000Z',
          updatedAt: '2026-12-28T03:00:00.000Z',
        },
        {
          id: randomUUID(),
          sessionId: sTerminal,
          userMessageId: randomUUID(),
          agentId: 'codex',
          contextMode: 'incremental_handoff',
          status: 'failed',
          attemptCount: 4,
          settingsRevision: 1,
          createdAt: '2026-12-28T03:00:00.000Z',
          updatedAt: '2026-12-28T03:00:00.000Z',
        },
      ])
      .run()

    // Session 3: abandoned / incremental_triage / fork_source_run_id / stale binding_generation excluded;
    // ephemeral_cold run with mismatched generation stays eligible.
    db.drizzle
      .insert(nativeAgentContexts)
      .values({
        sessionId: sFiltered,
        agentId: 'codex',
        roleId: 'lead',
        bindingGeneration: 2,
        nativeSessionId: 'native-gen-2',
        state: 'active',
        updatedAt: '2026-12-28T00:00:00.000Z',
      })
      .run()
    db.drizzle
      .insert(agentRuns)
      .values([
        {
          id: randomUUID(),
          sessionId: sFiltered,
          userMessageId: randomUUID(),
          agentId: 'claude',
          roleId: 'reviewer',
          rolePersistence: 'ephemeral_cold',
          bindingGeneration: 1,
          contextMode: 'incremental_handoff',
          status: 'interrupted',
          attemptCount: 7,
          settingsRevision: 1,
          createdAt: '2026-12-28T01:00:00.000Z',
          updatedAt: '2026-12-28T01:00:00.000Z',
        },
        {
          id: randomUUID(),
          sessionId: sFiltered,
          userMessageId: randomUUID(),
          agentId: 'codex',
          roleId: 'lead',
          rolePersistence: 'persistent',
          bindingGeneration: 1, // stale vs nativeAgentContexts.bindingGeneration=2
          contextMode: 'incremental_handoff',
          status: 'running',
          attemptCount: 1,
          settingsRevision: 1,
          createdAt: '2026-12-28T05:00:00.000Z',
          updatedAt: '2026-12-28T05:00:00.000Z',
        },
        {
          id: randomUUID(),
          sessionId: sFiltered,
          userMessageId: randomUUID(),
          agentId: 'codex',
          roleId: 'lead',
          rolePersistence: 'persistent',
          bindingGeneration: 2,
          controlDisposition: 'abandoned',
          contextMode: 'incremental_handoff',
          status: 'running',
          attemptCount: 1,
          settingsRevision: 1,
          createdAt: '2026-12-28T06:00:00.000Z',
          updatedAt: '2026-12-28T06:00:00.000Z',
        },
        {
          id: randomUUID(),
          sessionId: sFiltered,
          userMessageId: randomUUID(),
          agentId: 'codex',
          roleId: 'reviewer',
          roleCapability: 'read_only',
          rolePersistence: 'ephemeral_cold',
          bindingGeneration: 2,
          runPurpose: 'incremental_triage',
          fanoutBatchId: randomUUID(),
          turnWriteAccess: 'read_only',
          contextMode: 'incremental_handoff',
          status: 'running',
          attemptCount: 1,
          settingsRevision: 1,
          createdAt: '2026-12-28T07:00:00.000Z',
          updatedAt: '2026-12-28T07:00:00.000Z',
        },
        {
          id: randomUUID(),
          sessionId: sFiltered,
          userMessageId: randomUUID(),
          agentId: 'codex',
          roleId: 'reviewer',
          roleCapability: 'read_only',
          rolePersistence: 'ephemeral_cold',
          bindingGeneration: 2,
          forkSourceRunId: randomUUID(),
          fanoutBatchId: randomUUID(),
          turnWriteAccess: 'read_only',
          contextMode: 'incremental_handoff',
          status: 'running',
          attemptCount: 1,
          settingsRevision: 1,
          createdAt: '2026-12-28T08:00:00.000Z',
          updatedAt: '2026-12-28T08:00:00.000Z',
        },
      ])
      .run()

    // Seed enough extra sessions to exercise SessionRepository.nextPage cursor pagination too.
    for (let i = 0; i < SESSION_CATALOG_PAGE_ITEMS; i += 1) {
      db.sessionRepository.create(
        {
          id: randomUUID(),
          projectId,
          title: `Pager ${i}`,
          createdAt: `2026-12-27T00:${String(i).padStart(2, '0')}:00.000Z`,
        },
        DEFAULT_SETTINGS,
      )
    }

    const page = db.sessionRepository.readPage(projectId)
    expect(page.nextCursor).toBeDefined()
    const secondPage = db.sessionRepository.readPage(projectId, page.nextCursor)
    expect(secondPage.sessions.length).toBeGreaterThan(0)
    const byId = new Map(page.sessions.map((s) => [s.id, s]))
    expect(byId.get(sActive)?.activity).toEqual({
      state: 'recovering',
      agentId: 'codex',
      attemptCount: 2,
    })
    expect(byId.get(sTerminal)?.activity).toEqual({
      state: 'error',
      agentId: 'codex',
    })
    expect(byId.get(sFiltered)?.activity).toEqual({
      state: 'interrupted',
      agentId: 'claude',
    })
    // Point lookup find() must match readPage() identically.
    expect(db.sessionRepository.find(sActive)?.activity).toEqual(byId.get(sActive)?.activity)
    expect(db.sessionRepository.find(sFiltered)?.activity).toEqual(byId.get(sFiltered)?.activity)

    // Verify the actual recorded query plans for readPage / find contain BOTH indexed probes
    // and ZERO temp B-tree sorts on agent_runs!
    const plans = db.performanceDiagnostics()!.sqlite.queryPlans
    const agentRunPlans = plans.filter((p) =>
      p.details.some((d) => d.includes('agent_runs_active_per_session_idx')),
    )
    expect(agentRunPlans.length).toBeGreaterThan(0)
    for (const plan of agentRunPlans) {
      const joined = plan.details.join('\n')
      expect(joined).toContain('agent_runs_session_created_idx')
      expect(joined).not.toContain('USE TEMP B-TREE FOR ORDER BY')
    }
  })

  it('uses conversation_input_batches_nonce_idx in queueState instead of scanning conversation_input_batches', async () => {
    const db = await PactDatabase.open({
      filePath: ':memory:',
      migrationsFolder,
      measurePerformance: true,
    })
    ownedDatabases.push(db)
    const { sessionId } = seedProjectAndSession(db)

    // Start a run so queueing a follow-up creates a live queued input row.
    const started = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'first',
      expectedCommentsRevision: 0,
      commentIds: [],
      agentId: 'codex',
      settingsRevision: 1,
      model: null,
      effort: null,
    })
    const owner = randomUUID()
    const queuedNonce = randomUUID()
    const body = db.conversationRepository.writeConversationInput(
      { type: 'begin', sessionId, clientMessageId: queuedNonce },
      owner,
    )
    db.conversationRepository.writeConversationInput(
      { type: 'append', sessionId, inputId: body.inputId, offset: 0, text: 'queued follow-up' },
      owner,
    )
    db.conversationRepository.writeConversationInput(
      { type: 'seal', sessionId, inputId: body.inputId },
      owner,
    )
    const draftPage = db.conversationRepository.readPage({ scope: 'drafts', sessionId })
    expect(draftPage.scope).toBe('drafts')
    const expectedCommentsRevision = draftPage.scope === 'drafts' ? draftPage.commentsRevision : 0
    db.conversationRepository.receiveQueuedInput(
      {
        sessionId,
        clientMessageId: queuedNonce,
        content: '',
        inputId: body.inputId,
        expectedCommentsRevision,
        commentIds: [],
        route: { type: 'agent', agentId: 'codex' },
      },
      body.inputId,
      'codex',
      owner,
      started.run.id,
    )
    const initialState = db.conversationRepository.queueState(sessionId)
    expect(initialState.input).not.toBeNull()
    db.drizzle
      .update(conversationInputBatches)
      .set({ memberCount: 3 })
      .where(
        and(
          eq(conversationInputBatches.sessionId, sessionId),
          eq(conversationInputBatches.clientMessageId, initialState.input!.id),
        ),
      )
      .run()

    const state = db.conversationRepository.queueState(sessionId)
    expect(state.input?.commentCount).toBe(3)

    const batchPlans = db
      .performanceDiagnostics()!
      .sqlite.queryPlans.filter((p) =>
        p.details.some((d) => d.includes('conversation_input_batches')),
      )
    expect(batchPlans.length).toBeGreaterThan(0)
    expect(
      batchPlans.some((p) =>
        p.details.some((d) => d.includes('conversation_input_batches_nonce_idx')),
      ),
    ).toBe(true)
    for (const plan of batchPlans) {
      expect(plan.details.join('\n')).not.toContain('SCAN conversation_input_batches')
    }
  })
})

describe('W2.1 streaming fast path, batched sealAnswerBody, bounded large reads, and fork backfill', () => {
  it('routes reasoning.summary.delta and mixed appends through streamDeltaOnly while preserving full path for creation, status change, completion, and oversized resync', async () => {
    const db = await PactDatabase.open({
      filePath: ':memory:',
      migrationsFolder,
      measurePerformance: true,
    })
    ownedDatabases.push(db)
    const { sessionId } = seedProjectAndSession(db)
    const started = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'analyze',
      expectedCommentsRevision: 0,
      commentIds: [],
      agentId: 'codex',
      settingsRevision: 1,
      model: null,
      effort: null,
    })
    const runId = started.run.id

    // Seed initial assistant text + initial reasoning activity (both are first-time -> mode:'replace' -> FULL path).
    const firstText = db.conversationRepository.applyEvent(sessionId, runId, {
      agentId: 'codex',
      type: 'text.delta',
      turnId: 't1',
      outputId: 'o1',
      text: 'Hello',
    })
    expect(firstText.messages[0]?.mode).toBe('replace')
    expect(firstText.queue).toBeDefined()

    const firstReasoning = db.conversationRepository.applyEvent(sessionId, runId, {
      agentId: 'codex',
      type: 'reasoning.summary.delta',
      turnId: 't1',
      activityId: 'r1',
      text: 'Thinking...',
    })
    expect(firstReasoning.activities[0]?.mode).toBe('replace')
    expect(firstReasoning.queue).toBeDefined()

    // Pure reasoning.summary.delta append -> streamDeltaOnly fast path (omits queue & receivedInputIds queries!).
    const opsBeforeReasoning = db.performanceDiagnostics()!.sqlite.operations
    const reasoningAppend = db.conversationRepository.applyEvent(sessionId, runId, {
      agentId: 'codex',
      type: 'reasoning.summary.delta',
      turnId: 't1',
      activityId: 'r1',
      text: ' step 2',
    })
    const opsReasoning = db.performanceDiagnostics()!.sqlite.operations - opsBeforeReasoning
    expect(reasoningAppend.activities[0]?.mode).toBe('append')
    expect(reasoningAppend.queue).toBeUndefined()
    expect(reasoningAppend.receivedInputIds).toBeUndefined()

    // Mixed [text.delta, reasoning.summary.delta] append -> streamDeltaOnly fast path!
    const mixedAppend = db.conversationRepository.applyStreamBatch(sessionId, runId, [
      { agentId: 'codex', type: 'text.delta', turnId: 't1', outputId: 'o1', text: ' world' },
      {
        agentId: 'codex',
        type: 'reasoning.summary.delta',
        turnId: 't1',
        activityId: 'r1',
        text: ' step 3',
      },
    ])
    expect(mixedAppend.messages[0]?.mode).toBe('append')
    expect(mixedAppend.activities[0]?.mode).toBe('append')
    expect(mixedAppend.queue).toBeUndefined()

    // reasoning.summary.completed -> MUST exit fast path and include full queue metadata!
    const opsBeforeCompleted = db.performanceDiagnostics()!.sqlite.operations
    const reasoningDone = db.conversationRepository.applyEvent(sessionId, runId, {
      agentId: 'codex',
      type: 'reasoning.summary.completed',
      turnId: 't1',
      activityId: 'r1',
      text: 'Thinking... step 2 step 3',
    })
    const opsCompleted = db.performanceDiagnostics()!.sqlite.operations - opsBeforeCompleted
    expect(reasoningDone.activities[0]?.mode).toBe('replace')
    expect(reasoningDone.queue).toBeDefined()
    expect(opsReasoning).toBeLessThan(opsCompleted)

    // reasoning.summary.delta against an already-completed activity transitions status ('completed' -> 'running'),
    // so appending=false -> mode:'replace' -> MUST exit streamDeltaOnly!
    const statusReopen = db.conversationRepository.applyEvent(sessionId, runId, {
      agentId: 'codex',
      type: 'reasoning.summary.delta',
      turnId: 't1',
      activityId: 'r1',
      text: ' reopened',
    })
    expect(statusReopen.activities[0]?.mode).toBe('replace')
    expect(statusReopen.queue).toBeDefined()

    // Oversized streamDeltaOnly batch (10 distinct reasoning activities * 30 KiB > CONVERSATION_PATCH_BYTES)
    // MUST fall back from deltaOnly -> full resync patch with queue metadata and NOT double-bump patchId!
    for (let i = 0; i < 10; i += 1) {
      db.conversationRepository.applyEvent(sessionId, runId, {
        agentId: 'codex',
        type: 'reasoning.summary.delta',
        turnId: 't1',
        activityId: `oversize-${i}`,
        text: 'init',
      })
    }
    const preOversize = db.conversationRepository.applyEvent(sessionId, runId, {
      agentId: 'codex',
      type: 'reasoning.summary.delta',
      turnId: 't1',
      activityId: 'oversize-0',
      text: ' ',
    })
    const priorSeq = preOversize.observation.sequence
    const chunkPerActivity = Math.ceil(CONVERSATION_PATCH_BYTES / 8)
    const oversizedPatch = db.conversationRepository.applyStreamBatch(
      sessionId,
      runId,
      Array.from({ length: 10 }, (_, i) => ({
        agentId: 'codex' as const,
        type: 'reasoning.summary.delta' as const,
        turnId: 't1',
        activityId: `oversize-${i}`,
        text: 'X'.repeat(Math.min(30 * 1024, chunkPerActivity)),
      })),
    )
    expect(oversizedPatch.resync).toBeDefined()
    expect(oversizedPatch.queue).toBeDefined()
    expect(oversizedPatch.observation.sequence).toBe(priorSeq + 1)
  })

  it('batches sealAnswerBody transactions with surrogate-pair boundary fidelity, exact SHA-256, and conflict detection', async () => {
    const db = await PactDatabase.open({
      filePath: ':memory:',
      migrationsFolder,
      measurePerformance: true,
    })
    ownedDatabases.push(db)
    const { sessionId } = seedProjectAndSession(db)
    const started = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'generate 1 MiB answer',
      expectedCommentsRevision: 0,
      commentIds: [],
      agentId: 'codex',
      settingsRevision: 1,
      model: null,
      effort: null,
    })
    const runId = started.run.id

    // Construct ~1 MiB text placing 4-byte emoji ('🚀', 2 UTF-16 units) right at 8191/8192 boundaries
    // across 32+ chunks so multiple 256 KiB batches flush and surrogate-pair guards execute.
    const segment = `${'a'.repeat(8191)}🚀${'b'.repeat(8190)}🚀`
    const chunks = Array.from({ length: 64 }, () => segment)
    const fullText = chunks.join('')
    const expectedHash = sha256(fullText)
    const expectedBytes = Buffer.byteLength(fullText, 'utf8')

    const txBefore = db.performanceDiagnostics()!.sqlite.transactions
    const patch = await db.conversationRepository.completeAnswer(
      runId,
      {
        agentId: 'codex',
        type: 'text.completed',
        turnId: 'turn-1',
        outputId: 'out-1',
      },
      async function* () {
        for (const chunk of chunks) {
          yield chunk
        }
      },
      new AbortController().signal,
    )
    const txUsed = db.performanceDiagnostics()!.sqlite.transactions - txBefore

    // Before W2.1, ~1 MiB took 131+ transactions (1 per 8 KiB part). Batched sealing uses <= 10.
    expect(txUsed).toBeLessThanOrEqual(10)
    expect(patch.messages.length).toBe(1)

    const bodyInput = db.drizzle
      .select()
      .from(conversationBodyInputs)
      .where(
        and(
          eq(conversationBodyInputs.sessionId, sessionId),
          eq(conversationBodyInputs.sourceRunId, runId),
          eq(conversationBodyInputs.purpose, 'answer'),
        ),
      )
      .get()
    expect(bodyInput).toBeDefined()
    expect(bodyInput?.sealed).toBe(true)
    expect(bodyInput?.hash).toBe(expectedHash)
    expect(bodyInput?.bytes).toBe(expectedBytes)
    expect(bodyInput?.chars).toBe(fullText.length)

    // Every persisted part must align continuously with valid UTF-16 (no split surrogate pairs!).
    const parts = db.drizzle
      .select()
      .from(conversationBodyParts)
      .where(eq(conversationBodyParts.inputId, bodyInput!.id))
      .all()
      .toSorted((a, b) => a.offset - b.offset)
    expect(parts.length).toBe(bodyInput?.parts)
    let reconstructed = ''
    let runningBytes = 0
    for (const part of parts) {
      expect(part.offset).toBe(reconstructed.length)
      runningBytes += Buffer.byteLength(part.text, 'utf8')
      expect(part.endBytes).toBe(runningBytes)
      reconstructed += part.text
    }
    expect(reconstructed).toBe(fullText)

    // Concurrent modification mid-seal must fail closed with RunOperationConflictError.
    const { sessionId: conflictSessionId } = seedProjectAndSession(db, 'Conflict Session')
    const started2 = db.conversationRepository.beginRun({
      sessionId: conflictSessionId,
      clientMessageId: randomUUID(),
      content: 'conflict test',
      expectedCommentsRevision: 0,
      commentIds: [],
      agentId: 'codex',
      settingsRevision: 1,
      model: null,
      effort: null,
    })
    await expect(
      db.conversationRepository.completeAnswer(
        started2.run.id,
        {
          agentId: 'codex',
          type: 'text.completed',
          turnId: 'turn-2',
          outputId: 'out-2',
        },
        async function* () {
          yield 'x'.repeat(60_000)
          yield 'x'.repeat(60_000)
          yield 'x'.repeat(60_000)
          yield 'x'.repeat(60_000)
          yield 'x'.repeat(60_000)
          // Tamper with the in-flight unsealed answer input before the next flush.
          db.drizzle
            .update(conversationBodyInputs)
            .set({ sealed: true })
            .where(
              and(
                eq(conversationBodyInputs.sessionId, conflictSessionId),
                eq(conversationBodyInputs.sourceRunId, started2.run.id),
                eq(conversationBodyInputs.purpose, 'answer'),
              ),
            )
            .run()
          yield 'y'.repeat(100)
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow(RunOperationConflictError)
  })

  it('preserves exact UTF-8 and leading BOM parity on >128 KiB handoff and cutoff reads', async () => {
    const db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
    ownedDatabases.push(db)
    const { sessionId } = seedProjectAndSession(db)

    // >256 KiB message with leading UTF-8 BOM (\uFEFF) and multi-byte Unicode.
    const bigBody = `\uFEFF${'中文🚀ASCII-'.repeat(25_000)}`
    const expectedHash = sha256(bigBody)
    const expectedBytes = Buffer.byteLength(bigBody, 'utf8')

    const started = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'prompt',
      expectedCommentsRevision: 0,
      commentIds: [],
      agentId: 'codex',
      settingsRevision: 1,
      model: null,
      effort: null,
    })
    db.conversationRepository.applyEvent(sessionId, started.run.id, {
      agentId: 'codex',
      type: 'turn.started',
      turnId: 'turn-bom',
    })
    db.conversationRepository.applyEvent(sessionId, started.run.id, {
      agentId: 'codex',
      type: 'text.completed',
      turnId: 'turn-bom',
      outputId: 'out-bom',
      text: bigBody,
    })
    db.conversationRepository.applyEvent(sessionId, started.run.id, {
      agentId: 'codex',
      type: 'turn.completed',
      turnId: 'turn-bom',
      outcome: 'completed',
    })
    const answerMsg = db.drizzle
      .select()
      .from(conversationMessages)
      .where(
        and(
          eq(conversationMessages.sessionId, sessionId),
          eq(conversationMessages.role, 'assistant'),
        ),
      )
      .get()!

    // Direct bounded cutoff SHA-256 and bounded text read must match exact byte content including BOM.
    const byteInfo = readFrozenMessageByteInfo(db.drizzle, answerMsg.id, 0)
    expect(byteInfo.totalBytes).toBe(expectedBytes)
    expect(readCutoffMessageSha256(db.drizzle, answerMsg.id, 0)).toBe(expectedHash)
    expect(readCutoffMessageBoundedText(db.drizzle, answerMsg.id, undefined, expectedBytes)).toBe(
      bigBody,
    )

    // <= 128 KiB (CUTOFF_READ_BUFFER_BYTES) message exercises the readCutoffMessageBoundedText
    // single-read fast path (side-chat-cutoff-storage.ts:776), zero-byte edge, and mismatch fail-closed.
    const smallBomBody = `\uFEFF${'中文🚀ASCII-'.repeat(6_000)}` // ~96 KiB <= 131,072 B
    const smallBomBytes = Buffer.byteLength(smallBomBody, 'utf8')
    expect(smallBomBytes).toBeGreaterThan(64 * 1024)
    expect(smallBomBytes).toBeLessThanOrEqual(128 * 1024)
    const smallMsgId = randomUUID()
    db.drizzle
      .insert(conversationMessages)
      .values({
        id: smallMsgId,
        sessionId,
        role: 'user',
        content: smallBomBody,
        state: 'complete',
        isVisible: true,
        sequence: answerMsg.sequence + 1,
        createdAt: '2026-12-28T00:00:00.000Z',
        updatedAt: '2026-12-28T00:00:00.000Z',
      })
      .run()
    expect(readCutoffMessageBoundedText(db.drizzle, smallMsgId, undefined, smallBomBytes)).toBe(
      smallBomBody,
    )
    expect(readCutoffMessageBoundedText(db.drizzle, smallMsgId, undefined, 0)).toBe('')
    expect(() =>
      readCutoffMessageBoundedText(db.drizzle, smallMsgId, undefined, smallBomBytes - 1),
    ).toThrow(SideChatPersistenceError)

    // Copy-on-write cutoff freeze path (>64 KiB -> immutable 8 KiB segments) preserves exact hash.
    const cutoffId = randomUUID()
    db.drizzle.transaction((tx) => {
      tx.insert(conversationCutoffs)
        .values({
          id: cutoffId,
          sourceSessionId: sessionId,
          ownerKind: 'side_chat',
          ownerOperationId: randomUUID(),
          maxMessageSequence: answerMsg.sequence,
          sessionMutationSeq: 1,
          createdAt: '2026-12-28T00:00:00.000Z',
        })
        .run()
      preserveMessagesBeforeCutoffMutation(tx, [answerMsg.id])
    })
    const frozen = readFrozenMessageByteInfo(db.drizzle, answerMsg.id, 1)
    expect(frozen.revision?.bodyInputId).toBeTruthy()
    expect(frozen.totalBytes).toBe(expectedBytes)
    expect(readCutoffMessageSha256(db.drizzle, answerMsg.id, 1)).toBe(expectedHash)

    // Workflow handoff read (workflow=true) over the >128 KiB message genuinely executes readHandoffSource
    // CAST(content AS BLOB) + ignoreBOM:true (NOT readBoundedPreview) and returns full exact content.
    const bundles = []
    for await (const bundle of db.conversationRepository.readHandoffSources(
      sessionId,
      'claude',
      -1,
      answerMsg.sequence,
      new AbortController().signal,
      undefined,
      true,
    )) {
      bundles.push(bundle)
    }
    const handoffAnswer = bundles.find((b) => b.messageId === answerMsg.id)
    expect(handoffAnswer).toBeDefined()
    expect(handoffAnswer?.contextVersion).toBeUndefined()
    expect(handoffAnswer?.content.length).toBe(bigBody.length)
    expect(handoffAnswer?.content.startsWith('\uFEFF中文🚀ASCII-')).toBe(true)
    expect(handoffAnswer?.content).toBe(bigBody)

    // Pre-aborted and in-flight aborted AbortSignal on >128 KiB readCollaborationSource MUST reject
    // with HandoffSourceUnavailableError, NOT raw Node AbortError.
    const largePromptRun = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'placeholder',
      expectedCommentsRevision: (() => {
        const page = db.conversationRepository.readPage({ scope: 'drafts', sessionId })
        return page.scope === 'drafts' ? page.commentsRevision : 0
      })(),
      commentIds: [],
      agentId: 'codex',
      settingsRevision: 1,
      model: null,
      effort: null,
    })
    const largeUserMsgId = largePromptRun.run.userMessageId
    db.drizzle
      .update(conversationMessages)
      .set({ content: bigBody })
      .where(eq(conversationMessages.id, largeUserMsgId))
      .run()

    const collabSource = await db.conversationRepository.readCollaborationSource(
      sessionId,
      largeUserMsgId,
      new AbortController().signal,
    )
    expect(collabSource.content).toBe(bigBody)

    const aborted = new AbortController()
    aborted.abort()
    await expect(
      db.conversationRepository.readCollaborationSource(sessionId, largeUserMsgId, aborted.signal),
    ).rejects.toThrow(HandoffSourceUnavailableError)

    const midAbort = new AbortController()
    const inFlight = db.conversationRepository.readCollaborationSource(
      sessionId,
      largeUserMsgId,
      midAbort.signal,
    )
    midAbort.abort()
    await expect(inFlight).rejects.toThrow(HandoffSourceUnavailableError)

    // Inline >64 KiB readAssistantSection(section:'full') exercises message-queries.ts bounded BLOB read
    // with exact UTF-16 offset & surrogate-pair boundary parity at both head (with BOM) and tail.
    const headSection = db.conversationRepository.readAssistantSection({
      sessionId,
      runId: started.run.id,
      messageId: answerMsg.id,
      section: 'full',
      offset: 0,
      maxChars: 1024,
    })
    expect(headSection).toBeDefined()
    expect(headSection!.text.length).toBe(1023)
    expect(headSection!.text).toBe(bigBody.slice(0, 1023))
    expect(headSection!.nextOffset).toBe(1023)
    const nextSection = db.conversationRepository.readAssistantSection({
      sessionId,
      runId: started.run.id,
      messageId: answerMsg.id,
      section: 'full',
      offset: headSection!.nextOffset!,
      maxChars: 16,
    })
    expect(nextSection).toBeDefined()
    expect(nextSection!.text.startsWith('🚀ASCII-')).toBe(true)
    const tailOffset = bigBody.length - 510
    const tailSection = db.conversationRepository.readAssistantSection({
      sessionId,
      runId: started.run.id,
      messageId: answerMsg.id,
      section: 'full',
      offset: tailOffset,
      maxChars: 1024,
    })
    expect(tailSection).toBeDefined()
    expect(tailSection!.text).toBe(bigBody.slice(tailOffset))
    expect(tailSection!.nextOffset).toBeNull()
  })

  it('queues fork-scoped search backfill pages without rewinding global backfill cursors', async () => {
    const db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
    ownedDatabases.push(db)
    const { sessionId: sourceId } = seedProjectAndSession(db, 'Fork Origin')

    // Seed 126 visible messages (63 pairs) so fork queues >100 message IDs across 2 fork:* pages.
    const runId = randomUUID()
    const baseTime = '2026-12-28T00:00:00.000Z'
    let lastMsgId = ''
    db.drizzle.transaction((tx) => {
      tx.insert(nativeAgentContexts)
        .values({
          sessionId: sourceId,
          agentId: 'codex',
          roleId: 'lead',
          bindingGeneration: 1,
          nativeSessionId: 'src-codex',
          state: 'active',
          updatedAt: baseTime,
        })
        .run()
      const rows = Array.from({ length: 126 }, (_, idx) => {
        const id = randomUUID()
        lastMsgId = id
        return {
          id,
          sessionId: sourceId,
          runId: idx % 2 === 1 ? runId : null,
          role: idx % 2 === 0 ? ('user' as const) : ('assistant' as const),
          agentId: idx % 2 === 1 ? ('codex' as const) : null,
          content: `UniqueForkToken_${idx}_alpha`,
          state: 'complete' as const,
          isVisible: true,
          sequence: idx,
          createdAt: baseTime,
          updatedAt: baseTime,
        }
      })
      tx.insert(agentRuns)
        .values({
          id: runId,
          sessionId: sourceId,
          userMessageId: rows[0]!.id,
          agentId: 'codex',
          roleId: 'lead',
          rolePersistence: 'persistent',
          bindingGeneration: 1,
          nativeSessionId: 'src-codex',
          nativeTurnId: runId,
          contextMode: 'incremental_handoff',
          status: 'completed',
          attemptCount: 1,
          settingsRevision: 1,
          createdAt: baseTime,
          updatedAt: baseTime,
        })
        .run()
      tx.insert(conversationMessages).values(rows).run()
    })

    // Drain global backfill completely and record exact global cursor snapshots.
    while (!db.searchRepository.runBackfillBatch({ maxRows: 200 }).done) {
      // drain
    }
    expect(db.searchRepository.hasPendingBackfill()).toBe(false)
    const beforeCursors = db.drizzle
      .select()
      .from(searchBackfillState)
      .all()
      .map((r) => ({ sourceKind: r.sourceKind, cursorKey: r.cursorKey, completed: r.completed }))
      .toSorted((a, b) => a.sourceKind.localeCompare(b.sourceKind))

    // Fork the session through ConversationRepository.commitFork.
    const sourceSession = db.sessionRepository.find(sourceId)!
    const selection = db.conversationRepository.selectForkSource(
      sourceId,
      lastMsgId,
      sourceSession.settings,
      sourceSession.settingsRevision,
    )
    const forked = db.conversationRepository.commitFork(
      randomUUID(),
      selection,
      {
        codex: {
          nativeSessionId: 'src-codex',
          nativeCutId: runId,
          nativeTurnId: runId,
          bindingGeneration: 1,
          throughSequence: 125,
          deliveryCursor: 124,
          prefixHash: sha256('codex'),
          prefixRecords: 2,
          prefixBytes: 100,
        },
      },
      [],
    )

    // Global backfill cursors MUST NOT have been rewound or marked incomplete!
    const afterForkStates = db.drizzle.select().from(searchBackfillState).all()
    const globalAfterFork = afterForkStates
      .filter((r) => !r.sourceKind.startsWith('fork:'))
      .map((r) => ({ sourceKind: r.sourceKind, cursorKey: r.cursorKey, completed: r.completed }))
      .toSorted((a, b) => a.sourceKind.localeCompare(b.sourceKind))
    expect(globalAfterFork).toEqual(beforeCursors)

    // Exactly 2 bounded fork:message:* pages (100 + 26) must be queued.
    const forkRows = afterForkStates.filter((r) => r.sourceKind.startsWith('fork:message:'))
    expect(forkRows).toHaveLength(2)
    expect(db.searchRepository.hasPendingBackfill()).toBe(true)

    // Drain in partial 40-row batches so both slice-update and page-delete paths execute.
    let steps = 0
    while (!db.searchRepository.runBackfillBatch({ maxRows: 40 }).done) {
      steps += 1
      expect(steps).toBeLessThan(20)
    }
    expect(db.searchRepository.hasPendingBackfill()).toBe(false)
    expect(
      db.drizzle
        .select()
        .from(searchBackfillState)
        .all()
        .filter((r) => r.sourceKind.startsWith('fork:')),
    ).toHaveLength(0)

    // Forked messages from both page 1 (#0) and page 2 (#125) are indexed and searchable!
    const projectId = sourceSession.projectId
    const hit0 = db.searchRepository.search({ projectId, query: 'UniqueForkToken_0_alpha' })
    const hit125 = db.searchRepository.search({ projectId, query: 'UniqueForkToken_125_alpha' })
    expect(hit0.hits.some((h) => h.sessionId === forked.sessionId)).toBe(true)
    expect(hit125.hits.some((h) => h.sessionId === forked.sessionId)).toBe(true)
  })

  it('respects exact CONVERSATION_PAGE_BYTES incremental budget with multi-message page splits', async () => {
    const db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
    ownedDatabases.push(db)
    const { sessionId } = seedProjectAndSession(db)

    // Seed 20 visible messages of ~60 KiB each (~1.2 MiB total > 1 MiB CONVERSATION_PAGE_BYTES)
    // so incremental messagePageBudget must split cleanly across pages without exceeding budget.
    const body = 'M'.repeat(60 * 1024)
    db.drizzle.transaction((tx) => {
      tx.insert(conversationMessages)
        .values(
          Array.from({ length: 20 }, (_, i) => ({
            id: randomUUID(),
            sessionId,
            role: i % 2 === 0 ? ('user' as const) : ('assistant' as const),
            agentId: i % 2 === 1 ? ('codex' as const) : null,
            content: `${body}-${i}`,
            state: 'complete' as const,
            isVisible: true,
            sequence: i,
            createdAt: '2026-12-28T00:00:00.000Z',
            updatedAt: '2026-12-28T00:00:00.000Z',
          })),
        )
        .run()
    })

    const first = db.conversationRepository.readPage({ scope: 'messages', sessionId })
    expect(first.scope).toBe('messages')
    if (first.scope !== 'messages') return
    expect(first.hasOlder).toBe(true)
    expect(first.hasNewer).toBe(false)
    expect(first.messages.length).toBeGreaterThan(0)
    expect(first.messages.length).toBeLessThan(20)
    const wireBytes = Buffer.byteLength(
      JSON.stringify({
        type: 'conversation.page.response',
        requestId: '00000000-0000-0000-0000-000000000000',
        result: { ok: true, value: first },
      }),
      'utf8',
    )
    expect(wireBytes).toBeLessThanOrEqual(CONVERSATION_PAGE_BYTES)

    // Fetching the older page retrieves the remaining messages without gaps or overlaps.
    const older = db.conversationRepository.readPage({
      scope: 'messages',
      sessionId,
      beforeSequence: first.messages[0]!.message.sequence,
    })
    expect(older.scope).toBe('messages')
    if (older.scope !== 'messages') return
    expect(older.hasNewer).toBe(true)
    const combinedSequences = [
      ...older.messages.map((m) => m.message.sequence),
      ...first.messages.map((m) => m.message.sequence),
    ]
    expect(combinedSequences).toEqual(Array.from({ length: 20 }, (_, i) => i))
  })
})
