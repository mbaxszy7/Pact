import { and, asc, eq, sql } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, test } from 'vitest'

import {
  defaultBuiltInAdvisorRole,
  SESSION_CATALOG_PAGE_BYTES,
  type DefaultSessionSettings,
} from '@pact/contracts'

import { createInputReturnFixture } from './conversation-input-return.test-helper.js'
import { createQueueFixture } from './conversation-queue.test-helper.js'
import { takePromptChange } from './conversation-repository/helpers.js'
import { copyLegacyDatabase } from './legacy-database.test-support.js'
import { PactDatabase } from './pact-database.js'
import {
  agentRuns,
  collaborationTasks,
  conversationMessages,
  projects,
  sessionSettingsRevisions,
  sessions,
  workflowTurns,
} from './schema/index.js'
import {
  latestUserPromptRaw,
  OversizedCatalogSessionError,
  StaleCatalogCursorError,
} from './session-repository.js'

const migrationsFolder = resolve(import.meta.dirname, '../drizzle')
const createdAt = '2026-09-24T00:00:00.000Z'
const defaultSettings: DefaultSessionSettings = {
  lead: { agentId: 'codex', model: null, effort: null },
  roles: [defaultBuiltInAdvisorRole('claude')],
}

describe('SessionRepository Catalog projection', () => {
  it('rebuilds lookup indexes when an existing database receives the migrations', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'pact-catalog-upgrade-'))
    const filePath = join(directory, 'pact.sqlite')
    let database: PactDatabase | undefined
    try {
      database = await PactDatabase.open({ filePath, migrationsFolder })
      const projectId = randomUUID()
      const sessionId = randomUUID()
      database.drizzle
        .insert(projects)
        .values({
          id: projectId,
          name: 'Existing Catalog',
          directoryPath: join(directory, 'project'),
          kind: 'directory',
          createdAt,
        })
        .run()
      database.drizzle
        .insert(sessions)
        .values({
          id: sessionId,
          projectId,
          title: 'Preserved Session',
          status: 'idle',
          settingsRevision: 1,
          lastSeenMessageSequence: -1,
          createdAt,
          updatedAt: createdAt,
        })
        .run()
      database.drizzle
        .insert(sessionSettingsRevisions)
        .values({
          sessionId,
          revision: 1,
          leadAgentId: 'codex',
          leadModel: null,
          leadEffort: null,
          leadSpeed: 'native',
          leadPermissionMode: 'native',
          createdAt,
        })
        .run()
      const legacyPath = join(directory, 'legacy.sqlite')
      copyLegacyDatabase(database, legacyPath, migrationsFolder, 14)
      database.close()
      database = await PactDatabase.open({ filePath: legacyPath, migrationsFolder })
      expect(database.sessionRepository.readPage(projectId).sessions).toMatchObject([
        { id: sessionId, title: 'Preserved Session', activity: { state: 'idle' } },
      ])
      const indexes = database.drizzle.all(sql`
        SELECT name FROM sqlite_master
        WHERE type = 'index' AND name IN (
          'agent_runs_session_created_idx',
          'conversation_messages_session_role_state_sequence_idx',
          'conversation_messages_run_role_idx'
        )
      `)
      expect(indexes).toHaveLength(3)
      expect(
        database.drizzle.all(sql`
          SELECT name FROM sqlite_master
          WHERE type = 'index' AND name = 'sessions_project_created_id_active_idx'
        `),
      ).toHaveLength(1)
    } finally {
      database?.close()
      await rm(directory, { recursive: true })
    }
  })

  it('uses one latest Run and completed Assistant sequence per Session without loading history', async () => {
    const database = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
    try {
      const projectId = randomUUID()
      const activeId = randomUUID()
      const archivedId = randomUUID()
      const noRunId = randomUUID()
      database.drizzle
        .insert(projects)
        .values({
          id: projectId,
          name: 'Catalog fixture',
          directoryPath: '/opt/pact-catalog-fixture',
          kind: 'git',
          createdAt,
        })
        .run()
      for (const [id, status] of [
        [activeId, 'discussing'],
        [archivedId, 'archived'],
        [noRunId, 'discussing'],
      ] as const) {
        database.drizzle
          .insert(sessions)
          .values({
            id,
            projectId,
            title: 'Catalog session',
            status,
            settingsRevision: 1,
            lastSeenMessageSequence: -1,
            createdAt,
            updatedAt: createdAt,
          })
          .run()
        database.drizzle
          .insert(sessionSettingsRevisions)
          .values({
            sessionId: id,
            revision: 1,
            leadAgentId: 'codex',
            leadModel: null,
            leadEffort: null,
            leadSpeed: 'native',
            leadPermissionMode: 'native',
            createdAt,
          })
          .run()
      }
      for (const [status, agentId] of [
        ['completed', 'claude'],
        ['failed', 'codex'],
      ] as const) {
        database.drizzle
          .insert(agentRuns)
          .values({
            contextMode: 'incremental_handoff' as const,
            id: randomUUID(),
            sessionId: activeId,
            userMessageId: randomUUID(),
            agentId,
            status,
            attemptCount: 1,
            settingsRevision: 1,
            createdAt,
            updatedAt: createdAt,
          })
          .run()
      }
      for (const [sequence, role, state] of [
        [2, 'assistant', 'complete'],
        [5, 'assistant', 'complete'],
        [6, 'user', 'complete'],
        [7, 'assistant', 'incomplete'],
      ] as const) {
        database.drizzle
          .insert(conversationMessages)
          .values({
            id: randomUUID(),
            sessionId: activeId,
            role,
            content: `message-${sequence}`,
            state,
            sequence,
            createdAt,
            updatedAt: createdAt,
          })
          .run()
      }

      const catalog = database.sessionRepository.readPage(projectId)
      const active = catalog.sessions.find((session) => session.id === activeId)
      const archived = database.sessionRepository.find(archivedId)
      const noRun = catalog.sessions.find((session) => session.id === noRunId)
      expect(catalog.sessions).toHaveLength(2)
      expect(active).toMatchObject({
        activity: { state: 'error', agentId: 'codex' },
        hasUnread: true,
      })
      expect(database.sessionRepository.find(activeId)).toEqual(active)
      expect(archived).toMatchObject({ status: 'archived', activity: { state: 'idle' } })
      expect(noRun).toMatchObject({ activity: { state: 'idle' }, hasUnread: false })
      expect(noRun?.activity).not.toHaveProperty('agentId')

      expect(database.sessionRepository.markRead(activeId, 5).session.hasUnread).toBe(false)
      const changesBeforeNoOp = totalChanges(database)
      database.sessionRepository.markRead(activeId, 5)
      database.sessionRepository.markRead(activeId, 4)
      expect(totalChanges(database)).toBe(changesBeforeNoOp)
      expect(
        database.drizzle
          .select({ sequence: sessions.lastSeenMessageSequence })
          .from(sessions)
          .where(eq(sessions.id, activeId))
          .get()?.sequence,
      ).toBe(5)

      const plan = database.drizzle.all(sql`
        EXPLAIN QUERY PLAN
        SELECT
          (SELECT id FROM agent_runs WHERE session_id = s.id
           ORDER BY created_at DESC, rowid DESC LIMIT 1),
          (SELECT sequence FROM conversation_messages
           WHERE session_id = s.id AND role = 'assistant' AND state = 'complete'
           ORDER BY sequence DESC LIMIT 1)
        FROM sessions AS s
      `)
      const details = plan
        .map((row) => {
          if (!row || typeof row !== 'object') throw new Error('Invalid EXPLAIN row.')
          return String(Reflect.get(row, 'detail'))
        })
        .join('\n')
      expect(details).toContain('agent_runs_session_created_idx')
      expect(details).toContain('conversation_messages_session_role_state_sequence_idx')
      expect(details).not.toMatch(/SCAN (?:agent_runs|conversation_messages)/u)
      expect(details).not.toContain('USE TEMP B-TREE')
    } finally {
      database.close()
    }
  })

  it('paginates newest created Sessions with deterministic ties and rejects stale cursors', async () => {
    const database = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
    try {
      const projectId = randomUUID()
      database.projectCatalogRepository.add({
        id: projectId,
        name: 'Paged Catalog',
        directoryPath: '/opt/pact-paged-catalog',
        kind: 'git',
        createdAt,
      })
      const ids = Array.from({ length: 8 }, () => randomUUID())
      for (let index = 0; index < ids.length; index += 1) {
        const id = ids[index]
        if (!id) continue
        database.sessionRepository.create(
          {
            id,
            projectId,
            title: `Session ${index}`,
            createdAt: new Date(Date.parse(createdAt) + Math.min(index, 6)).toISOString(),
          },
          defaultSettings,
        )
      }
      database.sessionRepository.archive(ids[2]!)
      const expected = ids
        .map((id, index) => ({ id, timestamp: Math.min(index, 6) }))
        .filter(({ id }) => id !== ids[2])
        .toSorted(
          (left, right) => right.timestamp - left.timestamp || right.id.localeCompare(left.id),
        )
        .map(({ id }) => id)

      const first = database.sessionRepository.readPage(projectId)
      expect(first.sessions.map(({ id }) => id)).toEqual(expected.slice(0, 5))
      expect(first.nextCursor).toMatchObject({ id: expected[4], revision: first.revision })
      const cursor = first.nextCursor
      if (!cursor) throw new Error('Expected a second Catalog page.')
      const second = database.sessionRepository.readPage(projectId, cursor)
      expect(second.sessions.map(({ id }) => id)).toEqual(expected.slice(5))
      expect(second.nextCursor).toBeUndefined()
      const plan = database.drizzle.all(sql`
        EXPLAIN QUERY PLAN
        SELECT id FROM sessions
        WHERE project_id = ${projectId} AND status <> 'archived'
          AND (created_at < ${cursor.createdAt}
            OR (created_at = ${cursor.createdAt} AND id < ${cursor.id}))
        ORDER BY created_at DESC, id DESC
        LIMIT 6
      `)
      const planDetails = plan
        .map((row) => {
          if (!row || typeof row !== 'object') throw new Error('Invalid EXPLAIN row.')
          return String(Reflect.get(row, 'detail'))
        })
        .join('\n')
      expect(planDetails).toContain('sessions_project_created_id_active_idx')
      expect(planDetails).not.toContain('USE TEMP B-TREE')
      expect(() => database.sessionRepository.readPage(randomUUID(), cursor)).toThrow(
        StaleCatalogCursorError,
      )
      database.sessionRepository.rename(ids[0]!, 'Renamed')
      expect(() => database.sessionRepository.readPage(projectId, cursor)).toThrow(
        StaleCatalogCursorError,
      )
    } finally {
      database.close()
    }
  })

  it('ends a page before its byte limit and visibly rejects one oversized Session', async () => {
    const database = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
    try {
      const projectId = randomUUID()
      database.projectCatalogRepository.add({
        id: projectId,
        name: 'Byte-limited Catalog',
        directoryPath: '/opt/pact-byte-limited-catalog',
        kind: 'git',
        createdAt,
      })
      const ids = Array.from({ length: 5 }, () => randomUUID())
      for (const [index, id] of ids.entries()) {
        database.sessionRepository.create(
          {
            id,
            projectId,
            title: `Session ${index}`,
            createdAt: new Date(Date.parse(createdAt) + index).toISOString(),
          },
          defaultSettings,
        )
        database.drizzle
          .update(sessionSettingsRevisions)
          .set({ leadModel: 'x'.repeat(300_000) })
          .where(eq(sessionSettingsRevisions.sessionId, id))
          .run()
      }
      const first = database.sessionRepository.readPage(projectId)
      expect(first.sessions).toHaveLength(3)
      expect(first.nextCursor).toBeDefined()
      expect(Buffer.byteLength(JSON.stringify(first), 'utf8')).toBeLessThan(
        SESSION_CATALOG_PAGE_BYTES,
      )
      expect(
        database.sessionRepository.readPage(projectId, first.nextCursor).sessions,
      ).toHaveLength(2)
      database.drizzle
        .update(sessionSettingsRevisions)
        .set({ leadModel: 'x'.repeat(1_100_000) })
        .where(eq(sessionSettingsRevisions.sessionId, ids[4]!))
        .run()
      expect(() => database.sessionRepository.readPage(projectId)).toThrow(
        OversizedCatalogSessionError,
      )
    } finally {
      database.close()
    }
  })

  it('computes pagination-independent activeCount and attentionCount in listSideChatsPage with liveProjection without mutating persisted attention', async () => {
    const database = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
    try {
      const projectId = randomUUID()
      const parentId = randomUUID()
      const sideChatCreatedAt = '2026-12-14T00:00:00.000Z'
      database.projectCatalogRepository.add({
        id: projectId,
        name: 'Side Chat Active Count Repo',
        directoryPath: '/tmp/side-chat-active-count',
        kind: 'directory',
        createdAt: sideChatCreatedAt,
      })
      database.sessionRepository.create(
        { id: parentId, projectId, title: 'Parent Session', createdAt: sideChatCreatedAt },
        defaultSettings,
      )

      const sideChatIds: string[] = []
      for (let i = 0; i < 7; i += 1) {
        const sc = database.conversationRepository.createSideChat({
          operationId: randomUUID(),
          parentSessionId: parentId,
          origin: 'btw',
        }).sideChat
        // Fix deterministic strictly-increasing createdAt timestamps so pagination order is guaranteed.
        const ts = new Date(Date.parse(sideChatCreatedAt) + (i + 1) * 1_000).toISOString()
        database.drizzle
          .update(sessions)
          .set({ createdAt: ts, updatedAt: ts })
          .where(eq(sessions.id, sc.id))
          .run()
        sideChatIds.push(sc.id)
      }

      // sideChatIds[0] (oldest -> page 2): persisted needsAttention=true (background_check) cleared by live background projection.
      // sideChatIds[6] (newest -> page 1): persisted needsAttention=true with an independent issue (NOT cleared) + also in liveBackgroundIds.
      database.drizzle
        .update(sessions)
        .set({ needsAttention: true })
        .where(eq(sessions.id, sideChatIds[0]!))
        .run()
      database.drizzle
        .update(sessions)
        .set({ needsAttention: true })
        .where(eq(sessions.id, sideChatIds[6]!))
        .run()

      const liveProjection = {
        liveBackgroundIds: new Set<string>([sideChatIds[0]!, sideChatIds[6]!]),
        clearBackgroundAttentionIds: new Set<string>([sideChatIds[0]!]),
      }

      const page1 = database.sessionRepository.listSideChatsPage(
        { parentSessionId: parentId, direction: 'older', limit: 5 },
        liveProjection,
      )
      expect(page1.items).toHaveLength(5)
      expect(page1.nextCursor).toBeDefined()
      // Exact totals across ALL pages:
      // activeCount = 2 (sideChatIds[0] running on page 2 + sideChatIds[6] attention on page 1, zero double-count)
      // attentionCount = 1 (only sideChatIds[6]; sideChatIds[0]'s background_check is projected as Running)
      expect(page1.activeCount).toBe(2)
      expect(page1.attentionCount).toBe(1)
      const attentionItem = page1.items.find((item) => item.id === sideChatIds[6])
      expect(attentionItem?.needsAttention).toBe(true)
      expect(attentionItem?.isRunning).toBe(false)

      const page2 = database.sessionRepository.listSideChatsPage(
        {
          parentSessionId: parentId,
          direction: 'older',
          limit: 5,
          cursor: page1.nextCursor ?? undefined,
        },
        liveProjection,
      )
      expect(page2.items).toHaveLength(2)
      expect(page2.activeCount).toBe(2)
      expect(page2.attentionCount).toBe(1)
      const bgItem = page2.items.find((item) => item.id === sideChatIds[0])
      expect(bgItem?.needsAttention).toBe(false)
      expect(bgItem?.isRunning).toBe(true)

      // Persisted SQLite needsAttention recovery evidence remains untouched!
      const rawRow = database.drizzle
        .select({ needsAttention: sessions.needsAttention })
        .from(sessions)
        .where(eq(sessions.id, sideChatIds[0]!))
        .get()
      expect(rawRow?.needsAttention).toBe(true)
    } finally {
      database.close()
    }
  })

  it('projects latestUserPromptPreview via indexed subquery, folds/truncates surrogate-safely, clears on empty/returned input, and marks prompt changes on steer', async () => {
    const database = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
    try {
      const projectId = randomUUID()
      const emptySessionId = randomUUID()
      const activeSessionId = randomUUID()
      database.projectCatalogRepository.add({
        id: projectId,
        name: 'Prompt Preview Repo',
        directoryPath: '/opt/pact-prompt-preview',
        kind: 'git',
        createdAt,
      })
      for (const [id, title] of [
        [emptySessionId, 'Empty Session'],
        [activeSessionId, 'Prompted Session'],
      ] as const) {
        database.sessionRepository.create({ id, projectId, title, createdAt }, defaultSettings)
      }

      // Empty session omits latestUserPromptPreview across readPage, readSessionPage, find, and change.
      expect(
        database.sessionRepository.find(emptySessionId)?.latestUserPromptPreview,
      ).toBeUndefined()
      expect(
        database.sessionRepository
          .readPage(projectId)
          .sessions.find((session) => session.id === emptySessionId)?.latestUserPromptPreview,
      ).toBeUndefined()
      expect(
        database.sessionRepository
          .readSessionPage({ projectId, scope: { kind: 'ungrouped' } })
          .sessions.find((session) => session.id === emptySessionId)?.latestUserPromptPreview,
      ).toBeUndefined()

      // Invisible or incomplete user messages are ignored.
      database.drizzle
        .insert(conversationMessages)
        .values([
          {
            id: randomUUID(),
            sessionId: activeSessionId,
            role: 'user',
            content: 'Hidden user message',
            state: 'complete',
            isVisible: false,
            sequence: 1,
            createdAt,
            updatedAt: createdAt,
          },
          {
            id: randomUUID(),
            sessionId: activeSessionId,
            role: 'user',
            content: 'Incomplete streaming user message',
            state: 'streaming',
            isVisible: true,
            sequence: 2,
            createdAt,
            updatedAt: createdAt,
          },
        ])
        .run()
      expect(
        database.sessionRepository.find(activeSessionId)?.latestUserPromptPreview,
      ).toBeUndefined()

      // Whitespace/newlines are folded and surrogate pairs straddling 240 UTF-16 code units are never split.
      // Folded "First line " (11) + 228 'a's = 239 units, so '🚀' lands at indices 239-240 and must be trimmed to 239.
      const astralBoundaryPrompt = `  First\n\tline  ${'a'.repeat(228)}🚀tail`
      database.drizzle
        .insert(conversationMessages)
        .values({
          id: randomUUID(),
          sessionId: activeSessionId,
          role: 'user',
          content: astralBoundaryPrompt,
          state: 'complete',
          isVisible: true,
          sequence: 3,
          createdAt,
          updatedAt: createdAt,
        })
        .run()
      const preview = database.sessionRepository.find(activeSessionId)?.latestUserPromptPreview
      expect(preview).toBe(`First line ${'a'.repeat(228)}`)
      expect(preview!.length).toBe(239)
      expect(
        database.sessionRepository
          .readPage(projectId)
          .sessions.find((session) => session.id === activeSessionId)?.latestUserPromptPreview,
      ).toBe(preview)
      expect(
        database.sessionRepository
          .readSessionPage({ projectId, scope: { kind: 'ungrouped' } })
          .sessions.find((session) => session.id === activeSessionId)?.latestUserPromptPreview,
      ).toBe(preview)
      expect(
        database.sessionRepository.change(activeSessionId).session.latestUserPromptPreview,
      ).toBe(preview)

      // Leading whitespace > 240 and < 512 chars is folded without truncating the prompt text inside the 512-char SQL slice.
      database.drizzle
        .insert(conversationMessages)
        .values({
          id: randomUUID(),
          sessionId: activeSessionId,
          role: 'user',
          content: `${' \n\t '.repeat(70)}Prompt after 280 leading whitespace chars`,
          state: 'complete',
          isVisible: true,
          sequence: 4,
          createdAt,
          updatedAt: createdAt,
        })
        .run()
      expect(database.sessionRepository.find(activeSessionId)?.latestUserPromptPreview).toBe(
        'Prompt after 280 leading whitespace chars',
      )

      // A newer visible completed user message updates latestUserPromptPreview,
      // and a subsequent automatic workflow handoff row must NOT overwrite it.
      database.drizzle
        .insert(conversationMessages)
        .values({
          id: randomUUID(),
          sessionId: activeSessionId,
          role: 'user',
          content: 'Human plan prompt before handoff',
          state: 'complete',
          isVisible: true,
          sequence: 5,
          createdAt,
          updatedAt: createdAt,
        })
        .run()
      const handoffMsgId = randomUUID()
      const handoffRunId = randomUUID()
      const handoffTaskId = randomUUID()
      database.drizzle.transaction((tx) => {
        tx.insert(conversationMessages)
          .values({
            id: handoffMsgId,
            sessionId: activeSessionId,
            runId: handoffRunId,
            role: 'user',
            content: 'Synthetic workflow handoff',
            state: 'complete',
            isVisible: true,
            sequence: 6,
            createdAt,
            updatedAt: createdAt,
          })
          .run()
        tx.insert(agentRuns)
          .values({
            contextMode: 'incremental_handoff' as const,
            id: handoffRunId,
            sessionId: activeSessionId,
            userMessageId: handoffMsgId,
            agentId: 'codex',
            status: 'completed',
            attemptCount: 1,
            settingsRevision: 1,
            createdAt,
            updatedAt: createdAt,
          })
          .run()
        tx.insert(collaborationTasks)
          .values({
            id: handoffTaskId,
            sessionId: activeSessionId,
            stateJson: JSON.stringify({ protocol: 'native-workflow-v1' }),
            updatedAt: createdAt,
          })
          .run()
        tx.insert(workflowTurns)
          .values({
            runId: handoffRunId,
            taskId: handoffTaskId,
            stage: 'plan_review',
            actor: 'codex',
            inputSequence: 6,
            authorizationJson: JSON.stringify({}),
            stateJson: JSON.stringify({ taskMessageId: randomUUID(), owner: 'claude' }),
            createdAt,
          })
          .run()
      })
      expect(database.sessionRepository.find(activeSessionId)?.latestUserPromptPreview).toBe(
        'Human plan prompt before handoff',
      )
      expect(
        database.sessionRepository
          .readPage(projectId)
          .sessions.find((session) => session.id === activeSessionId)?.latestUserPromptPreview,
      ).toBe('Human plan prompt before handoff')
      expect(
        database.sessionRepository
          .readSessionPage({ projectId, scope: { kind: 'ungrouped' } })
          .sessions.find((session) => session.id === activeSessionId)?.latestUserPromptPreview,
      ).toBe('Human plan prompt before handoff')
      expect(
        database.sessionRepository.change(activeSessionId).session.latestUserPromptPreview,
      ).toBe('Human plan prompt before handoff')

      // A newer visible completed user message with empty/whitespace-only text (e.g. image-only send) clears preview.
      database.drizzle
        .insert(conversationMessages)
        .values({
          id: randomUUID(),
          sessionId: activeSessionId,
          role: 'user',
          content: '   \n\t  ',
          state: 'complete',
          isVisible: true,
          sequence: 7,
          createdAt,
          updatedAt: createdAt,
        })
        .run()
      expect(
        database.sessionRepository.find(activeSessionId)?.latestUserPromptPreview,
      ).toBeUndefined()

      // EXPLAIN QUERY PLAN runs directly against production latestUserPromptRaw and verifies index usage with zero TEMP B-TREE.
      const plan = database.drizzle.all(sql`
        EXPLAIN QUERY PLAN
        SELECT ${latestUserPromptRaw}
        FROM ${sessions}
      `)
      const details = plan
        .map((row) => {
          if (!row || typeof row !== 'object') throw new Error('Invalid EXPLAIN row.')
          return String(Reflect.get(row, 'detail'))
        })
        .join('\n')
      expect(details).toContain('conversation_messages_session_role_state_sequence_idx')
      expect(details).not.toMatch(/SCAN conversation_messages/u)
      expect(details).not.toContain('USE TEMP B-TREE')
    } finally {
      database.close()
    }

    // Returned/hidden unsent input clears latestUserPromptPreview and marks takePromptChange.
    const inputReturn = await createInputReturnFixture({ run: { dispatchPhase: 'not_sent' } })
    try {
      expect(
        inputReturn.db.sessionRepository.find(inputReturn.sessionId)?.latestUserPromptPreview,
      ).toBeTruthy()
      const { patch } = await inputReturn.rebuild()
      expect(takePromptChange(patch)).toBe(true)
      expect(takePromptChange(patch)).toBe(false)
      expect(
        inputReturn.db.sessionRepository.find(inputReturn.sessionId)?.latestUserPromptPreview,
      ).toBeUndefined()
    } finally {
      inputReturn.db.close()
    }

    // Queued steer acceptance updates updatedAt + latestUserPromptPreview and marks takePromptChange,
    // while assistant text.delta streaming leaves takePromptChange false.
    const queueFixture = await createQueueFixture()
    try {
      const run = queueFixture.root()
      const deltaPatch = queueFixture.repo.applyEvent(queueFixture.sessionId, run.id, {
        type: 'text.delta',
        agentId: 'codex',
        turnId: run.nativeTurnId,
        outputId: 'answer',
        text: 'streaming chunk',
      })
      expect(deltaPatch).toBeDefined()
      expect(takePromptChange(deltaPatch)).toBe(false)

      const staleUpdatedAt = '2026-01-01T00:00:00.000Z'
      queueFixture.db.drizzle
        .update(sessions)
        .set({ updatedAt: staleUpdatedAt })
        .where(eq(sessions.id, queueFixture.sessionId))
        .run()

      const request = queueFixture.queue(run, 'Steered live prompt for hover card')
      queueFixture.prepare(run, request)
      queueFixture.repo.markQueuedSteerPossiblySent(request.operationId)
      const consumedPatch = queueFixture.repo.recordQueuedSteerConsumption(
        queueFixture.proof(run),
        request.inputId,
      )
      expect(consumedPatch).toBeDefined()
      expect(takePromptChange(consumedPatch)).toBe(true)
      expect(takePromptChange(consumedPatch)).toBe(false)
      const updatedSession = queueFixture.db.sessionRepository.find(queueFixture.sessionId)
      expect(updatedSession?.latestUserPromptPreview).toBe('Steered live prompt for hover card')
      expect(updatedSession?.updatedAt).not.toBe(staleUpdatedAt)
    } finally {
      queueFixture.close()
    }
  })
})

function totalChanges(database: PactDatabase): number {
  const rows = database.drizzle.all(sql`SELECT total_changes() AS changes`)
  const row = rows[0]
  if (!row || typeof row !== 'object') throw new Error('SQLite did not return a change row.')
  const changes: unknown = Reflect.get(row, 'changes')
  if (typeof changes !== 'number') throw new Error('SQLite did not return total_changes().')
  return changes
}

// Vitest only provides the bench fixture in benchmark mode. Keep the fixture beside
// the Catalog correctness tests without adding timing assertions to `pnpm test`.
const viteEnvironment: unknown = Reflect.get(import.meta, 'env')
const benchmarkMode =
  viteEnvironment &&
  typeof viteEnvironment === 'object' &&
  'MODE' in viteEnvironment &&
  viteEnvironment.MODE === 'benchmark'

describe.each([
  { sessionCount: 100, history: 10 },
  { sessionCount: 100, history: 100 },
  { sessionCount: 1_000, history: 10 },
  { sessionCount: 1_000, history: 100 },
])(
  'CatalogBenchmark: $sessionCount Sessions, 90% archived, $history historical pairs each',
  ({ sessionCount, history }) => {
    let database: PactDatabase
    let projectId: string

    beforeAll(async () => {
      database = await seedCatalogBenchmark(sessionCount, history)
      const project = database.drizzle.select({ id: projects.id }).from(projects).get()
      if (!project) throw new Error('Catalog benchmark Project is missing.')
      projectId = project.id
    }, 120_000)

    afterAll(() => database?.close())

    test.skipIf(!benchmarkMode)(
      'compares historical aggregation with the indexed first Catalog page',
      async ({ bench }) => {
        await bench.compare(
          bench('baseline historical JavaScript aggregation', () => {
            // Reproduces b572b02's historical queries/maps, but omits its final
            // object projection; the baseline therefore understates old cost.
            const catalogRows = database.drizzle
              .select({ session: sessions, settings: sessionSettingsRevisions })
              .from(sessions)
              .innerJoin(
                sessionSettingsRevisions,
                and(
                  eq(sessionSettingsRevisions.sessionId, sessions.id),
                  eq(sessionSettingsRevisions.revision, sessions.settingsRevision),
                ),
              )
              .orderBy(asc(sessions.createdAt))
              .all()
            const runRows = database.drizzle
              .select()
              .from(agentRuns)
              .orderBy(asc(agentRuns.createdAt))
              .all()
            const messageRows = database.drizzle
              .select({
                sessionId: conversationMessages.sessionId,
                sequence: conversationMessages.sequence,
              })
              .from(conversationMessages)
              .where(
                and(
                  eq(conversationMessages.role, 'assistant'),
                  eq(conversationMessages.state, 'complete'),
                ),
              )
              .orderBy(asc(conversationMessages.sequence))
              .all()
            const latestRuns = new Map(runRows.map((run) => [run.sessionId, run]))
            const latestMessages = new Map(
              messageRows.map((message) => [message.sessionId, message.sequence]),
            )
            if (
              catalogRows.length !== sessionCount ||
              latestRuns.size !== sessionCount ||
              latestMessages.size !== sessionCount
            ) {
              throw new Error('Catalog benchmark fixture is incomplete.')
            }
          }),

          bench('indexed SessionRepository.readPage first five', () => {
            if (database.sessionRepository.readPage(projectId).sessions.length !== 5) {
              throw new Error('Catalog benchmark projection is incomplete.')
            }
          }),
        )
        expect(database.sessionRepository.readPage(projectId).sessions).toHaveLength(5)
      },
    )
  },
)

async function seedCatalogBenchmark(
  sessionCount: number,
  historicalRowsPerSession: number,
): Promise<PactDatabase> {
  const database = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
  try {
    const projectId = randomUUID()
    database.drizzle
      .insert(projects)
      .values({
        id: projectId,
        name: 'Catalog benchmark',
        directoryPath: '/opt/pact-catalog-benchmark',
        kind: 'git',
        createdAt,
      })
      .run()
    database.drizzle.transaction((transaction) => {
      for (let index = 0; index < sessionCount; index += 1) {
        const sessionId = randomUUID()
        transaction
          .insert(sessions)
          .values({
            id: sessionId,
            projectId,
            title: `Session ${index}`,
            status: index % 10 === 0 ? 'idle' : 'archived',
            ...(index % 10 === 0 ? {} : { archivedAt: createdAt }),
            settingsRevision: 1,
            lastSeenMessageSequence: -1,
            createdAt: new Date(Date.parse(createdAt) + index).toISOString(),
            updatedAt: createdAt,
          })
          .run()
        transaction
          .insert(sessionSettingsRevisions)
          .values({
            sessionId,
            revision: 1,
            leadAgentId: 'codex',
            leadModel: null,
            leadEffort: null,
            leadSpeed: 'native',
            leadPermissionMode: 'native',
            createdAt,
          })
          .run()
        for (let sequence = 1; sequence <= historicalRowsPerSession; sequence += 1) {
          const timestamp = new Date(Date.parse(createdAt) + sequence).toISOString()
          transaction
            .insert(agentRuns)
            .values({
              contextMode: 'incremental_handoff' as const,
              id: randomUUID(),
              sessionId,
              userMessageId: randomUUID(),
              agentId: 'codex',
              status: 'completed',
              attemptCount: 1,
              settingsRevision: 1,
              createdAt: timestamp,
              updatedAt: timestamp,
            })
            .run()
          transaction
            .insert(conversationMessages)
            .values({
              id: randomUUID(),
              sessionId,
              role: 'assistant',
              content: `answer ${sequence}`,
              state: 'complete',
              sequence,
              createdAt: timestamp,
              updatedAt: timestamp,
            })
            .run()
        }
      }
    })
    return database
  } catch (error) {
    database.close()
    throw error
  }
}
