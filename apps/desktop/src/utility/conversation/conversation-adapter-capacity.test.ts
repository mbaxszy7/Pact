import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

import type { AgentNativeProbeInput } from '@pact/agent-runtime'
import type { DefaultSessionSettings, RuntimePreparation as RuntimeSnapshot } from '@pact/contracts'

import { defaultBuiltInAdvisorRole } from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'

import { ProjectFileReader } from '../project-file/project-file-reader.js'
import { RuntimePreparation } from '../runtime-preparation/runtime-preparation.js'
import { runDirectoryWorker } from '../workspace-changes/directory-worker.test-support.js'
import { Conversation } from './conversation.js'

const lifecycle = vi.hoisted(() => ({
  created: 0,
  disposed: 0,
  disposedWhileRunning: 0,
  disposedWhileInspecting: 0,
  live: 0,
  highWater: 0,
}))

const inspections = vi.hoisted(() => ({
  enabled: false,
  pending: [] as Array<{
    nativeSessionId: string
    resolve: (value: 'available' | 'missing') => void
  }>,
}))

vi.mock('./codex-agent-adapter.js', () => ({
  CodexAgentAdapter: class {
    readonly id = 'codex' as const
    private running = false
    private inspecting = false

    constructor() {
      lifecycle.created += 1
      lifecycle.live += 1
      lifecycle.highWater = Math.max(lifecycle.highWater, lifecycle.live)
    }

    async *run(input: { runId: string }) {
      this.running = true
      try {
        yield { agentId: 'codex', type: 'session.started', nativeSessionId: input.runId }
        yield {
          agentId: 'codex',
          type: 'text.completed',
          turnId: input.runId,
          outputId: `${input.runId}:answer`,
          text: 'Completed fixture answer',
        }
        yield {
          agentId: 'codex',
          type: 'turn.completed',
          turnId: input.runId,
          outcome: 'completed',
        }
      } finally {
        this.running = false
      }
    }

    async probeNativeStatus(input: AgentNativeProbeInput, signal: AbortSignal) {
      if (!inspections.enabled) return probeEvidence(input, 'available')
      this.inspecting = true
      try {
        return probeEvidence(input, await inspectNativeProbe(input, signal))
      } finally {
        this.inspecting = false
      }
    }

    beginNativeStatusCheck(input: AgentNativeProbeInput, signal: AbortSignal) {
      const result = this.probeNativeStatus(input, signal)
      return {
        result,
        physicalCompletion: result.then(
          () => undefined,
          () => undefined,
        ),
      }
    }
    async dispose() {
      if (this.running) lifecycle.disposedWhileRunning += 1
      if (this.inspecting) lifecycle.disposedWhileInspecting += 1
      lifecycle.disposed += 1
      lifecycle.live -= 1
    }
  },
}))

vi.mock('./claude-agent-adapter.js', () => ({
  ClaudeAgentAdapter: class {
    readonly id = 'claude' as const
    private inspecting = false

    constructor() {
      lifecycle.created += 1
      lifecycle.live += 1
      lifecycle.highWater = Math.max(lifecycle.highWater, lifecycle.live)
    }

    async probeNativeStatus(input: AgentNativeProbeInput, signal: AbortSignal) {
      if (!inspections.enabled) return probeEvidence(input, 'available')
      this.inspecting = true
      try {
        return probeEvidence(input, await inspectNativeProbe(input, signal))
      } finally {
        this.inspecting = false
      }
    }

    beginNativeStatusCheck(input: AgentNativeProbeInput, signal: AbortSignal) {
      const result = this.probeNativeStatus(input, signal)
      return {
        result,
        physicalCompletion: result.then(
          () => undefined,
          () => undefined,
        ),
      }
    }
    async dispose() {
      if (this.inspecting) lifecycle.disposedWhileInspecting += 1
      lifecycle.disposed += 1
      lifecycle.live -= 1
    }
  },
}))

function probeEvidence(input: AgentNativeProbeInput, available: 'available' | 'missing') {
  const identity = {
    sessionId: input.sessionId,
    agentId: input.agentId,
    runId: input.runId,
    requestId: input.requestId,
    nativeSessionId: input.nativeSessionId,
    nativeTurnId: input.nativeTurnId,
    bindingGeneration: input.bindingGeneration,
    executorId: input.executorId,
  }
  return available === 'missing'
    ? { kind: 'missing' as const, source: 'native_error' as const, identity }
    : {
        kind: 'ended' as const,
        source: 'stored_terminal' as const,
        outcome: 'completed' as const,
        identity,
      }
}

function inspectNativeProbe(input: AgentNativeProbeInput, signal: AbortSignal) {
  return new Promise<'available' | 'missing'>((settle, reject) => {
    const abort = () => reject(signal.reason ?? new Error('Inspection cancelled'))
    if (signal.aborted) {
      abort()
      return
    }
    signal.addEventListener('abort', abort, { once: true })
    inspections.pending.push({
      nativeSessionId: input.nativeSessionId,
      resolve: (value) => {
        signal.removeEventListener('abort', abort)
        settle(value)
      },
    })
  })
}

const migrationsFolder = resolve(import.meta.dirname, '../../../../../packages/persistence/drizzle')
const settings: DefaultSessionSettings = {
  lead: { agentId: 'codex', model: null, effort: null },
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

describe('bounded Conversation Adapter lifetime', () => {
  it('returns every owned Adapter after 1,000 distinct Sessions', async () => {
    lifecycle.created = 0
    lifecycle.disposed = 0
    lifecycle.disposedWhileRunning = 0
    lifecycle.disposedWhileInspecting = 0
    lifecycle.live = 0
    lifecycle.highWater = 0
    const db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
    const projectId = randomUUID()
    db.projectCatalogRepository.add({
      id: projectId,
      name: 'Adapter capacity',
      directoryPath: '/fixture',
      kind: 'git',
      createdAt: '2026-09-28T00:00:00.000Z',
    })
    const preparation = new RuntimePreparation(db.runtimePreparationRepository)
    vi.spyOn(preparation, 'prepareEnvironment').mockResolvedValue(undefined)
    vi.spyOn(preparation, 'inspectReadiness').mockResolvedValue({
      ok: true,
      value: {
        firstUse: false,
        agents: [
          {
            agentId: 'claude',
            state: 'ready',
            executablePath: '/fixture/claude',
            checkedAt: '2026-09-28T00:00:00.000Z',
          },
          {
            agentId: 'codex',
            state: 'ready',
            executablePath: '/fixture/codex',
            checkedAt: '2026-09-28T00:00:00.000Z',
          },
        ],
      } satisfies RuntimeSnapshot,
    })
    vi.spyOn(preparation, 'findRecoveryExecutable').mockImplementation(
      async (agentId) => `/fixture/${agentId}`,
    )
    const conversation = new Conversation(
      db.conversationRepository,
      db.sessionRepository,
      db.projectCatalogRepository,
      preparation,
      new ProjectFileReader(db.sessionRepository, db.projectCatalogRepository, runDirectoryWorker),
    )
    try {
      for (let index = 0; index < 1_000; index += 1) {
        const sessionId = randomUUID()
        db.sessionRepository.create(
          {
            id: sessionId,
            projectId,
            title: `Session ${index}`,
            createdAt: '2026-09-28T00:00:00.000Z',
          },
          settings,
        )
        // oxlint-disable-next-line eslint/no-await-in-loop -- Each Run must release its protected slot before the next acquisition.
        const sent = await conversation.send({
          sessionId,
          clientMessageId: randomUUID(),
          content: 'Finish this Run.',
          expectedCommentsRevision: 0,
          commentIds: [],
        })
        expect(sent.ok).toBe(true)
        // oxlint-disable-next-line eslint/no-await-in-loop -- Terminal settlement is the measured lifecycle boundary.
        await vi.waitFor(() => expect(conversation.diagnostics().activeExecutions).toBe(0), {
          interval: 1,
          timeout: 10_000,
        })
        expect(conversation.diagnostics().adapterSlots).toBeLessThanOrEqual(4)
      }
    } finally {
      await conversation.dispose()
      db.close()
    }
    expect(conversation.diagnostics()).toMatchObject({
      activeExecutions: 0,
      preparingExecutions: 0,
      adapterSlots: 0,
    })
    expect(lifecycle.created).toBe(1_000)
    expect(lifecycle.disposed).toBe(1_000)
    expect(lifecycle.disposedWhileRunning).toBe(0)
    expect(lifecycle.disposedWhileInspecting).toBe(0)
    expect(lifecycle.highWater).toBeLessThanOrEqual(5)
    expect(lifecycle.live).toBe(0)
  }, 480_000)

  it('does not reclaim an Adapter from any of five concurrent Native Session checks', async () => {
    lifecycle.created = 0
    lifecycle.disposed = 0
    lifecycle.disposedWhileRunning = 0
    lifecycle.disposedWhileInspecting = 0
    lifecycle.live = 0
    lifecycle.highWater = 0
    inspections.enabled = false
    inspections.pending = []
    const db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
    const projectId = randomUUID()
    db.projectCatalogRepository.add({
      id: projectId,
      name: 'Inspection capacity',
      directoryPath: '/fixture',
      kind: 'git',
      createdAt: '2026-09-29T00:00:00.000Z',
    })
    const sessionIds = Array.from({ length: 5 }, () => randomUUID())
    const preparation = new RuntimePreparation(db.runtimePreparationRepository)
    vi.spyOn(preparation, 'prepareEnvironment').mockResolvedValue(undefined)
    vi.spyOn(preparation, 'inspectReadiness').mockResolvedValue({
      ok: true,
      value: {
        firstUse: false,
        agents: [
          {
            agentId: 'claude',
            state: 'ready',
            executablePath: '/fixture/claude',
            checkedAt: '2026-09-29T00:00:00.000Z',
          },
          {
            agentId: 'codex',
            state: 'ready',
            executablePath: '/fixture/codex',
            checkedAt: '2026-09-29T00:00:00.000Z',
          },
        ],
      } satisfies RuntimeSnapshot,
    })
    vi.spyOn(preparation, 'findRecoveryExecutable').mockImplementation(
      async (agentId) => `/fixture/${agentId}`,
    )
    for (const sessionId of sessionIds) {
      db.sessionRepository.create(
        {
          id: sessionId,
          projectId,
          title: `Session ${sessionId}`,
          createdAt: '2026-09-29T00:00:00.000Z',
        },
        settings,
      )
      for (const agentId of ['codex', 'claude'] as const) {
        const drafts = db.conversationRepository.readPage({ scope: 'drafts', sessionId })
        if (drafts.scope !== 'drafts') throw new Error('Missing draft page')
        const started = db.conversationRepository.beginRun({
          sessionId,
          clientMessageId: randomUUID(),
          content: `${agentId} establishes its Native Session`,
          expectedCommentsRevision: drafts.commentsRevision,
          commentIds: [],
          agentId,
          settingsRevision: 1,
          model: null,
          effort: null,
        })
        db.conversationRepository.applyEvent(sessionId, started.run.id, {
          agentId,
          type: 'session.started',
          nativeSessionId: `${agentId}:${sessionId}`,
        })
        db.conversationRepository.applyEvent(sessionId, started.run.id, {
          agentId,
          type: 'turn.started',
          turnId: `${agentId}:turn:${sessionId}`,
        })
        db.conversationRepository.applyEvent(sessionId, started.run.id, {
          agentId,
          type: 'turn.completed',
          turnId: `${agentId}:turn:${sessionId}`,
          outcome: 'completed',
        })
      }
    }
    const conversation = new Conversation(
      db.conversationRepository,
      db.sessionRepository,
      db.projectCatalogRepository,
      preparation,
      new ProjectFileReader(db.sessionRepository, db.projectCatalogRepository, runDirectoryWorker),
    )
    inspections.enabled = true
    try {
      for (const sessionId of sessionIds) {
        const drafts = db.conversationRepository.readPage({ scope: 'drafts', sessionId })
        if (drafts.scope !== 'drafts') throw new Error('Missing draft page')
        const interrupted = db.conversationRepository.beginRun({
          sessionId,
          clientMessageId: randomUUID(),
          content: 'Interrupted before restart',
          expectedCommentsRevision: drafts.commentsRevision,
          commentIds: [],
          agentId: 'codex',
          settingsRevision: 1,
          model: null,
          effort: null,
        })
        db.conversationRepository.applyEvent(sessionId, interrupted.run.id, {
          agentId: 'codex',
          type: 'session.started',
          nativeSessionId: `codex:${sessionId}`,
        })
        db.conversationRepository.recordDispatch(
          interrupted.run.id,
          'accepted',
          `codex:${sessionId}`,
          randomUUID(),
        )
        db.conversationRepository.recordNativeEffects(interrupted.run.id, 'pending')
      }
      db.conversationRepository.recoverInterruptedRuns()
      conversation.setInterests(sessionIds)
      await Promise.all(
        sessionIds.map((sessionId) => conversation.load({ scope: 'messages', sessionId })),
      )
      // Silent native checks are bounded to at most 2 concurrent probes at a time.
      await vi.waitFor(() => expect(inspections.pending).toHaveLength(2))
      expect(lifecycle.disposedWhileInspecting).toBe(0)
      while (inspections.pending.length > 0) {
        for (const pending of inspections.pending.splice(0)) {
          pending.resolve('available')
        }
        // oxlint-disable-next-line eslint/no-await-in-loop -- Drain bounded silent probes in waves.
        await new Promise((done) => setTimeout(done, 15))
      }
      await vi.waitFor(() => {
        const readyCount = sessionIds.filter(
          (sessionId) =>
            db.conversationRepository.nativeContext(sessionId, 'codex')?.continuationState ===
            'ready',
        ).length
        expect(readyCount).toBeGreaterThanOrEqual(2)
      })
      await vi.waitFor(() => expect(conversation.diagnostics().activeExecutions).toBe(0))
    } finally {
      inspections.enabled = false
      for (const pending of inspections.pending) pending.resolve('available')
      await conversation.dispose()
      db.close()
    }
    expect(lifecycle.disposedWhileInspecting).toBe(0)
    expect(lifecycle.live).toBe(0)
    expect(lifecycle.highWater).toBeLessThanOrEqual(8)
  }, 120_000)
})
