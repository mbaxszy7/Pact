import Database from 'better-sqlite3'
import { eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

import type { DefaultSessionSettings, NativeProbeResult, RuntimeAgentId } from '@pact/contracts'

import { defaultBuiltInAdvisorRole, LEAD_ROLE_ID } from '@pact/contracts'

import { appendAgentEvent } from './agent-event-journal.js'
import { seedHistoricalAnswerAttempt } from './answer-attempt.test-support.js'
import { freezeOutputAtSteer } from './conversation-output-snapshots.js'
import { ConversationRepository } from './conversation-repository.js'
import { nativeSessionIssueMetadata } from './native-presence-metadata.js'
import { PactDatabase } from './pact-database.js'
import {
  agentEventJournal,
  agentRuns,
  conversationMessages,
  nativeAgentContexts,
  nativeRebuildOperations,
  schema,
  sessions,
} from './schema/index.js'
import { projectSessionIssues } from './session-issues.js'
import { SessionSettingsConflictError } from './session-repository.js'

const migrationsFolder = resolve(import.meta.dirname, '../drizzle')
const settings: DefaultSessionSettings = {
  lead: { agentId: 'codex', model: 'frozen-model', effort: 'high' },
  roles: [
    defaultBuiltInAdvisorRole('claude'),
    {
      id: '00000000-0000-4000-8000-0000000000c1',
      slug: 'claude-writer',
      isBuiltin: false,
      displayName: 'Claude Writer',
      specialty: 'Implementation',
      capability: 'write',
      writeScope: null,
      agentId: 'claude',
      model: null,
      effort: null,
      speed: 'native',
      instructions: '',
      position: 1,
    },
  ],
}

async function fixture(filePath = ':memory:') {
  const db = await PactDatabase.open({ filePath, migrationsFolder })
  const projectId = randomUUID(),
    sessionId = randomUUID(),
    createdAt = new Date().toISOString()
  db.projectCatalogRepository.add({
    id: projectId,
    name: 'Recovery',
    kind: 'directory',
    directoryPath: '/recovery-fixture',
    createdAt,
  })
  db.sessionRepository.create({ id: sessionId, projectId, title: 'Recovery', createdAt }, settings)
  return { db, repo: db.conversationRepository, sessionId, projectId }
}
type Fixture = Awaited<ReturnType<typeof fixture>>
function start(f: Fixture, agentId: RuntimeAgentId = 'codex') {
  const current = f.db.sessionRepository.find(f.sessionId)!
  const drafts = f.repo.readPage({ scope: 'drafts', sessionId: f.sessionId })
  if (drafts.scope !== 'drafts') throw new Error('Fixture draft page')
  return f.repo.beginRun({
    sessionId: f.sessionId,
    clientMessageId: randomUUID(),
    content: 'Original task',
    expectedCommentsRevision: drafts.commentsRevision,
    commentIds: [],
    agentId,
    settingsRevision: current.settingsRevision,
    model: 'frozen-model',
    effort: 'high',
  })
}
function seed(f: Fixture, agentId: RuntimeAgentId = 'codex', abandon = false) {
  const id = randomUUID(),
    nativeSessionId = randomUUID()
  const generation = f.repo.nativeContext(f.sessionId, agentId)?.bindingGeneration ?? 1
  f.repo.beginNativeRebuild({
    id,
    sessionId: f.sessionId,
    agentId,
    expectedGeneration: generation,
    abandon,
  })
  const sourceHash = f.repo.freezeNativeRebuildSource(id, [], new Map())
  f.repo.markNativeRebuildDispatched(id)
  f.repo.recordNativeRebuildIdentity(id, nativeSessionId)
  const witness = {
    kind: 'codex_rollout_v1' as const,
    nativeSessionId,
    verifiedPrefixBytes: 1024,
    verifiedPrefixSha256: 'a'.repeat(64),
    recordCount: 2,
  }
  return { id, nativeSessionId, sourceHash, generation, witness }
}
function bindingEvidence(f: Fixture, candidate: ReturnType<typeof seed>): NativeProbeResult {
  return {
    kind: 'binding_ready',
    source: 'completed_initialization_readback',
    rebuildId: candidate.id,
    sourceHash: candidate.sourceHash,
    witness: candidate.witness,
    identity: {
      sessionId: f.sessionId,
      agentId: 'codex',
      requestId: candidate.id,
      nativeSessionId: candidate.nativeSessionId,
      bindingGeneration: candidate.generation + 1,
    },
  }
}
function evidenceFor(
  f: Fixture,
  runId: string,
  kind: 'ended' | 'missing' | 'no_evidence',
): NativeProbeResult {
  const run = f.repo.findRun(runId)!
  const identity = {
    sessionId: f.sessionId,
    agentId: run.agentId,
    runId,
    requestId: runId,
    nativeSessionId: run.nativeSessionId!,
    bindingGeneration: run.bindingGeneration!,
    ...(run.nativeTurnId ? { nativeTurnId: run.nativeTurnId } : {}),
  }
  if (kind === 'ended') return { kind, identity, source: 'stored_terminal', outcome: 'completed' }
  if (kind === 'missing') return { kind, identity, source: 'native_error' }
  return { kind, identity, reason: 'The native read did not confirm this request.' }
}

async function nativeCursorFixture() {
  const f = await fixture()
  const cursor = start(f).run
  f.repo.applyEvent(f.sessionId, cursor.id, {
    type: 'session.started',
    agentId: 'codex',
    nativeSessionId: 'cursor-native',
  })
  f.repo.recordDispatch(cursor.id, 'accepted', 'cursor-native', randomUUID())
  f.repo.applyEvent(f.sessionId, cursor.id, {
    type: 'turn.started',
    agentId: 'codex',
    turnId: 'cursor-turn',
  })
  f.repo.applyEvent(f.sessionId, cursor.id, {
    type: 'text.completed',
    agentId: 'codex',
    turnId: 'cursor-turn',
    outputId: 'cursor-output',
    text: 'Saved native response',
  })
  f.repo.observationUnavailable(cursor.id, 'Pact lost the native terminal notification.')
  return { ...f, cursor }
}
function failBeforeNativeStart(f: Fixture) {
  const rejected = start(f).run
  f.repo.recordDispatch(rejected.id, 'rejected')
  f.repo.failRun(
    rejected.id,
    'runtime_incompatible',
    'Local startup was rejected before dispatch.',
    false,
  )
  return rejected
}

describe('Native cursor health after local NoStart failures', () => {
  it('recovers the real cursor after two rejected starts without granting historical event control or fabricated outcomes', async () => {
    const f = await nativeCursorFixture()
    try {
      const first = failBeforeNativeStart(f),
        second = failBeforeNativeStart(f)
      f.repo.setContinuation(f.sessionId, 'codex', 'checking')
      expect(f.repo.ownsNativeControl(f.cursor.id)).toBe(false)
      f.repo.recordNativeEvidence(evidenceFor(f, f.cursor.id, 'ended'))
      f.repo.settleKnownNativeEnding(f.cursor.id)
      expect(f.repo.nativeContext(f.sessionId, 'codex')).toMatchObject({
        lastRunId: f.cursor.id,
        nativeSessionId: 'cursor-native',
        continuationState: 'ready',
      })
      for (const rejected of [first, second]) {
        expect(f.repo.findRun(rejected.id)).toMatchObject({
          status: 'failed',
          dispatchPhase: 'rejected',
        })
        expect(f.repo.findRun(rejected.id)).not.toHaveProperty('nativeOutcome')
        expect(f.repo.findRun(rejected.id)).not.toHaveProperty('nativeTurnId')
      }
      const title = f.db.sessionRepository.find(f.sessionId)?.title
      f.repo.applyEvent(f.sessionId, f.cursor.id, {
        type: 'session.title.updated',
        agentId: 'codex',
        title: 'Historical title must not win',
      })
      expect(f.db.sessionRepository.find(f.sessionId)?.title).toBe(title)
      expect(() =>
        f.repo.applyEvent(f.sessionId, f.cursor.id, {
          type: 'text.completed',
          agentId: 'codex',
          turnId: 'cursor-turn',
          outputId: 'late-output',
          text: 'Late historical mutation',
        }),
      ).toThrow(/no longer owns/iu)
      expect(f.repo.readPage({ scope: 'messages', sessionId: f.sessionId })).toMatchObject({
        messages: expect.arrayContaining([
          expect.objectContaining({
            kind: 'complete',
            message: expect.objectContaining({ content: 'Saved native response' }),
          }),
        ]),
      })
    } finally {
      f.db.close()
    }
  })

  it.each(['possibly_sent', 'active', 'generation_changed', 'pending_rebuild'] as const)(
    'does not release the binding when %s invalidates the old cursor',
    async (blocker) => {
      const f = await nativeCursorFixture()
      try {
        if (blocker === 'possibly_sent') {
          const uncertain = start(f).run
          f.repo.recordDispatch(uncertain.id, 'possibly_sent')
          f.repo.failRun(
            uncertain.id,
            'unknown_delivery',
            'Native acceptance was not confirmed.',
            true,
          )
          failBeforeNativeStart(f)
        } else if (blocker === 'active') start(f)
        else if (blocker === 'generation_changed') {
          failBeforeNativeStart(f)
          f.db.drizzle
            .update(nativeAgentContexts)
            .set({ bindingGeneration: 2 })
            .where(eq(nativeAgentContexts.sessionId, f.sessionId))
            .run()
        } else {
          failBeforeNativeStart(f)
          f.repo.beginNativeRebuild({
            id: randomUUID(),
            sessionId: f.sessionId,
            agentId: 'codex',
            expectedGeneration: 1,
            abandon: true,
          })
        }
        f.repo.setContinuation(f.sessionId, 'codex', 'checking')
        const context = f.repo.nativeContext(f.sessionId, 'codex')
        f.repo.recordNativeEvidence(evidenceFor(f, f.cursor.id, 'ended'))
        f.repo.settleKnownNativeEnding(f.cursor.id)
        expect(f.repo.nativeContext(f.sessionId, 'codex')).toEqual(context)
        expect(f.repo.ownsNativeControl(f.cursor.id)).toBe(false)
      } finally {
        f.db.close()
      }
    },
  )

  it('uses an Agent/generation-scoped indexed blocker lookup amid unrelated session history', async () => {
    const f = await nativeCursorFixture()
    try {
      const createdAt = new Date().toISOString()
      const unrelated = Array.from({ length: 1000 }, (_, index) => ({
        contextMode: 'incremental_handoff' as const,
        id: randomUUID(),
        sessionId: f.sessionId,
        userMessageId: f.cursor.userMessageId,
        agentId: index % 2 ? ('claude' as const) : ('codex' as const),
        bindingGeneration: index + 2,
        status: 'failed' as const,
        dispatchPhase: 'rejected' as const,
        attemptCount: 1,
        settingsRevision: 1,
        createdAt,
        updatedAt: createdAt,
      }))
      for (let offset = 0; offset < unrelated.length; offset += 50)
        f.db.drizzle
          .insert(agentRuns)
          .values(unrelated.slice(offset, offset + 50))
          .run()
      const plan = f.db.drizzle
        .all<{ detail: string }>(
          sql`EXPLAIN QUERY PLAN SELECT id FROM agent_runs WHERE session_id=${f.sessionId} AND agent_id='codex' AND binding_generation=1 AND rowid>(SELECT rowid FROM agent_runs WHERE id=${f.cursor.id}) AND (status NOT IN ('failed','interrupted') OR dispatch_phase NOT IN ('not_sent','rejected')) LIMIT 1`,
        )
        .map((row) => row.detail)
        .join('\n')
      expect(plan).toMatch(/session_id=\? AND agent_id=\? AND binding_generation=\?/u)
      expect(plan).not.toContain('SCAN agent_runs')
      f.repo.setContinuation(f.sessionId, 'codex', 'checking')
      f.repo.recordNativeEvidence(evidenceFor(f, f.cursor.id, 'ended'))
      expect(f.repo.nativeContext(f.sessionId, 'codex')?.continuationState).toBe('ready')
    } finally {
      f.db.close()
    }
  })

  it('persists unavailable recording diagnostics without changing native execution evidence or continuation', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'pact-recording-diagnostic-'))
    let db: PactDatabase | undefined
    try {
      const filePath = join(directory, 'pact.sqlite'),
        f = await fixture(filePath)
      db = f.db
      const run = start(f).run
      f.repo.applyEvent(f.sessionId, run.id, {
        type: 'session.started',
        agentId: 'codex',
        nativeSessionId: 'diagnostic-native',
      })
      f.repo.recordDispatch(run.id, 'accepted', 'diagnostic-native', randomUUID())
      const nativeBefore = f.repo.nativeContext(f.sessionId, 'codex'),
        runBefore = f.repo.findRun(run.id)
      const reason = 'Native changes could not be safely recorded. '.repeat(10)
      const patch = f.repo.recordWorkspaceRecordingUnavailable(run.id, reason)
      expect(patch.runs).toMatchObject([
        { id: run.id, workspaceRecordingUnavailableReason: reason.slice(0, 240) },
      ])
      expect(f.repo.nativeContext(f.sessionId, 'codex')).toEqual(nativeBefore)
      expect(f.repo.findRun(run.id)).toMatchObject({
        status: runBefore!.status,
        dispatchPhase: runBefore!.dispatchPhase,
      })
      expect(f.repo.findRun(run.id)).not.toHaveProperty('nativeOutcome')
      const fact = db.drizzle
        .select()
        .from(agentEventJournal)
        .all()
        .filter((row) => row.eventType === 'workspace.recording_unavailable')
      expect(fact).toHaveLength(1)
      expect(JSON.parse(fact[0]!.payload)).toEqual({ reason: reason.slice(0, 240) })
      db.close()
      db = await PactDatabase.open({ filePath, migrationsFolder })
      expect(db.conversationRepository.findRun(run.id)?.workspaceRecordingUnavailableReason).toBe(
        reason.slice(0, 240),
      )
    } finally {
      db?.close()
      await rm(directory, { recursive: true })
    }
  })
})

describe('Durable Native recovery ownership', () => {
  it('requires a Codex initialization witness before committing binding or divider', async () => {
    const f = await fixture()
    try {
      const candidate = seed(f)
      expect(() => f.repo.completeNativeRebuild(candidate.id, candidate.nativeSessionId)).toThrow(
        'readback witness',
      )
      expect(() =>
        f.repo.completeNativeRebuild(candidate.id, candidate.nativeSessionId, undefined, {
          ...candidate.witness,
          nativeSessionId: randomUUID(),
        }),
      ).toThrow('another Native Session')
      expect(f.repo.nativeContext(f.sessionId, 'codex')).toBeUndefined()
      expect(f.repo.nativeRebuildOperation(candidate.id)?.stage).toBe('seeding')
      expect(f.db.drizzle.select().from(conversationMessages).all()).toEqual([])
      expect(f.db.drizzle.select().from(agentEventJournal).all()).toEqual([])
    } finally {
      f.db.close()
    }
  })
  it('persists completed initialization across reopen and restores ready without inventing a Run or ending', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'pact-native-reopen-'))
    let db: PactDatabase | undefined
    try {
      const path = join(directory, 'pact.sqlite'),
        f = await fixture(path)
      db = f.db
      const candidate = seed(f)
      const completed = f.repo.completeNativeRebuild(
        candidate.id,
        candidate.nativeSessionId,
        undefined,
        candidate.witness,
      )
      expect(completed.messages).toMatchObject([
        { mode: 'replace', text: 'Codex native session rebuilt' },
      ])
      f.repo.setContinuation(f.sessionId, 'codex', 'checking')
      db.close()
      db = await PactDatabase.open({ filePath: path, migrationsFolder })
      db.conversationRepository.recoverInterruptedRuns()
      const reopened = { ...f, db, repo: db.conversationRepository }
      expect(reopened.repo.confirmedNativeInitialization(f.sessionId, 'codex')).toMatchObject({
        rebuildId: candidate.id,
        sourceHash: candidate.sourceHash,
        witness: candidate.witness,
      })
      reopened.repo.recordNativeEvidence(bindingEvidence(reopened, candidate))
      expect(reopened.repo.nativeContext(f.sessionId, 'codex')).toMatchObject({
        nativeSessionId: candidate.nativeSessionId,
        bindingGeneration: 2,
        continuationState: 'ready',
      })
      expect(db.drizzle.select().from(agentRuns).all()).toEqual([])
      const facts = db.drizzle.select().from(agentEventJournal).all()
      expect(facts.map((row) => row.eventType)).toEqual([
        'native.rebuild_completed',
        'native.initialization_checked',
      ])
      expect(facts.some((row) => row.payload.includes('ended'))).toBe(false)
    } finally {
      db?.close()
      await rm(directory, { recursive: true })
    }
  })

  it('requires the completed receipt and fences every initialization identity field', async () => {
    const f = await fixture()
    try {
      const candidate = seed(f),
        evidence = bindingEvidence(f, candidate)
      expect(() => f.repo.recordNativeEvidence(evidence)).toThrow('no longer owns')
      f.repo.completeNativeRebuild(
        candidate.id,
        candidate.nativeSessionId,
        undefined,
        candidate.witness,
      )
      f.repo.setContinuation(f.sessionId, 'codex', 'checking')
      if (evidence.kind !== 'binding_ready') throw Error('Fixture kind')
      const invalid = [
        { ...evidence, sourceHash: 'f'.repeat(64) },
        { ...evidence, rebuildId: randomUUID() },
        { ...evidence, witness: { ...candidate.witness, verifiedPrefixSha256: 'b'.repeat(64) } },
        { ...evidence, witness: undefined },
        ...[
          { nativeSessionId: randomUUID() },
          { bindingGeneration: 3 },
          { requestId: randomUUID() },
          { runId: randomUUID() },
          { nativeTurnId: 'invented-turn' },
          { executorId: randomUUID() },
        ].map((identity) =>
          Object.assign({}, evidence, {
            identity: Object.assign({}, evidence.identity, identity),
          }),
        ),
      ]
      for (const value of invalid)
        expect(() => f.repo.recordNativeEvidence(value)).toThrow('no longer owns')
      expect(f.repo.nativeContext(f.sessionId, 'codex')?.continuationState).toBe('checking')
      expect(f.db.drizzle.select().from(agentRuns).all()).toEqual([])
    } finally {
      f.db.close()
    }
  })

  it('rejects delayed binding-ready evidence once a real task owns the new generation', async () => {
    const f = await fixture()
    try {
      const candidate = seed(f)
      f.repo.completeNativeRebuild(
        candidate.id,
        candidate.nativeSessionId,
        undefined,
        candidate.witness,
      )
      const run = start(f).run
      expect(f.repo.confirmedNativeInitialization(f.sessionId, 'codex')).toBeUndefined()
      expect(() => f.repo.recordNativeEvidence(bindingEvidence(f, candidate))).toThrow(
        'no longer owns',
      )
      expect(f.repo.findRun(run.id)?.dispatchPhase).toBe('not_sent')
    } finally {
      f.db.close()
    }
  })

  it('keeps old-generation checks historical after explicit rebuild, without locking or settling the new binding', async () => {
    const f = await fixture()
    try {
      const run = start(f).run
      f.repo.applyEvent(f.sessionId, run.id, {
        type: 'session.started',
        agentId: 'codex',
        nativeSessionId: 'old-native',
      })
      f.repo.recordDispatch(run.id, 'accepted', 'old-native', randomUUID())
      f.repo.applyEvent(f.sessionId, run.id, {
        type: 'turn.started',
        agentId: 'codex',
        turnId: 'old-turn',
      })
      f.repo.observationUnavailable(run.id, 'Pact crashed before terminal evidence.')
      expect(() => seed(f)).toThrow('confirm rebuilding')
      const candidate = seed(f, 'codex', true)
      f.repo.completeNativeRebuild(
        candidate.id,
        candidate.nativeSessionId,
        undefined,
        candidate.witness,
      )
      const before = f.repo.nativeContext(f.sessionId, 'codex')
      for (const kind of ['missing', 'no_evidence', 'ended'] as const)
        f.repo.recordNativeEvidence(evidenceFor(f, run.id, kind))
      f.repo.settleKnownNativeEnding(run.id)
      expect(f.repo.nativeContext(f.sessionId, 'codex')).toEqual(before)
      expect(f.repo.findRun(run.id)).toMatchObject({
        controlDisposition: 'abandoned',
        nativeOutcome: 'completed',
        dispatchPhase: 'ended',
      })
      expect(f.repo.nativeRecoveryBlocksInput(f.sessionId, 'strict')).toBe(false)
    } finally {
      f.db.close()
    }
  })

  it('writes exactly one durable divider and journal fact for repeated completion acknowledgements', async () => {
    const f = await fixture()
    try {
      const candidate = seed(f)
      f.repo.completeNativeRebuild(
        candidate.id,
        candidate.nativeSessionId,
        undefined,
        candidate.witness,
      )
      f.repo.completeNativeRebuild(
        candidate.id,
        candidate.nativeSessionId,
        undefined,
        candidate.witness,
      )
      f.repo.beginNativeRebuild({
        id: candidate.id,
        sessionId: f.sessionId,
        agentId: 'codex',
        expectedGeneration: 1,
        abandon: false,
      })
      expect(f.db.drizzle.select().from(conversationMessages).all()).toMatchObject([
        { role: 'system', content: 'Codex native session rebuilt' },
      ])
      expect(f.db.drizzle.select().from(agentEventJournal).all()).toHaveLength(1)
      expect(f.repo.nativeContext(f.sessionId, 'codex')?.bindingGeneration).toBe(2)
    } finally {
      f.db.close()
    }
  })

  it('rolls back binding, receipt and divider together if durable journal insertion fails', async () => {
    const f = await fixture()
    try {
      const candidate = seed(f)
      f.db.drizzle.run(
        sql`CREATE TRIGGER reject_rebuild_fact BEFORE INSERT ON agent_event_journal WHEN NEW.event_type = 'native.rebuild_completed' BEGIN SELECT RAISE(ABORT, 'fixture journal failure'); END`,
      )
      expect(() =>
        f.repo.completeNativeRebuild(
          candidate.id,
          candidate.nativeSessionId,
          undefined,
          candidate.witness,
        ),
      ).toThrow('fixture journal failure')
      expect(f.repo.nativeContext(f.sessionId, 'codex')).toBeUndefined()
      expect(f.repo.nativeRebuildOperation(candidate.id)?.stage).toBe('seeding')
      expect(f.db.drizzle.select().from(conversationMessages).all()).toEqual([])
      expect(f.db.drizzle.select().from(agentEventJournal).all()).toEqual([])
    } finally {
      f.db.close()
    }
  })

  it('rejects a malformed initializer executor before mutating the completed binding or divider', async () => {
    const f = await fixture()
    try {
      const candidate = seed(f)
      expect(() =>
        f.repo.completeNativeRebuild(candidate.id, candidate.nativeSessionId, 'not-a-uuid'),
      ).toThrow(/uuid/iu)
      expect(f.repo.nativeContext(f.sessionId, 'codex')).toBeUndefined()
      expect(f.repo.nativeRebuildOperation(candidate.id)?.stage).toBe('seeding')
      expect(f.db.drizzle.select().from(conversationMessages).all()).toEqual([])
      expect(f.db.drizzle.select().from(agentEventJournal).all()).toEqual([])
    } finally {
      f.db.close()
    }
  })

  it.each(['', 'x'.repeat(1025)])(
    'rejects malformed native initialization identities without recording them',
    async (nativeSessionId) => {
      const f = await fixture()
      try {
        const id = randomUUID()
        f.repo.beginNativeRebuild({
          id,
          sessionId: f.sessionId,
          agentId: 'codex',
          expectedGeneration: 1,
          abandon: false,
        })
        f.repo.freezeNativeRebuildSource(id, [], new Map())
        f.repo.markNativeRebuildDispatched(id)
        expect(() => f.repo.recordNativeRebuildIdentity(id, nativeSessionId)).toThrow(/string/iu)
        expect(f.repo.nativeRebuildOperation(id)).toMatchObject({ stage: 'creating' })
        expect(f.repo.nativeRebuildOperation(id)).not.toHaveProperty('provisionalNativeSessionId')
        expect(f.repo.nativeContext(f.sessionId, 'codex')).toBeUndefined()
      } finally {
        f.db.close()
      }
    },
  )

  it('exposes rebuilds with no binding independently and classifies restart by dispatch evidence', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'pact-native-operations-'))
    let db: PactDatabase | undefined
    try {
      const path = join(directory, 'pact.sqlite'),
        f = await fixture(path)
      db = f.db
      const pending = randomUUID()
      f.repo.beginNativeRebuild({
        id: pending,
        sessionId: f.sessionId,
        agentId: 'claude',
        expectedGeneration: 1,
        abandon: false,
      })
      const dispatched = seed(f)
      const snapshot = f.repo.readPage({ scope: 'messages', sessionId: f.sessionId })
      expect(snapshot.scope).toBe('messages')
      if (snapshot.scope !== 'messages') throw Error('Fixture page')
      expect(snapshot.header.rebuildOperations).toHaveLength(2)
      expect(snapshot.header.rebuildOperations).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            agentId: 'claude',
            operation: expect.objectContaining({ id: pending, stage: 'preparing' }),
          }),
          expect.objectContaining({
            agentId: 'codex',
            operation: expect.objectContaining({ id: dispatched.id, stage: 'seeding' }),
          }),
        ]),
      )
      db.close()
      db = await PactDatabase.open({ filePath: path, migrationsFolder })
      db.conversationRepository.recoverInterruptedRuns()
      expect(db.conversationRepository.nativeRebuildOperation(pending)?.stage).toBe('failed')
      expect(db.conversationRepository.nativeRebuildOperation(dispatched.id)?.stage).toBe(
        'unconfirmed',
      )
      expect(db.drizzle.select().from(nativeAgentContexts).all()).toEqual([])
    } finally {
      db?.close()
      await rm(directory, { recursive: true })
    }
  })

  it('binds the startup executor before delivery without inventing possibly-sent status', async () => {
    const f = await fixture()
    try {
      const run = start(f).run,
        executorId = randomUUID()
      const patch = f.repo.recordExecutor(run.id, executorId)
      expect(patch.runs).toMatchObject([{ id: run.id, executorId, dispatchPhase: 'not_sent' }])
      f.repo.recordDispatch(run.id, 'accepted', 'native', executorId)
      expect(() => f.repo.recordExecutor(run.id, randomUUID())).toThrow('no longer owns')
    } finally {
      f.db.close()
    }
  })

  it('keeps an accepted task blocked after restart until native terminal evidence arrives', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'pact-native-accepted-'))
    let db: PactDatabase | undefined
    try {
      const path = join(directory, 'pact.sqlite'),
        f = await fixture(path)
      db = f.db
      const run = start(f).run
      const executorId = randomUUID()
      f.repo.recordExecutor(run.id, executorId)
      f.repo.applyEvent(f.sessionId, run.id, {
        type: 'session.started',
        agentId: 'codex',
        nativeSessionId: 'accepted-native',
      })
      f.repo.recordDispatch(run.id, 'accepted', 'accepted-native', executorId)
      f.repo.applyEvent(f.sessionId, run.id, {
        type: 'turn.started',
        agentId: 'codex',
        turnId: 'accepted-turn',
      })
      db.close()
      db = await PactDatabase.open({ filePath: path, migrationsFolder })
      db.conversationRepository.recoverInterruptedRuns()
      const reopened = { ...f, db, repo: db.conversationRepository }
      expect(reopened.repo.findRun(run.id)).toMatchObject({
        status: 'interrupted',
        dispatchPhase: 'accepted',
      })
      expect(reopened.repo.findRun(run.id)).not.toHaveProperty('nativeOutcome')
      expect(reopened.repo.nativeRecoveryBlocksInput(f.sessionId, 'strict')).toBe(true)
      reopened.repo.recordNativeEvidence(evidenceFor(reopened, run.id, 'no_evidence'))
      expect(reopened.repo.nativeRecoveryBlocksInput(f.sessionId, 'strict')).toBe(true)
      reopened.repo.recordNativeEvidence(evidenceFor(reopened, run.id, 'ended'))
      reopened.repo.settleKnownNativeEnding(run.id)
      expect(reopened.repo.nativeRecoveryBlocksInput(f.sessionId, 'strict')).toBe(false)
      expect(reopened.repo.findRun(run.id)).toMatchObject({
        status: 'completed',
        nativeOutcome: 'completed',
        dispatchPhase: 'ended',
      })
      expect(db.drizzle.select().from(agentRuns).all()).toHaveLength(1)
    } finally {
      db?.close()
      await rm(directory, { recursive: true })
    }
  })

  it('records confirmed native deletion without inventing a successful or ended task', async () => {
    const f = await fixture()
    try {
      const run = start(f).run
      f.repo.applyEvent(f.sessionId, run.id, {
        type: 'session.started',
        agentId: 'codex',
        nativeSessionId: 'deleted-native',
      })
      f.repo.recordDispatch(run.id, 'accepted', 'deleted-native', randomUUID())
      f.repo.observationUnavailable(run.id, 'Native process became unavailable.')
      const evidence = evidenceFor(f, run.id, 'missing')
      expect(() =>
        f.repo.recordNativeEvidence({
          ...evidence,
          identity: { ...evidence.identity, nativeSessionId: 'foreign-native' },
        }),
      ).toThrow('identity does not match')
      f.repo.recordNativeEvidence(evidence)
      expect(f.repo.nativeContext(f.sessionId, 'codex')).toMatchObject({
        state: 'missing',
        continuationState: 'recovery_required',
      })
      expect(f.repo.findRun(run.id)).toMatchObject({
        status: 'interrupted',
        dispatchPhase: 'accepted',
      })
      expect(f.repo.findRun(run.id)).not.toHaveProperty('nativeOutcome')
      expect(f.repo.nativeRecoveryBlocksInput(f.sessionId, 'strict')).toBe(true)
    } finally {
      f.db.close()
    }
  })
})

describe('Session-scoped permission revisions', () => {
  it('freezes existing tasks, revokes full access for retry and keeps model settings frozen', async () => {
    const f = await fixture()
    try {
      const grant = {
        sessionId: f.sessionId,
        agentId: 'codex' as const,
        mode: 'full' as const,
        expectedRevision: 1,
        confirmedFullAccess: true,
      }
      expect(() =>
        f.db.sessionRepository.savePermission({ ...grant, confirmedFullAccess: false }),
      ).toThrow('explicit confirmation')
      f.db.sessionRepository.savePermission(grant)
      const run = start(f).run
      expect(run.permissionMode).toBe('full')
      f.db.sessionRepository.savePermission({
        ...grant,
        mode: 'ask',
        expectedRevision: 2,
        confirmedFullAccess: false,
      })
      expect(f.repo.findRun(run.id)?.permissionMode).toBe('full')
      f.repo.failRun(run.id, 'runtime_incompatible', 'Mode rejected before native delivery', false)
      const retry = seedHistoricalAnswerAttempt(f.db, run.id).run
      expect(retry).toMatchObject({
        permissionMode: 'ask',
        model: 'frozen-model',
        effort: 'high',
        settingsRevision: 2,
      })
      expect(f.db.sessionRepository.find(f.sessionId)?.settings.lead.permissionMode).toBe('ask')
    } finally {
      f.db.close()
    }
  })

  it('fences stale saves, explicit grants and archived sessions without advancing revisions', async () => {
    const f = await fixture()
    try {
      const save = {
        sessionId: f.sessionId,
        agentId: 'codex' as const,
        mode: 'auto' as const,
        expectedRevision: 1,
        confirmedFullAccess: false,
      }
      f.db.sessionRepository.savePermission(save)
      expect(() => f.db.sessionRepository.savePermission({ ...save, mode: 'ask' })).toThrow(
        'settings changed',
      )
      expect(f.db.sessionRepository.find(f.sessionId)?.settingsRevision).toBe(2)
      expect(() =>
        f.db.sessionRepository.savePermission({ ...save, mode: 'full', expectedRevision: 2 }),
      ).toThrow('Full access requires explicit confirmation')
      expect(f.db.sessionRepository.find(f.sessionId)?.settingsRevision).toBe(2)
      f.db.sessionRepository.savePermission({
        ...save,
        agentId: 'codex',
        mode: 'native',
        expectedRevision: 2,
      })
      expect(f.db.sessionRepository.find(f.sessionId)?.settings.lead.permissionMode).toBe('native')
      expect(f.db.sessionRepository.find(f.sessionId)?.settingsRevision).toBe(3)
      f.db.sessionRepository.archive(f.sessionId)
      expect(() =>
        f.db.sessionRepository.savePermission({
          ...save,
          mode: 'full',
          expectedRevision: 3,
          confirmedFullAccess: true,
        }),
      ).toThrow('settings changed')
    } finally {
      f.db.close()
    }
  })

  it('persists Lead permission choice and does not leak it to new sessions or global defaults', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'pact-permissions-reopen-'))
    let db: PactDatabase | undefined
    try {
      const path = join(directory, 'pact.sqlite'),
        f = await fixture(path)
      db = f.db
      const global = db.defaultSessionSettingsRepository.read()
      db.sessionRepository.savePermission({
        sessionId: f.sessionId,
        agentId: 'codex',
        mode: 'full',
        expectedRevision: 1,
        confirmedFullAccess: true,
      })
      db.close()
      db = await PactDatabase.open({ filePath: path, migrationsFolder })
      expect(db.sessionRepository.find(f.sessionId)?.settings.lead.permissionMode).toBe('full')
      const id = randomUUID()
      db.sessionRepository.create(
        {
          id,
          projectId: f.projectId,
          title: 'Unrelated session',
          createdAt: new Date().toISOString(),
        },
        settings,
      )
      expect(db.sessionRepository.find(id)?.settings.lead.permissionMode).toBe('native')
      expect(db.defaultSessionSettingsRepository.read()).toEqual(global)
    } finally {
      db?.close()
      await rm(directory, { recursive: true })
    }
  })
})

it('queries only the target Project and retains old-generation work through abandonment and restart', async () => {
  const f = await fixture()
  try {
    const run = start(f).run
    expect(f.repo.projectHasNativeWork(f.projectId)).toBe(true)
    expect(f.repo.projectHasNativeWork(randomUUID())).toBe(false)
    f.repo.recordNativeEffects(run.id, 'pending')
    f.repo.failRun(run.id, 'unknown_delivery', 'Observer closed', false)
    const candidate = seed(f, 'codex', true)
    f.repo.completeNativeRebuild(
      candidate.id,
      candidate.nativeSessionId,
      undefined,
      candidate.witness,
    )
    expect(f.repo.projectHasNativeWork(f.projectId)).toBe(true)
    f.repo.recoverInterruptedRuns()
    // Abandoned run retains its raw 'unknown' audit fact, while unblocking project workspace gates.
    expect(f.repo.findRun(run.id)?.nativeEffectsState).toBe('unknown')
    expect(f.repo.projectHasNativeWork(f.projectId)).toBe(false)
    // A retained unconfirmed foreground write (State Y) still protects the project checkout.
    const unconfirmed = start(f).run
    f.repo.recordDispatch(unconfirmed.id, 'accepted', 'codex-state-y', randomUUID())
    f.repo.recordNativeEffects(unconfirmed.id, 'pending')
    f.repo.recoverInterruptedRuns()
    expect(f.repo.findRun(unconfirmed.id)).toMatchObject({
      status: 'interrupted',
      dispatchPhase: 'accepted',
      nativeEffectsState: 'unknown',
    })
    expect(f.repo.projectHasNativeWork(f.projectId)).toBe(true)
    f.repo.recordNativeEvidence(evidenceFor(f, unconfirmed.id, 'ended'))
    expect(f.repo.findRun(unconfirmed.id)?.nativeEffectsState).toBe('unknown')
    expect(f.repo.projectHasNativeWork(f.projectId)).toBe(false)
    expect(f.repo.projectHasNativeWork(randomUUID())).toBe(false)
    expect(f.repo.diagnostics().completeReads).toBe(0)
  } finally {
    f.db.close()
  }
})

it('listSessionIdsWithNativeWork returns bounded unsettled session IDs using only partial/work indexes', async () => {
  const f = await fixture()
  try {
    expect(f.repo.listSessionIdsWithNativeWork()).toEqual({ sessionIds: [], truncated: false })

    // Create a second session in the same project so truncation & per-session membership are verified.
    const secondSessionId = randomUUID()
    f.db.sessionRepository.create(
      {
        id: secondSessionId,
        projectId: f.projectId,
        title: 'Second Session',
        createdAt: new Date().toISOString(),
      },
      f.db.sessionRepository.find(f.sessionId)!.settings,
    )

    const run1 = start(f).run
    expect(f.repo.listSessionIdsWithNativeWork()).toEqual({
      sessionIds: [f.sessionId],
      truncated: false,
    })

    const run2 = f.repo.beginRun({
      sessionId: secondSessionId,
      clientMessageId: randomUUID(),
      content: 'Second active run',
      expectedCommentsRevision: 0,
      commentIds: [],
      agentId: 'codex',
      settingsRevision: 1,
      model: null,
      effort: null,
    }).run

    const both = f.repo.listSessionIdsWithNativeWork(128)
    expect(both.truncated).toBe(false)
    expect(both.sessionIds.toSorted()).toEqual([f.sessionId, secondSessionId].toSorted())

    const bounded = f.repo.listSessionIdsWithNativeWork(1)
    expect(bounded.truncated).toBe(true)
    expect(bounded.sessionIds).toHaveLength(1)

    // Verify all 3 hot SQL queries strictly use their partial/composite indexes (zero table scans).
    const runPlan = f.db.drizzle.all(
      sql`EXPLAIN QUERY PLAN SELECT DISTINCT session_id AS sessionId
        FROM agent_runs INDEXED BY agent_runs_session_unsettled_work_idx
        WHERE fork_source_run_id IS NULL
          AND ((status IN ('starting', 'running', 'recovering') AND control_disposition <> 'abandoned')
            OR native_effects_state IN ('pending', 'unknown'))
        LIMIT 129`,
    )
    const rebuildPlan = f.db.drizzle.all(
      sql`EXPLAIN QUERY PLAN SELECT DISTINCT session_id AS sessionId
        FROM native_rebuild_operations INDEXED BY native_rebuild_operations_unsettled_work_idx
        WHERE native_work_state IN ('pending', 'unknown')
        LIMIT 129`,
    )
    const forkPlan = f.db.drizzle.all(
      sql`EXPLAIN QUERY PLAN SELECT DISTINCT f.session_id AS sessionId
        FROM native_fork_intents i INDEXED BY native_fork_intents_work_idx
        INNER JOIN session_fork_operations f ON f.id = i.operation_id
        WHERE i.native_work_state IN ('pending', 'unknown')
        LIMIT 129`,
    )
    expect(JSON.stringify(runPlan)).toContain('agent_runs_session_unsettled_work_idx')
    expect(JSON.stringify(rebuildPlan)).toContain('native_rebuild_operations_unsettled_work_idx')
    expect(JSON.stringify(forkPlan)).toContain('native_fork_intents_work_idx')

    f.repo.failRun(run1.id, 'user_stopped', 'Done', false)
    f.repo.recordNativeEffects(run1.id, 'settled')
    f.repo.failRun(run2.id, 'user_stopped', 'Done', false)
    f.repo.recordNativeEffects(run2.id, 'settled')
    expect(f.repo.listSessionIdsWithNativeWork()).toEqual({ sessionIds: [], truncated: false })
  } finally {
    f.db.close()
  }
})

it('keeps creation-work identity independent of superseded recovery stages and late failures', async () => {
  const f = await fixture()
  try {
    const first = seed(f),
      oldActor = randomUUID()
    f.db.drizzle
      .update(nativeRebuildOperations)
      .set({ creationExecutorId: oldActor })
      .where(eq(nativeRebuildOperations.id, first.id))
      .run()
    f.repo.failNativeRebuild(first.id, 'Reply lost')
    const next = seed(f, 'codex', true),
      newActor = randomUUID()
    f.db.drizzle
      .update(nativeRebuildOperations)
      .set({ creationExecutorId: newActor })
      .where(eq(nativeRebuildOperations.id, next.id))
      .run()
    f.repo.recordNativeRebuildWork(first.id, oldActor, first.nativeSessionId, 'settled')
    expect(f.repo.projectHasNativeWork(f.projectId)).toBe(true)
    expect(() =>
      f.repo.recordNativeRebuildWork(next.id, oldActor, next.nativeSessionId, 'settled'),
    ).toThrow('another creation actor')
    expect(() =>
      f.repo.recordNativeRebuildWork(next.id, newActor, 'wrong-candidate', 'settled'),
    ).toThrow('another creation actor')
    f.repo.recoverInterruptedRuns()
    // Crashed unconfirmed rebuild with unknown work state no longer bricks workspace gates.
    expect(f.repo.projectHasNativeWork(f.projectId)).toBe(false)
    f.repo.recordNativeRebuildWork(next.id, newActor, next.nativeSessionId, 'settled')
    f.repo.failNativeRebuild(next.id, 'Late failure after natural ending')
    expect(f.repo.projectHasNativeWork(f.projectId)).toBe(false)
    expect(f.repo.nativeRebuildOperation(first.id)?.stage).toBe('superseded')
    expect(f.repo.nativeRebuildOperation(next.id)?.stage).toBe('unconfirmed')
  } finally {
    f.db.close()
  }
})

it('uses partial unsettled-work indexes without scanning a thousand ended historical Runs', async () => {
  const f = await fixture()
  try {
    const original = start(f).run
    f.repo.failRun(original.id, 'agent_process_crash', 'Never dispatched', false)
    const seedSettled = (count: number) =>
      f.db.drizzle
        .insert(agentRuns)
        .values(
          Array.from({ length: count }, () => ({
            contextMode: 'incremental_handoff' as const,
            id: randomUUID(),
            sessionId: f.sessionId,
            userMessageId: original.userMessageId,
            agentId: 'codex' as const,
            status: 'completed' as const,
            nativeEffectsState: 'settled' as const,
            settingsRevision: 1,
            attemptCount: 1,
            createdAt: original.createdAt,
            updatedAt: original.updatedAt,
          })),
        )
        .run()
    seedSettled(100)
    expect(f.repo.projectHasNativeWork(f.projectId)).toBe(false)
    const sqlite: unknown = Reflect.get(f.db.drizzle, '$client')
    if (!(sqlite instanceof Database)) throw new Error('Missing fixture SQLite client.')
    const queries: { query: string; params: unknown[] }[] = []
    const traced = drizzle(sqlite, {
      schema,
      logger: {
        logQuery: (query, params) => {
          if (queries.length >= 8) throw new Error('Native-work query capture exceeds its bound.')
          queries.push({ query, params })
        },
      },
    })
    const production = new ConversationRepository(traced)
    queries.length = 0
    expect(production.projectHasNativeWork(f.projectId)).toBe(false)
    const projectQuery = queries.find(
      (item) =>
        item.query.includes('FROM sessions WHERE project_id') &&
        item.query.includes('agent_runs') &&
        item.query.includes('native_rebuild_operations'),
    )
    if (!projectQuery) throw new Error('Production projectHasNativeWork query was not observed.')
    const projectPlan = sqlite
      .prepare(`EXPLAIN QUERY PLAN ${projectQuery.query}`)
      .all(...projectQuery.params)
    expect(production.sessionHasNativeWork(f.sessionId)).toBe(false)
    expect(production.bindingHasUnsettledWork(f.sessionId, 'codex', 1)).toBe(false)
    const capturePlans = () =>
      queries
        .filter(
          (item) =>
            item.query.includes('agent_runs') || item.query.includes('native_rebuild_operations'),
        )
        .map((item) => ({
          query: item.query,
          plan: sqlite.prepare(`EXPLAIN QUERY PLAN ${item.query}`).all(...item.params),
          rows: sqlite.prepare(item.query).all(...item.params).length,
        }))
    const partialStats = () =>
      sqlite
        .prepare<unknown[], { name: string; cells: number; bytes: number }>(
          `SELECT name, sum(ncell) AS cells, sum(pgsize) AS bytes FROM dbstat WHERE name IN ('agent_runs_session_unsettled_work_idx','native_rebuild_operations_unsettled_work_idx','agent_runs_native_quit_unsettled_idx','agent_runs_native_generation_latest_idx') GROUP BY name ORDER BY name`,
        )
        .all()
    const before = capturePlans(),
      beforeStats = partialStats()
    seedSettled(900)
    queries.length = 0
    expect(production.projectHasNativeWork(f.projectId)).toBe(false)
    expect(production.sessionHasNativeWork(f.sessionId)).toBe(false)
    expect(production.bindingHasUnsettledWork(f.sessionId, 'codex', 1)).toBe(false)
    const after = capturePlans(),
      afterStats = partialStats()
    expect(after).toEqual(before)
    expect(
      after.every(
        (item) =>
          !JSON.stringify(item.plan).match(/SCAN (agent_runs|native_rebuild_operations)\b/u),
      ),
    ).toBe(true)
    expect(
      after
        .filter((item) => item.query.includes('agent_runs'))
        .every((item) =>
          /agent_runs_(session_unsettled_work|native_quit_unsettled)_idx/u.test(
            JSON.stringify(item.plan),
          ),
        ),
    ).toBe(true)
    expect(
      after
        .filter((item) => item.query.includes('native_rebuild_operations'))
        .every(
          (item) =>
            JSON.stringify(item.plan).includes('native_rebuild_operations_one_pending_idx') &&
            JSON.stringify(item.plan).includes('native_rebuild_operations_unsettled_work_idx'),
        ),
    ).toBe(true)
    const bindingPlans = after.filter((item) =>
      JSON.stringify(item.plan).includes('agent_runs_native_quit_unsettled_idx'),
    )
    expect(bindingPlans.length).toBeGreaterThanOrEqual(3)
    expect(bindingPlans.every((item) => item.rows === 0)).toBe(true)
    expect(afterStats.filter((item) => item.name.includes('_unsettled'))).toEqual(
      beforeStats.filter((item) => item.name.includes('_unsettled')),
    )
    expect(
      afterStats.find((item) => item.name === 'agent_runs_native_generation_latest_idx')!.cells,
    ).toBeGreaterThan(
      beforeStats.find((item) => item.name === 'agent_runs_native_generation_latest_idx')!.cells,
    )
    expect(JSON.stringify(projectPlan)).toContain('agent_runs_native_quit_unsettled_idx')
    expect(JSON.stringify(projectPlan)).toContain('native_rebuild_operations_one_pending_idx')
    expect(JSON.stringify(projectPlan)).toContain('native_rebuild_operations_unsettled_work_idx')
    expect(JSON.stringify(projectPlan)).toContain('sessions_project_native_work_idx')
    expect(JSON.stringify(projectPlan)).not.toContain('SCAN agent_runs')
    expect(JSON.stringify(projectPlan)).not.toContain('SCAN native_rebuild_operations')
    expect(f.repo.diagnostics().completeReads).toBe(0)
  } finally {
    f.db.close()
  }
})

it.each([
  {
    status: 'running',
    control: 'retained',
    effects: 'settled',
    dispatchPhase: 'accepted',
    nativeOutcome: null,
    expected: true,
  },
  {
    status: 'running',
    control: 'abandoned',
    effects: 'settled',
    dispatchPhase: 'accepted',
    nativeOutcome: null,
    expected: false,
  },
  {
    status: 'failed',
    control: 'abandoned',
    effects: 'unknown',
    dispatchPhase: 'accepted',
    nativeOutcome: null,
    expected: false,
  },
  {
    status: 'interrupted',
    control: 'retained',
    effects: 'unknown',
    dispatchPhase: 'not_sent',
    nativeOutcome: null,
    expected: true,
  },
  {
    status: 'interrupted',
    control: 'retained',
    effects: 'unknown',
    dispatchPhase: 'accepted',
    nativeOutcome: null,
    expected: true,
  },
  {
    status: 'completed',
    control: 'retained',
    effects: 'unknown',
    dispatchPhase: 'ended',
    nativeOutcome: 'completed',
    expected: false,
  },
  {
    status: 'completed',
    control: 'retained',
    effects: 'pending',
    dispatchPhase: 'ended',
    nativeOutcome: 'completed',
    expected: true,
  },
  {
    status: 'completed',
    control: 'retained',
    effects: 'settled',
    dispatchPhase: 'ended',
    nativeOutcome: 'completed',
    expected: false,
  },
] as const)(
  'keeps native-work gate semantics for $status/$control/$effects/$dispatchPhase',
  async ({ status, control, effects, dispatchPhase, nativeOutcome, expected }) => {
    const f = await fixture()
    try {
      const run = start(f).run
      f.db.drizzle
        .update(agentRuns)
        .set({
          status,
          controlDisposition: control,
          nativeEffectsState: effects,
          dispatchPhase,
          nativeOutcome,
        })
        .where(eq(agentRuns.id, run.id))
        .run()
      expect(f.repo.sessionHasNativeWork(f.sessionId)).toBe(expected)
      expect(f.repo.projectHasNativeWork(f.projectId)).toBe(expected)
    } finally {
      f.db.close()
    }
  },
)

it('excludes inherited Fork Runs from both native-work gates even when their historical state is active', async () => {
  const f = await fixture()
  try {
    const source = start(f).run
    f.repo.failRun(source.id, 'agent_process_crash', 'Never dispatched', false)
    f.db.drizzle
      .insert(agentRuns)
      .values({
        contextMode: 'incremental_handoff' as const,
        id: randomUUID(),
        sessionId: f.sessionId,
        userMessageId: source.userMessageId,
        agentId: 'codex',
        forkSourceRunId: source.id,
        status: 'running',
        nativeEffectsState: 'unknown',
        settingsRevision: 1,
        attemptCount: 1,
        createdAt: source.createdAt,
        updatedAt: source.updatedAt,
      })
      .run()
    expect(f.repo.sessionHasNativeWork(f.sessionId)).toBe(false)
    expect(f.repo.projectHasNativeWork(f.projectId)).toBe(false)
  } finally {
    f.db.close()
  }
})

it.each(['pending', 'unknown', 'settled'] as const)(
  'retains the Rebuild native-work branch for %s work on unconfirmed vs active stage',
  async (state) => {
    const f = await fixture()
    try {
      const creation = seed(f)
      // Active seeding stage always blocks workspace gates even if work state settled early.
      f.db.drizzle
        .update(nativeRebuildOperations)
        .set({ nativeWorkState: state })
        .where(eq(nativeRebuildOperations.id, creation.id))
        .run()
      expect(f.repo.sessionHasNativeWork(f.sessionId)).toBe(true)
      expect(f.repo.projectHasNativeWork(f.projectId)).toBe(true)
      // Once crashed into unconfirmed stage, only live pending work blocks; historical unknown unblocks.
      f.db.drizzle
        .update(nativeRebuildOperations)
        .set({ stage: 'unconfirmed', nativeWorkState: state })
        .where(eq(nativeRebuildOperations.id, creation.id))
        .run()
      expect(f.repo.sessionHasNativeWork(f.sessionId)).toBe(state === 'pending')
      expect(f.repo.projectHasNativeWork(f.projectId)).toBe(state === 'pending')
    } finally {
      f.db.close()
    }
  },
)

it('offers a first Retry after observation loss and upgrades only an unsuccessful explicit check', async () => {
  const f = await fixture()
  try {
    const run = start(f).run
    f.repo.applyEvent(f.sessionId, run.id, {
      type: 'session.started',
      agentId: 'codex',
      nativeSessionId: 'native-lost-ack',
    })
    f.repo.recordDispatch(run.id, 'possibly_sent', 'native-lost-ack', randomUUID())
    f.repo.recordNativeEvidence(evidenceFor(f, run.id, 'no_evidence'), 'retry')
    f.repo.observationUnavailable(run.id, 'Transport lost')
    expect(f.repo.nativeContext(f.sessionId, 'codex')?.recoveryAction).toBe('retry')
    f.repo.recordNativeEvidence(evidenceFor(f, run.id, 'no_evidence'))
    expect(f.repo.nativeContext(f.sessionId, 'codex')?.recoveryAction).toBe('rebuild')
    f.repo.recordNativeEvidence(evidenceFor(f, run.id, 'no_evidence'), 'retry')
    expect(f.repo.nativeContext(f.sessionId, 'codex')?.recoveryAction).toBe('rebuild')
    expect(f.repo.findRun(run.id)?.dispatchPhase).toBe('possibly_sent')
    expect(f.repo.findRun(run.id)?.nativeOutcome).toBeUndefined()
  } finally {
    f.db.close()
  }
})

it('projects response_too_large as retry_check while recoveryAction is retry and as rebuild_offer once recoveryAction is rebuild', async () => {
  const f = await fixture()
  try {
    const agySessionId = randomUUID()
    f.db.sessionRepository.create(
      {
        id: agySessionId,
        projectId: f.projectId,
        title: 'Recovery Agy',
        createdAt: new Date().toISOString(),
      },
      {
        lead: { agentId: 'agy', model: null, effort: null },
        roles: [defaultBuiltInAdvisorRole('codex')],
      },
    )
    const agyFixture: Fixture = { ...f, sessionId: agySessionId }
    const run = start(agyFixture, 'agy').run
    const nativeSessionId = randomUUID()
    f.repo.applyEvent(agySessionId, run.id, {
      type: 'session.started',
      agentId: 'agy',
      nativeSessionId,
    })
    f.repo.recordDispatch(run.id, 'possibly_sent', nativeSessionId, randomUUID())
    f.repo.recordNativeEvidence(
      {
        kind: 'no_evidence',
        reason: 'Notification queue overflowed.',
        identity: {
          sessionId: agySessionId,
          agentId: 'agy',
          runId: run.id,
          requestId: run.id,
          nativeSessionId,
          bindingGeneration: 1,
        },
      },
      'retry',
    )
    f.repo.failRun(
      run.id,
      'response_too_large',
      'Antigravity notification queue exceeded its 8 MiB / 4096-item capacity.',
      false,
    )

    const retryContext = f.repo.nativeContext(agySessionId, 'agy')!
    expect(retryContext.recoveryAction).toBe('retry')
    const retryIssues = projectSessionIssues(agySessionId, [retryContext], [f.repo.findRun(run.id)])
    expect(retryIssues.inputGate).toBe('open')
    expect(retryIssues.agents.find((issue) => issue.agentId === 'agy')).toMatchObject({
      agentId: 'agy',
      phase: 'notice',
      action: 'none',
    })

    // Simulating a checkNativeBinding failure that persists `response_too_large` with `recoveryAction: 'rebuild'`
    // still projects a non-blocking notice without locking the composer or offering Rebuild.
    f.repo.setContinuation(
      agySessionId,
      'agy',
      'recovery_required',
      'Native state check failed: Antigravity text/metadata exceeds the 8 MiB inspection budget.',
      retryContext.bindingGeneration,
      {
        kind: 'response_too_large',
        message: 'Antigravity text/metadata exceeds the 8 MiB inspection budget.',
        action: 'rebuild',
      },
    )
    const rebuildContext = f.repo.nativeContext(agySessionId, 'agy')!
    expect(rebuildContext.recoveryAction).toBe('rebuild')
    const rebuildIssues = projectSessionIssues(
      agySessionId,
      [rebuildContext],
      [f.repo.findRun(run.id)],
      [],
      [],
      [],
      { sanitize: (value) => value },
    )
    expect(rebuildIssues.inputGate).toBe('open')
    expect(rebuildIssues.agents.find((issue) => issue.agentId === 'agy')).toMatchObject({
      agentId: 'agy',
      phase: 'notice',
      action: 'none',
      noticeTone: 'warn',
      titleKey: 'conversation.notice.response_too_large',
    })
  } finally {
    f.db.close()
  }
})

describe('clean user stop persistence and issue projection', () => {
  it.each(['interrupted', 'completed'] as const)(
    'settles post-dispatch user_stopped cleanly for %s outcome without warning cards',
    async (outcome) => {
      const f = await fixture()
      try {
        const run = start(f).run
        const executorId = randomUUID()
        f.repo.applyEvent(f.sessionId, run.id, {
          type: 'session.started',
          agentId: 'codex',
          nativeSessionId: `native-clean-stop-${outcome}`,
        })
        f.repo.recordDispatch(run.id, 'accepted', `native-clean-stop-${outcome}`, executorId)
        f.repo.applyEvent(f.sessionId, run.id, {
          type: 'turn.started',
          agentId: 'codex',
          turnId: `turn-${outcome}`,
        })
        f.repo.applyEvent(f.sessionId, run.id, {
          type: 'tool.started',
          agentId: 'codex',
          turnId: `turn-${outcome}`,
          toolCallId: 'cmd-1',
          toolName: 'exec_command',
          title: 'Running build',
        })
        f.repo.failRun(run.id, 'user_stopped', 'Stopped by user.', true)
        // While foreground drain is active, suppress lostForeground warning and hold send_blocked.
        const drainingIssues = projectSessionIssues(
          f.sessionId,
          [f.repo.nativeContext(f.sessionId, 'codex')!],
          [f.repo.findRun(run.id)],
          [],
          [],
          [],
          { stoppingRunId: run.id },
        )
        expect(drainingIssues.agents).toEqual([])
        expect(drainingIssues.inputGate).toBe('send_blocked')
        expect(drainingIssues.stoppingAgentId).toBe('codex')

        f.repo.recordNativeEvidence({
          kind: 'ended',
          source: 'live_terminal',
          outcome,
          identity: {
            sessionId: f.sessionId,
            agentId: 'codex',
            runId: run.id,
            requestId: run.id,
            nativeSessionId: `native-clean-stop-${outcome}`,
            nativeTurnId: `turn-${outcome}`,
            bindingGeneration: 1,
            executorId,
          },
        })
        f.repo.recordNativeEffects(run.id, 'settled')
        f.repo.settleKnownNativeEnding(run.id)
        const settled = f.repo.findRun(run.id)!
        expect(settled.status).toBe('interrupted')
        expect(settled.failureKind).toBe('user_stopped')
        expect(settled.dispatchPhase).toBe('ended')
        expect(settled.nativeOutcome).toBe(outcome)

        const context = f.repo.nativeContext(f.sessionId, 'codex')!
        expect(context.state).toBe('active')
        expect(context.continuationState).toBe('ready')
        expect(context.nativeSessionId).toBe(`native-clean-stop-${outcome}`)

        const activities = f.repo.readPage({
          scope: 'activities',
          sessionId: f.sessionId,
          runId: run.id,
        })
        if (activities.scope !== 'activities') throw new Error('Expected activities page')
        expect(activities.activities[0]?.activity.status).toBe('interrupted')

        const issues = projectSessionIssues(f.sessionId, [context], [settled])
        expect(issues.agents).toEqual([])
        expect(issues.inputGate).toBe('open')
        expect(issues.stoppingAgentId).toBeUndefined()
      } finally {
        f.db.close()
      }
    },
  )

  it('settles pre-dispatch user_stopped without warning cards and preserves recovery for failed, unconfirmed, or output_unavailable runs', async () => {
    const f = await fixture()
    try {
      // 1. Pre-dispatch user_stopped (not_sent) -> clean, zero issues.
      const pre = start(f).run
      f.repo.failRun(pre.id, 'user_stopped', 'Stopped by user.', true)
      const preRun = f.repo.findRun(pre.id)!
      expect(preRun.status).toBe('interrupted')
      expect(preRun.dispatchPhase).toBe('not_sent')
      expect(projectSessionIssues(f.sessionId, [], [preRun])).toMatchObject({
        agents: [],
        inputGate: 'open',
      })

      // 2. Unconfirmed post-dispatch user_stopped (10s timeout, dispatchPhase stays accepted) -> MUST surface a notice while keeping interactive input open!
      const timedOut = start(f).run
      const timedOutExec = randomUUID()
      f.repo.applyEvent(f.sessionId, timedOut.id, {
        type: 'session.started',
        agentId: 'codex',
        nativeSessionId: 'native-timeout-stop',
      })
      f.repo.recordDispatch(timedOut.id, 'accepted', 'native-timeout-stop', timedOutExec)
      f.repo.failRun(timedOut.id, 'user_stopped', 'Stopped by user.', true)
      const timedOutIssues = projectSessionIssues(
        f.sessionId,
        [f.repo.nativeContext(f.sessionId, 'codex')!],
        [f.repo.findRun(timedOut.id)],
      )
      expect(timedOutIssues.agents.length).toBeGreaterThan(0)
      expect(timedOutIssues.agents[0]).toMatchObject({ phase: 'notice', action: 'none' })
      expect(timedOutIssues.inputGate).toBe('open')

      // 3. Real native 'failed' outcome after user_stopped -> MUST NOT be masked as clean stop!
      f.repo.recordNativeEvidence({
        kind: 'ended',
        source: 'live_terminal',
        outcome: 'failed',
        identity: {
          sessionId: f.sessionId,
          agentId: 'codex',
          runId: timedOut.id,
          requestId: timedOut.id,
          nativeSessionId: 'native-timeout-stop',
          bindingGeneration: 1,
          executorId: timedOutExec,
        },
      })
      f.repo.recordNativeEffects(timedOut.id, 'settled')
      f.repo.settleKnownNativeEnding(timedOut.id)
      const failedSettled = f.repo.findRun(timedOut.id)!
      expect(failedSettled.nativeOutcome).toBe('failed')
      // Settled native failure with healthy context stays quiet above Composer (shown inline in transcript).
      const failedIssues = projectSessionIssues(
        f.sessionId,
        [f.repo.nativeContext(f.sessionId, 'codex')!],
        [failedSettled],
      )
      expect(failedIssues.agents).toEqual([])

      // 4. Real pact.output_unavailable + racing completed -> MUST NOT settle cleanly!
      const unavail = start(f, 'claude').run
      const unavailExec = randomUUID()
      f.repo.applyEvent(f.sessionId, unavail.id, {
        type: 'session.started',
        agentId: 'claude',
        nativeSessionId: 'claude-unavail-stop',
      })
      f.repo.recordDispatch(unavail.id, 'accepted', 'claude-unavail-stop', unavailExec)
      f.repo.failRun(unavail.id, 'user_stopped', 'Stopped by user.', true)
      f.db.drizzle
        .insert(agentEventJournal)
        .values({
          sessionId: f.sessionId,
          runId: unavail.id,
          sequence: 99,
          eventType: 'pact.output_unavailable',
          payload: JSON.stringify({ reason: 'disk full' }),
          createdAt: new Date().toISOString(),
        })
        .run()
      f.repo.recordNativeEvidence({
        kind: 'ended',
        source: 'live_terminal',
        outcome: 'completed',
        identity: {
          sessionId: f.sessionId,
          agentId: 'claude',
          runId: unavail.id,
          requestId: unavail.id,
          nativeSessionId: 'claude-unavail-stop',
          bindingGeneration: 1,
          executorId: unavailExec,
        },
      })
      f.repo.recordNativeEffects(unavail.id, 'settled')
      f.repo.settleKnownNativeEnding(unavail.id)
      const unavailSettled = f.repo.findRun(unavail.id)!
      expect(unavailSettled.status).toBe('interrupted')
      // Settled interrupted run stays quiet above Composer when context is healthy (shown in transcript),
      // while unknown effects still surface recovery with resultDisposition: 'incomplete'.
      const unavailIssues = projectSessionIssues(
        f.sessionId,
        [f.repo.nativeContext(f.sessionId, 'claude')!],
        [{ ...unavailSettled, nativeEffectsState: 'unknown' }],
        [],
        [unavail.id],
      )
      expect(unavailIssues.agents).toContainEqual(
        expect.objectContaining({
          agentId: 'claude',
          resultDisposition: 'incomplete',
        }),
      )
    } finally {
      f.db.close()
    }
  })

  it('keeps a lead_cancelled prefix and reason across a database reopen and late completed read-back', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'pact-committed-stop-'))
    const filePath = join(directory, 'reopen.sqlite')
    const f = await fixture(filePath)
    const id = start(f).run.id
    try {
      f.repo.applyEvent(f.sessionId, id, {
        type: 'session.started',
        agentId: 'codex',
        nativeSessionId: 'native-cancel',
      })
      f.repo.recordDispatch(id, 'accepted', 'native-cancel', randomUUID())
      f.repo.applyEvent(f.sessionId, id, {
        type: 'turn.started',
        agentId: 'codex',
        turnId: 'cancelled-turn',
      })
      f.repo.applyEvent(f.sessionId, id, {
        type: 'text.delta',
        agentId: 'codex',
        turnId: 'cancelled-turn',
        outputId: 'answer',
        text: 'Frozen',
      })
      f.repo.failRun(id, 'lead_cancelled', 'No longer needed', true)
      f.repo.applyArchivedEvent(f.sessionId, id, {
        type: 'turn.completed',
        agentId: 'codex',
        turnId: 'cancelled-turn',
        outcome: 'completed',
      })
      f.repo.recordNativeEffects(id, 'settled')
      f.db.close()
      const reopened = await PactDatabase.open({ filePath, migrationsFolder })
      try {
        const repo = reopened.conversationRepository
        repo.recoverInterruptedRuns()
        await repo.recordNativeOutputComplete(
          id,
          { outputId: 'answer', text: 'Late text after cancellation', completeness: 'complete' },
          new AbortController().signal,
        )
        repo.settleKnownNativeEnding(id)
        expect(repo.findRun(id)).toMatchObject({
          status: 'interrupted',
          failureKind: 'lead_cancelled',
        })
        const page = repo.readPage({ scope: 'messages', sessionId: f.sessionId })
        if (page.scope !== 'messages') throw Error('Missing messages')
        expect(
          page.messages
            .filter(({ message }) => message.role === 'assistant')
            .map((entry) => (entry.kind === 'complete' ? entry.message.content : entry.kind)),
        ).toEqual(['Frozen'])
        expect(
          reopened.drizzle
            .select({
              content: conversationMessages.content,
              visible: conversationMessages.isVisible,
            })
            .from(conversationMessages)
            .where(eq(conversationMessages.runId, id))
            .all(),
        ).toContainEqual({ content: 'Late text after cancellation', visible: false })
        expect(nativeSessionIssueMetadata(reopened.drizzle, f.sessionId).issues.agents).toEqual([])
      } finally {
        reopened.close()
      }
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
  it.each(['user_stopped', 'lead_cancelled'] as const)(
    'preserves frozen visible prefix on Retry recovery and late native completion for %s',
    async (kind) => {
      const f = await fixture()
      try {
        // 1. Retry recordNativeOutputComplete must NOT replace the frozen visible prefix of a user_stopped run.
        const r1 = start(f).run
        const exec1 = randomUUID()
        f.repo.applyEvent(f.sessionId, r1.id, {
          type: 'session.started',
          agentId: 'codex',
          nativeSessionId: 'native-retry-stop',
        })
        f.repo.recordDispatch(r1.id, 'accepted', 'native-retry-stop', exec1)
        f.repo.applyEvent(f.sessionId, r1.id, {
          type: 'turn.started',
          agentId: 'codex',
          turnId: 'turn-retry-stop',
        })
        f.repo.applyEvent(f.sessionId, r1.id, {
          type: 'text.delta',
          agentId: 'codex',
          turnId: 'turn-retry-stop',
          outputId: 'answer',
          text: 'Frozen visible prefix',
        })
        f.repo.failRun(r1.id, kind, 'Stopped.', true)
        expect(f.repo.hasCommittedStop(r1.id)).toBe(true)
        expect(f.repo.hasCommittedUserStop(r1.id)).toBe(kind === 'user_stopped')
        const visibleBefore = f.db.drizzle
          .select()
          .from(conversationMessages)
          .where(eq(conversationMessages.runId, r1.id))
          .all()
          .find((m) => m.role === 'assistant' && m.isVisible)!
        await f.repo.recordNativeOutputComplete(
          r1.id,
          {
            outputId: 'answer',
            text: 'Late full recovered answer from Retry.',
            completeness: 'complete',
          },
          new AbortController().signal,
        )
        const msgsAfter = f.db.drizzle
          .select()
          .from(conversationMessages)
          .where(eq(conversationMessages.runId, r1.id))
          .all()
          .filter((m) => m.role === 'assistant')
        const visibleAfter = msgsAfter.filter((m) => m.isVisible)
        expect(visibleAfter).toHaveLength(1)
        expect(visibleAfter[0]?.id).toBe(visibleBefore.id)
        expect(visibleAfter[0]?.content).toBe('Frozen visible prefix')
        expect(
          msgsAfter.some((m) => !m.isVisible && m.content.includes('Late full recovered')),
        ).toBe(true)

        // 2. B-F6 synthetic turn.completed(failed) after verified ended/completed keeps user_stopped neutral,
        // and nativeSessionIssueMetadata reports zero agents just like projectSessionIssues.
        f.repo.recordNativeEvidence({
          kind: 'ended',
          source: 'live_terminal',
          outcome: 'completed',
          identity: {
            sessionId: f.sessionId,
            agentId: 'codex',
            runId: r1.id,
            requestId: r1.id,
            nativeSessionId: 'native-retry-stop',
            nativeTurnId: 'turn-retry-stop',
            bindingGeneration: 1,
            executorId: exec1,
          },
        })
        f.repo.applyArchivedEvent(f.sessionId, r1.id, {
          type: 'turn.completed',
          agentId: 'codex',
          turnId: 'turn-retry-stop',
          outcome: 'failed',
        })
        f.repo.recordNativeEffects(r1.id, 'settled')
        f.repo.settleKnownNativeEnding(r1.id)
        expect(f.repo.findRun(r1.id)).toMatchObject({
          status: 'interrupted',
          failureKind: kind,
          nativeOutcome: 'completed',
        })
        expect(nativeSessionIssueMetadata(f.db.drizzle, f.sessionId).issues.agents).toEqual([])
        expect(
          f.repo.read(f.sessionId).messages.find((m) => m.id === visibleBefore.id)?.content,
        ).toBe('Frozen visible prefix')

        // 3. Stop + real recordOutputFailure + racing completed NEVER promotes run back to completed!
        const r2 = start(f, 'claude').run
        const exec2 = randomUUID()
        f.repo.applyEvent(f.sessionId, r2.id, {
          type: 'session.started',
          agentId: 'claude',
          nativeSessionId: 'claude-outfail-stop',
        })
        f.repo.recordDispatch(r2.id, 'accepted', 'claude-outfail-stop', exec2)
        f.repo.failRun(r2.id, 'user_stopped', 'Stopped by user.', true)
        f.repo.recordOutputFailure(r2.id, {
          kind: 'response_too_large',
          message: 'Output exceeded storage limit.',
        })
        f.repo.recordNativeEvidence({
          kind: 'ended',
          source: 'live_terminal',
          outcome: 'completed',
          identity: {
            sessionId: f.sessionId,
            agentId: 'claude',
            runId: r2.id,
            requestId: r2.id,
            nativeSessionId: 'claude-outfail-stop',
            bindingGeneration: 1,
            executorId: exec2,
          },
        })
        f.repo.recordNativeEffects(r2.id, 'settled')
        f.repo.settleKnownNativeEnding(r2.id)
        expect(f.repo.findRun(r2.id)?.status).toBe('interrupted')
        expect(f.repo.findRun(r2.id)?.failureKind).toBe('response_too_large')

        // 4. Carbon F1: restorePreDispatchContext discards fresh 0-turn context but preserves established bindings.
        const fFresh = await fixture()
        try {
          const freshRun = start(fFresh, 'claude').run
          fFresh.repo.applyEvent(fFresh.sessionId, freshRun.id, {
            type: 'session.started',
            agentId: 'claude',
            nativeSessionId: 'claude-fresh-0turn',
          })
          fFresh.repo.recordDispatch(freshRun.id, 'rejected', 'claude-fresh-0turn', randomUUID())
          fFresh.repo.failRun(freshRun.id, 'user_stopped', 'Stopped by user.', true)
          fFresh.repo.recordNativeEffects(
            freshRun.id,
            'not_dispatched',
            'stopped_before_native_dispatch',
          )
          const discardedPatch = fFresh.repo.restorePreDispatchContext(freshRun.id)
          expect(discardedPatch).toBeDefined()
          expect(fFresh.repo.nativeContext(fFresh.sessionId, 'claude')).toBeUndefined()
          expect(
            nativeSessionIssueMetadata(fFresh.db.drizzle, fFresh.sessionId).issues,
          ).toMatchObject({
            agents: [],
            inputGate: 'open',
          })

          // Established binding (Run 1 accepted & completed; Run 2 stopped pre-dispatch) stays active/ready!
          const estRun1 = start(fFresh, 'codex').run
          const estExec = randomUUID()
          fFresh.repo.applyEvent(fFresh.sessionId, estRun1.id, {
            type: 'session.started',
            agentId: 'codex',
            nativeSessionId: 'codex-established',
          })
          fFresh.repo.recordDispatch(estRun1.id, 'accepted', 'codex-established', estExec)
          fFresh.repo.applyEvent(fFresh.sessionId, estRun1.id, {
            type: 'text.completed',
            agentId: 'codex',
            turnId: 'turn-est-1',
            outputId: 'answer',
            text: 'Completed turn 1.',
          })
          fFresh.repo.recordNativeEvidence({
            kind: 'ended',
            source: 'live_terminal',
            outcome: 'completed',
            identity: {
              sessionId: fFresh.sessionId,
              agentId: 'codex',
              runId: estRun1.id,
              requestId: estRun1.id,
              nativeSessionId: 'codex-established',
              nativeTurnId: 'turn-est-1',
              bindingGeneration: 1,
              executorId: estExec,
            },
          })
          fFresh.repo.recordNativeEffects(estRun1.id, 'settled')
          fFresh.repo.settleKnownNativeEnding(estRun1.id)

          const estRun2 = start(fFresh, 'codex').run
          fFresh.repo.setContinuation(fFresh.sessionId, 'codex', 'responding', undefined, 1)
          fFresh.repo.recordDispatch(estRun2.id, 'rejected', 'codex-established', estExec)
          fFresh.repo.failRun(estRun2.id, 'user_stopped', 'Stopped by user.', true)
          fFresh.repo.recordNativeEffects(
            estRun2.id,
            'not_dispatched',
            'stopped_before_native_dispatch',
          )
          expect(fFresh.repo.restorePreDispatchContext(estRun2.id)).toBeDefined()
          expect(fFresh.repo.nativeContext(fFresh.sessionId, 'codex')).toMatchObject({
            nativeSessionId: 'codex-established',
            state: 'active',
            continuationState: 'ready',
          })
        } finally {
          fFresh.db.close()
        }

        // 5. Astra #1: failRun with explicit { userStopped: true } on output flush failure preserves
        // real failure visibility while blocking Retry from promoting the run back to completed.
        const fFlushFail = await fixture()
        try {
          const rFlush = start(fFlushFail, 'codex').run
          const execFlush = randomUUID()
          fFlushFail.repo.applyEvent(fFlushFail.sessionId, rFlush.id, {
            type: 'session.started',
            agentId: 'codex',
            nativeSessionId: 'codex-flush-fail',
          })
          fFlushFail.repo.recordDispatch(rFlush.id, 'accepted', 'codex-flush-fail', execFlush)
          fFlushFail.repo.applyEvent(fFlushFail.sessionId, rFlush.id, {
            type: 'text.delta',
            agentId: 'codex',
            turnId: 'turn-flush',
            outputId: 'answer',
            text: 'Prefix before flush fail',
          })
          fFlushFail.repo.failRun(
            rFlush.id,
            'protocol_error',
            'Latest output could not be saved.',
            true,
            { userStopped: true },
          )
          fFlushFail.repo.recordNativeEvidence({
            kind: 'ended',
            source: 'live_terminal',
            outcome: 'completed',
            identity: {
              sessionId: fFlushFail.sessionId,
              agentId: 'codex',
              runId: rFlush.id,
              requestId: rFlush.id,
              nativeSessionId: 'codex-flush-fail',
              nativeTurnId: 'turn-flush',
              bindingGeneration: 1,
              executorId: execFlush,
            },
          })
          fFlushFail.repo.recordNativeEffects(rFlush.id, 'settled')
          await fFlushFail.repo.recordNativeOutputComplete(
            rFlush.id,
            {
              outputId: 'answer',
              text: 'Full recovered answer after flush fail',
              completeness: 'complete',
            },
            new AbortController().signal,
          )
          fFlushFail.repo.settleKnownNativeEnding(rFlush.id)
          expect(fFlushFail.repo.findRun(rFlush.id)).toMatchObject({
            status: 'interrupted',
            failureKind: 'protocol_error',
          })
          const flushMsgs = fFlushFail.db.drizzle
            .select()
            .from(conversationMessages)
            .where(eq(conversationMessages.runId, rFlush.id))
            .all()
            .filter((m) => m.role === 'assistant')
          expect(flushMsgs.filter((m) => m.isVisible)).toMatchObject([
            { content: 'Prefix before flush fail', state: 'incomplete' },
          ])
          expect(
            flushMsgs.some(
              (m) => !m.isVisible && m.content === 'Full recovered answer after flush fail',
            ),
          ).toBe(true)
        } finally {
          fFlushFail.db.close()
        }

        // 6. Astra #8: Steer with empty suffix + Stop + repeated Retry (small & sealed >128 KiB body)
        // keeps frozen visible row `incomplete` and deduplicates to strictly one hidden recovery row.
        await Promise.all(
          ['Identical small prefix', 'S'.repeat(140_000)].map(async (bodyText) => {
            const fSteer = await fixture()
            try {
              const rSteer = start(fSteer, 'codex').run
              const execSteer = randomUUID()
              fSteer.repo.applyEvent(fSteer.sessionId, rSteer.id, {
                type: 'session.started',
                agentId: 'codex',
                nativeSessionId: 'codex-steer-stop',
              })
              fSteer.repo.recordDispatch(rSteer.id, 'accepted', 'codex-steer-stop', execSteer)
              fSteer.repo.applyEvent(fSteer.sessionId, rSteer.id, {
                type: 'turn.started',
                agentId: 'codex',
                turnId: 'turn-steer-stop',
              })
              fSteer.repo.applyEvent(fSteer.sessionId, rSteer.id, {
                type: 'text.delta',
                agentId: 'codex',
                turnId: 'turn-steer-stop',
                outputId: 'answer',
                text: bodyText,
              })
              const steerUserMsgId = randomUUID()
              fSteer.db.drizzle
                .insert(conversationMessages)
                .values({
                  id: steerUserMsgId,
                  sessionId: fSteer.sessionId,
                  runId: rSteer.id,
                  role: 'user',
                  isVisible: true,
                  content: 'Steer input',
                  state: 'complete',
                  sequence: 99,
                  createdAt: new Date().toISOString(),
                  updatedAt: new Date().toISOString(),
                })
                .run()
              freezeOutputAtSteer(
                fSteer.db.drizzle,
                fSteer.repo.findRun(rSteer.id)!,
                steerUserMsgId,
              )
              fSteer.repo.failRun(rSteer.id, 'user_stopped', 'Stopped by user.', true)
              const visibleBeforeSteer = fSteer.db.drizzle
                .select()
                .from(conversationMessages)
                .where(eq(conversationMessages.runId, rSteer.id))
                .all()
                .find((m) => m.role === 'assistant' && m.isVisible)!
              await fSteer.repo.recordNativeOutputComplete(
                rSteer.id,
                { outputId: 'answer', text: bodyText, completeness: 'complete' },
                new AbortController().signal,
              )
              await fSteer.repo.recordNativeOutputComplete(
                rSteer.id,
                { outputId: 'answer', text: bodyText, completeness: 'complete' },
                new AbortController().signal,
              )
              const steerMsgs = fSteer.db.drizzle
                .select()
                .from(conversationMessages)
                .where(eq(conversationMessages.runId, rSteer.id))
                .all()
                .filter((m) => m.role === 'assistant')
              const visibleAfterSteer = steerMsgs.filter((m) => m.isVisible)
              const hiddenAfterSteer = steerMsgs.filter((m) => !m.isVisible)
              expect(visibleAfterSteer).toHaveLength(1)
              expect(visibleAfterSteer[0]?.id).toBe(visibleBeforeSteer.id)
              expect(visibleAfterSteer[0]?.state).toBe('complete')
              expect(visibleAfterSteer[0]?.content).toBe(bodyText)
              expect(hiddenAfterSteer).toHaveLength(0)
            } finally {
              fSteer.db.close()
            }
          }),
        )
      } finally {
        f.db.close()
      }
    },
  )

  it('expireNativePermissions heals orphaned waiting_for_user sessions on startup without reordering updatedAt, and turn.completed settles to idle', async () => {
    const f = await fixture()
    try {
      const completed = start(f, 'codex')
      f.repo.applyEvent(f.sessionId, completed.run.id, {
        type: 'session.started',
        agentId: 'codex',
        nativeSessionId: 'codex-completed-heal',
      })
      f.repo.applyEvent(f.sessionId, completed.run.id, {
        type: 'turn.started',
        agentId: 'codex',
        turnId: 'turn-heal-1',
      })
      // Even if a session row was already stuck in waiting_for_user, turn.completed settles cleanly to idle.
      f.db.drizzle
        .update(sessions)
        .set({ status: 'waiting_for_user' })
        .where(eq(sessions.id, f.sessionId))
        .run()
      f.repo.applyEvent(f.sessionId, completed.run.id, {
        type: 'turn.completed',
        agentId: 'codex',
        turnId: 'turn-heal-1',
        outcome: 'completed',
      })
      expect(f.db.sessionRepository.find(f.sessionId)).toMatchObject({
        status: 'idle',
        activity: { state: 'idle' },
      })

      // Simulate an already-persisted stuck completed session before restart -> heals to idle with updatedAt preserved.
      const stuckUpdatedAt = '2026-12-06T06:00:00.000Z'
      f.db.drizzle
        .update(sessions)
        .set({ status: 'waiting_for_user', updatedAt: stuckUpdatedAt })
        .where(eq(sessions.id, f.sessionId))
        .run()
      f.repo.expireNativePermissions()
      expect(f.db.sessionRepository.find(f.sessionId)).toMatchObject({
        status: 'idle',
        activity: { state: 'idle' },
        updatedAt: stuckUpdatedAt,
      })

      // Simulate a stuck session whose latest run failed -> heals to paused so error activity stays visible.
      const failed = start(f, 'codex')
      f.repo.failRun(failed.run.id, 'agent_process_crash', 'Crashed', false)
      const failedUpdatedAt = '2026-12-06T06:05:00.000Z'
      f.db.drizzle
        .update(sessions)
        .set({ status: 'waiting_for_user', updatedAt: failedUpdatedAt })
        .where(eq(sessions.id, f.sessionId))
        .run()
      f.repo.expireNativePermissions()
      expect(f.db.sessionRepository.find(f.sessionId)).toMatchObject({
        status: 'paused',
        activity: { state: 'error', agentId: 'codex' },
        updatedAt: failedUpdatedAt,
      })

      // Archived sessions remain archived and untouched by startup waiting_for_user healing.
      f.db.drizzle
        .update(sessions)
        .set({
          status: 'waiting_for_user',
          archivedAt: '2026-12-06T06:10:00.000Z',
          updatedAt: failedUpdatedAt,
        })
        .where(eq(sessions.id, f.sessionId))
        .run()
      f.repo.expireNativePermissions()
      const archivedRow = f.db.drizzle
        .select({ status: sessions.status, archivedAt: sessions.archivedAt })
        .from(sessions)
        .where(eq(sessions.id, f.sessionId))
        .get()
      expect(archivedRow).toMatchObject({
        status: 'waiting_for_user',
        archivedAt: '2026-12-06T06:10:00.000Z',
      })
    } finally {
      f.db.close()
    }
  })

  it('supersedes historical terminal unknown runs only after a same-generation settled turn of at-least-equal write privilege while preserving destructive native-work facts', async () => {
    const f = await fixture()
    try {
      // 1. Seed a persistent write Lead run interrupted across restart -> unknown + retained.
      const interrupted = start(f, 'codex').run
      f.repo.applyEvent(f.sessionId, interrupted.id, {
        type: 'session.started',
        agentId: 'codex',
        nativeSessionId: 'codex-gen1-sid',
      })
      f.repo.recordDispatch(interrupted.id, 'accepted', 'codex-gen1-sid', randomUUID())
      f.repo.recordNativeEffects(interrupted.id, 'pending')
      f.repo.recoverInterruptedRuns()

      expect(f.repo.findRun(interrupted.id)).toMatchObject({
        status: 'interrupted',
        nativeEffectsState: 'unknown',
        nativeEffectsReason: 'pact_restarted',
        controlDisposition: 'retained',
      })
      expect(f.repo.bindingHasUnsettledWork(f.sessionId, 'codex', 1, LEAD_ROLE_ID)).toBe(true)
      expect(f.repo.hasUnsettledPersistentBindingWork(f.sessionId, LEAD_ROLE_ID)).toBe(true)

      const currentSession = f.db.sessionRepository.find(f.sessionId)!
      const switchLeadToClaude = () =>
        f.db.sessionRepository.saveSettings(
          f.sessionId,
          {
            ...currentSession.settings,
            lead: { ...currentSession.settings.lead, agentId: 'claude' },
          },
          f.db.sessionRepository.find(f.sessionId)!.settingsRevision,
        )
      // Before any confirmed continuation, binding automatic continuation & session native work stay blocked,
      // while live pending effects block Lead CLI switch (historical unknown allows escape via Settings).
      f.repo.recordNativeEffects(interrupted.id, 'pending')
      expect(switchLeadToClaude).toThrow(SessionSettingsConflictError)
      f.repo.recordNativeEffects(interrupted.id, 'unknown')
      expect(f.repo.sessionHasNativeWork(f.sessionId)).toBe(true)

      // 2. A refused/unsent attempt does NOT supersede the earlier unknown write run.
      const refused = start(f, 'codex').run
      f.repo.recordDispatch(refused.id, 'rejected', 'codex-gen1-sid', randomUUID())
      f.repo.failRun(refused.id, 'transient_transport', 'Rejected before dispatch', false)
      f.repo.recordNativeEffects(refused.id, 'not_dispatched')
      expect(f.repo.bindingHasUnsettledWork(f.sessionId, 'codex', 1, LEAD_ROLE_ID)).toBe(true)
      expect(f.repo.hasUnsettledPersistentBindingWork(f.sessionId, LEAD_ROLE_ID)).toBe(true)

      // 3. A read-only persistent turn on the same generation MUST NOT launder a prior write unknown run (Invariant I3).
      const readOnlyLead = f.repo.beginRun({
        sessionId: f.sessionId,
        clientMessageId: randomUUID(),
        content: 'Read-only check after restart',
        commentIds: [],
        expectedCommentsRevision: f.repo.read(f.sessionId).commentsRevision,
        agentId: 'codex',
        roleId: LEAD_ROLE_ID,
        roleCapability: 'write',
        rolePersistence: 'persistent',
        turnWriteAccess: 'read_only',
        settingsRevision: 1,
        model: null,
        effort: null,
      }).run
      f.repo.applyEvent(f.sessionId, readOnlyLead.id, {
        type: 'session.started',
        agentId: 'codex',
        nativeSessionId: 'codex-gen1-sid',
      })
      f.repo.applyEvent(f.sessionId, readOnlyLead.id, {
        type: 'turn.started',
        agentId: 'codex',
        turnId: 'ro-turn-1',
      })
      f.repo.applyEvent(f.sessionId, readOnlyLead.id, {
        type: 'turn.completed',
        agentId: 'codex',
        turnId: 'ro-turn-1',
        outcome: 'completed',
      })
      f.repo.recordNativeEffects(readOnlyLead.id, 'settled', 'native_work_drained')
      expect(f.repo.bindingHasUnsettledWork(f.sessionId, 'codex', 1, LEAD_ROLE_ID)).toBe(true)
      expect(f.repo.hasUnsettledPersistentBindingWork(f.sessionId, LEAD_ROLE_ID)).toBe(true)

      // 4. A cleanly completed + settled write persistent turn on the same generation supersedes the historical unknown.
      const confirmedWrite = start(f, 'codex').run
      f.repo.applyEvent(f.sessionId, confirmedWrite.id, {
        type: 'session.started',
        agentId: 'codex',
        nativeSessionId: 'codex-gen1-sid',
      })
      f.repo.applyEvent(f.sessionId, confirmedWrite.id, {
        type: 'turn.started',
        agentId: 'codex',
        turnId: 'write-turn-1',
      })
      f.repo.applyEvent(f.sessionId, confirmedWrite.id, {
        type: 'turn.completed',
        agentId: 'codex',
        turnId: 'write-turn-1',
        outcome: 'completed',
      })
      f.repo.recordNativeEffects(confirmedWrite.id, 'settled', 'native_observation_released')

      expect(f.repo.bindingHasUnsettledWork(f.sessionId, 'codex', 1, LEAD_ROLE_ID)).toBe(false)
      expect(f.repo.hasUnsettledPersistentBindingWork(f.sessionId, LEAD_ROLE_ID)).toBe(false)
      // Historical physical facts remain completely untouched while superseded State Y unblocks workspace gates!
      expect(f.repo.findRun(interrupted.id)).toMatchObject({
        nativeEffectsState: 'unknown',
        controlDisposition: 'retained',
      })
      expect(f.repo.sessionHasNativeWork(f.sessionId)).toBe(false)

      // 5. A new completed + unknown (or live pending) run AFTER the settled write turn immediately blocks again.
      const laterCompletedUnknown = start(f, 'codex').run
      f.repo.applyEvent(f.sessionId, laterCompletedUnknown.id, {
        type: 'session.started',
        agentId: 'codex',
        nativeSessionId: 'codex-gen1-sid',
      })
      f.repo.applyEvent(f.sessionId, laterCompletedUnknown.id, {
        type: 'turn.started',
        agentId: 'codex',
        turnId: 'write-turn-2',
      })
      f.repo.applyEvent(f.sessionId, laterCompletedUnknown.id, {
        type: 'turn.completed',
        agentId: 'codex',
        turnId: 'write-turn-2',
        outcome: 'completed',
      })
      f.repo.recordNativeEffects(laterCompletedUnknown.id, 'pending')
      expect(f.repo.bindingHasUnsettledWork(f.sessionId, 'codex', 1, LEAD_ROLE_ID)).toBe(true)
      f.repo.recoverInterruptedRuns()
      expect(f.repo.findRun(laterCompletedUnknown.id)).toMatchObject({
        status: 'completed',
        nativeEffectsState: 'unknown',
        nativeEffectsReason: 'pact_restarted',
      })
      expect(f.repo.bindingHasUnsettledWork(f.sessionId, 'codex', 1, LEAD_ROLE_ID)).toBe(true)
      expect(f.repo.hasUnsettledPersistentBindingWork(f.sessionId, LEAD_ROLE_ID)).toBe(true)

      // 6. Another settled write turn supersedes the completed+unknown row as well, unblocking clean Lead CLI switch.
      const confirmedWrite2 = start(f, 'codex').run
      f.repo.applyEvent(f.sessionId, confirmedWrite2.id, {
        type: 'session.started',
        agentId: 'codex',
        nativeSessionId: 'codex-gen1-sid',
      })
      f.repo.applyEvent(f.sessionId, confirmedWrite2.id, {
        type: 'turn.started',
        agentId: 'codex',
        turnId: 'write-turn-3',
      })
      f.repo.applyEvent(f.sessionId, confirmedWrite2.id, {
        type: 'turn.completed',
        agentId: 'codex',
        turnId: 'write-turn-3',
        outcome: 'completed',
      })
      f.repo.recordNativeEffects(confirmedWrite2.id, 'settled', 'native_observation_released')
      expect(f.repo.bindingHasUnsettledWork(f.sessionId, 'codex', 1, LEAD_ROLE_ID)).toBe(false)
      expect(f.repo.hasUnsettledPersistentBindingWork(f.sessionId, LEAD_ROLE_ID)).toBe(false)
      expect(switchLeadToClaude).not.toThrow()

      // 7. Read-only persistent unknown run on the new Lead generation IS superseded by a later settled read-only turn.
      const roUnknown = f.repo.beginRun({
        sessionId: f.sessionId,
        clientMessageId: randomUUID(),
        content: 'Read-only run interrupted',
        commentIds: [],
        expectedCommentsRevision: f.repo.read(f.sessionId).commentsRevision,
        agentId: 'claude',
        roleId: LEAD_ROLE_ID,
        roleCapability: 'read_only',
        rolePersistence: 'persistent',
        turnWriteAccess: 'read_only',
        settingsRevision: f.db.sessionRepository.find(f.sessionId)!.settingsRevision,
        model: null,
        effort: null,
      }).run
      f.repo.applyEvent(f.sessionId, roUnknown.id, {
        type: 'session.started',
        agentId: 'claude',
        nativeSessionId: 'claude-gen2-sid',
      })
      f.repo.recordDispatch(roUnknown.id, 'accepted', 'claude-gen2-sid', randomUUID())
      f.repo.recordNativeEffects(roUnknown.id, 'pending')
      f.repo.recoverInterruptedRuns()
      expect(f.repo.bindingHasUnsettledWork(f.sessionId, 'claude', 2, LEAD_ROLE_ID)).toBe(true)

      const roSettled = f.repo.beginRun({
        sessionId: f.sessionId,
        clientMessageId: randomUUID(),
        content: 'Read-only run settled',
        commentIds: [],
        expectedCommentsRevision: f.repo.read(f.sessionId).commentsRevision,
        agentId: 'claude',
        roleId: LEAD_ROLE_ID,
        roleCapability: 'read_only',
        rolePersistence: 'persistent',
        turnWriteAccess: 'read_only',
        settingsRevision: f.db.sessionRepository.find(f.sessionId)!.settingsRevision,
        model: null,
        effort: null,
      }).run
      f.repo.applyEvent(f.sessionId, roSettled.id, {
        type: 'session.started',
        agentId: 'claude',
        nativeSessionId: 'claude-gen2-sid',
      })
      f.repo.applyEvent(f.sessionId, roSettled.id, {
        type: 'turn.started',
        agentId: 'claude',
        turnId: 'ro-turn-2',
      })
      f.repo.applyEvent(f.sessionId, roSettled.id, {
        type: 'turn.completed',
        agentId: 'claude',
        turnId: 'ro-turn-2',
        outcome: 'completed',
      })
      f.repo.recordNativeEffects(roSettled.id, 'settled', 'native_work_drained')
      expect(f.repo.bindingHasUnsettledWork(f.sessionId, 'claude', 2, LEAD_ROLE_ID)).toBe(false)
      expect(f.repo.hasUnsettledPersistentBindingWork(f.sessionId, LEAD_ROLE_ID)).toBe(false)
    } finally {
      f.db.close()
    }
  })

  it('bounds listSilentColdRecoveryCandidates to 8 indexed rows and excludes settled/stopped/persistent runs', async () => {
    const f = await fixture()
    try {
      const baseTs = Date.parse('2026-12-18T12:00:00.000Z')
      const seedColdRun = (
        index: number,
        overrides: Partial<{
          rolePersistence: 'ephemeral_cold' | 'persistent'
          status: 'completed' | 'failed' | 'interrupted' | 'recovering'
          dispatchPhase: 'not_sent' | 'possibly_sent' | 'accepted' | 'ended' | 'rejected'
          nativeOutcome: 'completed' | 'failed' | 'interrupted' | null
          nativeEffectsState: 'not_dispatched' | 'pending' | 'settled' | 'unknown'
          nativeEffectsReason: string | null
          failureKind: string | null
          controlDisposition: 'retained' | 'abandoned'
          nativeSessionId: string | null
          withCompleteAssistant: boolean
        }> = {},
      ): string => {
        const ts = new Date(baseTs + index * 1000).toISOString()
        const userMessageId = randomUUID()
        const runId = randomUUID()
        f.db.drizzle.run(sql`
          INSERT INTO conversation_messages (
            id, session_id, sequence, role, state, content, is_visible, created_at, updated_at
          ) VALUES (
            ${userMessageId}, ${f.sessionId}, ${index * 2 + 1}, 'user', 'complete',
            ${`Cold prompt ${index}`}, 1, ${ts}, ${ts}
          )
        `)
        const rolePersistence = overrides.rolePersistence ?? 'ephemeral_cold'
        const status = overrides.status ?? 'interrupted'
        const dispatchPhase = overrides.dispatchPhase ?? 'accepted'
        const nativeOutcome = overrides.nativeOutcome ?? null
        const nativeEffectsState = overrides.nativeEffectsState ?? 'not_dispatched'
        const nativeEffectsReason = overrides.nativeEffectsReason ?? null
        const failureKind = overrides.failureKind ?? 'transient_transport'
        const controlDisposition = overrides.controlDisposition ?? 'retained'
        const nativeSessionId =
          overrides.nativeSessionId === undefined
            ? `cold-native-${index}`
            : overrides.nativeSessionId
        f.db.drizzle.run(sql`
          INSERT INTO agent_runs (
            id, session_id, user_message_id, agent_id, role_id, role_persistence, turn_write_access,
            context_mode, status, attempt_count, settings_revision,
            dispatch_phase, native_session_id, native_outcome, native_effects_state,
            native_effects_reason, failure_kind, control_disposition, created_at, updated_at
          ) VALUES (
            ${runId}, ${f.sessionId}, ${userMessageId}, 'codex', 'builtin:advisor', ${rolePersistence},
            'read_only', 'clean_brief', ${status}, 1, 1,
            ${dispatchPhase}, ${nativeSessionId}, ${nativeOutcome}, ${nativeEffectsState},
            ${nativeEffectsReason}, ${failureKind}, ${controlDisposition}, ${ts}, ${ts}
          )
        `)
        if (overrides.withCompleteAssistant) {
          f.db.drizzle.run(sql`
            INSERT INTO conversation_messages (
              id, session_id, run_id, sequence, role, state, content, is_visible, created_at, updated_at
            ) VALUES (
              ${randomUUID()}, ${f.sessionId}, ${runId}, ${index * 2 + 2}, 'assistant', 'complete',
              ${`Complete reply ${index}`}, 1, ${ts}, ${ts}
            )
          `)
        }
        return runId
      }

      // Excluded rows (must never crowd out eligible candidates):
      seedColdRun(1, { rolePersistence: 'persistent' })
      seedColdRun(2, { failureKind: 'user_stopped', nativeEffectsState: 'unknown' })
      seedColdRun(3, { controlDisposition: 'abandoned', nativeEffectsState: 'unknown' })
      seedColdRun(4, { nativeSessionId: null, nativeEffectsState: 'unknown' })
      seedColdRun(5, {
        status: 'completed',
        dispatchPhase: 'ended',
        nativeOutcome: 'completed',
        nativeEffectsState: 'unknown',
        withCompleteAssistant: true,
      })

      // Eligible rows (10 total -> must be capped at 8, newest first):
      const eligibleIds: string[] = []
      // 1. Mid-flight crashed cold run with native_effects_state = 'not_dispatched' (accepted + no outcome)
      eligibleIds.push(
        seedColdRun(10, {
          status: 'interrupted',
          dispatchPhase: 'accepted',
          nativeOutcome: null,
          nativeEffectsState: 'not_dispatched',
        }),
      )
      // 2. Restarted cold run with pact_restarted + unknown
      eligibleIds.push(
        seedColdRun(11, {
          status: 'interrupted',
          dispatchPhase: 'possibly_sent',
          nativeOutcome: null,
          nativeEffectsState: 'unknown',
          nativeEffectsReason: 'pact_restarted',
        }),
      )
      // 3. Interrupted ended+completed cold run with complete assistant (eligible for local convergence)
      eligibleIds.push(
        seedColdRun(12, {
          status: 'interrupted',
          dispatchPhase: 'ended',
          nativeOutcome: 'completed',
          nativeEffectsState: 'unknown',
          withCompleteAssistant: true,
        }),
      )
      // 4. Completed ended+completed cold run missing its complete assistant message
      eligibleIds.push(
        seedColdRun(13, {
          status: 'completed',
          dispatchPhase: 'ended',
          nativeOutcome: 'completed',
          nativeEffectsState: 'unknown',
          withCompleteAssistant: false,
        }),
      )
      // 5..10. Six more accepted mid-flight cold runs to exercise the hard 8-row cap
      for (let i = 14; i <= 19; i += 1) {
        eligibleIds.push(
          seedColdRun(i, {
            status: 'interrupted',
            dispatchPhase: 'accepted',
            nativeOutcome: null,
            nativeEffectsState: 'unknown',
          }),
        )
      }

      const capped = f.repo.listSilentColdRecoveryCandidates(f.sessionId, 25)
      expect(capped).toHaveLength(8)
      expect(capped.map((r) => r.id)).toEqual(eligibleIds.slice(-8).toReversed())
      expect(f.repo.listSilentColdRecoveryCandidates(f.sessionId, Number.NaN)).toHaveLength(8)

      // Also verify earlier mid-flight not_dispatched row is returned when total <= 8.
      f.db.drizzle.run(sql`
        UPDATE agent_runs SET control_disposition = 'abandoned'
        WHERE id IN (${eligibleIds[8]!}, ${eligibleIds[9]!})
      `)
      const allEight = f.repo.listSilentColdRecoveryCandidates(f.sessionId)
      expect(allEight).toHaveLength(8)
      expect(allEight.map((r) => r.id)).toContain(eligibleIds[0])
      expect(allEight.map((r) => r.id)).toContain(eligibleIds[1])
      expect(allEight.map((r) => r.id)).toContain(eligibleIds[2])
      expect(allEight.map((r) => r.id)).toContain(eligibleIds[3])

      // Verify EXPLAIN QUERY PLAN against the exact production SQL (including NOT EXISTS subquery).
      const sqlite: unknown = Reflect.get(f.db.drizzle, '$client')
      if (!(sqlite instanceof Database)) throw new Error('Missing fixture SQLite client.')
      const captured: { query: string; params: unknown[] }[] = []
      const traced = drizzle(sqlite, {
        schema,
        logger: {
          logQuery: (query, params) => {
            captured.push({ query, params })
          },
        },
      })
      const productionRepo = new ConversationRepository(traced)
      expect(productionRepo.listSilentColdRecoveryCandidates(f.sessionId)).toHaveLength(8)
      const candidateQuery = captured.find((item) =>
        item.query.includes('agent_runs_native_quit_unsettled_idx'),
      )
      if (!candidateQuery) throw new Error('Production cold-candidate query was not observed.')
      const plan = sqlite
        .prepare(`EXPLAIN QUERY PLAN ${candidateQuery.query}`)
        .all(...candidateQuery.params)
      const planText = JSON.stringify(plan)
      expect(planText).toContain('agent_runs_native_quit_unsettled_idx')
      expect(planText).not.toContain('SCAN agent_runs')
    } finally {
      f.db.close()
    }
  })

  it('suppresses spurious background_check during live cold-run pending drain while preserving failure/incomplete notices and unknown/orphan background_check (M1 R4 / 04)', async () => {
    const f = await fixture()
    try {
      const insertCold = (
        idx: number,
        opts: {
          status: 'completed' | 'failed' | 'interrupted'
          nativeOutcome: 'completed' | 'failed' | 'interrupted' | null
          nativeEffectsState: 'pending' | 'unknown'
          turnWriteAccess?: 'read_only' | 'write'
          failureKind?: string | null
          failureMessage?: string | null
        },
      ) => {
        const ts = new Date(Date.parse('2026-12-21T10:00:00.000Z') + idx * 1000).toISOString()
        const userMessageId = randomUUID()
        const runId = randomUUID()
        f.db.drizzle.run(sql`
          INSERT INTO conversation_messages (
            id, session_id, sequence, role, state, content, is_visible, created_at, updated_at
          ) VALUES (
            ${userMessageId}, ${f.sessionId}, ${idx * 2 + 1}, 'user', 'complete',
            ${`Cold M1 ${idx}`}, 1, ${ts}, ${ts}
          )
        `)
        f.db.drizzle.run(sql`
          INSERT INTO agent_runs (
            id, session_id, user_message_id, agent_id, role_id, role_display_name,
            role_persistence, turn_write_access, context_mode, status, attempt_count,
            settings_revision, dispatch_phase, native_session_id, native_outcome,
            native_effects_state, failure_kind, failure_message, control_disposition,
            created_at, updated_at
          ) VALUES (
            ${runId}, ${f.sessionId}, ${userMessageId}, 'claude', 'builtin:triage', 'Triage',
            'ephemeral_cold', ${opts.turnWriteAccess ?? 'read_only'}, 'clean_brief', ${opts.status}, 1,
            1, 'ended', ${`cold-m1-${idx}`}, ${opts.nativeOutcome},
            ${opts.nativeEffectsState}, ${opts.failureKind ?? null}, ${opts.failureMessage ?? null}, 'retained',
            ${ts}, ${ts}
          )
        `)
        return f.repo.findRun(runId)!
      }

      // 1. Clean completed cold run draining -> zero issues while draining; background_check if orphaned.
      const cleanPending = insertCold(1, {
        status: 'completed',
        nativeOutcome: 'completed',
        nativeEffectsState: 'pending',
      })
      expect(
        projectSessionIssues(f.sessionId, [], [cleanPending], [], [], [], {
          drainingStopRunIds: new Set([cleanPending.id]),
        }).agents,
      ).toEqual([])
      expect(
        projectSessionIssues(f.sessionId, [], [cleanPending], [], [], []).agents,
      ).toContainEqual(
        expect.objectContaining({ runId: cleanPending.id, phase: 'background_check' }),
      )

      // 2. Actionable failed cold run draining (e.g. auth expired) -> skips background_check and directly projects failure notice.
      const failedPending = insertCold(2, {
        status: 'failed',
        nativeOutcome: 'failed',
        nativeEffectsState: 'pending',
        failureKind: 'authentication_required',
        failureMessage: 'Authentication required.',
      })
      const failedDrainingIssues = projectSessionIssues(
        f.sessionId,
        [],
        [failedPending],
        [],
        [],
        [],
        { drainingStopRunIds: new Set([failedPending.id]) },
      )
      expect(failedDrainingIssues.agents).toHaveLength(1)
      expect(failedDrainingIssues.agents[0]).toMatchObject({
        runId: failedPending.id,
        phase: 'notice',
      })

      // 3. Completed 0-text cold run draining -> skips both background_check and empty_completed_reply (quiet above Composer).
      const incompletePending = insertCold(3, {
        status: 'completed',
        nativeOutcome: 'completed',
        nativeEffectsState: 'pending',
      })
      const incompleteDrainingIssues = projectSessionIssues(
        f.sessionId,
        [],
        [incompletePending],
        [],
        [incompletePending.id],
        [],
        { drainingStopRunIds: new Set([incompletePending.id]) },
      )
      expect(incompleteDrainingIssues.agents).toEqual([])

      // 4. Cold completed + ended + nativeOutcome='completed' + nativeEffectsState='unknown' with complete output
      //    and zero live background owner suppresses the buttonless background_check strip, while live background
      //    owners or missing nativeOutcome still surface background_check.
      const completedUnknown = insertCold(4, {
        status: 'completed',
        nativeOutcome: 'completed',
        nativeEffectsState: 'unknown',
      })
      expect(
        projectSessionIssues(f.sessionId, [], [completedUnknown], [], [], [], {
          drainingStopRunIds: new Set([completedUnknown.id]),
        }).agents,
      ).toEqual([])
      expect(
        projectSessionIssues(f.sessionId, [], [completedUnknown], [], [], [], {
          drainingStopRunIds: new Set([completedUnknown.id]),
          liveBackgroundRunIds: new Set([completedUnknown.id]),
        }).agents,
      ).toContainEqual(
        expect.objectContaining({
          runId: completedUnknown.id,
          phase: 'background_check',
        }),
      )
      const unconfirmedColdUnknown = {
        ...completedUnknown,
        status: 'interrupted' as const,
        nativeOutcome: undefined,
      }
      expect(
        projectSessionIssues(f.sessionId, [], [unconfirmedColdUnknown], [], [], [], {
          drainingStopRunIds: new Set([unconfirmedColdUnknown.id]),
        }).agents,
      ).toContainEqual(
        expect.objectContaining({
          runId: unconfirmedColdUnknown.id,
          phase: 'background_check',
        }),
      )

      // 5. Write-capable cold failed + nativeOutcome='failed' + unknown -> NEVER masked by drainingStopRunIds, and NEVER trapped in non-dismissible background_check; shows interrupted_unconfirmed notice.
      //    Read-only cold failed + unknown stays quiet above Composer (cannot leave unconfirmed file edits).
      const crashedReadOnlyUnknown = insertCold(50, {
        status: 'failed',
        nativeOutcome: 'failed',
        nativeEffectsState: 'unknown',
        turnWriteAccess: 'read_only',
        failureKind: 'agent_process_crash',
        failureMessage: 'Process exited with SIGKILL.',
      })
      expect(
        projectSessionIssues(f.sessionId, [], [crashedReadOnlyUnknown], [], [], [], {
          drainingStopRunIds: new Set([crashedReadOnlyUnknown.id]),
        }).agents,
      ).toEqual([])

      const crashedUnknown = insertCold(5, {
        status: 'failed',
        nativeOutcome: 'failed',
        nativeEffectsState: 'unknown',
        turnWriteAccess: 'write',
        failureKind: 'agent_process_crash',
        failureMessage: 'Process exited with SIGKILL.',
      })
      const crashedUnknownIssues = projectSessionIssues(
        f.sessionId,
        [],
        [crashedUnknown],
        [],
        [],
        [],
        { drainingStopRunIds: new Set([crashedUnknown.id]) },
      )
      expect(crashedUnknownIssues.agents).toHaveLength(1)
      expect(crashedUnknownIssues.agents[0]).toMatchObject({
        runId: crashedUnknown.id,
        phase: 'notice',
        titleKey: 'conversation.notice.interrupted_unconfirmed',
      })

      // 6. Write-capable cold interrupted/user_stopped + unknown -> notice (not permanent background_check), never hidden by drainingStopRunIds.
      const stoppedUnknown = insertCold(6, {
        status: 'interrupted',
        nativeOutcome: 'interrupted',
        nativeEffectsState: 'unknown',
        turnWriteAccess: 'write',
        failureKind: 'user_stopped',
        failureMessage: 'Stopped by user.',
      })
      const stoppedUnknownIssues = projectSessionIssues(
        f.sessionId,
        [],
        [stoppedUnknown],
        [],
        [],
        [],
        { drainingStopRunIds: new Set([stoppedUnknown.id]) },
      )
      expect(stoppedUnknownIssues.agents).toHaveLength(1)
      expect(stoppedUnknownIssues.agents[0]).toMatchObject({
        runId: stoppedUnknown.id,
        phase: 'notice',
        titleKey: 'conversation.notice.interrupted_unconfirmed',
      })

      // 7. Cold failed + permission_blocked + unknown -> preserves specific permission_blocked notice (not shadowed by background_check).
      const permBlockedUnknown = insertCold(7, {
        status: 'failed',
        nativeOutcome: 'failed',
        nativeEffectsState: 'unknown',
        failureKind: 'permission_blocked',
        failureMessage: 'Permission denied.',
      })
      const permBlockedIssues = projectSessionIssues(
        f.sessionId,
        [],
        [permBlockedUnknown],
        [],
        [],
        [],
        { drainingStopRunIds: new Set([permBlockedUnknown.id]) },
      )
      expect(permBlockedIssues.agents).toHaveLength(1)
      expect(permBlockedIssues.agents[0]).toMatchObject({
        runId: permBlockedUnknown.id,
        phase: 'notice',
        titleKey: 'conversation.notice.permission_blocked',
      })
    } finally {
      f.db.close()
    }
  })

  it('R04/R12: exempts verified handed-off live owners in delegation_lead_resume, rejects NULL-broken chains, and preserves unhandled_user_input freezes', async () => {
    const db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
    const projectId = randomUUID()
    const sessionId = randomUUID()
    const createdAt = new Date().toISOString()
    try {
      db.projectCatalogRepository.add({
        id: projectId,
        name: 'Handed Off Synthesis',
        kind: 'directory',
        directoryPath: '/handed-off-synthesis',
        createdAt,
      })
      db.sessionRepository.create(
        { id: sessionId, projectId, title: 'Handed Off Synthesis', createdAt },
        {
          lead: { agentId: 'claude', model: null, effort: null },
          roles: [defaultBuiltInAdvisorRole('codex')],
        },
      )
      const repo = db.conversationRepository
      const current = db.sessionRepository.find(sessionId)!
      const nativeSessionId = randomUUID()
      const executorId = randomUUID()

      // Seed R2 (parent, background_handed_off -> R3) and a completed read-only delegation under R2.
      const r2 = repo.beginRun({
        sessionId,
        clientMessageId: randomUUID(),
        content: 'R2 parent prompt',
        expectedCommentsRevision: 0,
        commentIds: [],
        agentId: 'claude',
        settingsRevision: current.settingsRevision,
        model: null,
        effort: null,
      })
      repo.recordExecutor(r2.run.id, executorId)
      repo.recordDispatch(r2.run.id, 'accepted', nativeSessionId, executorId)
      repo.applyEvent(sessionId, r2.run.id, {
        type: 'session.started',
        agentId: 'claude',
        nativeSessionId,
      })
      repo.applyEvent(sessionId, r2.run.id, {
        type: 'turn.started',
        agentId: 'claude',
        turnId: 'turn-r2',
      })
      repo.applyEvent(sessionId, r2.run.id, {
        type: 'text.completed',
        agentId: 'claude',
        turnId: 'turn-r2',
        outputId: 'out-r2',
        text: 'R2 started delegation and background.',
      })
      const enqueued = repo.enqueueRoleDelegation({
        sessionId,
        rootUserMessageId: r2.run.userMessageId,
        parentRunId: r2.run.id,
        nativeCallId: 'call-r2-ro',
        roleSlug: 'advisor',
        goal: 'Check logs',
        doneCriteria: 'Return summary',
      })
      if (!enqueued.ok) throw new Error(`Expected enqueued delegation: ${JSON.stringify(enqueued)}`)
      repo.applyEvent(sessionId, r2.run.id, {
        type: 'turn.completed',
        agentId: 'claude',
        turnId: 'turn-r2',
        outcome: 'completed',
      })
      repo.recordNativeEffects(r2.run.id, 'pending', 'background_active')
      repo.reconcileLeadTurnDelegations(r2.run.id, { planSubmitted: false })
      const spec = repo.beginDelegatedSpecialistRun({
        delegationId: enqueued.delegationId,
        authorization: { mode: 'auto', isGitRepo: false },
        expectedBackground: {
          runId: r2.run.id,
          executorId,
          nativeSessionId,
          bindingGeneration: 1,
        },
      })
      if (!spec.ok) throw new Error(spec.reason)
      repo.applyEvent(sessionId, spec.run.id, {
        type: 'turn.started',
        agentId: 'codex',
        turnId: 'turn-spec',
      })
      repo.applyEvent(sessionId, spec.run.id, {
        type: 'text.completed',
        agentId: 'codex',
        turnId: 'turn-spec',
        outputId: 'out-spec',
        text: 'Specialist report ready.',
      })
      repo.applyEvent(sessionId, spec.run.id, {
        type: 'turn.completed',
        agentId: 'codex',
        turnId: 'turn-spec',
        outcome: 'completed',
      })
      repo.recordNativeEffects(spec.run.id, 'settled', 'native_observation_released')
      repo.settleDelegatedSpecialistRun({
        delegationId: enqueued.delegationId,
        expectedSpecialistRunId: spec.run.id,
        status: 'completed',
        outcomeKind: 'done',
        resultSummary: 'Specialist report ready.',
      })

      // Seed intervening R3 handing off live background from R2 and completing foreground with output.
      const draftsForR3 = repo.readPage({ scope: 'drafts', sessionId })
      const r3 = repo.beginRun({
        sessionId,
        clientMessageId: randomUUID(),
        content: 'R3 intervening question',
        expectedCommentsRevision: draftsForR3.scope === 'drafts' ? draftsForR3.commentsRevision : 0,
        commentIds: [],
        agentId: 'claude',
        settingsRevision: current.settingsRevision,
        model: null,
        effort: null,
      })
      repo.writes.inheritClaudeBackground(
        { runId: r2.run.id, executorId, nativeSessionId, bindingGeneration: 1 },
        sessionId,
        r3.run.id,
      )
      repo.recordDispatch(r3.run.id, 'accepted', nativeSessionId, executorId)
      repo.applyEvent(sessionId, r3.run.id, {
        type: 'turn.started',
        agentId: 'claude',
        turnId: 'turn-r3',
      })
      repo.applyEvent(sessionId, r3.run.id, {
        type: 'text.completed',
        agentId: 'claude',
        turnId: 'turn-r3',
        outputId: 'out-r3',
        text: 'R3 answered foreground cleanly.',
      })
      repo.applyEvent(sessionId, r3.run.id, {
        type: 'turn.completed',
        agentId: 'claude',
        turnId: 'turn-r3',
        outcome: 'completed',
      })

      const expectedR3 = {
        runId: r3.run.id,
        executorId,
        nativeSessionId,
        bindingGeneration: 1,
      }
      // 1. nativeRecoveryBlocksInput('delegation_lead_resume') exempts verified handed-off R3.
      expect(repo.ordinaryHandedOffLiveOwner(sessionId, r2.run.id, expectedR3)).toBe(true)
      expect(
        repo.nativeRecoveryBlocksInput(sessionId, 'delegation_lead_resume', {
          parentRunId: r2.run.id,
          expectedHandoff: expectedR3,
          readOnlyLead: true,
        }),
      ).toBe(false)

      // 2. NULL-column intermediate persistent Lead row MUST break hasUnbrokenHandoffChain (3-valued SQL guard).
      const nullBrokenId = randomUUID()
      const nullMsgId = randomUUID()
      db.drizzle.run(sql`
        INSERT INTO conversation_messages (
          id, session_id, run_id, role, content, state, sequence, is_visible, content_revision, created_at, updated_at
        ) VALUES (
          ${nullMsgId}, ${sessionId}, NULL, 'user', 'intermediate', 'complete', 50, 0, 1, ${createdAt}, ${createdAt}
        )
      `)
      // Insert with rowid between r2 and r3 by testing an explicit chain r2 -> nullBroken -> r4.
      const r4MsgId = randomUUID()
      const r4Id = randomUUID()
      db.drizzle.run(sql`
        INSERT INTO agent_runs (
          id, session_id, user_message_id, agent_id, role_id, role_slug, role_display_name,
          run_purpose, role_capability, role_persistence, context_mode, turn_write_access,
          status, dispatch_phase, native_outcome, native_effects_state, native_effects_reason,
          control_disposition, executor_id, native_session_id, binding_generation,
          attempt_count, settings_revision, created_at, updated_at
        ) VALUES (
          ${nullBrokenId}, ${sessionId}, ${nullMsgId}, 'claude', 'lead', 'lead', 'Lead',
          'ordinary', 'write', 'persistent', 'incremental_handoff', 'write',
          'completed', 'ended', NULL, 'settled', 'background_handed_off',
          'retained', NULL, NULL, 1, 1, ${current.settingsRevision}, ${createdAt}, ${createdAt}
        )
      `)
      db.drizzle.run(sql`
        INSERT INTO conversation_messages (
          id, session_id, run_id, role, content, state, sequence, is_visible, content_revision, created_at, updated_at
        ) VALUES (
          ${r4MsgId}, ${sessionId}, NULL, 'user', 'r4 live', 'complete', 51, 0, 1, ${createdAt}, ${createdAt}
        )
      `)
      db.drizzle.run(sql`
        INSERT INTO agent_runs (
          id, session_id, user_message_id, agent_id, role_id, role_slug, role_display_name,
          run_purpose, role_capability, role_persistence, context_mode, turn_write_access,
          status, dispatch_phase, native_outcome, native_effects_state, control_disposition,
          executor_id, native_session_id, binding_generation, attempt_count, settings_revision,
          created_at, updated_at
        ) VALUES (
          ${r4Id}, ${sessionId}, ${r4MsgId}, 'claude', 'lead', 'lead', 'Lead',
          'ordinary', 'write', 'persistent', 'incremental_handoff', 'write',
          'completed', 'ended', 'completed', 'pending', 'retained',
          ${executorId}, ${nativeSessionId}, 1, 1, ${current.settingsRevision}, ${createdAt}, ${createdAt}
        )
      `)
      db.drizzle.run(
        sql`UPDATE native_agent_contexts SET last_run_id=${r4Id} WHERE session_id=${sessionId} AND role_id='lead'`,
      )
      expect(
        repo.ordinaryHandedOffLiveOwner(sessionId, r2.run.id, {
          runId: r4Id,
          executorId,
          nativeSessionId,
          bindingGeneration: 1,
        }),
      ).toBe(false)
      expect(
        repo.nativeRecoveryBlocksInput(sessionId, 'delegation_lead_resume', {
          parentRunId: r2.run.id,
          expectedHandoff: {
            runId: r4Id,
            executorId,
            nativeSessionId,
            bindingGeneration: 1,
          },
          readOnlyLead: true,
        }),
      ).toBe(true)

      // Clean up synthetic broken rows and restore native cursor to R3.
      db.drizzle.run(sql`DELETE FROM agent_runs WHERE id IN (${nullBrokenId}, ${r4Id})`)
      db.drizzle.run(sql`DELETE FROM conversation_messages WHERE id IN (${nullMsgId}, ${r4MsgId})`)
      db.drizzle.run(
        sql`UPDATE native_agent_contexts SET last_run_id=${r3.run.id} WHERE session_id=${sessionId} AND role_id='lead'`,
      )

      // 3. R04 negative freeze check: if R3 has pact.output_unavailable, beginDelegationResumeLeadRun keeps strictFrozenResume=true (unhandled_user_input).
      appendAgentEvent(db.drizzle, {
        sessionId,
        runId: r3.run.id,
        eventType: 'pact.output_unavailable',
        payload: JSON.stringify({ reason: 'missing_output' }),
        createdAt,
      })
      const frozenResume = repo.beginDelegationResumeLeadRun({
        delegationId: enqueued.delegationId,
        expectedHandoff: expectedR3,
        writerActiveReadOnly: true,
      })
      expect(frozenResume?.intentChanged).toBe(true)
      expect(frozenResume?.strictFrozenResume).toBe(true)
      expect(frozenResume?.freezeReason).toBe('unhandled_user_input')

      // Revert that unstarted synthesis, remove pact.output_unavailable, and verify clean unfrozen resume!
      repo.revertUnstartedDelegationResumeLeadRun({
        sessionId,
        runId: frozenResume!.run.id,
        reason: 'reset for positive check',
        disposition: 'defer_handoff',
      })
      db.drizzle.run(
        sql`DELETE FROM agent_event_journal WHERE run_id=${r3.run.id} AND event_type='pact.output_unavailable'`,
      )
      const unfrozenResume = repo.beginDelegationResumeLeadRun({
        delegationId: enqueued.delegationId,
        expectedHandoff: expectedR3,
        writerActiveReadOnly: true,
      })
      expect(unfrozenResume?.intentChanged).toBe(true)
      expect(unfrozenResume?.strictFrozenResume).toBe(false)
      expect(unfrozenResume?.freezeReason).toBeUndefined()
      expect(unfrozenResume?.run.turnWriteAccess).toBe('read_only')
    } finally {
      db.close()
    }
  })
})
