import { eq, sql } from 'drizzle-orm'
import { createHash, randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  collaborationTaskSchema,
  defaultBuiltInAdvisorRole,
  MAX_CONVERSATION_ATTACHMENTS_JSON_BYTES,
  type ConversationAttachmentSnapshot,
  type DefaultSessionSettings,
} from '@pact/contracts'

import { fitConversationSnapshotsJsonBudget } from './conversation-mention-queries.js'
import { PactDatabase } from './pact-database.js'
import {
  collaborationTasks,
  conversationBodyInputs,
  conversationBodyParts,
  conversationMessages,
  sessions,
} from './schema/index.js'

const migrationsFolder = resolve(import.meta.dirname, '../drizzle')
const openDatabases: PactDatabase[] = []

afterEach(() => {
  for (const db of openDatabases.splice(0)) db.close()
})

function defaultSettings(): DefaultSessionSettings {
  return {
    lead: {
      agentId: 'claude',
      model: 'claude-sonnet-4-6',
      effort: 'medium',
      capability: 'write',
      speed: 'native',
      instructions: '',
    },
    roles: [defaultBuiltInAdvisorRole('codex')],
    permissionMode: 'ask',
  }
}

async function openMemoryDb(): Promise<PactDatabase> {
  const db = await PactDatabase.open({
    filePath: ':memory:',
    migrationsFolder,
  })
  openDatabases.push(db)
  return db
}

function seedVisibleMessages(
  db: PactDatabase,
  sessionId: string,
  entries: ReadonlyArray<{
    role: 'user' | 'assistant'
    content: string
    createdAt: string
    isVisible?: boolean
    delegationId?: string | null
    roleId?: string | null
    conversationAttachmentsJson?: string | null
  }>,
): string[] {
  const ids: string[] = []
  entries.forEach((entry, index) => {
    const id = randomUUID()
    ids.push(id)
    db.drizzle
      .insert(conversationMessages)
      .values({
        id,
        sessionId,
        isVisible: entry.isVisible ?? true,
        role: entry.role,
        agentId: entry.role === 'assistant' ? 'claude' : null,
        roleId:
          entry.roleId !== undefined ? entry.roleId : entry.role === 'assistant' ? 'lead' : null,
        roleDisplayName: entry.role === 'assistant' ? 'Lead' : null,
        delegationId: entry.delegationId ?? null,
        content: entry.content,
        conversationAttachmentsJson: entry.conversationAttachmentsJson ?? null,
        state: 'complete',
        sequence: index + 1,
        createdAt: entry.createdAt,
        updatedAt: entry.createdAt,
      })
      .run()
  })
  const lastAt = entries.at(-1)?.createdAt ?? '2026-12-20T10:00:00.000Z'
  db.drizzle
    .update(sessions)
    .set({ nextMessageSequence: entries.length, updatedAt: lastAt })
    .where(eq(sessions.id, sessionId))
    .run()
  return ids
}

describe('conversation mentions persistence, search, snapshots & repository lifecycle', () => {
  it('applies migration 0147 indexes and searches live root sessions across projects while excluding self, side-chats, archived, empty, and hidden messages', async () => {
    const db = await openMemoryDb()
    const indexNames = db.drizzle
      .all<{ name: string }>(sql`SELECT name FROM sqlite_master WHERE type = 'index'`)
      .map((row) => row.name)
    expect(indexNames).toContain('sessions_project_live_root_updated_idx')
    expect(indexNames).toContain('sessions_live_root_updated_idx')
    expect(indexNames).toContain('search_documents_archived_updated_idx')

    const settings = defaultSettings()
    const pactProjectId = randomUUID()
    const billingProjectId = randomUUID()
    const archivedProjectId = randomUUID()
    db.projectCatalogRepository.add({
      id: pactProjectId,
      name: 'Pact',
      directoryPath: '/fixture/pact',
      kind: 'git',
      createdAt: '2026-12-20T08:00:00.000Z',
    })
    db.projectCatalogRepository.add({
      id: billingProjectId,
      name: 'Billing-Service',
      directoryPath: '/fixture/billing',
      kind: 'git',
      createdAt: '2026-12-20T08:05:00.000Z',
    })
    db.projectCatalogRepository.add({
      id: archivedProjectId,
      name: 'Legacy-Archived',
      directoryPath: '/fixture/legacy',
      kind: 'git',
      createdAt: '2026-12-20T08:10:00.000Z',
    })

    const activeSessionId = randomUUID()
    const currentHitId = randomUUID()
    const emptySessionId = randomUUID()
    const archivedSessionId = randomUUID()
    const otherHitId = randomUUID()
    const archivedProjSessionId = randomUUID()

    for (const [id, projectId, title, ts] of [
      [activeSessionId, pactProjectId, 'Active OAuth Session', '2026-12-20T12:00:00.000Z'],
      [currentHitId, pactProjectId, 'OAuth PKCE Token Refresh', '2026-12-20T11:30:00.000Z'],
      [emptySessionId, pactProjectId, 'Empty OAuth Draft', '2026-12-20T11:45:00.000Z'],
      [archivedSessionId, pactProjectId, 'Archived OAuth Old', '2026-12-20T11:40:00.000Z'],
      [otherHitId, billingProjectId, 'Stripe Webhook Queue', '2026-12-20T11:20:00.000Z'],
      [
        archivedProjSessionId,
        archivedProjectId,
        'Archived Project OAuth',
        '2026-12-20T11:10:00.000Z',
      ],
    ] as const) {
      db.sessionRepository.create(
        { id, projectId, title, createdAt: ts },
        settings,
        null,
        undefined,
        undefined,
        { titleSource: 'user' },
      )
    }

    seedVisibleMessages(db, activeSessionId, [
      {
        role: 'user',
        content: 'Current session about OAuth',
        createdAt: '2026-12-20T12:00:00.000Z',
      },
    ])
    seedVisibleMessages(db, currentHitId, [
      {
        role: 'user',
        content: '设计登录与 OAuth PKCE 刷新令牌单飞锁',
        createdAt: '2026-12-20T11:28:00.000Z',
      },
      {
        role: 'assistant',
        content: 'SECRET_SILENT_CLARIFICATION_MARKER_999 静默澄清',
        createdAt: '2026-12-20T11:29:00.000Z',
        delegationId: randomUUID(),
        roleId: 'lead',
      },
      {
        role: 'assistant',
        content: 'HIDDEN_INVISIBLE_MARKER_888',
        createdAt: '2026-12-20T11:29:30.000Z',
        isVisible: false,
      },
      {
        role: 'assistant',
        content: '已完成单飞刷新锁与 nonce 校验',
        createdAt: '2026-12-20T11:30:00.000Z',
      },
    ])
    seedVisibleMessages(db, archivedSessionId, [
      { role: 'user', content: 'Archived OAuth details', createdAt: '2026-12-20T11:40:00.000Z' },
    ])
    seedVisibleMessages(db, otherHitId, [
      {
        role: 'user',
        content: 'Stripe webhook 登录态校验与幂等队列',
        createdAt: '2026-12-20T11:20:00.000Z',
      },
    ])
    seedVisibleMessages(db, archivedProjSessionId, [
      { role: 'user', content: 'Legacy OAuth details', createdAt: '2026-12-20T11:10:00.000Z' },
    ])

    // Seed a Side-Chat with visible history to confirm it is excluded.
    const sideChatReceipt = db.conversationRepository.createSideChat({
      origin: 'btw',
      operationId: randomUUID(),
      parentSessionId: activeSessionId,
      initialTitleHint: 'Side-Chat OAuth Scratch',
    })
    seedVisibleMessages(db, sideChatReceipt.sideChat.id, [
      { role: 'user', content: 'Side-chat OAuth notes', createdAt: '2026-12-20T11:50:00.000Z' },
    ])

    // Archive one session and one project.
    db.sessionRepository.archive(archivedSessionId)
    db.projectCatalogRepository.archive(archivedProjectId, '2026-12-20T11:56:00.000Z')

    for (let i = 0; i < 10; i += 1) {
      if (db.searchRepository.runBackfillBatch({ maxRows: 500 }).done) break
    }

    // 1. Empty query: grouped by Current vs Other, strictly live non-empty root sessions excluding self.
    const recent = db.sessionRepository.searchConversationMentions({
      projectId: pactProjectId,
      activeSessionId,
      query: '',
    })
    expect(recent.currentProjectHits.map((h) => h.sessionId)).toEqual([currentHitId])
    expect(recent.otherProjectHits.map((h) => h.sessionId)).toEqual([otherHitId])
    expect(recent.currentProjectHits[0]?.messageCount).toBe(2)

    // 2. FTS5 (>= 3 codepoints): matches across projects, never matches silent clarification or invisible messages.
    const ftsHit = db.sessionRepository.searchConversationMentions({
      projectId: pactProjectId,
      activeSessionId,
      query: 'webhook',
    })
    expect(ftsHit.currentProjectHits).toEqual([])
    expect(ftsHit.otherProjectHits.map((h) => h.sessionId)).toEqual([otherHitId])

    const silentLeak = db.sessionRepository.searchConversationMentions({
      projectId: pactProjectId,
      activeSessionId,
      query: 'SECRET_SILENT_CLARIFICATION_MARKER_999',
    })
    expect(silentLeak.currentProjectHits).toEqual([])
    expect(silentLeak.otherProjectHits).toEqual([])

    const hiddenLeak = db.sessionRepository.searchConversationMentions({
      projectId: pactProjectId,
      activeSessionId,
      query: 'HIDDEN_INVISIBLE_MARKER_888',
    })
    expect(hiddenLeak.currentProjectHits).toEqual([])
    expect(hiddenLeak.otherProjectHits).toEqual([])

    // 3. Short query (< 3 codepoints, e.g. 2-char Chinese "登录"): hits both projects via bounded subquery path.
    const shortHit = db.sessionRepository.searchConversationMentions({
      projectId: pactProjectId,
      activeSessionId,
      query: '登录',
    })
    expect(shortHit.currentProjectHits.map((h) => h.sessionId)).toEqual([currentHitId])
    expect(shortHit.otherProjectHits.map((h) => h.sessionId)).toEqual([otherHitId])
  })

  it('builds depth-1 bounded snapshots with Plan excerpt, emoji preClipped truncation, 24 KiB multi-snapshot budget, and full ConversationRepository persistence', async () => {
    const db = await openMemoryDb()
    const settings = defaultSettings()
    const pactProjectId = randomUUID()
    const otherProjectId = randomUUID()
    db.projectCatalogRepository.add({
      id: pactProjectId,
      name: 'Pact',
      directoryPath: '/fixture/pact',
      kind: 'git',
      createdAt: '2026-12-20T08:00:00.000Z',
    })
    db.projectCatalogRepository.add({
      id: otherProjectId,
      name: 'Billing-Service',
      directoryPath: '/fixture/billing',
      kind: 'git',
      createdAt: '2026-12-20T08:01:00.000Z',
    })

    const activeSessionId = randomUUID()
    const refSessionId = randomUUID()
    const emojiSessionId = randomUUID()
    for (const [id, projectId, title] of [
      [activeSessionId, pactProjectId, 'Active Session'],
      [refSessionId, otherProjectId, 'Referenced Auth Plan'],
      [emojiSessionId, pactProjectId, 'Emoji Long Session'],
    ] as const) {
      db.sessionRepository.create(
        {
          id,
          projectId,
          title,
          createdAt: '2026-12-20T09:00:00.000Z',
        },
        settings,
        null,
        undefined,
        undefined,
        { titleSource: 'user' },
      )
    }

    // Seed referenced session with a nested conversationAttachmentsJson that MUST NOT be expanded (depth-1 invariant).
    const nestedFake: ConversationAttachmentSnapshot[] = [
      {
        sessionId: randomUUID(),
        projectId: pactProjectId,
        projectName: 'Pact',
        isCurrentProject: true,
        title: 'NESTED_DEPTH_2_SHOULD_NOT_APPEAR',
        leadAgentId: 'claude',
        updatedAt: '2026-12-20T08:30:00.000Z',
        messageCount: 1,
        includedMessageCount: 1,
        omittedMessageCount: 0,
        messages: [
          {
            sequence: 1,
            role: 'user',
            authorLabel: 'user',
            content: 'NESTED_SECRET_BODY',
            truncated: false,
          },
        ],
        truncated: false,
        capturedAt: '2026-12-20T08:31:00.000Z',
      },
    ]
    const refMsgIds = seedVisibleMessages(db, refSessionId, [
      {
        role: 'user',
        content: 'Outline PKCE token rotation invariants',
        createdAt: '2026-12-20T09:01:00.000Z',
        conversationAttachmentsJson: JSON.stringify(nestedFake),
      },
      {
        role: 'assistant',
        content: 'Single-flight refresh lock + state/nonce verification',
        createdAt: '2026-12-20T09:02:00.000Z',
      },
    ])

    // Attach Plan v2 to refSessionId.
    const planDocId = randomUUID()
    const planRunId = randomUUID()
    const planText = '## Plan v2\n1. Single-flight refresh lock.\n2. Revoke on invalid_grant.'
    const planBytes = Buffer.byteLength(planText, 'utf8')
    const planSha = createHash('sha256').update(planText).digest('hex')
    const nowIso = '2026-12-20T09:02:30.000Z'
    db.drizzle
      .insert(conversationBodyInputs)
      .values({
        id: planDocId,
        sessionId: refSessionId,
        clientMessageId: refMsgIds[1]!,
        committedMessageId: refMsgIds[1]!,
        ownerKey: 'plan-owner',
        purpose: 'collaboration',
        bytes: planBytes,
        chars: planText.length,
        parts: 1,
        sealed: true,
        hash: planSha,
        createdAt: nowIso,
        updatedAt: nowIso,
      })
      .run()
    db.drizzle
      .insert(conversationBodyParts)
      .values({ inputId: planDocId, offset: 0, text: planText, endBytes: planBytes })
      .run()
    const task = collaborationTaskSchema.parse({
      protocol: 'native-workflow-v1',
      id: randomUUID(),
      sessionId: refSessionId,
      kind: 'plan',
      stage: 'plan',
      status: 'complete',
      task: 'PKCE rotation',
      taskMessageId: refMsgIds[1]!,
      revision: 2,
      inputSequence: 2,
      handledInputSequence: 2,
      owner: 'claude',
      reviewer: 'codex',
      actor: 'claude',
      automation: 'paused',
      runId: planRunId,
      planVersion: 2,
      planReference: {
        version: 2,
        sourceRunId: planRunId,
        sourceMessageId: refMsgIds[1]!,
        document: { id: planDocId, bytes: planBytes, chars: planText.length, sha256: planSha },
      },
      discussionRounds: 1,
      reviewCycles: 1,
      repairAttempts: 0,
    })
    db.drizzle
      .insert(collaborationTasks)
      .values({
        id: task.id,
        sessionId: refSessionId,
        stateJson: JSON.stringify(task),
        ledgerRevision: 2,
        inputSequence: 2,
        processedWatermark: 2,
        active: false,
        updatedAt: nowIso,
      })
      .run()

    // Seed emoji message > 8,192 Unicode code points to verify SQL `preClipped` (Finding 7c).
    const longEmojiBody = '🚀'.repeat(8_250)
    seedVisibleMessages(db, emojiSessionId, [
      { role: 'user', content: longEmojiBody, createdAt: '2026-12-20T09:05:00.000Z' },
    ])

    // Self-reference must be rejected.
    const selfRef = db.sessionRepository.buildConversationAttachmentSnapshot({
      activeProjectId: pactProjectId,
      activeSessionId,
      targetSessionId: activeSessionId,
    })
    expect(selfRef).toEqual({ status: 'unavailable', reason: 'self_reference' })

    const refSnap = db.sessionRepository.buildConversationAttachmentSnapshot({
      activeProjectId: pactProjectId,
      activeSessionId,
      targetSessionId: refSessionId,
    })
    expect(refSnap.status).toBe('available')
    if (refSnap.status !== 'available') return
    expect(refSnap.snapshot.isCurrentProject).toBe(false)
    expect(refSnap.snapshot.projectName).toBe('Billing-Service')
    expect(refSnap.snapshot.plan?.version).toBe(2)
    expect(refSnap.snapshot.plan?.excerpt).toContain('Single-flight refresh lock')
    expect(refSnap.snapshot.messages.map((m) => m.sequence)).toEqual([1, 2])
    const serialized = JSON.stringify(refSnap.snapshot)
    expect(serialized).not.toContain('NESTED_DEPTH_2_SHOULD_NOT_APPEAR')
    expect(serialized).not.toContain('NESTED_SECRET_BODY')
    expect(serialized).not.toContain('/fixture/billing')
    expect(serialized).not.toContain('permissionMode')

    const emojiSnap = db.sessionRepository.buildConversationAttachmentSnapshot({
      activeProjectId: pactProjectId,
      activeSessionId,
      targetSessionId: emojiSessionId,
    })
    expect(emojiSnap.status).toBe('available')
    if (emojiSnap.status !== 'available') return
    expect(emojiSnap.snapshot.truncated).toBe(true)
    expect(emojiSnap.snapshot.messages[0]?.truncated).toBe(true)

    // 3 large snapshots fit strictly within the 24 KiB JSON budget.
    const fitted = fitConversationSnapshotsJsonBudget([
      { ...emojiSnap.snapshot, sessionId: randomUUID() },
      { ...emojiSnap.snapshot, sessionId: randomUUID() },
      { ...emojiSnap.snapshot, sessionId: randomUUID() },
    ])
    expect(Buffer.byteLength(JSON.stringify(fitted), 'utf8')).toBeLessThanOrEqual(
      MAX_CONVERSATION_ATTACHMENTS_JSON_BYTES,
    )

    // Persist attachment-only user message in activeSessionId and verify window + timeline projection.
    const begun = db.conversationRepository.beginRun({
      sessionId: activeSessionId,
      clientMessageId: randomUUID(),
      content: '',
      agentId: 'claude',
      route: { type: 'primary' },
      expectedCommentsRevision: 0,
      commentIds: [],
      settingsRevision: 1,
      model: 'claude-sonnet-4-6',
      effort: 'medium',
      conversationAttachmentSnapshots: [refSnap.snapshot],
    })
    const createdEntry = begun.patch.messages.find(
      (entry) => entry.message.id === begun.run.userMessageId,
    )
    expect(createdEntry?.message.conversationAttachments).toHaveLength(1)
    expect(createdEntry?.message.conversationAttachments?.[0]?.sessionId).toBe(refSessionId)

    const page = db.conversationRepository.readPage({
      sessionId: activeSessionId,
      scope: 'messages',
    })
    if (page.scope !== 'messages') throw new Error('Expected messages scope')
    const storedEntry = page.messages.find((item) => item.message.id === begun.run.userMessageId)
    expect(storedEntry?.kind).toBe('complete')
    if (storedEntry?.kind !== 'complete') throw new Error('Expected complete message')
    expect(storedEntry.message.conversationAttachments?.[0]?.plan?.version).toBe(2)

    const timeline = db.conversationRepository.readPage({
      sessionId: activeSessionId,
      scope: 'timeline',
    })
    if (timeline.scope !== 'timeline') throw new Error('Expected timeline scope')
    expect(timeline.turns[0]?.promptKind).toBe('conversation')
  })
})
