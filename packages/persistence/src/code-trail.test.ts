import { eq, sql } from 'drizzle-orm'
import { createHash, randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  CODE_TRAIL_MAX_STEPS,
  CODE_TRAIL_MAX_THREADS,
  CODE_TRAIL_READ_MAX_BYTES,
  CODE_TRAIL_REPLY_EXCERPT_MAX_CHARS,
  CODE_TRAIL_SUMMARY_MAX_BYTES,
  defaultBuiltInAdvisorRole,
  fileCommentAnchorSchema,
  projectCodeTrailSummary,
  type CodeTrail,
  type DefaultSessionSettings,
  type FileCommentAnchor,
} from '@pact/contracts'

import { freezeOutputAtSteer } from './conversation-output-snapshots.js'
import { PactDatabase } from './pact-database.js'
import { agentRuns, anchoredComments, conversationMessages } from './schema/index.js'

const migrationsFolder = resolve(import.meta.dirname, '../drizzle')
const createdAt = '2026-12-26T12:00:00.000Z'
const defaultSettings: DefaultSessionSettings = {
  lead: { agentId: 'codex', model: null, effort: null },
  roles: [defaultBuiltInAdvisorRole('claude')],
}
const openDatabases: PactDatabase[] = []

afterEach(() => {
  while (openDatabases.length > 0) {
    openDatabases.pop()?.close()
  }
})

function sha256(text: string): string {
  return createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex')
}

function makeTrail(overrides?: Partial<CodeTrail>): CodeTrail {
  const stepId1 = randomUUID()
  const stepId2 = randomUUID()
  return {
    trailId: randomUUID(),
    segmentOrdinal: 0,
    title: 'WebSocket Reconnect & Replay Trail',
    mode: 'explore',
    scope: 'files',
    createdAt,
    steps: [
      {
        stepId: stepId1,
        title: 'Stage outbound frame',
        body: 'Assign monotonic seq before touching the socket.',
        filePath: 'src/transport/ws-client.ts',
        viewMode: 'file',
        startLine: 11,
        endLine: 18,
        contentHash: sha256('ws-client-v1'),
      },
      {
        stepId: stepId2,
        title: 'Single-flight token refresh',
        body: 'Share one inFlightRefresh promise across concurrent callers.',
        filePath: 'src/auth/token-guard.ts',
        viewMode: 'file',
        startLine: 4,
        endLine: 20,
        contentHash: sha256('token-guard-v1'),
      },
    ],
    ...overrides,
  }
}

async function createFixture() {
  const db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
  openDatabases.push(db)
  const projectId = randomUUID()
  const sessionId = randomUUID()
  db.projectCatalogRepository.add({
    id: projectId,
    name: 'Trail Project',
    directoryPath: '/tmp/trail-project',
    kind: 'git',
    createdAt,
  })
  db.sessionRepository.create(
    { id: sessionId, projectId, title: 'Trail Session', createdAt },
    defaultSettings,
  )
  const started = db.conversationRepository.beginRun({
    sessionId,
    clientMessageId: randomUUID(),
    content: 'Walk me through WebSocket reconnect.',
    expectedCommentsRevision: 0,
    commentIds: [],
    agentId: 'codex',
    settingsRevision: 1,
    model: null,
    effort: null,
  })
  return { db, projectId, sessionId, run: started.run, userMessageId: started.run.userMessageId }
}

describe('Code Trail persistence (R01, R02, R06, R07, R11)', () => {
  it('R06: enforces UTF-8 <= 2560 bytes on projectCodeTrailSummary even for 12 steps with long CJK titles and paths', () => {
    const steps = Array.from({ length: CODE_TRAIL_MAX_STEPS }, (_, idx) => ({
      stepId: randomUUID(),
      title: `第${idx + 1}步：非常长的中文架构说明标题用于验证字节预算边界与截断行为必须严格受控`,
      body: '详细讲解正文内容，不应出现在公共摘要中。'.repeat(20),
      filePath: `packages/deeply/nested/workspace/module-${idx}/sub-directory/very-long-component-name-number-${idx}.tsx`,
      viewMode: 'diff' as const,
      startLine: idx * 10 + 1,
      endLine: idx * 10 + 15,
      contentHash: sha256(`step-${idx}`),
    }))
    const trail = makeTrail({
      title: '超长中文全链路架构寻迹标题测试验证摘要总大小绝不超过两千五百六十字节预算',
      mode: 'changes',
      scope: 'session',
      steps,
    })

    const summary = projectCodeTrailSummary(trail)
    const serializedBytes = Buffer.byteLength(JSON.stringify(summary), 'utf8')
    expect(serializedBytes).toBeLessThanOrEqual(CODE_TRAIL_SUMMARY_MAX_BYTES)
    expect(summary.steps).toHaveLength(CODE_TRAIL_MAX_STEPS)
    expect(summary.steps.map((s) => s.stepId)).toEqual(steps.map((s) => s.stepId))
  })

  it('R02: atomically publishes at most one Code Trail per Run and rejects duplicate publish without overwriting', async () => {
    const { db, sessionId, run } = await createFixture()
    const first = makeTrail()
    const second = makeTrail({ title: 'Attempted overwrite' })

    const res1 = db.conversationRepository.recordRunCodeTrail({
      sessionId,
      runId: run.id,
      trail: first,
    })
    expect(res1.ok).toBe(true)
    if (!res1.ok) throw new Error('expected first publish to succeed')
    expect(res1.trail.trailId).toBe(first.trailId)
    expect(res1.trail.segmentOrdinal).toBe(0)

    const res2 = db.conversationRepository.recordRunCodeTrail({
      sessionId,
      runId: run.id,
      trail: second,
    })
    expect(res2).toEqual({ ok: false, reason: 'already_published' })

    // Verify projected AgentRun.codeTrail still reflects the first trail.
    const snapshot = db.conversationRepository.read(sessionId)
    const projectedRun = snapshot.runs.find((r) => r.id === run.id)
    expect(projectedRun?.codeTrail?.trailId).toBe(first.trailId)
    expect(db.conversationRepository.hasSessionCodeTrail(sessionId, first.trailId)).toBe(true)
    expect(
      db.conversationRepository.hasSessionCodeTrail(
        sessionId,
        first.trailId,
        first.steps[0]!.stepId,
      ),
    ).toBe(true)
    expect(
      db.conversationRepository.hasSessionCodeTrail(sessionId, first.trailId, randomUUID()),
    ).toBe(false)
    expect(db.conversationRepository.hasSessionCodeTrail(sessionId, second.trailId)).toBe(false)
  })

  it('R01: freezes segmentOrdinal on M1 when visible body exists at steer, and advances segmentOrdinal when steered before visible body', async () => {
    // Case A: visible body exists -> trail stays pinned to segmentOrdinal 0
    const fixA = await createFixture()
    const trailA = makeTrail()
    fixA.db.conversationRepository.applyEvent(fixA.sessionId, fixA.run.id, {
      agentId: 'codex',
      type: 'text.completed',
      turnId: 't1',
      outputId: 'o1',
      text: 'Here is the walkthrough summary for M1.',
    })
    const pubA = fixA.db.conversationRepository.recordRunCodeTrail({
      sessionId: fixA.sessionId,
      runId: fixA.run.id,
      trail: trailA,
    })
    expect(pubA.ok).toBe(true)
    const steerMsgA = randomUUID()
    fixA.db.drizzle
      .insert(conversationMessages)
      .values({
        id: steerMsgA,
        sessionId: fixA.sessionId,
        role: 'user',
        runId: fixA.run.id,
        content: 'Steer follow-up after M1',
        state: 'complete',
        sequence: 99,
        isVisible: true,
        createdAt,
        updatedAt: createdAt,
      })
      .run()
    freezeOutputAtSteer(fixA.db.drizzle, fixA.run, steerMsgA, createdAt)
    const readA = fixA.db.conversationRepository.readCodeTrail({
      sessionId: fixA.sessionId,
      runId: fixA.run.id,
      trailId: trailA.trailId,
    })
    expect(readA?.trail.segmentOrdinal).toBe(0)

    // Case B: NO visible assistant body yet -> trail advances to segmentOrdinal 1 on steer
    const fixB = await createFixture()
    const trailB = makeTrail()
    const pubB = fixB.db.conversationRepository.recordRunCodeTrail({
      sessionId: fixB.sessionId,
      runId: fixB.run.id,
      trail: trailB,
    })
    expect(pubB.ok).toBe(true)
    const steerMsgB = randomUUID()
    fixB.db.drizzle
      .insert(conversationMessages)
      .values({
        id: steerMsgB,
        sessionId: fixB.sessionId,
        role: 'user',
        runId: fixB.run.id,
        content: 'Steer before any visible text',
        state: 'complete',
        sequence: 99,
        isVisible: true,
        createdAt,
        updatedAt: createdAt,
      })
      .run()
    freezeOutputAtSteer(fixB.db.drizzle, fixB.run, steerMsgB, createdAt)
    const readB = fixB.db.conversationRepository.readCodeTrail({
      sessionId: fixB.sessionId,
      runId: fixB.run.id,
      trailId: trailB.trailId,
    })
    expect(readB?.trail.segmentOrdinal).toBe(1)
  })

  it('R07: joins sent trail comments with exact (run_id, reply_to_message_id) assistant replies across steers, enforces latest-64 + hasOlder, and uses partial index', async () => {
    const { db, sessionId, run } = await createFixture()
    const trail = makeTrail()
    const pub = db.conversationRepository.recordRunCodeTrail({
      sessionId,
      runId: run.id,
      trail,
    })
    expect(pub.ok).toBe(true)

    const followUpRunId = randomUUID()
    const u1 = randomUUID()
    const u2 = randomUUID()
    const u3 = randomUUID()
    const m1 = randomUUID()
    const m2 = randomUUID()

    db.drizzle
      .insert(agentRuns)
      .values({
        id: followUpRunId,
        sessionId,
        userMessageId: u1,
        agentId: 'codex',
        roleId: 'lead',
        contextMode: 'incremental_handoff',
        status: 'completed',
        attemptCount: 1,
        settingsRevision: 1,
        createdAt,
        updatedAt: createdAt,
      })
      .run()

    // Insert U1 -> M1, U2 -> M2, U3 (no assistant reply yet / consecutive steer without independent body)
    db.drizzle
      .insert(conversationMessages)
      .values([
        {
          id: u1,
          sessionId,
          role: 'user',
          runId: followUpRunId,
          content: 'Batch 1 questions',
          state: 'complete',
          sequence: 20,
          isVisible: true,
          createdAt,
          updatedAt: createdAt,
        },
        {
          id: m1,
          sessionId,
          role: 'assistant',
          runId: followUpRunId,
          replyToMessageId: u1,
          content: 'Exact reply for U1 batch.',
          state: 'complete',
          sequence: 21,
          isVisible: true,
          createdAt,
          updatedAt: createdAt,
        },
        {
          id: u2,
          sessionId,
          role: 'user',
          runId: followUpRunId,
          content: 'Steer question U2',
          state: 'complete',
          sequence: 22,
          isVisible: true,
          createdAt,
          updatedAt: createdAt,
        },
        {
          id: m2,
          sessionId,
          role: 'assistant',
          runId: followUpRunId,
          replyToMessageId: u2,
          content: 'A'.repeat(CODE_TRAIL_REPLY_EXCERPT_MAX_CHARS + 200),
          state: 'complete',
          sequence: 23,
          isVisible: true,
          createdAt,
          updatedAt: createdAt,
        },
        {
          id: u3,
          sessionId,
          role: 'user',
          runId: followUpRunId,
          content: 'Steer question U3 without reply',
          state: 'complete',
          sequence: 24,
          isVisible: true,
          createdAt,
          updatedAt: createdAt,
        },
      ])
      .run()

    const makeAnchor = (stepId?: string): FileCommentAnchor => ({
      type: 'file',
      path: trail.steps[0]!.filePath,
      contentHash: trail.steps[0]!.contentHash,
      startLine: 11,
      startColumn: 1,
      endLine: 18,
      endColumn: 2,
      quote: 'send(payload)',
      trail: { trailId: trail.trailId, ...(stepId ? { stepId } : {}) },
    })

    // Insert 66 sent comments: positions 1..64 on U1, 65 on U2, 66 on U3
    const rows: Array<typeof anchoredComments.$inferInsert> = Array.from(
      { length: 66 },
      (_, idx) => ({
        id: randomUUID(),
        sessionId,
        body: `Question #${idx + 1}`,
        anchorJson: JSON.stringify(makeAnchor(idx % 2 === 0 ? trail.steps[0]!.stepId : undefined)),
        createdAt,
        updatedAt: createdAt,
        sentWithMessageId: idx === 65 ? u3 : idx === 64 ? u2 : u1,
        position: idx + 1,
      }),
    )
    // Also add 1 UNSENT draft comment which MUST NOT appear in historical threads!
    rows.push({
      id: randomUUID(),
      sessionId,
      body: 'Unsent draft question',
      anchorJson: JSON.stringify(makeAnchor(trail.steps[0]!.stepId)),
      createdAt,
      updatedAt: createdAt,
      sentWithMessageId: null,
      position: 67,
    })
    db.drizzle.insert(anchoredComments).values(rows).run()

    const result = db.conversationRepository.readCodeTrail({
      sessionId,
      runId: run.id,
      trailId: trail.trailId,
    })
    expect(result).toBeDefined()
    expect(result!.hasOlder).toBe(true)
    expect(result!.threads.length).toBeLessThanOrEqual(CODE_TRAIL_MAX_THREADS)
    expect(Buffer.byteLength(JSON.stringify(result), 'utf8')).toBeLessThan(
      CODE_TRAIL_READ_MAX_BYTES,
    )
    // Latest items are preserved in ascending position order; unsent draft excluded
    expect(result!.threads.some((item) => item.questionBody === 'Unsent draft question')).toBe(
      false,
    )
    const lastThread = result!.threads.at(-1)!
    const secondLastThread = result!.threads.at(-2)!
    const earlierU1Thread = result!.threads.find((item) => item.sentWithMessageId === u1)!

    expect(earlierU1Thread.assistantMessageId).toBe(m1)
    expect(earlierU1Thread.assistantReplyExcerpt).toBe('Exact reply for U1 batch.')

    expect(secondLastThread.questionBody).toBe('Question #65')
    expect(secondLastThread.assistantMessageId).toBe(m2)
    expect(secondLastThread.assistantReplyExcerpt!.length).toBeLessThanOrEqual(
      CODE_TRAIL_REPLY_EXCERPT_MAX_CHARS,
    )

    // U3 has NO assistant reply — MUST NOT borrow M2!
    expect(lastThread.questionBody).toBe('Question #66')
    expect(lastThread.assistantMessageId).toBeUndefined()
    expect(lastThread.assistantReplyExcerpt).toBeUndefined()

    // Verify SQLite query planner uses anchored_comments_code_trail_idx partial expression index.
    const planRows = db.drizzle.all<{ detail: string }>(sql`
      EXPLAIN QUERY PLAN
      SELECT c.id
      FROM anchored_comments c
      WHERE c.session_id = ${sessionId}
        AND c.sent_with_message_id IS NOT NULL
        AND json_extract(c.anchor_json, '$.trail.trailId') IS NOT NULL
        AND json_extract(c.anchor_json, '$.trail.trailId') = ${trail.trailId}
      ORDER BY c.position DESC
      LIMIT 65
    `)
    const planText = planRows.map((row) => row.detail).join('\n')
    expect(planText).toContain('anchored_comments_code_trail_idx')
  })

  it('R11: preserves FileCommentAnchor.trail across hunk reject re-anchoring in transaction', async () => {
    const { db, sessionId, run } = await createFixture()
    const trail = makeTrail()
    db.conversationRepository.recordRunCodeTrail({ sessionId, runId: run.id, trail })

    const oldContent = ['line1', 'line2', 'line3', 'line4', 'line5', 'line6'].join('\n')
    const newContent = ['line1', 'line4', 'line5', 'line6'].join('\n')
    const oldHash = sha256(oldContent)
    const newHash = sha256(newContent)
    const commentId = randomUUID()
    const anchor: FileCommentAnchor = {
      type: 'file',
      path: 'src/transport/ws-client.ts',
      contentHash: oldHash,
      startLine: 5,
      startColumn: 1,
      endLine: 5,
      endColumn: 6,
      quote: 'line5',
      trail: { trailId: trail.trailId, stepId: trail.steps[0]!.stepId },
    }
    db.drizzle
      .insert(anchoredComments)
      .values({
        id: commentId,
        sessionId,
        body: 'Keep trail anchor on re-anchor',
        anchorJson: JSON.stringify(anchor),
        createdAt,
        updatedAt: createdAt,
        sentWithMessageId: null,
        position: 1,
      })
      .run()

    const outcome = db.drizzle.transaction((tx) =>
      db.conversationRepository.applyHunkRejectPostCommitInTx(tx, {
        sessionId,
        scopeKey: `baseline:${randomUUID()}`,
        filePath: 'src/transport/ws-client.ts',
        hunkKey: 'hunk-1',
        origLineCount: 0,
        modStartLine: 2,
        modLineCount: 2,
        wholeFile: false,
        preRejectLiveSha256: oldHash,
        expectedCommentsRevision: 0,
        newLiveContent: newContent,
        newLiveSha256: newHash,
        discardCommentIds: [],
        now: createdAt,
      }),
    )

    expect(outcome.reanchoredCommentCount).toBe(1)
    const updatedRow = db.drizzle
      .select()
      .from(anchoredComments)
      .where(eq(anchoredComments.id, commentId))
      .get()
    const parsedAnchor = fileCommentAnchorSchema.parse(JSON.parse(updatedRow!.anchorJson))
    expect(parsedAnchor.startLine).toBe(3)
    expect(parsedAnchor.endLine).toBe(3)
    expect(parsedAnchor.contentHash).toBe(newHash)
    expect(parsedAnchor.trail).toEqual({
      trailId: trail.trailId,
      stepId: trail.steps[0]!.stepId,
    })

    // Astra Finding 10: verify findTrail / hasSessionCodeTrail uses agent_runs_code_trail_idx
    const planRows = db.drizzle.all<{ detail: string }>(
      sql`EXPLAIN QUERY PLAN SELECT code_trail_json FROM agent_runs WHERE session_id = ${sessionId} AND code_trail_json IS NOT NULL AND json_valid(code_trail_json) AND json_extract(code_trail_json, '$.trailId') = ${trail.trailId} LIMIT 1`,
    )
    expect(planRows.some((row) => row.detail.includes('agent_runs_code_trail_idx'))).toBe(true)

    // Astra Advisory 1: verify CodeTrailSummary preserves accurate fileCount before path truncation
    const summary = projectCodeTrailSummary(trail)
    expect(summary.fileCount).toBe(2)
  })

  it('R02/R04: resolveSessionCodeTrailAnchor stamps canonical snapshots, rejects cross-file/hidden steps, and survives hunk reject + edit', async () => {
    const { db, sessionId, run } = await createFixture()
    const trail = makeTrail()
    const pub = db.conversationRepository.recordRunCodeTrail({
      sessionId,
      runId: run.id,
      trail,
    })
    expect(pub.ok).toBe(true)

    // Full step snapshot with stable canonical fields
    const step1 = trail.steps[0]!
    const resolvedStep = db.conversationRepository.resolveSessionCodeTrailAnchor({
      sessionId,
      filePath: step1.filePath,
      trailId: trail.trailId,
      stepId: step1.stepId,
    })
    expect(resolvedStep).toEqual({
      trailId: trail.trailId,
      trailTitle: trail.title,
      totalSteps: 2,
      stepId: step1.stepId,
      stepNumber: 1,
      stepTitle: step1.title,
      stepBody: step1.body,
    })

    // Standalone trail snapshot (no stepId)
    const resolvedStandalone = db.conversationRepository.resolveSessionCodeTrailAnchor({
      sessionId,
      filePath: 'src/other.ts',
      trailId: trail.trailId,
    })
    expect(resolvedStandalone).toEqual({
      trailId: trail.trailId,
      trailTitle: trail.title,
      totalSteps: 2,
    })

    // Cross-file stepId is rejected
    expect(
      db.conversationRepository.resolveSessionCodeTrailAnchor({
        sessionId,
        filePath: 'src/auth/token-guard.ts',
        trailId: trail.trailId,
        stepId: step1.stepId,
      }),
    ).toBeUndefined()

    // Cross-session trailId is rejected
    expect(
      db.conversationRepository.resolveSessionCodeTrailAnchor({
        sessionId: randomUUID(),
        filePath: step1.filePath,
        trailId: trail.trailId,
        stepId: step1.stepId,
      }),
    ).toBeUndefined()

    // Hidden trail step blocks remote visibility
    expect(
      db.conversationRepository.resolveSessionCodeTrailAnchor({
        sessionId,
        filePath: step1.filePath,
        trailId: trail.trailId,
        stepId: step1.stepId,
        isPathVisible: (filePath) => filePath !== trail.steps[1]!.filePath,
      }),
    ).toBeUndefined()

    // Stamped snapshot survives edit mode unchanged and survives hunk reject line shift
    const oldContent = 'line1\naddedA\naddedB\nline4\n'
    const newContent = 'line1\nline4\n'
    const oldHash = sha256(oldContent)
    const newHash = sha256(newContent)
    const commentId = randomUUID()
    const baseRev = db.conversationRepository.read(sessionId).commentsRevision
    const createdPatch = db.conversationRepository.saveCommentDraft({
      mode: 'create',
      sessionId,
      commentId,
      expectedCommentsRevision: baseRev,
      anchor: fileCommentAnchorSchema.parse({
        type: 'file',
        path: step1.filePath,
        contentHash: oldHash,
        startLine: 4,
        startColumn: 1,
        endLine: 4,
        endColumn: 6,
        quote: 'line4',
        trail: resolvedStep,
      }),
      body: 'Initial follow-up',
    })
    expect(createdPatch.comments?.revision).toBe(baseRev + 1)

    db.conversationRepository.saveCommentDraft({
      mode: 'edit',
      sessionId,
      commentId,
      expectedCommentsRevision: baseRev + 1,
      body: 'Edited follow-up body',
    })

    const outcome = db.drizzle.transaction((tx) =>
      db.conversationRepository.applyHunkRejectPostCommitInTx(tx, {
        sessionId,
        scopeKey: `baseline:${randomUUID()}`,
        filePath: step1.filePath,
        hunkKey: 'hunk-shift',
        origLineCount: 0,
        modStartLine: 2,
        modLineCount: 2,
        wholeFile: false,
        preRejectLiveSha256: oldHash,
        expectedCommentsRevision: baseRev + 2,
        newLiveContent: newContent,
        newLiveSha256: newHash,
        discardCommentIds: [],
        now: createdAt,
      }),
    )
    expect(outcome.reanchoredCommentCount).toBe(1)
    const row = db.drizzle
      .select()
      .from(anchoredComments)
      .where(eq(anchoredComments.id, commentId))
      .get()
    expect(row?.body).toBe('Edited follow-up body')
    const afterAnchor = fileCommentAnchorSchema.parse(JSON.parse(row!.anchorJson))
    expect(afterAnchor.startLine).toBe(2)
    expect(afterAnchor.trail).toEqual(resolvedStep)
  })
})
