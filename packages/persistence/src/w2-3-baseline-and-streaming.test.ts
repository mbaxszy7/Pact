import Database from 'better-sqlite3'
import { eq, sql } from 'drizzle-orm'
import { createHash, randomUUID } from 'node:crypto'
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { constants as zlibConstants, zstdCompressSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'

import {
  defaultBuiltInAdvisorRole,
  type CollaborationMarkdownNode,
  type DefaultSessionSettings,
} from '@pact/contracts'

import { seedHistoricalAnswerAttempt } from './answer-attempt.test-support.js'
import {
  computeSchemaFingerprint,
  decodeMarkdownTree,
  encodeMarkdownTree,
  EXPECTED_BASELINE_SCHEMA_FINGERPRINT,
  PactDatabase,
  querySessionControlRead,
  readSessionAssistantBatchedHeads,
  readSessionAssistantCitationSnapshot,
  readSessionAssistantFullMessageText,
  readSessionAssistantGiantMessageHeadAndTail,
  readSessionAssistantGiantMessageSlice,
  readSessionAssistantMessageHeaderPage,
  scanSessionAssistantCitationSlices,
} from './index.js'
import {
  agentRunActivities,
  agentRunActivityChunks,
  agentRuns,
  collaborationMarkdownPages,
  conversationBodyInputs,
  conversationCutoffRevisions,
  conversationMessageChunks,
  conversationMessages,
  workspaceChangeSets,
} from './schema/index.js'
import { queryParentSessionIncrementalRead } from './session-control-queries.js'

function expectSqliteCheckError(work: () => unknown): void {
  let caught: unknown
  try {
    work()
  } catch (error) {
    caught = error
  }
  expect(caught).toBeDefined()
  const cause = caught instanceof Error && 'cause' in caught ? caught.cause : caught
  const message = cause instanceof Error ? cause.message : String(cause)
  expect(message).toMatch(/CHECK constraint/u)
}

const migrationsFolder = resolve(import.meta.dirname, '../drizzle')
const databases: PactDatabase[] = []
const directories: string[] = []
const now = '2026-12-29T00:00:00.000Z'

const defaultSettings: DefaultSessionSettings = {
  lead: { agentId: 'claude', model: null, effort: null },
  roles: [defaultBuiltInAdvisorRole('codex')],
  permissionMode: 'ask',
}

afterEach(async () => {
  for (const db of databases.splice(0)) db.close()
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function openSeededSession(filePath = ':memory:') {
  const db = await PactDatabase.open({ filePath, migrationsFolder })
  databases.push(db)
  const projectId = randomUUID()
  const sessionId = randomUUID()
  db.projectCatalogRepository.add({
    id: projectId,
    name: 'W2.3 Repo',
    directoryPath: `/tmp/pact-w2-3-${projectId}`,
    kind: 'git',
    createdAt: now,
  })
  db.sessionRepository.create(
    { id: sessionId, projectId, title: 'W2.3 Session', createdAt: now },
    defaultSettings,
  )
  return { db, projectId, sessionId }
}

describe('W2.3 baseline schema freeze, zstd markdown, persisted undo code, and segmented streaming', () => {
  it('enforces baseline structural integrity, FTS5 integrity, 0122 proposal CHECKs, and removes dead tables/columns', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pact-w2-3-baseline-'))
    directories.push(dir)
    const filePath = join(dir, 'pact.sqlite')

    const start = performance.now()
    const mem = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
    const coldInitMs = performance.now() - start
    databases.push(mem)
    expect(coldInitMs).toBeLessThan(200)

    const disk = await PactDatabase.open({ filePath, migrationsFolder })
    disk.close()

    const raw = new Database(filePath)
    try {
      expect(raw.pragma('integrity_check')).toEqual([{ integrity_check: 'ok' }])
      expect(raw.pragma('foreign_key_check')).toEqual([])
      expect(computeSchemaFingerprint(raw)).toBe(EXPECTED_BASELINE_SCHEMA_FINGERPRINT)
      expect(() =>
        raw.exec("INSERT INTO search_fts(search_fts) VALUES('integrity-check')"),
      ).not.toThrow()

      const tables = new Set(
        raw
          .prepare<[], { name: string }>(
            "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*'",
          )
          .all()
          .map((row) => row.name),
      )
      for (const deadTable of [
        'collaboration_turns',
        'collaboration_turn_authorizations',
        'collaboration_todos',
        'collaboration_todo_revisions',
        'collaboration_required_input_members',
        'collaboration_review_facts',
        'collaboration_result_applications',
        'collaboration_result_operations',
        'collaboration_result_input_responses',
        'collaboration_report_items',
        'run_execution_inputs',
      ]) {
        expect(tables.has(deadTable)).toBe(false)
      }
      expect(tables.has('conversation_message_chunks')).toBe(true)
      expect(tables.has('agent_run_activity_chunks')).toBe(true)

      const runColumns = new Set(
        raw
          .prepare<[], { name: string }>('PRAGMA table_xinfo(agent_runs)')
          .all()
          .map((c) => c.name),
      )
      expect(runColumns.has('answer_format')).toBe(false)
      expect(runColumns.has('peer_proposal_id')).toBe(false)

      const triggers = raw
        .prepare<[], { name: string }>("SELECT name FROM sqlite_schema WHERE type='trigger'")
        .all()
      expect(triggers).toHaveLength(25)

      // 0122 restored CHECK constraints reject oversized proposal JSON and invalid states.
      const projectId = randomUUID()
      const sessionId = randomUUID()
      const msgId = randomUUID()
      raw
        .prepare(
          "INSERT INTO projects(id,name,directory_path,kind,created_at) VALUES (?,?,?,'git',?)",
        )
        .run(projectId, 'Check', dir, now)
      raw
        .prepare(
          "INSERT INTO sessions(id,project_id,title,status,settings_revision,created_at,updated_at) VALUES (?,?,'Check','idle',1,?,?)",
        )
        .run(sessionId, projectId, now, now)
      raw
        .prepare(
          "INSERT INTO conversation_messages(id,session_id,role,content,content_bytes,content_chars,state,sequence,created_at,updated_at) VALUES (?,?,'user','hi',2,2,'complete',0,?,?)",
        )
        .run(msgId, sessionId, now, now)

      expect(() =>
        raw
          .prepare(
            "INSERT INTO agent_runs(id,session_id,user_message_id,agent_id,status,attempt_count,settings_revision,permission_mode,role_id,role_capability,role_persistence,turn_write_access,context_mode,lead_handoff_state,created_at,updated_at) VALUES (?,?,?,'claude','completed',1,1,'ask','lead','write','persistent','write','incremental_handoff','bogus_state',?,?)",
          )
          .run(randomUUID(), sessionId, msgId, now, now),
      ).toThrow(/CHECK constraint/u)

      expect(() =>
        raw
          .prepare(
            "INSERT INTO agent_runs(id,session_id,user_message_id,agent_id,status,attempt_count,settings_revision,permission_mode,role_id,role_capability,role_persistence,turn_write_access,context_mode,lead_handoff_proposal_json,lead_handoff_state,created_at,updated_at) VALUES (?,?,?,'claude','completed',1,1,'ask','lead','write','persistent','write','incremental_handoff',?,'pending',?,?)",
          )
          .run(randomUUID(), sessionId, msgId, 'x'.repeat(4097), now, now),
      ).toThrow(/CHECK constraint/u)
    } finally {
      raw.close()
    }
  })

  it('compresses collaboration_markdown_pages with zstd tree_blob, enforces 40 KiB bounds, and preserves UTF-16 quote offsets', async () => {
    const { db, sessionId } = await openSeededSession()
    const repo = db.conversationRepository
    const started = repo.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Write a plan',
      commentIds: [],
      expectedCommentsRevision: 0,
      agentId: 'claude',
      settingsRevision: 1,
      model: null,
      effort: null,
    })

    const children: CollaborationMarkdownNode[] = Array.from({ length: 40 }, (_, index) => ({
      type: 'element' as const,
      tagName: 'p' as const,
      children: [
        {
          type: 'text' as const,
          value: `Section ${index}: verify zstd compression & UTF-16 🚀 anchors cleanly.`,
        },
      ],
    }))
    const tree: CollaborationMarkdownNode = { type: 'root', children }
    const rawJsonBytes = Buffer.byteLength(JSON.stringify(tree), 'utf8')
    const compressed = encodeMarkdownTree(tree)
    expect(compressed.byteLength).toBeLessThan(rawJsonBytes / 3)
    expect(decodeMarkdownTree(compressed)).toEqual(tree)

    // Corrupt/oversized payloads fail closed.
    expect(() => decodeMarkdownTree(Buffer.alloc(0))).toThrow(/byte budget/u)
    expect(() => decodeMarkdownTree(Buffer.from('not-zstd-bytes'))).toThrow(/unknown frame|zstd/iu)
    expect(() => decodeMarkdownTree(Buffer.alloc(40 * 1024 + 1, 1))).toThrow(/byte budget/u)

    const visibleText = 'Section 0: verify zstd compression & UTF-16 🚀 anchors cleanly.'
    await repo.completeAnswer(
      started.run.id,
      { agentId: 'claude', type: 'text.completed', turnId: 'turn-md', outputId: 'out-md' },
      async function* () {
        yield visibleText
      },
      new AbortController().signal,
    )
    const bodyRow = db.drizzle
      .select()
      .from(conversationBodyInputs)
      .where(eq(conversationBodyInputs.sourceRunId, started.run.id))
      .get()!
    const doc = {
      id: bodyRow.id,
      sha256: bodyRow.hash!,
      bytes: bodyRow.bytes,
      chars: bodyRow.chars,
    }
    repo.beginMarkdownProjection(sessionId, doc)
    repo.recordMarkdownPage(sessionId, doc, {
      ordinal: 0,
      visibleStart: 0,
      visibleEnd: visibleText.length,
      tree,
      visibleText,
    })
    repo.sealMarkdownProjection(sessionId, doc, 1)

    const stored = db.drizzle
      .select({ treeBlob: collaborationMarkdownPages.treeBlob })
      .from(collaborationMarkdownPages)
      .where(eq(collaborationMarkdownPages.documentId, doc.id))
      .get()
    expect(Buffer.isBuffer(stored?.treeBlob)).toBe(true)
    expect(stored!.treeBlob.byteLength).toBeLessThan(rawJsonBytes / 3)

    const page = repo.readPage({
      scope: 'collaboration-markdown',
      sessionId,
      runId: started.run.id,
      document: doc,
      offset: 0,
    })
    if (page.scope !== 'collaboration-markdown') throw new Error('expected markdown page')
    expect(page.tree).toEqual(tree)
    expect(repo.collaborationQuote(sessionId, doc, 11, 47)).toBe(visibleText.slice(11, 47))
  })

  it('persists structured undo_unavailable_code on workspace_change_sets with CHECK parity and projects earlier_workspace without mutating stored code', async () => {
    const { db, projectId, sessionId } = await openSeededSession()
    const repo = db.conversationRepository
    const wcRepo = db.workspaceChangesRepository

    const run1 = repo.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Edit 1',
      commentIds: [],
      expectedCommentsRevision: 0,
      agentId: 'claude',
      settingsRevision: 1,
      model: null,
      effort: null,
    }).run

    wcRepo.begin({
      runId: run1.id,
      sessionId,
      projectId,
      agentId: 'claude',
      root: `/tmp/pact-w2-3-${projectId}`,
      rootDevice: null,
      rootInode: null,
      preCheckpointId: null,
      preTreeOid: 'a'.repeat(40),
      overlapped: true,
    })

    const storedAfterBegin = db.drizzle
      .select({
        code: workspaceChangeSets.undoUnavailableCode,
        reason: workspaceChangeSets.undoUnavailableReason,
      })
      .from(workspaceChangeSets)
      .where(eq(workspaceChangeSets.id, run1.id))
      .get()
    expect(storedAfterBegin?.code).toBe('concurrent_write_overlap')
    expect(storedAfterBegin?.reason).toContain('overlapped')

    const settled = wcRepo.settle({
      id: run1.id,
      postCheckpointId: null,
      postTreeOid: 'b'.repeat(40),
      files: [],
      undoUnavailableCode: 'file_limit_exceeded',
      undoUnavailableReason:
        'This round changed more than 256 files; inspect the full working tree in Git.',
      effectsUncertain: true,
    })
    // Prior concurrent overlap takes precedence over a later non-overlap reason.
    expect(settled.undoUnavailableCode).toBe('concurrent_write_overlap')

    // CHECK rejects invalid code or reason/code NULL parity mismatch.
    expectSqliteCheckError(() =>
      db.drizzle.run(
        sql`UPDATE workspace_change_sets SET undo_unavailable_code = 'not_a_code' WHERE id = ${run1.id}`,
      ),
    )
    expectSqliteCheckError(() =>
      db.drizzle.run(
        sql`UPDATE workspace_change_sets SET undo_unavailable_code = NULL WHERE id = ${run1.id}`,
      ),
    )

    // Bumping workspace_generation projects earlier_workspace without mutating persisted code.
    db.drizzle.run(
      sql`UPDATE sessions SET workspace_generation = workspace_generation + 1 WHERE id = ${sessionId}`,
    )
    const projected = wcRepo.summary(run1.id)
    expect(projected.undoUnavailableCode).toBe('earlier_workspace')
    const rawRow = db.drizzle
      .select({ code: workspaceChangeSets.undoUnavailableCode })
      .from(workspaceChangeSets)
      .where(eq(workspaceChangeSets.id, run1.id))
      .get()
    expect(rawRow?.code).toBe('concurrent_write_overlap')
  })

  it('streams >8 KiB message & reasoning deltas in bounded chunks, preserves surrogate pairs, serves live reads, clones on anchored archive, preserves full cutoff on delete, and clears chunks on settlement', async () => {
    const { db, sessionId } = await openSeededSession()
    const repo = db.conversationRepository
    const started = repo.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Generate long analysis',
      commentIds: [],
      expectedCommentsRevision: 0,
      agentId: 'claude',
      settingsRevision: 1,
      model: null,
      effort: null,
    })
    const runId = started.run.id
    repo.applyEvent(sessionId, runId, {
      agentId: 'claude',
      type: 'session.started',
      nativeSessionId: 'native-stream-1',
    })
    repo.applyEvent(sessionId, runId, {
      agentId: 'claude',
      type: 'turn.started',
      turnId: 'turn-1',
    })

    // 1. Small body <= 8 KiB stays inline with zero chunk rows.
    repo.applyStreamBatch(sessionId, runId, [
      {
        agentId: 'claude',
        type: 'text.delta',
        turnId: 'turn-1',
        outputId: 'out-1',
        text: 'A'.repeat(4000),
      },
      {
        agentId: 'claude',
        type: 'reasoning.summary.delta',
        turnId: 'turn-1',
        activityId: 'r-1',
        text: 'R'.repeat(4000),
      },
    ])
    expect(db.drizzle.select().from(conversationMessageChunks).all()).toHaveLength(0)
    expect(db.drizzle.select().from(agentRunActivityChunks).all()).toHaveLength(0)

    // 2. Push both message and reasoning past 8 KiB with astral emoji across the 8192 boundary.
    const emojiChunk = '🚀'.repeat(2100) // 4200 UTF-16 units, 8400 UTF-8 bytes
    let expectedText = 'A'.repeat(4000)
    let expectedReasoning = 'R'.repeat(4000)
    const beforeCompleteReads = repo.diagnostics().completeReads
    for (let i = 0; i < 6; i += 1) {
      const mDelta = i === 0 ? `B${emojiChunk}` : `part-${i}:${'m'.repeat(3000)}`
      const rDelta = i === 0 ? `T${emojiChunk}` : `step-${i}:${'r'.repeat(3000)}`
      expectedText += mDelta
      expectedReasoning += rDelta
      repo.applyStreamBatch(sessionId, runId, [
        {
          agentId: 'claude',
          type: 'text.delta',
          turnId: 'turn-1',
          outputId: 'out-1',
          text: mDelta,
        },
        {
          agentId: 'claude',
          type: 'reasoning.summary.delta',
          turnId: 'turn-1',
          activityId: 'r-1',
          text: rDelta,
        },
      ])
    }
    expect(repo.diagnostics().completeReads).toBe(beforeCompleteReads)

    const msgChunksDuringStream = db.drizzle.select().from(conversationMessageChunks).all()
    const actChunksDuringStream = db.drizzle.select().from(agentRunActivityChunks).all()
    expect(msgChunksDuringStream.length).toBeGreaterThan(0)
    expect(actChunksDuringStream.length).toBeGreaterThan(0)

    const assistantMsg = db.drizzle
      .select({
        id: conversationMessages.id,
        contentBytes: conversationMessages.contentBytes,
        contentChars: conversationMessages.contentChars,
      })
      .from(conversationMessages)
      .where(eq(conversationMessages.runId, runId))
      .all()
      .find((m) => m.id !== started.run.userMessageId)!
    expect(assistantMsg.contentBytes).toBe(Buffer.byteLength(expectedText, 'utf8'))
    expect(assistantMsg.contentChars).toBe(expectedText.length)

    // Mid-stream full message & section reads coalesce inline + chunks seamlessly without splitting surrogate pairs.
    expect(repo.message(assistantMsg.id, sessionId)?.content).toBe(expectedText)
    const section = repo.readAssistantSection({
      sessionId,
      runId,
      messageId: assistantMsg.id,
      section: 'full',
      offset: 4000,
      maxChars: 400,
    })
    // Offset 4000 is 'B' (1 UTF-16 unit) + emojis (2 units each), so boundary 4400 backs off to 4399 without splitting a surrogate pair.
    expect(section?.text).toBe(expectedText.slice(4000, 4399))

    // Mid-stream activity detail pagination coalesces inline + chunks accurately by code points.
    const reasoningRow = db.drizzle
      .select({
        id: agentRunActivities.id,
        detailRevision: agentRunActivities.detailRevision,
      })
      .from(agentRunActivities)
      .where(eq(agentRunActivities.runId, runId))
      .get()!
    const actPage = repo.readPage({
      scope: 'activity-body',
      sessionId,
      activityId: reasoningRow.id,
      detailRevision: reasoningRow.detailRevision,
      offset: 4000,
    })
    if (actPage.scope !== 'activity-body') throw new Error('expected activity-body')
    expect(actPage.text).toBe(
      Array.from(expectedReasoning)
        .slice(4000, 4000 + Array.from(actPage.text).length)
        .join(''),
    )
    expect(Array.from(actPage.text).length).toBeGreaterThan(200)

    // 3. Archived text.delta on an anchored >8 KiB chunked message clones full content + chunks without mutating anchored source.
    repo.saveCommentDraft({
      mode: 'create',
      sessionId,
      commentId: randomUUID(),
      expectedCommentsRevision: 1,
      body: 'Anchor chunked streaming body',
      anchor: {
        type: 'message',
        messageId: assistantMsg.id,
        contentHash: createHash('sha256').update(expectedText).digest('hex'),
        textBasis: 'markdown-visible-v2',
        startOffset: 0,
        endOffset: 10,
        quote: expectedText.slice(0, 10),
      },
    })
    repo.applyArchivedBatch(sessionId, runId, [
      {
        agentId: 'claude',
        type: 'text.delta',
        turnId: 'turn-1',
        outputId: 'out-1',
        text: ' ARCHIVED_TAIL',
      },
    ])
    const allAssistantRows = db.drizzle
      .select({ id: conversationMessages.id })
      .from(conversationMessages)
      .where(sql`run_id = ${runId} AND role = 'assistant'`)
      .orderBy(conversationMessages.sequence)
      .all()
    expect(allAssistantRows).toHaveLength(2)
    expect(repo.message(assistantMsg.id, sessionId)?.content).toBe(expectedText)
    expect(repo.message(allAssistantRows[1]!.id, sessionId)?.content).toBe(
      `${expectedText} ARCHIVED_TAIL`,
    )

    // 4. Side-chat cutoff + direct DELETE of a chunked streaming row preserves the ENTIRE logical body (inline + chunks) via BEFORE DELETE trigger.
    const cutoffTestMsgId = allAssistantRows[1]!.id
    const sideChat = repo.createSideChat({
      origin: 'btw',
      operationId: randomUUID(),
      parentSessionId: sessionId,
    })
    db.drizzle
      .delete(conversationMessages)
      .where(eq(conversationMessages.id, cutoffTestMsgId))
      .run()
    const preservedRevision = db.drizzle
      .select({ contentInline: conversationCutoffRevisions.contentInline })
      .from(conversationCutoffRevisions)
      .where(eq(conversationCutoffRevisions.preservedMessageId, cutoffTestMsgId))
      .get()
    expect(preservedRevision?.contentInline).toBe(`${expectedText} ARCHIVED_TAIL`)
    // Also verify readCutoffSource reads the visible chunked streaming message seamlessly across pages.
    let reconstructedCutoff = ''
    let cutoffOffset: number | undefined = 0
    while (cutoffOffset !== undefined) {
      const page = repo.readCutoffSource({
        cutoffId: sideChat.cutoffId,
        part: 'message',
        messageId: assistantMsg.id,
        offset: cutoffOffset,
      })
      reconstructedCutoff += page.text ?? ''
      cutoffOffset = page.nextOffset ?? undefined
    }
    expect(reconstructedCutoff).toBe(expectedText)

    // 5. Completing reasoning & message clears all chunk rows atomically and keeps exact full text.
    repo.applyEvent(sessionId, runId, {
      agentId: 'claude',
      type: 'reasoning.summary.completed',
      turnId: 'turn-1',
      activityId: 'r-1',
      text: expectedReasoning,
    })
    repo.applyEvent(sessionId, runId, {
      agentId: 'claude',
      type: 'text.completed',
      turnId: 'turn-1',
      outputId: 'out-1',
      text: expectedText,
    })
    expect(db.drizzle.select().from(conversationMessageChunks).all()).toHaveLength(0)
    expect(db.drizzle.select().from(agentRunActivityChunks).all()).toHaveLength(0)
    expect(repo.message(assistantMsg.id, sessionId)?.content).toBe(expectedText)

    repo.applyEvent(sessionId, runId, {
      agentId: 'claude',
      type: 'turn.completed',
      turnId: 'turn-1',
      outcome: 'completed',
    })
    expect(db.drizzle.select().from(conversationMessageChunks).all()).toHaveLength(0)
    expect(db.drizzle.select().from(agentRunActivityChunks).all()).toHaveLength(0)
    expect(repo.message(assistantMsg.id, sessionId)?.state).toBe('complete')
  })

  it('serves live >8 KiB and >32 KiB chunked streaming messages across all session-cited-paths readers without truncation', async () => {
    const { db, projectId, sessionId: session20k } = await openSeededSession()
    const session40k = randomUUID()
    db.sessionRepository.create(
      { id: session40k, projectId, title: 'W2.3 Session 40k', createdAt: now },
      defaultSettings,
    )
    const repo = db.conversationRepository

    const streamAssistant = (
      targetSessionId: string,
      prompt: string,
      turnId: string,
      outputId: string,
      parts: string[],
    ) => {
      const drafts = repo.readPage({ scope: 'drafts', sessionId: targetSessionId })
      if (drafts.scope !== 'drafts') throw new Error('expected drafts page')
      const runId = repo.beginRun({
        sessionId: targetSessionId,
        clientMessageId: randomUUID(),
        content: prompt,
        commentIds: [],
        expectedCommentsRevision: drafts.commentsRevision,
        agentId: 'claude',
        settingsRevision: 1,
        model: null,
        effort: null,
      }).run.id
      repo.applyEvent(targetSessionId, runId, {
        agentId: 'claude',
        type: 'session.started',
        nativeSessionId: `native-${turnId}`,
      })
      repo.applyEvent(targetSessionId, runId, { agentId: 'claude', type: 'turn.started', turnId })
      for (const text of parts) {
        repo.applyStreamBatch(targetSessionId, runId, [
          { agentId: 'claude', type: 'text.delta', turnId, outputId, text },
        ])
      }
      const msg = db.drizzle
        .select({ id: conversationMessages.id })
        .from(conversationMessages)
        .where(sql`run_id = ${runId} AND role = 'assistant'`)
        .get()!
      return { runId, messageId: msg.id, expected: parts.join('') }
    }

    // ~20 KiB streaming message with cited path past byte 12000 (inside chunks, not inline).
    const msg20k = streamAssistant(session20k, 'Cite 20k', 'turn-20k', 'out-20k', [
      'A'.repeat(6000),
      'B'.repeat(6500),
      ' see /abs/path/past-8k/file-a.ts and ',
      '🚀'.repeat(1500),
      ' END_20K',
    ])
    // ~40 KiB streaming message with cited paths in head, middle (~20 KiB), and tail (>36 KiB).
    const msg40k = streamAssistant(session40k, 'Cite 40k', 'turn-40k', 'out-40k', [
      'Head /abs/path/head-area.ts ',
      'C'.repeat(10000),
      'D'.repeat(10000),
      ' Middle /abs/path/middle-area.ts ',
      '🚀'.repeat(2000),
      'E'.repeat(10000),
      ' Tail /abs/path/past-32k/tail-file.ts END_40K',
    ])

    const bytes20k = Buffer.byteLength(msg20k.expected, 'utf8')
    const bytes40k = Buffer.byteLength(msg40k.expected, 'utf8')
    expect(bytes20k).toBeGreaterThan(16 * 1024)
    expect(bytes20k).toBeLessThan(32 * 1024)
    expect(bytes40k).toBeGreaterThan(36 * 1024)
    expect(db.drizzle.select().from(conversationMessageChunks).all().length).toBeGreaterThan(0)

    // 1. Snapshot & header page report full logical byteLength (not 8192 inline prefix).
    const snapshot20k = readSessionAssistantCitationSnapshot(db.drizzle, session20k)
    expect(snapshot20k.streamingRows.find((r) => r.id === msg20k.messageId)?.byteLength).toBe(
      bytes20k,
    )
    const snapshot40k = readSessionAssistantCitationSnapshot(db.drizzle, session40k)
    expect(snapshot40k.streamingRows.find((r) => r.id === msg40k.messageId)?.byteLength).toBe(
      bytes40k,
    )

    const headers20k = readSessionAssistantMessageHeaderPage(db.drizzle, session20k, undefined)
    expect(headers20k.find((h) => h.id === msg20k.messageId)?.byteLength).toBe(bytes20k)
    const headers40k = readSessionAssistantMessageHeaderPage(db.drizzle, session40k, undefined)
    expect(headers40k.find((h) => h.id === msg40k.messageId)?.byteLength).toBe(bytes40k)

    // 2. Batched heads returns complete coalesced 20 KiB row and excludes >32 KiB 40 KiB row.
    const batched = readSessionAssistantBatchedHeads(db.drizzle, [
      msg20k.messageId,
      msg40k.messageId,
    ])
    const batched20k = batched.get(msg20k.messageId)
    expect(batched20k).toEqual({
      id: msg20k.messageId,
      byteLength: bytes20k,
      text: msg20k.expected,
      complete: true,
    })
    expect(batched20k?.text).toContain('/abs/path/past-8k/file-a.ts')
    expect(batched.has(msg40k.messageId)).toBe(false)

    // 3. Full text read returns complete coalesced >32 KiB body.
    expect(readSessionAssistantFullMessageText(db.drizzle, msg40k.messageId)).toBe(msg40k.expected)

    // 4. Giant head/tail reads both pure-tail chunks and inline+chunk straddling tail windows cleanly.
    const headTail40k = readSessionAssistantGiantMessageHeadAndTail(
      db.drizzle,
      msg40k.messageId,
      4096,
    )
    expect(headTail40k.head).toContain('/abs/path/head-area.ts')
    expect(headTail40k.tail).toContain('/abs/path/past-32k/tail-file.ts')
    expect(headTail40k.tail.endsWith('END_40K')).toBe(true)

    const straddling20k = readSessionAssistantGiantMessageHeadAndTail(
      db.drizzle,
      msg20k.messageId,
      bytes20k - 4000,
    )
    expect(straddling20k.tail).toContain('/abs/path/past-8k/file-a.ts')
    expect(straddling20k.tail.endsWith('END_20K')).toBe(true)

    // 5. Giant slice reads middle chunk windows and EOF accurately.
    const middleOffset = Buffer.byteLength(
      msg40k.expected.slice(0, msg40k.expected.indexOf('/abs/path/middle-area.ts')),
      'utf8',
    )
    const middleSlice = readSessionAssistantGiantMessageSlice(
      db.drizzle,
      msg40k.messageId,
      middleOffset - 500,
      4096,
    )
    expect(middleSlice.text).toContain('/abs/path/middle-area.ts')
    expect(middleSlice.hitEof).toBe(false)
    const eofSlice = readSessionAssistantGiantMessageSlice(
      db.drizzle,
      msg40k.messageId,
      bytes40k + 100,
      4096,
    )
    expect(eofSlice).toEqual({ text: '', fetchedBytes: 0, hitEof: true })

    // 6. Citation slice scanner discovers cited paths past 8 KiB and past 32 KiB.
    let scanned20k = ''
    const scanResult20k = scanSessionAssistantCitationSlices(
      db.drizzle,
      session20k,
      { maxMessages: 10, maxBytes: 256 * 1024, sliceBytes: 8192, overlapBytes: 1024 },
      (slice) => {
        scanned20k += slice
        return 'continue'
      },
    )
    expect(scanResult20k.exhausted).toBe(true)
    expect(scanned20k).toContain('/abs/path/past-8k/file-a.ts')

    let scanned40k = ''
    const scanResult40k = scanSessionAssistantCitationSlices(
      db.drizzle,
      session40k,
      { maxMessages: 10, maxBytes: 256 * 1024, sliceBytes: 8192, overlapBytes: 1024 },
      (slice) => {
        scanned40k += slice
        return 'continue'
      },
    )
    expect(scanResult40k.exhausted).toBe(true)
    expect(scanned40k).toContain('/abs/path/head-area.ts')
    expect(scanned40k).toContain('/abs/path/middle-area.ts')
    expect(scanned40k).toContain('/abs/path/past-32k/tail-file.ts')
  })

  it('serves live >8 KiB, >64 KiB, and >8 KiB leading-whitespace streaming messages in session control and parent incremental reads', async () => {
    const startStreamingInFreshSession = async (
      prompt: string,
      turnId: string,
      outputId: string,
      chunks: string[],
    ) => {
      const { db, sessionId } = await openSeededSession()
      const repo = db.conversationRepository
      const seedRun = repo.beginRun({
        sessionId,
        clientMessageId: randomUUID(),
        content: 'Seed turn',
        commentIds: [],
        expectedCommentsRevision: 0,
        agentId: 'claude',
        settingsRevision: 1,
        model: null,
        effort: null,
      }).run
      repo.applyEvent(sessionId, seedRun.id, {
        agentId: 'claude',
        type: 'text.completed',
        turnId: 'seed-turn',
        outputId: 'seed-out',
        text: 'Seed answer',
      })
      repo.applyEvent(sessionId, seedRun.id, {
        agentId: 'claude',
        type: 'turn.completed',
        turnId: 'seed-turn',
        outcome: 'completed',
      })
      const sideChat = repo.createSideChat({
        origin: 'btw',
        operationId: randomUUID(),
        parentSessionId: sessionId,
      })

      const drafts = repo.readPage({ scope: 'drafts', sessionId })
      if (drafts.scope !== 'drafts') throw new Error('expected drafts page')
      const run = repo.beginRun({
        sessionId,
        clientMessageId: randomUUID(),
        content: prompt,
        commentIds: [],
        expectedCommentsRevision: drafts.commentsRevision,
        agentId: 'claude',
        settingsRevision: 1,
        model: null,
        effort: null,
      }).run
      repo.applyEvent(sessionId, run.id, { agentId: 'claude', type: 'turn.started', turnId })
      for (const text of chunks) {
        repo.applyStreamBatch(sessionId, run.id, [
          { agentId: 'claude', type: 'text.delta', turnId, outputId, text },
        ])
      }
      const msg = db.drizzle
        .select({ id: conversationMessages.id, sequence: conversationMessages.sequence })
        .from(conversationMessages)
        .where(sql`run_id = ${run.id} AND role = 'assistant'`)
        .get()!
      return { db, sessionId, sideChat, run, msg, expected: chunks.join('') }
    }

    // 1. ~20 KiB streaming message: returned in full with truncated: false.
    {
      const stream20k = await startStreamingInFreshSession('Stream 20k', 'turn-c20', 'out-c20', [
        'X'.repeat(10000),
        'Y'.repeat(9500),
        ' MARKER_20K_END',
      ])
      const read20k = querySessionControlRead(stream20k.db.drizzle, {
        sessionId: stream20k.sessionId,
        limit: 1,
        includePlan: false,
      })
      expect(read20k?.messages).toHaveLength(1)
      expect(read20k?.messages[0]?.content).toBe(stream20k.expected)
      expect(read20k?.messages[0]?.truncated).toBe(false)

      const parent20k = queryParentSessionIncrementalRead(stream20k.db.drizzle, {
        sideChatSessionId: stream20k.sideChat.sideChat.id,
        afterSequence: stream20k.msg.sequence - 1,
        limit: 1,
        includePlan: false,
      })
      const parentMsg20k = parent20k?.messages.find((m) => m.messageId === stream20k.msg.id)
      expect(parentMsg20k?.content).toBe(stream20k.expected)
      expect(parentMsg20k?.truncated).toBe(false)
    }

    // 2. ~80 KiB streaming message: returns >8 KiB (including marker past byte 12000) and reports truncated: true.
    {
      const stream80k = await startStreamingInFreshSession('Stream 80k', 'turn-c80', 'out-c80', [
        'H'.repeat(12000),
        ' MARKER_PAST_8K ',
        'M'.repeat(60000),
        ' MARKER_PAST_70K',
      ])
      const read80k = querySessionControlRead(stream80k.db.drizzle, {
        sessionId: stream80k.sessionId,
        limit: 1,
        includePlan: false,
      })
      expect(read80k?.messages).toHaveLength(1)
      expect(read80k?.messages[0]?.content.length).toBeGreaterThan(20000)
      expect(read80k?.messages[0]?.content).toContain('MARKER_PAST_8K')
      expect(read80k?.messages[0]?.truncated).toBe(true)
      expect(read80k?.truncated).toBe(true)

      const parent80k = queryParentSessionIncrementalRead(stream80k.db.drizzle, {
        sideChatSessionId: stream80k.sideChat.sideChat.id,
        afterSequence: stream80k.msg.sequence - 1,
        limit: 1,
        includePlan: false,
      })
      const parentMsg80k = parent80k?.messages.find((m) => m.messageId === stream80k.msg.id)
      expect(parentMsg80k?.content.length).toBeGreaterThan(20000)
      expect(parentMsg80k?.content).toContain('MARKER_PAST_8K')
      expect(parentMsg80k?.truncated).toBe(true)
      expect(parent80k?.truncated).toBe(true)
    }

    // 3. >8 KiB leading whitespace followed by text in chunks must NOT be misclassified as empty.
    {
      const streamWs = await startStreamingInFreshSession(
        'Stream leading ws',
        'turn-cws',
        'out-cws',
        [' '.repeat(9000), 'NON_EMPTY_AFTER_9K'],
      )
      const parentWs = queryParentSessionIncrementalRead(streamWs.db.drizzle, {
        sideChatSessionId: streamWs.sideChat.sideChat.id,
        afterSequence: streamWs.msg.sequence - 1,
        limit: 5,
        includePlan: false,
      })
      expect(parentWs?.latestVisibleSequence).toBeGreaterThanOrEqual(streamWs.msg.sequence)
      expect(parentWs?.newMessageCount).toBeGreaterThanOrEqual(1)
      const wsMsg = parentWs?.messages.find((m) => m.messageId === streamWs.msg.id)
      expect(wsMsg?.content).toContain('NON_EMPTY_AFTER_9K')
    }
  })

  it('materializes and clears streaming chunks on completeNativeRebuild abandonment and streaming-message replacement', async () => {
    // Sub-case 1: completeNativeRebuild(abandon: true) materializes oldRun message + activity chunks.
    {
      const { db, sessionId } = await openSeededSession()
      const repo = db.conversationRepository
      const run = repo.beginRun({
        sessionId,
        clientMessageId: randomUUID(),
        content: 'Start long run before rebuild abandonment',
        commentIds: [],
        expectedCommentsRevision: 0,
        agentId: 'claude',
        settingsRevision: 1,
        model: null,
        effort: null,
      }).run
      const oldNativeId = randomUUID()
      repo.applyEvent(sessionId, run.id, {
        agentId: 'claude',
        type: 'session.started',
        nativeSessionId: oldNativeId,
      })
      repo.applyEvent(sessionId, run.id, {
        agentId: 'claude',
        type: 'turn.started',
        turnId: 'turn-abandon',
      })
      const fullMsg = `${'M'.repeat(6000)}${'N'.repeat(6000)} END_ABANDON_MSG`
      const fullReasoning = `${'R'.repeat(6000)}${'S'.repeat(6000)} END_ABANDON_REASON`
      repo.applyStreamBatch(sessionId, run.id, [
        {
          agentId: 'claude',
          type: 'text.delta',
          turnId: 'turn-abandon',
          outputId: 'out-abandon',
          text: fullMsg.slice(0, 6000),
        },
        {
          agentId: 'claude',
          type: 'reasoning.summary.delta',
          turnId: 'turn-abandon',
          activityId: 'act-abandon',
          text: fullReasoning.slice(0, 6000),
        },
      ])
      repo.applyStreamBatch(sessionId, run.id, [
        {
          agentId: 'claude',
          type: 'text.delta',
          turnId: 'turn-abandon',
          outputId: 'out-abandon',
          text: fullMsg.slice(6000),
        },
        {
          agentId: 'claude',
          type: 'reasoning.summary.delta',
          turnId: 'turn-abandon',
          activityId: 'act-abandon',
          text: fullReasoning.slice(6000),
        },
      ])
      expect(db.drizzle.select().from(conversationMessageChunks).all().length).toBeGreaterThan(0)
      expect(db.drizzle.select().from(agentRunActivityChunks).all().length).toBeGreaterThan(0)

      const opId = randomUUID()
      const execId = randomUUID()
      const nextNativeId = randomUUID()
      repo.beginNativeRebuild({
        id: opId,
        sessionId,
        agentId: 'claude',
        expectedGeneration: 1,
        abandon: true,
        expectedRunId: run.id,
      })
      const sourceRevisions = new Map<string, number>()
      const chunks = []
      for await (const chunk of repo.nativeContextRebuildSource(
        sessionId,
        new AbortController().signal,
        opId,
        sourceRevisions,
      )) {
        chunks.push(chunk)
      }
      repo.freezeNativeRebuildSource(opId, chunks, sourceRevisions)
      repo.markNativeRebuildDispatched(opId, execId)
      repo.recordNativeRebuildIdentity(opId, nextNativeId)
      repo.completeNativeRebuild(opId, nextNativeId)

      expect(repo.findRun(run.id)?.controlDisposition).toBe('abandoned')
      expect(db.drizzle.select().from(conversationMessageChunks).all()).toHaveLength(0)
      expect(db.drizzle.select().from(agentRunActivityChunks).all()).toHaveLength(0)
      const inlineMsg = db.drizzle
        .select({ content: conversationMessages.content })
        .from(conversationMessages)
        .where(sql`run_id = ${run.id} AND role = 'assistant'`)
        .get()
      const inlineAct = db.drizzle
        .select({ detail: agentRunActivities.detail })
        .from(agentRunActivities)
        .where(eq(agentRunActivities.runId, run.id))
        .get()
      expect(inlineMsg?.content).toBe(fullMsg)
      expect(inlineAct?.detail).toBe(fullReasoning)
    }

    // Sub-case 2: within-run replacesRecoveredSource hides a >8 KiB streaming message and materializes its chunks.
    {
      const { db, sessionId } = await openSeededSession()
      const repo = db.conversationRepository
      const run = repo.beginRun({
        sessionId,
        clientMessageId: randomUUID(),
        content: 'Within-run replacement',
        commentIds: [],
        expectedCommentsRevision: 0,
        agentId: 'claude',
        settingsRevision: 1,
        model: null,
        effort: null,
      }).run
      const streamedA = `${'P'.repeat(6000)}${'Q'.repeat(6000)} STREAM_A_END`
      repo.applyEvent(sessionId, run.id, {
        agentId: 'claude',
        type: 'session.started',
        nativeSessionId: 'native-r',
      })
      repo.applyEvent(sessionId, run.id, {
        agentId: 'claude',
        type: 'turn.started',
        turnId: 'turn-r',
      })
      repo.applyStreamBatch(sessionId, run.id, [
        {
          agentId: 'claude',
          type: 'text.delta',
          turnId: 'turn-r',
          outputId: 'out-a',
          text: streamedA.slice(0, 6000),
        },
      ])
      repo.applyStreamBatch(sessionId, run.id, [
        {
          agentId: 'claude',
          type: 'text.delta',
          turnId: 'turn-r',
          outputId: 'out-a',
          text: streamedA.slice(6000),
        },
      ])
      const firstMsgId = db.drizzle
        .select({ id: conversationMessages.id })
        .from(conversationMessages)
        .where(sql`run_id = ${run.id} AND role = 'assistant'`)
        .get()!.id
      expect(db.drizzle.select().from(conversationMessageChunks).all().length).toBeGreaterThan(0)

      // Record authoritative native readback -> replacesRecoveredSource hides firstMsgId and materializes its chunks.
      repo.recordNativeOutput(run.id, {
        outputId: 'out-b',
        completeness: 'complete',
        text: 'Replacement complete answer',
      })

      expect(db.drizzle.select().from(conversationMessageChunks).all()).toHaveLength(0)
      const hiddenFirst = db.drizzle
        .select({
          isVisible: conversationMessages.isVisible,
          state: conversationMessages.state,
          content: conversationMessages.content,
        })
        .from(conversationMessages)
        .where(eq(conversationMessages.id, firstMsgId))
        .get()
      expect(hiddenFirst).toEqual({
        isVisible: false,
        state: 'incomplete',
        content: streamedA,
      })
    }

    // Sub-case 3: cross-run turn.completed replacement hides a prior run's >8 KiB streaming message and materializes its chunks.
    {
      const { db, sessionId } = await openSeededSession()
      const repo = db.conversationRepository
      const oldRun = repo.beginRun({
        sessionId,
        clientMessageId: randomUUID(),
        content: 'Cross-run streaming replacement',
        commentIds: [],
        expectedCommentsRevision: 0,
        agentId: 'claude',
        settingsRevision: 1,
        model: null,
        effort: null,
      }).run
      const oldStreamed = `${'U'.repeat(6000)}${'V'.repeat(6000)} OLD_STREAM_END`
      repo.applyStreamBatch(sessionId, oldRun.id, [
        {
          agentId: 'claude',
          type: 'text.delta',
          turnId: 'turn-old',
          outputId: 'out-old',
          text: oldStreamed.slice(0, 6000),
        },
      ])
      repo.applyStreamBatch(sessionId, oldRun.id, [
        {
          agentId: 'claude',
          type: 'text.delta',
          turnId: 'turn-old',
          outputId: 'out-old',
          text: oldStreamed.slice(6000),
        },
      ])
      const oldMsgId = db.drizzle
        .select({ id: conversationMessages.id })
        .from(conversationMessages)
        .where(sql`run_id = ${oldRun.id} AND role = 'assistant'`)
        .get()!.id
      expect(db.drizzle.select().from(conversationMessageChunks).all().length).toBeGreaterThan(0)

      // Mark oldRun recovering (simulating an interrupted/abandoned prior run whose streaming message
      // still has chunks), then spawn a superseding run replying to the same user message.
      db.drizzle
        .update(agentRuns)
        .set({ status: 'recovering' })
        .where(eq(agentRuns.id, oldRun.id))
        .run()
      const retry = seedHistoricalAnswerAttempt(db, oldRun.id)
      repo.applyEvent(sessionId, retry.run.id, {
        agentId: 'claude',
        type: 'text.completed',
        turnId: 'turn-new',
        outputId: 'out-new',
        text: 'Superseding completed answer',
      })
      repo.applyEvent(sessionId, retry.run.id, {
        agentId: 'claude',
        type: 'turn.completed',
        turnId: 'turn-new',
        outcome: 'completed',
      })

      expect(db.drizzle.select().from(conversationMessageChunks).all()).toHaveLength(0)
      const hiddenOld = db.drizzle
        .select({
          isVisible: conversationMessages.isVisible,
          state: conversationMessages.state,
          content: conversationMessages.content,
        })
        .from(conversationMessages)
        .where(eq(conversationMessages.id, oldMsgId))
        .get()
      expect(hiddenOld).toEqual({
        isVisible: false,
        state: 'incomplete',
        content: oldStreamed,
      })
    }
  })

  it('Shard A3/A4/A6/A7: rejects missing FTS5 shadow tables, truncated baseline SQL / missing seed, preserves embedded NUL in readActivityBody across materialization, and enforces zstd content checksum', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pact-shard-a-verify-'))
    directories.push(dir)

    // 1. A3: Missing search_fts_docsize shadow table must fail closed at PactDatabase.open.
    const ftsDbPath = join(dir, 'missing-fts.sqlite')
    const ftsDb = await PactDatabase.open({ filePath: ftsDbPath, migrationsFolder })
    ftsDb.close()
    const rawFts = new Database(ftsDbPath)
    rawFts.unsafeMode(true)
    rawFts.pragma('writable_schema = ON')
    rawFts.exec("DELETE FROM sqlite_schema WHERE type = 'table' AND name = 'search_fts_docsize'")
    rawFts.pragma('writable_schema = RESET')
    rawFts.close()
    await expect(
      PactDatabase.open({ filePath: ftsDbPath, migrationsFolder }),
    ).rejects.toMatchObject({ code: 'DATABASE_INCOMPATIBLE' })

    // 2. A4: Truncated baseline SQL missing trailing session_catalog_revisions seed fails closed.
    const badMigDir = join(dir, 'bad-drizzle')
    await cp(migrationsFolder, badMigDir, { recursive: true })
    const origSql = await readFile(join(badMigDir, '0000_initial.sql'), 'utf8')
    const truncatedSql = origSql.replace(
      /--> statement-breakpoint\s*INSERT INTO session_catalog_revisions[\s\S]*$/u,
      '',
    )
    expect(truncatedSql.length).toBeLessThan(origSql.length)
    await writeFile(join(badMigDir, '0000_initial.sql'), truncatedSql, 'utf8')
    await expect(
      PactDatabase.open({ filePath: join(dir, 'truncated.sqlite'), migrationsFolder: badMigDir }),
    ).rejects.toMatchObject({ code: 'DATABASE_STORAGE_FAILED' })

    // Missing singleton seed row on an existing DB also fails closed.
    const noSeedPath = join(dir, 'missing-seed.sqlite')
    const seededDb = await PactDatabase.open({ filePath: noSeedPath, migrationsFolder })
    seededDb.close()
    const rawSeed = new Database(noSeedPath)
    rawSeed.exec('DELETE FROM session_catalog_revisions')
    rawSeed.close()
    await expect(
      PactDatabase.open({ filePath: noSeedPath, migrationsFolder }),
    ).rejects.toMatchObject({ code: 'DATABASE_INCOMPATIBLE' })

    // 3. A6: Embedded NUL + astral emojis in >10 KiB reasoning stay identical before & after materializeRun.
    const { db, sessionId } = await openSeededSession()
    const repo = db.conversationRepository
    const runId = repo.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Test NUL activity pagination',
      commentIds: [],
      expectedCommentsRevision: 0,
      agentId: 'claude',
      settingsRevision: 1,
      model: null,
      effort: null,
    }).run.id
    const partA = `${'A'.repeat(5000)}🚀\0MIDDLE`
    const partB = `🧪\0${'Z'.repeat(5000)}END`
    const expectedReasoning = partA + partB
    repo.applyStreamBatch(sessionId, runId, [
      {
        agentId: 'claude',
        type: 'reasoning.summary.delta',
        turnId: 't-nul',
        activityId: 'act-nul',
        text: partA,
      },
    ])
    repo.applyStreamBatch(sessionId, runId, [
      {
        agentId: 'claude',
        type: 'reasoning.summary.delta',
        turnId: 't-nul',
        activityId: 'act-nul',
        text: partB,
      },
    ])
    const actRow = db.drizzle
      .select({ id: agentRunActivities.id, detailRevision: agentRunActivities.detailRevision })
      .from(agentRunActivities)
      .where(eq(agentRunActivities.runId, runId))
      .get()!
    const readAllPages = (detailRevision: number): string => {
      let out = ''
      let offset: number | undefined = 0
      while (offset !== undefined) {
        const page = repo.readPage({
          scope: 'activity-body',
          sessionId,
          activityId: actRow.id,
          offset,
          detailRevision,
        })
        if (page.scope !== 'activity-body') throw new Error('expected activity-body')
        out += page.text
        offset = page.nextOffset
      }
      return out
    }
    expect(readAllPages(actRow.detailRevision)).toBe(expectedReasoning)
    repo.applyEvent(sessionId, runId, {
      agentId: 'claude',
      type: 'turn.completed',
      turnId: 't-nul',
      outcome: 'completed',
    })
    expect(db.drizzle.select().from(agentRunActivityChunks).all()).toHaveLength(0)
    const afterAct = db.drizzle
      .select({ detailRevision: agentRunActivities.detailRevision })
      .from(agentRunActivities)
      .where(eq(agentRunActivities.id, actRow.id))
      .get()!
    expect(readAllPages(afterAct.detailRevision)).toBe(expectedReasoning)

    // 4. A7: zstd content checksum rejects checksum-less frames and trailing checksum corruption.
    const tree: CollaborationMarkdownNode = {
      type: 'root',
      children: [
        { type: 'element', tagName: 'p', children: [{ type: 'text', value: 'verified payload' }] },
      ],
    }
    const encoded = encodeMarkdownTree(tree)
    expect(decodeMarkdownTree(encoded)).toEqual(tree)
    const corruptedChecksum = Buffer.from(encoded)
    corruptedChecksum[corruptedChecksum.length - 1] = (corruptedChecksum.at(-1) ?? 0) ^ 0x01
    expect(() => decodeMarkdownTree(corruptedChecksum)).toThrow(/checksum|corrupted|invalid/iu)
    const withoutChecksum = zstdCompressSync(Buffer.from(JSON.stringify(tree)), {
      params: {
        [zlibConstants.ZSTD_c_compressionLevel]: 3,
        [zlibConstants.ZSTD_c_checksumFlag]: 0,
      },
    })
    expect(() => decodeMarkdownTree(withoutChecksum)).toThrow(/zstd Markdown projection frame/u)
  })
})
