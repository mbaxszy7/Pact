import { sql } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

import {
  CONVERSATION_PAGE_ITEMS,
  conversationGetInputSchema,
  conversationMessageOrder,
  defaultBuiltInAdvisorRole,
} from '@pact/contracts'

import {
  afterOutputOrder,
  beforeOutputOrder,
  outputTimelineSql,
} from './conversation-output-snapshots.js'
import { PactDatabase } from './index.js'
import { conversationMessages } from './schema/index.js'

const migrationsFolder = resolve(import.meta.dirname, '../drizzle')

async function seedMessagesFixture(count: number, includeArchivedBackground = false) {
  const db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
  const projectId = randomUUID()
  const sessionId = randomUUID()
  const createdAt = '2026-12-23T00:00:00.000Z'
  db.projectCatalogRepository.add({
    id: projectId,
    name: 'Pagination Fixture',
    directoryPath: '/tmp/pagination-fixture',
    kind: 'git',
    createdAt,
  })
  db.sessionRepository.create(
    { id: sessionId, projectId, title: 'Long Session', createdAt },
    {
      lead: { agentId: 'codex', model: null, effort: null },
      roles: [defaultBuiltInAdvisorRole('claude')],
    },
  )

  const messageIds = Array.from({ length: count }, () => randomUUID())
  db.drizzle.transaction((tx) => {
    for (let offset = 0; offset < count; offset += 50) {
      const slice = messageIds.slice(offset, offset + 50).map((id, idx) => {
        const sequence = offset + idx
        const isArchivedBg = includeArchivedBackground && sequence === 37
        const role = isArchivedBg || sequence % 2 === 1 ? ('assistant' as const) : ('user' as const)
        return {
          id,
          sessionId,
          role,
          agentId: role === 'assistant' ? ('codex' as const) : null,
          content: isArchivedBg ? `Archived background ${sequence}` : `Message ${sequence}`,
          contentRevision: 0,
          state: 'complete' as const,
          sequence,
          isVisible: !isArchivedBg,
          sourceMessageId: isArchivedBg ? messageIds[sequence - 1]! : null,
          createdAt,
          updatedAt: createdAt,
        }
      })
      tx.insert(conversationMessages).values(slice).run()
    }
  })
  return { db, sessionId, messageIds }
}

function completeRun(
  db: PactDatabase,
  sessionId: string,
  runId: string,
  agentId: 'claude' | 'codex',
  text: string,
): void {
  db.conversationRepository.applyEvent(sessionId, runId, {
    agentId,
    type: 'text.completed',
    turnId: `turn-${runId}`,
    outputId: `out-${runId}`,
    text,
  })
  db.conversationRepository.applyEvent(sessionId, runId, {
    agentId,
    type: 'turn.completed',
    turnId: `turn-${runId}`,
    outcome: 'completed',
  })
}

describe('afterDisplay bidirectional keyset pagination', () => {
  it.each([false, true])(
    'walks forward with afterDisplay identically to reverse beforeDisplay walk (archivedBackground=%s)',
    async (includeArchivedBackground) => {
      const total = 120
      const { db, sessionId } = await seedMessagesFixture(total, includeArchivedBackground)
      try {
        // Walk backwards from latest to oldest using beforeDisplay.
        const reversePages: string[][] = []
        let latestPage = db.conversationRepository.readPage({ scope: 'messages', sessionId })
        expect(latestPage.scope).toBe('messages')
        if (latestPage.scope !== 'messages') return
        expect(latestPage.hasNewer).toBe(false)
        expect(latestPage.hasOlder).toBe(true)
        reversePages.push(latestPage.messages.map((m) => m.message.id))

        let cursor = conversationMessageOrder(latestPage.messages[0]!.message)
        while (latestPage.hasOlder) {
          const older = db.conversationRepository.readPage({
            scope: 'messages',
            sessionId,
            beforeDisplay: cursor,
            incarnation: latestPage.observation.incarnation,
          })
          if (older.scope !== 'messages') throw new Error('Expected messages page')
          reversePages.push(older.messages.map((m) => m.message.id))
          cursor = conversationMessageOrder(older.messages[0]!.message)
          latestPage = older
        }
        const reverseAllIds = reversePages.toReversed().flat()
        expect(reverseAllIds).toHaveLength(total)
        expect(new Set(reverseAllIds).size).toBe(total)

        // Start at oldest page (via aroundMessageId) and walk forward using afterDisplay.
        const firstPage = db.conversationRepository.readPage({
          scope: 'messages',
          sessionId,
          aroundMessageId: reverseAllIds[0]!,
        })
        if (firstPage.scope !== 'messages') throw new Error('Expected messages page')
        expect(firstPage.hasOlder).toBe(false)
        expect(firstPage.hasNewer).toBe(true)

        const forwardAllIds = firstPage.messages.map((m) => m.message.id)
        let current = firstPage
        let guard = 0
        while (current.hasNewer && guard < 20) {
          guard += 1
          const next = db.conversationRepository.readPage({
            scope: 'messages',
            sessionId,
            afterDisplay: conversationMessageOrder(current.messages.at(-1)!.message),
            incarnation: current.observation.incarnation,
          })
          if (next.scope !== 'messages') throw new Error('Expected messages page')
          expect(next.messages.length).toBeGreaterThan(0)
          expect(next.messages.length).toBeLessThanOrEqual(CONVERSATION_PAGE_ITEMS)
          expect(next.hasOlder).toBe(true)
          forwardAllIds.push(...next.messages.map((m) => m.message.id))
          current = next
        }
        expect(current.hasNewer).toBe(false)
        expect(forwardAllIds).toEqual(reverseAllIds)

        // Calling afterDisplay at the tail returns an empty page with hasNewer=false, hasOlder=true.
        const emptyTail = db.conversationRepository.readPage({
          scope: 'messages',
          sessionId,
          afterDisplay: conversationMessageOrder(current.messages.at(-1)!.message),
          incarnation: current.observation.incarnation,
        })
        if (emptyTail.scope !== 'messages') throw new Error('Expected messages page')
        expect(emptyTail.messages).toEqual([])
        expect(emptyTail.hasNewer).toBe(false)
        expect(emptyTail.hasOlder).toBe(true)
      } finally {
        db.close()
      }
    },
  )

  it('returns hasOlder=false and hasNewer=false on afterDisplay in an empty session', async () => {
    const { db, sessionId } = await seedMessagesFixture(0)
    try {
      const page = db.conversationRepository.readPage({
        scope: 'messages',
        sessionId,
        afterDisplay: { sequence: 0, rank: 1, id: randomUUID() },
      })
      if (page.scope !== 'messages') throw new Error('Expected messages page')
      expect(page.messages).toEqual([])
      expect(page.hasOlder).toBe(false)
      expect(page.hasNewer).toBe(false)
    } finally {
      db.close()
    }
  })

  it('rejects combining afterDisplay with any other direction in contract schema and repository', async () => {
    const { db, sessionId, messageIds } = await seedMessagesFixture(5)
    try {
      const order = { sequence: 2, rank: 1, id: messageIds[2]! }
      const invalidCases = [
        { beforeDisplay: order, afterDisplay: order },
        { beforeSequence: 2, afterDisplay: order },
        { aroundMessageId: messageIds[2]!, afterDisplay: order },
      ]
      for (const extra of invalidCases) {
        const parsed = conversationGetInputSchema.safeParse({
          scope: 'messages',
          sessionId,
          ...extra,
        })
        expect(parsed.success).toBe(false)
        expect(() =>
          db.conversationRepository.readPage({
            scope: 'messages',
            sessionId,
            ...extra,
          }),
        ).toThrow('Choose one Conversation history direction.')
      }
    } finally {
      db.close()
    }
  })

  it.each([false, true])(
    'uses indexed lookup without full table scan for afterDisplay and olderProbe EXPLAIN QUERY PLAN (archivedBackground=%s)',
    async (includeArchivedBackground) => {
      const { db, sessionId, messageIds } = await seedMessagesFixture(
        500,
        includeArchivedBackground,
      )
      try {
        const cursor = { sequence: 250, rank: 1, id: messageIds[250]! }
        const afterCond = afterOutputOrder(cursor, false)
        const afterTimeline = outputTimelineSql(sessionId, {
          filter: afterCond,
          newer: true,
          archivedBackground: includeArchivedBackground,
        })
        const afterPlan = db.drizzle
          .all<{ detail: string }>(
            sql`EXPLAIN QUERY PLAN ${afterTimeline} SELECT * FROM timeline WHERE ${afterCond} ORDER BY sequence ASC, rank ASC, id ASC LIMIT ${CONVERSATION_PAGE_ITEMS + 1}`,
          )
          .map((row) => row.detail)
          .join('\n')
        expect(afterPlan).toContain('conversation_messages_session_visible_sequence_idx')
        expect(afterPlan).not.toMatch(/SCAN conversation_messages\b/u)
        expect(afterPlan.includes('conversation_messages_archived_background_idx')).toBe(
          includeArchivedBackground,
        )

        const olderProbe = beforeOutputOrder(cursor, true)
        const olderTimeline = outputTimelineSql(sessionId, {
          filter: olderProbe,
          newer: false,
          archivedBackground: includeArchivedBackground,
        })
        const olderPlan = db.drizzle
          .all<{ detail: string }>(
            sql`EXPLAIN QUERY PLAN ${olderTimeline} SELECT id FROM timeline WHERE ${olderProbe} LIMIT 1`,
          )
          .map((row) => row.detail)
          .join('\n')
        expect(olderPlan).toContain('conversation_messages_session_visible_sequence_idx')
        expect(olderPlan).not.toMatch(/SCAN conversation_messages\b/u)
      } finally {
        db.close()
      }
    },
  )

  it('does not leak active tail fan-out batch delegations into intermediate afterDisplay history pages, and attaches all active members upon reaching tail', async () => {
    const db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
    try {
      const projectId = randomUUID()
      const sessionId = randomUUID()
      const createdAt = '2026-12-23T00:00:00.000Z'
      db.projectCatalogRepository.add({
        id: projectId,
        name: 'Dual Batch Fixture',
        directoryPath: '/tmp/dual-batch-fixture',
        kind: 'git',
        createdAt,
      })
      db.sessionRepository.create(
        { id: sessionId, projectId, title: 'Dual Batch Session', createdAt },
        {
          lead: { agentId: 'claude', model: null, effort: null },
          roles: [defaultBuiltInAdvisorRole('codex')],
        },
      )

      let commentsRevision = 0
      const startTurn = (content: string) =>
        db.conversationRepository.beginRun({
          sessionId,
          clientMessageId: randomUUID(),
          content,
          expectedCommentsRevision: commentsRevision++,
          commentIds: [],
          agentId: 'claude',
          settingsRevision: 1,
          model: null,
          effort: null,
        })

      // Seed a couple of initial anchor messages before Turn 1 so we can page forward into Turn 1 via afterDisplay.
      const introRun = startTurn('Turn 0 intro')
      completeRun(db, sessionId, introRun.run.id, 'claude', 'Turn 0 reply.')

      // Turn 1: 16-member completed fan-out batch.
      const turn1 = startTurn('Turn 1 16-batch')
      const oldBatchIds: string[] = []
      for (let idx = 1; idx <= 16; idx += 1) {
        const enq = db.conversationRepository.enqueueRoleDelegation({
          sessionId,
          rootUserMessageId: turn1.run.userMessageId,
          parentRunId: turn1.run.id,
          nativeCallId: `old-b16-${idx}`,
          roleSlug: 'advisor',
          goal: `OldBatch #${idx}`,
          doneCriteria: 'Done',
        })
        if (!enq.ok) throw new Error(`expected old-b16 #${idx}`)
        oldBatchIds.push(enq.delegationId)
      }
      completeRun(db, sessionId, turn1.run.id, 'claude', 'Turn 1 started.')
      for (let idx = 0; idx < oldBatchIds.length; idx += 1) {
        const id = oldBatchIds[idx]!
        const started = db.conversationRepository.beginDelegatedSpecialistRun({
          delegationId: id,
          authorization: { mode: 'auto', isGitRepo: false },
        })
        if (!started.ok) throw new Error(`expected old spec start #${idx + 1}`)
        completeRun(db, sessionId, started.run.id, 'codex', `Old #${idx + 1}`)
        db.conversationRepository.settleDelegatedSpecialistRun({
          delegationId: id,
          status: 'completed',
          resultSummary: 'done',
        })
      }
      const resumeOld = db.conversationRepository.beginDelegationResumeLeadRun({
        delegationId: oldBatchIds[0]!,
      })
      if (!resumeOld?.run) throw new Error('expected Turn 1 resume Lead')
      completeRun(db, sessionId, resumeOld.run.id, 'claude', 'Turn 1 synthesized.')

      // Add filler turns so Turn 1 and Turn 2 land on different 25-message pages.
      for (let idx = 0; idx < 15; idx += 1) {
        const filler = startTurn(`Filler ${idx}`)
        completeRun(db, sessionId, filler.run.id, 'claude', `Filler reply ${idx}`)
      }

      // Turn 2 (tail): active 16-member fan-out batch (1 running + 15 queued).
      const turn2 = startTurn('Turn 2 active 16-batch')
      const newBatchIds: string[] = []
      for (let idx = 1; idx <= 16; idx += 1) {
        const enq = db.conversationRepository.enqueueRoleDelegation({
          sessionId,
          rootUserMessageId: turn2.run.userMessageId,
          parentRunId: turn2.run.id,
          nativeCallId: `new-b16-${idx}`,
          roleSlug: 'advisor',
          goal: `NewBatch #${idx}`,
          doneCriteria: 'Done',
        })
        if (!enq.ok) throw new Error(`expected new-b16 #${idx}`)
        newBatchIds.push(enq.delegationId)
      }
      completeRun(db, sessionId, turn2.run.id, 'claude', 'Turn 2 started.')
      const startedNew = db.conversationRepository.beginDelegatedSpecialistRun({
        delegationId: newBatchIds[0]!,
        authorization: { mode: 'auto', isGitRepo: false },
      })
      if (!startedNew.ok) throw new Error('expected Turn 2 specialist #1 start')

      // 1. Page forward via afterDisplay into Turn 1's intermediate history page (hasNewer === true).
      const introCursor = { sequence: 0, rank: 1, id: introRun.run.userMessageId }
      const turn1Page = db.conversationRepository.readPage({
        scope: 'messages',
        sessionId,
        afterDisplay: introCursor,
      })
      if (turn1Page.scope !== 'messages') throw new Error('Expected messages page')
      expect(turn1Page.hasNewer).toBe(true)
      const newBatchIdSet = new Set(newBatchIds)
      const leakedNewSiblings = (turn1Page.pageDelegations ?? []).filter((d) =>
        newBatchIdSet.has(d.id),
      )
      expect(leakedNewSiblings).toEqual([])
      const retainedOldOnTurn1 = (turn1Page.pageDelegations ?? []).filter((d) =>
        oldBatchIds.includes(d.id),
      )
      expect(retainedOldOnTurn1.length).toBeGreaterThan(0)

      // 2. Continue paging forward via afterDisplay until reaching the tail (hasNewer === false).
      let cursorPage = turn1Page
      let steps = 0
      while (cursorPage.hasNewer && steps < 10) {
        steps += 1
        const next = db.conversationRepository.readPage({
          scope: 'messages',
          sessionId,
          afterDisplay: conversationMessageOrder(cursorPage.messages.at(-1)!.message),
          incarnation: cursorPage.observation.incarnation,
        })
        if (next.scope !== 'messages') throw new Error('Expected messages page')
        cursorPage = next
      }
      expect(cursorPage.hasNewer).toBe(false)
      const tailDelegationIds = new Set([
        ...(cursorPage.header.delegations ?? []).map((d) => d.id),
        ...(cursorPage.pageDelegations ?? []).map((d) => d.id),
      ])
      for (const id of newBatchIds) {
        expect(tailDelegationIds.has(id)).toBe(true)
      }
    } finally {
      db.close()
    }
  })
})
