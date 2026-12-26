import { eq } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { defaultBuiltInAdvisorRole, LEAD_ROLE_ID, type SessionRoleInput } from '@pact/contracts'

import { forkResponse } from './conversation-fork.js'
import { HANDOFF_SOURCE_IDS_BYTES } from './conversation-repository/types.js'
import { PactDatabase } from './pact-database.js'
import { agentRuns, conversationMessages, nativeAgentContexts } from './schema/index.js'

const migrationsFolder = resolve(import.meta.dirname, '../drizzle')
const databases: PactDatabase[] = []
const now = '2026-12-22T06:00:00.000Z'

afterEach(() => {
  for (const db of databases.splice(0)) db.close()
})

async function openFixture(extraRoles: SessionRoleInput[] = []) {
  const db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
  databases.push(db)
  const projectId = randomUUID()
  const sessionId = randomUUID()
  db.projectCatalogRepository.add({
    id: projectId,
    name: 'Bounded Handoff Project',
    directoryPath: '/tmp/pact-bounded-handoff',
    kind: 'git',
    createdAt: now,
  })
  db.sessionRepository.create(
    { id: sessionId, projectId, title: 'Bounded Handoff Session', createdAt: now },
    {
      lead: { agentId: 'claude', model: null, effort: null, speed: 'native' },
      roles: [defaultBuiltInAdvisorRole('codex'), ...extraRoles],
    },
  )
  return { db, projectId, sessionId }
}

function seedAcceptedTurns(
  db: PactDatabase,
  sessionId: string,
  options: {
    count: number
    startSequence: number
    agentId: 'claude' | 'codex' | 'agy'
    roleId: string
    nativeSessionId: string
    bindingGeneration: number
    bodyBytes: number
    markerPrefix: string
  },
): Array<{ userMsgId: string; assistantMsgId: string; runId: string; userSeq: number }> {
  const created: Array<{
    userMsgId: string
    assistantMsgId: string
    runId: string
    userSeq: number
  }> = []
  const pad = 'A'.repeat(Math.max(0, options.bodyBytes - 64))
  const msgBatch: Array<typeof conversationMessages.$inferInsert> = []
  const runBatch: Array<typeof agentRuns.$inferInsert> = []
  for (let i = 0; i < options.count; i += 1) {
    const userSeq = options.startSequence + i * 2
    const assistantSeq = userSeq + 1
    const runId = randomUUID()
    const userMsgId = randomUUID()
    const assistantMsgId = randomUUID()
    created.push({ userMsgId, assistantMsgId, runId, userSeq })
    msgBatch.push(
      {
        id: userMsgId,
        sessionId,
        runId,
        role: 'user',
        agentId: options.agentId,
        roleId: options.roleId,
        roleSlug: options.roleId === LEAD_ROLE_ID ? 'lead' : 'writer',
        state: 'complete',
        content: `${options.markerPrefix}-user-${i} ${pad.slice(0, 64)}`,
        sequence: userSeq,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: assistantMsgId,
        sessionId,
        runId,
        role: 'assistant',
        agentId: options.agentId,
        roleId: options.roleId,
        roleSlug: options.roleId === LEAD_ROLE_ID ? 'lead' : 'writer',
        state: 'complete',
        content: `${options.markerPrefix}-reply-${i} ${pad}`,
        sequence: assistantSeq,
        createdAt: now,
        updatedAt: now,
      },
    )
    runBatch.push({
      id: runId,
      sessionId,
      userMessageId: userMsgId,
      agentId: options.agentId,
      roleId: options.roleId,
      roleSlug: options.roleId === LEAD_ROLE_ID ? 'lead' : 'writer',
      roleDisplayName: options.roleId === LEAD_ROLE_ID ? 'Lead' : 'Writer',
      roleCapability: 'write',
      rolePersistence: 'persistent',
      contextMode: 'incremental_handoff',
      turnWriteAccess: 'write',
      status: 'completed',
      attemptCount: 1,
      nativeEffectsState: 'settled',
      nativeSessionId: options.nativeSessionId,
      nativeTurnId: `turn-${options.markerPrefix}-${i}`,
      bindingGeneration: options.bindingGeneration,
      settingsRevision: 1,
      permissionMode: 'ask',
      handoffSourceIds: '[]',
      handoffMessageCount: 0,
      createdAt: now,
      updatedAt: now,
    })
    if (msgBatch.length >= 100) {
      db.drizzle.insert(conversationMessages).values(msgBatch.splice(0)).run()
      db.drizzle.insert(agentRuns).values(runBatch.splice(0)).run()
    }
  }
  if (msgBatch.length > 0) {
    db.drizzle.insert(conversationMessages).values(msgBatch).run()
    db.drizzle.insert(agentRuns).values(runBatch).run()
  }
  return created
}

describe('P0.2 bounded incremental handoff, L2 session_history alignment, M3 preview & Fork safety', () => {
  it('H3: switches Lead CLI cleanly on a >9.5 MiB / 1,100-message session with bounded sourceRefs and readable L2 session_history', async () => {
    const { db, sessionId } = await openFixture()
    const repo = db.conversationRepository

    db.drizzle
      .insert(nativeAgentContexts)
      .values({
        sessionId,
        roleId: LEAD_ROLE_ID,
        agentId: 'claude',
        nativeSessionId: 'claude-native-long',
        bindingGeneration: 1,
        continuationState: 'ready',
        state: 'active',
        workspaceSyncJournalSeq: -1,
        updatedAt: now,
      })
      .run()

    // 550 turns = 1,100 messages * ~18 KiB assistant reply => ~10 MiB cumulative history (> 8 MiB HANDOFF_SAFETY_BYTES).
    const turns = seedAcceptedTurns(db, sessionId, {
      count: 550,
      startSequence: 0,
      agentId: 'claude',
      roleId: LEAD_ROLE_ID,
      nativeSessionId: 'claude-native-long',
      bindingGeneration: 1,
      bodyBytes: 18_500,
      markerPrefix: 'long-claude',
    })

    // Switch Lead CLI from claude -> codex.
    const current = db.sessionRepository.find(sessionId)!
    db.sessionRepository.saveSettings(sessionId, {
      lead: { ...current.settings.lead, agentId: 'codex', model: null, effort: null },
      roles: current.settings.roles
        .filter((r) => !r.retiredAt)
        .map((r) => ({
          id: r.id,
          slug: r.slug,
          isBuiltin: r.isBuiltin,
          displayName: r.displayName,
          specialty: r.specialty,
          capability: r.capability,
          agentId: r.agentId,
          model: r.model,
          effort: r.effort,
          speed: r.speed ?? 'native',
          instructions: r.instructions,
          position: r.position,
        })),
    })

    const range = repo.handoffRange(sessionId, 'codex', LEAD_ROLE_ID, 'persistent')
    expect(range.afterSequence).toBe(-1)
    expect(range.throughSequence).toBe(1099)

    let omittedEarlier = 0
    const bundles = []
    for await (const bundle of repo.readHandoffSources(
      sessionId,
      'codex',
      range.afterSequence,
      range.throughSequence,
      new AbortController().signal,
      undefined,
      false,
      LEAD_ROLE_ID,
      'persistent',
      undefined,
      (omitted) => {
        omittedEarlier = omitted
      },
    )) {
      bundles.push(bundle)
    }

    expect(bundles.length).toBe(48)
    expect(omittedEarlier).toBe(1052)
    expect(bundles.length + omittedEarlier).toBe(1100)

    const sourceRefs = []
    for (const b of bundles) {
      sourceRefs.push({
        id: b.messageId,
        revision: b.contentRevision,
        digest: b.digest,
        ...(b.contextVersion ? { contextVersion: b.contextVersion } : {}),
      })
    }
    expect(Buffer.byteLength(JSON.stringify(sourceRefs), 'utf8')).toBeLessThan(
      HANDOFF_SOURCE_IDS_BYTES,
    )

    // Begin and complete the first Codex Lead turn using the bounded sourceRefs.
    const updatedSession = db.sessionRepository.find(sessionId)!
    const codexRun = repo.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Continue after long switch',
      agentId: 'codex',
      roleId: LEAD_ROLE_ID,
      roleSlug: 'lead',
      roleDisplayName: 'Lead',
      roleCapability: 'write',
      rolePersistence: 'persistent',
      turnWriteAccess: 'write',
      settingsRevision: updatedSession.settingsRevision,
      model: null,
      effort: null,
      commentIds: [],
      expectedCommentsRevision: repo.read(sessionId).commentsRevision,
      handoffSourceRefs: sourceRefs,
    })
    repo.applyEvent(sessionId, codexRun.run.id, {
      type: 'session.started',
      agentId: 'codex',
      nativeSessionId: 'codex-native-after-switch',
    })
    repo.applyEvent(sessionId, codexRun.run.id, {
      type: 'turn.started',
      agentId: 'codex',
      turnId: 'codex-turn-1',
    })
    repo.applyEvent(sessionId, codexRun.run.id, {
      type: 'text.completed',
      agentId: 'codex',
      turnId: 'codex-turn-1',
      outputId: 'codex-out-1',
      text: 'Codex carried on smoothly.',
    })
    repo.applyEvent(sessionId, codexRun.run.id, {
      type: 'turn.completed',
      agentId: 'codex',
      turnId: 'codex-turn-1',
      outcome: 'completed',
    })
    repo.recordNativeEffects(codexRun.run.id, 'settled')

    // Verify an early omitted message (#5) is still readable in full via L2 readSessionHistory!
    const earlyTurn = turns[5]!
    const readEarly = repo.readSessionHistory(
      { sessionId, throughSequence: range.throughSequence },
      {
        runId: codexRun.run.id,
        grant: randomUUID(),
        source: 'session_history',
        part: 'message',
        messageId: earlyTurn.assistantMsgId,
        offset: 0,
      },
    )
    expect(readEarly.kind).toBe('text')
    if (readEarly.kind !== 'text') throw new Error('Expected text read result')
    expect(readEarly.text).toContain('long-claude-reply-5')

    // Verify Fork deliveryCursor works cleanly after a bounded post-switch Lead run!
    const codexReplySeq = db.drizzle
      .select({ sequence: conversationMessages.sequence })
      .from(conversationMessages)
      .where(eq(conversationMessages.runId, codexRun.run.id))
      .all()
      .map((r) => r.sequence)
      .reduce((maxSeq, seq) => Math.max(maxSeq, seq), -1)
    const forked = forkResponse(db.drizzle, codexRun.run.id, codexReplySeq)
    const codexUserSeq = repo.messageMetadata(codexRun.run.userMessageId, sessionId)!.sequence
    expect(forked.deliveryCursor).toBeGreaterThanOrEqual(codexUserSeq)
    expect(forked.responseHash).toMatch(/^[a-f0-9]{64}$/u)
  })

  it('H3: persistent Write Role direct @writer turn succeeds after >9 MiB Lead gap and brief_on_demand runs', async () => {
    const writerRoleId = randomUUID()
    const writerRole: SessionRoleInput = {
      id: writerRoleId,
      slug: 'writer',
      isBuiltin: false,
      displayName: 'Writer',
      specialty: 'Backend edits',
      capability: 'write',
      writeScope: ['packages/**'],
      agentId: 'codex',
      model: null,
      effort: null,
      speed: 'native',
      instructions: 'Implement cleanly.',
      position: 1,
    }
    const { db, sessionId } = await openFixture([writerRole])
    const repo = db.conversationRepository

    db.drizzle
      .insert(nativeAgentContexts)
      .values({
        sessionId,
        roleId: writerRoleId,
        agentId: 'codex',
        nativeSessionId: 'writer-native-1',
        bindingGeneration: 1,
        continuationState: 'ready',
        state: 'active',
        workspaceSyncJournalSeq: -1,
        updatedAt: now,
      })
      .run()

    // Early direct @writer turn at seq 0..1.
    seedAcceptedTurns(db, sessionId, {
      count: 1,
      startSequence: 0,
      agentId: 'codex',
      roleId: writerRoleId,
      nativeSessionId: 'writer-native-1',
      bindingGeneration: 1,
      bodyBytes: 512,
      markerPrefix: 'writer-initial',
    })

    // 520 subsequent Lead turns (>9.5 MiB) while @writer had no incremental_handoff turns.
    seedAcceptedTurns(db, sessionId, {
      count: 520,
      startSequence: 2,
      agentId: 'claude',
      roleId: LEAD_ROLE_ID,
      nativeSessionId: 'claude-lead-1',
      bindingGeneration: 1,
      bodyBytes: 18_500,
      markerPrefix: 'lead-gap',
    })

    const range = repo.handoffRange(sessionId, 'codex', writerRoleId, 'persistent')
    expect(range.afterSequence).toBe(0)
    expect(range.throughSequence).toBeGreaterThan(1000)

    const bundles = []
    for await (const bundle of repo.readHandoffSources(
      sessionId,
      'codex',
      range.afterSequence,
      range.throughSequence,
      new AbortController().signal,
      undefined,
      false,
      writerRoleId,
      'persistent',
    )) {
      bundles.push(bundle)
    }
    expect(bundles.length).toBeGreaterThan(0)
    expect(bundles.length).toBeLessThanOrEqual(48)
  })

  it('L2: excludes unaccepted, context_limit, and unknown_delivery turns from readSessionHistory while enforcing revision_changed', async () => {
    const { db, sessionId } = await openFixture()
    const repo = db.conversationRepository

    // 1. Valid accepted turn (seq 0..1)
    const [acceptedTurn] = seedAcceptedTurns(db, sessionId, {
      count: 1,
      startSequence: 0,
      agentId: 'claude',
      roleId: LEAD_ROLE_ID,
      nativeSessionId: 'claude-1',
      bindingGeneration: 1,
      bodyBytes: 128,
      markerPrefix: 'valid-turn',
    })

    // 2. Unaccepted user + assistant run (nativeTurnId = null)
    const unacceptedRunId = randomUUID()
    const unacceptedUserId = randomUUID()
    const unacceptedAsstId = randomUUID()
    db.drizzle
      .insert(conversationMessages)
      .values([
        {
          id: unacceptedUserId,
          sessionId,
          runId: unacceptedRunId,
          role: 'user',
          state: 'complete',
          content: 'unaccepted-secret-user',
          sequence: 2,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: unacceptedAsstId,
          sessionId,
          runId: unacceptedRunId,
          role: 'assistant',
          agentId: 'claude',
          state: 'complete',
          content: 'unaccepted-secret-reply',
          sequence: 3,
          createdAt: now,
          updatedAt: now,
        },
      ])
      .run()
    db.drizzle
      .insert(agentRuns)
      .values({
        id: unacceptedRunId,
        sessionId,
        userMessageId: unacceptedUserId,
        agentId: 'claude',
        roleId: LEAD_ROLE_ID,
        roleSlug: 'lead',
        roleDisplayName: 'Lead',
        roleCapability: 'write',
        rolePersistence: 'persistent',
        contextMode: 'incremental_handoff',
        turnWriteAccess: 'write',
        status: 'failed',
        attemptCount: 1,
        nativeTurnId: null,
        bindingGeneration: 1,
        settingsRevision: 1,
        permissionMode: 'ask',
        handoffSourceIds: '[]',
        handoffMessageCount: 0,
        createdAt: now,
        updatedAt: now,
      })
      .run()

    // 3. context_limit failed run & unknown_delivery failed run (even with nativeTurnId set)
    for (const [offset, kind] of [
      [4, 'context_limit'],
      [6, 'unknown_delivery'],
    ] as const) {
      const failRunId = randomUUID()
      const failUserId = randomUUID()
      const failAsstId = randomUUID()
      db.drizzle
        .insert(conversationMessages)
        .values([
          {
            id: failUserId,
            sessionId,
            runId: failRunId,
            role: 'user',
            state: 'complete',
            content: `${kind}-user`,
            sequence: offset,
            createdAt: now,
            updatedAt: now,
          },
          {
            id: failAsstId,
            sessionId,
            runId: failRunId,
            role: 'assistant',
            agentId: 'claude',
            state: 'complete',
            content: `${kind}-reply`,
            sequence: offset + 1,
            createdAt: now,
            updatedAt: now,
          },
        ])
        .run()
      db.drizzle
        .insert(agentRuns)
        .values({
          id: failRunId,
          sessionId,
          userMessageId: failUserId,
          agentId: 'claude',
          roleId: LEAD_ROLE_ID,
          roleSlug: 'lead',
          roleDisplayName: 'Lead',
          roleCapability: 'write',
          rolePersistence: 'persistent',
          contextMode: 'incremental_handoff',
          turnWriteAccess: 'write',
          status: 'failed',
          attemptCount: 1,
          failureKind: kind,
          nativeTurnId: `turn-${kind}`,
          bindingGeneration: 1,
          settingsRevision: 1,
          permissionMode: 'ask',
          handoffSourceIds: '[]',
          handoffMessageCount: 0,
          createdAt: now,
          updatedAt: now,
        })
        .run()
    }

    const scope = { sessionId, throughSequence: 10 }
    const catalog = repo.readSessionHistory(scope, {
      runId: randomUUID(),
      grant: randomUUID(),
      source: 'session_history',
      part: 'catalog',
      offset: 0,
    })
    expect(catalog.kind).toBe('catalog')
    if (catalog.kind !== 'catalog') throw new Error('Expected catalog result')
    expect(catalog.rows.map((r) => r.messageId).toSorted()).toEqual(
      [acceptedTurn!.userMsgId, acceptedTurn!.assistantMsgId].toSorted(),
    )

    // Direct message reads of unaccepted / context_limit / unknown_delivery rows must throw unauthorized.
    expect(() =>
      repo.readSessionHistory(scope, {
        runId: randomUUID(),
        grant: randomUUID(),
        source: 'session_history',
        part: 'message',
        messageId: unacceptedUserId,
        offset: 0,
      }),
    ).toThrow(/unauthorized/u)
    expect(() =>
      repo.readSessionHistory(scope, {
        runId: randomUUID(),
        grant: randomUUID(),
        source: 'session_history',
        part: 'message',
        messageId: unacceptedAsstId,
        offset: 0,
      }),
    ).toThrow(/unauthorized/u)

    // Stale revision check on valid message throws revision_changed.
    expect(() =>
      repo.readSessionHistory(scope, {
        runId: randomUUID(),
        grant: randomUUID(),
        source: 'session_history',
        part: 'message',
        messageId: acceptedTurn!.assistantMsgId,
        revision: 99,
        offset: 0,
      }),
    ).toThrow(/revision_changed/u)
  })

  it('M3: oversized >2 MiB newest message emits a verifiable 64-hex SHA-256 bounded_preview_v1 ref that round-trips readRunHandoff', async () => {
    const { db, sessionId } = await openFixture()
    const repo = db.conversationRepository

    const giantContent = 'HEADER-BEGIN-' + 'X'.repeat(2_000_000) + '-END'
    const firstRun = repo.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Generate giant output',
      agentId: 'claude',
      roleId: LEAD_ROLE_ID,
      roleSlug: 'lead',
      roleDisplayName: 'Lead',
      roleCapability: 'write',
      rolePersistence: 'persistent',
      turnWriteAccess: 'write',
      settingsRevision: 1,
      model: null,
      effort: null,
      commentIds: [],
      expectedCommentsRevision: repo.read(sessionId).commentsRevision,
    })
    repo.applyEvent(sessionId, firstRun.run.id, {
      type: 'session.started',
      agentId: 'claude',
      nativeSessionId: 'claude-giant',
    })
    repo.applyEvent(sessionId, firstRun.run.id, {
      type: 'turn.started',
      agentId: 'claude',
      turnId: 'turn-giant',
    })
    repo.applyEvent(sessionId, firstRun.run.id, {
      type: 'text.completed',
      agentId: 'claude',
      turnId: 'turn-giant',
      outputId: 'out-giant',
      text: giantContent,
    })
    repo.applyEvent(sessionId, firstRun.run.id, {
      type: 'turn.completed',
      agentId: 'claude',
      turnId: 'turn-giant',
      outcome: 'completed',
    })
    repo.recordNativeEffects(firstRun.run.id, 'settled')

    const giantReplyId = db.drizzle
      .select({ id: conversationMessages.id })
      .from(conversationMessages)
      .where(eq(conversationMessages.runId, firstRun.run.id))
      .all()
      .find((m) => m.id !== firstRun.run.userMessageId)!.id

    // Switch Lead CLI from claude -> codex so native context resets and readHandoffSources picks up the oversized reply.
    const currentBeforeM3 = db.sessionRepository.find(sessionId)!
    const activeRoles: SessionRoleInput[] = []
    for (const r of currentBeforeM3.settings.roles) {
      if (r.retiredAt) continue
      activeRoles.push({
        id: r.id,
        slug: r.slug,
        isBuiltin: r.isBuiltin,
        displayName: r.displayName,
        specialty: r.specialty,
        capability: r.capability,
        ...(r.writeScope ? { writeScope: r.writeScope } : {}),
        agentId: r.agentId,
        model: r.model,
        effort: r.effort,
        speed: r.speed ?? 'native',
        instructions: r.instructions,
        position: r.position,
      })
    }
    db.sessionRepository.saveSettings(sessionId, {
      lead: { ...currentBeforeM3.settings.lead, agentId: 'codex', model: null, effort: null },
      roles: activeRoles,
    })

    const bundles = []
    for await (const bundle of repo.readHandoffSources(
      sessionId,
      'codex',
      -1,
      1,
      new AbortController().signal,
      undefined,
      false,
      LEAD_ROLE_ID,
      'persistent',
    )) {
      bundles.push(bundle)
    }

    expect(bundles).toHaveLength(1)
    const previewBundle = bundles[0]!
    expect(previewBundle.messageId).toBe(giantReplyId)
    expect(previewBundle.digest).toMatch(/^[a-f0-9]{64}$/u)
    expect(previewBundle.contextVersion).toBe('bounded_preview_v1')
    expect(previewBundle.content).toContain('HEADER-BEGIN-')
    expect(Buffer.byteLength(previewBundle.content, 'utf8')).toBeLessThanOrEqual(32 * 1024)

    const switchedM3 = db.sessionRepository.find(sessionId)!
    const nextRun = repo.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Follow up after giant reply',
      agentId: 'codex',
      roleId: LEAD_ROLE_ID,
      roleSlug: 'lead',
      roleDisplayName: 'Lead',
      roleCapability: 'write',
      rolePersistence: 'persistent',
      turnWriteAccess: 'write',
      settingsRevision: switchedM3.settingsRevision,
      model: null,
      effort: null,
      commentIds: [],
      expectedCommentsRevision: repo.read(sessionId).commentsRevision,
      handoffSourceRefs: [
        {
          id: previewBundle.messageId,
          revision: previewBundle.contentRevision,
          digest: previewBundle.digest,
          ...(previewBundle.contextVersion ? { contextVersion: previewBundle.contextVersion } : {}),
        },
      ],
    })
    const reread = await repo.readRunHandoff(nextRun.run.id, new AbortController().signal)
    expect(reread).toHaveLength(1)
    expect(reread[0]!.digest).toBe(previewBundle.digest)
    expect(reread[0]!.content).toBe(previewBundle.content)
  })

  it('Opus-F1: counts hydration-dropped JSON-escaped rows in onTailSelected omittedEarlierCount with zero uncounted drops', async () => {
    const { db, sessionId } = await openFixture()
    const repo = db.conversationRepository

    // Seed 24 turns = 48 messages (~24 KiB raw per assistant reply full of quotes & newlines => ~48 KiB JSON-escaped).
    // Raw byte estimate stays well under 1.5 MiB (~600 KiB), but JSON hydration breaks at 1.5 MiB!
    const heavyEscape = '"\n'.repeat(12_000)
    const msgBatch: Array<typeof conversationMessages.$inferInsert> = []
    const runBatch: Array<typeof agentRuns.$inferInsert> = []
    for (let i = 0; i < 24; i += 1) {
      const userSeq = i * 2
      const asstSeq = userSeq + 1
      const runId = randomUUID()
      const userMsgId = randomUUID()
      const asstMsgId = randomUUID()
      msgBatch.push(
        {
          id: userMsgId,
          sessionId,
          runId,
          role: 'user',
          agentId: 'claude',
          roleId: LEAD_ROLE_ID,
          roleSlug: 'lead',
          state: 'complete',
          content: `User ${i} ${heavyEscape}`,
          sequence: userSeq,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: asstMsgId,
          sessionId,
          runId,
          role: 'assistant',
          agentId: 'claude',
          roleId: LEAD_ROLE_ID,
          roleSlug: 'lead',
          state: 'complete',
          content: `Reply ${i} ${heavyEscape}`,
          sequence: asstSeq,
          createdAt: now,
          updatedAt: now,
        },
      )
      runBatch.push({
        id: runId,
        sessionId,
        userMessageId: userMsgId,
        agentId: 'claude',
        roleId: LEAD_ROLE_ID,
        roleSlug: 'lead',
        roleDisplayName: 'Lead',
        roleCapability: 'write',
        rolePersistence: 'persistent',
        contextMode: 'incremental_handoff',
        turnWriteAccess: 'write',
        status: 'completed',
        attemptCount: 1,
        nativeEffectsState: 'settled',
        nativeSessionId: 'claude-escaped-1',
        nativeTurnId: `turn-esc-${i}`,
        bindingGeneration: 1,
        settingsRevision: 1,
        permissionMode: 'ask',
        handoffSourceIds: '[]',
        handoffMessageCount: 0,
        createdAt: now,
        updatedAt: now,
      })
    }
    db.drizzle.insert(conversationMessages).values(msgBatch).run()
    db.drizzle.insert(agentRuns).values(runBatch).run()

    let callbackCalls = 0
    let omittedReported = -1
    const bundles = []
    for await (const bundle of repo.readHandoffSources(
      sessionId,
      'codex',
      -1,
      47,
      new AbortController().signal,
      undefined,
      false,
      LEAD_ROLE_ID,
      'persistent',
      undefined,
      (omitted) => {
        callbackCalls += 1
        omittedReported = omitted
      },
    )) {
      bundles.push(bundle)
    }

    expect(callbackCalls).toBe(1)
    expect(bundles.length).toBeLessThan(48)
    expect(omittedReported).toBeGreaterThan(0)
    expect(bundles.length + omittedReported).toBe(48)
  })

  it('E2E-caught regression: unsealed 600 KiB ordinary assistant message (>128 KiB markdown cap, <1.5 MiB tail cap) degrades cleanly to bounded_preview_v1 and round-trips beginRun + readRunHandoff', async () => {
    const { db, sessionId } = await openFixture()
    const repo = db.conversationRepository

    // Seed an unsealed 600 KiB assistant reply followed by a short recent reply.
    const bulk = seedAcceptedTurns(db, sessionId, {
      count: 1,
      startSequence: 0,
      agentId: 'claude',
      roleId: LEAD_ROLE_ID,
      nativeSessionId: 'claude-unsealed-600k',
      bindingGeneration: 1,
      bodyBytes: 600 * 1024,
      markerPrefix: 'UNSEALED-600K',
    })
    const recent = seedAcceptedTurns(db, sessionId, {
      count: 1,
      startSequence: 2,
      agentId: 'claude',
      roleId: LEAD_ROLE_ID,
      nativeSessionId: 'claude-unsealed-600k',
      bindingGeneration: 1,
      bodyBytes: 128,
      markerPrefix: 'RECENT-AFTER-600K',
    })
    db.drizzle
      .insert(nativeAgentContexts)
      .values({
        sessionId,
        roleId: LEAD_ROLE_ID,
        agentId: 'claude',
        nativeSessionId: 'claude-unsealed-600k',
        state: 'active',
        bindingGeneration: 1,
        continuationState: 'ready',
        updatedAt: now,
      })
      .run()

    const bundles = []
    for await (const bundle of repo.readHandoffSources(
      sessionId,
      'codex',
      -1,
      3,
      new AbortController().signal,
      undefined,
      false,
      LEAD_ROLE_ID,
      'persistent',
    )) {
      bundles.push(bundle)
    }

    const bulkBundle = bundles.find((b) => b.messageId === bulk[0]!.assistantMsgId)
    const recentBundle = bundles.find((b) => b.messageId === recent[0]!.assistantMsgId)
    expect(bulkBundle?.contextVersion).toBe('bounded_preview_v1')
    expect(bulkBundle?.digest).toMatch(/^[a-f0-9]{64}$/u)
    expect(recentBundle?.contextVersion).toBeUndefined()
    expect(recentBundle?.content).toContain('RECENT-AFTER-600K')

    const switched = db.sessionRepository.saveSettings(sessionId, {
      lead: { agentId: 'codex', model: null, effort: null, speed: 'native' },
      roles: [defaultBuiltInAdvisorRole('claude')],
    })

    const started = repo.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Switch Lead CLI to Codex after unsealed 600 KiB reply',
      expectedCommentsRevision: 0,
      commentIds: [],
      agentId: 'codex',
      roleId: LEAD_ROLE_ID,
      settingsRevision: switched.session.settingsRevision,
      model: null,
      effort: null,
      handoffSourceRefs: bundles.map((b) =>
        b.contextVersion
          ? {
              id: b.messageId,
              revision: b.contentRevision,
              digest: b.digest,
              contextVersion: b.contextVersion,
            }
          : {
              id: b.messageId,
              revision: b.contentRevision,
              digest: b.digest,
            },
      ),
    })

    const reread = await repo.readRunHandoff(started.run.id, new AbortController().signal)
    expect(reread.find((b) => b.messageId === bulk[0]!.assistantMsgId)?.contextVersion).toBe(
      'bounded_preview_v1',
    )
    expect(reread.find((b) => b.messageId === recent[0]!.assistantMsgId)?.content).toContain(
      'RECENT-AFTER-600K',
    )
  })

  it('Astra XHigh #6: excludes context_limit messages before searchSessionMessages limit and rejects concurrent ineligible source in freezeRunSources', async () => {
    const { db, sessionId } = await openFixture()
    const repo = db.conversationRepository

    // Seed an older accepted turn matching keyword "CANARY_SEARCH_X6".
    const older = seedAcceptedTurns(db, sessionId, {
      count: 1,
      startSequence: 0,
      agentId: 'claude',
      roleId: LEAD_ROLE_ID,
      nativeSessionId: 'claude-x6-1',
      bindingGeneration: 1,
      bodyBytes: 128,
      markerPrefix: 'CANARY_SEARCH_X6_VALID',
    })

    // Seed a newer context_limit turn ALSO matching "CANARY_SEARCH_X6".
    const failedRunId = randomUUID()
    const failedUserMsgId = randomUUID()
    db.drizzle
      .insert(conversationMessages)
      .values({
        id: failedUserMsgId,
        sessionId,
        runId: failedRunId,
        role: 'user',
        agentId: 'claude',
        roleId: LEAD_ROLE_ID,
        roleSlug: 'lead',
        state: 'complete',
        content: 'CANARY_SEARCH_X6_FAILED newer context limit turn',
        sequence: 2,
        createdAt: now,
        updatedAt: now,
      })
      .run()
    db.drizzle
      .insert(agentRuns)
      .values({
        id: failedRunId,
        sessionId,
        userMessageId: failedUserMsgId,
        agentId: 'claude',
        roleId: LEAD_ROLE_ID,
        roleSlug: 'lead',
        roleDisplayName: 'Lead',
        roleCapability: 'write',
        rolePersistence: 'persistent',
        contextMode: 'incremental_handoff',
        turnWriteAccess: 'write',
        status: 'failed',
        attemptCount: 1,
        dispatchPhase: 'accepted',
        nativeEffectsState: 'settled',
        failureKind: 'context_limit',
        nativeSessionId: 'claude-x6-1',
        nativeTurnId: 'turn-x6-fail',
        bindingGeneration: 1,
        settingsRevision: 1,
        permissionMode: 'ask',
        handoffSourceIds: '[]',
        handoffMessageCount: 0,
        createdAt: now,
        updatedAt: now,
      })
      .run()

    // With limit=1, newer context_limit row MUST NOT starve the older valid match!
    const searched = repo.searchSessionMessages(sessionId, 'CANARY_SEARCH_X6', { limit: 1 })
    expect(searched.hits.map((h) => h.messageId)).toEqual([older[0]!.assistantMsgId])

    // Concurrent failure before beginRun commit: freezeRunSources must reject the now-ineligible context_limit source.
    const currentSession = db.sessionRepository.find(sessionId)!
    expect(() =>
      repo.beginRun({
        sessionId,
        clientMessageId: randomUUID(),
        content: 'Should reject context_limit handoff ref',
        expectedCommentsRevision: 0,
        commentIds: [],
        agentId: 'claude',
        roleId: LEAD_ROLE_ID,
        settingsRevision: currentSession.settingsRevision,
        model: null,
        effort: null,
        handoffSourceRefs: [
          {
            id: failedUserMsgId,
            revision: 1,
            digest: 'a'.repeat(64),
          },
        ],
      }),
    ).toThrow(/outside the authorized handoff/u)
  })
})
