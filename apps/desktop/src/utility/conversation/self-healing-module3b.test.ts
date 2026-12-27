import { sql } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { AgentNativeProbeInput, AgentRunInput } from '@pact/agent-runtime'
import type { NativeProbeResult, NormalizedAgentEvent, RuntimeAgentId } from '@pact/contracts'

import {
  defaultBuiltInAdvisorRole,
  diagnosticEventSchema,
  type DiagnosticEvent,
} from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'

import * as utilityLog from '../../diagnostics/utility-log.js'
import { ProjectFileReader } from '../project-file/project-file-reader.js'
import { RuntimePreparation } from '../runtime-preparation/runtime-preparation.js'
import { runDirectoryWorker } from '../workspace-changes/directory-worker.test-support.js'
import { ConversationRuntimeCore } from './conversation-runtime-core.js'
import { Conversation } from './conversation.js'

const fakeAdapterState = vi.hoisted(() => ({
  statusChecks: [] as AgentNativeProbeInput[],
  statusCheck: undefined as
    | ((input: AgentNativeProbeInput, signal: AbortSignal) => Promise<NativeProbeResult>)
    | undefined,
  customRun: undefined as
    | ((
        agentId: RuntimeAgentId,
        executorId: string,
        input: AgentRunInput,
      ) => AsyncIterable<NormalizedAgentEvent>)
    | undefined,
}))

async function* scriptedRun(
  agentId: RuntimeAgentId,
  executorId: string,
  input: AgentRunInput,
): AsyncIterable<NormalizedAgentEvent> {
  const nativeSessionId = input.nativeSessionId ?? `native:${agentId}:${randomUUID()}`
  input.host?.lifecycle?.recordExecutor?.(executorId)
  input.host?.lifecycle?.recordDispatch?.('accepted', nativeSessionId, executorId)
  yield { type: 'session.started', agentId, nativeSessionId }
  yield { type: 'turn.started', agentId, turnId: `turn:${input.runId}` }
  yield {
    type: 'text.completed',
    agentId,
    turnId: `turn:${input.runId}`,
    outputId: 'answer',
    text: 'Done',
  }
  input.host?.lifecycle?.recordNativeEvidence?.({
    kind: 'ended',
    source: 'live_terminal',
    outcome: 'completed',
    identity: {
      sessionId: input.sessionId,
      agentId,
      runId: input.runId,
      requestId: input.runId,
      nativeSessionId,
      nativeTurnId: `turn:${input.runId}`,
      bindingGeneration: input.bindingGeneration!,
      executorId,
    },
  })
  yield { type: 'turn.completed', agentId, turnId: `turn:${input.runId}`, outcome: 'completed' }
  input.host?.effects?.reportNativeEffects?.({
    runId: input.runId,
    generation: input.nativeGeneration!,
    state: 'settled',
  })
}

function makeFakeAdapter(agentId: RuntimeAgentId) {
  return class {
    readonly id = agentId
    readonly executorId = randomUUID()
    run(input: AgentRunInput) {
      if (fakeAdapterState.customRun) {
        return fakeAdapterState.customRun(agentId, this.executorId, input)
      }
      return scriptedRun(agentId, this.executorId, input)
    }
    beginNativeStatusCheck(input: AgentNativeProbeInput, signal: AbortSignal) {
      fakeAdapterState.statusChecks.push(input)
      const done = Promise.withResolvers<void>()
      const result = (async (): Promise<NativeProbeResult> => {
        try {
          if (fakeAdapterState.statusCheck) return await fakeAdapterState.statusCheck(input, signal)
          return {
            kind: 'no_evidence',
            reason: 'No evidence in stub.',
            identity: {
              sessionId: input.sessionId,
              agentId: input.agentId,
              requestId: input.requestId,
              ...(input.runId ? { runId: input.runId } : {}),
              nativeSessionId: input.nativeSessionId,
              ...(input.nativeTurnId ? { nativeTurnId: input.nativeTurnId } : {}),
              bindingGeneration: input.bindingGeneration,
              ...(input.executorId ? { executorId: input.executorId } : {}),
            },
          }
        } finally {
          done.resolve()
        }
      })()
      return { result, physicalCompletion: done.promise }
    }
    async dispose() {}
  }
}

vi.mock('./claude-agent-adapter.js', () => ({ ClaudeAgentAdapter: makeFakeAdapter('claude') }))
vi.mock('./codex-agent-adapter.js', () => ({ CodexAgentAdapter: makeFakeAdapter('codex') }))
vi.mock('./agy-agent-adapter.js', () => ({ AgyAgentAdapter: makeFakeAdapter('agy') }))

const migrationsFolder = resolve(import.meta.dirname, '../../../../../packages/persistence/drizzle')
const cleanupDirs: string[] = []

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  fakeAdapterState.statusChecks = []
  fakeAdapterState.statusCheck = undefined
  fakeAdapterState.customRun = undefined
  for (const dir of cleanupDirs.splice(0)) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Remove temporary fixture directories cleanly.
    await rm(dir, { recursive: true, force: true })
  }
})

async function createModule3bFixture() {
  const dir = await mkdtemp(join(tmpdir(), 'pact-sh-m3b-'))
  cleanupDirs.push(dir)
  const db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
  const projectId = randomUUID()
  const sessionId = randomUUID()
  const now = '2026-12-18T12:00:00.000Z'
  db.projectCatalogRepository.add({
    id: projectId,
    name: 'Self-healing Module 3B',
    directoryPath: dir,
    kind: 'directory',
    createdAt: now,
  })
  db.sessionRepository.create(
    { id: sessionId, projectId, title: 'Module 3B Session', createdAt: now },
    {
      lead: { agentId: 'claude', model: null, effort: null },
      roles: [defaultBuiltInAdvisorRole('codex')],
    },
  )
  const preparation = new RuntimePreparation(db.runtimePreparationRepository)
  vi.spyOn(preparation, 'inspectReadiness').mockResolvedValue({
    ok: true,
    value: {
      firstUse: false,
      agents: [
        { agentId: 'claude', state: 'ready', executablePath: '/fixture/claude', checkedAt: now },
        { agentId: 'codex', state: 'ready', executablePath: '/fixture/codex', checkedAt: now },
        { agentId: 'agy', state: 'ready', executablePath: '/fixture/agy', checkedAt: now },
      ],
    },
  })
  vi.spyOn(preparation, 'findRecoveryExecutable').mockImplementation(
    async (agentId) => `/fixture/${agentId}`,
  )
  const flow = new Conversation(
    db.conversationRepository,
    db.sessionRepository,
    db.projectCatalogRepository,
    preparation,
    new ProjectFileReader(db.sessionRepository, db.projectCatalogRepository, runDirectoryWorker),
  )
  flow.setInterests([sessionId])
  const coreVal: unknown = Reflect.get(flow, 'core')
  if (!(coreVal instanceof ConversationRuntimeCore)) {
    throw new Error('Expected ConversationRuntimeCore on Conversation instance')
  }
  const core = coreVal
  let seq = 0
  const seedColdRun = (
    options: Partial<{
      agentId: RuntimeAgentId
      status: 'completed' | 'failed' | 'interrupted' | 'recovering'
      dispatchPhase: 'not_sent' | 'possibly_sent' | 'accepted' | 'ended' | 'rejected'
      nativeOutcome: 'completed' | 'failed' | 'interrupted' | null
      nativeEffectsState: 'not_dispatched' | 'pending' | 'settled' | 'unknown'
      nativeEffectsReason: string | null
      nativeTurnId: string | null
      nativeSessionId: string
      withCompleteAssistant: boolean
    }> = {},
  ) => {
    seq += 1
    const ts = new Date(Date.parse(now) + seq * 1000).toISOString()
    const userMessageId = randomUUID()
    const runId = randomUUID()
    const agentId = options.agentId ?? 'codex'
    const nativeSessionId = options.nativeSessionId ?? `cold-${agentId}-${seq}`
    db.drizzle.run(sql`
      INSERT INTO conversation_messages (
        id, session_id, sequence, role, state, content, is_visible, created_at, updated_at
      ) VALUES (
        ${userMessageId}, ${sessionId}, ${seq * 2 - 1}, 'user', 'complete',
        ${`Cold query ${seq}`}, 1, ${ts}, ${ts}
      )
    `)
    db.drizzle.run(sql`
      INSERT INTO agent_runs (
        id, session_id, user_message_id, agent_id, role_id, role_slug, role_persistence,
        turn_write_access, context_mode, status, attempt_count, settings_revision,
        dispatch_phase, native_session_id, native_turn_id, native_outcome,
        native_effects_state, native_effects_reason, failure_kind, control_disposition,
        created_at, updated_at
      ) VALUES (
        ${runId}, ${sessionId}, ${userMessageId}, ${agentId}, 'builtin:advisor', 'advisor',
        'ephemeral_cold', 'read_only', 'clean_brief', ${options.status ?? 'interrupted'}, 1, 1,
        ${options.dispatchPhase ?? 'accepted'}, ${nativeSessionId}, ${options.nativeTurnId ?? null},
        ${options.nativeOutcome ?? null}, ${options.nativeEffectsState ?? 'not_dispatched'},
        ${options.nativeEffectsReason ?? null}, 'transient_transport', 'retained', ${ts}, ${ts}
      )
    `)
    if (options.withCompleteAssistant) {
      db.drizzle.run(sql`
        INSERT INTO conversation_messages (
          id, session_id, run_id, sequence, role, state, content, is_visible, created_at, updated_at
        ) VALUES (
          ${randomUUID()}, ${sessionId}, ${runId}, ${seq * 2}, 'assistant', 'complete',
          ${`Sealed cold output ${seq}`}, 1, ${ts}, ${ts}
        )
      `)
    }
    return db.conversationRepository.findRun(runId)!
  }

  return {
    db,
    repo: db.conversationRepository,
    flow,
    core,
    sessionId,
    seedColdRun,
    dispose: async () => {
      await flow.dispose()
      db.close()
    },
  }
}

describe('Module 3B: Bounded silent cold recovery, negative cache, preemption, and structured diagnostics', () => {
  it('silently recovers crashed ephemeral_cold runs on session load, locally converges sealed outputs for free, and passes Claude confirmedTerminal', async () => {
    const f = await createModule3bFixture()
    const diagnostics: DiagnosticEvent[] = []
    vi.spyOn(utilityLog, 'recordDiagnostic').mockImplementation((event) => {
      diagnostics.push(diagnosticEventSchema.parse(event))
    })
    try {
      // 1. Interrupted ended+completed run with complete output -> local_converged without probing.
      const localRun = f.seedColdRun({
        agentId: 'codex',
        status: 'interrupted',
        dispatchPhase: 'ended',
        nativeOutcome: 'completed',
        nativeEffectsState: 'unknown',
        withCompleteAssistant: true,
      })
      // 2. Crashed Claude cold run whose terminal metadata landed before output sealing -> passes confirmedTerminal.
      const claudeRun = f.seedColdRun({
        agentId: 'claude',
        status: 'completed',
        dispatchPhase: 'ended',
        nativeOutcome: 'completed',
        nativeEffectsState: 'unknown',
        nativeTurnId: 'claude-turn-99',
        withCompleteAssistant: false,
      })
      // 3. Mid-flight crashed Codex cold run with native_effects_state = 'not_dispatched' -> recovered silently.
      const codexRun = f.seedColdRun({
        agentId: 'codex',
        status: 'interrupted',
        dispatchPhase: 'accepted',
        nativeOutcome: null,
        nativeEffectsState: 'not_dispatched',
      })

      fakeAdapterState.statusCheck = async (input) => ({
        kind: 'ended',
        source: 'stored_terminal',
        outcome: 'completed',
        identity: {
          sessionId: input.sessionId,
          agentId: input.agentId,
          requestId: input.requestId,
          ...(input.runId ? { runId: input.runId } : {}),
          nativeSessionId: input.nativeSessionId,
          nativeTurnId: input.nativeTurnId ?? `recovered-turn-${input.runId}`,
          bindingGeneration: input.bindingGeneration,
        },
        output: {
          outputId: `out-${input.runId}`,
          completeness: 'complete',
          text: `Recovered output for ${input.runId}`,
        },
      })

      expect((await f.flow.load({ scope: 'messages', sessionId: f.sessionId })).ok).toBe(true)

      await vi.waitFor(() => {
        expect(f.repo.findRun(localRun.id)?.status).toBe('completed')
        expect(f.repo.findRun(claudeRun.id)?.status).toBe('completed')
        expect(f.repo.findRun(codexRun.id)?.status).toBe('completed')
        expect(f.repo.hasCompleteResponse(claudeRun.id)).toBe(true)
        expect(f.repo.hasCompleteResponse(codexRun.id)).toBe(true)
      })

      // Local convergence never invoked beginNativeStatusCheck.
      expect(
        fakeAdapterState.statusChecks
          .map((c) => c.runId ?? '')
          .toSorted((a, b) => a.localeCompare(b)),
      ).toEqual([claudeRun.id, codexRun.id].toSorted((a, b) => a.localeCompare(b)))
      // Claude cold run passed confirmedTerminal through to beginNativeStatusCheck.
      const claudeProbe = fakeAdapterState.statusChecks.find((c) => c.runId === claudeRun.id)
      expect(claudeProbe?.confirmedTerminal).toMatchObject({
        kind: 'ended',
        source: 'stored_terminal',
        outcome: 'completed',
        identity: {
          runId: claudeRun.id,
          nativeSessionId: claudeRun.nativeSessionId,
          nativeTurnId: 'claude-turn-99',
        },
      })

      expect(
        diagnostics.some(
          (d) =>
            d.operation === 'native_check' &&
            d.runId === localRun.id &&
            d.nativeCheckOutcome === 'local_converged' &&
            d.roleSlug === 'advisor',
        ),
      ).toBe(true)
      expect(
        diagnostics.some(
          (d) =>
            d.operation === 'native_check' &&
            d.runId === codexRun.id &&
            d.nativeCheckOutcome === 'ended',
        ),
      ).toBe(true)
    } finally {
      await f.dispose()
    }
  })

  it('keeps a second cold thread on the same CLI behind physical cleanup after logical timeout', async () => {
    const f = await createModule3bFixture()
    const sibling = f.seedColdRun({ agentId: 'codex' })
    const first = f.seedColdRun({ agentId: 'codex' })
    const drain = Promise.withResolvers<void>()
    fakeAdapterState.statusCheck = async (input) => {
      if (input.runId === first.id) await drain.promise
      return {
        kind: 'no_evidence',
        reason: 'No receipt.',
        identity: {
          sessionId: input.sessionId,
          agentId: input.agentId,
          requestId: input.requestId,
          nativeSessionId: input.nativeSessionId,
          bindingGeneration: input.bindingGeneration,
        },
      }
    }
    try {
      const probe = f.core.recovery.inspectPreviousRun(first, 'silent_recovery', { timeoutMs: 50 })
      expect((await probe).ok).toBe(false)
      await f.flow.load({ scope: 'messages', sessionId: f.sessionId })
      expect([...f.core.nativeChecks.values()].map((check) => check.targetRunId)).toEqual([
        first.id,
      ])
      expect(fakeAdapterState.statusChecks.map((check) => check.runId)).toEqual([first.id])
      drain.resolve()
      await vi.waitFor(() =>
        expect(fakeAdapterState.statusChecks.map((check) => check.runId)).toEqual([
          first.id,
          sibling.id,
        ]),
      )
      await vi.waitFor(() => expect(f.core.nativeChecks.size).toBe(0))
    } finally {
      drain.resolve()
      await f.dispose()
    }
  })

  it('enforces max 2 cold silent probes per session load and honors 60s no_evidence / 15s error negative cache TTLs', async () => {
    const f = await createModule3bFixture()
    const diagnostics: DiagnosticEvent[] = []
    vi.spyOn(utilityLog, 'recordDiagnostic').mockImplementation((event) => {
      diagnostics.push(diagnosticEventSchema.parse(event))
    })
    try {
      // Seed 4 crashed cold runs across different adapters (claude, codex, agy, codex).
      const run1 = f.seedColdRun({ agentId: 'claude' })
      const run2 = f.seedColdRun({ agentId: 'codex' })
      const run3 = f.seedColdRun({ agentId: 'agy' })
      const run4 = f.seedColdRun({ agentId: 'codex' })

      fakeAdapterState.statusCheck = async (input) => {
        if (input.runId === run4.id) {
          throw new Error('Transient read failure')
        }
        return {
          kind: 'no_evidence',
          reason: 'Not yet visible on disk',
          identity: {
            sessionId: input.sessionId,
            agentId: input.agentId,
            requestId: input.requestId,
            ...(input.runId ? { runId: input.runId } : {}),
            nativeSessionId: input.nativeSessionId,
            bindingGeneration: input.bindingGeneration,
          },
        }
      }

      // First session load: newest 2 eligible candidates (run4 error + run3 no_evidence) get probed;
      // cap of 2 probes per load stops run2/run1 from probing during this load.
      expect((await f.flow.load({ scope: 'messages', sessionId: f.sessionId })).ok).toBe(true)
      await vi.waitFor(() => expect(fakeAdapterState.statusChecks).toHaveLength(2))
      // Allow chained post-cleanup callback to settle and verify count never exceeds 2.
      await new Promise((resolveDone) => setTimeout(resolveDone, 40))
      expect(
        fakeAdapterState.statusChecks
          .map((c) => c.runId ?? '')
          .toSorted((a, b) => a.localeCompare(b)),
      ).toEqual([run3.id, run4.id].toSorted((a, b) => a.localeCompare(b)))
      expect(diagnostics.some((d) => d.runId === run4.id && d.nativeCheckOutcome === 'error')).toBe(
        true,
      )
      expect(
        diagnostics.some((d) => d.runId === run3.id && d.nativeCheckOutcome === 'no_evidence'),
      ).toBe(true)

      // Immediate reload: run4 and run3 are skipped via negative cache, so run2 & run1 probe instead.
      fakeAdapterState.statusChecks = []
      expect((await f.flow.load({ scope: 'messages', sessionId: f.sessionId })).ok).toBe(true)
      await vi.waitFor(() => expect(fakeAdapterState.statusChecks).toHaveLength(2))
      expect(
        fakeAdapterState.statusChecks
          .map((c) => c.runId ?? '')
          .toSorted((a, b) => a.localeCompare(b)),
      ).toEqual([run1.id, run2.id].toSorted((a, b) => a.localeCompare(b)))

      // Direct silent_recovery call on negative-cached run3 drops immediately with negative_cached diagnostic.
      const cachedResult = await f.core.recovery.inspectPreviousRun(run3, 'silent_recovery')
      expect(cachedResult.ok).toBe(false)
      expect(
        diagnostics.some(
          (d) =>
            d.runId === run3.id &&
            d.phase === 'dropped' &&
            d.nativeCheckOutcome === 'negative_cached',
        ),
      ).toBe(true)

      // Explicit check bypasses and clears negative cache immediately.
      fakeAdapterState.statusChecks = []
      fakeAdapterState.statusCheck = async (input) => ({
        kind: 'ended',
        source: 'stored_terminal',
        outcome: 'completed',
        identity: {
          sessionId: input.sessionId,
          agentId: input.agentId,
          requestId: input.requestId,
          ...(input.runId ? { runId: input.runId } : {}),
          nativeSessionId: input.nativeSessionId,
          nativeTurnId: 'explicit-turn-3',
          bindingGeneration: input.bindingGeneration,
        },
        output: {
          outputId: `out-explicit-${input.runId}`,
          completeness: 'complete',
          text: 'Explicitly recovered',
        },
      })
      const explicitRes = await f.core.recovery.inspectPreviousRun(run3, 'explicit')
      expect(explicitRes.ok).toBe(true)
      expect(fakeAdapterState.statusChecks.map((c) => c.runId)).toEqual([run3.id])

      // Verify TTL expiry: advance Date.now() by 16s -> run4 (15s error TTL) expires while run2 (60s no_evidence TTL) stays cached.
      const realNow = Date.now()
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(realNow + 16_000)
      fakeAdapterState.statusChecks = []
      await f.core.recovery.inspectPreviousRun(run2, 'silent_recovery')
      expect(fakeAdapterState.statusChecks).toHaveLength(0)

      await f.core.recovery.inspectPreviousRun(run4, 'silent_recovery')
      expect(fakeAdapterState.statusChecks.map((c) => c.runId)).toEqual([run4.id])

      // Advance past 60s -> run2 (no_evidence TTL) expires too.
      nowSpy.mockReturnValue(realNow + 61_000)
      fakeAdapterState.statusChecks = []
      await f.core.recovery.inspectPreviousRun(run2, 'silent_recovery')
      expect(fakeAdapterState.statusChecks.map((c) => c.runId)).toEqual([run2.id])
    } finally {
      await f.dispose()
    }
  })

  it('preempts silent cold checks cleanly without poisoning negative cache, and caches timeouts', async () => {
    const f = await createModule3bFixture()
    const diagnostics: DiagnosticEvent[] = []
    vi.spyOn(utilityLog, 'recordDiagnostic').mockImplementation((event) => {
      diagnostics.push(diagnosticEventSchema.parse(event))
    })
    try {
      const preemptRun = f.seedColdRun({ agentId: 'codex' })
      const timeoutRun = f.seedColdRun({ agentId: 'claude' })

      const probeStarted = Promise.withResolvers<void>()
      fakeAdapterState.statusCheck = async (input, signal) => {
        if (input.runId === preemptRun.id && fakeAdapterState.statusChecks.length === 1) {
          probeStarted.resolve()
          await new Promise<void>((resolveWait) => {
            signal.addEventListener('abort', () => resolveWait(), { once: true })
          })
          throw new Error('aborted')
        }
        return {
          kind: 'ended',
          source: 'stored_terminal',
          outcome: 'completed',
          identity: {
            sessionId: input.sessionId,
            agentId: input.agentId,
            requestId: input.requestId,
            ...(input.runId ? { runId: input.runId } : {}),
            nativeSessionId: input.nativeSessionId,
            nativeTurnId: 'preempt-recovered',
            bindingGeneration: input.bindingGeneration,
          },
          output: {
            outputId: `out-preempt-${input.runId}`,
            completeness: 'complete',
            text: 'Recovered after preemption',
          },
        }
      }

      const silentTask = f.core.recovery.inspectPreviousRun(preemptRun, 'silent_recovery')
      await probeStarted.promise
      // Foreground preemption cancels the silent check without poisoning negative cache.
      f.core.recovery.cancelSilentNativeChecks(f.sessionId)
      const silentRes = await silentTask
      expect(silentRes.ok).toBe(false)
      await vi.waitFor(() =>
        expect(
          diagnostics.some(
            (d) =>
              d.runId === preemptRun.id &&
              d.phase === 'interrupted' &&
              d.nativeCheckOutcome === 'preempted',
          ),
        ).toBe(true),
      )

      // Wait for physical cleanup and confirm a subsequent silent_recovery is NOT negative-cached.
      await vi.waitFor(() => expect(f.core.nativeChecks.size).toBe(0))
      const retrySilent = await f.core.recovery.inspectPreviousRun(preemptRun, 'silent_recovery')
      expect(retrySilent.ok).toBe(true)

      // Timeout path: bounded timeout caches error TTL and records timeout diagnostic.
      fakeAdapterState.statusCheck = async (_input, signal) => {
        await new Promise<void>((resolveWait) => {
          signal.addEventListener('abort', () => resolveWait(), { once: true })
        })
        throw new Error('timed out')
      }
      const timedOutRes = await f.core.recovery.inspectPreviousRun(timeoutRun, 'silent_recovery', {
        timeoutMs: 30,
      })
      expect(timedOutRes.ok).toBe(false)
      expect(
        diagnostics.some(
          (d) =>
            d.runId === timeoutRun.id &&
            d.phase === 'timeout' &&
            d.nativeCheckOutcome === 'timeout',
        ),
      ).toBe(true)

      // Immediately after timeout, timeoutRun is negative-cached.
      await vi.waitFor(() => expect(f.core.nativeChecks.size).toBe(0))
      const callsBefore = fakeAdapterState.statusChecks.length
      const cachedAfterTimeout = await f.core.recovery.inspectPreviousRun(
        timeoutRun,
        'silent_recovery',
      )
      expect(cachedAfterTimeout.ok).toBe(false)
      expect(fakeAdapterState.statusChecks).toHaveLength(callsBefore)

      // clearSession clears negative cache immediately.
      f.core.recovery.clearSession(f.sessionId)
      fakeAdapterState.statusCheck = async (input) => ({
        kind: 'no_evidence',
        reason: 'Still none',
        identity: {
          sessionId: input.sessionId,
          agentId: input.agentId,
          requestId: input.requestId,
          ...(input.runId ? { runId: input.runId } : {}),
          nativeSessionId: input.nativeSessionId,
          bindingGeneration: input.bindingGeneration,
        },
      })
      await f.core.recovery.inspectPreviousRun(timeoutRun, 'silent_recovery')
      expect(fakeAdapterState.statusChecks).toHaveLength(callsBefore + 1)
    } finally {
      await f.dispose()
    }
  })

  it('emits sanitized admissionDecision, blockingReason, and blockingRunId diagnostics on blocked send', async () => {
    const f = await createModule3bFixture()
    const diagnostics: DiagnosticEvent[] = []
    vi.spyOn(utilityLog, 'recordDiagnostic').mockImplementation((event) => {
      diagnostics.push(diagnosticEventSchema.parse(event))
    })
    try {
      const rejectedQueue = f.core.gate.rejectSend(f.sessionId, {
        kind: 'queue',
        reason: 'pending_delegation',
      })
      expect(rejectedQueue).toMatchObject({ ok: false, error: { code: 'CONFLICT' } })
      expect(
        diagnostics.some(
          (d) =>
            d.operation === 'send' &&
            d.phase === 'blocked' &&
            d.admissionDecision === 'queue' &&
            d.blockingReason === 'pending_delegation',
        ),
      ).toBe(true)

      const rejectedBlocked = f.core.gate.rejectSend(f.sessionId, {
        kind: 'blocked',
        reason: 'session_unavailable',
      })
      expect(rejectedBlocked).toMatchObject({ ok: false, error: { code: 'CONFLICT' } })
      expect(
        diagnostics.some(
          (d) =>
            d.operation === 'send' &&
            d.phase === 'blocked' &&
            d.admissionDecision === 'blocked' &&
            d.blockingReason === 'session_unavailable',
        ),
      ).toBe(true)

      const unackRun = f.seedColdRun({
        agentId: 'codex',
        status: 'interrupted',
        dispatchPhase: 'accepted',
        nativeOutcome: null,
        nativeEffectsState: 'unknown',
      })
      const rejectedRecovery = f.core.gate.rejectSend(f.sessionId, {
        kind: 'blocked',
        reason: 'native_recovery_required',
      })
      expect(rejectedRecovery).toMatchObject({
        ok: false,
        error: { code: 'NATIVE_CONTEXT_RECOVERY_REQUIRED' },
      })
      expect(
        diagnostics.some(
          (d) =>
            d.operation === 'send' &&
            d.phase === 'blocked' &&
            d.code === 'NATIVE_CONTEXT_RECOVERY_REQUIRED' &&
            d.admissionDecision === 'blocked' &&
            d.blockingReason === 'native_recovery_required' &&
            d.blockingRunId === unackRun.id,
        ),
      ).toBe(true)
    } finally {
      await f.dispose()
    }
  })

  it('fences explicit preemption against synchronous drainPendingSilentChecks respawn and preempts cross-session silent checks at capacity', async () => {
    const f = await createModule3bFixture()
    try {
      // Seed 3 cross-adapter candidates so session load fills the 2-probe silent cap and registers
      // sessionId in pendingSilentCheckSessions when the 3rd adapter candidate is capacity-denied.
      const agyRun = f.seedColdRun({ agentId: 'agy' })
      const claudeRun = f.seedColdRun({ agentId: 'claude' })
      const codexRun = f.seedColdRun({ agentId: 'codex' })
      void agyRun

      const codexSilentStarted = Promise.withResolvers<void>()
      const claudeSilentStarted = Promise.withResolvers<void>()
      let codexCheckCount = 0
      fakeAdapterState.statusCheck = async (input, signal) => {
        if (input.runId === codexRun.id) {
          codexCheckCount += 1
          if (codexCheckCount === 1) {
            codexSilentStarted.resolve()
            await new Promise<void>((resolveWait) => {
              signal.addEventListener('abort', () => resolveWait(), { once: true })
            })
            throw new Error('silent aborted')
          }
          return {
            kind: 'ended',
            source: 'stored_terminal',
            outcome: 'completed',
            identity: {
              sessionId: input.sessionId,
              agentId: input.agentId,
              requestId: input.requestId,
              ...(input.runId ? { runId: input.runId } : {}),
              nativeSessionId: input.nativeSessionId,
              nativeTurnId: 'explicit-preempt-turn',
              bindingGeneration: input.bindingGeneration,
            },
            output: {
              outputId: `out-preempt-${input.runId}`,
              completeness: 'complete',
              text: 'Explicit check succeeded cleanly',
            },
          }
        }
        if (input.runId === claudeRun.id) {
          claudeSilentStarted.resolve()
          await new Promise<void>((resolveWait) => {
            signal.addEventListener('abort', () => resolveWait(), { once: true })
          })
          throw new Error('claude silent aborted')
        }
        return {
          kind: 'no_evidence',
          reason: 'No evidence',
          identity: {
            sessionId: input.sessionId,
            agentId: input.agentId,
            requestId: input.requestId,
            ...(input.runId ? { runId: input.runId } : {}),
            nativeSessionId: input.nativeSessionId,
            bindingGeneration: input.bindingGeneration,
          },
        }
      }

      // 1. Trigger session load: codexRun & claudeRun start silently; agyRun is denied & queued in pendingSilentCheckSessions.
      expect((await f.flow.load({ scope: 'messages', sessionId: f.sessionId })).ok).toBe(true)
      await Promise.all([codexSilentStarted.promise, claudeSilentStarted.promise])

      // 2. Call explicit check on codexRun while silent codex probe is active and pendingSilentCheckSessions holds sessionId.
      // Must preempt codex silent probe cleanly WITHOUT respawning a second silent codex probe or livelocking.
      const explicitRes = await f.core.recovery.inspectPreviousRun(codexRun, 'explicit', {
        timeoutMs: 500,
      })
      expect(explicitRes.ok).toBe(true)
      expect(codexCheckCount).toBe(2)

      // 3. Cross-adapter / cross-session capacity preemption: when operationCount() hits MAX_AGENT_OPERATIONS
      // while claude silent check is still active, explicit check on agyRun must preempt silent checks instead of hitting AGENT_CAPACITY.
      const opCountSpy = vi
        .spyOn(f.core.gate, 'operationCount')
        .mockImplementation(() => (f.core.nativeChecks.size > 0 ? 12 : 0))
      fakeAdapterState.statusCheck = async (input) => ({
        kind: 'ended',
        source: 'stored_terminal',
        outcome: 'completed',
        identity: {
          sessionId: input.sessionId,
          agentId: input.agentId,
          requestId: input.requestId,
          ...(input.runId ? { runId: input.runId } : {}),
          nativeSessionId: input.nativeSessionId,
          nativeTurnId: 'cap-preempt-turn',
          bindingGeneration: input.bindingGeneration,
        },
        output: {
          outputId: `out-cap-${input.runId}`,
          completeness: 'complete',
          text: 'Preempted cross-adapter silent check at capacity',
        },
      })
      const capRes = await f.core.recovery.inspectPreviousRun(agyRun, 'explicit', {
        timeoutMs: 500,
      })
      opCountSpy.mockRestore()
      expect(capRes.ok).toBe(true)
    } finally {
      await f.dispose()
    }
  })

  it('negative-caches silent Claude confirmedTerminal ended checks when no output exists on disk', async () => {
    const f = await createModule3bFixture()
    try {
      const zeroBodyRun = f.seedColdRun({
        agentId: 'claude',
        status: 'completed',
        dispatchPhase: 'ended',
        nativeOutcome: 'completed',
        nativeEffectsState: 'unknown',
        nativeTurnId: 'claude-empty-turn',
        withCompleteAssistant: false,
      })
      fakeAdapterState.statusCheck = async (input) => ({
        kind: 'ended',
        source: 'stored_terminal',
        outcome: 'completed',
        identity: {
          sessionId: input.sessionId,
          agentId: input.agentId,
          requestId: input.requestId,
          ...(input.runId ? { runId: input.runId } : {}),
          nativeSessionId: input.nativeSessionId,
          nativeTurnId: 'claude-empty-turn',
          bindingGeneration: input.bindingGeneration,
        },
      })
      const first = await f.core.recovery.inspectPreviousRun(zeroBodyRun, 'silent_recovery')
      expect(first.ok).toBe(true)
      expect(fakeAdapterState.statusChecks).toHaveLength(1)

      // Immediate reload / second silent_recovery must hit the 60s negative cache instead of re-probing.
      const second = await f.core.recovery.inspectPreviousRun(zeroBodyRun, 'silent_recovery')
      expect(second.ok).toBe(false)
      expect(fakeAdapterState.statusChecks).toHaveLength(1)
    } finally {
      await f.dispose()
    }
  })

  it('skips silent checks for settled 0-text completed persistent runs, preserves ready binding on silent no_evidence for unsettled completed runs, and still recovers unsettled output', async () => {
    const f = await createModule3bFixture()
    const seedPersistentCompletedLead = (options: {
      sessionId: string
      nativeSessionId: string
      nativeTurnId: string
      nativeEffectsState: 'settled' | 'pending' | 'unknown'
      withDelegationHandoff?: boolean
    }) => {
      const ts = '2026-12-18T12:05:00.000Z'
      const userMessageId = randomUUID()
      const runId = randomUUID()
      f.db.drizzle.run(sql`
        INSERT INTO conversation_messages (
          id, session_id, run_id, sequence, role, state, content, is_visible, created_at, updated_at
        ) VALUES (
          ${userMessageId}, ${options.sessionId}, ${runId}, 0, 'user', 'complete',
          'Trigger completed turn', 1, ${ts}, ${ts}
        )
      `)
      f.db.drizzle.run(sql`
        INSERT INTO agent_runs (
          id, session_id, user_message_id, agent_id, role_id, role_slug, role_display_name,
          role_persistence, turn_write_access, context_mode, status, attempt_count,
          settings_revision, dispatch_phase, native_session_id, native_turn_id, native_outcome,
          native_effects_state, control_disposition, created_at, updated_at
        ) VALUES (
          ${runId}, ${options.sessionId}, ${userMessageId}, 'claude', 'lead', 'lead', 'Lead',
          'persistent', 'write', 'incremental_handoff',
          ${options.withDelegationHandoff ? 'running' : 'completed'}, 1, 1,
          ${options.withDelegationHandoff ? 'accepted' : 'ended'},
          ${options.nativeSessionId}, ${options.nativeTurnId},
          ${options.withDelegationHandoff ? null : 'completed'},
          ${options.nativeEffectsState}, 'retained', ${ts}, ${ts}
        )
      `)
      if (options.withDelegationHandoff) {
        const advisorRole = f.db.sessionRepository
          .find(options.sessionId)!
          .settings.roles.find((r) => r.slug === 'advisor')!
        const enq = f.repo.enqueueRoleDelegation({
          sessionId: options.sessionId,
          parentRunId: runId,
          rootUserMessageId: userMessageId,
          nativeCallId: `call-${runId}`,
          roleSlug: 'advisor',
          goal: 'Inspect change',
          doneCriteria: 'Done',
          expectedRole: advisorRole,
        })
        if (!enq.ok) throw new Error(`Expected delegation enqueue ok, got ${enq.code}`)
        f.db.drizzle.run(sql`
          UPDATE agent_runs
          SET status = 'completed', dispatch_phase = 'ended', native_outcome = 'completed',
              updated_at = ${ts}
          WHERE id = ${runId}
        `)
        f.db.drizzle.run(sql`
          UPDATE role_delegations
          SET status = 'cancelled', decline_code = 'user_stopped', updated_at = ${ts}
          WHERE id = ${enq.delegationId}
        `)
      }
      f.db.drizzle.run(sql`
        INSERT INTO native_agent_contexts (
          session_id, agent_id, role_id, native_session_id, binding_generation,
          state, continuation_state, last_run_id, updated_at
        ) VALUES (
          ${options.sessionId}, 'claude', 'lead', ${options.nativeSessionId}, 1,
          'active', 'ready', ${runId}, ${ts}
        )
      `)
      return runId
    }

    try {
      const projectId = f.db.sessionRepository.find(f.sessionId)!.projectId
      const now = '2026-12-18T12:00:00.000Z'
      const createExtraSession = (title: string): string => {
        const sid = randomUUID()
        f.db.sessionRepository.create(
          { id: sid, projectId, title, createdAt: now },
          {
            lead: { agentId: 'claude', model: null, effort: null },
            roles: [defaultBuiltInAdvisorRole('codex')],
          },
        )
        return sid
      }

      // 1. Settled 0-text completed persistent Lead run: zero silent checks, stays ready, projects empty_completed_reply.
      seedPersistentCompletedLead({
        sessionId: f.sessionId,
        nativeSessionId: 'native-settled-empty',
        nativeTurnId: 'turn-settled-empty',
        nativeEffectsState: 'settled',
      })
      const loadedEmpty = await f.flow.load({ scope: 'messages', sessionId: f.sessionId })
      expect(loadedEmpty.ok).toBe(true)
      expect(f.core.nativeChecks.size).toBe(0)
      await new Promise((done) => setTimeout(done, 40))
      expect(fakeAdapterState.statusChecks).toHaveLength(0)
      expect(f.repo.nativeContext(f.sessionId, 'claude', 'lead')).toMatchObject({
        state: 'active',
        continuationState: 'ready',
      })
      if (!loadedEmpty.ok || loadedEmpty.value.scope !== 'messages') {
        throw new Error('Expected messages page')
      }
      // M2: settled 0-text completed persistent Lead run stays quiet above Composer
      // (surfaced via calm transcript HistoricalRunOutcomeLine instead of a Composer banner).
      expect(loadedEmpty.value.header.sessionIssues?.agents ?? []).toEqual([])
      expect(loadedEmpty.value.runs.some((r) => r.status === 'completed')).toBe(true)

      // 2. Settled zero-prose delegating Lead run: zero silent checks, stays ready, zero false session issues.
      const delegatingSessionId = createExtraSession('Zero Prose Delegating')
      f.flow.setInterests([f.sessionId, delegatingSessionId])
      seedPersistentCompletedLead({
        sessionId: delegatingSessionId,
        nativeSessionId: 'native-settled-del',
        nativeTurnId: 'turn-settled-del',
        nativeEffectsState: 'settled',
        withDelegationHandoff: true,
      })
      const loadedDel = await f.flow.load({ scope: 'messages', sessionId: delegatingSessionId })
      expect(loadedDel.ok).toBe(true)
      expect(f.core.nativeChecks.size).toBe(0)
      await new Promise((done) => setTimeout(done, 40))
      expect(fakeAdapterState.statusChecks).toHaveLength(0)
      if (!loadedDel.ok || loadedDel.value.scope !== 'messages') {
        throw new Error('Expected messages page')
      }
      expect(loadedDel.value.header.sessionIssues?.agents ?? []).toHaveLength(0)

      // 3. Unsettled (unknown) completed persistent run still triggers silent probe; silent no_evidence
      //    preserves healthy ready binding while explicit check still records recovery_required.
      const unsettledNoEvSessionId = createExtraSession('Unsettled Completed No Evidence')
      f.flow.setInterests([unsettledNoEvSessionId])
      const unsettledNoEvRunId = seedPersistentCompletedLead({
        sessionId: unsettledNoEvSessionId,
        nativeSessionId: 'native-unsettled-noev',
        nativeTurnId: 'turn-unsettled-noev',
        nativeEffectsState: 'unknown',
      })
      fakeAdapterState.statusCheck = async (input) => ({
        kind: 'no_evidence',
        reason: 'No transcript output found',
        identity: {
          sessionId: input.sessionId,
          agentId: input.agentId,
          requestId: input.requestId,
          ...(input.runId ? { runId: input.runId } : {}),
          nativeSessionId: input.nativeSessionId,
          ...(input.nativeTurnId ? { nativeTurnId: input.nativeTurnId } : {}),
          bindingGeneration: input.bindingGeneration,
        },
      })
      expect((await f.flow.load({ scope: 'messages', sessionId: unsettledNoEvSessionId })).ok).toBe(
        true,
      )
      await vi.waitFor(() => expect(fakeAdapterState.statusChecks).toHaveLength(1), {
        timeout: 5_000,
      })
      await vi.waitFor(() => expect(f.core.nativeChecks.size).toBe(0), { timeout: 5_000 })
      expect(f.repo.nativeContext(unsettledNoEvSessionId, 'claude', 'lead')).toMatchObject({
        state: 'active',
        continuationState: 'ready',
      })

      const explicitNoEv = await f.core.recovery.checkNativeBinding(
        unsettledNoEvSessionId,
        'claude',
        unsettledNoEvRunId,
        undefined,
        'lead',
      )
      expect(explicitNoEv.ok).toBe(false)
      expect(f.repo.nativeContext(unsettledNoEvSessionId, 'claude', 'lead')).toMatchObject({
        state: 'active',
        continuationState: 'recovery_required',
      })

      // 4. Unsettled (pending & unknown) completed persistent runs still recover complete output on session load.
      for (const unsettledState of ['pending', 'unknown'] as const) {
        const unsettledRecoverSessionId = createExtraSession(
          `Unsettled Completed Recover (${unsettledState})`,
        )
        f.flow.setInterests([unsettledRecoverSessionId])
        const unsettledRecoverRunId = seedPersistentCompletedLead({
          sessionId: unsettledRecoverSessionId,
          nativeSessionId: `native-unsettled-recover-${unsettledState}`,
          nativeTurnId: `turn-unsettled-recover-${unsettledState}`,
          nativeEffectsState: unsettledState,
        })
        fakeAdapterState.statusCheck = async (input) => ({
          kind: 'ended',
          source: 'stored_terminal',
          outcome: 'completed',
          identity: {
            sessionId: input.sessionId,
            agentId: input.agentId,
            requestId: input.requestId,
            ...(input.runId ? { runId: input.runId } : {}),
            nativeSessionId: input.nativeSessionId,
            nativeTurnId: `turn-unsettled-recover-${unsettledState}`,
            bindingGeneration: input.bindingGeneration,
          },
          output: {
            outputId: `out-${unsettledRecoverRunId}`,
            completeness: 'complete',
            text: `Recovered post-crash reply (${unsettledState})`,
          },
        })
        // oxlint-disable-next-line eslint/no-await-in-loop -- Verify both pending and unknown unsettled states sequentially.
        const loadedRecover = await f.flow.load({
          scope: 'messages',
          sessionId: unsettledRecoverSessionId,
        })
        expect(loadedRecover.ok).toBe(true)
        // oxlint-disable-next-line eslint/no-await-in-loop -- Wait for silent recovery completion per case.
        await vi.waitFor(
          () => expect(f.repo.hasCompleteResponse(unsettledRecoverRunId)).toBe(true),
          { timeout: 5_000 },
        )
        const recoveredMessages = f.repo.read(unsettledRecoverSessionId).messages
        expect(
          recoveredMessages.some(
            (m) =>
              m.role === 'assistant' &&
              m.content === `Recovered post-crash reply (${unsettledState})`,
          ),
        ).toBe(true)
      }
    } finally {
      await f.dispose()
    }
  })

  it('defers settled nativeEffectsState behind active >128 KiB archiveTail so crash recovery preserves silent output recovery', async () => {
    const f = await createModule3bFixture()
    const archiveEntered = Promise.withResolvers<void>()
    const archiveRelease = Promise.withResolvers<void>()
    const effectsReported = Promise.withResolvers<void>()
    const largeText = 'A'.repeat(140_000)
    const origCompleteAnswer = f.repo.completeAnswer.bind(f.repo)
    let intercepted = false
    vi.spyOn(f.repo, 'completeAnswer').mockImplementation(
      async (runId, metadata, parts, signal, options) => {
        if (!intercepted && options?.archive) {
          intercepted = true
          archiveEntered.resolve()
          await archiveRelease.promise
        }
        return origCompleteAnswer(runId, metadata, parts, signal, options)
      },
    )

    try {
      vi.spyOn(f.core.runtimePreparation, 'prepareEnvironment').mockResolvedValue(undefined)
      let liveRunId = ''
      fakeAdapterState.customRun = async function* (agentId, executorId, input) {
        try {
          liveRunId = input.runId
          const nativeSessionId = input.nativeSessionId ?? `native:${agentId}:large`
          input.host?.lifecycle?.recordExecutor?.(executorId)
          input.host?.lifecycle?.recordDispatch?.('possibly_sent', nativeSessionId, executorId)
          yield { type: 'session.started', agentId, nativeSessionId }
          input.host?.lifecycle?.recordDispatch?.('accepted', nativeSessionId, executorId)
          input.host?.effects?.reportNativeEffects?.({
            runId: input.runId,
            generation: input.nativeGeneration!,
            state: 'pending',
          })
          yield { type: 'turn.started', agentId, turnId: `turn:${input.runId}` }
          f.core.nativeObservations.get(input.runId)?.archiver.flush()
          const bindingGeneration =
            f.repo.findRun(input.runId)?.bindingGeneration ?? input.bindingGeneration ?? 1
          input.host?.lifecycle?.recordNativeEvidence?.({
            kind: 'ended',
            source: 'live_terminal',
            outcome: 'completed',
            identity: {
              sessionId: input.sessionId,
              agentId,
              runId: input.runId,
              requestId: input.runId,
              nativeSessionId,
              nativeTurnId: `turn:${input.runId}`,
              bindingGeneration,
              executorId,
            },
          })
          input.host?.effects?.recordArchivedEvent?.({
            type: 'text.completed',
            agentId,
            turnId: `turn:${input.runId}`,
            outputId: 'answer',
            text: largeText,
          })
          await archiveEntered.promise
          // R2-1: Register release() on archiveTail BEFORE reportNativeEffects('settled') so
          // release() holds the earlier Promise reaction slot; release() must drain deferred
          // effects settlement before settleOrphanedPendingEffects so SQLite never flips to 'unknown'.
          const liveObs = f.core.nativeObservations.get(input.runId)!
          liveObs.foregroundExited = true
          liveObs.release?.()
          // Simulate adapter reporting settled while >128 KiB archiveTail is still sealing.
          input.host?.effects?.reportNativeEffects?.({
            runId: input.runId,
            generation: input.nativeGeneration!,
            state: 'settled',
            reason: 'native_work_drained',
          })
          effectsReported.resolve()
          input.host?.effects?.recordArchivedEvent?.({
            type: 'turn.completed',
            agentId,
            turnId: `turn:${input.runId}`,
            outcome: 'completed',
          })
        } catch (error) {
          effectsReported.reject(error)
          throw error
        }
      }

      const sendRes = await f.flow.send({
        sessionId: f.sessionId,
        clientMessageId: randomUUID(),
        content: 'Generate large answer',
        expectedCommentsRevision: 0,
        commentIds: [],
        route: { type: 'agent', agentId: 'claude' },
      })
      expect(sendRes.ok).toBe(true)
      await effectsReported.promise

      // While archiveTail is paused, native_effects_state MUST remain 'pending' (never premature 'settled').
      expect(f.core.nativeObservations.get(liveRunId)?.archiver.archiveTail).toBeDefined()
      expect(f.repo.findRun(liveRunId)).toMatchObject({
        dispatchPhase: 'ended',
        nativeOutcome: 'completed',
        nativeEffectsState: 'pending',
      })
      expect(f.repo.hasCompleteResponse(liveRunId)).toBe(false)

      // Once archiveTail finishes sealing, native_effects_state settles cleanly with the complete reply
      // (never corrupted to 'unknown' / 'observer_ended_without_settlement') and observation releases.
      archiveRelease.resolve()
      await vi.waitFor(
        () => {
          expect(f.repo.findRun(liveRunId)?.nativeEffectsState).toBe('settled')
          expect(f.repo.findRun(liveRunId)?.nativeEffectsReason).toBe('native_work_drained')
          expect(f.core.nativeObservations.has(liveRunId)).toBe(false)
          const archivedRow = f.db.drizzle.get<{ state: string; chars: number }>(sql`
            SELECT state, length(content) AS chars
            FROM conversation_messages
            WHERE run_id = ${liveRunId} AND role = 'assistant'
            LIMIT 1
          `)
          expect(archivedRow?.state).toBe('complete')
          expect(archivedRow?.chars).toBe(largeText.length)
        },
        { timeout: 5_000 },
      )

      // Simulate crash while archiveTail held native_effects_state = 'pending' and status = 'running':
      // recoverInterruptedRuns() flips pending -> unknown and session load silently recovers the >128 KiB reply.
      const projectId = f.db.sessionRepository.find(f.sessionId)!.projectId
      const crashedSessionId = randomUUID()
      const ts = '2026-12-18T12:10:00.000Z'
      f.db.sessionRepository.create(
        { id: crashedSessionId, projectId, title: 'Crashed Mid-Archive', createdAt: ts },
        {
          lead: { agentId: 'claude', model: null, effort: null },
          roles: [defaultBuiltInAdvisorRole('codex')],
        },
      )
      const crashedUserMsg = randomUUID()
      const crashedRunId = randomUUID()
      f.db.drizzle.run(sql`
        INSERT INTO conversation_messages (
          id, session_id, run_id, sequence, role, state, content, is_visible, created_at, updated_at
        ) VALUES (
          ${crashedUserMsg}, ${crashedSessionId}, ${crashedRunId}, 0, 'user', 'complete',
          'Trigger crashed archive', 1, ${ts}, ${ts}
        )
      `)
      f.db.drizzle.run(sql`
        INSERT INTO agent_runs (
          id, session_id, user_message_id, agent_id, role_id, role_slug, role_display_name,
          role_persistence, turn_write_access, context_mode, status, attempt_count,
          settings_revision, dispatch_phase, native_session_id, native_turn_id, native_outcome,
          binding_generation, native_effects_state, control_disposition, created_at, updated_at
        ) VALUES (
          ${crashedRunId}, ${crashedSessionId}, ${crashedUserMsg}, 'claude', 'lead', 'lead', 'Lead',
          'persistent', 'write', 'incremental_handoff', 'running', 1, 1, 'ended',
          'native-crashed-archive', 'turn-crashed-archive', 'completed',
          1, 'pending', 'retained', ${ts}, ${ts}
        )
      `)
      f.db.drizzle.run(sql`
        INSERT INTO native_agent_contexts (
          session_id, agent_id, role_id, native_session_id, binding_generation,
          state, continuation_state, last_run_id, updated_at
        ) VALUES (
          ${crashedSessionId}, 'claude', 'lead', 'native-crashed-archive', 1,
          'active', 'ready', ${crashedRunId}, ${ts}
        )
      `)

      f.repo.recoverInterruptedRuns()
      expect(f.repo.findRun(crashedRunId)).toMatchObject({
        status: 'completed',
        dispatchPhase: 'ended',
        nativeOutcome: 'completed',
        nativeEffectsState: 'unknown',
        nativeEffectsReason: 'pact_restarted',
      })

      fakeAdapterState.statusCheck = async (input) => ({
        kind: 'ended',
        source: 'stored_terminal',
        outcome: 'completed',
        identity: {
          sessionId: input.sessionId,
          agentId: input.agentId,
          requestId: input.requestId,
          ...(input.runId ? { runId: input.runId } : {}),
          nativeSessionId: input.nativeSessionId,
          nativeTurnId: 'turn-crashed-archive',
          bindingGeneration: input.bindingGeneration,
        },
        output: {
          outputId: `out-${crashedRunId}`,
          completeness: 'complete',
          text: largeText,
        },
      })
      f.flow.setInterests([crashedSessionId])
      expect((await f.flow.load({ scope: 'messages', sessionId: crashedSessionId })).ok).toBe(true)
      await vi.waitFor(() => expect(f.repo.hasCompleteResponse(crashedRunId)).toBe(true), {
        timeout: 5_000,
      })
    } finally {
      archiveRelease.resolve()
      await f.dispose()
    }
  }, 15_000)
})
