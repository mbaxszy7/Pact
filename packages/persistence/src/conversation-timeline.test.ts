import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  CONVERSATION_TIMELINE_MAX_ITEMS,
  CONVERSATION_TIMELINE_PAGE_BYTES,
  CONVERSATION_TIMELINE_PROMPT_CHARS,
  CONVERSATION_TIMELINE_REPLY_CHARS,
  defaultBuiltInAdvisorRole,
} from '@pact/contracts'

import { hydrateLinkedTargetStates } from './conversation-repository/cross-session-inbox-queries.js'
import { PactDatabase } from './pact-database.js'
import {
  agentRuns,
  anchoredComments,
  collaborationTasks,
  conversationImageAssets,
  conversationMessageImages,
  conversationMessages,
  workflowTurns,
} from './schema/index.js'

const migrationsFolder = resolve(import.meta.dirname, '../drizzle')
const openDatabases: PactDatabase[] = []

afterEach(() => {
  for (const db of openDatabases.splice(0)) db.close()
})

async function createSessionFixture(measurePerformance = false) {
  const db = await PactDatabase.open({
    filePath: ':memory:',
    migrationsFolder,
    measurePerformance,
  })
  openDatabases.push(db)
  const projectId = randomUUID()
  const sessionId = randomUUID()
  const createdAt = '2026-12-14T10:00:00.000Z'
  db.projectCatalogRepository.add({
    id: projectId,
    name: 'Timeline Fixture',
    directoryPath: '/fixture/timeline',
    kind: 'git',
    createdAt,
  })
  db.sessionRepository.create(
    { id: sessionId, projectId, title: 'Timeline Fixture', createdAt },
    {
      lead: { agentId: 'claude', model: null, effort: null },
      roles: [defaultBuiltInAdvisorRole('codex')],
    },
  )
  return { db, sessionId, createdAt }
}

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1)
      if (next < 0xdc00 || next > 0xdfff) return true
      i += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}

describe('conversation timeline persistence projection', () => {
  it('keeps raw message bodies but projects timeline, linked-session and oversized previews', async () => {
    const { db, sessionId, createdAt } = await createSessionFixture()
    const repo = db.conversationRepository
    const user = randomUUID()
    const answer = randomUUID()
    const raw = 'Checked <pact_outcome status="done"/>'
    const base = {
      sessionId,
      role: 'assistant' as const,
      state: 'complete' as const,
      createdAt,
      updatedAt: createdAt,
    }
    const delegated = {
      ...base,
      replyToMessageId: user,
      delegationId: randomUUID(),
      fanoutBatchId: randomUUID(),
    }
    db.drizzle
      .insert(conversationMessages)
      .values([
        { ...base, id: user, role: 'user', sequence: 1, content: 'Check this' },
        { ...delegated, id: answer, sequence: 2, roleId: 'builtin:advisor', content: raw },
        { ...delegated, id: randomUUID(), sequence: 3, roleId: 'lead', content: 'Silent question' },
      ])
      .run()
    expect(repo.readPage({ scope: 'timeline', sessionId })).toMatchObject({
      turns: [{ replyMessageId: answer, replyPreview: 'Checked' }],
    })
    expect(hydrateLinkedTargetStates(db.drizzle, [sessionId]).get(sessionId)?.latestSummary).toBe(
      'Checked',
    )
    const largeId = randomUUID()
    const large =
      'Long reply\n<pact_outcome status="blocked" reason="' + 'x'.repeat(140_000) + '"/>'
    db.drizzle
      .insert(conversationMessages)
      .values({ ...base, id: largeId, sequence: 4, content: large })
      .run()
    const page = repo.readPage({ scope: 'messages', sessionId })
    if (page.scope !== 'messages') throw new Error('Expected messages')
    expect(page.messages.find((item) => item.message.id === answer)).toMatchObject({
      kind: 'complete',
      message: { content: raw },
    })
    expect(page.messages.find((item) => item.message.id === largeId)).toMatchObject({
      kind: 'oversized',
      preview: 'Long reply',
      previewChars: 10,
    })
    expect(repo.internalMessage(largeId, sessionId)?.content).toBe(large)
  })

  it('enforces 200-turn cap, 128 KiB wire cap, UTF-16 safe truncation, and indexed query plans', async () => {
    const { db, sessionId } = await createSessionFixture(true)
    const baseMs = new Date('2026-12-14T08:00:00.000Z').getTime()
    const totalTurns = 240
    const messages: Array<typeof conversationMessages.$inferInsert> = []
    const runs: Array<typeof agentRuns.$inferInsert> = []
    const oversizedSkill = JSON.stringify([
      {
        name: 'big-skill',
        argumentsText: 'x'.repeat(120_000),
      },
    ])
    const surrogatePrompt = `${'a'.repeat(CONVERSATION_TIMELINE_PROMPT_CHARS - 1)}🚀tail-${'p'.repeat(100_000)}`
    const surrogateReply = `${'b'.repeat(CONVERSATION_TIMELINE_REPLY_CHARS - 1)}🧪tail-${'r'.repeat(100_000)}`
    let seq = 1

    for (let i = 0; i < totalTurns; i += 1) {
      const ts = new Date(baseMs + i * 60_000).toISOString()
      const userId = randomUUID()
      const runId = randomUUID()
      const useOversized = i >= totalTurns - 2
      messages.push({
        id: userId,
        sessionId,
        runId: null,
        replyToMessageId: null,
        isVisible: true,
        role: 'user',
        agentId: null,
        content: useOversized ? surrogatePrompt : `Turn ${i + 1}   prompt\nwith   whitespace`,
        skillInvocationJson: useOversized ? oversizedSkill : null,
        contentRevision: 1,
        state: 'complete',
        sequence: seq++,
        createdAt: ts,
        updatedAt: ts,
      })
      runs.push({
        contextMode: 'incremental_handoff' as const,
        id: runId,
        sessionId,
        userMessageId: userId,
        agentId: 'claude',
        roleId: 'lead',
        roleDisplayName: 'Lead',
        status: 'completed',
        dispatchPhase: 'ended',
        nativeOutcome: 'completed',
        nativeEffectsState: 'settled',
        attemptCount: 1,
        settingsRevision: 1,
        createdAt: ts,
        updatedAt: ts,
      })
      messages.push({
        id: randomUUID(),
        sessionId,
        runId,
        replyToMessageId: userId,
        isVisible: true,
        role: 'assistant',
        agentId: 'claude',
        roleId: 'lead',
        roleDisplayName: 'Lead',
        content: useOversized ? surrogateReply : `Reply ${i + 1} summary text`,
        contentRevision: 1,
        state: 'complete',
        sequence: seq++,
        createdAt: ts,
        updatedAt: ts,
      })
    }

    db.drizzle.transaction((tx) => {
      tx.insert(conversationMessages).values(messages).run()
      tx.insert(agentRuns).values(runs).run()
    })

    const beforePlans = db.performanceDiagnostics()!.sqlite.queryPlans.length
    const page = db.conversationRepository.readPage({ scope: 'timeline', sessionId })
    const afterDiag = db.performanceDiagnostics()!.sqlite

    expect(page.scope).toBe('timeline')
    if (page.scope !== 'timeline') throw new Error('Expected timeline page')

    expect(page.turns).toHaveLength(CONVERSATION_TIMELINE_MAX_ITEMS)
    expect(page.hasOlderTurns).toBe(true)
    expect(page.turns[0]!.promptPreview).toBe('Turn 41 prompt with whitespace')
    expect(page.turns.at(-1)!.promptPreview.length).toBeLessThanOrEqual(
      CONVERSATION_TIMELINE_PROMPT_CHARS,
    )
    expect(page.turns.at(-1)!.replyPreview?.length ?? 0).toBeLessThanOrEqual(
      CONVERSATION_TIMELINE_REPLY_CHARS,
    )
    expect(hasLoneSurrogate(page.turns.at(-1)!.promptPreview)).toBe(false)
    expect(hasLoneSurrogate(page.turns.at(-1)!.replyPreview ?? '')).toBe(false)
    for (let i = 1; i < page.turns.length; i += 1) {
      expect(page.turns[i]!.sequence).toBeGreaterThan(page.turns[i - 1]!.sequence)
    }
    expect(Buffer.byteLength(JSON.stringify(page), 'utf8')).toBeLessThanOrEqual(
      CONVERSATION_TIMELINE_PAGE_BYTES,
    )

    const newPlans = afterDiag.queryPlans.slice(beforePlans)
    expect(afterDiag.firstPlanFailure).toBeUndefined()
    expect(afterDiag.planOverflow).toBe(false)
    expect(newPlans.length).toBeGreaterThan(0)
    const planText = newPlans.flatMap((plan) => plan.details).join('\n')
    expect(planText).not.toMatch(/SCAN (?:conversation_messages|agent_runs)\b/u)
  })

  it('signals hasOlderTurns via candidate_exhausted when 805 hidden user candidates precede visible or zero turns', async () => {
    const { db, sessionId, createdAt } = await createSessionFixture()
    const hiddenOnly = Array.from({ length: 805 }, (_, index) => ({
      id: randomUUID(),
      sessionId,
      isVisible: false,
      role: 'user' as const,
      content: `Hidden rebuild ${index}`,
      contentRevision: 1,
      state: 'complete' as const,
      sequence: index + 2,
      createdAt,
      updatedAt: createdAt,
    }))

    db.drizzle.transaction((tx) => {
      tx.insert(conversationMessages).values(hiddenOnly).run()
    })

    const zeroVisible = db.conversationRepository.readPage({ scope: 'timeline', sessionId })
    expect(zeroVisible.scope).toBe('timeline')
    if (zeroVisible.scope !== 'timeline') throw new Error('Expected timeline page')
    expect(zeroVisible.turns).toHaveLength(0)
    expect(zeroVisible.hasOlderTurns).toBe(true)

    const olderVisibleId = randomUUID()
    db.drizzle
      .insert(conversationMessages)
      .values({
        id: olderVisibleId,
        sessionId,
        isVisible: true,
        role: 'user',
        content: 'Older visible turn beyond 800 hidden candidates',
        contentRevision: 1,
        state: 'complete',
        sequence: 1,
        createdAt,
        updatedAt: createdAt,
      })
      .run()

    const beyondCap = db.conversationRepository.readPage({ scope: 'timeline', sessionId })
    if (beyondCap.scope !== 'timeline') throw new Error('Expected timeline page')
    expect(beyondCap.turns).toHaveLength(0)
    expect(beyondCap.hasOlderTurns).toBe(true)

    const recentVisibleId = randomUUID()
    db.drizzle
      .insert(conversationMessages)
      .values({
        id: recentVisibleId,
        sessionId,
        isVisible: true,
        role: 'user',
        content: 'Recent visible turn',
        contentRevision: 1,
        state: 'complete',
        sequence: 900,
        createdAt,
        updatedAt: createdAt,
      })
      .run()

    const withOneRecent = db.conversationRepository.readPage({ scope: 'timeline', sessionId })
    if (withOneRecent.scope !== 'timeline') throw new Error('Expected timeline page')
    expect(withOneRecent.turns.map((turn) => turn.userMessageId)).toEqual([recentVisibleId])
    expect(withOneRecent.hasOlderTurns).toBe(true)
  })

  it('filters hidden/handoff users, derives prompt kinds, attributes Steer/stopped/failed runs, and excludes background reports', async () => {
    const { db, sessionId, createdAt } = await createSessionFixture()

    const uImage = randomUUID()
    const uTerminal = randomUUID()
    const uComment = randomUUID()
    const uEmpty = randomUUID()
    const uHidden = randomUUID()
    const uHandoff = randomUUID()
    const uSteer1 = randomUUID()
    const uSteer2 = randomUUID()
    const uCrash = randomUUID()
    const uFail = randomUUID()
    const uLeadVsDel = randomUUID()

    const imgAssetId = randomUUID()
    const handoffTaskId = randomUUID()
    const handoffRunId = randomUUID()
    const steerRunId = randomUUID()
    const crashRunId = randomUUID()
    const failRunId = randomUUID()
    const leadRunId = randomUUID()
    const delegationRunId = randomUUID()

    const mSteer1 = randomUUID()
    const mDelegation = randomUUID()
    const mLead = randomUUID()
    const mBgReport = randomUUID()

    db.drizzle.transaction((tx) => {
      tx.insert(conversationMessages)
        .values([
          {
            id: uImage,
            sessionId,
            isVisible: true,
            role: 'user',
            content: '   ',
            contentRevision: 1,
            state: 'complete',
            sequence: 1,
            createdAt,
            updatedAt: createdAt,
          },
          {
            id: uTerminal,
            sessionId,
            isVisible: true,
            role: 'user',
            content: '',
            terminalAttachmentsJson: JSON.stringify([{ id: 't1', label: 'zsh' }]),
            contentRevision: 1,
            state: 'complete',
            sequence: 2,
            createdAt,
            updatedAt: createdAt,
          },
          {
            id: uComment,
            sessionId,
            isVisible: true,
            role: 'user',
            content: '',
            contentRevision: 1,
            state: 'complete',
            sequence: 3,
            createdAt,
            updatedAt: createdAt,
          },
          {
            id: uEmpty,
            sessionId,
            isVisible: true,
            role: 'user',
            content: '   ',
            contentRevision: 1,
            state: 'complete',
            sequence: 4,
            createdAt,
            updatedAt: createdAt,
          },
          {
            id: uHidden,
            sessionId,
            isVisible: false,
            role: 'user',
            content: 'Hidden rebuild prompt',
            contentRevision: 1,
            state: 'complete',
            sequence: 5,
            createdAt,
            updatedAt: createdAt,
          },
          {
            id: uHandoff,
            sessionId,
            runId: handoffRunId,
            isVisible: true,
            role: 'user',
            content: 'Synthetic workflow handoff',
            contentRevision: 1,
            state: 'complete',
            sequence: 6,
            createdAt,
            updatedAt: createdAt,
          },
          {
            id: uSteer1,
            sessionId,
            runId: steerRunId,
            isVisible: true,
            role: 'user',
            content: 'Initial steer prompt',
            contentRevision: 1,
            state: 'complete',
            sequence: 10,
            createdAt,
            updatedAt: createdAt,
          },
          {
            id: mSteer1,
            sessionId,
            runId: steerRunId,
            replyToMessageId: uSteer1,
            isVisible: true,
            role: 'assistant',
            agentId: 'claude',
            roleId: 'lead',
            roleDisplayName: 'Lead',
            content: 'Frozen first segment reply',
            contentRevision: 1,
            state: 'complete',
            sequence: 11,
            createdAt,
            updatedAt: createdAt,
          },
          {
            id: uSteer2,
            sessionId,
            runId: steerRunId,
            isVisible: true,
            role: 'user',
            content: 'Steer follow-up stopped by user',
            contentRevision: 1,
            state: 'complete',
            sequence: 12,
            createdAt,
            updatedAt: createdAt,
          },
          {
            id: uCrash,
            sessionId,
            isVisible: true,
            role: 'user',
            content: 'Interrupted by crash',
            contentRevision: 1,
            state: 'complete',
            sequence: 20,
            createdAt,
            updatedAt: createdAt,
          },
          {
            id: uFail,
            sessionId,
            isVisible: true,
            role: 'user',
            content: 'Failed prompt',
            contentRevision: 1,
            state: 'complete',
            sequence: 30,
            createdAt,
            updatedAt: createdAt,
          },
          {
            id: uLeadVsDel,
            sessionId,
            isVisible: true,
            role: 'user',
            content: 'Lead vs delegation and background report',
            contentRevision: 1,
            state: 'complete',
            sequence: 40,
            createdAt,
            updatedAt: createdAt,
          },
          {
            id: mLead,
            sessionId,
            runId: leadRunId,
            replyToMessageId: uLeadVsDel,
            isVisible: true,
            role: 'assistant',
            agentId: 'claude',
            roleId: 'lead',
            roleDisplayName: 'Lead',
            content: 'Authoritative Lead reply',
            contentRevision: 1,
            state: 'complete',
            sequence: 41,
            createdAt,
            updatedAt: createdAt,
          },
          {
            id: mDelegation,
            sessionId,
            runId: delegationRunId,
            delegationId: randomUUID(),
            replyToMessageId: uLeadVsDel,
            isVisible: true,
            role: 'assistant',
            agentId: 'codex',
            roleId: 'builtin:advisor',
            roleSlug: 'advisor',
            roleDisplayName: 'Chief Advisor',
            content: 'Later specialist delegation reply',
            contentRevision: 1,
            state: 'complete',
            sequence: 42,
            createdAt,
            updatedAt: createdAt,
          },
          {
            id: mBgReport,
            sessionId,
            runId: null,
            replyToMessageId: null,
            sourceMessageId: mSteer1,
            isVisible: true,
            role: 'assistant',
            agentId: 'codex',
            content: 'Standalone background report should not steal reply slot',
            contentRevision: 1,
            state: 'complete',
            sequence: 31,
            createdAt,
            updatedAt: createdAt,
          },
        ])
        .run()

      tx.insert(conversationImageAssets)
        .values({
          id: imgAssetId,
          ownerKey: `session:${sessionId}`,
          ownerSessionId: sessionId,
          name: 'shot.png',
          bytes: 128,
          ready: true,
          committed: true,
          mediaType: 'image/png',
          createdAt,
          updatedAt: createdAt,
        })
        .run()

      tx.insert(conversationMessageImages)
        .values({ messageId: uImage, ordinal: 0, imageId: imgAssetId })
        .run()

      tx.insert(anchoredComments)
        .values({
          id: randomUUID(),
          sessionId,
          body: 'Anchored review comment',
          anchorJson: JSON.stringify({ type: 'message', messageId: uImage }),
          sentWithMessageId: uComment,
          position: 1,
          createdAt,
          updatedAt: createdAt,
        })
        .run()

      tx.insert(agentRuns)
        .values([
          {
            contextMode: 'incremental_handoff' as const,
            id: handoffRunId,
            sessionId,
            userMessageId: uHandoff,
            agentId: 'codex',
            status: 'completed',
            attemptCount: 1,
            settingsRevision: 1,
            createdAt,
            updatedAt: createdAt,
          },
          {
            contextMode: 'incremental_handoff' as const,
            id: steerRunId,
            sessionId,
            userMessageId: uSteer1,
            agentId: 'claude',
            roleId: 'lead',
            roleDisplayName: 'Lead',
            status: 'interrupted',
            failureKind: 'user_stopped',
            nativeOutcome: 'interrupted',
            attemptCount: 1,
            settingsRevision: 1,
            createdAt,
            updatedAt: createdAt,
          },
          {
            contextMode: 'incremental_handoff' as const,
            id: crashRunId,
            sessionId,
            userMessageId: uCrash,
            agentId: 'claude',
            status: 'interrupted',
            failureKind: 'agent_process_crash',
            attemptCount: 1,
            settingsRevision: 1,
            createdAt,
            updatedAt: createdAt,
          },
          {
            contextMode: 'incremental_handoff' as const,
            id: failRunId,
            sessionId,
            userMessageId: uFail,
            agentId: 'claude',
            status: 'failed',
            attemptCount: 1,
            settingsRevision: 1,
            createdAt,
            updatedAt: createdAt,
          },
          {
            contextMode: 'incremental_handoff' as const,
            id: leadRunId,
            sessionId,
            userMessageId: uLeadVsDel,
            agentId: 'claude',
            roleId: 'lead',
            roleDisplayName: 'Lead',
            status: 'completed',
            attemptCount: 1,
            settingsRevision: 1,
            createdAt,
            updatedAt: createdAt,
          },
          {
            contextMode: 'incremental_handoff' as const,
            id: delegationRunId,
            sessionId,
            userMessageId: uLeadVsDel,
            delegationId: randomUUID(),
            agentId: 'codex',
            roleId: 'builtin:advisor',
            roleSlug: 'advisor',
            roleDisplayName: 'Chief Advisor',
            status: 'completed',
            attemptCount: 1,
            settingsRevision: 1,
            createdAt,
            updatedAt: createdAt,
          },
        ])
        .run()

      tx.insert(collaborationTasks)
        .values({
          id: handoffTaskId,
          sessionId,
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

    const page = db.conversationRepository.readPage({ scope: 'timeline', sessionId })
    if (page.scope !== 'timeline') throw new Error('Expected timeline page')

    const byId = new Map(page.turns.map((turn) => [turn.userMessageId, turn]))
    expect(byId.has(uHidden)).toBe(false)
    expect(byId.has(uHandoff)).toBe(false)
    expect(byId.get(uImage)?.promptKind).toBe('image')
    expect(byId.get(uTerminal)?.promptKind).toBe('terminal')
    expect(byId.get(uComment)?.promptKind).toBe('comment')
    expect(byId.get(uEmpty)?.promptKind).toBe('empty')

    expect(byId.get(uSteer1)).toMatchObject({
      replyMessageId: mSteer1,
      replyPreview: 'Frozen first segment reply',
      replyState: 'complete',
    })
    expect(byId.get(uSteer2)).toMatchObject({
      replyState: 'stopped',
    })
    expect(byId.get(uSteer2)?.replyMessageId).toBeUndefined()
    expect(byId.get(uSteer2)?.replyPreview).toBeUndefined()

    expect(byId.get(uCrash)?.replyState).toBe('interrupted')
    expect(byId.get(uFail)?.replyMessageId).toBeUndefined()
    expect(byId.get(uFail)?.replyPreview).toBeUndefined()
    expect(byId.get(uFail)?.replyState).toBe('failed')

    expect(byId.get(uLeadVsDel)).toMatchObject({
      replyMessageId: mLead,
      replyPreview: 'Authoritative Lead reply',
      replyState: 'complete',
    })
  })
})
