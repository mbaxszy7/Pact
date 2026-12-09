import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { AgentRunInput } from '@pact/agent-runtime'
import type {
  ConversationSendInput,
  NormalizedAgentEvent,
  RuntimeAgentId,
  SessionRoleInput,
} from '@pact/contracts'

import {
  defaultBuiltInAdvisorRole,
  LEAD_ROLE_ID,
  MAX_PARALLEL_READ_ONLY_FANOUT,
} from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'

import { ProjectFileReader } from '../project-file/project-file-reader.js'
import { RuntimePreparation } from '../runtime-preparation/runtime-preparation.js'
import { runDirectoryWorker } from '../workspace-changes/directory-worker.test-support.js'
import { Conversation } from './conversation.js'

interface DelegationCall {
  readonly roleSlug: string
  readonly goal: string
  readonly doneCriteria: string
  readonly nativeCallId?: string
  readonly contextMode?: 'clean_brief' | 'incremental_handoff'
}

interface TurnDirective {
  readonly delegates?: readonly DelegationCall[]
  readonly answer?: string
  readonly hold?: Promise<void>
  readonly onRun?: (input: AgentRunInput) => void
  readonly onStarted?: (input: AgentRunInput) => void
}

const harness = vi.hoisted(() => ({
  runs: [] as AgentRunInput[],
  handler: undefined as ((input: AgentRunInput) => TurnDirective | undefined) | undefined,
  delegationResults: [] as Array<{ readonly ok: boolean }>,
  activeRunIds: new Set<string>(),
  peakConcurrency: 0,
}))

vi.mock('./claude-agent-adapter.js', () => ({
  ClaudeAgentAdapter: class {
    readonly executorId = randomUUID()
    async *run(input: AgentRunInput, signal: AbortSignal): AsyncGenerator<NormalizedAgentEvent> {
      yield* runMockAgent('claude', this.executorId, input, signal)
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
    const directive = harness.handler?.(input)
    directive?.onRun?.(input)

    const nativeSessionId = input.nativeSessionId ?? randomUUID()
    input.host?.lifecycle?.recordExecutor?.(executorId)
    input.host?.lifecycle?.recordDispatch?.('possibly_sent', nativeSessionId, executorId)
    yield { agentId, type: 'session.started', nativeSessionId }
    input.host?.lifecycle?.recordDispatch?.('accepted', nativeSessionId, executorId)
    yield { agentId, type: 'turn.started', turnId: input.runId }
    directive?.onStarted?.(input)

    if (directive?.hold) {
      await Promise.race([
        directive.hold,
        new Promise<void>((done) => {
          if (signal.aborted) done()
          else signal.addEventListener('abort', () => done(), { once: true })
        }),
      ])
    }
    if (signal.aborted) {
      // Simulate real native CLI confirming turn interruption and settled effects on user Stop.
      yield { agentId, type: 'turn.completed', turnId: input.runId, outcome: 'interrupted' }
      input.host?.effects?.reportNativeEffects?.({
        runId: input.runId,
        generation: input.nativeGeneration!,
        state: 'settled',
      })
      throw Object.assign(new Error('Stopped by the user.'), { kind: 'user_stopped' })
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
                  ...(call.contextMode ? { contextMode: call.contextMode } : {}),
                }),
              ).then((res) => ({ ok: res.ok }))
            : Promise.resolve({ ok: false }),
        ),
      )
      harness.delegationResults.push(...results)
    }

    const answer = directive?.answer ?? `${input.roleSlug ?? agentId} completed.`
    yield {
      agentId,
      type: 'text.completed',
      turnId: input.runId,
      outputId: input.runId,
      text: answer,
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
  harness.delegationResults.length = 0
  harness.activeRunIds.clear()
  harness.peakConcurrency = 0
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
}) {
  const leadAgent = options?.leadAgent ?? 'claude'
  const advisorAgent = options?.advisorAgent ?? 'codex'
  const directory = await mkdtemp(join(tmpdir(), 'pact-fanout-'))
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
    kind: 'directory',
    createdAt,
  })
  db.sessionRepository.create(
    { id: sessionId, projectId, title: 'Fanout Session', createdAt },
    {
      lead: { agentId: leadAgent, model: null, effort: null },
      roles: [defaultBuiltInAdvisorRole(advisorAgent), ...(options?.extraRoles ?? [])],
    },
  )

  const preparation = new RuntimePreparation(db.runtimePreparationRepository)
  vi.spyOn(preparation, 'prepareEnvironment').mockResolvedValue(undefined)
  vi.spyOn(preparation, 'findRecoveryExecutable').mockResolvedValue(process.execPath)
  vi.spyOn(preparation, 'inspectReadiness').mockResolvedValue({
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
    await flow.dispose()
    db.close()
    await rm(directory, { recursive: true, force: true })
  })

  const makeSendInput = (
    content: string,
    targetSessionId: string = sessionId,
    contextMode?: 'clean_brief' | 'incremental_handoff',
  ): ConversationSendInput => {
    const page = db.conversationRepository.readPage({ scope: 'drafts', sessionId: targetSessionId })
    if (page.scope !== 'drafts') throw new Error('Missing drafts page')
    return {
      sessionId: targetSessionId,
      clientMessageId: randomUUID(),
      content,
      commentIds: [],
      expectedCommentsRevision: page.commentsRevision,
      ...(contextMode ? { contextMode } : {}),
    }
  }

  const waitForIdle = async (targetSessionId = sessionId) => {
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
      { timeout: 10_000, interval: 25 },
    )
  }

  return { db, flow, projectId, sessionId, makeSendInput, waitForIdle }
}

describe('Phase 2: Same-Session Read-Only Parallel Fan-Out & Deadlock-Free Clarification', () => {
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
        return { answer: 'Merged all 3 specialist reports cleanly.' }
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
    const slugs = (resumePrompt?.delegationResolutions ?? [])
      .map((r) => r.targetRoleSlug)
      .toSorted()
    expect(slugs).toEqual(['advisor', 'perf', 'security'])
    for (const res of resumePrompt?.delegationResolutions ?? []) {
      expect(res.status).toBe('completed')
      expect(res.reportRef?.id).toBeTruthy()
    }
    const snapshot = f.db.conversationRepository.read(f.sessionId)
    const specialistRuns = snapshot.runs.filter((r) => r.roleId !== LEAD_ROLE_ID)
    expect(specialistRuns).toHaveLength(3)
    const batchIds = new Set(specialistRuns.map((r) => r.fanoutBatchId))
    expect(batchIds.size).toBe(1)
    expect([...batchIds][0]).toBeTruthy()
  })

  it('rejects mixing write + read_only, rejects >3 read_only, and rejects 2nd write delegation in the same Lead turn', async () => {
    const f = await createFanoutFixture({
      leadAgent: 'claude',
      advisorAgent: 'codex',
      extraRoles: [
        makeRole({ slug: 'security', agentId: 'codex', capability: 'read_only', position: 2 }),
        makeRole({ slug: 'perf', agentId: 'agy', capability: 'read_only', position: 3 }),
        makeRole({ slug: 'docs', agentId: 'agy', capability: 'read_only', position: 4 }),
        makeRole({ slug: 'frontend', agentId: 'claude', capability: 'write', position: 5 }),
      ],
    })

    let turn = 0
    harness.handler = (input) => {
      if (input.roleId === LEAD_ROLE_ID) {
        turn += 1
        if (turn === 1) {
          return {
            delegates: [
              { roleSlug: 'advisor', goal: 'g1', doneCriteria: 'd1' },
              { roleSlug: 'frontend', goal: 'mix write', doneCriteria: 'd2' },
              { roleSlug: 'security', goal: 'g2', doneCriteria: 'd3' },
              { roleSlug: 'perf', goal: 'g3', doneCriteria: 'd4' },
              { roleSlug: 'docs', goal: '4th exceeds max', doneCriteria: 'd5' },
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

    expect(MAX_PARALLEL_READ_ONLY_FANOUT).toBe(3)
    expect(harness.delegationResults).toHaveLength(5)
    expect(harness.delegationResults.map((r) => r.ok)).toEqual([true, false, true, true, false])
  })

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
    const stopAll = f.flow.stop({ sessionId: f.sessionId })
    expect(stopAll.ok).toBe(true)
    await f.waitForIdle()
    await new Promise((r) => setTimeout(r, 150))
    expect(leadTurns2).toBe(1)
  })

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
      f.makeSendInput(
        '@advisor @security Audit cache revocation independently',
        f.sessionId,
        'clean_brief',
      ),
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

  it('enforces the dynamic 5-slot global watermark without starving other sessions, then drains remaining fan-out specialists', async () => {
    const f = await createFanoutFixture({
      leadAgent: 'claude',
      advisorAgent: 'codex',
      extraRoles: [
        makeRole({ slug: 'security', agentId: 'codex', capability: 'read_only', position: 2 }),
        makeRole({ slug: 'perf', agentId: 'agy', capability: 'read_only', position: 3 }),
      ],
    })
    const createdAt = new Date().toISOString()
    const siblingSessionIds: string[] = [randomUUID(), randomUUID(), randomUUID()]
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

    // Occupy 3 global operation slots in sibling sessions (2 free slots remain; dynamic cap reserves 1 -> admits 1).
    const siblingResults = await Promise.all(
      siblingSessionIds.map((siblingId) =>
        f.flow.send(f.makeSendInput('Long sibling work', siblingId)),
      ),
    )
    expect(siblingResults.every((r) => r.ok)).toBe(true)
    await vi.waitFor(() => expect(startedSiblings.size).toBe(3), { timeout: 1_500 })

    // Trigger 3-way read-only fan-out in main session while 3 global slots are occupied.
    const mainRes = await f.flow.send(f.makeSendInput('Fan out 3 checks under load'))
    expect(mainRes.ok).toBe(true)

    await vi.waitFor(() => expect(startedSpecialists.size).toBe(1), { timeout: 1_500 })
    // Give microtasks a brief tick to prove the watermark holds at 1 active specialist (4 total ops, reserving slot 5).
    await new Promise((r) => setTimeout(r, 120))
    expect(startedSpecialists.size).toBe(1)
    expect(harness.peakConcurrency).toBeLessThanOrEqual(4)

    // Release the 3 busy sibling sessions -> remaining 2 fan-out specialists drain concurrently and Lead converges!
    for (const gate of busyGates) gate.resolve()
    await vi.waitFor(
      () => expect([...startedSpecialists].toSorted()).toEqual(['advisor', 'perf', 'security']),
      { timeout: 1_500 },
    )
    specialistHold.resolve()
    await f.waitForIdle()
    expect(leadTurns).toBe(2)
  })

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
  })
})
