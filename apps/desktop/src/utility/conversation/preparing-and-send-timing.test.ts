import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { AgentRunInput } from '@pact/agent-runtime'
import type {
  ConversationPatch,
  ConversationSendInput,
  DiagnosticEvent,
  NormalizedAgentEvent,
  RuntimeAgentId,
  SessionRoleInput,
} from '@pact/contracts'

import { defaultBuiltInAdvisorRole, diagnosticEventSchema, LEAD_ROLE_ID } from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'

import { ProjectFileReader } from '../project-file/project-file-reader.js'
import { RuntimePreparation } from '../runtime-preparation/runtime-preparation.js'
import { runDirectoryWorker } from '../workspace-changes/directory-worker.test-support.js'
import { NativeThreadOccupiedError } from './agent-execution-error.js'
import { ConversationRuntimeCore } from './conversation-runtime-core.js'
import { Conversation } from './conversation.js'

interface ScriptedRun {
  readonly run: (
    agentId: RuntimeAgentId,
    executorId: string,
    input: AgentRunInput,
    signal: AbortSignal,
  ) => AsyncGenerator<NormalizedAgentEvent>
}

const harnessState = vi.hoisted(() => ({
  diagnostics: [] as DiagnosticEvent[],
  script: undefined as ((input: AgentRunInput) => ScriptedRun | undefined) | undefined,
}))

vi.mock('../../diagnostics/utility-log.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../diagnostics/utility-log.js')>()
  return {
    ...actual,
    recordDiagnostic: (event: DiagnosticEvent) => {
      harnessState.diagnostics.push(event)
      actual.recordDiagnostic(event)
    },
  }
})

async function* defaultScript(
  agentId: RuntimeAgentId,
  executorId: string,
  input: AgentRunInput,
): AsyncGenerator<NormalizedAgentEvent> {
  const nativeSessionId = input.nativeSessionId ?? randomUUID()
  input.host?.lifecycle?.recordExecutor?.(executorId)
  input.host?.lifecycle?.recordDispatch?.('possibly_sent', nativeSessionId, executorId)
  yield { agentId, type: 'session.started', nativeSessionId }
  input.host?.lifecycle?.recordDispatch?.('accepted', nativeSessionId, executorId)
  yield { agentId, type: 'turn.started', turnId: input.runId }
  yield {
    agentId,
    type: 'text.delta',
    turnId: input.runId,
    outputId: input.runId,
    text: 'hello',
  }
  yield { agentId, type: 'turn.completed', turnId: input.runId, outcome: 'completed' }
  input.host?.effects?.reportNativeEffects?.({
    runId: input.runId,
    generation: input.nativeGeneration!,
    state: 'settled',
  })
}

async function* runAdapter(
  agentId: RuntimeAgentId,
  executorId: string,
  input: AgentRunInput,
  signal: AbortSignal,
): AsyncGenerator<NormalizedAgentEvent> {
  const custom = harnessState.script?.(input)
  if (custom) {
    yield* custom.run(agentId, executorId, input, signal)
    return
  }
  yield* defaultScript(agentId, executorId, input)
}

vi.mock('./claude-agent-adapter.js', () => ({
  ClaudeAgentAdapter: class {
    readonly executorId = randomUUID()
    async *run(input: AgentRunInput, signal: AbortSignal) {
      yield* runAdapter('claude', this.executorId, input, signal)
    }
    dispose() {
      return Promise.resolve()
    }
  },
}))

vi.mock('./codex-agent-adapter.js', () => ({
  CodexAgentAdapter: class {
    readonly executorId = randomUUID()
    async *run(input: AgentRunInput, signal: AbortSignal) {
      yield* runAdapter('codex', this.executorId, input, signal)
    }
    dispose() {
      return Promise.resolve()
    }
  },
}))

vi.mock('./agy-agent-adapter.js', () => ({
  AgyAgentAdapter: class {
    readonly executorId = randomUUID()
    async *run(input: AgentRunInput, signal: AbortSignal) {
      yield* runAdapter('agy', this.executorId, input, signal)
    }
    retireFullAccess() {
      return Promise.resolve()
    }
    dispose() {
      return Promise.resolve()
    }
  },
}))

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  harnessState.diagnostics.length = 0
  harnessState.script = undefined
  await Promise.all(cleanups.splice(0).map((fn) => fn()))
})

function makeReadOnlyRole(slug: string, position: number): SessionRoleInput {
  return {
    id: randomUUID(),
    slug,
    isBuiltin: false,
    displayName: `Role ${slug}`,
    specialty: `Read-only ${slug}`,
    capability: 'read_only',
    agentId: 'codex',
    model: null,
    effort: null,
    speed: 'native',
    instructions: `Inspect ${slug}.`,
    position,
  }
}

async function createConversationHarness() {
  const repoDir = await realpath(await mkdtemp(join(tmpdir(), 'pact-m2-prep-')))
  execFileSync('git', ['init', '-q'], { cwd: repoDir })
  execFileSync('git', ['config', 'user.email', 'test@pact.local'], { cwd: repoDir })
  execFileSync('git', ['config', 'user.name', 'Pact Test'], { cwd: repoDir })
  await writeFile(join(repoDir, 'README.md'), 'initial\n', 'utf8')
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir })
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repoDir })

  const db = await PactDatabase.open({
    filePath: ':memory:',
    migrationsFolder: resolve(import.meta.dirname, '../../../../../packages/persistence/drizzle'),
  })
  const projectId = randomUUID()
  const sessionId = randomUUID()
  const createdAt = new Date().toISOString()
  db.projectCatalogRepository.add({
    id: projectId,
    name: 'M2 Project',
    directoryPath: repoDir,
    kind: 'git',
    createdAt,
  })
  db.sessionRepository.create(
    { id: sessionId, projectId, title: 'M2 Session', createdAt },
    {
      lead: { agentId: 'claude', model: null, effort: null },
      permissionMode: 'auto',
      roles: [
        defaultBuiltInAdvisorRole('codex'),
        makeReadOnlyRole('arch', 1),
        makeReadOnlyRole('perf', 2),
      ],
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

  const patches: ConversationPatch[] = []
  const flow = new Conversation(
    db.conversationRepository,
    db.sessionRepository,
    db.projectCatalogRepository,
    preparation,
    new ProjectFileReader(db.sessionRepository, db.projectCatalogRepository, runDirectoryWorker),
  )
  flow.setInterests([sessionId])
  flow.subscribe((patch) => patches.push(patch))
  const core: ConversationRuntimeCore = Reflect.get(flow, 'core')

  const isRunPreparingInProjection = (
    runId: string,
    targetSessionId = sessionId,
    status:
      | 'starting'
      | 'running'
      | 'recovering'
      | 'completed'
      | 'failed'
      | 'interrupted' = 'running',
  ): boolean => {
    const probePatch: ConversationPatch = {
      version: 'conversation-patch-v1',
      sessionId: targetSessionId,
      observation: { incarnation: randomUUID(), sequence: 1 },
      session: {
        id: targetSessionId,
        title: 'M2 Session',
        titleSource: 'user',
        status: 'discussing',
        activity: { state: 'agent_working', agentId: 'claude' },
        hasUnread: false,
        updatedAt: createdAt,
      },
      messages: [],
      runs: [
        {
          id: runId,
          sessionId: targetSessionId,
          userMessageId: randomUUID(),
          agentId: 'claude',
          roleId: 'lead',
          rolePersistence: 'persistent',
          contextMode: 'clean_brief',
          attemptCount: 1,
          model: null,
          effort: null,
          status,
          settingsRevision: 1,
          createdAt,
          updatedAt: createdAt,
        },
      ],
      activities: [],
      activityStates: [],
    }
    core.liveProjection.decorateLivePatch(probePatch)
    return probePatch.runs[0]?.preparing === true
  }

  const isRunPreparingViaLoad = async (runId: string): Promise<boolean> => {
    const loaded = await flow.load({ scope: 'messages', sessionId })
    if (!loaded.ok || loaded.value.scope !== 'messages') {
      throw new Error('Failed to load conversation messages page')
    }
    return loaded.value.runs.find((run) => run.id === runId)?.preparing === true
  }

  cleanups.push(async () => {
    try {
      if (!core.baseShutdownDone) await flow.dispose()
    } finally {
      db.close()
      await rm(repoDir, { recursive: true, force: true })
    }
  })

  const makeSendInput = (content: string): ConversationSendInput => {
    const page = db.conversationRepository.readPage({ scope: 'drafts', sessionId })
    if (page.scope !== 'drafts') throw new Error('missing drafts')
    return {
      sessionId,
      clientMessageId: randomUUID(),
      content,
      commentIds: [],
      expectedCommentsRevision: page.commentsRevision,
    }
  }

  const waitForIdle = async () => {
    await vi.waitFor(
      () => {
        expect(flow.diagnostics().activeExecutions).toBe(0)
        expect(db.conversationRepository.hasPendingDelegationForSession(sessionId)).toBe(false)
        const runs = db.conversationRepository.read(sessionId).runs
        expect(runs.every((r) => !['starting', 'running', 'recovering'].includes(r.status))).toBe(
          true,
        )
      },
      { timeout: 15_000, interval: 15 },
    )
  }

  return {
    db,
    flow,
    core,
    sessionId,
    patches,
    makeSendInput,
    waitForIdle,
    isRunPreparingInProjection,
    isRunPreparingViaLoad,
  }
}

describe('Module 2: Multi-reason Preparing Lifecycle & sendTiming Diagnostics (R07, R10)', () => {
  it('R07: ConversationLiveProjection tracks dispatch & occupied_wait reasons independently, caps at 32, and clears cleanly', async () => {
    const h = await createConversationHarness()
    const runId = randomUUID()
    const publishSpy = vi.spyOn(h.core, 'publish')

    // Setting dispatch emits 1 patch; setting occupied_wait while dispatch active emits 0 extra patches.
    h.core.liveProjection.setRunPreparing(h.sessionId, runId, true, 'dispatch')
    expect(h.isRunPreparingInProjection(runId)).toBe(true)
    expect(publishSpy).toHaveBeenCalledTimes(1)

    h.core.liveProjection.setRunPreparing(h.sessionId, runId, true, 'occupied_wait')
    expect(h.isRunPreparingInProjection(runId)).toBe(true)
    expect(publishSpy).toHaveBeenCalledTimes(1)

    // Clearing dispatch alone MUST NOT clear preparing while occupied_wait is still active!
    h.core.liveProjection.setRunPreparing(h.sessionId, runId, false, 'dispatch')
    expect(h.isRunPreparingInProjection(runId)).toBe(true)
    expect(publishSpy).toHaveBeenCalledTimes(1)

    // Clearing occupied_wait empties the reason set and emits 1 clear patch.
    h.core.liveProjection.setRunPreparing(h.sessionId, runId, false, 'occupied_wait')
    expect(h.isRunPreparingInProjection(runId)).toBe(false)
    expect(publishSpy).toHaveBeenCalledTimes(2)

    // clearRunPreparing removes both reasons at once with a single patch.
    publishSpy.mockClear()
    h.core.liveProjection.setRunPreparing(h.sessionId, runId, true, 'dispatch')
    h.core.liveProjection.setRunPreparing(h.sessionId, runId, true, 'occupied_wait')
    expect(publishSpy).toHaveBeenCalledTimes(1)
    h.core.liveProjection.clearRunPreparing(h.sessionId, runId)
    expect(h.isRunPreparingInProjection(runId)).toBe(false)
    expect(publishSpy).toHaveBeenCalledTimes(2)

    // clearSession removes entries matching entry.sessionId without touching other sessions.
    const otherSessionId = randomUUID()
    const runOther = randomUUID()
    h.core.liveProjection.setRunPreparing(h.sessionId, runId, true, 'dispatch')
    h.core.liveProjection.setRunPreparing(otherSessionId, runOther, true, 'occupied_wait')
    h.core.liveProjection.clearSession(h.sessionId)
    expect(h.isRunPreparingInProjection(runId)).toBe(false)
    expect(h.isRunPreparingInProjection(runOther, otherSessionId)).toBe(true)

    // Terminal run statuses NEVER get preparing=true even while still present in preparingRunIds.
    const terminalRunId = randomUUID()
    h.core.liveProjection.setRunPreparing(h.sessionId, terminalRunId, true, 'dispatch')
    expect(h.isRunPreparingInProjection(terminalRunId, h.sessionId, 'starting')).toBe(true)
    expect(h.isRunPreparingInProjection(terminalRunId, h.sessionId, 'running')).toBe(true)
    expect(h.isRunPreparingInProjection(terminalRunId, h.sessionId, 'recovering')).toBe(true)
    expect(h.isRunPreparingInProjection(terminalRunId, h.sessionId, 'completed')).toBe(false)
    expect(h.isRunPreparingInProjection(terminalRunId, h.sessionId, 'failed')).toBe(false)
    expect(h.isRunPreparingInProjection(terminalRunId, h.sessionId, 'interrupted')).toBe(false)

    // Bounded 32-entry cap evicts oldest without throwing.
    for (let i = 0; i < 40; i += 1) {
      h.core.liveProjection.setRunPreparing(h.sessionId, randomUUID(), true, 'dispatch')
    }
    expect(h.isRunPreparingInProjection(runOther, otherSessionId)).toBe(false)
  })

  it('R07/R10: RunExecutor marks preparing on dispatch, clears on first progress (including zero-delta text.completed), blocks late onPreparationWait after foreground exit, and emits exactly 1 valid sendTiming per run', async () => {
    const h = await createConversationHarness()
    let releaseBeforeProgress!: () => void
    const enteredAdapter = new Promise<void>((markEntered) => {
      harnessState.script = () => ({
        run: async function* (agentId, executorId, input) {
          const nativeSessionId = randomUUID()
          input.host?.lifecycle?.recordExecutor?.(executorId)
          input.host?.lifecycle?.recordDispatch?.('possibly_sent', nativeSessionId, executorId)
          yield { agentId, type: 'session.started', nativeSessionId }
          input.host?.lifecycle?.recordDispatch?.('accepted', nativeSessionId, executorId)
          // Verify preparing is TRUE before any progress event arrives!
          expect(h.isRunPreparingInProjection(input.runId)).toBe(true)
          markEntered()
          await new Promise<void>((done) => {
            releaseBeforeProgress = done
          })
          // Zero-delta adapter path: emits text.completed without turn.started or text.delta!
          yield {
            agentId,
            type: 'text.completed',
            turnId: input.runId,
            outputId: input.runId,
            text: 'Complete without streaming delta.',
          }
          // After text.completed, preparing must be cleared!
          expect(h.isRunPreparingInProjection(input.runId)).toBe(false)
          yield { agentId, type: 'turn.completed', turnId: input.runId, outcome: 'completed' }
          input.host?.effects?.reportNativeEffects?.({
            runId: input.runId,
            generation: input.nativeGeneration!,
            state: 'settled',
          })
          // Late onPreparationWait(true) after completion/foreground exit must never resurrect preparing!
          setTimeout(() => {
            input.host?.lifecycle?.onPreparationWait?.(true)
          }, 0)
        },
      })
    })

    const sent = await h.flow.send(h.makeSendInput('Check zero-delta completion'))
    expect(sent.ok).toBe(true)
    if (!sent.ok) throw new Error(sent.error.message)
    const runId = sent.value.runs[0]!.id
    await enteredAdapter
    expect(await h.isRunPreparingViaLoad(runId)).toBe(true)
    expect(
      h.patches.some((patch) => patch.runs.some((run) => run.id === runId && run.preparing)),
    ).toBe(true)

    releaseBeforeProgress()
    await h.waitForIdle()
    await new Promise<void>((done) => setTimeout(done, 25))
    expect(await h.isRunPreparingViaLoad(runId)).toBe(false)

    // Verify exactly 1 diagnostic event with valid sendTiming for this run.
    const timingEvents = harnessState.diagnostics.filter(
      (event) => event.runId === runId && event.sendTiming !== undefined,
    )
    expect(timingEvents).toHaveLength(1)
    const parsed = diagnosticEventSchema.parse(timingEvents[0])
    expect(parsed.sendTiming?.freshnessMs).toBeGreaterThanOrEqual(0)
    expect(parsed.sendTiming?.writesStartMs).toBeGreaterThanOrEqual(0)
    expect(parsed.sendTiming?.adapterMs).toBeGreaterThanOrEqual(0)
    // Unexecuted phases MUST be omitted (never defaulted to 0):
    expect(parsed.sendTiming?.readOnlyBaselineMs).toBeUndefined()
    expect(parsed.sendTiming?.turnStartedMs).toBeUndefined()
    expect(parsed.sendTiming?.firstDeltaMs).toBeUndefined()
  })

  it('R07/R10: clears preparing on stop/error, emits at most 1 sendTiming on error, and emits zero diagnostics inside delta loop', async () => {
    const h = await createConversationHarness()
    let diagnosticsDuringDeltas = 0
    harnessState.script = () => ({
      run: async function* (agentId, executorId, input) {
        const nativeSessionId = randomUUID()
        input.host?.lifecycle?.recordExecutor?.(executorId)
        input.host?.lifecycle?.recordDispatch?.('possibly_sent', nativeSessionId, executorId)
        yield { agentId, type: 'session.started', nativeSessionId }
        input.host?.lifecycle?.recordDispatch?.('accepted', nativeSessionId, executorId)
        yield { agentId, type: 'turn.started', turnId: input.runId }
        const beforeDeltas = harnessState.diagnostics.length
        for (let i = 0; i < 10; i += 1) {
          yield {
            agentId,
            type: 'text.delta',
            turnId: input.runId,
            outputId: input.runId,
            text: `chunk-${i} `,
          }
        }
        diagnosticsDuringDeltas = harnessState.diagnostics.length - beforeDeltas
        throw new Error('Simulated adapter crash')
      },
    })

    const sent = await h.flow.send(h.makeSendInput('Trigger adapter error'))
    expect(sent.ok).toBe(true)
    if (!sent.ok) throw new Error(sent.error.message)
    const runId = sent.value.runs[0]!.id
    await h.waitForIdle()

    expect(await h.isRunPreparingViaLoad(runId)).toBe(false)
    expect(diagnosticsDuringDeltas).toBe(0)

    const timingEvents = harnessState.diagnostics.filter(
      (event) => event.runId === runId && event.sendTiming !== undefined,
    )
    expect(timingEvents).toHaveLength(1)
    const parsed = diagnosticEventSchema.parse(timingEvents[0])
    expect(parsed.sendTiming?.turnStartedMs).toBeGreaterThanOrEqual(0)
    expect(parsed.sendTiming?.firstDeltaMs).toBeGreaterThanOrEqual(0)
  })

  it('R07/R10: parallel read-only fan-out keeps each sibling preparing lifecycle independent and records readOnlyBaselineMs without writesStartMs', async () => {
    const h = await createConversationHarness()
    const gates = new Map<string, () => void>()
    let archRunId: string | undefined
    let perfRunId: string | undefined
    let leadTurns = 0

    harnessState.script = () => ({
      run: async function* (agentId, executorId, runInput) {
        const nativeSessionId = randomUUID()
        runInput.host?.lifecycle?.recordExecutor?.(executorId)
        runInput.host?.lifecycle?.recordDispatch?.('possibly_sent', nativeSessionId, executorId)
        yield { agentId, type: 'session.started', nativeSessionId }
        runInput.host?.lifecycle?.recordDispatch?.('accepted', nativeSessionId, executorId)

        if (runInput.roleId === LEAD_ROLE_ID) {
          leadTurns += 1
          yield { agentId, type: 'turn.started', turnId: runInput.runId }
          if (leadTurns === 1) {
            await Promise.all(
              ['arch', 'perf'].map((slug) =>
                Promise.resolve(
                  runInput.host?.workflow?.enqueueDelegation?.({
                    nativeCallId: randomUUID(),
                    roleSlug: slug,
                    goal: `Audit ${slug}`,
                    doneCriteria: 'Report findings',
                    deliveryMode: 'with_batch',
                  }),
                ),
              ),
            )
          }
          yield {
            agentId,
            type: 'text.delta',
            turnId: runInput.runId,
            outputId: runInput.runId,
            text: leadTurns === 1 ? 'Delegating.' : 'Synthesis complete.',
          }
          yield { agentId, type: 'turn.completed', turnId: runInput.runId, outcome: 'completed' }
          runInput.host?.effects?.reportNativeEffects?.({
            runId: runInput.runId,
            generation: runInput.nativeGeneration!,
            state: 'settled',
          })
          return
        }

        if (runInput.roleSlug === 'arch') archRunId = runInput.runId
        if (runInput.roleSlug === 'perf') {
          perfRunId = runInput.runId
          await new Promise<void>((done) => {
            gates.set(runInput.runId, done)
          })
        }
        yield { agentId, type: 'turn.started', turnId: runInput.runId }
        yield {
          agentId,
          type: 'text.delta',
          turnId: runInput.runId,
          outputId: runInput.runId,
          text: `${runInput.roleSlug ?? 'lead'} reply`,
        }
        yield { agentId, type: 'turn.completed', turnId: runInput.runId, outcome: 'completed' }
        runInput.host?.effects?.reportNativeEffects?.({
          runId: runInput.runId,
          generation: runInput.nativeGeneration!,
          state: 'settled',
        })
      },
    })

    const sent = await h.flow.send(h.makeSendInput('Inspect architecture and performance'))
    expect(sent.ok).toBe(true)
    if (!sent.ok) throw new Error(sent.error.message)

    // Wait until perf reaches its hold gate and arch has already started and cleared preparing.
    await vi.waitFor(() => {
      expect(gates.size).toBe(1)
      expect(archRunId).toBeTruthy()
      expect(perfRunId).toBeTruthy()
      expect(h.isRunPreparingInProjection(archRunId!)).toBe(false)
    })
    // Sibling perf MUST still be preparing independently while arch already progressed!
    expect(await h.isRunPreparingViaLoad(perfRunId!)).toBe(true)

    gates.get(perfRunId!)!()
    await h.waitForIdle()
    expect(await h.isRunPreparingViaLoad(perfRunId!)).toBe(false)

    // Both read-only sibling runs emit at most 1 sendTiming with readOnlyBaselineMs and NO writesStartMs!
    for (const siblingRunId of [archRunId!, perfRunId!]) {
      const siblingTimings = harnessState.diagnostics.filter(
        (event) => event.runId === siblingRunId && event.sendTiming !== undefined,
      )
      expect(siblingTimings).toHaveLength(1)
      const parsed = diagnosticEventSchema.parse(siblingTimings[0])
      expect(parsed.sendTiming?.writesStartMs).toBeUndefined()
      expect(parsed.sendTiming?.readOnlyBaselineMs).toBeGreaterThanOrEqual(0)
      expect(parsed.sendTiming?.firstDeltaMs).toBeGreaterThanOrEqual(0)
    }
  })

  it('R07/R10: preflight failure emits outer-finally fallback sendTiming once and never stamps preparing=true on terminal failure patch', async () => {
    const h = await createConversationHarness()
    vi.spyOn(h.core.writes, 'start').mockRejectedValueOnce(
      new Error('Simulated preflight workspace start failure'),
    )

    const sent = await h.flow.send(h.makeSendInput('Trigger preflight writes failure'))
    expect(sent.ok).toBe(true)
    if (!sent.ok) throw new Error(sent.error.message)
    const runId = sent.value.runs[0]!.id
    await h.waitForIdle()

    expect(await h.isRunPreparingViaLoad(runId)).toBe(false)
    // Terminal failed run patches must never carry preparing=true.
    const terminalPatches = h.patches.flatMap((patch) =>
      patch.runs.filter((run) => run.id === runId && run.status === 'failed'),
    )
    expect(terminalPatches.length).toBeGreaterThan(0)
    expect(terminalPatches.every((run) => run.preparing !== true)).toBe(true)

    // Outer-finally fallback emits exactly 1 valid sendTiming with freshnessMs & writesStartMs, omitting unexecuted stages.
    const timingEvents = harnessState.diagnostics.filter(
      (event) => event.runId === runId && event.sendTiming !== undefined,
    )
    expect(timingEvents).toHaveLength(1)
    const parsed = diagnosticEventSchema.parse(timingEvents[0])
    expect(parsed.sendTiming?.freshnessMs).toBeGreaterThanOrEqual(0)
    expect(parsed.sendTiming?.writesStartMs).toBeGreaterThanOrEqual(0)
    expect(parsed.sendTiming?.adapterMs).toBeUndefined()
    expect(parsed.sendTiming?.turnStartedMs).toBeUndefined()
    expect(parsed.sendTiming?.firstDeltaMs).toBeUndefined()
  })

  it('R07: direct read-only occupied fresh retry restores dispatch preparing before retry stream and clears on retry progress', async () => {
    const h = await createConversationHarness()
    const setPreparingSpy = vi.spyOn(h.core.liveProjection, 'setRunPreparing')

    // Turn 1: direct read-only @arch completes and establishes a resumable native thread.
    const sendDirectArch = (content: string, resumeFromRunId?: string): ConversationSendInput => ({
      ...h.makeSendInput(content),
      route: { type: 'agent', agentId: 'codex' },
      ...(resumeFromRunId ? { resumeFromRunId } : {}),
    })
    const turn1 = await h.flow.send(sendDirectArch('@arch Initial arch review'))
    expect(turn1.ok).toBe(true)
    if (!turn1.ok) throw new Error(turn1.error.message)
    const priorArchRunId = turn1.value.runs[0]!.id
    await h.waitForIdle()

    // Turn 2: first attempt hits occupied native thread before dispatch; retry runs fresh without nativeSessionId.
    let attempt = 0
    let releaseRetry!: () => void
    const enteredRetry = new Promise<void>((markRetry) => {
      harnessState.script = () => ({
        run: async function* (agentId, executorId, runInput) {
          attempt += 1
          if (attempt === 1) {
            expect(runInput.nativeSessionId).toBeTruthy()
            runInput.host?.lifecycle?.recordExecutor?.(executorId)
            throw new NativeThreadOccupiedError({ remoteActive: true })
          }
          expect(runInput.nativeSessionId).toBeUndefined()
          const freshNativeId = randomUUID()
          runInput.host?.lifecycle?.recordExecutor?.(executorId)
          runInput.host?.lifecycle?.recordDispatch?.('possibly_sent', freshNativeId, executorId)
          yield { agentId, type: 'session.started', nativeSessionId: freshNativeId }
          runInput.host?.lifecycle?.recordDispatch?.('accepted', freshNativeId, executorId)
          markRetry()
          await new Promise<void>((done) => {
            releaseRetry = done
          })
          yield { agentId, type: 'turn.started', turnId: runInput.runId }
          yield {
            agentId,
            type: 'text.delta',
            turnId: runInput.runId,
            outputId: runInput.runId,
            text: 'Fresh retry reply',
          }
          yield { agentId, type: 'turn.completed', turnId: runInput.runId, outcome: 'completed' }
          runInput.host?.effects?.reportNativeEffects?.({
            runId: runInput.runId,
            generation: runInput.nativeGeneration!,
            state: 'settled',
          })
        },
      })
    })

    setPreparingSpy.mockClear()
    const turn2 = await h.flow.send(sendDirectArch('@arch Follow-up arch check', priorArchRunId))
    expect(turn2.ok).toBe(true)
    if (!turn2.ok) throw new Error(turn2.error.message)
    const retryRunId = turn2.value.runs[0]!.id

    await enteredRetry
    expect(await h.isRunPreparingViaLoad(retryRunId)).toBe(true)
    // Verify dispatch preparing was set initially AND explicitly restored for the fresh retry!
    const dispatchSetCalls = setPreparingSpy.mock.calls.filter(
      ([sid, rid, preparing, reason]) =>
        sid === h.sessionId && rid === retryRunId && preparing && reason === 'dispatch',
    )
    expect(dispatchSetCalls).toHaveLength(2)

    releaseRetry()
    await h.waitForIdle()
    expect(attempt).toBe(2)
    expect(await h.isRunPreparingViaLoad(retryRunId)).toBe(false)
  })

  it('R03: started.patch carries preparing=true atomically on first emission without an orphan pre-patch, and cleans up on sync execute failure', async () => {
    const h = await createConversationHarness()
    const publishedPatches: ConversationPatch[] = []
    const unsubscribe = h.core.subscribe((patch) => {
      publishedPatches.push(patch)
    })
    let releaseRun!: () => void
    const enteredRun = new Promise<void>((resolveRun) => {
      harnessState.script = () => ({
        run: async function* (agentId, executorId, runInput) {
          const nativeId = randomUUID()
          runInput.host?.lifecycle?.recordExecutor?.(executorId)
          runInput.host?.lifecycle?.recordDispatch?.('accepted', nativeId, executorId)
          yield { agentId, type: 'session.started', nativeSessionId: nativeId }
          resolveRun()
          await new Promise<void>((done) => {
            releaseRun = done
          })
          yield { agentId, type: 'turn.started', turnId: runInput.runId }
          yield {
            agentId,
            type: 'text.delta',
            turnId: runInput.runId,
            outputId: runInput.runId,
            text: 'Atomic preparing reply',
          }
          yield { agentId, type: 'turn.completed', turnId: runInput.runId, outcome: 'completed' }
          runInput.host?.effects?.reportNativeEffects?.({
            runId: runInput.runId,
            generation: runInput.nativeGeneration!,
            state: 'settled',
          })
        },
      })
    })

    try {
      const sent = await h.flow.send(h.makeSendInput('Check atomic preparing'))
      expect(sent.ok).toBe(true)
      if (!sent.ok) throw new Error(sent.error.message)
      const runId = sent.value.runs[0]!.id
      // Returned started.patch MUST already carry preparing=true on the very first emission!
      expect(sent.value.runs[0]?.preparing).toBe(true)
      // First broadcast patch for this run MUST be the user message + run patch, not an orphan metadataPatch.
      const firstRunPatch = publishedPatches.find((p) => p.runs.some((r) => r.id === runId))
      expect(firstRunPatch?.messages.some((m) => m.message.role === 'user')).toBe(true)
      expect(firstRunPatch?.runs.find((r) => r.id === runId)?.preparing).toBe(true)

      await enteredRun
      const patchIndexBeforeRelease = publishedPatches.length
      releaseRun()
      await h.waitForIdle()
      expect(await h.isRunPreparingViaLoad(runId)).toBe(false)

      // R04: turn.started must clear `preparing` atomically inside its own published patch with
      // zero preceding standalone `runs`-only orphan patch clearing `preparing` first.
      const postReleaseRunPatches = publishedPatches
        .slice(patchIndexBeforeRelease)
        .filter((patch) => patch.runs.some((r) => r.id === runId))
      expect(postReleaseRunPatches.length).toBeGreaterThan(0)
      const firstClearedIdx = postReleaseRunPatches.findIndex(
        (patch) => patch.runs.find((r) => r.id === runId)?.preparing !== true,
      )
      expect(firstClearedIdx).toBe(0)
      const firstClearedPatch = postReleaseRunPatches[0]!
      const clearedRun = firstClearedPatch.runs.find((r) => r.id === runId)
      expect(clearedRun?.preparing).not.toBe(true)
      // Verify the patch that cleared `preparing` is the turn.started lifecycle patch (not a separate pre-patch).
      const duplicateSameStateFollowup =
        postReleaseRunPatches.length > 1 &&
        postReleaseRunPatches[0]!.messages.length === 0 &&
        postReleaseRunPatches[0]!.activities.length === 0 &&
        postReleaseRunPatches[1]!.messages.length === 0 &&
        postReleaseRunPatches[1]!.activities.length === 0 &&
        postReleaseRunPatches[0]!.runs.find((r) => r.id === runId)?.status ===
          postReleaseRunPatches[1]!.runs.find((r) => r.id === runId)?.status &&
        postReleaseRunPatches[0]!.runs.find((r) => r.id === runId)?.preparing ===
          postReleaseRunPatches[1]!.runs.find((r) => r.id === runId)?.preparing
      expect(duplicateSameStateFollowup).toBe(false)

      // Synchronous execute() throw must immediately clear preparingRunIds so no slot leaks.
      const patchCountBeforeFail = publishedPatches.length
      const execSpy = vi.spyOn(h.core.executor, 'execute').mockImplementationOnce(() => {
        throw new Error('simulated sync execute conflict')
      })
      try {
        const failedSend = await h.flow.send(h.makeSendInput('Trigger sync execute failure'))
        expect(failedSend.ok).toBe(false)
        const failedRunId = publishedPatches
          .slice(patchCountBeforeFail)
          .flatMap((p) => p.runs)
          .find((r) => r.id !== runId)?.id
        expect(failedRunId).toBeTruthy()
        expect(h.core.liveProjection.hasPreparingReason(failedRunId!, 'dispatch')).toBe(false)
        expect(await h.isRunPreparingViaLoad(failedRunId!)).toBe(false)
      } finally {
        execSpy.mockRestore()
      }
    } finally {
      unsubscribe()
    }
  })
})
