import { sql } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { serializeAgentPromptEnvelope } from '@pact/agent-runtime'
import {
  BUILTIN_ADVISOR_ROLE_ID,
  COLLABORATION_PAGE_BYTES,
  FROZEN_SOURCE_DOCUMENT_SLICE_BYTES,
  LEAD_ROLE_ID,
  SESSION_SEARCH_MAX_BYTES,
  defaultBuiltInAdvisorRole,
} from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'

import {
  CONTEXT_BROKER_L1_EXPANDED_BYTES,
  CONTEXT_BROKER_L1_MAX_BYTES,
  CONTEXT_BROKER_L1_MODERATE_BYTES,
  CONTEXT_BROKER_L1_TIGHT_BYTES,
  CrossAgentContextBroker,
  computeDynamicL1BudgetBytes,
} from './cross-agent-context-broker'
import { FrozenSourceReader } from './frozen-source-reader'
import { SessionControlToolBroker } from './session-control-tools'
import {
  BoundedSourceReadQueue,
  SourceReadQueueAbortedError,
  SourceReadQueueFullError,
} from './source-read-queue'

const openDbs: PactDatabase[] = []

afterEach(() => {
  for (const db of openDbs.splice(0)) db.close()
})

async function createSessionFixture() {
  const db = await PactDatabase.open({
    filePath: ':memory:',
    migrationsFolder: resolve(import.meta.dirname, '../../../../../packages/persistence/drizzle'),
  })
  openDbs.push(db)
  const projectId = randomUUID()
  const sessionId = randomUUID()
  const createdAt = new Date().toISOString()
  db.projectCatalogRepository.add({
    id: projectId,
    name: 'Context v2 Fixture',
    directoryPath: '/context-v2-fixture',
    kind: 'directory',
    createdAt,
  })
  const created = db.sessionRepository.create(
    { id: sessionId, projectId, title: 'Context v2 Session', createdAt },
    {
      lead: { agentId: 'claude', model: null, effort: null },
      roles: [defaultBuiltInAdvisorRole('codex')],
    },
  )
  return {
    db,
    projectId,
    sessionId: created.session.id,
    settingsRevision: created.session.settingsRevision,
  }
}

function currentCommentsRevision(db: PactDatabase, sessionId: string): number {
  const drafts = db.conversationRepository.readPage({ scope: 'drafts', sessionId })
  return drafts.scope === 'drafts' ? drafts.commentsRevision : 0
}

function appendCompletedLeadTurn(
  db: PactDatabase,
  sessionId: string,
  settingsRevision: number,
  userText: string,
  assistantText: string,
) {
  const clientMessageId = randomUUID()
  const started = db.conversationRepository.beginRun({
    sessionId,
    clientMessageId,
    content: userText,
    expectedCommentsRevision: currentCommentsRevision(db, sessionId),
    commentIds: [],
    agentId: 'claude',
    roleId: LEAD_ROLE_ID,
    roleSlug: LEAD_ROLE_ID,
    roleCapability: 'write',
    rolePersistence: 'persistent',
    turnWriteAccess: 'write',
    settingsRevision,
    model: null,
    effort: null,
    route: { type: 'primary', agentId: 'claude' },
  })
  const nativeSessionId = `claude-sess-${sessionId.slice(0, 8)}`
  const nativeTurnId = `turn-${started.run.id.slice(0, 8)}`
  db.conversationRepository.applyEvent(sessionId, started.run.id, {
    type: 'session.started',
    agentId: 'claude',
    nativeSessionId,
  })
  db.conversationRepository.applyEvent(sessionId, started.run.id, {
    type: 'turn.started',
    agentId: 'claude',
    turnId: nativeTurnId,
  })
  db.conversationRepository.applyEvent(sessionId, started.run.id, {
    type: 'text.completed',
    agentId: 'claude',
    turnId: nativeTurnId,
    outputId: `${started.run.id}:answer`,
    text: assistantText,
  })
  db.conversationRepository.applyEvent(sessionId, started.run.id, {
    type: 'turn.completed',
    agentId: 'claude',
    turnId: nativeTurnId,
    outcome: 'completed',
  })
  return { userMessageId: clientMessageId, runId: started.run.id }
}

describe('Phase 1 Context Engine v2', () => {
  it('fixes ephemeral_cold >8 MiB full-scan crash via bounded reverse-tail scan + initial request anchor', async () => {
    const f = await createSessionFixture()
    const repo = f.db.conversationRepository

    // Turn 0: initial user request anchor
    appendCompletedLeadTurn(
      f.db,
      f.sessionId,
      f.settingsRevision,
      'INITIAL GOAL: Redesign refresh token rotation without polling.',
      'Initial analysis noted.',
    )

    // Populate > 9 MiB total history across 18 large turns (exceeds 8 MiB HANDOFF_SAFETY_BYTES).
    const halfMeg = 'A'.repeat(520 * 1024)
    for (let i = 1; i <= 18; i += 1) {
      appendCompletedLeadTurn(
        f.db,
        f.sessionId,
        f.settingsRevision,
        `Turn ${i} prompt detail`,
        `Turn ${i} huge output: ${halfMeg}`,
      )
    }

    // Add a recent failed tool activity so recentActivitySummary picks it up.
    const latestMsgId = randomUUID()
    const latestStarted = repo.beginRun({
      sessionId: f.sessionId,
      clientMessageId: latestMsgId,
      content: 'Latest follow-up on refresh lock',
      expectedCommentsRevision: currentCommentsRevision(f.db, f.sessionId),
      commentIds: [],
      agentId: 'claude',
      roleId: LEAD_ROLE_ID,
      roleSlug: LEAD_ROLE_ID,
      roleCapability: 'write',
      rolePersistence: 'persistent',
      turnWriteAccess: 'write',
      settingsRevision: f.settingsRevision,
      model: null,
      effort: null,
      route: { type: 'primary', agentId: 'claude' },
    })
    const latestTurnId = `turn-${latestStarted.run.id.slice(0, 8)}`
    repo.applyEvent(f.sessionId, latestStarted.run.id, {
      type: 'session.started',
      agentId: 'claude',
      nativeSessionId: `claude-sess-${f.sessionId.slice(0, 8)}`,
    })
    repo.applyEvent(f.sessionId, latestStarted.run.id, {
      type: 'turn.started',
      agentId: 'claude',
      turnId: latestTurnId,
    })
    repo.applyEvent(f.sessionId, latestStarted.run.id, {
      type: 'tool.started',
      agentId: 'claude',
      turnId: latestTurnId,
      toolCallId: 'tool-fail-1',
      toolName: 'Bash',
      title: 'pnpm test token-refresh',
    })
    repo.applyEvent(f.sessionId, latestStarted.run.id, {
      type: 'tool.completed',
      agentId: 'claude',
      turnId: latestTurnId,
      toolCallId: 'tool-fail-1',
      toolName: 'Bash',
      title: 'pnpm test token-refresh',
      outcome: 'failed',
      detail: 'AssertionError: expected 200 got 401 at token-refresh.test.ts:42',
    })
    repo.applyEvent(f.sessionId, latestStarted.run.id, {
      type: 'text.completed',
      agentId: 'claude',
      turnId: latestTurnId,
      outputId: `${latestStarted.run.id}:answer`,
      text: 'Latest concise Lead reply.',
    })
    repo.applyEvent(f.sessionId, latestStarted.run.id, {
      type: 'turn.completed',
      agentId: 'claude',
      turnId: latestTurnId,
      outcome: 'completed',
    })

    const broker = new CrossAgentContextBroker({ conversations: repo })
    const handoff = await broker.collectHandoff({
      sessionId: f.sessionId,
      targetAgentId: 'codex',
      signal: new AbortController().signal,
      targetRoleId: BUILTIN_ADVISOR_ROLE_ID,
      targetRolePersistence: 'ephemeral_cold',
    })

    expect(handoff.earlierOmittedCount).toBeGreaterThan(0)
    expect(handoff.inlineBundles.length).toBeGreaterThan(0)
    expect(handoff.inlineBundles.at(-1)?.content).toContain('Latest concise Lead reply.')
    expect(handoff.initialUserRequest?.content).toContain(
      'INITIAL GOAL: Redesign refresh token rotation without polling.',
    )
    expect(handoff.recentActivitySummary).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          toolName: 'Bash',
          title: 'pnpm test token-refresh',
          status: 'failed',
        }),
      ]),
    )

    const envelope = broker.buildPromptEnvelope({
      sessionId: f.sessionId,
      message: { id: randomUUID(), content: '@advisor review this' },
      comments: [],
      handoff,
    })
    const serialized = serializeAgentPromptEnvelope(envelope)
    expect(serialized).toContain('<pact_initial_request')
    expect(serialized).toContain('INITIAL GOAL: Redesign refresh token rotation without polling.')
    expect(serialized).toContain('<pact_recent_activity>')
    expect(serialized).toContain('pnpm test token-refresh')
    expect(serialized).toContain('<pact_handoff_spine>')
    expect(serialized).toContain('<pact_handoff_messages>')
  })

  it('clean_brief omits all prior history, persists contextMode, and defaults read-only delegate_role to clean_brief', async () => {
    const f = await createSessionFixture()
    const repo = f.db.conversationRepository

    const leadTurn = appendCompletedLeadTurn(
      f.db,
      f.sessionId,
      f.settingsRevision,
      'Earlier rabbit-hole polling patch discussion',
      'Earlier biased Lead conclusion about timers',
    )

    const broker = new CrossAgentContextBroker({ conversations: repo })
    const cleanHandoff = await broker.collectHandoff({
      sessionId: f.sessionId,
      targetAgentId: 'codex',
      signal: new AbortController().signal,
      targetRoleId: BUILTIN_ADVISOR_ROLE_ID,
      targetRolePersistence: 'ephemeral_cold',
      contextMode: 'clean_brief',
    })
    expect(cleanHandoff.contextMode).toBe('clean_brief')
    expect(cleanHandoff.inlineBundles).toEqual([])
    expect(cleanHandoff.spine).toEqual([])
    expect(cleanHandoff.sourceRefs).toEqual([])
    expect(cleanHandoff.initialUserRequest).toBeUndefined()
    expect(cleanHandoff.recentActivitySummary).toBeUndefined()

    // Direct clean_brief message persists contextMode on both user message, run, and assistant reply.
    const cleanMsgId = randomUUID()
    const cleanRun = repo.beginRun({
      sessionId: f.sessionId,
      clientMessageId: cleanMsgId,
      content: '@advisor check token-refresh.ts fresh',
      expectedCommentsRevision: currentCommentsRevision(f.db, f.sessionId),
      commentIds: [],
      agentId: 'codex',
      roleId: BUILTIN_ADVISOR_ROLE_ID,
      roleSlug: 'advisor',
      roleCapability: 'read_only',
      rolePersistence: 'ephemeral_cold',
      turnWriteAccess: 'read_only',
      contextMode: 'clean_brief',
      settingsRevision: f.settingsRevision,
      model: null,
      effort: null,
      route: { type: 'agent', agentId: 'codex' },
    })
    expect(cleanRun.run.contextMode).toBe('clean_brief')
    repo.applyEvent(f.sessionId, cleanRun.run.id, {
      type: 'session.started',
      agentId: 'codex',
      nativeSessionId: 'codex-cold-1',
    })
    repo.applyEvent(f.sessionId, cleanRun.run.id, {
      type: 'turn.started',
      agentId: 'codex',
      turnId: 't-1',
    })
    repo.applyEvent(f.sessionId, cleanRun.run.id, {
      type: 'text.completed',
      agentId: 'codex',
      turnId: 't-1',
      outputId: `${cleanRun.run.id}:answer`,
      text: 'Fresh single-flight recommendation.',
    })
    repo.applyEvent(f.sessionId, cleanRun.run.id, {
      type: 'turn.completed',
      agentId: 'codex',
      turnId: 't-1',
      outcome: 'completed',
    })

    const page = repo.readPage({ scope: 'messages', sessionId: f.sessionId })
    if (page.scope !== 'messages') throw new Error('Expected messages page')
    const userMsg = page.messages.find((m) => m.message.id === cleanMsgId)?.message
    const assistantMsg = page.messages.find(
      (m) => m.message.role === 'assistant' && m.message.runId === cleanRun.run.id,
    )?.message
    expect(userMsg?.contextMode).toBe('clean_brief')
    expect(assistantMsg?.contextMode).toBe('clean_brief')

    // Read-only delegate_role defaults to clean_brief when omitted.
    const leadTurn2 = repo.beginRun({
      sessionId: f.sessionId,
      clientMessageId: randomUUID(),
      content: 'Delegate a review to advisor',
      expectedCommentsRevision: currentCommentsRevision(f.db, f.sessionId),
      commentIds: [],
      agentId: 'claude',
      roleId: LEAD_ROLE_ID,
      roleSlug: LEAD_ROLE_ID,
      roleCapability: 'write',
      rolePersistence: 'persistent',
      turnWriteAccess: 'write',
      settingsRevision: f.settingsRevision,
      model: null,
      effort: null,
      route: { type: 'primary', agentId: 'claude' },
    })
    const enq = repo.enqueueRoleDelegation({
      sessionId: f.sessionId,
      parentRunId: leadTurn2.run.id,
      rootUserMessageId: leadTurn2.run.userMessageId,
      nativeCallId: 'call-ro-default',
      roleSlug: 'advisor',
      goal: 'Audit token refresh',
      doneCriteria: 'Return concise findings',
    })
    expect(enq.ok).toBe(true)
    if (!enq.ok) throw new Error('Expected delegation ok')
    const stored = repo.getRoleDelegation(enq.delegationId)
    expect(stored?.contextMode).toBe('clean_brief')
    expect(leadTurn.runId).toBeTruthy()
  })

  it('scales dynamic L1 handoff budget cleanly by reported context window utilization', () => {
    expect(computeDynamicL1BudgetBytes(undefined, 'persistent')).toBe(CONTEXT_BROKER_L1_MAX_BYTES)
    expect(
      computeDynamicL1BudgetBytes(
        { contextUsedTokens: 10_000, contextWindowTokens: 200_000 },
        'ephemeral_cold',
      ),
    ).toBe(CONTEXT_BROKER_L1_MAX_BYTES)
    expect(
      computeDynamicL1BudgetBytes(
        { contextUsedTokens: 40_000, contextWindowTokens: 200_000 },
        'persistent',
      ),
    ).toBe(CONTEXT_BROKER_L1_EXPANDED_BYTES)
    expect(
      computeDynamicL1BudgetBytes(
        { contextUsedTokens: 100_000, contextWindowTokens: 200_000 },
        'persistent',
      ),
    ).toBe(CONTEXT_BROKER_L1_MAX_BYTES)
    expect(
      computeDynamicL1BudgetBytes(
        { contextUsedTokens: 140_000, contextWindowTokens: 200_000 },
        'persistent',
      ),
    ).toBe(CONTEXT_BROKER_L1_MODERATE_BYTES)
    expect(
      computeDynamicL1BudgetBytes(
        { contextUsedTokens: 170_000, contextWindowTokens: 200_000 },
        'persistent',
      ),
    ).toBe(CONTEXT_BROKER_L1_TIGHT_BYTES)
  })

  it('BoundedSourceReadQueue serializes 1 active + 3 waiting FIFO (4 total), rejects 5th, and handles abort/dispose', async () => {
    const queue = new BoundedSourceReadQueue()
    const order: number[] = []
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((done) => {
      releaseFirst = done
    })

    const p1 = queue.run(async () => {
      order.push(1)
      await firstGate
      return 'r1'
    })
    const p2 = queue.run(() => {
      order.push(2)
      return 'r2'
    })
    const abortCtrl = new AbortController()
    const p3 = queue.run(() => {
      order.push(3)
      return 'r3'
    }, abortCtrl.signal)
    const p4 = queue.run(() => {
      order.push(4)
      return 'r4'
    })

    expect(queue.activeCount).toBe(1)
    expect(queue.waitingCount).toBe(3)

    // 5th concurrent call immediately fails with SourceReadQueueFullError.
    await expect(queue.run(() => 'r5')).rejects.toBeInstanceOf(SourceReadQueueFullError)

    // Aborting waiter #3 frees a slot and rejects #3 cleanly.
    abortCtrl.abort()
    await expect(p3).rejects.toBeInstanceOf(SourceReadQueueAbortedError)
    expect(queue.waitingCount).toBe(2)

    // Now a new waiter #6 is admitted cleanly.
    const p6 = queue.run(() => {
      order.push(6)
      return 'r6'
    })
    expect(queue.waitingCount).toBe(3)

    releaseFirst()
    await expect(Promise.all([p1, p2, p4, p6])).resolves.toEqual(['r1', 'r2', 'r4', 'r6'])
    expect(order).toEqual([1, 2, 4, 6])
    expect(queue.activeCount).toBe(0)
    expect(queue.waitingCount).toBe(0)

    // Dispose rejects pending waiters cleanly while letting an already-admitted active call finish.
    let releaseBlock!: () => void
    const block = new Promise<void>((done) => {
      releaseBlock = done
    })
    const active = queue.run(async () => {
      await block
    })
    const pending = queue.run(() => 'never')
    queue.dispose('server_closed')
    await expect(pending).rejects.toBeInstanceOf(SourceReadQueueAbortedError)
    releaseBlock()
    await active
  })

  it('FrozenSourceReader supports 28 KiB document slices and session-isolated FTS5 keyword search', async () => {
    const f = await createSessionFixture()
    const repo = f.db.conversationRepository

    // Create a sibling session with a secret keyword that MUST NEVER leak into search!
    const siblingSession = f.db.sessionRepository.create(
      {
        id: randomUUID(),
        projectId: f.projectId,
        title: 'Sibling Session',
        createdAt: new Date().toISOString(),
      },
      {
        lead: { agentId: 'claude', model: null, effort: null },
        roles: [defaultBuiltInAdvisorRole('codex')],
      },
    )
    appendCompletedLeadTurn(
      f.db,
      siblingSession.session.id,
      siblingSession.session.settingsRevision,
      'Sibling secret zebra-token-leak-test',
      'Sibling answer zebra-token-leak-test',
    )

    // Target session turns: one searchable keyword turn + one post-snapshot turn.
    const t1 = appendCompletedLeadTurn(
      f.db,
      f.sessionId,
      f.settingsRevision,
      'Investigate zebra-token rotation bug in auth module',
      'Found single-flight lock bug in zebra-token handler.',
    )
    const maxSeqAfterT1 = repo.handoffRange(
      f.sessionId,
      'codex',
      BUILTIN_ADVISOR_ROLE_ID,
      'ephemeral_cold',
    ).throughSequence

    appendCompletedLeadTurn(
      f.db,
      f.sessionId,
      f.settingsRevision,
      'Post-snapshot message mentioning future-zebra-secret',
      'Future answer mentioning future-zebra-secret',
    )

    const grant = randomUUID()
    const reader = new FrozenSourceReader(
      { runId: t1.runId, grant },
      f.sessionId,
      repo,
      () => true,
      () => undefined,
      undefined,
      undefined,
      undefined,
      [],
      { allowSessionSearch: true, maxSearchSequence: maxSeqAfterT1 },
    )

    // 1. Search finds target session messages (never sibling session or post-snapshot messages).
    const hitPage = reader.read({
      runId: t1.runId,
      grant,
      source: 'search',
      query: 'zebra-token',
      limit: 5,
      offset: 0,
    })
    expect(hitPage.page.source).toBe('search')
    expect(Buffer.byteLength(JSON.stringify(hitPage.page), 'utf8')).toBeLessThanOrEqual(
      COLLABORATION_PAGE_BYTES,
    )
    const parsed: unknown = JSON.parse(hitPage.page.text)
    const rawHits: unknown =
      typeof parsed === 'object' && parsed !== null ? Reflect.get(parsed, 'hits') : undefined
    const parsedHits = Array.isArray(rawHits)
      ? rawHits.filter(
          (item): item is { messageId: string; snippet: string } =>
            typeof item === 'object' &&
            item !== null &&
            typeof Reflect.get(item, 'messageId') === 'string' &&
            typeof Reflect.get(item, 'snippet') === 'string',
        )
      : []
    expect(parsedHits.length).toBeGreaterThanOrEqual(2)
    expect(parsedHits.some((h) => h.snippet.includes('zebra-token'))).toBe(true)
    expect(parsedHits.some((h) => h.snippet.includes('zebra-token-leak-test'))).toBe(false)
    expect(Buffer.byteLength(hitPage.page.text, 'utf8')).toBeLessThanOrEqual(
      SESSION_SEARCH_MAX_BYTES,
    )

    // 2. Post-snapshot messages are strictly excluded by maxSearchSequence.
    const futurePage = reader.read({
      runId: t1.runId,
      grant,
      source: 'search',
      query: 'future-zebra-secret',
      offset: 0,
    })
    const parsedFuture: unknown = JSON.parse(futurePage.page.text)
    const futureHits: unknown =
      typeof parsedFuture === 'object' && parsedFuture !== null
        ? Reflect.get(parsedFuture, 'hits')
        : undefined
    expect(futureHits).toEqual([])

    // 3. clean_brief reader (allowSessionSearch: false) strictly blocks search!
    const cleanReader = new FrozenSourceReader(
      { runId: t1.runId, grant },
      f.sessionId,
      repo,
      () => true,
      () => undefined,
      undefined,
      undefined,
      undefined,
      [],
      { allowSessionSearch: false },
    )
    expect(() =>
      cleanReader.read({
        runId: t1.runId,
        grant,
        source: 'search',
        query: 'zebra-token',
        offset: 0,
      }),
    ).toThrow(/not authorized/i)

    // 4. Document slicing returns up to ~28 KiB UTF-8 per slice (single page for 24 KiB doc).
    const doc24k = 'x'.repeat(24 * 1024)
    const docRun = repo.beginRun({
      sessionId: f.sessionId,
      clientMessageId: randomUUID(),
      content: doc24k,
      expectedCommentsRevision: currentCommentsRevision(f.db, f.sessionId),
      commentIds: [],
      agentId: 'codex',
      settingsRevision: f.settingsRevision,
      model: null,
      effort: null,
    })
    const docBatch = repo.inputBatchForRun(docRun.run.id)!
    const docRef = repo.readFrozenInputBatch(docRun.run.id, docBatch.id).body!
    const docReader = new FrozenSourceReader(
      { runId: docRun.run.id, grant },
      f.sessionId,
      repo,
      () => true,
      () => docBatch.id,
    )
    const singleSlice = docReader.read({
      runId: docRun.run.id,
      grant,
      source: 'document',
      document: docRef,
      offset: 0,
    })
    expect(singleSlice.page.text.length).toBe(24 * 1024)
    expect(singleSlice.page.nextOffset).toBeNull()
    expect(Buffer.byteLength(singleSlice.page.text, 'utf8')).toBeLessThanOrEqual(
      FROZEN_SOURCE_DOCUMENT_SLICE_BYTES,
    )
  })

  it('rejects clean_brief on new write delegations, normalizes legacy pre-upgrade queued write rows to persistent incremental_handoff, and suppresses root inputBatch grants when requested', async () => {
    const f = await createSessionFixture()
    const repo = f.db.conversationRepository

    const writeRoleId = randomUUID()
    const writeSession = f.db.sessionRepository.create(
      {
        id: randomUUID(),
        projectId: f.projectId,
        title: 'Write Role Clean Brief Session',
        createdAt: new Date().toISOString(),
      },
      {
        lead: { agentId: 'claude', model: null, effort: null },
        roles: [
          defaultBuiltInAdvisorRole('codex'),
          {
            id: writeRoleId,
            slug: 'implementer',
            isBuiltin: false,
            displayName: 'Implementer',
            specialty: 'Code edits',
            capability: 'write',
            agentId: 'codex',
            model: null,
            effort: null,
            speed: 'native',
            instructions: '',
            position: 1,
          },
        ],
      },
    )
    const sessionId = writeSession.session.id
    const rev = writeSession.session.settingsRevision
    const implRole = writeSession.session.settings.roles.find((r) => r.slug === 'implementer')!
    const persistedWriteRoleId = implRole.id

    // Turn 1: persistent write role completes an incremental_handoff turn (watermark = seq 0).
    const firstMsgId = randomUUID()
    const firstWriteRun = repo.beginRun({
      sessionId,
      clientMessageId: firstMsgId,
      content: '@implementer initial task',
      expectedCommentsRevision: currentCommentsRevision(f.db, sessionId),
      commentIds: [],
      agentId: 'codex',
      roleId: persistedWriteRoleId,
      roleSlug: 'implementer',
      roleCapability: 'write',
      rolePersistence: 'persistent',
      turnWriteAccess: 'write',
      contextMode: 'incremental_handoff',
      settingsRevision: rev,
      model: null,
      effort: null,
      route: { type: 'agent', agentId: 'codex' },
    })
    repo.applyEvent(sessionId, firstWriteRun.run.id, {
      type: 'session.started',
      agentId: 'codex',
      nativeSessionId: 'codex-impl-persist-1',
    })
    repo.applyEvent(sessionId, firstWriteRun.run.id, {
      type: 'turn.started',
      agentId: 'codex',
      turnId: 'impl-turn-1',
    })
    repo.applyEvent(sessionId, firstWriteRun.run.id, {
      type: 'text.completed',
      agentId: 'codex',
      turnId: 'impl-turn-1',
      outputId: `${firstWriteRun.run.id}:answer`,
      text: 'Implemented initial feature.',
    })
    repo.applyEvent(sessionId, firstWriteRun.run.id, {
      type: 'turn.completed',
      agentId: 'codex',
      turnId: 'impl-turn-1',
      outcome: 'completed',
    })
    const rangeAfterTurn1 = repo.handoffRange(
      sessionId,
      'codex',
      persistedWriteRoleId,
      'persistent',
    )
    expect(rangeAfterTurn1.afterSequence).toBe(0)
    const turn1Watermark = rangeAfterTurn1.afterSequence

    // Intermediate Lead turns occur that @implementer has NOT seen yet.
    appendCompletedLeadTurn(
      f.db,
      sessionId,
      rev,
      'Change requirement A in between',
      'Lead noted change A.',
    )

    // Lead receives a large root user message (creates an input batch) and attempts to delegate to
    // @implementer with explicit contextMode: 'clean_brief' -> MUST be rejected with invalid_arguments!
    const bigRootUserMsg = `Lead prompt with bias: ${'B'.repeat(20 * 1024)}`
    const leadTurn = repo.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: bigRootUserMsg,
      expectedCommentsRevision: currentCommentsRevision(f.db, sessionId),
      commentIds: [],
      agentId: 'claude',
      roleId: LEAD_ROLE_ID,
      roleSlug: LEAD_ROLE_ID,
      roleCapability: 'write',
      rolePersistence: 'persistent',
      turnWriteAccess: 'write',
      settingsRevision: rev,
      model: null,
      effort: null,
      route: { type: 'primary', agentId: 'claude' },
    })
    expect(repo.inputBatchForMessage(sessionId, leadTurn.run.userMessageId)).toBeTruthy()
    const rejectedCleanWrite = repo.enqueueRoleDelegation({
      sessionId,
      parentRunId: leadTurn.run.id,
      rootUserMessageId: leadTurn.run.userMessageId,
      nativeCallId: 'call-write-clean-brief-rejected',
      roleSlug: 'implementer',
      goal: 'Independent clean edit',
      doneCriteria: 'Finish cleanly',
      contextMode: 'clean_brief',
    })
    expect(rejectedCleanWrite).toMatchObject({ ok: false, code: 'invalid_arguments' })

    // Normal write delegation omits contextMode -> always persistent + incremental_handoff.
    const enq = repo.enqueueRoleDelegation({
      sessionId,
      parentRunId: leadTurn.run.id,
      rootUserMessageId: leadTurn.run.userMessageId,
      nativeCallId: 'call-write-normal',
      roleSlug: 'implementer',
      goal: 'Persistent follow-up edit',
      doneCriteria: 'Finish cleanly',
    })
    expect(enq.ok).toBe(true)
    if (!enq.ok) throw new Error('Expected delegation ok')
    expect(repo.getRoleDelegation(enq.delegationId)?.rolePersistence).toBe('persistent')
    expect(repo.getRoleDelegation(enq.delegationId)?.contextMode).toBe('incremental_handoff')

    // Simulate a pre-upgrade legacy queued write delegation row that still had clean_brief / ephemeral_cold.
    f.db.drizzle.run(
      sql`UPDATE role_delegations SET context_mode = 'clean_brief', role_persistence = 'ephemeral_cold' WHERE id = ${enq.delegationId}`,
    )

    // Finish Lead turn so delegation can start.
    repo.applyEvent(sessionId, leadTurn.run.id, {
      type: 'session.started',
      agentId: 'claude',
      nativeSessionId: `claude-sess-${sessionId.slice(0, 8)}`,
    })
    repo.applyEvent(sessionId, leadTurn.run.id, {
      type: 'turn.started',
      agentId: 'claude',
      turnId: 'lead-t1',
    })
    repo.applyEvent(sessionId, leadTurn.run.id, {
      type: 'text.completed',
      agentId: 'claude',
      turnId: 'lead-t1',
      outputId: `${leadTurn.run.id}:answer`,
      text: 'Delegating to implementer.',
    })
    repo.applyEvent(sessionId, leadTurn.run.id, {
      type: 'turn.completed',
      agentId: 'claude',
      turnId: 'lead-t1',
      outcome: 'completed',
    })

    const waiting = repo.markDelegationAwaitingApproval(enq.delegationId, 'write_git')
    expect(waiting).toBeTruthy()
    repo.recordDelegationDecision({
      sessionId,
      delegationId: enq.delegationId,
      decision: 'allow_once',
      isGitRepo: true,
      expectedApprovalKind: 'write_git',
    })
    const started = repo.beginDelegatedSpecialistRun({
      delegationId: enq.delegationId,
      handoffSourceRefs: [],
      inheritWorkflowScope: false,
      authorization: { mode: 'user_approved', isGitRepo: true },
    })
    expect(started.ok).toBe(true)
    if (!started.ok) throw new Error('Expected specialist start ok')
    // Legacy pre-upgrade write row normalizes to persistent + incremental_handoff and preserves root batch grant!
    expect(started.run.rolePersistence).toBe('persistent')
    expect(started.run.contextMode).toBe('incremental_handoff')
    expect(repo.readRunSources(started.run.id).items.length).toBeGreaterThan(0)

    // Complete persistent write run continuing the same native thread.
    repo.applyEvent(sessionId, started.run.id, {
      type: 'session.started',
      agentId: 'codex',
      nativeSessionId: 'codex-impl-persist-1',
    })
    repo.applyEvent(sessionId, started.run.id, {
      type: 'turn.started',
      agentId: 'codex',
      turnId: 'impl-turn-2',
    })
    repo.applyEvent(sessionId, started.run.id, {
      type: 'text.completed',
      agentId: 'codex',
      turnId: 'impl-turn-2',
      outputId: `${started.run.id}:answer`,
      text: 'Done persistently.',
    })
    repo.applyEvent(sessionId, started.run.id, {
      type: 'turn.completed',
      agentId: 'codex',
      turnId: 'impl-turn-2',
      outcome: 'completed',
    })

    // Persistent watermark advances cleanly past Change A after the continued persistent turn.
    const rangeAfterPersistentTurn = repo.handoffRange(
      sessionId,
      'codex',
      persistedWriteRoleId,
      'persistent',
    )
    expect(rangeAfterPersistentTurn.afterSequence).toBeGreaterThan(turn1Watermark)

    // CrossAgentContextBroker still suppresses inputBatchRef and images when suppressInputBatch is set (used by read-only clean_brief).
    const broker = new CrossAgentContextBroker({ conversations: repo })
    const cleanEnvelope = broker.buildPromptEnvelope({
      sessionId,
      message: { id: leadTurn.run.userMessageId, content: 'Goal only' },
      comments: [],
      pendingImages: [],
      suppressInputBatch: true,
    })
    expect(cleanEnvelope.inputBatchRef).toBeUndefined()
    expect(cleanEnvelope.message.images).toBeUndefined()
  })

  it('blocks SessionControlToolBroker read_session bypass on clean_brief direct @role turns and bounds search fallback to unbackfilled prefixes', async () => {
    const f = await createSessionFixture()
    const repo = f.db.conversationRepository

    const broker = new SessionControlToolBroker({
      sessions: f.db.sessionRepository,
      conversations: repo,
      projects: f.db.projectCatalogRepository,
    })
    const directCleanPort = broker.createPortForRun({
      sessionId: f.sessionId,
      runId: 'run-clean-direct',
      roleId: BUILTIN_ADVISOR_ROLE_ID,
      subagentDepth: 0,
      isSideChat: false,
      hasReviewTool: false,
      contextMode: 'clean_brief',
      isTurnActive: () => true,
    })
    expect(directCleanPort).toBeUndefined()

    const directNormalPort = broker.createPortForRun({
      sessionId: f.sessionId,
      runId: 'run-normal-direct',
      roleId: BUILTIN_ADVISOR_ROLE_ID,
      subagentDepth: 0,
      isSideChat: false,
      hasReviewTool: false,
      contextMode: 'incremental_handoff',
      isTurnActive: () => true,
    })
    expect(directNormalPort).toBeDefined()

    // Unbackfilled huge message: search fallback only inspects the bounded 64 KiB SQL prefix.
    const hugeBody = `${'P'.repeat(70 * 1024)} BEYOND_PREFIX_MARKER_XYZ`
    appendCompletedLeadTurn(f.db, f.sessionId, f.settingsRevision, 'short prompt', hugeBody)
    const beyondPrefix = repo.searchSessionMessages(f.sessionId, 'BEYOND_PREFIX_MARKER_XYZ')
    expect(beyondPrefix.hits).toEqual([])
    const withinPrefix = repo.searchSessionMessages(f.sessionId, 'short prompt')
    expect(withinPrefix.hits.length).toBeGreaterThanOrEqual(1)
  })
})
