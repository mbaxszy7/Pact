import { sql } from 'drizzle-orm'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type {
  ConversationSendInput,
  SessionIssues,
  DiagnosticEvent,
  NormalizedAgentEvent,
  RuntimeAgentId,
  SessionRoleInput,
} from '@pact/contracts'

import { serializeAgentPromptEnvelope, type AgentRunInput } from '@pact/agent-runtime'
import {
  CONVERSATION_PATCH_BYTES,
  defaultBuiltInAdvisorRole,
  canJoinFanout,
  fanoutParticipant,
  LEAD_ROLE_ID,
  MAX_FANOUT_BATCH_PROJECTION_BYTES,
  MAX_PARALLEL_READ_ONLY_FANOUT,
  USER_SKIPPED_QUEUED_REASON,
} from '@pact/contracts'
import { PactDatabase, HandoffTooLargeError, RunOperationConflictError } from '@pact/persistence'

import { ProjectFileReader } from '../project-file/project-file-reader.js'
import { RuntimePreparation } from '../runtime-preparation/runtime-preparation.js'
import { runDirectoryWorker } from '../workspace-changes/directory-worker.test-support.js'
import { ConversationAdmissionGate } from './conversation-admission-gate'
import { ConversationRuntimeCore } from './conversation-runtime-core.js'
import { Conversation } from './conversation.js'
import { FreshnessEvidenceCoordinator } from './coordinators/freshness-evidence-coordinator'
import { IncrementalTriageCoordinator } from './coordinators/incremental-triage-coordinator.js'
import * as dirtyCheck from './coordinators/read-only-dirty-check.js'
import { RoleDelegationCoordinator } from './coordinators/role-delegation-coordinator.js'
import { RoleDelegationExecution } from './coordinators/role-delegation-execution.js'
import { PactPeerToolServer } from './pact-peer-tool-server.js'

interface DelegationCall {
  readonly roleSlug: string
  readonly goal: string
  readonly doneCriteria: string
  readonly nativeCallId?: string
  readonly deliveryMode?: 'on_result' | 'with_batch'
}

interface TurnDirective {
  readonly delegates?: readonly DelegationCall[]
  readonly segments?: string[]
  readonly afterAbort?: () => Promise<void>
  readonly answer?: string
  readonly omitResponse?: boolean
  readonly hold?: Promise<void>
  readonly triggerBreakerLoopAfterHold?: boolean
  readonly onRun?: (input: AgentRunInput) => unknown
  readonly onStarted?: (input: AgentRunInput) => unknown
  readonly onDelegated?: (runId: string) => void
}

const harness = vi.hoisted(() => ({
  runs: [] as AgentRunInput[],
  onTriage: undefined as ((input: AgentRunInput) => TurnDirective) | undefined,
  handler: undefined as ((input: AgentRunInput) => TurnDirective | undefined) | undefined,
  delegationResults: [] as Array<{ readonly ok: boolean }>,
  activeRunIds: new Set<string>(),
  peakConcurrency: 0,
  loopBreakerDiagnostics: [] as Array<DiagnosticEvent>,
  fanoutEvents: [] as DiagnosticEvent[],
}))

vi.mock('../../diagnostics/utility-log.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../diagnostics/utility-log')>()
  return {
    ...actual,
    recordDiagnostic: (event: DiagnosticEvent) => {
      if (event.fanoutPreparation) harness.fanoutEvents.push(event)
      if (event.operation === 'loop_breaker') {
        harness.loopBreakerDiagnostics.push(event)
      }
      actual.recordDiagnostic(event)
    },
  }
})

vi.mock('./claude-agent-adapter.js', () => ({
  ClaudeAgentAdapter: class {
    readonly executorId = randomUUID()
    private readonly activeForegroundRuns = new Set<string>()
    async *run(input: AgentRunInput, signal: AbortSignal): AsyncGenerator<NormalizedAgentEvent> {
      this.activeForegroundRuns.add(input.runId)
      try {
        yield* runMockAgent('claude', this.executorId, input, signal)
      } finally {
        this.activeForegroundRuns.delete(input.runId)
      }
    }
    hasActiveBackgroundWork(runId?: string) {
      if (runId) return this.activeForegroundRuns.has(runId)
      return false
    }
    dispose() {
      return Promise.resolve()
    }
  },
}))

vi.mock('./codex-agent-adapter.js', () => ({
  CodexAgentAdapter: class {
    readonly executorId = randomUUID()
    async *run(input: AgentRunInput, signal: AbortSignal): AsyncGenerator<NormalizedAgentEvent> {
      yield* runMockAgent('codex', this.executorId, input, signal)
    }
    dispose() {
      return Promise.resolve()
    }
  },
}))

vi.mock('./agy-agent-adapter.js', () => ({
  AgyAgentAdapter: class {
    readonly executorId = randomUUID()
    async *run(input: AgentRunInput, signal: AbortSignal): AsyncGenerator<NormalizedAgentEvent> {
      yield* runMockAgent('agy', this.executorId, input, signal)
    }
    retireFullAccess() {
      return Promise.resolve()
    }
    dispose() {
      return Promise.resolve()
    }
  },
}))

async function* runMockAgent(
  agentId: RuntimeAgentId,
  executorId: string,
  input: AgentRunInput,
  signal: AbortSignal,
): AsyncGenerator<NormalizedAgentEvent> {
  harness.runs.push(input)
  harness.activeRunIds.add(input.runId)
  harness.peakConcurrency = Math.max(harness.peakConcurrency, harness.activeRunIds.size)
  try {
    const directive =
      input.runPurpose === 'incremental_triage'
        ? (harness.onTriage?.(input) ?? { answer: '{"action":"wait","summary":"Continue checks"}' })
        : harness.handler?.(input)
    if (directive?.onRun) {
      await directive.onRun(input)
    }

    const nativeSessionId = input.nativeSessionId ?? randomUUID()
    input.host?.lifecycle?.recordExecutor?.(executorId)
    input.host?.lifecycle?.recordDispatch?.('possibly_sent', nativeSessionId, executorId)
    yield { agentId, type: 'session.started', nativeSessionId }
    input.host?.lifecycle?.recordDispatch?.('accepted', nativeSessionId, executorId)
    yield { agentId, type: 'turn.started', turnId: input.runId }
    await directive?.onStarted?.(input)

    if (directive?.hold) {
      await Promise.race([
        directive.hold,
        new Promise<void>((done) => {
          if (signal.aborted) done()
          else signal.addEventListener('abort', () => done(), { once: true })
        }),
      ])
    }
    if (directive?.triggerBreakerLoopAfterHold && !signal.aborted) {
      for (let i = 1; i <= 6 && !signal.aborted; i += 1) {
        yield {
          agentId,
          type: 'tool.started',
          turnId: input.runId,
          toolCallId: `${input.runId}:loop:${i}`,
          toolName: 'read_file',
          title: 'read_file',
          argSignature: 'a'.repeat(64),
        }
      }
    }
    if (signal.aborted) {
      if (directive?.afterAbort) {
        await directive.afterAbort()
        yield {
          agentId,
          type: 'run.usage.updated',
          turnId: input.runId,
          usage: { inputTokens: 31, outputTokens: 5 },
        }
      }
      const isAutoPause =
        typeof signal.reason === 'object' &&
        signal.reason !== null &&
        Reflect.get(signal.reason, 'reason') === 'timeout'
      // Simulate real native CLI confirming turn interruption and settled effects on Stop/auto-pause.
      yield { agentId, type: 'turn.completed', turnId: input.runId, outcome: 'interrupted' }
      input.host?.effects?.reportNativeEffects?.({
        runId: input.runId,
        generation: input.nativeGeneration!,
        state: 'settled',
      })
      throw Object.assign(
        new Error(isAutoPause ? 'Paused automatically by Loop Breaker.' : 'Stopped by the user.'),
        { kind: isAutoPause ? 'timeout' : 'user_stopped' },
      )
    }

    if (directive?.delegates?.length) {
      const enqueue = input.host?.workflow?.enqueueDelegation
      const results = await Promise.all(
        directive.delegates.map((call) =>
          enqueue
            ? Promise.resolve(
                enqueue({
                  nativeCallId: call.nativeCallId ?? randomUUID(),
                  roleSlug: call.roleSlug,
                  goal: call.goal,
                  doneCriteria: call.doneCriteria,
                  ...(call.deliveryMode ? { deliveryMode: call.deliveryMode } : {}),
                }),
              ).then((res) => ({ ok: res.ok }))
            : Promise.resolve({ ok: false }),
        ),
      )
      harness.delegationResults.push(...results)
      directive.onDelegated?.(input.runId)
    }

    const answer = directive?.answer ?? `${input.roleSlug ?? agentId} completed.`
    if (!directive?.omitResponse)
      for (const text of directive?.segments ?? [answer])
        yield {
          agentId,
          type: 'text.completed',
          turnId: input.runId,
          outputId: input.runId,
          text,
        }
    yield { agentId, type: 'turn.completed', turnId: input.runId, outcome: 'completed' }
    input.host?.effects?.reportNativeEffects?.({
      runId: input.runId,
      generation: input.nativeGeneration!,
      state: 'settled',
    })
  } finally {
    harness.activeRunIds.delete(input.runId)
  }
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  harness.runs.length = 0
  harness.handler = undefined
  harness.onTriage = undefined
  harness.delegationResults.length = 0
  harness.activeRunIds.clear()
  harness.peakConcurrency = 0
  harness.loopBreakerDiagnostics.length = 0
  harness.fanoutEvents.length = 0
  await Promise.all(cleanups.splice(0).map((fn) => fn()))
})

function makeRole(overrides: Partial<SessionRoleInput> & { slug: string }): SessionRoleInput {
  return {
    id: overrides.id ?? randomUUID(),
    slug: overrides.slug,
    isBuiltin: false,
    displayName: overrides.displayName ?? `Role ${overrides.slug}`,
    specialty: overrides.specialty ?? `Specialist ${overrides.slug}`,
    capability: overrides.capability ?? 'read_only',
    agentId: overrides.agentId ?? 'claude',
    model: overrides.model ?? null,
    effort: overrides.effort ?? null,
    speed: overrides.speed ?? 'native',
    instructions: overrides.instructions ?? `Act as @${overrides.slug}.`,
    position: overrides.position ?? 1,
  }
}

async function createFanoutFixture(options?: {
  leadAgent?: RuntimeAgentId
  advisorAgent?: RuntimeAgentId
  extraRoles?: SessionRoleInput[]
  gitRepo?: boolean
  leadPermissionMode?: 'ask' | 'auto' | 'full' | 'native'
}) {
  const leadAgent = options?.leadAgent ?? 'claude'
  const advisorAgent = options?.advisorAgent ?? 'codex'
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'pact-fanout-')))
  if (options?.gitRepo) {
    execFileSync('git', ['init', '-q'], { cwd: directory })
    await writeFile(join(directory, 'README.md'), 'hello\n', 'utf8')
    execFileSync('git', ['add', 'README.md'], { cwd: directory })
  }
  const db = await PactDatabase.open({
    filePath: ':memory:',
    migrationsFolder: resolve(import.meta.dirname, '../../../../../packages/persistence/drizzle'),
  })
  const projectId = randomUUID()
  const sessionId = randomUUID()
  const createdAt = new Date().toISOString()
  db.projectCatalogRepository.add({
    id: projectId,
    name: 'Fanout Test',
    directoryPath: directory,
    kind: options?.gitRepo ? 'git' : 'directory',
    createdAt,
  })
  db.sessionRepository.create(
    { id: sessionId, projectId, title: 'Fanout Session', createdAt },
    {
      lead: {
        agentId: leadAgent,
        model: null,
        effort: null,
        ...(options?.leadPermissionMode ? { permissionMode: options.leadPermissionMode } : {}),
      },
      roles: [defaultBuiltInAdvisorRole(advisorAgent), ...(options?.extraRoles ?? [])],
    },
    null,
    undefined,
    undefined,
    options?.leadPermissionMode === 'full' ? { confirmedFullAccess: true } : undefined,
  )

  const preparation = new RuntimePreparation(db.runtimePreparationRepository)
  vi.spyOn(preparation, 'prepareEnvironment').mockResolvedValue(undefined)
  vi.spyOn(preparation, 'findRecoveryExecutable').mockResolvedValue(process.execPath)
  const readiness = vi.spyOn(preparation, 'inspectReadiness').mockResolvedValue({
    ok: true as const,
    value: {
      firstUse: false,
      agents: (['claude', 'codex', 'agy'] as const).map((agentId) => ({
        agentId,
        executablePath: process.execPath,
        state: 'ready' as const,
        checkedAt: createdAt,
      })),
    },
  })

  const flow = new Conversation(
    db.conversationRepository,
    db.sessionRepository,
    db.projectCatalogRepository,
    preparation,
    new ProjectFileReader(db.sessionRepository, db.projectCatalogRepository, runDirectoryWorker),
  )

  cleanups.push(async () => {
    const core: ConversationRuntimeCore = Reflect.get(flow, 'core')
    try {
      if (!core.baseShutdownDone) await flow.dispose()
    } finally {
      db.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  const makeSendInput = (
    content: string,
    targetSessionId: string = sessionId,
    independentReview?: true,
  ): ConversationSendInput => {
    const page = db.conversationRepository.readPage({ scope: 'drafts', sessionId: targetSessionId })
    if (page.scope !== 'drafts') throw new Error('Missing drafts page')
    return {
      sessionId: targetSessionId,
      clientMessageId: randomUUID(),
      content,
      commentIds: [],
      expectedCommentsRevision: page.commentsRevision,
      ...(independentReview ? { independentReview } : {}),
    }
  }

  const waitForIdle = async (targetSessionId: string = sessionId) => {
    await vi.waitFor(
      () => {
        expect(flow.diagnostics().activeExecutions).toBe(0)
        expect(db.conversationRepository.hasPendingDelegationForSession(targetSessionId)).toBe(
          false,
        )
        const runs = db.conversationRepository.read(targetSessionId).runs
        expect(runs.every((r) => !['starting', 'running', 'recovering'].includes(r.status))).toBe(
          true,
        )
      },
      { timeout: 10_000, interval: 10 },
    )
  }

  return {
    db,
    flow,
    preparation,
    readiness,
    directory,
    projectId,
    sessionId,
    makeSendInput,
    waitForIdle,
  }
}

// A six-worker Session no longer exhausts the global background budget.
async function holdTwoBackgroundWorkers(f: Awaited<ReturnType<typeof createFanoutFixture>>) {
  const id = randomUUID()
  f.db.sessionRepository.create(
    { id, projectId: f.projectId, title: 'Background load', createdAt: new Date().toISOString() },
    {
      lead: { agentId: 'claude', model: null, effort: null },
      roles: [defaultBuiltInAdvisorRole('codex')],
    },
  )
  const original = harness.handler
  const hold = Promise.withResolvers<void>()
  let started = 0
  let launched = false
  harness.handler = (input) => {
    if (input.sessionId !== id) return original?.(input)
    if (input.roleId === LEAD_ROLE_ID) {
      if (launched) return { answer: 'Done' }
      launched = true
      return {
        delegates: [1, 2].map((i) => ({
          roleSlug: 'advisor',
          goal: `Hold ${i}`,
          doneCriteria: 'Report',
        })),
      }
    }
    return { hold: hold.promise, onStarted: () => started++, answer: 'Checked' }
  }
  cleanups.push(async () => {
    hold.resolve()
  })
  expect((await f.flow.send(f.makeSendInput('Start load', id))).ok).toBe(true)
  await vi.waitFor(() => expect(started).toBe(2), { timeout: 5000 })
  return () => hold.resolve()
}

describe('Incremental triage', () => {
  async function start(count = 3, action = 'wait', holdTriage = false) {
    const f = await createFanoutFixture()
    const repo = f.db.conversationRepository
    const holds = Array.from({ length: count }, () => Promise.withResolvers<void>())
    const release = Promise.withResolvers<void>()
    const interim = Promise.withResolvers<void>()
    let issued = false
    const workers: AgentRunInput[] = []
    const analyses: AgentRunInput[] = []
    const leads: AgentRunInput[] = []
    harness.onTriage = (input) => {
      analyses.push(input)
      const data = JSON.parse(input.promptEnvelope.message.content)
      return {
        answer: JSON.stringify({
          action,
          summary: 'Inspect conflict',
          ...(action !== 'wait' ? { evidenceIds: [data.summaries[0][0]] } : {}),
          ...(action === 'cancel_redundant' ? { targetIds: [workers[1]!.delegationId] } : {}),
        }),
        ...(holdTriage ? { hold: release.promise } : {}),
      }
    }
    harness.handler = (input) => {
      if (input.roleId !== LEAD_ROLE_ID) {
        const index = workers.push(input) - 1
        return { hold: holds[index]!.promise, answer: 'original report ' + index }
      }
      if (!issued) {
        issued = true
        return {
          delegates: holds.map((_, i) => ({
            roleSlug: 'advisor',
            goal: 'Review item ' + i,
            doneCriteria: 'Report',
          })),
        }
      }
      leads.push(input)
      return input.promptEnvelope.delegationResolutions
        ? { answer: 'Final' }
        : { answer: 'Interim', hold: interim.promise }
    }
    const end = () => {
      for (const h of holds) h.resolve()
      release.resolve()
      interim.resolve()
    }
    cleanups.push(async () => end())
    expect(await f.flow.send(f.makeSendInput('Inspect project'))).toMatchObject({ ok: true })
    await vi.waitFor(() => expect(workers.length).toBe(Math.min(6, count)), { timeout: 5000 })
    const batch = repo.listDelegationsForSession(f.sessionId)[0]!.fanoutBatchId!
    const current = () => repo.triage.snapshot(f.sessionId, batch)
    expect(current()?.current).toBe(true)
    return { ...f, repo, holds, release, interim, workers, analyses, leads, end, current, batch }
  }
  it('counts six readers and a draining analysis once, leaving the eighth slot for the Lead', async () => {
    const f = await start(7, 'wait', true)
    const core: ConversationRuntimeCore = Reflect.get(f.flow, 'core')
    try {
      f.holds[0]!.resolve()
      await vi.waitFor(() => expect(f.workers).toHaveLength(7), { timeout: 5000 })
      await vi.waitFor(() => expect(f.analyses).toHaveLength(1), { timeout: 4000 })
      expect(core.gate.operationCount()).toBe(7)
      expect(core.gate.availableSlots('background', f.sessionId)).toBe(0)
      expect(core.gate.availableSlots('foreground', f.sessionId)).toBe(1)
      await expect(core.skills.skillBindings(f.sessionId, 'agy')).rejects.toThrow(/busy/)
      expect((await f.flow.send(f.makeSendInput('Status'))).ok).toBe(true)
      await vi.waitFor(() => expect(f.leads).toHaveLength(1))
      expect(core.gate.operationCount()).toBeLessThanOrEqual(8)
      expect(f.repo.queueState(f.sessionId).input).toBeNull()
    } finally {
      f.end()
    }
    await f.waitForIdle()
  }, 15000)
  it('retains paged task observations, rejects changed versions and never reads reopened results', async () => {
    const f = await start(2)
    const core: ConversationRuntimeCore = Reflect.get(f.flow, 'core')
    try {
      f.holds[0]!.resolve()
      const taskId = f.workers[0]!.delegationId!
      await vi.waitFor(() => expect(f.repo.getRoleDelegation(taskId)?.status).toBe('completed'), {
        timeout: 3500,
      })
      expect((await f.flow.send(f.makeSendInput('Status'))).ok).toBe(true)
      await vi.waitFor(() => expect(f.leads.length).toBe(1))
      const lead = f.leads[0]!,
        port = lead.host!.taskControl!
      const ids = Array.from({ length: 38 }, () => randomUUID())
      for (const [i, id] of ids.entries()) {
        f.db.drizzle
          .run(sql`INSERT INTO role_delegations(id,session_id,root_user_message_id,parent_run_id,native_call_id,turn_sequence_ordinal,target_role_id,target_role_slug,target_role_display_name,target_role_revision,target_agent_id,capability,role_persistence,turn_write_access,context_mode,goal,done_criteria,status,created_at,updated_at)
       SELECT ${id},session_id,root_user_message_id,parent_run_id,${id},${i + 3},target_role_id,target_role_slug,target_role_display_name,target_role_revision,target_agent_id,capability,role_persistence,turn_write_access,context_mode,goal,done_criteria,'awaiting_approval','2025-01-01T00:00:00.000Z',updated_at FROM role_delegations WHERE id=${taskId}`)
      }
      const first = port.listActiveTasks({})
      expect(first.tasks).toHaveLength(32)
      expect(first.hasMore).toBe(true)
      expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(48 * 1024)
      const second = port.listActiveTasks({ cursor: first.nextCursor })
      expect(second.hasMore).toBe(false)
      expect(new Set([...first.tasks, ...second.tasks].map((t) => t.taskId)).size).toBe(39)
      for (const item of [first.tasks[0]!, second.tasks[0]!]) {
        const args = { taskId: item.taskId, reason: 'Redundant' },
          call = { nativeCallId: randomUUID() }
        const receipt = port.cancelTask(args, call)
        expect(receipt.status).toBe('cancelled')
        expect(port.cancelTask(args, call)).toEqual(receipt)
      }
      const changed = first.tasks[1]!
      f.db.drizzle.run(
        sql`UPDATE role_delegations SET status='approved' WHERE id=${changed.taskId}`,
      )
      expect(
        port.cancelTask({ taskId: changed.taskId, reason: 'stale' }, { nativeCallId: 'stale' })
          .status,
      ).toBe('not_found_or_forbidden')
      const inspect = core.freshness.inspect.bind(core.freshness)
      const spy = vi.spyOn(core.freshness, 'inspect').mockImplementationOnce(async (...args) => {
        const value = await inspect(...args)
        f.db.drizzle.run(
          sql`UPDATE role_delegations SET status='awaiting_approval',decline_code='specialist_tail_unavailable',clarification_json='{"status":"pending_user"}' WHERE id=${taskId}`,
        )
        return value
      })
      expect(await port.readTaskResult({ taskId })).toEqual({
        ok: false,
        code: 'stale_result',
      })
      expect(f.repo.tasks.hasParkedQuestion(f.sessionId)).toBe(true)
      for (const status of ['awaiting_approval', 'approved', 'running']) {
        f.db.drizzle.run(sql`UPDATE role_delegations SET status=${status} WHERE id=${taskId}`)
        // oxlint-disable-next-line no-await-in-loop -- Test each transition before changing the same row.
        const result = await port.readTaskResult({ taskId })
        expect(result).toEqual({ ok: false, code: 'not_ready', status: 'not_ready' })
      }
      expect(spy).toHaveBeenCalledOnce()
      spy.mockRestore()
      f.db.drizzle.run(
        sql`DELETE FROM role_delegations WHERE session_id=${f.sessionId} AND turn_sequence_ordinal>=3`,
      )
      f.db.drizzle.run(
        sql`UPDATE role_delegations SET status='completed',decline_code=NULL,clarification_json=NULL WHERE id=${taskId}`,
      )
    } finally {
      f.end()
    }
  }, 10000)
  it('overwrites cumulative text.completed snapshots (including strict JSON fence) and returns a surrogate-safe full report excerpt', async () => {
    const f = await start(2)
    try {
      harness.onTriage = (input) => {
        f.analyses.push(input)
        return {
          segments: [
            '{"action":"wait","summary":"Draft snapshot"}',
            '```json\n{"action":"wait","summary":"Final fenced snapshot"}\n```',
          ],
        }
      }
      f.holds[0]!.resolve()
      await vi.waitFor(() => expect(f.current()?.attempts[0]?.phase).toBe('waiting'), {
        timeout: 3000,
      })
      const taskId = f.workers[0]!.delegationId!
      const prefix = 'A'.repeat(4090) + '👍'
      const report = `${prefix}${'🚀'.repeat(60)}\n\nFinal conclusion: verified ✅`
      const conclusionOffset = `${prefix}${'🚀'.repeat(60)}\n\n`.length
      f.db.drizzle.run(
        sql`UPDATE conversation_messages SET content=${report}, final_segment_offset=${conclusionOffset} WHERE run_id=${f.workers[0]!.runId} AND role='assistant'`,
      )
      expect((await f.flow.send(f.makeSendInput('Read it'))).ok).toBe(true)
      await vi.waitFor(() => expect(f.leads.length).toBe(1))
      const taskControl = f.leads[0]!.host!.taskControl!

      // list_task_results discovers the settled task without polluting cancel_task or consuming delivery.
      const listed = taskControl.listTaskResults({})
      expect(listed.ok).toBe(true)
      expect(listed.results.some((item) => item.taskId === taskId)).toBe(true)
      const revision = listed.results.find((item) => item.taskId === taskId)!.resultRevision

      // offset > 0 without resultRevision is rejected as invalid_input.
      expect(await taskControl.readTaskResult({ taskId, offset: 10 })).toEqual({
        ok: false,
        code: 'invalid_input',
      })
      // Stale resultRevision is rejected cleanly as stale_result.
      expect(
        await taskControl.readTaskResult({ taskId, resultRevision: revision + 1, offset: 0 }),
      ).toEqual({
        ok: false,
        code: 'stale_result',
      })

      // Page 1 + Page 2 of full report reconstruct exact UTF-16 text with surrogate safety.
      const page1 = await taskControl.readTaskResult({ taskId, resultRevision: revision })
      if (!page1.ok) throw Error(page1.code)
      expect(page1.section).toBe('full')
      expect(page1.offset).toBe(0)
      expect(page1.excerpt).toBe(`${prefix}🚀🚀`)
      expect(page1.truncated).toBe(true)
      expect(page1.nextOffset).toBe(page1.excerpt.length)
      expect(Buffer.byteLength(JSON.stringify(page1), 'utf8')).toBeLessThanOrEqual(17_408)

      const page2 = await taskControl.readTaskResult({
        taskId,
        resultRevision: revision,
        section: 'full',
        offset: page1.nextOffset!,
      })
      if (!page2.ok) throw Error(page2.code)
      expect(`${page1.excerpt}${page2.excerpt}`).toBe(report)
      expect(page2.nextOffset).toBeNull()
      expect(page2.truncated).toBe(false)

      // section: 'conclusion' returns the final conclusion segment directly.
      const conclusion = await taskControl.readTaskResult({
        taskId,
        resultRevision: revision,
        section: 'conclusion',
      })
      if (!conclusion.ok) throw Error(conclusion.code)
      expect(conclusion.excerpt).toBe('Final conclusion: verified ✅')
      expect(conclusion.nextOffset).toBeNull()

      // Full 12 KiB freshness + escaped quotes/emoji still obeys total 17,408 B JSON budget.
      const core: unknown = Reflect.get(f.flow, 'core')
      if (!(core instanceof ConversationRuntimeCore)) throw Error('Expected runtime')
      const escapedReport = '"😀\\'.repeat(1200)
      f.db.drizzle.run(
        sql`UPDATE conversation_messages SET content=${escapedReport} WHERE run_id=${f.workers[0]!.runId} AND role='assistant'`,
      )
      const realInspect = core.freshness.inspect.bind(core.freshness)
      const bigFreshness = vi
        .spyOn(core.freshness, 'inspect')
        .mockImplementationOnce(async (...args) => {
          const base = await realInspect(...args)
          return {
            ...base,
            data: {
              ...base.data,
              paths: Array.from({ length: 16 }, (_, idx) => ({
                path: `packages/deep/module-${idx}/${'segment-'.repeat(20)}file.ts`,
                source: 'writer' as const,
              })),
              diff: 'x'.repeat(8000),
            },
          }
        })
      const budgeted = await taskControl.readTaskResult({ taskId, resultRevision: revision })
      bigFreshness.mockRestore()
      if (!budgeted.ok) throw Error(budgeted.code)
      expect(Buffer.byteLength(JSON.stringify(budgeted), 'utf8')).toBeLessThanOrEqual(17_408)
      expect(budgeted.truncated).toBe(true)
      expect(budgeted.nextOffset).toBe(budgeted.excerpt.length)
      expect(budgeted.excerpt.length).toBeGreaterThan(0)

      // Zero write side effects to delivery state across all read/list calls.
      expect(f.repo.getResultDelivery(taskId)?.leadDeliveryState).toBe('pending')
      f.end()
      await f.waitForIdle()
    } finally {
      f.end()
    }
  })

  it('does not self-excite an infinite rescan loop when prepareSession persistently fails during incremental triage (M4 16)', async () => {
    const f = await start(2)
    const core: unknown = Reflect.get(f.flow, 'core')
    if (!(core instanceof ConversationRuntimeCore)) throw Error('Expected runtime')
    const prepareSpy = vi.spyOn(core, 'prepareSession').mockResolvedValue({
      ok: false,
      error: { code: 'INTERNAL', message: 'Offline for triage prepare test' },
    })
    try {
      f.holds[0]!.resolve()
      await vi.waitFor(() => expect(prepareSpy).toHaveBeenCalledTimes(1), { timeout: 3000 })
      // Wait past any immediate continuation tick; persistent failure must stay bounded (no spin loop).
      await new Promise((done) => setTimeout(done, 600))
      expect(prepareSpy.mock.calls.length).toBeLessThanOrEqual(2)
      expect(f.analyses).toHaveLength(0)
    } finally {
      prepareSpy.mockRestore()
      f.end()
      await f.waitForIdle()
    }
  })
  async function holdDrain() {
    const f = await start(2)
    const core: unknown = Reflect.get(f.flow, 'core')
    if (!(core instanceof ConversationRuntimeCore)) throw Error('Expected runtime')
    const abort = Promise.withResolvers<void>(),
      drain = Promise.withResolvers<void>()
    harness.onTriage = (input) => {
      f.analyses.push(input)
      return {
        hold: f.release.promise,
        afterAbort: () => {
          abort.resolve()
          return drain.promise
        },
      }
    }
    const timers = vi.spyOn(globalThis, 'setTimeout')
    try {
      f.holds[0]!.resolve()
      await vi.waitFor(() => expect(f.analyses.length).toBe(1), { timeout: 4000 })
      const deadline = timers.mock.calls.findLast(([, ms]) => ms === 30000)?.[0]
      return { ...f, abort, drain, core, deadline }
    } finally {
      timers.mockRestore()
    }
  }
  it('bounds a wedged analytical shutdown without claiming a successful physical flush', async () => {
    const f = await holdDrain()
    try {
      const slot = [...f.core.adapters.values()].find((a) => f.core.triage.owns(a.adapter))!
      const close = vi.spyOn(slot.adapter, 'dispose').mockImplementation(() => f.drain.promise)
      const started = Date.now()
      await expect(f.flow.dispose({ flushDeadlineAt: started + 350 })).rejects.toThrow(
        /cleanup|shutdown/,
      )
      expect(Date.now() - started).toBeLessThan(1800)
      expect(close).toHaveBeenCalledOnce()
      expect(f.core.triage.hasActive()).toBe(true)
    } finally {
      f.drain.resolve()
      f.end()
      await f.core.triage.awaitSettled()
    }
  }, 4000)
  it('keeps a draining analysis private while protecting shutdown and the checkout', async () => {
    const f = await holdDrain()
    try {
      f.holds[1]!.resolve()
      await f.abort.promise
      await f.waitForIdle()
      expect(f.core.activeExecutions.size).toBe(0)
      await f.flow.initializeNativePresence()
      expect(f.flow.getNativePresence()).toMatchObject({ ok: true, value: { running: [] } })
      expect(f.flow.hasActiveSessionWork(f.sessionId)).toBe(true)
      const drainingTriageSlot = [...f.core.adapters.values()].find((a) =>
        f.core.triage.owns(a.adapter),
      )
      expect(drainingTriageSlot).toBeDefined()
      const prevHasActiveBgDesc = Object.getOwnPropertyDescriptor(
        drainingTriageSlot!.adapter,
        'hasActiveBackgroundWork',
      )
      drainingTriageSlot!.adapter.hasActiveBackgroundWork = () => true
      try {
        expect(f.core.gate.forkBlocked(f.sessionId)).toBe(false)
        expect(f.core.gate.nativeOwnerBlock(f.sessionId)).toBeNull()
      } finally {
        if (prevHasActiveBgDesc) {
          Object.defineProperty(
            drainingTriageSlot!.adapter,
            'hasActiveBackgroundWork',
            prevHasActiveBgDesc,
          )
        } else {
          delete drainingTriageSlot!.adapter.hasActiveBackgroundWork
        }
      }
      expect(f.core.gate.projectHasNativeWork(f.projectId)).toBe(true)
      expect(f.flow.hasActiveWorkInWorkspaceRoot(f.projectId, f.directory)).toBe(true)
      expect(f.core.archiveAndQuit.liveNativeRows().running.map((r) => r.sessionId)).not.toContain(
        f.sessionId,
      )
      const quit = { operationId: randomUUID() }
      expect(f.flow.prepareNativeQuit(quit)).toMatchObject({ ok: true, value: { activeCount: 1 } })
      f.flow.cancelNativeQuit(quit)
      f.drain.resolve()
      await f.core.triage.awaitSettled()
      expect(f.flow.hasActiveSessionWork(f.sessionId)).toBe(false)
    } finally {
      f.drain.resolve()
      f.end()
    }
  })
  it.each(['provider', 'claim'])(
    'rolls back a refused %s escalation without scheduling itself',
    async (kind) => {
      const f = await start(2, 'escalate_to_lead', true)
      const core: ConversationRuntimeCore = Reflect.get(f.flow, 'core')
      try {
        f.holds[0]!.resolve()
        await vi.waitFor(() => expect(f.analyses).toHaveLength(1), { timeout: 4000 })
        const wait = vi.spyOn(f.repo.writes, 'hasWaitingWriter').mockReturnValue(true)
        const wake = vi.spyOn(core.writes, 'wake')
        const reserve = vi.spyOn(core, 'tryReserveAdapterSlot')
        const claim = vi.spyOn(f.repo.triage, 'escalate')
        if (kind === 'provider') reserve.mockReturnValue(undefined)
        else claim.mockReturnValue(undefined)
        f.release.resolve()
        await vi.waitFor(() => expect(reserve).toHaveBeenCalled(), { timeout: 3000 })
        const n = reserve.mock.calls.length
        await new Promise((done) => setTimeout(done, 65))
        expect(reserve).toHaveBeenCalledTimes(n)
        expect(wake).not.toHaveBeenCalled()
        expect(f.repo.writes.owners()).toHaveLength(0)
        expect(f.current()?.attempts[0]?.leadRunId).toBeNull()
        reserve.mockRestore()
        claim.mockRestore()
        wait.mockRestore()
        core.writes.wake()
        await vi.waitFor(() => expect(f.leads).toHaveLength(1), { timeout: 3000 })
      } finally {
        f.end()
      }
    },
    10000,
  )
  it('leaves escalation pending without adapter churn at the recorder cap', async () => {
    const f = await start(2, 'escalate_to_lead', true)
    const core: ConversationRuntimeCore = Reflect.get(f.flow, 'core')
    const tokens: string[] = []
    try {
      f.holds[0]!.resolve()
      await vi.waitFor(() => expect(f.analyses).toHaveLength(1), { timeout: 4000 })
      for (let i = 0; i < 5; i++) {
        const claim = f.repo.writes.acquire(
          {
            sessionId: randomUUID(),
            checkoutId: String(i),
            canonicalRoot: '/test-recorder-' + i,
            recording: true,
            gitCommonDir: null,
          },
          () => false,
          5,
          () => false,
        )
        if (claim.kind !== 'acquired') throw Error('No recorder')
        tokens.push(claim.token)
      }
      const loc = core.writes.location(f.sessionId)!
      const location = vi.spyOn(core.writes, 'location').mockReturnValue({ ...loc, git: true })
      const reserve = vi.spyOn(core, 'tryReserveAdapterSlot')
      const checkout = vi.spyOn(core.writes, 'reserve')
      f.release.resolve()
      await vi.waitFor(() => expect(checkout).toHaveBeenCalled(), { timeout: 3000 })
      await new Promise((done) => setTimeout(done, 70))
      expect(reserve).not.toHaveBeenCalled()
      expect(checkout.mock.calls.length).toBeLessThan(4)
      expect(f.current()?.attempts[0]?.leadRunId).toBeNull()
      location.mockRestore()
      f.repo.writes.abandonPreparation(tokens.pop()!)
      core.writes.wake()
      await vi.waitFor(() => expect(f.leads.length).toBe(1), { timeout: 3000 })
    } finally {
      f.end()
      for (const token of tokens) f.repo.writes.abandonPreparation(token)
    }
  }, 10000)
  it('tracks and aborts escalation handoff preparation when the last reader finishes', async () => {
    const f = await start(2, 'escalate_to_lead', true)
    const core: unknown = Reflect.get(f.flow, 'core')
    if (!(core instanceof ConversationRuntimeCore)) throw Error('Expected runtime')
    const preparing = Promise.withResolvers<AbortSignal>(),
      drain = Promise.withResolvers<void>()
    const handoff = vi
      .spyOn(core, 'collectHandoff')
      .mockImplementationOnce(async (_sid, _agent, signal) => {
        preparing.resolve(signal)
        await drain.promise
        throw Error('Handoff cancelled')
      })
    try {
      f.holds[0]!.resolve()
      await vi.waitFor(() => expect(f.analyses).toHaveLength(1), { timeout: 3000 })
      f.release.resolve()
      const signal = await preparing.promise
      expect(core.triage.hasActive(f.sessionId)).toBe(true)
      f.holds[1]!.resolve()
      await vi.waitFor(() => expect(signal.aborted).toBe(true), { timeout: 3000 })
      expect(core.triage.hasActive(f.sessionId)).toBe(true)
      drain.resolve()
      await core.triage.awaitSettled(f.sessionId)
      await f.waitForIdle()
      expect(f.leads.map((l) => l.runPurpose)).toEqual(['delegation_synthesis'])
    } finally {
      handoff.mockRestore()
      drain.resolve()
      f.end()
    }
  })
  it('holds analytical capacity and native ownership until the cold adapter physically drains', async () => {
    const f = await start(2, 'wait', true)
    const core: ConversationRuntimeCore = Reflect.get(f.flow, 'core')
    const exited = Promise.withResolvers<void>()
    try {
      f.holds[0]!.resolve()
      await vi.waitFor(() => expect(f.analyses.length).toBe(1), { timeout: 3000 })
      const slot = [...core.adapters.values()].find((v) => core.triage.owns(v.adapter))!
      const dispose = vi.spyOn(slot.adapter, 'dispose').mockRejectedValueOnce(Error('Exit delayed'))
      slot.adapter.whenPhysicallyReleased = () => exited.promise
      f.release.resolve()
      await vi.waitFor(() => expect(dispose).toHaveBeenCalledOnce())
      expect(core.triage.hasActive(f.sessionId)).toBe(true)
      expect(f.current()?.attempts[0]?.phase).toBe('analyzing')
      expect(core.gate.backgroundOperationCount()).toBeGreaterThanOrEqual(2)
      exited.resolve()
      await core.triage.awaitSettled()
      expect(f.current()?.attempts[0]?.phase).toBe('waiting')
      expect([...core.adapters.values()]).not.toContain(slot)
    } finally {
      exited.resolve()
      f.end()
    }
    await f.waitForIdle()
  })
  it('accounts the timeout once after late usage and physical teardown', async () => {
    const f = await holdDrain()
    const finish = vi.spyOn(f.repo.triage, 'finish')
    try {
      if (typeof f.deadline !== 'function') throw Error('Missing triage deadline')
      f.deadline()
      await f.abort.promise
      expect(finish).not.toHaveBeenCalled()
      expect(f.core.triage.hasActive(f.sessionId)).toBe(true)
      f.drain.resolve()
      await f.core.triage.awaitSettled(f.sessionId)
      expect(finish).toHaveBeenCalledTimes(1)
      expect(f.repo.findRun(f.analyses[0]!.runId)).toMatchObject({
        status: 'failed',
        usage: { inputTokens: 31, outputTokens: 5 },
      })
      expect(f.current()?.attempts[0]?.phase).toBe('failed')
      f.end()
      await f.waitForIdle()
    } finally {
      finish.mockRestore()
      f.drain.resolve()
      f.end()
    }
  })
  it.each(['close', 'archive', 'delete'] as const)(
    'keeps the physical owner until %s drains triage',
    async (operation) => {
      const f = await holdDrain()
      const { sessionId, core, flow } = f
      const scope = { kind: 'session' as const, sessionId }
      const operationId = randomUUID()
      const actions = {
        close: async () => {
          await flow.dispose()
          return { ok: true }
        },
        archive: async () => {
          const preview = flow.prepareWorkspaceArchive({ scope, operationId })
          if (!preview.ok || preview.value.blockedReason) throw Error(JSON.stringify(preview))
          return flow.archiveWorkspace(
            scope,
            operationId,
            (id) => {
              f.db.sessionRepository.archive(sessionId, id)
              return { ok: true as const, value: sessionId }
            },
            () => ({ ok: true as const, value: sessionId }),
          )
        },
        delete: async () => {
          const preview = await flow.prepareDeleteSession({ sessionId, operationId })
          if (!preview.ok || preview.value.blockedReason) throw Error(JSON.stringify(preview))
          return flow.confirmDeleteSession({ sessionId, operationId })
        },
      }
      try {
        expect(core.triage.activeSessions()).toEqual([sessionId])
        expect(core.gate.forkBlocked(sessionId)).toBe(true)
        expect(core.gate.projectHasNativeWork(f.projectId)).toBe(true)
        expect(flow.hasActiveWorkInWorkspaceRoot(f.projectId, f.directory)).toBe(true)
        expect(flow.canPresentUpdateNotice()).toBe(false)
        expect(core.archiveAndQuit.liveNativeRows().running.map((r) => r.sessionId)).toContain(
          sessionId,
        )
        const quit = { operationId: randomUUID() }
        expect(flow.prepareNativeQuit(quit)).toMatchObject({
          ok: true,
          value: { state: 'confirmation_required', activeCount: 1 },
        })
        flow.cancelNativeQuit(quit)
        let done = false
        const pending = actions[operation]().finally(() => {
          done = true
        })
        await Promise.race([
          f.abort.promise,
          pending.then((result) => {
            throw Error(JSON.stringify(result))
          }),
        ])
        expect(done).toBe(false)
        expect(core.triage.hasActive()).toBe(true)
        expect([...core.adapters.values()].some((a) => core.triage.owns(a.adapter))).toBe(true)
        f.drain.resolve()
        expect(await pending).toMatchObject({ ok: true })
        expect(core.triage.hasActive()).toBe(false)
      } finally {
        f.drain.resolve()
        f.end()
      }
    },
  )

  it('keeps silent analysis isolated, advances only observed revisions, and delivers every raw report', async () => {
    const f = await start(3, 'wait', true)
    try {
      f.holds[0]!.resolve()
      await vi.waitFor(() => expect(f.analyses.length).toBe(1), { timeout: 3000 })
      const a = f.analyses[0]!
      expect(a).toMatchObject({
        strictFrozenReadOnly: true,
        rolePersistence: 'ephemeral_cold',
        persistNativeThread: false,
        backgroundOperation: true,
      })
      expect(a.host).toBeUndefined()
      expect(Buffer.byteLength(a.promptEnvelope.message.content)).toBeLessThanOrEqual(16384)
      f.holds[1]!.resolve()
      await vi.waitFor(() => expect(f.current()?.deliveries).toHaveLength(2))
      f.release.resolve()
      await vi.waitFor(() => expect(f.repo.findRun(a.runId)?.status).toBe('completed'))
      expect(f.repo.findRun(a.runId)?.runPurpose).toBe('incremental_triage')
      expect(f.repo.read(f.sessionId).runs.map((r) => r.id)).not.toContain(a.runId)
      expect(
        f.repo.read(f.sessionId).messages.some((m) => m.content.includes('Inspect conflict')),
      ).toBe(false)
      expect(
        f
          .current()
          ?.deliveries.map((d) => d.triagedRevision)
          .toSorted(),
      ).toEqual([0, 1])
      expect(f.current()?.deliveries.every((d) => d.leadDeliveryState === 'pending')).toBe(true)
      f.end()
      await f.waitForIdle()
      expect(f.leads).toHaveLength(1)
      expect(f.leads[0]?.promptEnvelope.triageNotes?.[0]?.summary).toBe('Inspect conflict')
      expect(
        f.leads[0]?.promptEnvelope.delegationResolutions?.map((r) => r.summary).toSorted(),
      ).toEqual(['original report 0', 'original report 1', 'original report 2'])
    } finally {
      f.end()
    }
  })
  it('admits only two analyses across three Sessions and rechecks the third on slot release', async () => {
    const f = await createFanoutFixture()
    const ids = [f.sessionId, randomUUID(), randomUUID()]
    const repo = f.db.conversationRepository
    const active = new Set<string>()
    const done = Promise.withResolvers<void>()
    const first = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const workers = new Map<string, number>()
    const analyses: string[] = []
    harness.handler = (input) => {
      if (input.roleId !== LEAD_ROLE_ID) {
        const ordinal = workers.get(input.sessionId) ?? 0
        workers.set(input.sessionId, ordinal + 1)
        return { hold: ordinal ? done.promise : first.promise, answer: 'Report' }
      }
      if (active.has(input.sessionId)) return { answer: 'Final' }
      active.add(input.sessionId)
      return {
        delegates: [1, 2].map((i) => ({
          roleSlug: 'advisor',
          goal: 'Check ' + i,
          doneCriteria: 'Report',
        })),
      }
    }
    harness.onTriage = (input) => {
      analyses.push(input.sessionId)
      return { hold: release.promise, answer: '{"action":"wait","summary":"Continue"}' }
    }
    try {
      for (const id of ids) {
        if (id !== f.sessionId)
          f.db.sessionRepository.create(
            { id, projectId: f.projectId, title: 'Other', createdAt: new Date().toISOString() },
            {
              lead: { agentId: 'claude', model: null, effort: null },
              roles: [defaultBuiltInAdvisorRole('codex')],
            },
          )
        // oxlint-disable-next-line no-await-in-loop -- Stage each pair before releasing its first result.
        const sent = await f.flow.send(f.makeSendInput('Check reports', id))
        expect(sent.ok).toBe(true)
        // oxlint-disable-next-line no-await-in-loop -- The barrier rules out foreground admission races.
        await vi.waitFor(() => expect(workers.get(id)).toBe(2), { timeout: 5000 })
      }
      first.resolve()
      await vi.waitFor(() => expect(analyses).toHaveLength(2), { timeout: 4000 })
      expect(new Set(analyses).size).toBe(2)
      expect(
        ids.flatMap((id) =>
          repo
            .listDelegationsForSession(id)
            .slice(0, 1)
            .flatMap((r) => repo.triage.snapshot(id, r.fanoutBatchId!)?.attempts ?? []),
        ),
      ).toHaveLength(2)
      release.resolve()
      await vi.waitFor(() => expect(new Set(analyses).size).toBe(3), { timeout: 4000 })
      done.resolve()
      await Promise.all(ids.map((id) => f.waitForIdle(id)))
    } finally {
      first.resolve()
      release.resolve()
      done.resolve()
    }
  })
  it('skips the coalescing delay and all analysis for simultaneous settlement', async () => {
    const f = await start()
    f.end()
    await f.waitForIdle()
    expect(f.analyses).toHaveLength(0)
    expect(f.leads).toHaveLength(1)
  })
  type Running = Awaited<ReturnType<typeof start>>
  const revoke = {
    last: (f: Running) => f.holds[1]!.resolve(),
    stop: (f: Running) => {
      expect(f.flow.stop({ sessionId: f.sessionId }).ok).toBe(true)
    },
    user: async (f: Running) => {
      expect((await f.flow.send(f.makeSendInput('Change scope'))).ok).toBe(true)
      await vi.waitFor(() => expect(f.leads).toHaveLength(1))
      const taskId = f.workers[0]!.delegationId!
      const read = f.leads[0]!.host!.taskControl!
      expect(await read.readTaskResult({ taskId })).toMatchObject({
        ok: true,
        excerpt: 'original report 0',
        freshness: { provenance: 'untrusted_workspace' },
      })
      expect(f.repo.getResultDelivery(taskId)?.leadDeliveryState).toBe('pending')
      expect(await read.readTaskResult({ taskId: randomUUID() })).toMatchObject({
        ok: false,
        code: 'not_found_or_forbidden',
      })
      f.release.resolve()
    },
  }
  it.each(['last', 'stop', 'user'] as const)('revokes a late escalation on %s', async (reason) => {
    const f = await start(2, 'escalate_to_lead', true)
    try {
      f.holds[0]!.resolve()
      await vi.waitFor(() => expect(f.analyses.length).toBe(1), { timeout: 3000 })
      await revoke[reason](f)
      await vi.waitFor(
        () => expect(f.repo.findRun(f.analyses[0]!.runId)?.status).toBe('interrupted'),
        { timeout: 3000 },
      )
      f.end()
      await f.waitForIdle()
      expect(f.leads.filter((l) => l.promptEnvelope.delegationResolutions)).toHaveLength(1)
      expect(f.leads).toHaveLength(reason === 'user' ? 2 : 1)
    } finally {
      f.end()
    }
  })
  it('merges a persisted escalation into the final synthesis when Lead admission is busy', async () => {
    const f = await start(2, 'escalate_to_lead', true)
    const gate = vi
      .spyOn(ConversationAdmissionGate.prototype, 'resolveSendAdmission')
      .mockReturnValue({ kind: 'queue', reason: 'active_execution' })
    try {
      f.holds[0]!.resolve()
      await vi.waitFor(() => expect(f.analyses).toHaveLength(1), { timeout: 3000 })
      f.release.resolve()
      await vi.waitFor(
        () =>
          expect(f.current()?.attempts[0]).toMatchObject({ phase: 'escalated', leadRunId: null }),
        { timeout: 3000 },
      )
      expect(f.leads).toHaveLength(0)
      f.holds[1]!.resolve()
      await f.waitForIdle()
      expect(f.leads).toHaveLength(1)
      expect(f.leads[0]?.promptEnvelope.triageNotes?.[0]?.action).toBe('escalate_to_lead')
      expect(f.leads[0]?.promptEnvelope.delegationResolutions).toHaveLength(2)
    } finally {
      gate.mockRestore()
      f.end()
    }
  })
  it('queues a user message after native acceptance without replaying the same reports', async () => {
    const f = await start(2)
    const accepted = Promise.withResolvers<void>()
    const handler = harness.handler!
    harness.handler = (input) => {
      const directive = handler(input)
      return input.runPurpose === 'delegation_synthesis'
        ? { ...directive, hold: accepted.promise }
        : directive
    }
    try {
      f.end()
      const taskId = f.workers[0]!.delegationId!
      await vi.waitFor(
        () => expect(f.repo.getResultDelivery(taskId)?.leadDeliveryState).toBe('accepted'),
        { timeout: 4000 },
      )
      const id = f.repo.getResultDelivery(taskId)!.deliveryRunId
      expect((await f.flow.send(f.makeSendInput('After synthesis'))).ok).toBe(true)
      expect(f.repo.queueState(f.sessionId).input).toBeTruthy()
      accepted.resolve()
      await vi.waitFor(() => expect(f.leads.length).toBe(2), { timeout: 4000 })
      await f.waitForIdle()
      expect(f.leads[1]?.promptEnvelope.delegationResolution).toBeUndefined()
      expect(f.repo.getResultDelivery(taskId)?.deliveryRunId).toBe(id)
    } finally {
      accepted.resolve()
      f.end()
    }
  })
  it('preserves unsent synthesis when a command is rejected or an explicit recipient is selected', async () => {
    const f = await start(2)
    const reached = Promise.withResolvers<void>(),
      resume = Promise.withResolvers<void>()
    const revert = vi.spyOn(f.repo, 'revertUnstartedDelegationResumeLeadRun')
    const spy = vi
      .spyOn(FreshnessEvidenceCoordinator.prototype, 'prepare')
      .mockImplementationOnce(async (_run, _cwd, _prompt, signal) => {
        reached.resolve()
        await Promise.race([
          resume.promise,
          new Promise<void>((done) =>
            signal.addEventListener('abort', () => done(), { once: true }),
          ),
        ])
      })
    try {
      f.end()
      await reached.promise
      expect((await f.flow.send(f.makeSendInput('/btw hello'))).ok).toBe(false)
      expect(
        (await f.flow.send({ ...f.makeSendInput('Stale draft'), expectedCommentsRevision: 88 })).ok,
      ).toBe(false)
      await f.flow.send(f.makeSendInput('@advisor check'))
      expect(revert).not.toHaveBeenCalled()
      resume.resolve()
      await vi.waitFor(() => expect(f.leads[0]?.runPurpose).toBe('delegation_synthesis'), {
        timeout: 3000,
      })
    } finally {
      spy.mockRestore()
      revert.mockRestore()
      resume.resolve()
      f.end()
    }
  })
  it('preflights carried reports and triage notes before accepting a simultaneous user message', async () => {
    const f = await start(2)
    const core: unknown = Reflect.get(f.flow, 'core')
    if (!(core instanceof ConversationRuntimeCore)) throw Error('Expected runtime')
    const validate = core.contextBroker.assertPromptFitsBudget.bind(core.contextBroker)
    const budget = vi
      .spyOn(core.contextBroker, 'assertPromptFitsBudget')
      .mockImplementation((prompt, ...rest) => {
        if (
          prompt.message.content.includes('Too large') &&
          prompt.delegationResolutions?.length === 2 &&
          prompt.triageNotes?.length
        )
          throw new HandoffTooLargeError('Combined context exceeds budget')
        validate(prompt, ...rest)
      })
    let leave: (() => void) | undefined
    try {
      f.holds[0]!.resolve()
      await vi.waitFor(() => expect(f.current()?.attempts[0]?.phase).toBe('waiting'), {
        timeout: 4000,
      })
      leave = core.triage.enterUser(f.sessionId)
      f.holds[1]!.resolve()
      await vi.waitFor(() => expect(f.repo.triage.ready(f.sessionId)).toBeDefined(), {
        timeout: 4000,
      })
      const sent = await f.flow.send(f.makeSendInput('Too large'))
      expect(sent.ok).toBe(false)
      expect(f.repo.read(f.sessionId).messages.some((m) => m.content === 'Too large')).toBe(false)
      expect(f.current()?.deliveries.map((d) => d.leadDeliveryState)).toEqual([
        'pending',
        'pending',
      ])
      expect(f.current()?.attempts[0]?.leadRunId).toBeNull()
    } finally {
      leave?.()
      budget.mockRestore()
      f.end()
    }
    await f.waitForIdle()
    expect(f.leads.map((l) => l.runPurpose)).toEqual(['delegation_synthesis'])
  })
  it('yields an unstarted automatic synthesis to a new user and delivers raw reports once with T2 evidence', async () => {
    const f = await start(2)
    const reached = Promise.withResolvers<void>()
    const spy = vi
      .spyOn(FreshnessEvidenceCoordinator.prototype, 'prepare')
      .mockImplementationOnce(async (run, _cwd, _prompt, signal) => {
        if (run.runPurpose !== 'delegation_synthesis') throw Error('Unexpected dispatch')
        reached.resolve()
        await new Promise<void>((done) =>
          signal.addEventListener('abort', () => done(), { once: true }),
        )
        signal.throwIfAborted()
      })
    try {
      f.end()
      await reached.promise
      expect(
        await f.flow.send({
          ...f.makeSendInput('Use the results now'),
          route: { type: 'primary' },
        }),
      ).toMatchObject({ ok: true })
      await f.waitForIdle()
      expect(f.leads).toHaveLength(1)
      expect(f.leads[0]?.promptEnvelope.message.content).toContain('Use the results now')
      expect(f.leads[0]?.promptEnvelope.delegationResolutions).toHaveLength(2)
      expect(JSON.stringify(f.leads[0]?.promptEnvelope.handoffContext ?? [])).not.toContain(
        'original report',
      )
      expect(f.leads[0]?.promptEnvelope.workspaceFreshness?.reports).toHaveLength(2)
      expect(f.repo.queueState(f.sessionId).input).toBeNull()
    } finally {
      spy.mockRestore()
      f.end()
    }
  })
  it('converts cancellation of a running sibling into a single urgent Lead wake', async () => {
    const f = await start(2, 'cancel_redundant')
    try {
      f.holds[0]!.resolve()
      await vi.waitFor(() => expect(f.leads.length).toBe(1), { timeout: 3000 })
      expect(f.leads[0]?.promptEnvelope.triageNotes?.[0]?.action).toBe('escalate_to_lead')
      expect(f.leads[0]?.strictFrozenReadOnly).toBe(false)
      expect(f.repo.getRoleDelegation(f.workers[1]!.delegationId!)?.status).toBe('running')
      f.end()
      await f.waitForIdle()
      expect(f.leads.length).toBe(2)
    } finally {
      f.end()
    }
  })

  it('keeps roleReadOnly on handled intentChanged synthesis for a read-only Lead while enforcing strictFrozenReadOnly when pending user input exists, keeping fanoutBatchId null (M5a 25, N13)', async () => {
    const f = await start(2)
    try {
      // Switch Lead to read-only capability and send a new user turn while specialists are running so intentRevision advances cleanly.
      const session = f.db.sessionRepository.find(f.sessionId)!
      f.db.sessionRepository.saveSettings(
        f.sessionId,
        {
          ...session.settings,
          lead: { ...session.settings.lead, capability: 'read_only' },
        },
        session.settingsRevision,
      )
      expect((await f.flow.send(f.makeSendInput('New user intent mid-batch'))).ok).toBe(true)
      await vi.waitFor(() => expect(f.leads.length).toBe(1), { timeout: 3000 })
      // Release both running specialists so synthesis wakes after handled intentChanged under read_only Lead.
      f.end()
      await f.waitForIdle()
      const synthLead = f.leads.find((run) => run.runPurpose === 'delegation_synthesis')
      expect(synthLead).toBeDefined()
      expect(synthLead?.strictFrozenReadOnly).toBe(false)
      expect(synthLead?.requireBlockingReadOnlyHook).toBe(false)
      expect(synthLead?.turnWriteAccess).toBe('read_only')
      expect(f.repo.findRun(synthLead!.runId)?.fanoutBatchId).toBeUndefined()
      expect(f.repo.delegationResumeFacts(synthLead!.runId)).toMatchObject({
        strictFrozenResume: false,
        intentChanged: true,
      })
    } finally {
      f.end()
    }

    // Companion fail-closed case: when a queued/paused user input exists, read-only Lead synthesis enforces physical strictFrozenReadOnly + blocking hooks.
    const f2 = await start(2)
    try {
      const session = f2.db.sessionRepository.find(f2.sessionId)!
      f2.db.sessionRepository.saveSettings(
        f2.sessionId,
        {
          ...session.settings,
          lead: { ...session.settings.lead, capability: 'read_only' },
        },
        session.settingsRevision,
      )
      const queuedClientId = randomUUID()
      const { inputId: queuedInputId } = f2.repo.writeConversationInput(
        { type: 'begin', sessionId: f2.sessionId, clientMessageId: queuedClientId },
        'sender',
      )
      f2.repo.writeConversationInput(
        {
          type: 'append',
          sessionId: f2.sessionId,
          inputId: queuedInputId,
          offset: 0,
          text: 'Queued follow-up',
        },
        'sender',
      )
      f2.repo.writeConversationInput(
        { type: 'seal', sessionId: f2.sessionId, inputId: queuedInputId },
        'sender',
      )
      const anchorRunId = f2.repo.read(f2.sessionId).runs[0]!.id
      f2.repo.receiveQueuedInput(
        {
          sessionId: f2.sessionId,
          clientMessageId: queuedClientId,
          inputId: queuedInputId,
          content: 'Queued follow-up',
          expectedCommentsRevision: f2.repo.read(f2.sessionId).commentsRevision,
          commentIds: [],
          route: { type: 'primary' },
        },
        queuedInputId,
        'claude',
        'sender',
        anchorRunId,
        true,
        { initialQueueState: 'paused', initialQueueReason: 'Paused for test' },
      )
      f2.end()
      await f2.waitForIdle()
      const synthLead = f2.leads.find((run) => run.runPurpose === 'delegation_synthesis')
      expect(synthLead).toBeDefined()
      expect(synthLead?.strictFrozenReadOnly).toBe(true)
      expect(synthLead?.requireBlockingReadOnlyHook).toBe(true)
      expect(synthLead?.turnWriteAccess).toBe('read_only')
      expect(f2.repo.findRun(synthLead!.runId)?.fanoutBatchId).toBeUndefined()
      expect(f2.repo.delegationResumeFacts(synthLead!.runId)).toMatchObject({
        strictFrozenResume: true,
        freezeReason: 'pending_input',
      })
    } finally {
      f2.end()
    }
  })

  it('executes Trajectory A (1x on_result + 4x with_batch): wakes L1 deterministically in 350ms with zero triage while 4 siblings keep running, then L2 delivers only the remaining 4 (M5c 17, 18, 20)', async () => {
    const f = await createFanoutFixture()
    const repo = f.db.conversationRepository
    const holdsByDelegation = new Map<string, PromiseWithResolvers<void>>()
    const workers: AgentRunInput[] = []
    const analyses: AgentRunInput[] = []
    const leads: AgentRunInput[] = []
    let issued = false

    harness.onTriage = (input) => {
      analyses.push(input)
      return { answer: '{"action":"wait","summary":"Unexpected triage"}' }
    }
    harness.handler = (input) => {
      if (input.roleId !== LEAD_ROLE_ID) {
        const idx = workers.push(input) - 1
        const hold = Promise.withResolvers<void>()
        holdsByDelegation.set(input.delegationId!, hold)
        return {
          hold: hold.promise,
          answer: `Specialist report #${idx}.\n<pact_outcome status="done" />`,
        }
      }
      if (!issued) {
        issued = true
        return {
          delegates: Array.from({ length: 5 }, (_, i) => ({
            roleSlug: 'advisor',
            goal: i === 0 ? 'Gating check (on_result)' : `Background triage #${i}`,
            doneCriteria: 'Report',
            ...(i === 0 ? { deliveryMode: 'on_result' as const } : {}),
          })),
        }
      }
      leads.push(input)
      return { answer: `Synthesized wave #${leads.length}.` }
    }

    try {
      expect((await f.flow.send(f.makeSendInput('Run 1x on_result + 4x with_batch'))).ok).toBe(true)
      await vi.waitFor(() => expect(workers).toHaveLength(5), { timeout: 5000 })
      const onResultWorker = workers.find(
        (w) => repo.getRoleDelegation(w.delegationId!)?.deliveryMode === 'on_result',
      )!
      const withBatchWorkers = workers.filter((w) => w.delegationId !== onResultWorker.delegationId)
      expect(onResultWorker).toBeDefined()
      expect(withBatchWorkers).toHaveLength(4)
      const batchId = repo.getRoleDelegation(onResultWorker.delegationId!)!.fanoutBatchId!
      expect(batchId).toBeTruthy()

      // Resolve ONLY the deliveryMode: 'on_result' worker.
      holdsByDelegation.get(onResultWorker.delegationId!)!.resolve()
      // L1 wakes deterministically after the 350ms coalesce window with ZERO LLM triage calls.
      await vi.waitFor(() => expect(leads).toHaveLength(1), { timeout: 2500 })
      expect(analyses).toHaveLength(0)
      const l1 = leads[0]!
      expect(l1.runPurpose).toBe('delegation_synthesis')
      expect(l1.promptEnvelope.delegationResolution?.delegationId).toBe(onResultWorker.delegationId)
      expect(l1.promptEnvelope.delegationResolutions).toBeUndefined()
      expect(l1.promptEnvelope.delegationBatchProgress).toMatchObject({
        totalCount: 5,
        alreadyDeliveredCount: 0,
      })
      expect(l1.promptEnvelope.delegationBatchProgress?.stillRunning).toHaveLength(4)

      // All 4 with_batch siblings stay running uninterrupted while L1 finishes and acceptedCount updates to 1.
      await vi.waitFor(() => expect(repo.findRun(l1.runId)?.status).toBe('completed'), {
        timeout: 2500,
      })
      expect(
        repo.metadataPatch(f.sessionId, { fanoutBatchId: batchId }).fanoutBatch?.acceptedCount,
      ).toBe(1)
      for (const worker of withBatchWorkers) {
        expect(repo.getRoleDelegation(worker.delegationId!)?.status).toBe('running')
      }

      // Resolve the remaining 4 with_batch workers -> L2 wakes and delivers ONLY the remaining 4 (at-most-once!).
      for (const worker of withBatchWorkers) holdsByDelegation.get(worker.delegationId!)!.resolve()
      await vi.waitFor(() => expect(leads).toHaveLength(2), { timeout: 2500 })
      await f.waitForIdle()
      const l2 = leads[1]!
      expect(l2.promptEnvelope.delegationResolutions).toHaveLength(4)
      expect(
        l2.promptEnvelope.delegationResolutions?.some(
          (r) => r.delegationId === onResultWorker.delegationId,
        ),
      ).toBe(false)
      expect(l2.promptEnvelope.delegationBatchProgress).toMatchObject({
        totalCount: 5,
        alreadyDeliveredCount: 1,
      })
      expect(
        repo.metadataPatch(f.sessionId, { fanoutBatchId: batchId }).fanoutBatch?.acceptedCount,
      ).toBe(5)
    } finally {
      for (const hold of holdsByDelegation.values()) hold.resolve()
      await f.waitForIdle()
    }
  })

  it('anchors RESULT_COALESCE_MS (350ms) to earliest on_result settlement (0/349/350/351ms, non-sliding, clears on all_remaining) (M5c)', () => {
    vi.useFakeTimers()
    try {
      const t0 = Date.parse('2026-06-01T12:00:00.000Z')
      vi.setSystemTime(t0)
      let scheduled = 0
      let wake:
        | { kind: 'on_result'; batchId: string; taskId: string; settledAt: string }
        | { kind: 'all_remaining'; batchId: string }
        | undefined = {
        kind: 'on_result',
        batchId: 'batch-1',
        taskId: 'task-a',
        settledAt: new Date(t0).toISOString(),
      }
      const fakeCore = {
        disposed: false,
        gate: { nativeQuitSealed: () => false },
        conversations: {
          archives: { blocksSession: () => false },
          queueState: () => ({ input: null }),
          hasPendingInteractiveUserRun: () => false,
          hasPendingLeadClarification: () => false,
          triage: {
            resultWake: () => wake,
            snapshot: () => undefined,
            invalidateStale: () => false,
            stop: () => {},
          },
        },
        delegations: { isDelegationBreakerPaused: () => false },
        collaboration: {
          schedulePendingRoutedContinuations: () => {
            scheduled += 1
          },
        },
      }
      const coordinator = new IncrementalTriageCoordinator(
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal runtime double for anchored coalesce timer unit test.
        fakeCore as unknown as ConstructorParameters<typeof IncrementalTriageCoordinator>[0],
      )

      // 0ms: schedules 350ms timer, does not wake immediately.
      expect(coordinator.observe('sess-1', 'batch-1')).toBeUndefined()
      expect(scheduled).toBe(0)

      // 200ms: another on_result settles later, but earliest settledAt stays anchored -> timer does NOT slide!
      vi.advanceTimersByTime(200)
      expect(coordinator.observe('sess-1', 'batch-1')).toBeUndefined()
      expect(scheduled).toBe(0)

      // 349ms: still 1ms short of anchored 350ms window.
      vi.advanceTimersByTime(149)
      expect(coordinator.observe('sess-1', 'batch-1')).toBeUndefined()
      expect(scheduled).toBe(0)

      // 350ms: anchored timer fires once and observe returns taskId immediately.
      vi.advanceTimersByTime(1)
      expect(scheduled).toBe(1)
      expect(coordinator.observe('sess-1', 'batch-1')).toBe('task-a')

      // 351ms: still eligible immediately with zero extra timers.
      vi.advanceTimersByTime(1)
      expect(coordinator.observe('sess-1', 'batch-1')).toBe('task-a')

      // New on_result at t0+1000ms upgraded to all_remaining mid-window immediately clears the pending timer.
      vi.setSystemTime(t0 + 1000)
      wake = {
        kind: 'on_result',
        batchId: 'batch-1',
        taskId: 'task-b',
        settledAt: new Date(t0 + 1000).toISOString(),
      }
      expect(coordinator.observe('sess-1', 'batch-1')).toBeUndefined()
      wake = { kind: 'all_remaining', batchId: 'batch-1' }
      expect(coordinator.observe('sess-1', 'batch-1')).toBeUndefined()
      vi.advanceTimersByTime(500)
      expect(scheduled).toBe(1)
      coordinator.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps concurrent on_result pending while L1 is active and ensures single Lead wake priority over triage escalation (M5c 17, 18)', async () => {
    const f = await createFanoutFixture()
    const repo = f.db.conversationRepository
    const holdsByDelegation = new Map<string, PromiseWithResolvers<void>>()
    const l1Hold = Promise.withResolvers<void>()
    const workers: AgentRunInput[] = []
    const leads: AgentRunInput[] = []
    let issued = false

    harness.onTriage = () => ({
      answer: '{"action":"escalate_to_lead","summary":"Urgent finding","affectedIds":[]}',
    })
    harness.handler = (input) => {
      if (input.roleId !== LEAD_ROLE_ID) {
        const idx = workers.push(input) - 1
        const hold = Promise.withResolvers<void>()
        holdsByDelegation.set(input.delegationId!, hold)
        return {
          hold: hold.promise,
          answer: `Specialist finding #${idx}.\n<pact_outcome status="done" />`,
        }
      }
      if (!issued) {
        issued = true
        return {
          delegates: [
            {
              roleSlug: 'advisor',
              goal: 'Fast check A (on_result)',
              doneCriteria: 'Report',
              deliveryMode: 'on_result' as const,
            },
            {
              roleSlug: 'advisor',
              goal: 'Fast check B (on_result)',
              doneCriteria: 'Report',
              deliveryMode: 'on_result' as const,
            },
            {
              roleSlug: 'advisor',
              goal: 'Background check C (with_batch)',
              doneCriteria: 'Report',
            },
          ],
        }
      }
      const wave = leads.push(input)
      return {
        ...(wave === 1 ? { hold: l1Hold.promise } : {}),
        answer: `Lead synthesis wave #${wave}.`,
      }
    }

    try {
      expect((await f.flow.send(f.makeSendInput('Run 2x on_result + 1x with_batch'))).ok).toBe(true)
      await vi.waitFor(() => expect(workers).toHaveLength(3), { timeout: 5000 })
      const onResults = workers.filter(
        (w) => repo.getRoleDelegation(w.delegationId!)?.deliveryMode === 'on_result',
      )
      const withBatch = workers.find(
        (w) => repo.getRoleDelegation(w.delegationId!)?.deliveryMode === 'with_batch',
      )!
      expect(onResults).toHaveLength(2)
      expect(withBatch).toBeDefined()
      const batchId = repo.getRoleDelegation(onResults[0]!.delegationId!)!.fanoutBatchId!

      // Resolve first on_result -> L1 starts and holds active.
      holdsByDelegation.get(onResults[0]!.delegationId!)!.resolve()
      await vi.waitFor(() => expect(leads).toHaveLength(1), { timeout: 2500 })

      // While L1 is actively running, second on_result finishes -> MUST stay pending (zero concurrent 2nd Lead wake).
      holdsByDelegation.get(onResults[1]!.delegationId!)!.resolve()
      await vi.waitFor(
        () => expect(repo.getRoleDelegation(onResults[1]!.delegationId!)?.status).toBe('completed'),
        { timeout: 2500 },
      )
      expect(repo.getResultDelivery(onResults[1]!.delegationId!)?.leadDeliveryState).toBe('pending')
      expect(leads).toHaveLength(1)

      // Release L1 -> continuation cleanly wakes L2 once delivering ONLY second on_result while with_batch still runs.
      l1Hold.resolve()
      await vi.waitFor(() => expect(leads).toHaveLength(2), { timeout: 2500 })
      expect(leads[1]!.promptEnvelope.delegationResolution?.delegationId).toBe(
        onResults[1]!.delegationId,
      )
      expect(repo.getRoleDelegation(withBatch.delegationId!)?.status).toBe('running')

      // Resolve final with_batch -> L3 delivers ONLY the remaining with_batch member.
      holdsByDelegation.get(withBatch.delegationId!)!.resolve()
      await vi.waitFor(() => expect(leads).toHaveLength(3), { timeout: 2500 })
      await f.waitForIdle()
      expect(leads[2]!.promptEnvelope.delegationResolution?.delegationId).toBe(
        withBatch.delegationId,
      )
      expect(
        repo.metadataPatch(f.sessionId, { fanoutBatchId: batchId }).fanoutBatch?.acceptedCount,
      ).toBe(3)
    } finally {
      l1Hold.resolve()
      for (const hold of holdsByDelegation.values()) hold.resolve()
      await f.waitForIdle()
    }
  })
})

describe('Phase 2: Same-Session Read-Only Parallel Fan-Out & Deadlock-Free Clarification', () => {
  it.each([
    ['lead', 1],
    ['lead', 2],
    ['user', 1],
    ['user', 2],
  ] as const)(
    'never projects a background warning while %s stops %i reader(s)',
    async (actor, count) => {
      const { flow, sessionId, makeSendInput, db, waitForIdle } = await createFanoutFixture()
      const exit = Promise.withResolvers<void>(),
        hold = Promise.withResolvers<void>()
      const repo = db.conversationRepository
      let started = 0
      harness.handler = (input) =>
        input.delegationId
          ? { hold: hold.promise, onStarted: () => started++, afterAbort: () => exit.promise }
          : input.promptEnvelope.message.content === 'Review'
            ? {
                delegates: ['A', 'B'].slice(0, count).map((goal) => ({
                  roleSlug: 'advisor',
                  goal,
                  doneCriteria: 'Report',
                })),
              }
            : { hold: hold.promise }
      const projections: SessionIssues[] = []
      const capture = async () => {
        const page = await flow.load({ scope: 'messages', sessionId })
        if (!page.ok || page.value.scope !== 'messages' || !page.value.header.sessionIssues)
          throw Error('Missing issues')
        projections.push(page.value.header.sessionIssues)
      }
      try {
        expect((await flow.send(makeSendInput('Review'))).ok).toBe(true)
        await vi.waitFor(() => expect(started).toBe(count))
        expect((await flow.send(makeSendInput('Stop checks'))).ok).toBe(true)
        await vi.waitFor(() => expect(harness.runs).toHaveLength(count + 2))
        const port = harness.runs.at(-1)!.host!.taskControl!
        const tasks = port.listActiveTasks({}).tasks
        expect(tasks).toHaveLength(count)
        const core: ConversationRuntimeCore = Reflect.get(flow, 'core')
        const ids = tasks.map((t) => repo.getRoleDelegation(t.taskId)!.specialistRunId!)
        const unsubscribe = flow.subscribe((patch) => {
          if (patch.sessionIssues) projections.push(patch.sessionIssues)
        })
        try {
          const cancel = (index: number) => {
            const result =
              actor === 'user'
                ? flow.stop({ sessionId, runId: ids[index]! }).ok
                : port.cancelTask(
                    { taskId: tasks[index]!.taskId, reason: 'Enough' },
                    { nativeCallId: 'cancel-' + index },
                  ).status
            expect(result).toBe(actor === 'user' ? true : 'cancelling')
          }
          for (const index of tasks.keys()) {
            cancel(index)
            // oxlint-disable-next-line no-await-in-loop -- Inspect the intermediate snapshot after each stop.
            await capture()
          }
          expect(projections.length).toBeGreaterThan(count)
          for (const id of ids)
            expect(repo.findRun(id)).toMatchObject({
              status: 'interrupted',
              nativeEffectsState: 'pending',
            })
          // Exercise the observer-only gap before its final settlement callback.
          const first = core.activeExecutions.getByRunId(ids[0]!)!
          expect(core.nativeObservations.has(first.run.id)).toBe(true)
          core.activeExecutions.deleteByRunId(first.run.id)
          try {
            await capture()
          } finally {
            core.activeExecutions.add(first)
          }
          exit.resolve()
          await vi.waitFor(() =>
            expect(ids.every((id) => repo.findRun(id)?.nativeEffectsState === 'settled')).toBe(
              true,
            ),
          )
          await capture()
          expect(projections.every((p) => p.inputGate === 'open')).toBe(true)
          expect(
            projections.flatMap((p) =>
              p.agents.filter(
                (issue) =>
                  issue.phase === 'background_check' || issue.phase === 'background_working',
              ),
            ),
          ).toEqual([])
        } finally {
          unsubscribe()
        }
      } finally {
        exit.resolve()
        hold.resolve()
      }
      await waitForIdle()
    },
  )

  it.each([1, 2, 6])(
    'starts an interactive Lead beside %i delegated readers and cancels only the observed task',
    async (count) => {
      const f = await createFanoutFixture()
      const workers = Promise.withResolvers<void>(),
        lead = Promise.withResolvers<void>()
      let turns = 0,
        started = 0
      harness.handler = (input) => {
        if (input.roleId !== LEAD_ROLE_ID)
          return { hold: workers.promise, onStarted: () => started++, answer: 'Report' }
        if (++turns === 1)
          return {
            delegates: Array.from({ length: count }, (_, i) => ({
              roleSlug: 'advisor',
              goal: `Review ${i}`,
              doneCriteria: 'Report',
            })),
          }
        if (turns === 2) return { hold: lead.promise, answer: 'Status' }
        return { answer: 'Final' }
      }
      const repo = f.db.conversationRepository
      try {
        expect((await f.flow.send(f.makeSendInput('Review'))).ok).toBe(true)
        await vi.waitFor(() => expect(started).toBe(count), { timeout: 5000 })
        expect(f.flow.stop({ sessionId: f.sessionId }).ok).toBe(true)
        expect(
          repo.listDelegationsForSession(f.sessionId).filter((d) => d.status === 'running'),
        ).toHaveLength(count)
        expect(await f.flow.send(f.makeSendInput('Progress?'))).toMatchObject({ ok: true })
        expect(repo.queueState(f.sessionId).input).toBeNull()
        await vi.waitFor(() => expect(turns).toBe(2))
        expect(harness.activeRunIds.size).toBe(count + 1)
        const caller = harness.runs.at(-1)!
        const port = caller.host?.taskControl
        if (!port) throw Error('Missing task controls')
        await vi.waitFor(() =>
          expect(repo.findRun(caller.runId)).toMatchObject({
            status: 'running',
            dispatchPhase: 'accepted',
          }),
        )
        expect(repo.ownsNativeControl(caller.runId)).toBe(true)
        const tasks = port.listActiveTasks({}).tasks
        expect(tasks).toHaveLength(count)
        const task = tasks[0]!
        const args = { taskId: task.taskId, reason: 'No longer needed' }
        const invoke = () => port.cancelTask(args, { nativeCallId: 'cancel-1' })
        const targetId = repo.getRoleDelegation(task.taskId)!.specialistRunId!
        if (count === 2) {
          const core: ConversationRuntimeCore = Reflect.get(f.flow, 'core')
          vi.spyOn(
            core.activeExecutions.getByRunId(targetId)!.lastArchiver!,
            'freezeForeground',
          ).mockReturnValue(false)
        }
        const result = invoke()
        expect(repo.hasCommittedStop(targetId)).toBe(true)
        expect(result.status).toBe('cancelling')
        expect(invoke()).toEqual(result)
        expect(repo.getRoleDelegation(task.taskId)).toMatchObject({
          status: 'cancelled',
          cancelledBy: 'lead',
          cancelReason: args.reason,
        })
        const page = repo.readPage({ scope: 'messages', sessionId: f.sessionId })
        if (page.scope !== 'messages') throw Error('Missing messages')
        const card =
          count === 1
            ? page.header.delegations?.find((entry) => entry.id === task.taskId)
            : page.header.fanoutBatch?.members.find((entry) => entry.delegationId === task.taskId)
        expect(card).toMatchObject({ cancelledBy: 'lead', cancelReason: args.reason })
        expect(repo.findRun(caller.runId)?.status).toBe('running')
        await vi.waitFor(() => expect(harness.activeRunIds.size).toBe(count))
        const cancelledRun = harness.runs.find((r) => r.delegationId === task.taskId)!
        expect(repo.findRun(cancelledRun.runId)?.failureKind).toBe(
          count === 2 ? 'protocol_error' : 'lead_cancelled',
        )
        expect(repo.hasCommittedUserStop(cancelledRun.runId)).toBe(false)
        expect(port.listActiveTasks({}).tasks).toHaveLength(count - 1)
        expect(harness.runs.filter((r) => r.delegationId).every((r) => !r.host?.taskControl)).toBe(
          true,
        )
        expect(await f.flow.send(f.makeSendInput('Queued while Lead answers'))).toMatchObject({
          ok: true,
        })
        expect(repo.queueState(f.sessionId).input).toBeTruthy()
        expect(f.flow.stop({ sessionId: f.sessionId }).ok).toBe(true)
        expect(
          repo.listDelegationsForSession(f.sessionId).filter((d) => d.status === 'running'),
        ).toHaveLength(count - 1)
        expect(() => port.listActiveTasks({})).toThrow(/ended/)
      } finally {
        workers.resolve()
        lead.resolve()
      }
      await f.waitForIdle()
      expect(turns).toBe(count === 1 ? 2 : 3)
    },
    20000,
  )

  it.each(['active', 'stopping'] as const)(
    'accepts a Lead declaration beside a %s reader without queueing',
    async (state) => {
      const f = await createFanoutFixture()
      const reader = Promise.withResolvers<void>()
      const ready = Promise.withResolvers<void>()
      const response = Promise.withResolvers<void>()
      let turns = 0
      harness.handler = (input) => {
        if (input.delegationId)
          return {
            onStarted: () => {
              ready.resolve()
              return reader.promise
            },
            answer: 'Reviewed',
          }
        if (++turns === 1)
          return { delegates: [{ roleSlug: 'advisor', goal: 'Review', doneCriteria: 'Report' }] }
        return { hold: response.promise, answer: 'Thanks' }
      }
      try {
        expect((await f.flow.send(f.makeSendInput('Review'))).ok).toBe(true)
        await ready.promise
        const runId = harness.runs.at(-1)!.runId
        const core: unknown = Reflect.get(f.flow, 'core')
        if (!(core instanceof ConversationRuntimeCore)) throw Error('Missing core')
        const advancing = vi.spyOn(core.delegations, 'isAdvancingSession').mockReturnValue(true)
        expect(core.gate.hasSessionOperation(f.sessionId, { allowDelegatedReaders: true })).toBe(
          true,
        )
        advancing.mockRestore()
        if (state === 'stopping') {
          const stopped = f.flow.stop({ sessionId: f.sessionId, runId })
          if (!stopped.ok) throw Error(stopped.error.message)
        }
        const result = await f.flow.send(f.makeSendInput('My decision'))
        expect(result).toMatchObject({ ok: true })
        expect(f.db.conversationRepository.queueState(f.sessionId).input).toBeNull()
        await vi.waitFor(() => expect(turns).toBe(2))
        expect(harness.activeRunIds.has(runId)).toBe(true)
      } finally {
        reader.resolve()
        response.resolve()
      }
      await f.waitForIdle()
    },
    15000,
  )

  it('drains queued Lead input while a reader runs and defers synthesis across a concurrent write', async () => {
    const f = await createFanoutFixture({ gitRepo: true })
    const review = Promise.withResolvers<void>()
    const response = Promise.withResolvers<void>()
    const writing = Promise.withResolvers<void>()
    let turns = 0
    harness.handler = (input) => {
      if (input.delegationId)
        return { hold: review.promise, answer: 'Reviewed.\n<pact_outcome status="done"/>' }
      if (++turns === 1)
        return { delegates: [{ roleSlug: 'advisor', goal: 'Review', doneCriteria: 'Report' }] }
      if (turns === 2) return { hold: response.promise, answer: 'Working' }
      if (turns === 3) return { hold: writing.promise, answer: 'Written' }
      return { answer: 'Final' }
    }
    const repo = f.db.conversationRepository
    try {
      expect((await f.flow.send(f.makeSendInput('Review'))).ok).toBe(true)
      await vi.waitFor(() => expect(harness.runs.at(-1)?.delegationId).toBeTruthy())
      const advisor = harness.runs.at(-1)!
      expect((await f.flow.send(f.makeSendInput('Progress?'))).ok).toBe(true)
      await vi.waitFor(() => expect(turns).toBe(2))
      expect((await f.flow.send(f.makeSendInput('Write'))).ok).toBe(true)
      expect(repo.queueState(f.sessionId).input).toBeTruthy()
      response.resolve()
      await vi.waitFor(() => expect(turns).toBe(3), { timeout: 3000 })
      expect(repo.queueState(f.sessionId).input).toBeNull()
      await writeFile(join(f.directory, 'README.md'), 'Written by Lead\n')
      review.resolve()
      await vi.waitFor(
        () =>
          expect(repo.readPersistedRunAuditEvidence(advisor.runId).gitAuditResult).toMatchObject({
            status: 'unavailable',
            reason: 'concurrent_write_overlap',
          }),
        { timeout: 3000 },
      )
      expect(turns).toBe(3)
    } finally {
      review.resolve()
      response.resolve()
      writing.resolve()
    }
    await f.waitForIdle()
    const id = repo.listDelegationsForSession(f.sessionId)[0]!.id
    expect(repo.getResultDelivery(id)?.leadDeliveryState).toBe('accepted')
    expect(turns).toBe(4)
    expect(harness.runs.at(-1)?.promptEnvelope.delegationResolution).toMatchObject({
      workspaceChangedDuringReview: true,
    })
  }, 15000)

  it('cancels a waiting sibling immediately and fences a stale list after a refill beside Lead', async () => {
    const f = await createFanoutFixture()
    const first = Promise.withResolvers<void>()
    const others = Promise.withResolvers<void>()
    let turns = 0,
      started = 0
    harness.handler = (input) => {
      if (input.delegationId)
        return { hold: ++started === 1 ? first.promise : others.promise, answer: 'Reviewed' }
      if (++turns === 1)
        return {
          delegates: Array.from({ length: 8 }, (_, i) => ({
            roleSlug: 'advisor',
            goal: 'Review ' + i,
            doneCriteria: 'Report',
          })),
        }
      return { hold: others.promise, answer: 'Thanks' }
    }
    const repo = f.db.conversationRepository
    try {
      expect((await f.flow.send(f.makeSendInput('Review'))).ok).toBe(true)
      await vi.waitFor(() => expect(started).toBe(6), { timeout: 3000 })
      const initial = harness.runs.find((r) => r.delegationId)!
      expect((await f.flow.send(f.makeSendInput('Stop a pending review'))).ok).toBe(true)
      await vi.waitFor(() => expect(turns).toBe(2))
      const caller = harness.runs.at(-1)!
      const port = caller.host!.taskControl!
      await vi.waitFor(() => expect(repo.findRun(caller.runId)?.dispatchPhase).toBe('accepted'))
      const waiting = port.listActiveTasks({}).tasks.filter((t) => t.status !== 'running')
      expect(waiting).toHaveLength(2)
      const cancel = (
        taskId: string,
        executionVersion?: string,
        nativeCallId = randomUUID() as string,
      ) =>
        port.cancelTask({ taskId, reason: 'Redundant', executionVersion }, { nativeCallId }).status
      expect(cancel(randomUUID())).toBe('not_found_or_forbidden')
      const pending = waiting[0]!,
        refill = waiting[1]!
      expect(cancel(pending.taskId, pending.executionVersion, 'once')).toBe('cancelled')
      expect(() => cancel(refill.taskId, refill.executionVersion, 'once')).toThrow(/Changed task/)
      expect(cancel(pending.taskId)).toBe('already_cancelled')
      const page = await f.flow.load({ scope: 'messages', sessionId: f.sessionId })
      if (!page.ok || page.value.scope !== 'messages') throw Error('Missing messages')
      expect(page.value.header.fanoutBatch?.members).toContainEqual(
        expect.objectContaining({ cancelledBy: 'lead', cancelReason: 'Redundant' }),
      )
      first.resolve()
      await vi.waitFor(() => expect(started).toBe(7), { timeout: 3000 })
      expect(cancel(refill.taskId, refill.executionVersion)).toBe('not_found_or_forbidden')
      expect(
        port.listActiveTasks({}).tasks.find((t) => t.taskId === refill.taskId)?.executionVersion,
      ).not.toBe(refill.executionVersion)
      expect(cancel(refill.taskId)).toBe('not_found_or_forbidden')
      expect(cancel(initial.delegationId!)).toBe('already_completed')
      expect(repo.getRoleDelegation(refill.taskId)?.status).toBe('running')
    } finally {
      first.resolve()
      others.resolve()
    }
    await f.waitForIdle()
    expect(turns).toBe(3)
    expect(harness.runs.at(-1)?.promptEnvelope.delegationResolutions).toContainEqual(
      expect.objectContaining({
        status: 'cancelled',
        declineCode: 'lead_cancelled',
        declineReason: 'Redundant',
      }),
    )
  }, 15000)

  it('normalizes legacy Lead identity and rejects overlapping batches or a second clarification', () => {
    const cold = {
      rolePersistence: 'ephemeral_cold',
      turnWriteAccess: 'read_only',
      fanoutBatchId: 'batch',
      delegationId: 'task',
    }
    const specialist = fanoutParticipant({ ...cold, roleId: 'advisor' })
    const lead = fanoutParticipant({ ...cold, roleId: null })
    expect(lead.actor).toBe('clarification')
    expect(canJoinFanout([lead], fanoutParticipant(cold))).toBe(false)
    expect(
      canJoinFanout([specialist], fanoutParticipant({ ...cold, rolePersistence: 'persistent' })),
    ).toBe(false)
    expect(
      canJoinFanout([specialist], fanoutParticipant({ ...cold, turnWriteAccess: 'write' })),
    ).toBe(false)
    expect(
      canJoinFanout([specialist], fanoutParticipant({ ...cold, fanoutBatchId: 'other' })),
    ).toBe(false)
    expect(canJoinFanout([specialist], fanoutParticipant({ ...cold, delegationId: null }))).toBe(
      false,
    )
    expect(canJoinFanout([lead, ...Array.from({ length: 6 }, () => specialist)], specialist)).toBe(
      false,
    )
  })

  it('admits a cold clarification beside six readers and refills a reader while the clarification runs', async () => {
    const f = await createFanoutFixture()
    const core: unknown = Reflect.get(f.flow, 'core')
    if (!(core instanceof ConversationRuntimeCore)) throw Error('Missing runtime')
    const conflict = vi.spyOn(core.activeExecutions, 'hasConflictForRun')
    const releaseQuestion = Promise.withResolvers<void>()
    const releaseLead = Promise.withResolvers<void>()
    const releaseOne = Promise.withResolvers<void>()
    const readers = Promise.withResolvers<void>()
    // Simulate an earlier attempt draining. Release that barrier after refill to exercise
    // both arrival orders without overriding any admission or execution decision.
    const draining = vi
      .spyOn(RoleDelegationExecution.prototype, 'hasUnsettledBatchEffectsForClarification')
      .mockReturnValue(true)
    let leadTurns = 0
    let specialistStarts = 0
    let clarifications = 0
    harness.handler = (input) => {
      if (input.roleId === LEAD_ROLE_ID) {
        if (input.delegationId) {
          clarifications++
          return {
            hold: releaseLead.promise,
            answer:
              '<pact_lead_clarification>{"answer":"Only check the API."}</pact_lead_clarification>',
          }
        }
        if (++leadTurns === 1)
          return {
            delegates: Array.from({ length: 8 }, (_, i) => ({
              roleSlug: 'advisor',
              goal: `Check ${i}`,
              doneCriteria: 'Report',
            })),
          }
        return { answer: 'Done' }
      }
      specialistStarts++
      if (specialistStarts === 1)
        return {
          hold: releaseQuestion.promise,
          answer: '<pact_needs_lead>{"question":"Which scope?"}</pact_needs_lead>',
        }
      return {
        hold: specialistStarts === 2 ? releaseOne.promise : readers.promise,
        answer: 'Reviewed',
      }
    }
    try {
      expect((await f.flow.send(f.makeSendInput('Check all eight'))).ok).toBe(true)
      await vi.waitFor(() => expect(specialistStarts).toBe(6), { timeout: 5000 })
      releaseQuestion.resolve()
      await vi.waitFor(() => expect(specialistStarts).toBe(7), { timeout: 5000 })
      expect(clarifications).toBe(0)
      draining.mockRestore()
      core.collaboration.schedulePendingRoutedContinuations()
      await vi.waitFor(() => expect(clarifications).toBe(1), { timeout: 5000 })
      expect(core.activeExecutions.forSession(f.sessionId)).toHaveLength(7)
      releaseOne.resolve()
      await vi.waitFor(() => expect(specialistStarts).toBe(8), { timeout: 5000 })
      expect(core.activeExecutions.forSession(f.sessionId)).toHaveLength(7)
      expect(core.activeExecutions.getActiveLead(f.sessionId)).toBeUndefined()
    } finally {
      releaseQuestion.resolve()
      draining.mockRestore()
      releaseOne.resolve()
      readers.resolve()
      releaseLead.resolve()
    }
    await f.waitForIdle()
    expect(conflict.mock.results.every((result) => result.type === 'return' && !result.value)).toBe(
      true,
    )
    expect([leadTurns, clarifications, specialistStarts]).toEqual([2, 1, 9])
    const tasks = f.db.conversationRepository.listDelegationsForSession(f.sessionId)
    expect(tasks).toHaveLength(8)
    expect(tasks.every((t) => t.status === 'completed')).toBe(true)
  }, 25000)

  it('admits four interactive sends after four Sessions start eight delegated operations', async () => {
    const f = await createFanoutFixture({ leadAgent: 'claude', advisorAgent: 'codex' })
    const sessions: string[] = Array.from({ length: 9 }, () => randomUUID())
    for (const id of sessions)
      f.db.sessionRepository.create(
        { id, projectId: f.projectId, title: id, createdAt: new Date().toISOString() },
        {
          lead: { agentId: 'claude', model: null, effort: null },
          roles: [defaultBuiltInAdvisorRole('codex')],
        },
      )
    const hold = Promise.withResolvers<void>()
    const started = new Set<string>()
    const delegated = new Set<string>()
    harness.handler = (input) => {
      if (sessions.slice(0, 4).includes(input.sessionId) && input.roleId === LEAD_ROLE_ID) {
        if (delegated.has(input.sessionId)) return { answer: 'Final' }
        delegated.add(input.sessionId)
        return {
          delegates: [1, 2].map((i) => ({
            roleSlug: 'advisor',
            goal: `Check ${i}`,
            doneCriteria: 'Report',
          })),
        }
      }
      return { hold: hold.promise, answer: 'Done', onStarted: () => started.add(input.runId) }
    }
    try {
      const send = (id: string) => f.flow.send(f.makeSendInput('Check', id))
      expect((await Promise.all(sessions.slice(0, 4).map(send))).every((r) => r.ok)).toBe(true)
      await vi.waitFor(() => expect(started.size).toBe(8), { timeout: 5000 })
      expect((await Promise.all(sessions.slice(4, 8).map(send))).every((r) => r.ok)).toBe(true)
      await vi.waitFor(() => expect(started.size).toBe(12), { timeout: 5000 })
      expect(f.flow.diagnostics().adapterSlots).toBe(12)
      expect(await send(sessions[8]!)).toMatchObject({
        ok: false,
        error: { code: 'AGENT_CAPACITY', messageKey: 'conversation.capacity.execution' },
      })
    } finally {
      hold.resolve()
    }
    await f.waitForIdle(sessions[0])
  }, 15000)

  it('runs 3 read-only specialists concurrently (including 2 on the same CLI), holds Barrier until all settle, and resumes Lead once with 3 delegationResolutions', async () => {
    const f = await createFanoutFixture({
      leadAgent: 'claude',
      advisorAgent: 'codex',
      extraRoles: [
        makeRole({ slug: 'security', agentId: 'codex', capability: 'read_only', position: 2 }),
        makeRole({ slug: 'perf', agentId: 'agy', capability: 'read_only', position: 3 }),
      ],
    })

    const gateAdvisor = Promise.withResolvers<void>()
    const gateSecurity = Promise.withResolvers<void>()
    const gatePerf = Promise.withResolvers<void>()
    const startedSpecialists = new Set<string>()
    let leadTurnCount = 0
    let resumePrompt: AgentRunInput['promptEnvelope'] | undefined
    let serializedBatch = ''
    const readArguments: string[] = []
    const reports = new Map<string, string>()

    harness.handler = (input) => {
      if (input.roleId === LEAD_ROLE_ID) {
        leadTurnCount += 1
        if (leadTurnCount === 1) {
          return {
            delegates: [
              {
                roleSlug: 'advisor',
                goal: 'Check architecture',
                doneCriteria: 'Return architectural findings',
              },
              {
                roleSlug: 'security',
                goal: 'Check auth boundaries',
                doneCriteria: 'Return security findings',
              },
              {
                roleSlug: 'perf',
                goal: 'Check query plans',
                doneCriteria: 'Return latency findings',
              },
            ],
            answer: 'Dispatching 3 read-only specialists in parallel.',
          }
        }
        resumePrompt = input.promptEnvelope
        return {
          answer: 'Merged all 3 specialist reports cleanly.',
          onRun: () => {
            const reader = input.host!.workflow!.sourceReader!
            serializedBatch = serializeAgentPromptEnvelope(input.promptEnvelope, (target) => {
              const read = reader.navigation(target, 'explicitGrant')
              if (target.source === 'document' && target.document) {
                readArguments.push(JSON.stringify(read))
                reports.set(target.document.id, reader.read(read).page.text)
              }
              return read
            })
          },
        }
      }
      if (input.roleSlug === 'advisor') {
        return {
          hold: gateAdvisor.promise,
          onStarted: () => startedSpecialists.add('advisor'),
          answer: 'Advisor finding: use single-flight refresh.',
        }
      }
      if (input.roleSlug === 'security') {
        return {
          hold: gateSecurity.promise,
          onStarted: () => startedSpecialists.add('security'),
          answer: 'Security finding: enforce constant-time HMAC.',
        }
      }
      if (input.roleSlug === 'perf') {
        return {
          hold: gatePerf.promise,
          onStarted: () => startedSpecialists.add('perf'),
          answer: 'Perf finding: composite index hits 0.4ms.',
        }
      }
      return undefined
    }

    const sendRes = await f.flow.send(f.makeSendInput('Audit refresh token refactor across 3 axes'))
    expect(sendRes.ok).toBe(true)

    // All 3 specialists (including 2 on Codex!) must start concurrently!
    await vi.waitFor(
      () => expect([...startedSpecialists].toSorted()).toEqual(['advisor', 'perf', 'security']),
      { timeout: 1_500 },
    )
    expect(harness.peakConcurrency).toBeGreaterThanOrEqual(3)

    // Release 2 of 3: Barrier MUST NOT resume Lead yet!
    gateAdvisor.resolve()
    gateSecurity.resolve()
    await new Promise((r) => setTimeout(r, 150))
    expect(leadTurnCount).toBe(1)

    // Release 3rd: Barrier converges and resumes Lead ONCE with all 3 resolutions!
    gatePerf.resolve()
    await f.waitForIdle()

    expect(leadTurnCount).toBe(2)
    expect(resumePrompt?.delegationResolutions).toHaveLength(3)
    expect(readArguments).toHaveLength(3)
    for (const args of readArguments) expect(serializedBatch).toContain('"reportRead":' + args)
    const slugs = (resumePrompt?.delegationResolutions ?? [])
      .map((r) => r.targetRoleSlug)
      .toSorted()
    expect(slugs).toEqual(['advisor', 'perf', 'security'])
    for (const res of resumePrompt?.delegationResolutions ?? []) {
      expect(res.status).toBe('completed')
      expect(res.reportRef?.id).toBeTruthy()
      expect(serializedBatch.split(res.reportRef!.id)).toHaveLength(2)
      expect(reports.get(res.reportRef!.id)).toContain(res.summary!)
      expect(serializedBatch.split(res.summary!)).toHaveLength(2)
    }
    const snapshot = f.db.conversationRepository.read(f.sessionId)
    const specialistRuns = snapshot.runs.filter((r) => r.roleId !== LEAD_ROLE_ID)
    expect(specialistRuns).toHaveLength(3)
    const batchIds = new Set(specialistRuns.map((r) => r.fanoutBatchId))
    expect(batchIds.size).toBe(1)
    expect([...batchIds][0]).toBeTruthy()
  })

  it('rejects mixing write + read_only, rejects >16 read_only, and rejects 2nd write delegation in the same Lead turn', async () => {
    const f = await createFanoutFixture({
      leadAgent: 'claude',
      advisorAgent: 'codex',
      extraRoles: [
        makeRole({ slug: 'security', agentId: 'codex', capability: 'read_only', position: 2 }),
        makeRole({ slug: 'perf', agentId: 'agy', capability: 'read_only', position: 3 }),
        makeRole({ slug: 'docs', agentId: 'agy', capability: 'read_only', position: 4 }),
        makeRole({ slug: 'qa', agentId: 'codex', capability: 'read_only', position: 5 }),
        makeRole({ slug: 'frontend', agentId: 'claude', capability: 'write', position: 6 }),
      ],
    })

    const readOnlySlugs = ['advisor', 'security', 'perf', 'docs', 'qa'] as const
    let turn = 0
    harness.handler = (input) => {
      if (input.roleId === LEAD_ROLE_ID) {
        turn += 1
        if (turn === 1) {
          return {
            delegates: [
              { roleSlug: 'advisor', goal: 'g1', doneCriteria: 'd1' },
              { roleSlug: 'frontend', goal: 'mix write', doneCriteria: 'd-write' },
              ...Array.from({ length: 15 }, (_, idx) => ({
                roleSlug: readOnlySlugs[(idx + 1) % readOnlySlugs.length]!,
                goal: `g${idx + 2}`,
                doneCriteria: `d${idx + 2}`,
              })),
              { roleSlug: 'qa', goal: '17th exceeds max', doneCriteria: 'd17' },
            ],
            answer: 'Testing fanout guards.',
          }
        }
        return { answer: 'Done.' }
      }
      return { answer: `${input.roleSlug} ok` }
    }

    const res = await f.flow.send(f.makeSendInput('Check fanout admission guards'))
    expect(res.ok).toBe(true)
    await f.waitForIdle()

    expect(MAX_PARALLEL_READ_ONLY_FANOUT).toBe(4)
    expect(harness.delegationResults).toHaveLength(18)
    expect(harness.delegationResults.map((r) => r.ok)).toEqual([
      true,
      false,
      ...Array.from({ length: 15 }, () => true),
      false,
    ])
  }, 15_000)

  it('supports independent single-specialist Stop without disturbing siblings, and Stop-all never auto-resumes Lead', async () => {
    const f = await createFanoutFixture({
      leadAgent: 'claude',
      advisorAgent: 'codex',
      extraRoles: [
        makeRole({ slug: 'security', agentId: 'codex', capability: 'read_only', position: 2 }),
        makeRole({ slug: 'perf', agentId: 'agy', capability: 'read_only', position: 3 }),
      ],
    })

    const gateAdvisor = Promise.withResolvers<void>()
    const gateSecurity = Promise.withResolvers<void>()
    const gatePerf = Promise.withResolvers<void>()
    const runIdBySlug = new Map<string, string>()
    let leadTurns = 0
    let resumeResolutions: AgentRunInput['promptEnvelope']['delegationResolutions']

    harness.handler = (input) => {
      if (input.roleId === LEAD_ROLE_ID) {
        leadTurns += 1
        if (leadTurns === 1) {
          return {
            delegates: [
              { roleSlug: 'advisor', goal: 'g1', doneCriteria: 'd1' },
              { roleSlug: 'security', goal: 'g2', doneCriteria: 'd2' },
              { roleSlug: 'perf', goal: 'g3', doneCriteria: 'd3' },
            ],
          }
        }
        resumeResolutions = input.promptEnvelope.delegationResolutions
        return { answer: 'Merged remaining 2 reports.' }
      }
      if (input.roleSlug === 'advisor') {
        return {
          hold: gateAdvisor.promise,
          onStarted: () => runIdBySlug.set('advisor', input.runId),
          answer: 'Advisor ok',
        }
      }
      if (input.roleSlug === 'security') {
        return {
          hold: gateSecurity.promise,
          onStarted: () => runIdBySlug.set('security', input.runId),
          answer: 'Security ok',
        }
      }
      if (input.roleSlug === 'perf') {
        return {
          hold: gatePerf.promise,
          onStarted: () => runIdBySlug.set('perf', input.runId),
          answer: 'Perf ok',
        }
      }
      return undefined
    }

    await f.flow.send(f.makeSendInput('Run 3 checks and stop only @perf'))
    await vi.waitFor(() => expect(runIdBySlug.size).toBe(3), { timeout: 5_000 })

    // Stop ONLY @perf via targeted stop({ sessionId, runId })
    const stopPerf = f.flow.stop({
      sessionId: f.sessionId,
      runId: runIdBySlug.get('perf')!,
    })
    expect(stopPerf.ok).toBe(true)

    // @advisor and @security MUST still be running!
    await vi.waitFor(() => {
      const perfRun = f.db.conversationRepository.findRun(runIdBySlug.get('perf')!)
      expect(perfRun?.status).toBe('interrupted')
    })
    expect(f.db.conversationRepository.findRun(runIdBySlug.get('advisor')!)?.status).toBe('running')
    expect(f.db.conversationRepository.findRun(runIdBySlug.get('security')!)?.status).toBe(
      'running',
    )
    // Carbon F5: Stopping the newest sibling (@perf) MUST keep session.activity='working' and latestRun active!
    const activePage = f.db.conversationRepository.readPage({
      scope: 'messages',
      sessionId: f.sessionId,
    })
    if (activePage.scope !== 'messages') throw new Error('expected messages page')
    expect(activePage.header.session.activity.state).toBe('agent_working')
    expect(activePage.header.latestRun?.status).toBe('running')

    // Let @advisor and @security finish -> Lead resumes once with the 2 completed + 1 cancelled/stopped!
    gateAdvisor.resolve()
    gateSecurity.resolve()
    await f.waitForIdle()
    expect(leadTurns).toBe(2)
    expect(resumeResolutions?.filter((r) => r.status === 'completed')).toHaveLength(2)

    // Now verify session-wide Stop on all running fan-out siblings NEVER auto-resumes Lead!
    const gateA2 = Promise.withResolvers<void>()
    const gateS2 = Promise.withResolvers<void>()
    const started2 = new Set<string>()
    let leadTurns2 = 0
    harness.handler = (input) => {
      if (input.roleId === LEAD_ROLE_ID) {
        leadTurns2 += 1
        if (leadTurns2 === 1) {
          return {
            delegates: [
              { roleSlug: 'advisor', goal: 'g1', doneCriteria: 'd1' },
              { roleSlug: 'security', goal: 'g2', doneCriteria: 'd2' },
            ],
          }
        }
        return { answer: 'Should never auto-resume after stop-all!' }
      }
      if (input.roleSlug === 'advisor') {
        return { hold: gateA2.promise, onStarted: () => started2.add('advisor'), answer: 'a' }
      }
      if (input.roleSlug === 'security') {
        return { hold: gateS2.promise, onStarted: () => started2.add('security'), answer: 's' }
      }
      return undefined
    }
    await f.flow.send(f.makeSendInput('Run 2 checks then stop whole session'))
    await vi.waitFor(() => expect(started2.size).toBe(2), { timeout: 5_000 })
    const stopAll = f.flow.stop({ sessionId: f.sessionId, scope: 'session' })
    expect(stopAll.ok).toBe(true)
    await f.waitForIdle()
    await new Promise((r) => setTimeout(r, 150))
    expect(leadTurns2).toBe(1)
  })

  describe('role edit barrier with six running and ten queued', () => {
    let f: Awaited<ReturnType<typeof createFanoutFixture>>
    let hold: ReturnType<typeof Promise.withResolvers<void>>
    let seen: string[]
    let leads: number
    let sixStarted: ReturnType<typeof Promise.withResolvers<void>>

    beforeEach(async () => {
      hold = Promise.withResolvers<void>()
      cleanups.push(() => {
        hold.resolve()
        return Promise.resolve()
      })
      f = await createFanoutFixture({ leadAgent: 'claude', advisorAgent: 'codex' })
      seen = []
      leads = 0
      sixStarted = Promise.withResolvers<void>()
      harness.handler = (input) => {
        if (input.roleId === LEAD_ROLE_ID) {
          leads++
          return leads === 1
            ? {
                delegates: Array.from({ length: 16 }, (_, idx) => ({
                  roleSlug: 'advisor',
                  goal: 'Source ' + idx,
                  doneCriteria: 'Cite evidence',
                })),
              }
            : { answer: 'Merged' }
        }
        seen.push(input.roleInstructions ?? '')
        if (seen.length === 6) sixStarted.resolve()
        return { hold: hold.promise, answer: 'Reviewed' }
      }
      await f.flow.send(f.makeSendInput('Compare the sources'))
      await sixStarted.promise
      await vi.waitFor(
        () => {
          if (harness.activeRunIds.size !== 6) {
            throw new Error(`Expected 6 active runs, saw ${harness.activeRunIds.size}`)
          }
        },
        {
          timeout: 6000,
          interval: 10,
        },
      )
    })

    it.each([false, true])(
      'edits a read-only role at six running and ten queued (stop %s)',
      async (stop) => {
        try {
          const session = f.db.sessionRepository.find(f.sessionId)!
          f.db.sessionRepository.saveSettings(
            f.sessionId,
            {
              lead: session.settings.lead,
              roles: session.settings.roles.map((r) => ({
                ...r,
                instructions: 'Only new tasks see this instruction.',
              })),
            },
            session.settingsRevision,
            stop ? session.settings.roles.map((r) => r.id) : [],
          )
          await f.flow.reconcileSessionSettingsChanged(f.sessionId)
          const rows = f.db.conversationRepository.listDelegationsForSession(f.sessionId)
          expect(rows.filter((row) => row.status === 'queued_on_turn')).toHaveLength(stop ? 0 : 10)
          await vi.waitFor(() => expect(harness.activeRunIds.size).toBe(stop ? 0 : 6), {
            timeout: 6000,
            interval: 10,
          })
        } finally {
          hold.resolve()
        }
        await f.waitForIdle()
        expect(seen).toHaveLength(stop ? 6 : 16)
        expect(new Set(seen).size).toBe(1)
        expect(seen[0]).not.toContain('Only new tasks')
        expect(leads).toBe(stop ? 1 : 2)
        const final = f.db.conversationRepository.listDelegationsForSession(f.sessionId)
        expect(
          final.filter((row) => row.status === (stop ? 'cancelled' : 'completed')),
        ).toHaveLength(16)
      },
      20_000,
    )
  })

  it('reports concurrent_write_overlap on the resumed review without blaming the advisor', async () => {
    const f = await createFanoutFixture({ gitRepo: true })
    const writer = randomUUID()
    f.db.sessionRepository.create(
      { id: writer, projectId: f.projectId, title: 'Writer', createdAt: new Date().toISOString() },
      {
        lead: { agentId: 'claude', model: null, effort: null },
        roles: [defaultBuiltInAdvisorRole('codex')],
      },
    )
    const hold = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    harness.handler = (input) => {
      if (input.sessionId === writer)
        return { hold: hold.promise, onStarted: () => started.resolve() }
      if (input.roleId !== LEAD_ROLE_ID)
        return {
          onStarted: () => writeFile(join(f.directory, 'README.md'), 'changed during review\n'),
          answer: 'Reviewed.\n<pact_outcome status="done"/>',
        }
      if (input.promptEnvelope.delegationResolution) return { answer: 'Review received.' }
      return {
        delegates: [{ roleSlug: 'advisor', goal: 'Check files', doneCriteria: 'Report changes' }],
      }
    }
    try {
      expect((await f.flow.send(f.makeSendInput('Write documentation', writer))).ok).toBe(true)
      await started.promise
      expect((await f.flow.send(f.makeSendInput('Review documentation'))).ok).toBe(true)
      await vi.waitFor(
        () =>
          expect(harness.runs.at(-1)?.promptEnvelope.delegationResolution).toMatchObject({
            workspaceChangedDuringReview: true,
          }),
        { timeout: 5000 },
      )
      const advisor = harness.runs.find((input) => input.delegationId)!
      expect(
        f.db.conversationRepository.readPersistedRunAuditEvidence(advisor.runId).gitAuditResult,
      ).toMatchObject({ status: 'unavailable', reason: 'concurrent_write_overlap' })
      expect(
        harness.runs.at(-1)?.promptEnvelope.delegationResolution?.repoModifiedPaths,
      ).toBeUndefined()
    } finally {
      hold.resolve()
    }
    await f.waitForIdle()
  })

  it('settles the pre-dispatch Run without releasing its execution while a Git baseline is pending', async () => {
    const f = await createFanoutFixture({ gitRepo: true })
    const repo = f.db.conversationRepository
    const entered = Promise.withResolvers<string>()
    const release = Promise.withResolvers<void>()
    const original = dirtyCheck.prepareReadOnlyGitAuditBaseline
    const spy = vi
      .spyOn(dirtyCheck, 'prepareReadOnlyGitAuditBaseline')
      .mockImplementationOnce(async (options) => {
        entered.resolve(options.run.id)
        await release.promise
        return original(options)
      })
    harness.handler = () => ({
      delegates: [{ roleSlug: 'advisor', goal: 'Check files', doneCriteria: 'Review sources' }],
    })
    try {
      await f.flow.send(f.makeSendInput('Review the project'))
      const runId = await entered.promise
      expect(repo.findRun(runId)).toMatchObject({ status: 'running', dispatchPhase: 'not_sent' })
      expect(harness.runs.some((input) => input.runId === runId)).toBe(false)
      const live = f.db.sessionRepository.find(f.sessionId)!
      f.db.sessionRepository.saveSettings(
        f.sessionId,
        {
          lead: live.settings.lead,
          roles: live.settings.roles.map((r) => ({ ...r, instructions: 'For new work only' })),
        },
        live.settingsRevision,
        [live.settings.roles[0]!.id],
      )
      await f.flow.reconcileSessionSettingsChanged(f.sessionId)
      expect(repo.findRun(runId)).toMatchObject({
        status: 'interrupted',
        failureKind: 'user_stopped',
      })
      expect(f.flow.diagnostics().activeExecutions).toBe(1)
    } finally {
      release.resolve()
      spy.mockRestore()
    }
    await f.waitForIdle()
    expect(harness.runs).toHaveLength(1)
  })

  it('closes an entirely cancelled batch without waking Lead while all background slots are occupied', async () => {
    const f = await createFanoutFixture({ leadAgent: 'claude', advisorAgent: 'codex' })
    const sid = randomUUID()
    f.db.sessionRepository.create(
      { id: sid, projectId: f.projectId, title: 'Waiting', createdAt: new Date().toISOString() },
      {
        lead: { agentId: 'claude', model: null, effort: null },
        roles: [defaultBuiltInAdvisorRole('codex')],
      },
    )
    const hold = Promise.withResolvers<void>()
    let resumes = 0
    let specialists = 0
    let active = 0
    const requests = Array.from({ length: 6 }, (_, i) => ({
      roleSlug: 'advisor',
      goal: 'Check ' + i,
      doneCriteria: 'List sources',
    }))
    harness.handler = (input) => {
      if (input.roleId === LEAD_ROLE_ID) {
        if (input.promptEnvelope.delegationResolutions) {
          if (input.sessionId === sid) resumes++
          return { answer: 'Summarized.' }
        }
        return { delegates: requests, omitResponse: input.sessionId === sid }
      }
      if (input.sessionId === sid) specialists++
      return {
        hold: hold.promise,
        onStarted: () => {
          active++
        },
        answer: 'Reviewed.',
      }
    }
    const freeLoad = await holdTwoBackgroundWorkers(f)
    try {
      await f.flow.send(f.makeSendInput('Occupy all background slots'))
      await vi.waitFor(() => expect(active).toBe(6), { timeout: 6000 })
      await f.flow.send(f.makeSendInput('Check the remaining sources', sid))
      await vi.waitFor(
        () => expect(f.db.conversationRepository.listDelegationsForSession(sid)).toHaveLength(6),
        { timeout: 6000 },
      )
      const queue = f.db.conversationRepository
      const message = f.makeSendInput('Wait for confirmation', sid)
      const owner = randomUUID()
      const { inputId } = queue.writeConversationInput(
        { type: 'begin', sessionId: sid, clientMessageId: message.clientMessageId },
        owner,
      )
      queue.writeConversationInput(
        { type: 'append', sessionId: sid, inputId, offset: 0, text: message.content },
        owner,
      )
      queue.writeConversationInput({ type: 'seal', sessionId: sid, inputId }, owner)
      queue.receiveQueuedInput(
        { ...message, inputId, content: '' },
        inputId,
        'claude',
        owner,
        queue.listDelegationsForSession(sid)[0]!.parentRunId,
        true,
      )
      expect(queue.queueState(sid).input?.state).toBe('queued')
      const session = f.db.sessionRepository.find(sid)!
      f.db.sessionRepository.saveSettings(
        sid,
        {
          lead: session.settings.lead,
          roles: session.settings.roles.map((role) => ({ ...role, agentId: 'agy' as const })),
        },
        session.settingsRevision,
      )
      await f.flow.reconcileSessionSettingsChanged(sid)
      await vi.waitFor(() => expect(queue.queueState(sid).input?.state).toBe('paused'), {
        timeout: 4000,
      })
      expect(
        f.db.conversationRepository
          .listDelegationsForSession(sid)
          .every((row) => row.status === 'cancelled'),
      ).toBe(true)
    } finally {
      hold.resolve()
      freeLoad()
    }
    await f.waitForIdle()
    await f.waitForIdle(sid)
    expect(specialists).toBe(0)
    expect(resumes).toBe(0)
  }, 20_000)

  it('refills all six slots while waiting for a user and never treats a second question as done', async () => {
    const f = await createFanoutFixture({ leadAgent: 'claude', advisorAgent: 'codex' })
    const repo = f.db.conversationRepository
    const hold = Promise.withResolvers<void>()
    const live = new Set<string>()
    let leadTurns = 0
    let asks = 0
    let questionId = ''
    const question =
      '<pact_needs_lead>{"question":"Which time zone?","needsUserDecision":true}</pact_needs_lead>'
    harness.handler = (input) => {
      if (input.roleId === LEAD_ROLE_ID) {
        leadTurns++
        return leadTurns === 1
          ? {
              delegates: Array.from({ length: 9 }, (_, idx) => ({
                roleSlug: 'advisor',
                goal: 'Review source ' + idx,
                doneCriteria: 'List gaps',
              })),
            }
          : { answer: 'Merged.' }
      }
      const text = input.promptEnvelope.message.content
      if (text.includes('Goal: Review source 0')) {
        questionId = input.delegationId!
        asks++
        return { answer: question }
      }
      return {
        onStarted: () => live.add(input.runId),
        hold: hold.promise,
        answer:
          'Evidence missing for one entry.\n<pact_outcome status="partial" reason="missing entry"/>',
      }
    }
    try {
      await f.flow.send(f.makeSendInput('Compare nine sources'))
      await vi.waitFor(
        () => {
          expect(repo.getRoleDelegation(questionId)?.clarification?.status).toBe('pending_user')
          expect(live.size).toBe(6)
          expect(harness.activeRunIds.size).toBe(6)
        },
        { timeout: 5000 },
      )
      const core: unknown = Reflect.get(f.flow, 'core')
      if (!(core instanceof ConversationRuntimeCore)) throw Error('Missing core')
      await vi.waitFor(() => expect(core.delegations.isAdvancingSession(f.sessionId)).toBe(false))
      expect(
        core.gate.resolveSendAdmission(f.sessionId, { allowDelegatedReaders: true }),
      ).toMatchObject({ kind: 'queue' })
    } finally {
      hold.resolve()
    }
    await vi.waitFor(
      () =>
        expect(
          repo.listDelegationsForSession(f.sessionId).filter((d) => d.outcomeKind === 'partial'),
        ).toHaveLength(8),
      { timeout: 5000 },
    )
    expect(leadTurns).toBe(1)
    expect(harness.activeRunIds.size).toBe(0)
    const answer = {
      sessionId: f.sessionId,
      delegationId: questionId,
      decision: 'answer_clarification',
      answer: 'UTC',
    } as const
    const replies = await Promise.all([
      f.flow.respondRoleDelegation(answer),
      f.flow.respondRoleDelegation(answer),
    ])
    expect(replies.every((reply) => reply.ok)).toBe(true)
    await f.waitForIdle()
    expect(asks).toBe(2)
    const results = harness.runs.at(-1)?.promptEnvelope.delegationResolutions
    expect(results).toHaveLength(9)
    expect(
      results?.filter(
        (result) => result.outcomeKind === 'partial' && result.summary?.includes('missing entry'),
      ),
    ).toHaveLength(8)
    expect(results?.find((result) => result.delegationId === questionId)).toMatchObject({
      outcomeKind: 'blocked',
      summary: 'Which time zone?',
    })
    expect(leadTurns).toBe(2)
    expect(repo.getRoleDelegation(questionId)).toMatchObject({
      status: 'completed',
      outcomeKind: 'blocked',
      clarification: { status: 'answered', resolvedBy: 'user', answer: 'UTC' },
    })
    expect((await f.flow.respondRoleDelegation({ ...answer, answer: 'Local' })).ok).toBe(false)
    expect(harness.runs.filter((r) => r.roleId === LEAD_ROLE_ID && r.delegationId)).toHaveLength(0)
  }, 15000)

  it('keeps a non-blocking uncertainty in the result without an extra Lead turn', async () => {
    const f = await createFanoutFixture()
    let turns = 0
    harness.handler = (input) => {
      if (input.roleId !== LEAD_ROLE_ID)
        return { answer: 'Compared public sources. One estimate remains unverified.' }
      return ++turns === 1
        ? {
            delegates: [
              {
                roleSlug: 'advisor',
                goal: 'Compare public sources',
                doneCriteria: 'Identify estimates',
              },
            ],
          }
        : { answer: 'Done' }
    }
    await f.flow.send(f.makeSendInput('Compare public sources'))
    await vi.waitFor(() => expect(turns).toBe(2), { timeout: 5000 })
    await f.waitForIdle()
    const specialist = harness.runs.find((r) => r.roleId !== LEAD_ROLE_ID)!
    expect(specialist.promptEnvelope.message.content).toContain('Continue unaffected work')
    expect(harness.runs).toHaveLength(3)
    expect(harness.runs.at(-1)?.promptEnvelope.delegationResolution).toMatchObject({
      outcomeKind: 'done',
      summary: expect.stringContaining('unverified'),
    })
  }, 10000)

  it('returns the original blocker without asking the user on an invalid Lead reply', async () => {
    const f = await createFanoutFixture()
    let turns = 0
    let specialists = 0
    let silent = 0
    harness.handler = (input) => {
      if (input.roleId !== LEAD_ROLE_ID) {
        specialists++
        return {
          answer: '<pact_needs_lead>{"question":"Which edition is in scope?"}</pact_needs_lead>',
        }
      }
      if (input.delegationId) {
        silent++
        return {
          answer: '<pact_lead_clarification>{"answer":"Unfinished</pact_lead_clarification>',
        }
      }
      turns++
      if (turns > 1) return { answer: 'Unresolved edition reported' }
      return {
        delegates: [
          { roleSlug: 'advisor', goal: 'Verify publication dates', doneCriteria: 'Check editions' },
        ],
      }
    }
    await f.flow.send(f.makeSendInput('Verify publication dates'))
    await vi.waitFor(() => expect(turns).toBe(2), { timeout: 5000 })
    await f.waitForIdle()
    expect([turns, silent, specialists]).toEqual([2, 1, 1])
    expect(harness.runs.at(-1)?.promptEnvelope.delegationResolution).toMatchObject({
      outcomeKind: 'blocked',
      summary: 'Which edition is in scope?',
    })
    expect(
      f.db.conversationRepository.listDelegationsForSession(f.sessionId)[0]?.clarification,
    ).toBeUndefined()
  }, 10000)

  it('runs deadlock-free <pact_needs_lead> silent Lead Q&A and user-decision escalation to Barrier convergence', async () => {
    const f = await createFanoutFixture({
      leadAgent: 'claude',
      advisorAgent: 'codex',
      extraRoles: [
        makeRole({ slug: 'security', agentId: 'agy', capability: 'read_only', position: 2 }),
      ],
    })

    let advisorAttempts = 0
    let securityAttempts = 0
    let silentLeadClarificationCount = 0
    let silentLeadMeta:
      | { turnWriteAccess: string | undefined; subagentDepth: number | undefined }
      | undefined
    let advisorRetryPrompt: string | undefined
    let securityRetryPrompt: string | undefined
    let normalLeadTurns = 0
    let finalResolutions: AgentRunInput['promptEnvelope']['delegationResolutions']

    harness.handler = (input) => {
      if (input.roleId === LEAD_ROLE_ID) {
        if (input.delegationId) {
          silentLeadClarificationCount += 1
          silentLeadMeta = {
            turnWriteAccess: input.turnWriteAccess,
            subagentDepth: input.subagentDepth,
          }
          return {
            answer:
              '<pact_lead_clarification>{"answer":"Switch directly to single-table rotation."}</pact_lead_clarification>',
          }
        }
        normalLeadTurns += 1
        if (normalLeadTurns === 1) {
          return {
            delegates: [
              { roleSlug: 'advisor', goal: 'Check schema rotation', doneCriteria: 'd1' },
              { roleSlug: 'security', goal: 'Check replay grace', doneCriteria: 'd2' },
            ],
          }
        }
        finalResolutions = input.promptEnvelope.delegationResolutions
        return { answer: 'All clarified & merged.' }
      }
      if (input.roleSlug === 'advisor') {
        advisorAttempts += 1
        if (advisorAttempts === 1) {
          return {
            answer:
              'Need Lead clarification.\n<pact_needs_lead>{"question":"Keep legacy dual-write?"}</pact_needs_lead>',
          }
        }
        advisorRetryPrompt = input.promptEnvelope.message.content
        return { answer: 'Advisor final report after Lead silent answer.' }
      }
      if (input.roleSlug === 'security') {
        securityAttempts += 1
        if (securityAttempts === 1) {
          return {
            answer:
              'Need user policy choice.\n<pact_needs_lead>{"question":"Revoke token family immediately?","needsUserDecision":true,"options":[{"label":"Revoke now","recommended":true},{"label":"Keep 3s grace"}]}</pact_needs_lead>',
          }
        }
        securityRetryPrompt = input.promptEnvelope.message.content
        return { answer: 'Security final report with family revocation.' }
      }
      return undefined
    }

    await f.flow.send(f.makeSendInput('Check both rotation and replay'))

    // Wait for @advisor to finish silently via Lead micro-turn AND @security to pause at pending_user!
    let pendingSecurityDelegationId: string | undefined
    await vi.waitFor(
      () => {
        const page = f.db.conversationRepository.readPage({
          scope: 'messages',
          sessionId: f.sessionId,
        })
        if (page.scope !== 'messages') throw new Error('expected messages page')
        const pendingSec = page.header.delegations?.find(
          (d) => d.targetRoleSlug === 'security' && d.clarification?.status === 'pending_user',
        )
        expect(pendingSec).toBeTruthy()
        pendingSecurityDelegationId = pendingSec?.id
        expect(silentLeadClarificationCount).toBe(1)
        expect(advisorAttempts).toBe(2)
      },
      { timeout: 5_000, interval: 25 },
    )

    // Barrier MUST still hold Lead while @security awaits user decision!
    expect(normalLeadTurns).toBe(1)

    // User answers @security's decision dock
    const respondRes = await f.flow.respondRoleDelegation({
      sessionId: f.sessionId,
      delegationId: pendingSecurityDelegationId!,
      decision: 'answer_clarification',
      answer: 'Revoke now',
    })
    expect(respondRes.ok).toBe(true)

    await f.waitForIdle()
    expect(silentLeadMeta).toEqual({ turnWriteAccess: 'read_only', subagentDepth: 1 })
    expect(advisorRetryPrompt).toContain('Switch directly to single-table')
    expect(securityRetryPrompt).toContain('Revoke now')
    expect(securityAttempts).toBe(2)
    expect(normalLeadTurns).toBe(2)
    expect(finalResolutions).toHaveLength(2)
    expect(finalResolutions?.every((r) => r.status === 'completed')).toBe(true)
  })

  async function mixedBatch() {
    const f = await createFanoutFixture({
      advisorAgent: 'codex',
      extraRoles: [
        makeRole({ slug: 'security', agentId: 'agy', position: 2 }),
        makeRole({ slug: 'perf', agentId: 'claude', position: 3 }),
        makeRole({ slug: 'audit', agentId: 'codex', position: 4 }),
      ],
    })
    const core: unknown = Reflect.get(f.flow, 'core')
    if (!(core instanceof ConversationRuntimeCore)) throw Error('Missing core')
    return {
      ...f,
      core,
      input: f.makeSendInput('@advisor @security @perf @audit inspect /private/never-log'),
    }
  }

  it('selects and assembles one direct fan-out history with independent budgets, windows and readers', async () => {
    const f = await mixedBatch()
    const repo = f.db.conversationRepository
    const prior = await f.flow.send(f.makeSendInput('Earlier private evidence'))
    expect(prior.ok).toBe(true)
    await f.waitForIdle()
    harness.runs.length = 0
    const selection = vi.spyOn(repo, 'selectBoundedEphemeralColdHandoffRows')
    const selects = vi.spyOn(f.db.drizzle, 'select')
    const assemble = vi.spyOn(f.core.contextBroker, 'buildPromptEnvelope')
    const budgets = vi.spyOn(f.core.contextBroker, 'assertPromptFitsBudget')
    const gate = Promise.withResolvers<void>()
    harness.handler = () => ({ hold: gate.promise })
    try {
      const sent = await f.flow.send(f.makeSendInput(f.input.content))
      expect(sent.ok).toBe(true)
      await vi.waitFor(() => expect(harness.runs).toHaveLength(4))
      const runs = harness.runs
      expect(selection).toHaveBeenCalledOnce()
      const historySelects = selects.mock.calls.filter(
        ([fields]) =>
          fields &&
          'contentBytes' in fields &&
          'attachmentBytes' in fields &&
          'sourceMessageId' in fields &&
          'handledBy' in fields,
      )
      expect(historySelects).toHaveLength(1)
      expect(assemble).toHaveBeenCalledOnce()
      expect(new Set(runs.map((r) => r.runId)).size).toBe(4)
      expect(new Set(runs.map((r) => r.promptEnvelope.sourceGrant!.grant)).size).toBe(4)
      expect(new Set(runs.map((r) => r.host!.workflow!.sourceReader)).size).toBe(4)
      expect(new Set(runs.map((r) => r.promptEnvelope.handoffContext)).size).toBe(4)
      for (const run of runs) {
        const prompt = run.promptEnvelope
        expect(prompt.handoffContext?.[0]?.content).toBe('Earlier private evidence')
        expect(Object.isFrozen(prompt.handoffContext![0])).toBe(true)
        expect(
          budgets.mock.calls.some(
            ([envelope, agent, instructions]) =>
              envelope === prompt &&
              agent === prompt.targetAgentId &&
              instructions === run.roleInstructions,
          ),
        ).toBe(true)
        expect(run.host!.workflow!.sourceReader!.identity.runId).toBe(run.runId)
      }
      expect(new Set(runs.map((r) => r.promptEnvelope.targetAgentId))).toEqual(
        new Set(['codex', 'agy', 'claude']),
      )
      const read = runs[0]!.host!.workflow!.sourceReader!.navigation(
        { source: 'session_history', part: 'catalog' },
        'sourceReference',
      )
      expect(() => runs[1]!.host!.workflow!.sourceReader!.read(read)).toThrow(/authentication/u)
      expect(f.core.sendAndSteer.activeDirectFanoutCount()).toBe(0)
      expect(harness.fanoutEvents).toHaveLength(1)
      expect(harness.fanoutEvents[0]).toMatchObject({
        operation: 'delegation',
        operationId: repo.findRun(runs[0]!.runId)!.fanoutBatchId,
        delegationStage: 'fanout_prepare',
        phase: 'completed',
        level: 'debug',
        fanoutPreparation: {
          kind: 'direct',
          targets: 4,
          historySelections: 1,
          sharedTargets: 3,
          imageCount: 0,
          throughSequence: selection.mock.calls[0]![2],
        },
      })
      expect(JSON.stringify(harness.fanoutEvents)).not.toMatch(
        /never-log|security|Earlier private evidence/u,
      )
    } finally {
      gate.resolve()
      await f.waitForIdle()
    }
  })

  it('isolates direct fan-out failures before and after creation and publishes the failed Run', async () => {
    const f = await mixedBatch()
    const repo = f.db.conversationRepository
    const publish = vi.spyOn(f.core, 'publish')
    vi.spyOn(repo, 'beginDirectFanoutSiblingRun').mockImplementationOnce(() => {
      throw new RunOperationConflictError('private /secret/role')
    })
    vi.spyOn(f.core.gate, 'failReadOnlyRunIfBatchSandboxBlocked').mockImplementationOnce(() => {
      throw new Error('private /secret/transport')
    })
    expect((await f.flow.send(f.input)).ok).toBe(true)
    await f.waitForIdle()
    const runs = repo.read(f.sessionId).runs
    const failed = runs.find((run) => run.roleSlug === 'perf')!
    expect(failed).toMatchObject({ status: 'failed', nativeEffectsState: 'not_dispatched' })
    expect(
      publish.mock.calls.some(([patch]) =>
        patch?.runs.some((run) => run.id === failed.id && run.status === 'failed'),
      ),
    ).toBe(true)
    expect(
      runs
        .filter((run) => run.status === 'completed')
        .map((run) => run.roleSlug)
        .toSorted((a, b) => String(a).localeCompare(String(b))),
    ).toEqual(['advisor', 'audit'])
    expect(f.core.directFanoutPrepCount).toBe(0)
    const failures = harness.fanoutEvents.filter((e) => e.phase === 'failed')
    expect(failures).toMatchObject([
      {
        operationId: failed.fanoutBatchId,
        agentId: 'agy',
        fanoutPreparation: {
          targetOrdinal: 2,
          stage: 'create_run',
          reason: 'run_conflict',
          runCreated: false,
        },
      },
      {
        operationId: failed.fanoutBatchId,
        agentId: 'claude',
        runId: failed.id,
        fanoutPreparation: { targetOrdinal: 3, stage: 'sandbox', runCreated: true },
      },
    ])
    expect(JSON.stringify(failures)).not.toMatch(/private|secret|security|perf/u)
  })

  it('promotes a queued cross-CLI sibling without replacing the frozen input actor', async () => {
    const f = await mixedBatch()
    const hold = Promise.withResolvers<void>()
    harness.handler = (input) =>
      input.roleId === LEAD_ROLE_ID ? { hold: hold.promise } : undefined
    try {
      expect((await f.flow.send(f.makeSendInput('busy'))).ok).toBe(true)
      await vi.waitFor(() => expect(harness.runs).toHaveLength(1))
      const check = f.core.contextBroker.assertPromptFitsBudget.bind(f.core.contextBroker)
      vi.spyOn(f.core.contextBroker, 'assertPromptFitsBudget').mockImplementation(
        (prompt, agent, role) => {
          if (agent === 'codex') throw new HandoffTooLargeError()
          check(prompt, agent, role)
        },
      )
      const input = {
        ...f.makeSendInput(f.input.content),
        clientMessageId: f.input.clientMessageId,
      }
      expect(await f.flow.send(input)).toMatchObject({ ok: true })
      expect(f.db.conversationRepository.queueState(f.sessionId).input?.state).toBe('queued')
    } finally {
      hold.resolve()
    }
    await vi.waitFor(() => expect(harness.runs).toHaveLength(3), { timeout: 4000 })
    await f.waitForIdle()
    expect(
      harness.runs
        .slice(1)
        .map((run) => run.roleSlug)
        .toSorted((a, b) => String(a).localeCompare(String(b))),
    ).toEqual(['perf', 'security'])
    expect(
      f.db.drizzle.get(
        sql`SELECT actor FROM conversation_input_batches WHERE client_message_id=${f.input.clientMessageId}`,
      ),
    ).toMatchObject({ actor: 'codex' })
  })

  it('hands the eighth slot to a sibling after synchronous primary startup failure', async () => {
    const f = await mixedBatch()
    const original = f.core.gate.operationCount.bind(f.core.gate)
    vi.spyOn(f.core.gate, 'operationCount').mockImplementation(() => 7 + original())
    vi.spyOn(f.core.executor, 'execute').mockImplementationOnce(() => {
      throw Error('primary failed')
    })
    const sent = await f.flow.send(f.input)
    expect(sent.ok).toBe(true)
    expect(f.core.preparingSends.size).toBe(0)
    await vi.waitFor(() => expect(harness.runs).toHaveLength(3), { timeout: 4000 })
    await f.waitForIdle()
    expect(f.core.sendAndSteer.activeDirectFanoutCount()).toBe(0)
  })

  it('isolates direct fan-out CLI budget errors including the first target and refuses an entirely oversized batch', async () => {
    const f = await mixedBatch()
    const check = f.core.contextBroker.assertPromptFitsBudget.bind(f.core.contextBroker)
    const budget = vi
      .spyOn(f.core.contextBroker, 'assertPromptFitsBudget')
      .mockImplementation((prompt, agent, role) => {
        if (agent === 'codex') throw new HandoffTooLargeError('private /secret/image')
        check(prompt, agent, role)
      })
    expect((await f.flow.send(f.input)).ok).toBe(true)
    await f.waitForIdle()
    const runs = f.db.conversationRepository.read(f.sessionId).runs
    expect(
      runs
        .filter((r) => r.status === 'completed')
        .map((r) => r.agentId)
        .toSorted((a, b) => a.localeCompare(b)),
    ).toEqual(['agy', 'claude'])
    expect(
      harness.fanoutEvents.filter((e) => e.phase === 'failed').map((e) => e.fanoutPreparation),
    ).toMatchObject([
      { targetOrdinal: 1, runCreated: false, reason: 'handoff_too_large' },
      { targetOrdinal: 4, runCreated: false, reason: 'handoff_too_large' },
    ])
    budget.mockImplementation(() => {
      throw new HandoffTooLargeError()
    })
    expect((await f.flow.send(f.makeSendInput('@advisor @security no budget'))).ok).toBe(false)
    expect(f.db.conversationRepository.read(f.sessionId).runs).toHaveLength(2)
    expect(f.core.sendAndSteer.activeDirectFanoutCount()).toBe(0)
  })

  it('survives a direct fan-out reservation exception and rejects a changed sibling revision at Run admission', async () => {
    const f = await mixedBatch()
    const reserve = f.core.tryReserveAdapterSlot.bind(f.core)
    let count = 0
    vi.spyOn(f.core, 'tryReserveAdapterSlot').mockImplementation((key, opts) => {
      if (key.includes(':fanout-prep:')) {
        if (++count === 1) throw new Error('private /secret/slot')
        if (count === 2)
          f.db.drizzle.run(
            sql`UPDATE session_roles SET definition_revision=definition_revision+1 WHERE session_id=${f.sessionId} AND slug='perf'`,
          )
      }
      return reserve(key, opts)
    })
    expect((await f.flow.send(f.input)).ok).toBe(true)
    await f.waitForIdle()
    expect(
      harness.fanoutEvents.filter((e) => e.phase === 'failed').map((e) => e.fanoutPreparation),
    ).toMatchObject([
      { targetOrdinal: 2, runCreated: false, stage: 'capacity', reason: 'slot_failed' },
      { targetOrdinal: 3, runCreated: false, reason: 'role_changed' },
    ])
    expect(new Set(harness.runs.map((run) => run.roleSlug))).toEqual(new Set(['advisor', 'audit']))
    expect(f.core.directFanoutPrepCount).toBe(0)
  })

  it('settles an async direct fan-out preflight failure after binding the private reader', async () => {
    const f = await mixedBatch()
    const check = f.core.contextBroker.assertPromptFitsBudget.bind(f.core.contextBroker)
    vi.spyOn(f.core.contextBroker, 'assertPromptFitsBudget').mockImplementation(
      (env, agent, instructions) => {
        if (env.sourceGrant && agent === 'agy')
          throw new HandoffTooLargeError('private /secret/budget')
        check(env, agent, instructions)
      },
    )
    expect((await f.flow.send(f.input)).ok).toBe(true)
    await f.waitForIdle()
    const runs = f.db.conversationRepository.read(f.sessionId).runs
    const failed = runs.find((r) => r.agentId === 'agy')!
    expect(failed.status).toBe('failed')
    expect(runs.filter((r) => r.status === 'completed')).toHaveLength(3)
    expect(harness.fanoutEvents.filter((e) => e.phase === 'failed')).toMatchObject([
      {
        runId: failed.id,
        fanoutPreparation: {
          targetOrdinal: 2,
          stage: 'preflight',
          reason: 'handoff_too_large',
          runCreated: true,
        },
      },
    ])
    expect(f.core.pinnedAdapterSlotCount()).toBe(0)
  })

  it('releases direct fan-out preparation on Stop without logging every capacity poll', async () => {
    const f = await mixedBatch()
    const reserve = f.core.tryReserveAdapterSlot.bind(f.core)
    let polls = 0
    vi.spyOn(f.core, 'tryReserveAdapterSlot').mockImplementation((key, opts) => {
      if (key.includes(':fanout-prep:')) {
        polls++
        return undefined
      }
      return reserve(key, opts)
    })
    const gate = Promise.withResolvers<void>()
    harness.handler = () => ({ hold: gate.promise })
    try {
      expect((await f.flow.send(f.input)).ok).toBe(true)
      await vi.waitFor(() => expect(polls).toBeGreaterThan(1), { timeout: 3000 })
      const [owner] = f.core.sendAndSteer.directFanoutSnapshots()
      expect(f.flow.stop({ sessionId: f.sessionId }).ok).toBe(true)
      await owner!.completion
      expect(owner!.controller.signal.aborted).toBe(true)
      expect(f.core.sendAndSteer.activeDirectFanoutCount()).toBe(0)
      expect(f.core.directFanoutPrepCount).toBe(0)
      expect(harness.fanoutEvents).toHaveLength(1)
      expect(f.db.conversationRepository.read(f.sessionId).runs).toHaveLength(1)
    } finally {
      gate.resolve()
      await f.waitForIdle()
    }
    expect(f.core.pinnedAdapterSlotCount()).toBe(0)
  })

  it('pins direct fan-out history, search and read_session before any sibling output', async () => {
    const f = await createFanoutFixture({
      extraRoles: [makeRole({ slug: 'security', agentId: 'agy', position: 2 })],
    })
    harness.handler = () => ({ answer: 'prebatch evidence' })
    expect((await f.flow.send(f.makeSendInput('Initial context'))).ok).toBe(true)
    await f.waitForIdle()
    const release = Promise.withResolvers<void>()
    let second: AgentRunInput | undefined
    harness.handler = (input) =>
      input.roleSlug === 'advisor'
        ? { answer: 'siblingconfidential' }
        : {
            hold: release.promise,
            onStarted: () => {
              second = input
            },
          }
    try {
      expect(
        (await f.flow.send(f.makeSendInput('@advisor @security Review independently'))).ok,
      ).toBe(true)
      await vi.waitFor(() => {
        expect(second).toBeDefined()
        expect(
          f.db.conversationRepository
            .read(f.sessionId)
            .messages.some((m) => m.content === 'siblingconfidential' && m.state === 'complete'),
        ).toBe(true)
      })
      const reader = second!.host!.workflow!.sourceReader!
      const port = second!.host!.sessionControl!
      const catalog = reader.read({
        ...reader.identity,
        source: 'session_history',
        part: 'catalog',
        offset: 0,
      }).page
      expect(catalog.text).toContain('prebatch evidence')
      expect(catalog.text).not.toMatch(/siblingconfidential|Review independently/u)
      expect(
        JSON.parse(
          reader.read({
            ...reader.identity,
            source: 'search',
            query: 'siblingconfidential',
            offset: 0,
          }).page.text,
        ),
      ).toMatchObject({ hits: [] })
      const live = await port.readSession({ sessionId: f.sessionId })
      expect(live.ok).toBe(true)
      expect(JSON.stringify(live)).toContain('prebatch evidence')
      expect(JSON.stringify(live)).not.toMatch(/siblingconfidential|Review independently/u)
      expect(
        serializeAgentPromptEnvelope(second!.promptEnvelope, (t) =>
          reader.navigation(t, 'sourceReference'),
        ),
      ).toContain('session_history')
    } finally {
      release.resolve()
      await f.waitForIdle()
    }
  })

  it('executes direct user multi-@ (@advisor @security) concurrently with shared fanoutBatchId and rejects write roles', async () => {
    const f = await createFanoutFixture({
      leadAgent: 'claude',
      advisorAgent: 'codex',
      extraRoles: [
        makeRole({ slug: 'security', agentId: 'agy', capability: 'read_only', position: 2 }),
        makeRole({ slug: 'frontend', agentId: 'claude', capability: 'write', position: 3 }),
      ],
    })

    // First send a Lead message so prior history exists for clean_brief verification
    harness.handler = () => ({ answer: 'Prior discussion with misleading lock theory.' })
    await f.flow.send(f.makeSendInput('Initial discussion'))
    await f.waitForIdle()

    // Reject mixing a write role in direct multi-@
    const rejected = await f.flow.send(f.makeSendInput('@advisor @frontend Check this in parallel'))
    expect(rejected.ok).toBe(false)

    // Execute direct multi-@ read-only with clean_brief!
    const gateA = Promise.withResolvers<void>()
    const gateS = Promise.withResolvers<void>()
    const started = new Set<string>()
    const receivedHandoffCount: Record<string, number> = {}

    harness.handler = (input) => {
      if (input.roleSlug === 'advisor') {
        receivedHandoffCount.advisor = input.promptEnvelope.handoffContext?.length ?? 0
        return {
          hold: gateA.promise,
          onStarted: () => started.add('advisor'),
          answer: 'Direct advisor fresh review',
        }
      }
      if (input.roleSlug === 'security') {
        receivedHandoffCount.security = input.promptEnvelope.handoffContext?.length ?? 0
        return {
          hold: gateS.promise,
          onStarted: () => started.add('security'),
          answer: 'Direct security fresh review',
        }
      }
      return undefined
    }

    const res = await f.flow.send(
      f.makeSendInput('@advisor @security Audit cache revocation independently', f.sessionId, true),
    )
    expect(res.ok).toBe(true)
    await vi.waitFor(() => expect([...started].toSorted()).toEqual(['advisor', 'security']), {
      timeout: 5_000,
    })
    gateA.resolve()
    gateS.resolve()
    await f.waitForIdle()

    expect(receivedHandoffCount.advisor).toBe(0)
    expect(receivedHandoffCount.security).toBe(0)

    const snap = f.db.conversationRepository.read(f.sessionId)
    const directFanoutRuns = snap.runs.filter((r) => Boolean(r.fanoutBatchId))
    expect(directFanoutRuns).toHaveLength(2)
    expect(directFanoutRuns[0]!.fanoutBatchId).toBe(directFanoutRuns[1]!.fanoutBatchId)
    expect(directFanoutRuns.every((r) => r.contextMode === 'clean_brief')).toBe(true)
  })

  it.each(['release', 'stop', 'workspace change'])(
    'persists a write decision with twelve busy slots and honors %s before dispatch',
    async (action) => {
      const f = await createFanoutFixture({
        gitRepo: true,
        leadPermissionMode: 'ask',
        extraRoles: [
          makeRole({ slug: 'editor', agentId: 'codex', capability: 'write', position: 2 }),
        ],
      })
      const busy: string[] = Array.from({ length: 12 }, () => randomUUID())
      const hold = Promise.withResolvers<void>()
      let turns = 0
      harness.handler = (input) => {
        if (busy.includes(input.sessionId)) return { hold: hold.promise, answer: 'Done' }
        if (input.roleId === LEAD_ROLE_ID && ++turns === 1)
          return {
            delegates: [{ roleSlug: 'editor', goal: 'Update README', doneCriteria: 'Check text' }],
          }
        return { answer: 'Done' }
      }
      const repo = f.db.conversationRepository
      expect((await f.flow.send(f.makeSendInput('Update README'))).ok).toBe(true)
      await vi.waitFor(
        () =>
          expect(repo.findPendingDelegationForSession(f.sessionId)?.approvalPrompt?.baseKind).toBe(
            'write_git',
          ),
        { timeout: 5000 },
      )
      const request = {
        sessionId: f.sessionId,
        delegationId: repo.findPendingDelegationForSession(f.sessionId)!.id,
        decision: 'allow_once',
        expectedPromptId: repo.findPendingDelegationForSession(f.sessionId)!.approvalPrompt!
          .promptId,
      } as const
      for (const id of busy)
        f.db.sessionRepository.create(
          { id, projectId: f.projectId, title: id, createdAt: new Date().toISOString() },
          {
            lead: { agentId: 'claude', model: null, effort: null, capability: 'read_only' },
            roles: [defaultBuiltInAdvisorRole('codex')],
          },
        )
      try {
        const sends = await Promise.all(busy.map((id) => f.flow.send(f.makeSendInput('Busy', id))))
        expect(sends.every((r) => r.ok)).toBe(true)
        await vi.waitFor(() => expect(harness.activeRunIds.size).toBe(12), { timeout: 5000 })
        expect(await f.flow.respondRoleDelegation(request)).toMatchObject({ ok: true })
        expect(repo.getRoleDelegation(request.delegationId)).toMatchObject({
          status: 'approved',
        })
        expect(repo.getRoleDelegation(request.delegationId)?.specialistRunId).toBeUndefined()
        expect((await f.flow.respondRoleDelegation(request)).ok).toBe(true)
        expect(harness.runs.filter((r) => r.roleSlug === 'editor')).toHaveLength(0)
        if (action === 'stop') f.flow.stop({ sessionId: f.sessionId })
        if (action === 'workspace change')
          await rm(join(f.directory, '.git'), { recursive: true, force: true })
      } finally {
        hold.resolve()
      }
      if (action === 'workspace change') {
        await vi.waitFor(
          () => {
            if (
              repo.getRoleDelegation(request.delegationId)?.approvalPrompt?.baseKind !==
              'write_non_git'
            )
              throw new Error('Expected reclassification')
          },
          { timeout: 5000 },
        )
        await f.flow.respondRoleDelegation({
          sessionId: f.sessionId,
          delegationId: request.delegationId,
          expectedPromptId: request.expectedPromptId,
          decision: 'allow_once',
        })
        if (repo.getRoleDelegation(request.delegationId)?.status !== 'awaiting_approval')
          throw new Error('Stale decision accepted')
        f.flow.stop({ sessionId: f.sessionId })
      }
      await f.waitForIdle()
      expect(repo.getRoleDelegation(request.delegationId)?.status).toBe(
        action === 'release' ? 'completed' : 'cancelled',
      )
      expect(harness.runs.filter((r) => r.roleSlug === 'editor')).toHaveLength(
        action === 'release' ? 1 : 0,
      )
      expect(harness.peakConcurrency).toBeLessThanOrEqual(12)
      expect(turns).toBe(action === 'release' ? 2 : 1)
    },
    20000,
  )

  it('enforces unified 12/8/4 global admission without starving foreground sessions, then drains remaining fan-out specialists', async () => {
    const f = await createFanoutFixture({
      leadAgent: 'claude',
      advisorAgent: 'codex',
      extraRoles: [
        makeRole({ slug: 'security', agentId: 'codex', capability: 'read_only', position: 2 }),
        makeRole({ slug: 'perf', agentId: 'agy', capability: 'read_only', position: 3 }),
      ],
    })
    const createdAt = new Date().toISOString()
    // 10 busy sibling foreground sessions leave min(12 - 10, 8 - 0) = 2 slots for background read-only fan-out
    // (total peak concurrency bounded by 12, with the 3rd specialist queued until capacity frees).
    const siblingSessionIds: string[] = Array.from({ length: 10 }, () => randomUUID())
    for (const [index, siblingId] of siblingSessionIds.entries()) {
      f.db.sessionRepository.create(
        { id: siblingId, projectId: f.projectId, title: `Busy Sibling ${index + 1}`, createdAt },
        {
          lead: { agentId: 'claude', model: null, effort: null },
          roles: [defaultBuiltInAdvisorRole('codex')],
        },
      )
    }

    const busyGates = siblingSessionIds.map(() => Promise.withResolvers<void>())
    const startedSiblings = new Set<string>()
    const startedSpecialists = new Set<string>()
    const specialistHold = Promise.withResolvers<void>()
    let leadTurns = 0

    harness.handler = (input) => {
      const siblingIndex = siblingSessionIds.indexOf(input.sessionId)
      if (siblingIndex >= 0) {
        return {
          hold: busyGates[siblingIndex]!.promise,
          onStarted: () => startedSiblings.add(input.sessionId),
          answer: `Sibling ${siblingIndex + 1} done.`,
        }
      }
      if (input.roleId === LEAD_ROLE_ID) {
        leadTurns += 1
        if (leadTurns === 1) {
          return {
            delegates: [
              { roleSlug: 'advisor', goal: 'g1', doneCriteria: 'd1' },
              { roleSlug: 'security', goal: 'g2', doneCriteria: 'd2' },
              { roleSlug: 'perf', goal: 'g3', doneCriteria: 'd3' },
            ],
            answer: 'Dispatching 3 checks under load.',
          }
        }
        return { answer: 'All 3 finished after load eased.' }
      }
      return {
        hold: specialistHold.promise,
        onStarted: () => {
          if (input.roleSlug) startedSpecialists.add(input.roleSlug)
        },
        answer: `${input.roleSlug} ok`,
      }
    }

    // Occupy 10 foreground operation slots in sibling sessions (2 global slots remain for background read-only).
    const siblingResults = await Promise.all(
      siblingSessionIds.map((siblingId) =>
        f.flow.send(f.makeSendInput('Long sibling work', siblingId)),
      ),
    )
    expect(siblingResults.every((r) => r.ok)).toBe(true)
    await vi.waitFor(() => expect(startedSiblings.size).toBe(10), { timeout: 5_000 })

    // Trigger 3-way read-only fan-out in main session while 10 foreground slots are occupied.
    const mainRes = await f.flow.send(f.makeSendInput('Fan out 3 checks under load'))
    expect(mainRes.ok).toBe(true)

    await vi.waitFor(() => expect(startedSpecialists.size).toBe(2), { timeout: 5_000 })
    // Give microtasks a brief tick to prove the 12-slot global cap holds at 2 active specialists (12 total ops).
    await new Promise((r) => setTimeout(r, 120))
    expect(startedSpecialists.size).toBe(2)
    expect(harness.peakConcurrency).toBeLessThanOrEqual(12)

    // Release the 10 busy sibling sessions -> 3rd fan-out specialist drains and Lead converges!
    for (const gate of busyGates) gate.resolve()
    await vi.waitFor(
      () => expect([...startedSpecialists].toSorted()).toEqual(['advisor', 'perf', 'security']),
      { timeout: 5_000 },
    )
    specialistHold.resolve()
    await f.waitForIdle()
    expect(leadTurns).toBe(2)
  }, 20_000)

  it('handles >3 KiB trailing <pact_needs_lead> / <pact_needs_user> via messageTail and converges concurrent double <pact_needs_lead> without deadlock', async () => {
    const f = await createFanoutFixture({
      leadAgent: 'claude',
      advisorAgent: 'codex',
      extraRoles: [
        makeRole({ slug: 'security', agentId: 'agy', capability: 'read_only', position: 2 }),
      ],
    })

    const longPadding = 'Detailed static audit evidence line.\n'.repeat(90) // >3.3 KiB (> 2048 chars!)
    let advisorAttempts = 0
    let securityAttempts = 0
    let silentLeadTurns = 0
    let normalLeadTurns = 0

    harness.handler = (input) => {
      if (input.roleId === LEAD_ROLE_ID) {
        if (input.delegationId) {
          silentLeadTurns += 1
          if (silentLeadTurns === 1) {
            return {
              answer: `${longPadding}<pact_lead_clarification>Use strict constant-time compare.</pact_lead_clarification>`,
            }
          }
          // 2nd silent Lead turn writes >3 KiB analysis then escalates to user!
          return {
            answer: `${longPadding}<pact_needs_user>{"question":"Require MFA re-prompt on token family revocation?","options":[{"label":"Require MFA","recommended":true},{"label":"Silent revoke"}]}</pact_needs_user>`,
          }
        }
        normalLeadTurns += 1
        if (normalLeadTurns === 1) {
          return {
            delegates: [
              { roleSlug: 'advisor', goal: 'Audit HMAC path', doneCriteria: 'd1' },
              { roleSlug: 'security', goal: 'Audit MFA policy', doneCriteria: 'd2' },
            ],
          }
        }
        return { answer: 'Merged after both clarifications converged.' }
      }
      if (input.roleSlug === 'advisor') {
        advisorAttempts += 1
        if (advisorAttempts === 1) {
          return {
            answer: `${longPadding}<pact_needs_lead>{"question":"Use constant-time compare for legacy hash?"}</pact_needs_lead>`,
          }
        }
        return { answer: 'Advisor done with constant-time compare.' }
      }
      if (input.roleSlug === 'security') {
        securityAttempts += 1
        if (securityAttempts === 1) {
          return {
            answer: `${longPadding}<pact_needs_lead>{"question":"Should family revocation require MFA?"}</pact_needs_lead>`,
          }
        }
        return { answer: 'Security done with MFA policy.' }
      }
      return undefined
    }

    const res = await f.flow.send(f.makeSendInput('Run 2 long-output checks that both need Lead'))
    expect(res.ok).toBe(true)

    let pendingUserDelId: string | undefined
    await vi.waitFor(
      () => {
        const page = f.db.conversationRepository.readPage({
          scope: 'messages',
          sessionId: f.sessionId,
        })
        if (page.scope !== 'messages') throw new Error('expected messages page')
        const pending = page.header.delegations?.find(
          (d) => d.clarification?.status === 'pending_user',
        )
        expect(pending).toBeTruthy()
        pendingUserDelId = pending?.id
        expect(silentLeadTurns).toBe(2)
      },
      { timeout: 5_000, interval: 25 },
    )
    expect(normalLeadTurns).toBe(1)

    const ansRes = await f.flow.respondRoleDelegation({
      sessionId: f.sessionId,
      delegationId: pendingUserDelId!,
      decision: 'answer_clarification',
      answer: 'Require MFA',
    })
    expect(ansRes.ok).toBe(true)

    await f.waitForIdle()
    expect(advisorAttempts).toBe(2)
    expect(securityAttempts).toBe(2)
    expect(normalLeadTurns).toBe(2)
  }, 20_000)

  it.each([27, 100])(
    'executes %i independent checks once with one resume per batch and no quota prompt',
    async (total) => {
      const f = await createFanoutFixture({ leadAgent: 'claude', advisorAgent: 'codex' })
      let submitted = 0
      let priorReport: NonNullable<
        AgentRunInput['promptEnvelope']['delegationResolution']
      >['reportRef']
      let priorText: string | undefined
      let previousHandle: unknown
      let oldRejected = false
      let indexedText: string | undefined
      let firstText: string | undefined
      const tail = 'REPORT_ONLY_TAIL'
      harness.handler = (input) => {
        if (input.roleId !== LEAD_ROLE_ID)
          return { answer: 'Finding recorded at source.txt:3 ' + 'evidence '.repeat(200) + tail }
        if (submitted === total)
          return {
            answer: 'All results checked',
            onRun: () => {
              const reader = input.host!.workflow!.sourceReader!
              const encoded = serializeAgentPromptEnvelope(input.promptEnvelope, (t) =>
                reader.navigation(t, 'sourceReference'),
              )
              const lookup = reader.navigation({ source: 'handoff_sources' }, 'sourceReference')
              if (!encoded.includes(JSON.stringify(lookup))) throw new Error('Missing report index')
              let page = reader.read(lookup).page
              for (let count = 0; count < 32; count++) {
                const index: {
                  items: Array<{ documents: Array<{ source: { id: string }; read: unknown }> }>
                } = JSON.parse(page.text)
                const found = index.items
                  .flatMap((row) => row.documents)
                  .find((doc) => doc.source.id === priorReport?.id)
                if (found) {
                  indexedText = reader.read(found.read).page.text
                  break
                }
                if (!page.nextRead) break
                page = reader.read(page.nextRead).page
              }
              try {
                reader.read(previousHandle)
              } catch {
                oldRejected = true
              }
              priorText = input.host!.workflow!.sourceReader!.read({
                ...input.promptEnvelope.sourceGrant,
                document: priorReport,
                offset: 0,
              }).page.text
            },
          }
        if (!priorReport && input.promptEnvelope.delegationResolutions) {
          priorReport = input.promptEnvelope.delegationResolutions[0]?.reportRef
          const reader = input.host!.workflow!.sourceReader!
          const serialized = serializeAgentPromptEnvelope(input.promptEnvelope, (t) =>
            reader.navigation(t, 'sourceReference'),
          )
          const handle = reader.navigation(
            { source: 'document', document: priorReport! },
            'sourceReference',
          )
          if (!serialized.includes('"reportRead":' + JSON.stringify(handle)))
            throw new Error('Missing report read')
          previousHandle = handle
          firstText = reader.read(handle).page.text
        }
        return {
          delegates: Array.from({ length: Math.min(16, total - submitted) }, () => ({
            roleSlug: 'advisor',
            goal: 'Check ' + ++submitted,
            doneCriteria: 'Report evidence',
          })),
        }
      }
      expect((await f.flow.send(f.makeSendInput('Check independent sources'))).ok).toBe(true)
      await vi.waitFor(
        () =>
          expect(
            harness.runs.filter(
              (r) => r.roleId === LEAD_ROLE_ID && r.runPurpose !== 'incremental_triage',
            ),
          ).toHaveLength(1 + Math.ceil(total / 16)),
        { timeout: 45000 },
      )
      await f.waitForIdle()
      const entries = f.db.conversationRepository.listDelegationsForSession(f.sessionId, total)
      expect(entries).toHaveLength(total)
      expect(new Set(entries.map((e) => e.goal)).size).toBe(total)
      expect(entries.every((e) => e.status === 'completed' && !e.approvalPrompt)).toBe(true)
      expect(harness.runs.filter((r) => r.roleId !== LEAD_ROLE_ID)).toHaveLength(total)
      expect(harness.peakConcurrency).toBeLessThanOrEqual(6)
      const preparations = f.readiness.mock.calls.filter(([, agents]) => agents?.includes('codex'))
      expect(preparations).toHaveLength(total)
      expect(priorText).toContain(tail)
      expect(firstText).toContain(tail)
      expect(indexedText).toContain(tail)
      expect(oldRejected).toBe(true)
      expect(JSON.stringify(previousHandle).length).toBeLessThan(100)
      const reportCount = f.db.drizzle.get<{ total: number }>(
        sql`SELECT count(*) AS total FROM conversation_run_source_refs ref JOIN conversation_messages m ON m.id=ref.source_message_id JOIN agent_runs a ON a.id=m.run_id WHERE a.delegation_id IS NOT NULL AND m.role='assistant' AND ref.batch_id IS NULL`,
      )
      expect(reportCount?.total).toBe(total)
      const resumes = harness.runs
        .filter((r) => r.roleId === LEAD_ROLE_ID && r.runPurpose !== 'incremental_triage')
        .slice(1)
      for (const [idx, run] of resumes.entries()) {
        const envelope = run.promptEnvelope
        const results = envelope.delegationResolutions!
        expect(results).toHaveLength(Math.min(16, total - idx * 16))
        const serialized = serializeAgentPromptEnvelope(envelope)
        expect(serialized).not.toMatch(
          /remainingQuota|readOnlyLimit|writeLimit|"delegationResolution":/,
        )
        expect(serialized).toContain('address remaining work')
        expect(serialized).toContain('By default, use delegate_role for substantive work')
        expect(
          serializeAgentPromptEnvelope(envelope, undefined, { omitCompactRoster: true }),
        ).not.toContain('delegate_role')
        expect(serialized).toContain('Respect user instructions, skips and declines')
        expect(serialized).not.toContain(tail)
        expect(
          envelope.handoffContext?.filter((entry) => entry.speaker === 'codex') ?? [],
        ).toHaveLength(0)
        for (const item of results) expect(serialized.split(item.delegationId)).toHaveLength(2)
        const ledger = results[0]!.microLedger ?? ''
        expect(Buffer.byteLength(ledger)).toBeLessThanOrEqual(2048)
        expect(ledger.length === 0).toBe(idx === 0)
        expect(ledger).toContain(idx === 0 ? '' : '#' + idx * 16 + ' ')
        expect(ledger).not.toContain('#' + (idx * 16 + 1) + ' ')
      }
      harness.handler = () => ({ answer: 'Follow-up complete.' })
      await f.flow.send(f.makeSendInput('Continue from the last summary'))
      await f.waitForIdle()
      const follow = harness.runs.at(-1)!
      expect(follow.roleId).toBe(LEAD_ROLE_ID)
      expect(
        follow.promptEnvelope.handoffContext?.filter((entry) => entry.speaker === 'codex') ?? [],
      ).toHaveLength(0)
      expect(serializeAgentPromptEnvelope(follow.promptEnvelope)).not.toContain(tail)
      expect(f.db.conversationRepository.sourceDocumentAuthorized(follow.runId, priorReport!)).toBe(
        false,
      )
    },
    60000,
  )

  it('converges fan-out batches when one sibling declines and resumes Lead through the single barrier funnel', async () => {
    const f = await createFanoutFixture({
      leadAgent: 'claude',
      advisorAgent: 'claude',
      extraRoles: [
        makeRole({ slug: 'perf', agentId: 'claude', capability: 'read_only', position: 2 }),
        makeRole({ slug: 'triage', agentId: 'claude', capability: 'read_only', position: 3 }),
        makeRole({ slug: 'docs', agentId: 'claude', capability: 'read_only', position: 4 }),
      ],
    })

    const roleCycle = ['advisor', 'perf', 'triage', 'docs'] as const
    let leadTurns = 0
    harness.handler = (input) => {
      if (input.roleId === LEAD_ROLE_ID) {
        leadTurns += 1
        if (leadTurns === 1) {
          return {
            delegates: Array.from({ length: 16 }, (_, idx) => ({
              roleSlug: roleCycle[idx % roleCycle.length]!,
              goal: `Check ${idx + 1}`,
              doneCriteria: `d${idx + 1}`,
            })),
          }
        }
        if (leadTurns === 2) {
          return {
            delegates: [
              { roleSlug: 'advisor', goal: 'Check 17', doneCriteria: 'd17' },
              { roleSlug: 'perf', goal: 'Check 18', doneCriteria: 'd18' },
              { roleSlug: 'triage', goal: 'Check 19', doneCriteria: 'd19' },
              { roleSlug: 'docs', goal: 'Check 20', doneCriteria: 'd20' },
            ],
          }
        }
        if (leadTurns === 3) {
          return {
            delegates: [
              { roleSlug: 'triage', goal: 'Follow-up triage', doneCriteria: 'd21' },
              { roleSlug: 'docs', goal: 'Follow-up docs', doneCriteria: 'd22' },
            ],
            // Only approval prompts can be declined. The other sibling asks for clarification.
            onDelegated: (runId) => {
              const repo = f.db.conversationRepository
              const docs = repo
                .listDelegationsForParentRun(runId)
                .find((row) => row.targetRoleSlug === 'docs')!
              repo.prepareDelegationApproval(docs.id, false)
            },
          }
        }
        return { answer: 'Converged after declined sibling.' }
      }
      if (
        leadTurns === 3 &&
        input.promptEnvelope.message.content.includes('Goal: Follow-up') &&
        !input.promptEnvelope.message.content.includes('Resolved clarification')
      )
        return {
          answer:
            '<pact_needs_lead>{"question":"Which period?","needsUserDecision":true}</pact_needs_lead>',
        }
      return { answer: `${input.roleSlug} done` }
    }

    const res = await f.flow.send(f.makeSendInput('Run parallel read-only Claude checks'))
    expect(res.ok).toBe(true)

    let awaitingTriageId: string | undefined
    let awaitingDocsId: string | undefined
    await vi.waitFor(
      () => {
        const page = f.db.conversationRepository.readPage({
          scope: 'messages',
          sessionId: f.sessionId,
        })
        if (page.scope !== 'messages') throw new Error('expected messages page')
        const awaitingTriage = page.header.delegations?.find(
          (d) => d.targetRoleSlug === 'triage' && d.status === 'awaiting_approval',
        )
        const awaitingDocs = page.header.delegations?.find(
          (d) => d.targetRoleSlug === 'docs' && d.status === 'awaiting_approval',
        )
        expect(awaitingTriage).toBeTruthy()
        expect(awaitingDocs).toBeTruthy()
        awaitingTriageId = awaitingTriage?.id
        awaitingDocsId = awaitingDocs?.id
      },
      { timeout: 15_000, interval: 25 },
    )

    const approveRes = await f.flow.respondRoleDelegation({
      sessionId: f.sessionId,
      delegationId: awaitingTriageId!,
      decision: 'answer_clarification',
      answer: 'First quarter',
    })
    expect(approveRes.ok).toBe(true)
    const declineRes = await f.flow.respondRoleDelegation({
      sessionId: f.sessionId,
      delegationId: awaitingDocsId!,
      expectedPromptId: f.db.conversationRepository.getRoleDelegation(awaitingDocsId!)!
        .approvalPrompt!.promptId,
      decision: 'decline',
    })
    expect(declineRes.ok).toBe(true)

    await f.waitForIdle()
    expect(leadTurns).toBe(4)
    const resumeLeadRun = harness.runs.findLast((r) => r.roleId === LEAD_ROLE_ID)!
    expect(resumeLeadRun.promptEnvelope.delegationResolutions).toHaveLength(2)
    expect(
      resumeLeadRun.promptEnvelope.delegationResolutions?.find((r) => r.targetRoleSlug === 'docs')
        ?.status,
    ).toBe('declined')
  }, 25_000)

  it('auto-retries transient Lead resume prep_error once and supports CAS retry_resume on persistent failure', async () => {
    const f = await createFanoutFixture({
      leadAgent: 'claude',
      advisorAgent: 'codex',
      extraRoles: [
        makeRole({ slug: 'security', agentId: 'agy', capability: 'read_only', position: 2 }),
      ],
    })

    // Fail the initial Lead resume prep AND the 1-time silent auto-retry (2 failures total) so
    // resumeFailureReason persists, then succeed on explicit CAS retry_resume.
    const originalInspect = vi.spyOn(f.preparation, 'inspectReadiness')
    let leadResumeFailuresRemaining = 2
    originalInspect.mockImplementation(async (_opts, agents) => {
      if (
        agents &&
        agents.length === 1 &&
        agents[0] === 'claude' &&
        harness.runs.some((r) => r.roleSlug === 'advisor') &&
        leadResumeFailuresRemaining > 0
      ) {
        leadResumeFailuresRemaining -= 1
        return {
          ok: false as const,
          error: {
            code: 'RUNTIME_UNAVAILABLE' as const,
            message: 'Simulated transient Lead readiness failure',
          },
        }
      }
      return {
        ok: true as const,
        value: {
          firstUse: false,
          agents: (['claude', 'codex', 'agy'] as const).map((agentId) => ({
            agentId,
            executablePath: process.execPath,
            state: 'ready' as const,
            checkedAt: new Date().toISOString(),
          })),
        },
      }
    })

    let leadTurns = 0
    harness.handler = (input) => {
      if (input.roleId === LEAD_ROLE_ID) {
        leadTurns += 1
        if (leadTurns === 1) {
          return {
            delegates: [
              { roleSlug: 'advisor', goal: 'Audit A', doneCriteria: 'd1' },
              { roleSlug: 'security', goal: 'Audit B', doneCriteria: 'd2' },
            ],
          }
        }
        return { answer: 'Resumed after CAS retry_resume.' }
      }
      return { answer: `${input.roleSlug} ok` }
    }

    const sendRes = await f.flow.send(f.makeSendInput('Run 2 checks with failing Lead resume'))
    expect(sendRes.ok).toBe(true)

    let failedDelegationId: string | undefined
    await vi.waitFor(
      () => {
        const page = f.db.conversationRepository.readPage({
          scope: 'messages',
          sessionId: f.sessionId,
        })
        if (page.scope !== 'messages') throw new Error('expected messages page')
        const failed = page.header.delegations?.find((d) => Boolean(d.resumeFailedAt))
        expect(failed?.resumeFailureReason).toContain('Simulated transient Lead readiness failure')
        failedDelegationId = failed?.id
      },
      { timeout: 8_000, interval: 50 },
    )
    expect(leadTurns).toBe(1)
    expect(leadResumeFailuresRemaining).toBe(0)

    // CAS retry_resume clears resumeFailedAt and resumes Lead exactly once.
    const retryRes = await f.flow.respondRoleDelegation({
      sessionId: f.sessionId,
      delegationId: failedDelegationId!,
      decision: 'retry_resume',
    })
    expect(retryRes.ok).toBe(true)

    await f.waitForIdle()
    expect(leadTurns).toBe(2)

    // Second retry_resume after Lead already resumed must return idempotent already_resumed without re-launching Lead.
    const secondRetry = await f.flow.respondRoleDelegation({
      sessionId: f.sessionId,
      delegationId: failedDelegationId!,
      decision: 'retry_resume',
    })
    expect(secondRetry.ok).toBe(true)
    await f.waitForIdle()
    expect(leadTurns).toBe(2)
  }, 15_000)

  it('clears stale resumeFailedAt on new user turn and rejects cross-turn zombie retry_resume', async () => {
    const f = await createFanoutFixture({
      leadAgent: 'claude',
      advisorAgent: 'codex',
    })
    let failLeadResume = true
    vi.spyOn(f.preparation, 'inspectReadiness').mockImplementation(async (_signal, agents) => {
      if (
        failLeadResume &&
        agents?.length === 1 &&
        agents[0] === 'claude' &&
        harness.runs.some((r) => r.roleSlug === 'advisor')
      ) {
        return {
          ok: false as const,
          error: { code: 'RUNTIME_UNAVAILABLE' as const, message: 'Lead offline during resume' },
        }
      }
      return {
        ok: true as const,
        value: {
          firstUse: false,
          agents: (['claude', 'codex', 'agy'] as const).map((agentId) => ({
            agentId,
            executablePath: process.execPath,
            state: 'ready' as const,
            checkedAt: new Date().toISOString(),
          })),
        },
      }
    })
    let leadTurns = 0
    harness.handler = (input) => {
      if (input.roleId === LEAD_ROLE_ID) {
        leadTurns += 1
        if (leadTurns === 1) {
          return {
            delegates: [{ roleSlug: 'advisor', goal: 'Check API', doneCriteria: 'Done' }],
          }
        }
        return { answer: 'New user turn completed.' }
      }
      return { answer: 'Advisor checked API.' }
    }

    expect((await f.flow.send(f.makeSendInput('First turn with failing resume'))).ok).toBe(true)
    let failedId: string | undefined
    await vi.waitFor(
      () => {
        const page = f.db.conversationRepository.readPage({
          scope: 'messages',
          sessionId: f.sessionId,
        })
        if (page.scope !== 'messages') throw new Error('expected messages page')
        const failed = page.header.delegations?.find((d) => Boolean(d.resumeFailedAt))
        expect(failed).toBeTruthy()
        failedId = failed?.id
      },
      { timeout: 8_000, interval: 50 },
    )

    // User sends a new message instead of retrying old batch -> clears stale resumeFailedAt.
    failLeadResume = false
    expect((await f.flow.send(f.makeSendInput('Move on to a new topic'))).ok).toBe(true)
    await f.waitForIdle()
    expect(leadTurns).toBe(2)

    const pageAfter = f.db.conversationRepository.readPage({
      scope: 'messages',
      sessionId: f.sessionId,
    })
    if (pageAfter.scope !== 'messages') throw new Error('expected messages page')
    expect(pageAfter.header.delegations?.some((d) => Boolean(d.resumeFailedAt))).toBe(false)

    // Attempting zombie retry_resume against the old delegation must fail with CONFLICT.
    const zombieRetry = await f.flow.respondRoleDelegation({
      sessionId: f.sessionId,
      delegationId: failedId!,
      decision: 'retry_resume',
    })
    expect(zombieRetry.ok).toBe(false)
    expect(leadTurns).toBe(2)
  }, 15_000)

  it('M2: inherits session permissionMode for non-frozen roleReadOnly, detects Layer 3 Git dirty changes, and settles explicit-tag-only outcomeKind (done/partial/blocked)', async () => {
    const f = await createFanoutFixture({
      leadAgent: 'claude',
      advisorAgent: 'codex',
      gitRepo: true,
      leadPermissionMode: 'full',
      extraRoles: [
        makeRole({ slug: 'triage', agentId: 'claude', capability: 'read_only', position: 2 }),
        makeRole({ slug: 'perf', agentId: 'agy', capability: 'read_only', position: 3 }),
        makeRole({ slug: 'auditor', agentId: 'codex', capability: 'read_only', position: 4 }),
      ],
    })

    let leadTurns = 0
    let resumeResolutions: AgentRunInput['promptEnvelope']['delegationResolutions']
    const observedSpecialists: Array<{
      slug: string
      permissionMode: string | undefined
      strictFrozenReadOnly: boolean | undefined
      hasRequestPermission: boolean
    }> = []
    let askModePerfDecline = false

    harness.handler = (input) => {
      if (input.roleId === LEAD_ROLE_ID) {
        leadTurns += 1
        if (leadTurns === 1) {
          return {
            delegates: [
              { roleSlug: 'advisor', goal: 'Check staging API', doneCriteria: 'Cite response' },
              { roleSlug: 'triage', goal: 'Inspect trace cache', doneCriteria: 'Summarize traces' },
              { roleSlug: 'perf', goal: 'Measure query timing', doneCriteria: 'Report timing' },
              { roleSlug: 'auditor', goal: 'Check trace coverage', doneCriteria: 'List gaps' },
            ],
          }
        }
        if (leadTurns === 3) {
          return {
            delegates: [
              { roleSlug: 'perf', goal: 'Measure query timing under ask', doneCriteria: 'Report' },
            ],
          }
        }
        resumeResolutions =
          input.promptEnvelope.delegationResolutions ??
          (input.promptEnvelope.delegationResolution
            ? [input.promptEnvelope.delegationResolution]
            : undefined)
        return { answer: 'Synthesized honest outcomes.' }
      }
      if (!askModePerfDecline) {
        observedSpecialists.push({
          slug: input.roleSlug ?? '',
          permissionMode: input.permissionMode,
          strictFrozenReadOnly: input.strictFrozenReadOnly,
          hasRequestPermission: Boolean(input.host?.interactions?.requestPermission),
        })
      }
      if (input.roleSlug === 'advisor') {
        return {
          answer:
            'Missing staging credentials; cannot verify live endpoint.\n<pact_outcome status="blocked" reason="Missing staging credentials"/>',
        }
      }
      if (input.roleSlug === 'triage') {
        return {
          onRun: async (runInput) => {
            // Simulate a read-only diagnostic script writing a stray file inside the Git repo.
            await writeFile(join(runInput.cwd, 'docs-trace-cache.log'), 'trace-data\n', 'utf8')
          },
          answer: 'Traces inspected cleanly.',
        }
      }
      if (input.roleSlug === 'auditor') {
        return {
          answer:
            'Checked primary traces; secondary trace archive was truncated.\n<pact_outcome status="partial" reason="Secondary trace archive truncated"/>',
        }
      }
      if (!askModePerfDecline) {
        return { answer: 'Metrics collected under Full access.' }
      }
      // Under Ask mode, @perf declines a permission prompt without an explicit <pact_outcome/> tag ->
      // settles as neutral 'done' (never silently downgraded to 'partial') while still recording the denial fact.
      return {
        onStarted: async (runInput) => {
          const permPromise = runInput.host?.interactions?.requestPermission?.(
            {
              title: 'Run diagnostic command',
              detail: 'git log -n 5',
              actions: [
                { id: 'decline', label: 'Decline', kind: 'decline' },
                { id: 'allow', label: 'Allow', kind: 'allow' },
              ],
            },
            new AbortController().signal,
          )
          await vi.waitFor(
            async () => {
              const res = await f.flow.load({
                scope: 'messages',
                sessionId: f.sessionId,
              })
              expect(res.ok).toBe(true)
              if (!res.ok || res.value.scope !== 'messages') throw new Error('expected messages')
              const pending = res.value.header.pendingNativeInteractions?.find(
                (item) => item.agentId === 'agy',
              )
              expect(pending).toBeTruthy()
              void f.flow.respondNativePermission({
                operationId: runInput.runId,
                permissionId: pending!.request.id,
                decision: 'decline',
              })
            },
            { timeout: 5_000, interval: 10 },
          )
          await permPromise
        },
        answer: 'Status: Partial\nCommand was declined, used cached metrics instead.',
      }
    }

    expect((await f.flow.send(f.makeSendInput('Run M2 honest read-only fanout'))).ok).toBe(true)
    await f.waitForIdle()
    expect(leadTurns).toBe(2)

    // Non-frozen custom read-only roles inherit 'full' permissionMode with strictFrozenReadOnly === false
    // and never expose requestPermission under Full access (M4 zero-approval invariant).
    expect(observedSpecialists).toHaveLength(4)
    for (const s of observedSpecialists) {
      expect(s.permissionMode).toBe('full')
      expect(s.strictFrozenReadOnly).toBe(false)
      expect(s.hasRequestPermission).toBe(false)
    }

    // Verify persisted outcomes & Layer 3 Git dirty diff + tag stripped from resultSummary
    const delegations = f.db.conversationRepository.listDelegationsForSession(f.sessionId)
    const advisorDel = f.db.conversationRepository.getRoleDelegation(
      delegations.find((d) => d.targetRoleSlug === 'advisor')!.id,
    )!
    const triageDel = f.db.conversationRepository.getRoleDelegation(
      delegations.find((d) => d.targetRoleSlug === 'triage')!.id,
    )!
    const perfDel = f.db.conversationRepository.getRoleDelegation(
      delegations.find((d) => d.targetRoleSlug === 'perf')!.id,
    )!
    const auditorDel = f.db.conversationRepository.getRoleDelegation(
      delegations.find((d) => d.targetRoleSlug === 'auditor')!.id,
    )!
    expect(advisorDel.outcomeKind).toBe('blocked')
    expect(advisorDel.resultSummary).not.toContain('<pact_outcome')
    expect(triageDel.outcomeKind).toBe('done')
    expect(triageDel.repoModifiedPaths).toContain('docs-trace-cache.log')
    expect(perfDel.outcomeKind).toBe('done')
    expect(auditorDel.outcomeKind).toBe('partial')
    expect(auditorDel.resultSummary).not.toContain('<pact_outcome')

    // Verify Lead received outcomeKind + repoModifiedPaths in delegationResolutions
    expect(resumeResolutions?.find((r) => r.targetRoleSlug === 'advisor')?.outcomeKind).toBe(
      'blocked',
    )
    expect(resumeResolutions?.find((r) => r.targetRoleSlug === 'perf')?.outcomeKind).toBe('done')
    expect(resumeResolutions?.find((r) => r.targetRoleSlug === 'auditor')?.outcomeKind).toBe(
      'partial',
    )
    const triageRes = resumeResolutions?.find((r) => r.targetRoleSlug === 'triage')
    expect(triageRes?.outcomeKind).toBe('done')
    expect(triageRes?.repoModifiedPaths).toContain('docs-trace-cache.log')
    expect(triageRes?.repoModifiedCount).toBeGreaterThanOrEqual(1)

    // Phase B: under Ask mode, a declined permission prompt stays durably recorded in journal while
    // outcomeKind remains neutral 'done' without an explicit <pact_outcome/> tag.
    askModePerfDecline = true
    f.db.sessionRepository.savePermission({
      sessionId: f.sessionId,
      agentId: 'claude',
      mode: 'ask',
      expectedRevision: f.db.sessionRepository.find(f.sessionId)!.settingsRevision,
      confirmedFullAccess: false,
    })
    expect((await f.flow.send(f.makeSendInput('Run @perf under Ask mode'))).ok).toBe(true)
    await f.waitForIdle()
    expect(leadTurns).toBe(4)
    const askPerfDel = f.db.conversationRepository
      .listDelegationsForSession(f.sessionId)
      .filter((d) => d.targetRoleSlug === 'perf')
      .map((d) => f.db.conversationRepository.getRoleDelegation(d.id)!)
      .find((d) => d.id !== perfDel.id)!
    expect(askPerfDel.outcomeKind).toBe('done')
    expect(
      f.db.conversationRepository.readPersistedRunAuditEvidence(askPerfDel.specialistRunId!)
        .permissionDeniedCount,
    ).toBe(1)
    expect(resumeResolutions?.find((r) => r.targetRoleSlug === 'perf')?.outcomeKind).toBe('done')
  }, 15_000)

  it('runs 16-member fan-out under 12/8/4 foreground reserve, enforces skip_queued CAS + non-ban, fits 64 KiB patch & 8 KiB batch projection, and preserves Lead warm adapter', async () => {
    const f = await createFanoutFixture({
      leadAgent: 'claude',
      advisorAgent: 'codex',
      extraRoles: [
        makeRole({ slug: 'security', agentId: 'codex', capability: 'read_only', position: 2 }),
        makeRole({ slug: 'perf', agentId: 'agy', capability: 'read_only', position: 3 }),
        makeRole({ slug: 'reviewer', agentId: 'claude', capability: 'read_only', position: 4 }),
      ],
    })
    const createdAt = new Date().toISOString()
    const fgSessions: string[] = [randomUUID(), randomUUID()]
    for (const [idx, sid] of fgSessions.entries()) {
      f.db.sessionRepository.create(
        { id: sid, projectId: f.projectId, title: `FG ${idx + 1}`, createdAt },
        {
          lead: { agentId: 'claude', model: null, effort: null },
          roles: [defaultBuiltInAdvisorRole('codex')],
        },
      )
    }

    const roleSlugs = ['advisor', 'security', 'perf', 'reviewer'] as const
    const specialistHold = Promise.withResolvers<void>()
    const fgHold = Promise.withResolvers<void>()
    let activeBg = 0
    let peakBg = 0
    let startedFg = 0
    let leadTurns = 0
    let resumeResolutions: AgentRunInput['promptEnvelope']['delegationResolutions']

    harness.handler = (input) => {
      if (fgSessions.includes(input.sessionId)) {
        return {
          hold: fgHold.promise,
          onStarted: () => {
            startedFg += 1
          },
          answer: 'FG ok',
        }
      }
      if (input.roleId === LEAD_ROLE_ID) {
        leadTurns += 1
        if (leadTurns === 1) {
          return {
            delegates: Array.from({ length: 16 }, (_, idx) => ({
              roleSlug: roleSlugs[idx % roleSlugs.length]!,
              goal: `并发审计任务 #${idx + 1}：` + '核查跨进程调度与持久层不变量边界'.repeat(4),
              doneCriteria: `返回简洁结论 #${idx + 1}`,
            })),
            answer: 'Dispatching 16 independent read-only checks.',
          }
        }
        resumeResolutions = input.promptEnvelope.delegationResolutions
        return { answer: 'Synthesized all 16 checks cleanly.' }
      }
      return {
        hold: specialistHold.promise,
        onStarted: () => {
          activeBg += 1
          if (activeBg > peakBg) peakBg = activeBg
        },
        onRun: () => {
          void specialistHold.promise.finally(() => {
            activeBg = Math.max(0, activeBg - 1)
          })
        },
        answer: `Verified ${input.roleSlug} scope cleanly.`,
      }
    }

    const mainRes = await f.flow.send(f.makeSendInput('Run 16-member read-only audit'))
    expect(mainRes.ok).toBe(true)

    // The per-session ceiling still leaves 10 queued.
    await vi.waitFor(() => expect(peakBg).toBe(6), { timeout: 4_000 })
    await new Promise((r) => setTimeout(r, 120))
    expect(peakBg).toBe(6)

    // Foreground requests can start alongside the six specialists.
    const fgResults = await Promise.all(
      fgSessions.map((sid) => f.flow.send(f.makeSendInput('Urgent foreground task', sid))),
    )
    expect(fgResults.every((r) => r.ok)).toBe(true)
    await vi.waitFor(() => expect(startedFg).toBe(2), { timeout: 3_000 })
    expect(harness.peakConcurrency).toBeLessThanOrEqual(8)

    // 3. Inspect live header fanoutBatch (<= 8 KiB) & wire patch (<= 64 KiB).
    const livePage = await f.flow.load({ scope: 'messages', sessionId: f.sessionId })
    expect(livePage.ok).toBe(true)
    if (!livePage.ok || livePage.value.scope !== 'messages')
      throw new Error('expected messages page')
    const liveBatch = livePage.value.header.fanoutBatch
    expect(liveBatch).toBeDefined()
    expect(liveBatch!.members).toHaveLength(16)
    expect(Buffer.byteLength(JSON.stringify(liveBatch), 'utf8')).toBeLessThanOrEqual(
      MAX_FANOUT_BATCH_PROJECTION_BYTES,
    )
    const livePatch = f.db.conversationRepository.metadataPatch(f.sessionId)
    expect(Buffer.byteLength(JSON.stringify(livePatch), 'utf8')).toBeLessThanOrEqual(
      CONVERSATION_PATCH_BYTES,
    )

    // 4. skip_queued succeeds on a queued sibling and rejects on an already-running sibling.
    const runningMember = liveBatch!.members.find((m) => m.status === 'running')!
    const queuedMember = liveBatch!.members.find((m) => m.canSkip)!
    const illegalSkip = await f.flow.respondRoleDelegation({
      sessionId: f.sessionId,
      delegationId: runningMember.delegationId,
      decision: 'skip_queued',
    })
    expect(illegalSkip).toMatchObject({ ok: false, error: { code: 'CONFLICT' } })

    const skippedRes = await f.flow.respondRoleDelegation({
      sessionId: f.sessionId,
      delegationId: queuedMember.delegationId,
      decision: 'skip_queued',
    })
    expect(skippedRes.ok).toBe(true)
    const skippedRow = f.db.conversationRepository.getRoleDelegation(queuedMember.delegationId)!
    expect(skippedRow.status).toBe('declined')
    expect(skippedRow.declineCode).toBe(USER_SKIPPED_QUEUED_REASON)
    expect(skippedRow.specialistRunId).toBeUndefined()

    // 5. Release holds -> remaining 15 siblings finish and converge into 1 Lead synthesis turn with all 16 resolutions.
    fgHold.resolve()
    specialistHold.resolve()
    await f.waitForIdle()
    expect(leadTurns).toBe(2)
    expect(resumeResolutions).toHaveLength(16)
    expect(
      resumeResolutions?.find((r) => r.delegationId === queuedMember.delegationId)?.status,
    ).toBe('declined')
  }, 20_000)

  it('continues read-only batches past twenty without overriding edit limits and uses indexed SQLite query plans on historical fixtures', async () => {
    const f = await createFanoutFixture({
      leadAgent: 'claude',
      advisorAgent: 'codex',
      extraRoles: [
        makeRole({ slug: 'security', agentId: 'codex', capability: 'read_only', position: 2 }),
        makeRole({ slug: 'perf', agentId: 'agy', capability: 'read_only', position: 3 }),
      ],
    })
    const roles = ['advisor', 'security', 'perf'] as const
    let leadTurns = 0
    harness.handler = (input) => {
      if (input.roleId === LEAD_ROLE_ID) {
        leadTurns += 1
        if (leadTurns === 1) {
          return {
            delegates: Array.from({ length: 16 }, (_, idx) => ({
              roleSlug: roles[idx % roles.length]!,
              goal: `Batch 1 #${idx + 1}`,
              doneCriteria: `d${idx + 1}`,
            })),
          }
        }
        if (leadTurns === 2) {
          return {
            delegates: Array.from({ length: 4 }, (_, idx) => ({
              roleSlug: roles[idx % roles.length]!,
              goal: `Batch 2 #${idx + 1}`,
              doneCriteria: `d${17 + idx}`,
            })),
          }
        }
        if (leadTurns === 3) {
          return {
            delegates: [
              { roleSlug: 'advisor', goal: 'Over limit #21', doneCriteria: 'd21' },
              { roleSlug: 'security', goal: 'Over limit #22', doneCriteria: 'd22' },
              { roleSlug: 'perf', goal: 'Over limit #23', doneCriteria: 'd23' },
            ],
          }
        }
        return { answer: 'All 23 delegations completed.' }
      }
      return { answer: `${input.roleSlug} ok` }
    }

    expect((await f.flow.send(f.makeSendInput('Test batch limit reclassification'))).ok).toBe(true)

    await vi.waitFor(() => expect(leadTurns).toBe(4), { timeout: 25_000 })
    expect(f.db.sessionRepository.readDelegationPolicy(f.sessionId).delegationLimitDisabled).toBe(
      false,
    )
    await f.waitForIdle()
    expect(leadTurns).toBe(4)
    const allCompleted = f.db.conversationRepository
      .listDelegationsForSession(f.sessionId)
      .filter((d) => d.status === 'completed')
    expect(allCompleted).toHaveLength(23)

    // EXPLAIN QUERY PLAN verification on key hot queries (indexed access, zero full scans on primary hot lookups).
    const planDetails = (query: ReturnType<typeof sql>): string[] =>
      f.db.drizzle
        .all<{ detail: string }>(sql`EXPLAIN QUERY PLAN ${query}`)
        .map((row) => row.detail)

    const batchPlan = planDetails(
      sql`SELECT id FROM role_delegations WHERE session_id = ${f.sessionId} AND fanout_batch_id = 'batch-x' ORDER BY turn_sequence_ordinal ASC`,
    )
    expect(batchPlan.some((line) => /SEARCH role_delegations USING INDEX/u.test(line))).toBe(true)

    const ledgerPlan = planDetails(
      sql`SELECT goal,result_summary FROM role_delegations WHERE session_id = ${f.sessionId} AND root_user_message_id = ${allCompleted[0]!.rootUserMessageId} AND turn_sequence_ordinal < 21 ORDER BY turn_sequence_ordinal DESC LIMIT 16`,
    )
    expect(ledgerPlan.join(' ')).toContain('role_delegations_session_root_ordinal_idx')
    expect(ledgerPlan.join(' ')).not.toContain('TEMP B-TREE')
    const quotaPlan = planDetails(
      sql`SELECT count(*) FROM role_delegations WHERE session_id = ${f.sessionId} AND root_user_message_id = 'msg-x' AND capability = 'read_only' AND status = 'completed'`,
    )
    expect(quotaPlan.some((line) => /SEARCH role_delegations USING INDEX/u.test(line))).toBe(true)

    const actionablePlan = planDetails(
      sql`SELECT id FROM role_delegations WHERE session_id = ${f.sessionId} AND status IN ('queued_on_turn', 'awaiting_approval', 'approved', 'running') ORDER BY created_at DESC LIMIT 4`,
    )
    expect(actionablePlan.some((line) => /SEARCH role_delegations USING INDEX/u.test(line))).toBe(
      true,
    )

    for (const cursor of [
      sql``,
      sql`AND (d.created_at, d.id) > (${allCompleted[0]!.createdAt}, ${allCompleted[0]!.id})`,
    ]) {
      const refillPlan =
        planDetails(sql`SELECT d.id, d.created_at, d.status FROM role_delegations d JOIN sessions s ON s.id=d.session_id
        WHERE s.status <> 'archived' AND s.archived_at IS NULL AND (d.status IN ('queued_on_turn','approved','running') OR (d.status IN ('completed','declined','failed') AND d.resume_claimed_at IS NULL))
        ${cursor} ORDER BY d.created_at,d.id LIMIT 129`)
      expect(refillPlan.join(' ')).toContain('role_delegations_executable_idx')
      expect(refillPlan.join(' ')).not.toContain('TEMP B-TREE')
    }
  }, 45_000)

  it('closes Astra R1 runtime invariants: fair cross-session refill (B6), archive-Undo zero-restart on queued delegations (B3), auto-pause cancelling parked pending_user (B5), and Codex staged 256 KiB byte cap + legacy prompt gating (B9/B-Adv1)', async () => {
    const extraRoles = [
      makeRole({ slug: 'security', agentId: 'codex', capability: 'read_only', position: 2 }),
      makeRole({ slug: 'perf', agentId: 'agy', capability: 'read_only', position: 3 }),
    ]
    const f = await createFanoutFixture({
      leadAgent: 'claude',
      advisorAgent: 'codex',
      extraRoles,
    })
    const createdAt = new Date().toISOString()
    const createSiblingSession = (title: string): string => {
      const id = randomUUID()
      f.db.sessionRepository.create(
        { id, projectId: f.projectId, title, createdAt },
        {
          lead: { agentId: 'claude', model: null, effort: null },
          roles: [defaultBuiltInAdvisorRole('codex'), ...extraRoles],
        },
      )
      return id
    }
    const sessionA = f.sessionId
    const sessionB = createSiblingSession('Session B')

    // 1. B6: Fair cross-session round-robin refill: Session A saturates 6 slots with 8 delegations;
    // Session B has 2 queued delegations waiting. As A's first slot frees, B gets refilled before A
    // drains all remaining queued siblings.
    const releaseA: Array<() => void> = []
    const launchOrder: string[] = []
    let leadATurns = 0
    let leadBTurns = 0
    harness.handler = (input) => {
      if ((input.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID && !input.delegationId) {
        if (input.sessionId === sessionA) {
          leadATurns += 1
          if (leadATurns === 1) {
            return {
              delegates: Array.from({ length: 8 }, (_, idx) => ({
                roleSlug: idx % 2 === 0 ? 'advisor' : 'security',
                goal: `A-${idx + 1}`,
                doneCriteria: `a${idx + 1}`,
              })),
            }
          }
          return { answer: 'Session A synthesized.' }
        }
        leadBTurns += 1
        if (leadBTurns === 1) {
          return {
            delegates: [
              { roleSlug: 'advisor', goal: 'B-1', doneCriteria: 'b1' },
              { roleSlug: 'perf', goal: 'B-2', doneCriteria: 'b2' },
            ],
          }
        }
        return { answer: 'Session B synthesized.' }
      }
      launchOrder.push(input.sessionId)
      if (input.sessionId === sessionA) {
        return {
          hold: new Promise<void>((releaseRun) => {
            releaseA.push(releaseRun)
          }),
          answer: `A done`,
        }
      }
      return { answer: `B done` }
    }

    const freeLoad = await holdTwoBackgroundWorkers(f)
    expect((await f.flow.send(f.makeSendInput('Start A fanout', sessionA))).ok).toBe(true)
    await vi.waitFor(
      () => {
        expect(releaseA.length).toBe(6)
      },
      { timeout: 10_000 },
    )
    expect((await f.flow.send(f.makeSendInput('Start B fanout', sessionB))).ok).toBe(true)
    await vi.waitFor(
      () => {
        const queuedB = f.db.conversationRepository
          .listDelegationsForSession(sessionB)
          .filter((d) => d.status === 'queued_on_turn')
        expect(queuedB.length).toBe(2)
      },
      { timeout: 10_000 },
    )
    // Free 2 of Session A's 6 slots: Session B must start before A launches both remaining items!
    releaseA[0]!()
    releaseA[1]!()
    await vi.waitFor(
      () => {
        expect(launchOrder.includes(sessionB)).toBe(true)
      },
      { timeout: 10_000 },
    )
    freeLoad()
    // Release remaining A slots and drain cleanly.
    const releaseAll = () => {
      while (releaseA.length > 0) releaseA.shift()!()
    }
    const timer = setInterval(releaseAll, 20)
    try {
      await f.waitForIdle()
    } finally {
      clearInterval(timer)
      releaseAll()
    }
    expect(leadATurns).toBe(2)
    expect(leadBTurns).toBe(2)

    // 2. B3: Persisted queued_on_turn delegations (zero in-memory executions) are previewed,
    // cancelled on archive commit, and NOT restarted after Undo Archive!
    const sessionC = createSiblingSession('Session C Archive')
    const seedStarted = f.db.conversationRepository.beginRun({
      sessionId: sessionC,
      clientMessageId: randomUUID(),
      content: 'Queued archive test',
      commentIds: [],
      expectedCommentsRevision: 0,
      agentId: 'claude',
      settingsRevision: 1,
      model: null,
      effort: null,
    })
    const seedLead = seedStarted.run
    const queuedC1 = f.db.conversationRepository.enqueueRoleDelegation({
      sessionId: sessionC,
      rootUserMessageId: seedLead.userMessageId,
      parentRunId: seedLead.id,
      nativeCallId: 'b3-c1',
      roleSlug: 'advisor',
      goal: 'Queued C1',
      doneCriteria: 'c1',
    })
    const queuedC2 = f.db.conversationRepository.enqueueRoleDelegation({
      sessionId: sessionC,
      rootUserMessageId: seedLead.userMessageId,
      parentRunId: seedLead.id,
      nativeCallId: 'b3-c2',
      roleSlug: 'security',
      goal: 'Queued C2',
      doneCriteria: 'c2',
    })
    if (!queuedC1.ok || !queuedC2.ok) throw new Error('expected queued C delegations')
    f.db.conversationRepository.applyEvent(sessionC, seedLead.id, {
      agentId: 'claude',
      type: 'turn.completed',
      turnId: 'lead-c',
      outcome: 'completed',
    })
    const opId = randomUUID()
    const preview = f.flow.prepareWorkspaceArchive({
      operationId: opId,
      scope: { kind: 'session', sessionId: sessionC },
    })
    expect(preview.ok).toBe(true)
    if (!preview.ok) throw new Error('expected archive preview')
    expect(preview.value.tasks.some((t) => t.sessionId === sessionC)).toBe(true)
    const archived = await f.flow.archiveWorkspace(
      { kind: 'session', sessionId: sessionC },
      opId,
      (claimedId) => {
        f.db.sessionRepository.archive(sessionC, claimedId)
        return { ok: true as const, value: sessionC }
      },
      () => ({ ok: true as const, value: sessionC }),
    )
    if (!archived.ok) throw new Error(`archiveWorkspace failed: ${JSON.stringify(archived.error)}`)
    expect(archived.ok).toBe(true)
    // Undo Archive (restore) and verify old queued delegations remain cancelled & never start.
    f.db.sessionRepository.restore(sessionC)
    const afterRestore = f.db.conversationRepository.listDelegationsForSession(sessionC)
    expect(afterRestore.every((d) => d.status === 'cancelled')).toBe(true)

    // 3. B5: Auto-pause cancels parked pending_user siblings and rejects answer_clarification.
    const sessionD = createSiblingSession('Session D Breaker')
    expect(
      f.flow.respondLoopBreaker({
        sessionId: sessionD,
        action: 'set_auto_pause',
        autoPauseEnabled: true,
      }).ok,
    ).toBe(true)
    const allowAdvisorFail = Promise.withResolvers<void>()
    let leadDTurns = 0
    harness.handler = (input) => {
      if ((input.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID && !input.delegationId) {
        leadDTurns += 1
        return {
          delegates: [
            { roleSlug: 'security', goal: 'Need user clarification', doneCriteria: 'd1' },
            { roleSlug: 'advisor', goal: 'Loop breaker trigger', doneCriteria: 'd2' },
          ],
        }
      }
      if (input.roleSlug === 'security') {
        return {
          answer: '<pact_needs_lead>{"question":"Pick policy A or B?"}</pact_needs_lead>',
        }
      }
      if ((input.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID && input.delegationId) {
        return {
          answer: '<pact_needs_user>{"question":"Pick policy A or B?"}</pact_needs_user>',
        }
      }
      return {
        hold: allowAdvisorFail.promise,
        triggerBreakerLoopAfterHold: true,
      }
    }
    expect((await f.flow.send(f.makeSendInput('Trigger B5 breaker', sessionD))).ok).toBe(true)
    await vi.waitFor(
      () => {
        const sec = f.db.conversationRepository
          .listDelegationsForSession(sessionD)
          .find((r) => r.targetRoleSlug === 'security')
        expect(sec?.clarification?.status).toBe('pending_user')
      },
      { timeout: 10_000 },
    )
    // Now member 1 is deterministically parked in `pending_user`; trigger repeat_tool auto-pause!
    allowAdvisorFail.resolve()
    await f.waitForIdle()
    expect(leadDTurns).toBe(1)
    const dRows = f.db.conversationRepository.listDelegationsForSession(sessionD)
    const secRow = dRows.find((r) => r.targetRoleSlug === 'security')!
    expect(secRow.status).toBe('cancelled')
    expect(secRow.declineCode).toBe('loop_breaker_paused')
    const ansRes = await f.flow.respondRoleDelegation({
      sessionId: sessionD,
      delegationId: secRow.id,
      decision: 'answer_clarification',
      answer: 'Policy A',
    })
    expect(ansRes.ok).toBe(false)
    expect(dRows.some((r) => r.resumeFailedAt != null)).toBe(true)

    // 4. B9 + B-Adv1: Codex PactPeerToolServer enforces 256 KiB cumulative staged delegation bytes
    // and legacy Codex workflow instructions omit delegate_role when delegationAvailable=false.
    const peerServer = new PactPeerToolServer()
    const receipt = peerServer.beginTurn(
      'codex',
      true,
      undefined,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        roleId: LEAD_ROLE_ID,
        subagentDepth: 0,
        requireNativeTurnRoot: true,
        validateDelegation: () => ({
          ok: true,
          targetRoleSlug: 'advisor',
          capability: 'read_only',
        }),
        enqueueDelegation: () => ({
          ok: true,
          status: 'queued_on_turn',
          delegationId: randomUUID(),
          targetRoleSlug: 'advisor',
          capability: 'read_only',
          idempotentReplay: false,
        }),
      },
    )
    peerServer.bindNativeTurnRoot(
      receipt,
      { executorId: 'exec-1', threadId: 't-1', turnId: 'turn-1' },
      () => true,
    )
    try {
      const endpointUrl = await peerServer.start()
      const bigBrief = 'a'.repeat(16 * 1024)
      let rejectedMessage: string | undefined
      const tokens: string[] = []
      for (let i = 0; i < 16; i += 1) {
        // oxlint-disable-next-line no-await-in-loop -- Sequential MCP budget saturation probe.
        const resp = await fetch(endpointUrl, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: i + 1,
            method: 'tools/call',
            params: {
              name: 'delegate_role',
              _meta: {
                threadId: 't-1',
                turnId: 'turn-1',
                'x-codex-turn-metadata': { thread_id: 't-1', turn_id: 'turn-1' },
              },
              arguments: {
                roleSlug: 'advisor',
                goal: `Big brief ${i}`,
                doneCriteria: 'Done',
                brief: bigBrief,
              },
            },
          }),
        })
        // oxlint-disable-next-line no-await-in-loop -- Read response body sequentially for this probe.
        const rawJson: unknown = await resp.json()
        const resultObj =
          rawJson && typeof rawJson === 'object' ? Reflect.get(rawJson, 'result') : undefined
        const isError =
          resultObj && typeof resultObj === 'object'
            ? Reflect.get(resultObj, 'isError') === true
            : false
        const contentArr =
          resultObj && typeof resultObj === 'object' ? Reflect.get(resultObj, 'content') : undefined
        const firstEntry = Array.isArray(contentArr) ? (contentArr[0] as unknown) : undefined
        const firstText =
          firstEntry && typeof firstEntry === 'object'
            ? String(Reflect.get(firstEntry, 'text') ?? '')
            : ''
        if (isError) {
          rejectedMessage = firstText
          break
        }
        const parsedRaw: unknown = JSON.parse(firstText || '{}')
        const stageToken =
          parsedRaw && typeof parsedRaw === 'object'
            ? Reflect.get(parsedRaw, 'stageToken')
            : undefined
        if (typeof stageToken === 'string') tokens.push(stageToken)
      }
      expect(rejectedMessage).toContain('budget exceeded')
      // Releasing a staged entry frees its bytes cleanly.
      peerServer.releaseStagedDelegation(receipt, tokens[0])
      expect(tokens.length).toBeGreaterThan(0)
    } finally {
      peerServer.endTurn(receipt)
      await peerServer.dispose()
    }
  }, 30_000)

  it('admits six readers, a leased writer and one coordinating Lead at the eight-operation session ceiling', async () => {
    const f = await createFanoutFixture({
      gitRepo: true,
      leadPermissionMode: 'auto',
      extraRoles: [
        {
          ...makeRole({ slug: 'editor', position: 2, capability: 'write', agentId: 'codex' }),
          writeScope: ['src/**'],
        },
      ],
    })
    const core: ConversationRuntimeCore = Reflect.get(f.flow, 'core')
    const readers = Promise.withResolvers<void>(),
      writer = Promise.withResolvers<void>(),
      lead = Promise.withResolvers<void>()
    let turns = 0
    harness.handler = (input) => {
      if (input.roleSlug === 'editor') return { hold: writer.promise }
      if (input.roleId !== LEAD_ROLE_ID) return { hold: readers.promise }
      if (++turns === 1)
        return {
          delegates: Array.from({ length: 6 }, (_, i) => ({
            roleSlug: 'advisor',
            goal: 'Read ' + i,
            doneCriteria: 'Report',
          })),
        }
      if (turns === 2)
        return { delegates: [{ roleSlug: 'editor', goal: 'Edit', doneCriteria: 'Test' }] }
      return { hold: lead.promise }
    }
    try {
      expect((await f.flow.send(f.makeSendInput('Check'))).ok).toBe(true)
      await vi.waitFor(() => expect(harness.runs.filter((r) => r.delegationId)).toHaveLength(6), {
        timeout: 6000,
      })
      expect((await f.flow.send(f.makeSendInput('Delegate edit'))).ok).toBe(true)
      await vi.waitFor(() => expect(core.gate.liveWriterId(f.sessionId)).toBeTruthy(), {
        timeout: 6000,
      })
      expect(core.gate.availableSlots('background', f.sessionId)).toBe(0)
      expect((await f.flow.send(f.makeSendInput('Status'))).ok).toBe(true)
      await vi.waitFor(() => expect(turns).toBe(3))
      expect(harness.runs.at(-1)).toMatchObject({
        requireBlockingReadOnlyHook: false,
        turnWriteAccess: 'read_only',
      })
      expect(core.gate.operationCount()).toBe(8)
      expect(core.gate.availableSlots('foreground', f.sessionId)).toBe(0)
    } finally {
      writer.resolve()
      lead.resolve()
      readers.resolve()
    }
    await f.waitForIdle()
  }, 20000)
  it('reserves the last background slot for the next eligible writer ahead of reader refill', async () => {
    const f = await createFanoutFixture({ gitRepo: true })
    const id = randomUUID()
    const lead = {
      agentId: 'claude' as const,
      permissionMode: 'auto' as const,
      model: null,
      effort: null,
    }
    f.db.sessionRepository.create(
      { id, projectId: f.projectId, title: 'Ready writer', createdAt: new Date().toISOString() },
      {
        lead,
        roles: [
          defaultBuiltInAdvisorRole('codex'),
          {
            ...makeRole({ slug: 'writer', agentId: 'codex', capability: 'write', position: 2 }),
            writeScope: ['src/**'],
          },
        ],
      },
    )
    const workers: ReturnType<typeof Promise.withResolvers<void>>[] = []
    const issued = new Set<string>()
    const order: string[] = []
    harness.handler = (input) => {
      if (input.roleId === LEAD_ROLE_ID) {
        if (issued.has(input.sessionId)) return { answer: 'Complete' }
        issued.add(input.sessionId)
        return {
          delegates:
            input.sessionId === id
              ? [{ roleSlug: 'writer', goal: 'Edit', doneCriteria: 'Report' }]
              : Array.from({ length: 10 }, (_, i) => ({
                  roleSlug: 'advisor',
                  goal: 'Check ' + i,
                  doneCriteria: 'Report',
                })),
        }
      }
      order.push(input.sessionId)
      if (input.sessionId === id) return { answer: 'Writer done' }
      const hold = Promise.withResolvers<void>()
      workers.push(hold)
      return { hold: hold.promise }
    }
    const releaseLoad = await holdTwoBackgroundWorkers(f)
    try {
      expect((await f.flow.send(f.makeSendInput('Check sources'))).ok).toBe(true)
      await vi.waitFor(() => expect(workers).toHaveLength(6), { timeout: 6000 })
      expect((await f.flow.send(f.makeSendInput('Edit', id))).ok).toBe(true)
      await vi.waitFor(
        () =>
          expect(f.db.conversationRepository.listDelegationsForSession(id)[0]?.status).toBe(
            'queued_on_turn',
          ),
        { timeout: 3000 },
      )
      workers[0]!.resolve()
      await vi.waitFor(() => expect(order.length).toBeGreaterThan(6), { timeout: 6000 })
      expect(order[6]).toBe(id)
    } finally {
      releaseLoad()
      for (const w of workers) w.resolve()
      harness.handler = () => ({ answer: 'Done' })
    }
    await f.waitForIdle()
  }, 20000)

  it('closes Astra R2 runtime invariants: live pending_lead exiting during auto-pause converges (R2-6), single non-batch delegation wins fair slot over batch refill (R2-8), and Lead CLI switch cancels superseded clarification without doomed micro-turn (R2-9)', async () => {
    const extraRoles = [
      makeRole({ slug: 'security', agentId: 'codex', capability: 'read_only', position: 2 }),
      makeRole({ slug: 'perf', agentId: 'agy', capability: 'read_only', position: 3 }),
    ]
    const f = await createFanoutFixture({
      leadAgent: 'claude',
      advisorAgent: 'codex',
      extraRoles,
    })
    const createdAt = new Date().toISOString()
    const createSiblingSession = (title: string): string => {
      const id = randomUUID()
      f.db.sessionRepository.create(
        { id, projectId: f.projectId, title, createdAt },
        {
          lead: { agentId: 'claude', model: null, effort: null },
          roles: [defaultBuiltInAdvisorRole('codex'), ...extraRoles],
        },
      )
      return id
    }

    // 1. R2-8: Session A has 8-item fan-out batch saturating all 6 remaining background slots; Session B has
    // a SINGLE non-batch read-only delegation (fanoutBatchId = null). Releasing 1 slot of A must
    // synchronously award the freed slot to Session B instead of letting A steal it.
    const sessionA = f.sessionId
    const sessionB = createSiblingSession('Session B Single')
    const releaseA: Array<() => void> = []
    const launchOrder: string[] = []
    let leadATurns = 0
    let leadBTurns = 0
    harness.handler = (input) => {
      if (input.sessionId === sessionA && input.roleId === LEAD_ROLE_ID) {
        leadATurns += 1
        if (leadATurns === 1) {
          return {
            delegates: Array.from({ length: 8 }, (_, idx) => ({
              roleSlug: (['advisor', 'security', 'perf'] as const)[idx % 3]!,
              goal: `A-batch-${idx + 1}`,
              doneCriteria: `a-${idx + 1}`,
            })),
          }
        }
        return { answer: 'A complete' }
      }
      if (input.sessionId === sessionB && input.roleId === LEAD_ROLE_ID) {
        leadBTurns += 1
        if (leadBTurns === 1) {
          return {
            delegates: [{ roleSlug: 'advisor', goal: 'B-single-1', doneCriteria: 'b-1' }],
          }
        }
        return { answer: 'B complete' }
      }
      if (input.sessionId === sessionA) {
        launchOrder.push('A')
        return {
          hold: new Promise<void>((done) => {
            releaseA.push(done)
          }),
          answer: 'A spec done',
        }
      }
      if (input.sessionId === sessionB) {
        launchOrder.push('B')
        return { answer: 'B single spec done' }
      }
      return { answer: 'ok' }
    }

    const freeLoad = await holdTwoBackgroundWorkers(f)
    expect((await f.flow.send(f.makeSendInput('Start A 8-batch', sessionA))).ok).toBe(true)
    await vi.waitFor(() => expect(releaseA.length).toBe(6), { timeout: 10_000 })

    expect((await f.flow.send(f.makeSendInput('Start B single', sessionB))).ok).toBe(true)
    await vi.waitFor(
      () =>
        expect(
          f.db.conversationRepository
            .listDelegationsForSession(sessionB)
            .filter((d) => d.status === 'queued_on_turn').length,
        ).toBe(1),
      { timeout: 10_000 },
    )
    // Release ONE slot of A; B's single non-batch delegation must capture it immediately!
    releaseA.shift()!()
    await vi.waitFor(() => expect(launchOrder.includes('B')).toBe(true), { timeout: 10_000 })
    // B must be the 7th launch (index 6), before A refills its 7th sibling!
    expect(launchOrder[6]).toBe('B')
    freeLoad()
    const drainA = () => {
      while (releaseA.length > 0) releaseA.shift()!()
    }
    const timer = setInterval(drainA, 20)
    try {
      await f.waitForIdle()
    } finally {
      clearInterval(timer)
      drainA()
    }
    expect(leadATurns).toBe(2)
    expect(leadBTurns).toBe(2)

    // 2. R2-6: Live `pending_lead` clarification micro-turn holding activeExecution when siblings
    // fail & trigger auto-pause must converge cleanly to retryable resumeFailedAt when it exits
    // (preserving answered clarification history without leaving stranded approved/pending_user).
    const sessionC = createSiblingSession('Session C Live Clarify Pause')
    expect(
      f.flow.respondLoopBreaker({
        sessionId: sessionC,
        action: 'set_auto_pause',
        autoPauseEnabled: true,
      }).ok,
    ).toBe(true)
    const releaseClarLead = (() => {
      let res!: () => void
      const promise = new Promise<void>((r) => {
        res = r
      })
      return { promise, resolve: res }
    })()
    const releaseFailSiblings: Array<() => void> = []
    let cLeadTurns = 0
    let cClarMicroTurnStarted = false
    harness.handler = (input) => {
      if (input.sessionId !== sessionC) return { answer: 'ok' }
      if (input.roleId === LEAD_ROLE_ID) {
        if (input.delegationId) {
          cClarMicroTurnStarted = true
          return {
            hold: releaseClarLead.promise,
            answer: 'Use strict schema v2 for this check.',
          }
        }
        cLeadTurns += 1
        if (cLeadTurns === 1) {
          return {
            delegates: [
              { roleSlug: 'advisor', goal: 'Clarify while running', doneCriteria: 'c1' },
              { roleSlug: 'security', goal: 'Trigger breaker loop', doneCriteria: 'c2' },
            ],
          }
        }
        return { answer: 'C resumed after explicit retry.' }
      }
      if (input.roleSlug === 'advisor') {
        return {
          answer:
            '<pact_needs_lead>{"question":"Which schema version should I validate?"}</pact_needs_lead>',
        }
      }
      // Hold looping security sibling until the Lead clarification micro-turn is actively running!
      return {
        hold: new Promise<void>((done) => {
          releaseFailSiblings.push(done)
        }),
        triggerBreakerLoopAfterHold: true,
      }
    }
    expect((await f.flow.send(f.makeSendInput('Start C live clarify pause', sessionC))).ok).toBe(
      true,
    )
    await vi.waitFor(
      () => {
        expect(cClarMicroTurnStarted).toBe(true)
        expect(releaseFailSiblings.length).toBe(1)
      },
      { timeout: 10_000 },
    )
    // Now trigger repeat_tool auto-pause while the Lead clarification micro-turn is still active!
    while (releaseFailSiblings.length > 0) releaseFailSiblings.shift()!()
    await vi.waitFor(
      () =>
        expect(
          f.db.conversationRepository
            .listDelegationsForSession(sessionC)
            .filter((d) => d.status === 'failed' || d.status === 'cancelled').length,
        ).toBeGreaterThanOrEqual(1),
      { timeout: 10_000 },
    )
    // Release the live clarification micro-turn -> it exits under breaker pause, cancels
    // with loop_breaker_paused without leaving stranded approved/pending_user, and converges batch!
    releaseClarLead.resolve()
    await f.waitForIdle()
    const cDelegations = f.db.conversationRepository.listDelegationsForSession(sessionC)
    const clarRow = cDelegations.find((d) => d.targetRoleSlug === 'advisor')!
    expect(clarRow.status).toBe('cancelled')
    expect(clarRow.declineCode).toBe('loop_breaker_paused')
    expect(
      cDelegations.every(
        (d) => d.status !== 'approved' && d.clarification?.status !== 'pending_user',
      ),
    ).toBe(true)
    const retryTarget = cDelegations.find(
      (d) => Boolean(d.resumeFailedAt) && d.resumeFailureCode === 'loop_breaker_paused',
    )
    expect(retryTarget).toBeDefined()

    // 3. R2-9: Switching Lead CLI on a session with persistent Lead binding supersedes parent turn
    // so beginFanoutClarificationLeadRun atomically cancels as `turn_superseded` (zero doomed micro-turn).
    const sessionD = createSiblingSession('Session D Clarify CLI Switch')
    const dLead = f.db.conversationRepository.beginRun({
      sessionId: sessionD,
      clientMessageId: randomUUID(),
      content: 'Clarify before CLI switch',
      commentIds: [],
      expectedCommentsRevision: 0,
      agentId: 'claude',
      settingsRevision: 1,
      model: null,
      effort: null,
    }).run
    f.db.conversationRepository.applyEvent(sessionD, dLead.id, {
      agentId: 'claude',
      type: 'session.started',
      nativeSessionId: 'claude-lead-d1',
    })
    const dEnq = f.db.conversationRepository.enqueueRoleDelegation({
      sessionId: sessionD,
      rootUserMessageId: dLead.userMessageId,
      parentRunId: dLead.id,
      nativeCallId: 'r2-9-d1',
      roleSlug: 'advisor',
      goal: 'Clarify D',
      doneCriteria: 'd1',
    })
    if (!dEnq.ok) throw new Error('expected D enqueue')
    f.db.conversationRepository.applyEvent(sessionD, dLead.id, {
      agentId: 'claude',
      type: 'turn.completed',
      turnId: 't-d1',
      outcome: 'completed',
    })
    f.db.conversationRepository.settleKnownNativeEnding(dLead.id)
    f.db.conversationRepository.recordNativeEffects(dLead.id, 'settled')
    const dSpec = f.db.conversationRepository.beginDelegatedSpecialistRun({
      delegationId: dEnq.delegationId,
      authorization: { mode: 'auto', isGitRepo: false },
    })
    if (!dSpec.ok) {
      throw new Error(`expected D specialist start: ${JSON.stringify(dSpec)}`)
    }
    f.db.conversationRepository.applyEvent(sessionD, dSpec.run.id, {
      agentId: 'codex',
      type: 'turn.completed',
      turnId: 't-dspec',
      outcome: 'completed',
    })
    f.db.conversationRepository.settleKnownNativeEnding(dSpec.run.id)
    f.db.conversationRepository.recordNativeEffects(dSpec.run.id, 'settled')
    f.db.conversationRepository.recordDelegationClarification({
      delegationId: dEnq.delegationId,
      status: 'pending_lead',
      question: 'Need clarification?',
      options: [],
    })
    // Switch Lead CLI from claude -> codex (bumping Lead binding generation & agentId).
    const dSess = f.db.sessionRepository.find(sessionD)!
    f.db.sessionRepository.saveSettings(sessionD, {
      ...dSess.settings,
      lead: { ...dSess.settings.lead, agentId: 'codex' },
    })
    const doomedMicro = f.db.conversationRepository.beginFanoutClarificationLeadRun({
      delegationId: dEnq.delegationId,
      expectedLeadAgentId: 'codex',
    })
    expect(doomedMicro).toBeUndefined()
    const dAfter = f.db.conversationRepository.getRoleDelegation(dEnq.delegationId)!
    expect(dAfter.status).toBe('cancelled')
    expect(dAfter.declineCode).toBe('turn_superseded')

    // 4. R3 Bucket B: Same-batch A (older, pending_lead) blocked by sibling B's `unknown` native
    // effects must NOT reserve a slot or block sibling C (newer, approved after user answer).
    const sessionE = createSiblingSession('Session E Unknown Clarify NonBlocking')
    const eLead = f.db.conversationRepository.beginRun({
      sessionId: sessionE,
      clientMessageId: randomUUID(),
      content: 'Mixed batch unknown clarify',
      commentIds: [],
      expectedCommentsRevision: 0,
      agentId: 'claude',
      settingsRevision: 1,
      model: null,
      effort: null,
    }).run
    const eA = f.db.conversationRepository.enqueueRoleDelegation({
      sessionId: sessionE,
      rootUserMessageId: eLead.userMessageId,
      parentRunId: eLead.id,
      nativeCallId: 'r3-e-a',
      roleSlug: 'advisor',
      goal: 'A pending_lead',
      doneCriteria: 'a',
    })
    const eB = f.db.conversationRepository.enqueueRoleDelegation({
      sessionId: sessionE,
      rootUserMessageId: eLead.userMessageId,
      parentRunId: eLead.id,
      nativeCallId: 'r3-e-b',
      roleSlug: 'security',
      goal: 'B unknown',
      doneCriteria: 'b',
    })
    const eC = f.db.conversationRepository.enqueueRoleDelegation({
      sessionId: sessionE,
      rootUserMessageId: eLead.userMessageId,
      parentRunId: eLead.id,
      nativeCallId: 'r3-e-c',
      roleSlug: 'perf',
      goal: 'C approved after user answer',
      doneCriteria: 'c',
    })
    if (!eA.ok || !eB.ok || !eC.ok) throw new Error('expected E enqueues')
    f.db.conversationRepository.applyEvent(sessionE, eLead.id, {
      agentId: 'claude',
      type: 'turn.completed',
      turnId: 't-e-lead',
      outcome: 'completed',
    })
    f.db.conversationRepository.settleKnownNativeEnding(eLead.id)
    f.db.conversationRepository.recordNativeEffects(eLead.id, 'settled')

    // Start & settle A -> pending_lead; B -> completed with nativeEffectsState='unknown'; C -> user-answered approved.
    const specA = f.db.conversationRepository.beginDelegatedSpecialistRun({
      delegationId: eA.delegationId,
      authorization: { mode: 'auto', isGitRepo: false },
    })
    const specB = f.db.conversationRepository.beginDelegatedSpecialistRun({
      delegationId: eB.delegationId,
      authorization: { mode: 'auto', isGitRepo: false },
    })
    const specC = f.db.conversationRepository.beginDelegatedSpecialistRun({
      delegationId: eC.delegationId,
      authorization: { mode: 'auto', isGitRepo: false },
    })
    if (!specA.ok || !specB.ok || !specC.ok) throw new Error('expected E specs')
    for (const [spec, agent] of [
      [specA, 'codex'],
      [specB, 'codex'],
      [specC, 'agy'],
    ] as const) {
      f.db.conversationRepository.applyEvent(sessionE, spec.run.id, {
        agentId: agent,
        type: 'turn.completed',
        turnId: `t-${spec.run.id}`,
        outcome: 'completed',
      })
      f.db.conversationRepository.settleKnownNativeEnding(spec.run.id)
    }
    f.db.conversationRepository.recordNativeEffects(specA.run.id, 'settled')
    f.db.conversationRepository.recordNativeEffects(specB.run.id, 'unknown')
    f.db.conversationRepository.recordNativeEffects(specC.run.id, 'settled')
    f.db.conversationRepository.settleDelegatedSpecialistRun({
      delegationId: eB.delegationId,
      status: 'completed',
      resultSummary: 'B done with unknown',
    })
    f.db.conversationRepository.recordDelegationClarification({
      delegationId: eA.delegationId,
      status: 'pending_lead',
      question: 'Clarify A?',
      options: [],
    })
    f.db.conversationRepository.recordDelegationClarification({
      delegationId: eC.delegationId,
      status: 'pending_user',
      question: 'Clarify C?',
      options: [],
    })
    f.db.conversationRepository.resolveDelegationClarification({
      sessionId: sessionE,
      delegationId: eC.delegationId,
      answer: 'Use strict mode',
      resolvedBy: 'user',
    })

    let cLaunched = false
    let aClarLeadLaunched = false
    harness.handler = (input) => {
      if (input.sessionId !== sessionE) return { answer: 'ok' }
      if (input.roleId === LEAD_ROLE_ID && input.delegationId === eA.delegationId) {
        aClarLeadLaunched = true
      }
      if (input.delegationId === eC.delegationId && input.roleSlug === 'perf') {
        cLaunched = true
        return { answer: 'C completed independently.' }
      }
      return { answer: 'ok' }
    }
    // Trigger the production reconciler by completing a quick turn in an unrelated session F.
    const sessionF = createSiblingSession('Session F Reconcile Nudge')
    expect((await f.flow.send(f.makeSendInput('Nudge reconciler', sessionF))).ok).toBe(true)
    await vi.waitFor(
      () => {
        expect(cLaunched).toBe(true)
      },
      { timeout: 10_000 },
    )
    await f.waitForIdle()
    expect(aClarLeadLaunched).toBe(false)
    expect(f.db.conversationRepository.getRoleDelegation(eC.delegationId)?.status).toBe('completed')
    expect(
      f.db.conversationRepository.getRoleDelegation(eA.delegationId)?.clarification?.status,
    ).toBe('pending_lead')
  }, 30_000)

  it('keeps ConversationPatch observation.sequence monotonic without gaps when send clears a paused_for_user loop breaker (Astra R2 #3)', async () => {
    const f = await createFanoutFixture({ leadAgent: 'claude', advisorAgent: 'codex' })
    expect(
      f.flow.respondLoopBreaker({
        sessionId: f.sessionId,
        action: 'set_auto_pause',
        autoPauseEnabled: true,
      }).ok,
    ).toBe(true)
    harness.handler = () => ({ triggerBreakerLoopAfterHold: true })

    expect((await f.flow.send(f.makeSendInput('Trigger paused_for_user breaker'))).ok).toBe(true)
    await f.waitForIdle()
    expect(f.flow.getLoopBreakerTelemetrySnapshot(f.sessionId)?.status).toBe('paused_for_user')

    // Now subscribe to live patches while sending a new message directly over paused_for_user.
    harness.handler = () => ({ answer: 'Recovered cleanly after user prompt.' })
    harness.loopBreakerDiagnostics.length = 0
    const observedSeqs: number[] = []
    let sawHealthyStartedPatch = false
    const unsubscribe = f.flow.subscribe((patch) => {
      if (patch.sessionId !== f.sessionId) return
      observedSeqs.push(patch.observation.sequence)
      if (patch.messages.some((m) => m.message.role === 'user')) {
        if (patch.loopBreaker?.status === 'healthy') sawHealthyStartedPatch = true
      }
    })

    try {
      const sendRes = await f.flow.send(f.makeSendInput('Continue with clean direction'))
      expect(sendRes.ok).toBe(true)
      if (!sendRes.ok) throw new Error('Expected send over paused_for_user to succeed')
      expect(sendRes.value.loopBreaker?.status).toBe('healthy')
      await f.waitForIdle()
    } finally {
      unsubscribe()
    }

    expect(sawHealthyStartedPatch).toBe(true)
    expect(observedSeqs.length).toBeGreaterThanOrEqual(2)
    for (let i = 1; i < observedSeqs.length; i += 1) {
      expect(observedSeqs[i]!).toBeGreaterThan(observedSeqs[i - 1]!)
    }
    const completedDiagnostics = harness.loopBreakerDiagnostics.filter(
      (d) => d.sessionId === f.sessionId && d.phase === 'completed',
    )
    expect(completedDiagnostics).toHaveLength(1)
  }, 20_000)

  it('coalesces DB-stopped batches and runtime-aborted fanoutBatchId when deciding resyncMessages on settings save', async () => {
    const f = await createFanoutFixture({ leadAgent: 'claude', advisorAgent: 'codex' })
    const spy = vi.spyOn(f.db.conversationRepository, 'metadataPatch')
    const abortSpy = vi
      .spyOn(RoleDelegationCoordinator.prototype, 'abortInvalidatedWork')
      .mockReturnValueOnce('batch-running')
      .mockReturnValueOnce('batch-same')

    await f.flow.reconcileSessionSettingsChanged(f.sessionId, ['batch-queued'])
    expect(spy).toHaveBeenLastCalledWith(f.sessionId, {
      fanoutBatchId: 'batch-queued',
      resyncMessages: true,
    })

    await f.flow.reconcileSessionSettingsChanged(f.sessionId, ['batch-same'])
    expect(spy).toHaveBeenLastCalledWith(f.sessionId, {
      fanoutBatchId: 'batch-same',
      resyncMessages: false,
    })

    abortSpy.mockRestore()
    spy.mockRestore()
  })
})
