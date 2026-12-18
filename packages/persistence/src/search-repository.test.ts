import { eq, sql } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  MESSAGE_ANCHOR_TEXT_BASIS,
  settledReviewFindingsSchema,
  WORKSPACE_SEARCH_DOC_MAX_BYTES,
  WORKSPACE_SEARCH_WIRE_BUDGET_BYTES,
  workspaceSearchResultSchema,
  defaultBuiltInAdvisorRole,
} from '@pact/contracts'

import { PactDatabase } from './pact-database.js'
import {
  agentRuns,
  anchoredComments,
  collaborationTasks,
  conversationBodyInputs,
  conversationBodyParts,
  conversationMessages,
  searchBackfillState,
  searchDocuments,
  sessions,
  workflowReviewFindings,
  workflowTurns,
} from './schema/index.js'
import {
  extractCommentSearchFields,
  extractReviewFindingsSearchFields,
  markBackfillPendingForForkTx,
  syncCommentSearchDocTx,
  syncMessageSearchDocTx,
  syncPlanSearchDocTx,
  syncReviewFindingsSearchDocTx,
  syncSessionSearchDocTx,
  truncateUtf8Bytes,
} from './search-index-mutations.js'

const migrationsFolder = resolve(import.meta.dirname, '../drizzle')
const createdAt = '2026-12-03T00:00:00.000Z'

const defaultSettings = {
  lead: { agentId: 'codex' as const, model: null, effort: null },
  roles: [defaultBuiltInAdvisorRole('claude' as const)],
}

const cleanupDirs: string[] = []

afterEach(async () => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!
    // oxlint-disable-next-line no-await-in-loop -- Clean up each temp SQLite directory deterministically.
    await rm(dir, { recursive: true, force: true })
  }
})

async function openTestDatabase(measurePerformance = false) {
  const dir = await mkdtemp(join(tmpdir(), 'pact-search-repo-'))
  cleanupDirs.push(dir)
  const db = await PactDatabase.open({
    filePath: join(dir, 'pact.sqlite'),
    migrationsFolder,
    measurePerformance,
  })
  const projectA = randomUUID()
  const projectB = randomUUID()
  db.projectCatalogRepository.add({
    id: projectA,
    name: 'alpha',
    directoryPath: join(dir, 'alpha'),
    kind: 'git',
    createdAt,
  })
  db.projectCatalogRepository.add({
    id: projectB,
    name: 'beta',
    directoryPath: join(dir, 'beta'),
    kind: 'git',
    createdAt,
  })
  return { db, dir, projectA, projectB }
}

function runFtsIntegrityCheck(db: PactDatabase): void {
  db.drizzle.run(sql`INSERT INTO search_fts(search_fts) VALUES('integrity-check')`)
}

function drainBackfill(db: PactDatabase, maxRows = 50): number {
  let steps = 0
  while (steps < 200) {
    steps += 1
    const batch = db.searchRepository.runBackfillBatch({ maxRows })
    if (batch.done) return steps
  }
  throw new Error('Backfill did not finish within bounded steps.')
}

describe('SearchRepository & FTS5 trigram indexing', () => {
  it('repairs stale assistant excerpts by cursor while keeping live and pending FTS results clean', async () => {
    const { db, projectA: projectId } = await openTestDatabase()
    try {
      const sessionId = randomUUID()
      db.sessionRepository.create(
        { id: sessionId, projectId, title: 'Projection', createdAt },
        defaultSettings,
      )
      drainBackfill(db)
      const raw = 'Visible finding <pact_outcome status="failed" reason="privatecode"/>'
      const answer = '00000000-0000-4000-8000-000000000001'
      const silent = '00000000-0000-4000-8000-000000000002'
      const user = '00000000-0000-4000-8000-000000000003'
      const base = {
        sessionId,
        role: 'assistant' as const,
        state: 'complete' as const,
        roleId: 'lead',
        delegationId: randomUUID(),
        fanoutBatchId: randomUUID(),
        createdAt,
        updatedAt: createdAt,
      }
      db.drizzle
        .insert(conversationMessages)
        .values([
          { ...base, id: answer, roleId: 'builtin:advisor', sequence: 1, content: raw },
          {
            ...base,
            id: silent,
            fanoutBatchId: null,
            sequence: 2,
            content: 'Internalclarification',
          },
          {
            ...base,
            id: user,
            role: 'user',
            sequence: 3,
            content: 'Literal <pact_outcome status="done"/>',
          },
        ])
        .run()
      for (const id of [answer, silent, user]) syncMessageSearchDocTx(db.drizzle, id)
      const indexed = (id: string) =>
        db.drizzle.select().from(searchDocuments).where(eq(searchDocuments.entityId, id)).get()
      expect(indexed(answer)?.bodyText).toBe('Visible finding')
      expect(indexed(silent)).toBeUndefined()
      expect(indexed(user)?.bodyText).toContain('<pact_outcome')

      // Recreate an older index with no repair watermark, including a silent row with no tag.
      db.drizzle
        .update(searchDocuments)
        .set({ bodyText: raw })
        .where(eq(searchDocuments.entityId, answer))
        .run()
      db.drizzle
        .insert(searchDocuments)
        .values({
          entityKind: 'message',
          entityId: silent,
          projectId,
          sessionId,
          messageId: silent,
          title: 'Projection',
          bodyText: 'Internalclarification',
          updatedAt: createdAt,
        })
        .run()
      db.drizzle
        .delete(searchBackfillState)
        .where(eq(searchBackfillState.sourceKind, 'assistant_display'))
        .run()
      expect(db.searchRepository.hasPendingBackfill()).toBe(true)
      const search = (query: string) => db.searchRepository.search({ projectId, query }).hits
      expect(search('Visible')[0]?.snippet).toBe('Visible finding')
      expect(search('privatecode')).toEqual([])
      expect(search('Internalclarification')).toEqual([])
      expect(search('Vi')[0]?.snippet).toBe('Visible finding')
      expect(search('In').some((hit) => hit.messageId === silent)).toBe(false)
      expect(
        db.conversationRepository.searchSessionMessages(sessionId, 'privatecode').hits,
      ).toEqual([])
      expect(
        db.conversationRepository.searchSessionMessages(sessionId, 'Internalclarification').hits,
      ).toEqual([])
      expect(db.searchRepository.runBackfillBatch({ maxRows: 1 })).toMatchObject({
        sourceKind: 'assistant_display',
        rowsProcessed: 1,
        done: false,
      })
      expect(indexed(answer)?.bodyText).toBe('Visible finding')
      expect(indexed(silent)).toBeDefined()
      expect(
        db.drizzle
          .select()
          .from(searchBackfillState)
          .where(eq(searchBackfillState.sourceKind, 'assistant_display'))
          .get()?.cursorKey,
      ).toBe(answer)
      expect(db.searchRepository.runBackfillBatch({ maxRows: 1 }).rowsProcessed).toBe(1)
      expect(indexed(silent)).toBeUndefined()
      drainBackfill(db, 1)
      expect(db.searchRepository.hasPendingBackfill()).toBe(false)
      expect(db.conversationRepository.internalMessage(answer, sessionId)?.content).toBe(raw)
      runFtsIntegrityCheck(db)
    } finally {
      db.close()
    }
  })

  it('indexes sessions, finalized messages, comments, plans, review findings, and worktrees with Chinese and English substring search', async () => {
    const { db, dir, projectA, projectB } = await openTestDatabase()
    try {
      drainBackfill(db)
      expect(db.searchRepository.hasPendingBackfill()).toBe(false)

      const sessionA = randomUUID()
      const sessionB = randomUUID()
      db.sessionRepository.create(
        { id: sessionA, projectId: projectA, title: '终端直连性能排查', createdAt },
        defaultSettings,
      )
      db.sessionRepository.create(
        { id: sessionB, projectId: projectB, title: 'Other Project Session', createdAt },
        defaultSettings,
      )

      const wtId = randomUUID()
      db.sessionWorktreeRepository.beginCreate({
        id: wtId,
        projectId: projectA,
        canonicalPath: join(dir, 'worktrees', 'feat-search'),
        branchName: 'feat/global-search-fts5',
        baseRef: 'main',
        baseCommitOid: 'a'.repeat(40),
        createdAt,
      })
      db.sessionWorktreeRepository.activateAndBindToSession({
        worktreeId: wtId,
        sessionId: sessionA,
        canonicalPath: join(dir, 'worktrees', 'feat-search'),
        branchName: 'feat/global-search-fts5',
        baseCommitOid: 'a'.repeat(40),
        requireEmptySession: true,
      })

      const userMsgId = randomUUID()
      const completeAssistantId = randomUUID()
      const streamingAssistantId = randomUUID()
      const runId = randomUUID()
      const taskId = randomUUID()
      const planBodyId = randomUUID()

      db.drizzle.transaction((tx) => {
        tx.insert(conversationMessages)
          .values([
            {
              id: userMsgId,
              sessionId: sessionA,
              runId,
              role: 'user',
              content: '请帮我优化 MessagePort 终端直连吞吐并检查权限校验',
              state: 'complete',
              isVisible: true,
              sequence: 0,
              createdAt,
              updatedAt: '2026-12-03T00:01:00.000Z',
            },
            {
              id: completeAssistantId,
              sessionId: sessionA,
              runId,
              role: 'assistant',
              agentId: 'codex',
              content: '已将 MessagePort 输出直连至 Preload，消除了 Main 进程转发瓶颈。',
              state: 'complete',
              isVisible: true,
              sequence: 1,
              createdAt,
              updatedAt: '2026-12-03T00:02:00.000Z',
            },
            {
              id: streamingAssistantId,
              sessionId: sessionA,
              runId: randomUUID(),
              role: 'assistant',
              agentId: 'claude',
              content: 'STREAMING_UNCOMMITTED_SECRET_TOKEN_XYZ',
              state: 'streaming',
              isVisible: true,
              sequence: 2,
              createdAt,
              updatedAt: '2026-12-03T00:03:00.000Z',
            },
          ])
          .run()
        syncMessageSearchDocTx(tx, userMsgId)
        syncMessageSearchDocTx(tx, completeAssistantId)
        syncMessageSearchDocTx(tx, streamingAssistantId)

        tx.insert(agentRuns)
          .values({
            contextMode: 'incremental_handoff' as const,
            id: runId,
            sessionId: sessionA,
            userMessageId: userMsgId,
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
            id: taskId,
            sessionId: sessionA,
            stateJson: '{}',
            updatedAt: createdAt,
          })
          .run()
        tx.insert(conversationBodyInputs)
          .values({
            id: planBodyId,
            sessionId: sessionA,
            clientMessageId: randomUUID(),
            ownerKey: 'test',
            purpose: 'collaboration',
            bytes: 120,
            chars: 60,
            parts: 1,
            sealed: true,
            createdAt,
            updatedAt: createdAt,
          })
          .run()
        tx.insert(conversationBodyParts)
          .values({
            inputId: planBodyId,
            offset: 0,
            text: '# SQLite FTS5 Trigram 索引方案\n\n采用外部内容表与双轨短词回退。',
            endBytes: 120,
          })
          .run()
        tx.insert(workflowTurns)
          .values({
            runId,
            taskId,
            stage: 'code_review',
            actor: 'codex',
            inputSequence: 1,
            authorizationJson: '{}',
            stateJson: '{}',
            planBodyId,
            createdAt: '2026-12-03T00:04:00.000Z',
          })
          .run()
        syncPlanSearchDocTx(tx, runId)

        const settledFindings = settledReviewFindingsSchema.parse([
          {
            id: 'f1',
            severity: 'high',
            blocking: true,
            title: 'Missing abort propagation on slow directory walk',
            body: 'Ensure AbortSignal cancels BFS walk immediately.',
            recommendation: 'Check signal.throwIfAborted() per directory.',
            location: {
              file: 'src/utility/search/workspace-file-search.ts',
              startLine: 92,
              endLine: 96,
            },
            locationStatus: 'unverified',
          },
        ])
        tx.insert(workflowReviewFindings)
          .values({
            runId,
            findingsJson: JSON.stringify(settledFindings),
            totalCount: 1,
            blockingCount: 1,
            createdAt: '2026-12-03T00:05:00.000Z',
          })
          .run()
        syncReviewFindingsSearchDocTx(tx, runId)

        const commentId = randomUUID()
        tx.insert(anchoredComments)
          .values({
            id: commentId,
            sessionId: sessionA,
            body: '需要确认中文两字词回退索引计划',
            anchorJson: JSON.stringify({
              type: 'file',
              path: 'packages/persistence/src/search-repository.ts',
              contentHash: 'deadbeef'.repeat(8),
              startLine: 18,
              startColumn: 1,
              endLine: 20,
              endColumn: 12,
              quote: 'bounded composite index scan',
            }),
            position: 0,
            createdAt,
            updatedAt: '2026-12-03T00:06:00.000Z',
          })
          .run()
        syncCommentSearchDocTx(tx, commentId)
      })

      // Streaming message is NOT indexed
      expect(
        db.searchRepository.search({ projectId: projectA, query: 'STREAMING_UNCOMMITTED_SECRET' })
          .hits,
      ).toHaveLength(0)

      // Chinese >=3-char trigram FTS5 hit across session + message
      const zhResult = db.searchRepository.search({ projectId: projectA, query: '终端直连' })
      expect(zhResult.hits.some((h) => h.kind === 'session' && h.sessionId === sessionA)).toBe(true)
      expect(zhResult.hits.some((h) => h.kind === 'message' && h.messageId === userMsgId)).toBe(
        true,
      )

      // English case-insensitive substring hit across message, worktree, plan, review finding
      const enMessage = db.searchRepository.search({ projectId: projectA, query: 'messageport' })
      expect(enMessage.hits.some((h) => h.messageId === completeAssistantId)).toBe(true)

      const wtResult = db.searchRepository.search({ projectId: projectA, query: 'global-search' })
      expect(wtResult.hits.some((h) => h.kind === 'worktree' && h.worktreeId === wtId)).toBe(true)

      const reviewSearch = db.searchRepository.search({ projectId: projectA, query: 'AbortSignal' })
      expect(reviewSearch.hits.some((h) => h.kind === 'review_finding' && h.runId === runId)).toBe(
        true,
      )
      expect(reviewSearch.hits[0]?.filePath).toBe('src/utility/search/workspace-file-search.ts')
      expect(reviewSearch.hits[0]?.line).toBe(92)
      expect(reviewSearch.hits[0]?.messageId).toBe(completeAssistantId)

      const reviewByFileSearch = db.searchRepository.search({
        projectId: projectA,
        query: 'workspace-file-search.ts',
      })
      expect(
        reviewByFileSearch.hits.some(
          (h) =>
            h.kind === 'review_finding' &&
            h.runId === runId &&
            h.filePath === 'src/utility/search/workspace-file-search.ts' &&
            h.line === 92,
        ),
      ).toBe(true)

      const planSearch = db.searchRepository.search({ projectId: projectA, query: 'Trigram' })
      expect(planSearch.hits.some((h) => h.kind === 'plan' && h.runId === runId)).toBe(true)

      // JSON metadata & SHA-256 contentHash are stripped
      expect(
        db.searchRepository.search({ projectId: projectA, query: 'deadbeefdeadbeef' }).hits,
      ).toHaveLength(0)
      expect(
        db.searchRepository.search({ projectId: projectA, query: 'unverified' }).hits,
      ).toHaveLength(0)

      // Short-query (<3 codepoints) Chinese 2-char search works seamlessly
      const shortZh = db.searchRepository.search({ projectId: projectA, query: '权限' })
      expect(shortZh.hits.some((h) => h.messageId === userMsgId)).toBe(true)

      const multiShortZh = db.searchRepository.search({ projectId: projectA, query: '权限 终端' })
      expect(multiShortZh.hits.some((h) => h.messageId === userMsgId)).toBe(true)

      // Cross-project isolation
      expect(
        db.searchRepository.search({ projectId: projectB, query: '终端直连' }).hits,
      ).toHaveLength(0)

      // FTS5 syntax punctuation/operators never throw
      const syntaxSafe = db.searchRepository.search({
        projectId: projectA,
        query: '"MessagePort" NOT (foo)* -bar:baz',
      })
      expect(Array.isArray(syntaxSafe.hits)).toBe(true)

      // Schema validation
      expect(
        workspaceSearchResultSchema.safeParse({
          query: '终端直连',
          hits: zhResult.hits,
          truncated: zhResult.truncated,
        }).success,
      ).toBe(true)

      // Hiding a message removes it immediately
      db.drizzle.transaction((tx) => {
        tx.update(conversationMessages)
          .set({ isVisible: false })
          .where(eq(conversationMessages.id, completeAssistantId))
          .run()
        syncMessageSearchDocTx(tx, completeAssistantId)
      })
      const afterHide = db.searchRepository.search({ projectId: projectA, query: 'Preload' })
      expect(afterHide.hits.some((h) => h.messageId === completeAssistantId)).toBe(false)

      // Session rename updates session title & hydrates live title on message hits
      db.sessionRepository.rename(sessionA, '全新重命名会话标题')
      const renamed = db.searchRepository.search({ projectId: projectA, query: '重命名会话' })
      expect(
        renamed.hits.some((h) => h.kind === 'session' && h.title === '全新重命名会话标题'),
      ).toBe(true)
      const msgAfterRename = db.searchRepository.search({
        projectId: projectA,
        query: '吞吐并检查',
      })
      expect(msgAfterRename.hits[0]?.title).toBe('全新重命名会话标题')

      runFtsIntegrityCheck(db)
    } finally {
      db.close()
    }
  })

  it('uses composite indexes with zero full-table scans on EXPLAIN QUERY PLAN and stays within DatabasePerformance guardrails', async () => {
    const { db, projectA } = await openTestDatabase(true)
    try {
      const sessionId = randomUUID()
      db.sessionRepository.create(
        { id: sessionId, projectId: projectA, title: '查询计划验证会话', createdAt },
        defaultSettings,
      )
      drainBackfill(db)

      db.searchRepository.search({ projectId: projectA, query: '查询计划' })
      db.searchRepository.search({ projectId: projectA, query: '查询' })

      const diagnostics = db.performanceDiagnostics()
      expect(diagnostics).toBeDefined()
      expect(diagnostics?.sqlite.unsupportedOperations).toBe(false)
      expect(diagnostics?.sqlite.planOverflow).toBe(false)

      const ftsPlan = db.drizzle
        .all<{ detail: string }>(sql`
          EXPLAIN QUERY PLAN
          SELECT d.doc_id
          FROM search_fts
          INNER JOIN search_documents d ON d.doc_id = search_fts.rowid
          LEFT JOIN sessions s ON s.id = d.session_id
          WHERE search_fts MATCH '"查询计划"'
            AND d.project_id = ${projectA}
            AND d.is_archived = 0
          ORDER BY bm25(search_fts, 4.0, 2.0, 1.0) ASC, d.updated_at DESC, d.doc_id DESC
          LIMIT 26
        `)
        .map((row) => row.detail)
        .join(' | ')
      expect(ftsPlan).toContain('VIRTUAL TABLE INDEX')
      expect(ftsPlan).not.toContain('SCAN d')

      const shortPlan = db.drizzle
        .all<{ detail: string }>(sql`
          EXPLAIN QUERY PLAN
          SELECT recent.doc_id
          FROM (
            SELECT *
            FROM search_documents INDEXED BY search_documents_project_archived_updated_idx
            WHERE project_id = ${projectA}
              AND is_archived = 0
            ORDER BY updated_at DESC, doc_id DESC
            LIMIT 2000
          ) recent
          LEFT JOIN sessions s ON s.id = recent.session_id
          WHERE instr(lower(recent.title), '查询') > 0 OR instr(lower(recent.body_text), '查询') > 0
          LIMIT 80
        `)
        .map((row) => row.detail)
        .join(' | ')
      expect(shortPlan).toContain('search_documents_project_archived_updated_idx')
      expect(shortPlan).not.toContain('USE TEMP B-TREE FOR ORDER BY')
    } finally {
      db.close()
    }
  })

  it('truncates indexed body_text safely at 32 KiB UTF-8 boundaries without mutating authoritative conversation_messages', async () => {
    const { db, projectA } = await openTestDatabase()
    try {
      const sessionId = randomUUID()
      db.sessionRepository.create(
        { id: sessionId, projectId: projectA, title: 'Large Body Session', createdAt },
        defaultSettings,
      )
      const prefix = '搜索关键字_PREFIX_MATCH_'
      const repeatingChunk = '中文测试🚀'
      const largeContent = prefix + repeatingChunk.repeat(3200)
      expect(Buffer.byteLength(largeContent, 'utf8')).toBeGreaterThan(50_000)

      const msgId = randomUUID()
      db.drizzle.transaction((tx) => {
        tx.insert(conversationMessages)
          .values({
            id: msgId,
            sessionId,
            role: 'assistant',
            agentId: 'codex',
            content: largeContent,
            state: 'complete',
            isVisible: true,
            sequence: 0,
            createdAt,
            updatedAt: createdAt,
          })
          .run()
        syncMessageSearchDocTx(tx, msgId)
      })

      const docRow = db.drizzle
        .select({
          bodyText: searchDocuments.bodyText,
          truncated: searchDocuments.truncated,
        })
        .from(searchDocuments)
        .where(eq(searchDocuments.entityId, msgId))
        .get()
      expect(docRow?.truncated).toBe(true)
      expect(Buffer.byteLength(docRow!.bodyText, 'utf8')).toBeLessThanOrEqual(
        WORKSPACE_SEARCH_DOC_MAX_BYTES,
      )
      expect(docRow!.bodyText.includes('\uFFFD')).toBe(false)

      const sourceRow = db.drizzle
        .select({ content: conversationMessages.content })
        .from(conversationMessages)
        .where(eq(conversationMessages.id, msgId))
        .get()
      expect(sourceRow?.content).toBe(largeContent)

      const hits = db.searchRepository.search({ projectId: projectA, query: 'PREFIX_MATCH' })
      expect(hits.hits).toHaveLength(1)
      expect(Buffer.byteLength(JSON.stringify(hits), 'utf8')).toBeLessThanOrEqual(
        WORKSPACE_SEARCH_WIRE_BUDGET_BYTES,
      )

      runFtsIntegrityCheck(db)
    } finally {
      db.close()
    }
  })

  it('denormalizes Side Chat parentSessionId, cascades deletes through ON DELETE CASCADE, and passes FTS integrity-check', async () => {
    const { db, projectA } = await openTestDatabase()
    try {
      const parentId = randomUUID()
      const sideChatId = randomUUID()
      db.sessionRepository.create(
        { id: parentId, projectId: projectA, title: 'Parent Root Session', createdAt },
        defaultSettings,
      )
      db.drizzle.transaction((tx) => {
        tx.insert(sessions)
          .values({
            id: sideChatId,
            projectId: projectA,
            title: '分支侧边讨论主题',
            titleSource: 'user',
            status: 'draft',
            settingsRevision: 1,
            parentSessionId: parentId,
            sideChatOrigin: 'btw',
            anchorCutoffId: randomUUID(),
            createdAt,
            updatedAt: createdAt,
          })
          .run()
        syncSessionSearchDocTx(tx, sideChatId)
      })

      const found = db.searchRepository.search({ projectId: projectA, query: '侧边讨论' })
      expect(found.hits).toHaveLength(1)
      expect(found.hits[0]?.sessionId).toBe(sideChatId)
      expect(found.hits[0]?.parentSessionId).toBe(parentId)

      db.drizzle.delete(sessions).where(eq(sessions.id, sideChatId)).run()
      expect(
        db.searchRepository.search({ projectId: projectA, query: '侧边讨论' }).hits,
      ).toHaveLength(0)
      runFtsIntegrityCheck(db)
    } finally {
      db.close()
    }
  })

  it('runs crash-resumable background backfill in small bounded batches and handles fork backfill reset idempotently', async () => {
    const { db, projectA } = await openTestDatabase()
    try {
      const s1 = randomUUID()
      const s2 = randomUUID()
      const s3 = randomUUID()
      db.sessionRepository.create(
        { id: s1, projectId: projectA, title: 'Historical Alpha Session', createdAt },
        defaultSettings,
      )
      db.sessionRepository.create(
        { id: s2, projectId: projectA, title: 'Historical Beta Session', createdAt },
        defaultSettings,
      )
      db.sessionRepository.create(
        { id: s3, projectId: projectA, title: 'Historical Gamma Session', createdAt },
        defaultSettings,
      )

      db.drizzle.delete(searchDocuments).run()
      db.drizzle
        .update(searchBackfillState)
        .set({ cursorKey: '', completed: false, updatedAt: createdAt })
        .run()

      expect(db.searchRepository.hasPendingBackfill()).toBe(true)
      expect(
        db.searchRepository.search({ projectId: projectA, query: 'Historical' }).hits,
      ).toHaveLength(0)

      const firstBatch = db.searchRepository.runBackfillBatch({ maxRows: 1 })
      expect(firstBatch.done).toBe(false)
      expect(firstBatch.sourceKind).toBe('session')
      expect(firstBatch.rowsProcessed).toBe(1)

      db.sessionRepository.rename(s1, 'Fresh Live Rename Title')

      drainBackfill(db, 2)
      expect(db.searchRepository.hasPendingBackfill()).toBe(false)

      expect(
        db.searchRepository.search({ projectId: projectA, query: 'Historical' }).hits,
      ).toHaveLength(2)
      expect(
        db.searchRepository.search({ projectId: projectA, query: 'Fresh Live Rename' }).hits,
      ).toHaveLength(1)

      db.drizzle.transaction((tx) => {
        markBackfillPendingForForkTx(tx, '2026-12-03T01:00:00.000Z')
      })
      expect(db.searchRepository.hasPendingBackfill()).toBe(true)
      drainBackfill(db, 10)
      expect(db.searchRepository.hasPendingBackfill()).toBe(false)

      runFtsIntegrityCheck(db)
    } finally {
      db.close()
    }
  })

  it('extracts clean text from comment/finding helpers and truncates surrogate pairs cleanly', () => {
    const emojiBoundary = truncateUtf8Bytes('ab🚀cd', 5)
    expect(emojiBoundary).toEqual({ text: 'ab', truncated: true })

    const commentFields = extractCommentSearchFields(
      'Check lock ordering',
      JSON.stringify({
        type: 'message',
        messageId: randomUUID(),
        contentHash: 'f'.repeat(64),
        textBasis: MESSAGE_ANCHOR_TEXT_BASIS,
        startOffset: 0,
        endOffset: 10,
        quote: 'quoted line',
      }),
    )
    expect(commentFields.bodyText).toBe('Check lock ordering\nquoted line')
    expect(commentFields.bodyText).not.toContain('ffff')

    const findingFields = extractReviewFindingsSearchFields(
      JSON.stringify(
        settledReviewFindingsSchema.parse([
          {
            id: 'f1',
            severity: 'medium',
            blocking: false,
            title: 'Prefer single-flight cache',
            body: 'Deduplicate concurrent file scans.',
            recommendation: 'Store pending Promise by canonical root.',
            location: { file: 'src/search.ts', startLine: 44, endLine: 48 },
            locationStatus: 'unverified',
          },
        ]),
      ),
    )
    expect(findingFields.title).toBe('Prefer single-flight cache')
    expect(findingFields.filePath).toBe('src/search.ts')
    expect(findingFields.lineNumber).toBe(44)
    expect(findingFields.bodyText).toContain('src/search.ts')
    expect(findingFields.bodyText).not.toContain('locationStatus')
  })

  it('binds review_finding search doc messageId to the latest visible assistant message by sequence DESC', async () => {
    const { db, projectA } = await openTestDatabase()
    try {
      const sessionId = randomUUID()
      db.sessionRepository.create(
        { id: sessionId, projectId: projectA, title: 'Multi-Snapshot Review', createdAt },
        defaultSettings,
      )
      const runId = randomUUID()
      const taskId = randomUUID()
      const userMsgId = randomUUID()
      const earlyAssistantId = randomUUID()
      const canonicalAssistantId = randomUUID()
      const hiddenAssistantId = randomUUID()

      db.drizzle.transaction((tx) => {
        tx.insert(conversationMessages)
          .values([
            {
              id: userMsgId,
              sessionId,
              runId,
              role: 'user',
              content: 'Review the implementation.',
              state: 'complete',
              isVisible: true,
              sequence: 0,
              createdAt,
              updatedAt: createdAt,
            },
            {
              id: earlyAssistantId,
              sessionId,
              runId: randomUUID(),
              role: 'assistant',
              agentId: 'claude',
              content: 'Preliminary preamble before tool calls.',
              state: 'complete',
              isVisible: true,
              sequence: 1,
              createdAt,
              updatedAt: createdAt,
            },
            {
              id: canonicalAssistantId,
              sessionId,
              runId,
              role: 'assistant',
              agentId: 'claude',
              content: 'Canonical final review report.',
              state: 'complete',
              isVisible: true,
              sequence: 2,
              createdAt,
              updatedAt: createdAt,
            },
            {
              id: hiddenAssistantId,
              sessionId,
              runId,
              role: 'assistant',
              agentId: 'claude',
              content: 'Hidden internal snapshot.',
              state: 'complete',
              isVisible: false,
              sequence: 3,
              createdAt,
              updatedAt: createdAt,
            },
          ])
          .run()
        tx.insert(agentRuns)
          .values({
            contextMode: 'incremental_handoff' as const,
            id: runId,
            sessionId,
            userMessageId: userMsgId,
            agentId: 'claude',
            status: 'completed',
            attemptCount: 1,
            settingsRevision: 1,
            createdAt,
            updatedAt: createdAt,
          })
          .run()
        tx.insert(collaborationTasks)
          .values({
            id: taskId,
            sessionId,
            stateJson: '{}',
            updatedAt: createdAt,
          })
          .run()
        tx.insert(workflowTurns)
          .values({
            runId,
            taskId,
            stage: 'code_review',
            actor: 'claude',
            inputSequence: 1,
            authorizationJson: '{}',
            stateJson: '{}',
            createdAt,
          })
          .run()
        tx.insert(workflowReviewFindings)
          .values({
            runId,
            findingsJson: JSON.stringify([
              {
                id: 'f-multi',
                severity: 'medium',
                blocking: true,
                title: 'Canonical review finding anchor check',
                body: 'Ensure latest visible assistant sequence is selected.',
                recommendation: 'Order by sequence DESC with is_visible = 1.',
                locationStatus: 'unlocated',
              },
            ]),
            totalCount: 1,
            blockingCount: 1,
            createdAt,
          })
          .run()
        syncReviewFindingsSearchDocTx(tx, runId)
      })

      const hits = db.searchRepository.search({
        projectId: projectA,
        query: 'Canonical review finding',
      }).hits
      expect(hits).toHaveLength(1)
      expect(hits[0]?.kind).toBe('review_finding')
      expect(hits[0]?.messageId).toBe(canonicalAssistantId)

      const replyPlan = db.drizzle
        .all<{ detail: string }>(sql`
          EXPLAIN QUERY PLAN
          SELECT id
          FROM conversation_messages
          WHERE run_id = ${runId} AND role = 'assistant' AND is_visible = 1
          ORDER BY sequence DESC
          LIMIT 1
        `)
        .map((row) => row.detail)
        .join(' | ')
      expect(replyPlan).toContain('conversation_messages_run_role_idx')
    } finally {
      db.close()
    }
  })
})
