import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { AgentRunInput } from '@pact/agent-runtime'
import type {
  AgentRun,
  ConversationSendInput,
  DiagnosticEvent,
  NormalizedAgentEvent,
  RuntimeAgentId,
  SessionRoleInput,
} from '@pact/contracts'

import { defaultBuiltInAdvisorRole, LEAD_ROLE_ID } from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'

import type {
  ReadOnlyGitAuditEntry,
  ReadOnlyGitSnapshotResult,
} from './coordinators/read-only-dirty-check.js'

import { ProjectFileReader } from '../project-file/project-file-reader.js'
import { RuntimePreparation } from '../runtime-preparation/runtime-preparation.js'
import { runDirectoryWorker } from '../workspace-changes/directory-worker.test-support.js'
import { ConversationRuntimeCore } from './conversation-runtime-core.js'
import { Conversation } from './conversation.js'
import * as dirtyCheck from './coordinators/read-only-dirty-check.js'
import { RunExecutor } from './coordinators/run-executor.js'

interface DelegationSpec {
  readonly roleSlug: string
  readonly goal: string
  readonly doneCriteria: string
  readonly deliveryMode?: 'on_result' | 'with_batch'
}

interface MockTurnDirective {
  readonly delegates?: readonly DelegationSpec[]
  readonly hold?: Promise<void>
  readonly onRun?: (input: AgentRunInput) => void | Promise<void>
  readonly onStarted?: (input: AgentRunInput) => void | Promise<void>
  readonly beforeComplete?: (input: AgentRunInput) => void | Promise<void>
  readonly answer?: string
}

const state = vi.hoisted(() => ({
  runs: [] as AgentRunInput[],
  diagnostics: [] as DiagnosticEvent[],
  handler: undefined as ((input: AgentRunInput) => MockTurnDirective | undefined) | undefined,
  gitObserver: undefined as
    | ((args: readonly string[], cwd: string, signal?: AbortSignal) => void | Promise<void>)
    | undefined,
  statusScans: [] as Array<{ cwd: string; ts: number }>,
  overrideCapture: undefined as
    | ((
        cwd: string,
        signal?: AbortSignal,
        options?: Parameters<typeof dirtyCheck.captureReadOnlyGitSnapshot>[2],
        actual?: typeof dirtyCheck.captureReadOnlyGitSnapshot,
      ) => Promise<ReadOnlyGitSnapshotResult>)
    | undefined,
  captureCalls: [] as Array<{
    cwd: string
    hasBeforeWorktreeScan: boolean
    signal: AbortSignal | undefined
  }>,
}))

vi.mock('../../diagnostics/utility-log.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../diagnostics/utility-log.js')>()
  return {
    ...actual,
    recordDiagnostic: (event: DiagnosticEvent) => {
      state.diagnostics.push(event)
      actual.recordDiagnostic(event)
    },
  }
})

vi.mock('../workspace-changes/workspace-git.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace-changes/workspace-git.js')>()
  return {
    ...actual,
    workspaceGitBuffer: async (
      args: string[],
      cwd: string,
      signal: AbortSignal,
      options?: Parameters<typeof actual.workspaceGitBuffer>[3],
    ) => {
      if (args.includes('status') && args.includes('--porcelain=v1')) {
        state.statusScans.push({ cwd, ts: performance.now() })
      }
      if (state.gitObserver) {
        await state.gitObserver(args, cwd, signal)
      }
      return actual.workspaceGitBuffer(args, cwd, signal, options)
    },
  }
})

vi.mock('./coordinators/read-only-dirty-check.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./coordinators/read-only-dirty-check.js')>()
  return {
    ...actual,
    captureReadOnlyGitSnapshot: async (
      cwd: string,
      signal?: AbortSignal,
      options?: Parameters<typeof actual.captureReadOnlyGitSnapshot>[2],
    ) => {
      state.captureCalls.push({
        cwd,
        hasBeforeWorktreeScan: Boolean(options?.beforeWorktreeScan),
        signal,
      })
      if (state.overrideCapture) {
        return state.overrideCapture(cwd, signal, options, actual.captureReadOnlyGitSnapshot)
      }
      return actual.captureReadOnlyGitSnapshot(cwd, signal, options)
    },
  }
})

async function* runMockAgent(
  agentId: RuntimeAgentId,
  executorId: string,
  input: AgentRunInput,
  signal: AbortSignal,
): AsyncGenerator<NormalizedAgentEvent> {
  state.runs.push(input)
  const directive = state.handler?.(input)
  await directive?.onRun?.(input)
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
  if (signal.aborted) {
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
    if (enqueue) {
      await Promise.all(
        directive.delegates.map((d) =>
          Promise.resolve(
            enqueue({
              nativeCallId: randomUUID(),
              roleSlug: d.roleSlug,
              goal: d.goal,
              doneCriteria: d.doneCriteria,
              ...(d.deliveryMode ? { deliveryMode: d.deliveryMode } : {}),
            }),
          ),
        ),
      )
    }
  }
  await directive?.beforeComplete?.(input)
  yield {
    agentId,
    type: 'text.completed',
    turnId: input.runId,
    outputId: input.runId,
    text: directive?.answer ?? `${input.roleSlug ?? agentId} done.`,
  }
  yield { agentId, type: 'turn.completed', turnId: input.runId, outcome: 'completed' }
  input.host?.effects?.reportNativeEffects?.({
    runId: input.runId,
    generation: input.nativeGeneration!,
    state: 'settled',
  })
}

vi.mock('./claude-agent-adapter.js', () => ({
  ClaudeAgentAdapter: class {
    readonly executorId = randomUUID()
    async *run(input: AgentRunInput, signal: AbortSignal) {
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
    async *run(input: AgentRunInput, signal: AbortSignal) {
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
    async *run(input: AgentRunInput, signal: AbortSignal) {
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

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  state.runs.length = 0
  state.diagnostics.length = 0
  state.handler = undefined
  state.gitObserver = undefined
  state.statusScans.length = 0
  state.overrideCapture = undefined
  state.captureCalls.length = 0
  await Promise.all(cleanups.splice(0).map((fn) => fn()))
})

function makeRole(slug: string, position: number): SessionRoleInput {
  return {
    id: randomUUID(),
    slug,
    isBuiltin: false,
    displayName: `Role ${slug}`,
    specialty: `Specialist ${slug}`,
    capability: 'read_only',
    agentId: 'codex',
    model: null,
    effort: null,
    speed: 'native',
    instructions: `Inspect as ${slug}.`,
    position,
  }
}

async function createGitRepo(options?: { withSubmodule?: boolean | undefined }): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'pact-m5d-repo-')))
  execFileSync('git', ['init', '-q'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'test@pact.local'], { cwd: dir })
  execFileSync('git', ['config', 'user.name', 'Pact Test'], { cwd: dir })
  await writeFile(join(dir, 'README.md'), 'initial\n', 'utf8')
  execFileSync('git', ['add', 'README.md'], { cwd: dir })
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir })

  if (options?.withSubmodule) {
    const subDir = await realpath(await mkdtemp(join(tmpdir(), 'pact-m5d-sub-')))
    execFileSync('git', ['init', '-q'], { cwd: subDir })
    execFileSync('git', ['config', 'user.email', 'test@pact.local'], { cwd: subDir })
    execFileSync('git', ['config', 'user.name', 'Pact Test'], { cwd: subDir })
    await writeFile(join(subDir, 'sub.txt'), 'sub-initial\n', 'utf8')
    execFileSync('git', ['add', 'sub.txt'], { cwd: subDir })
    execFileSync('git', ['commit', '-q', '-m', 'sub init'], { cwd: subDir })
    execFileSync(
      'git',
      ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', subDir, 'sub'],
      {
        cwd: dir,
      },
    )
    execFileSync('git', ['commit', '-q', '-m', 'add sub'], { cwd: dir })
    cleanups.push(() => rm(subDir, { recursive: true, force: true }))
  }

  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function createFixture(options?: {
  directory?: string
  projectKind?: 'git' | 'directory'
  roleCount?: number
  withSubmodule?: boolean
}) {
  const projectKind = options?.projectKind ?? 'git'
  const directory =
    options?.directory ??
    (projectKind === 'git'
      ? await createGitRepo({ withSubmodule: options?.withSubmodule })
      : await realpath(await mkdtemp(join(tmpdir(), 'pact-m5d-dir-'))))
  if (!options?.directory && projectKind === 'directory') {
    await writeFile(join(directory, 'notes.txt'), 'plain\n', 'utf8')
    cleanups.push(() => rm(directory, { recursive: true, force: true }))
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
    name: 'M5d Test Project',
    directoryPath: directory,
    kind: projectKind,
    createdAt,
  })
  const roleCount = options?.roleCount ?? 6
  const extraRoles = Array.from({ length: roleCount }, (_, i) => makeRole(`spec-${i + 1}`, i + 1))
  db.sessionRepository.create(
    { id: sessionId, projectId, title: 'M5d Session', createdAt },
    {
      lead: { agentId: 'claude', model: null, effort: null },
      permissionMode: 'auto',
      roles: [defaultBuiltInAdvisorRole('codex'), ...extraRoles],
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
  const core: ConversationRuntimeCore = Reflect.get(flow, 'core')

  cleanups.push(async () => {
    try {
      if (!core.baseShutdownDone) await flow.dispose()
    } finally {
      db.close()
    }
  })

  const makeSendInput = (
    content: string,
    targetSessionId: string = sessionId,
    independentReview?: true,
  ): ConversationSendInput => {
    const page = db.conversationRepository.readPage({ scope: 'drafts', sessionId: targetSessionId })
    if (page.scope !== 'drafts') throw new Error('missing drafts')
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
      { timeout: 15_000, interval: 15 },
    )
  }

  return { db, flow, core, directory, projectId, sessionId, makeSendInput, waitForIdle, extraRoles }
}

function makeFakeSnapshot(marker: string): ReadOnlyGitSnapshotResult {
  return {
    status: 'captured',
    snapshot: {
      rootDevice: '1',
      rootInode: '100',
      headCommitOid: 'a'.repeat(40),
      subtreeTreeOid: 'b'.repeat(40),
      entries: new Map([
        [
          '0123456789abcdef',
          {
            displayPath: `${marker}.ts`,
            xy: ' M',
            entryType: 'file',
            modeBits: 0o644,
            size: 12,
            digestCoverage: 'hashed',
            contentDigest: 'c'.repeat(64),
            indexSignature: '',
          },
        ],
      ]),
    },
  }
}

function makeSpecialistRun(overrides: Partial<AgentRun> = {}): AgentRun {
  const now = new Date().toISOString()
  return {
    id: overrides.id ?? randomUUID(),
    sessionId: overrides.sessionId ?? randomUUID(),
    userMessageId: overrides.userMessageId ?? randomUUID(),
    agentId: 'codex',
    roleId: overrides.roleId ?? 'role-spec',
    roleSlug: overrides.roleSlug ?? 'spec-1',
    roleDisplayName: 'Spec 1',
    roleCapability: 'read_only',
    rolePersistence: 'ephemeral_cold',
    turnWriteAccess: 'read_only',
    contextMode: 'clean_brief',
    runPurpose: overrides.runPurpose ?? 'delegated_specialist',
    delegationId: overrides.delegationId ?? randomUUID(),
    fanoutBatchId: 'fanoutBatchId' in overrides ? overrides.fanoutBatchId : randomUUID(),
    status: 'running',
    attemptCount: 1,
    settingsRevision: 1,
    model: null,
    effort: null,
    permissionMode: 'auto',
    nativeEffectsState: 'not_dispatched',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

interface FlightInspector {
  readonly key: string
  readonly canonicalCwd: string
  readonly abortController: AbortController
  readonly promise: Promise<ReadOnlyGitSnapshotResult>
  sealed: boolean
  waiters: number
}

function getFlights(executor: RunExecutor): Set<FlightInspector> {
  return Reflect.get(executor, 'readOnlyBaselineFlights')
}

function getAuditSnapshots(executor: RunExecutor): Map<string, ReadOnlyGitAuditEntry> {
  return Reflect.get(executor, 'readOnlyGitSnapshots')
}

function callCaptureFanoutBaseline(
  executor: RunExecutor,
  run: AgentRun,
  cwd: string,
  canonicalAuditCwd: string,
  signal: AbortSignal,
): Promise<ReadOnlyGitSnapshotResult> {
  const fn: (
    r: AgentRun,
    c: string,
    cc: string,
    s: AbortSignal,
  ) => Promise<ReadOnlyGitSnapshotResult> = Reflect.get(executor, 'captureFanoutBaseline')
  return fn.call(executor, run, cwd, canonicalAuditCwd, signal)
}

function registerAuditEntry(
  executor: RunExecutor,
  runId: string,
  cwd: string,
  concurrentWriteOverlapped = false,
): ReadOnlyGitAuditEntry {
  const entry: ReadOnlyGitAuditEntry = {
    cwd,
    canonicalCwd: cwd,
    concurrentWriteOverlapped,
  }
  getAuditSnapshots(executor).set(runId, entry)
  return entry
}

describe('M5d: Fan-out read-only Git baseline single-flight (D01–D30)', () => {
  it('D01 & D25: 6-way concurrent delegated readers coalesce into 1 physical baseline and retain synthesis write access', async () => {
    const f = await createFixture({ roleCount: 6 })
    let leadTurns = 0
    const hold = Promise.withResolvers<void>()
    let started = 0
    let baselineStatusCount = 0

    state.handler = (input) => {
      if (input.roleId === LEAD_ROLE_ID) {
        leadTurns += 1
        if (leadTurns === 1) {
          return {
            delegates: Array.from({ length: 6 }, (_, i) => ({
              roleSlug: `spec-${i + 1}`,
              goal: `Audit part ${i + 1}`,
              doneCriteria: 'Report',
              deliveryMode: 'with_batch' as const,
            })),
          }
        }
        return { answer: 'Synthesis complete.' }
      }
      return {
        hold: hold.promise,
        onStarted: () => {
          started += 1
          if (started === 6) {
            baselineStatusCount = state.statusScans.length
            hold.resolve()
          }
        },
        answer: `Done ${input.roleSlug}`,
      }
    }

    expect((await f.flow.send(f.makeSendInput('Inspect all 6 modules and fix.'))).ok).toBe(true)
    await f.waitForIdle()

    expect(baselineStatusCount).toBe(1)
    expect(getFlights(f.core.executor).size).toBe(0)

    const runs = f.db.conversationRepository.read(f.sessionId).runs
    const specialists = runs.filter((r) => r.runPurpose === 'delegated_specialist')
    const synthesis = runs.find((r) => r.runPurpose === 'delegation_synthesis')
    expect(specialists).toHaveLength(6)
    for (const spec of specialists) {
      const ev = f.db.conversationRepository.writes.evidence(spec.id)
      expect(ev?.baseline).toBeTruthy()
      expect(ev?.completion).toBeTruthy()
      expect(ev?.verified).toBe(true)
    }
    expect(synthesis?.turnWriteAccess).toBe('write')
    const synthInput = state.runs.find((r) => r.runPurpose === 'delegation_synthesis')
    expect(synthInput?.promptEnvelope.workspaceFreshness?.coverage).toBe('complete')
    expect(synthInput?.promptEnvelope.workspaceFreshness?.reports.every((r) => r.verified)).toBe(
      true,
    )
  })

  it('D02, D03 & D04: isolates by sessionId, fanoutBatchId, and raw cwd (symlink vs canonical fails closed)', async () => {
    const f = await createFixture({ roleCount: 2 })
    const gate = Promise.withResolvers<void>()
    let startedCaptures = 0

    state.overrideCapture = async (cwd, signal, options, actual) => {
      startedCaptures += 1
      await gate.promise
      return actual!(cwd, signal, options)
    }

    const r1 = makeSpecialistRun({ sessionId: 'sess-A', fanoutBatchId: 'batch-1' })
    const r2DiffSession = makeSpecialistRun({ sessionId: 'sess-B', fanoutBatchId: 'batch-1' })
    const r3DiffBatch = makeSpecialistRun({ sessionId: 'sess-A', fanoutBatchId: 'batch-2' })
    for (const r of [r1, r2DiffSession, r3DiffBatch]) {
      registerAuditEntry(f.core.executor, r.id, f.directory)
    }

    const ac = new AbortController()
    const p1 = callCaptureFanoutBaseline(f.core.executor, r1, f.directory, f.directory, ac.signal)
    const p2 = callCaptureFanoutBaseline(
      f.core.executor,
      r2DiffSession,
      f.directory,
      f.directory,
      ac.signal,
    )
    const p3 = callCaptureFanoutBaseline(
      f.core.executor,
      r3DiffBatch,
      f.directory,
      f.directory,
      ac.signal,
    )

    await vi.waitFor(() => expect(startedCaptures).toBe(3))
    expect(getFlights(f.core.executor).size).toBe(3)
    gate.resolve()
    const results = await Promise.all([p1, p2, p3])
    expect(results.every((r) => r.status === 'captured')).toBe(true)
    expect(getFlights(f.core.executor).size).toBe(0)

    // D04: symlink pointing to same canonical directory must never reuse canonical flight and must fail closed.
    state.overrideCapture = undefined
    const linkParent = await realpath(await mkdtemp(join(tmpdir(), 'pact-m5d-sym-')))
    cleanups.push(() => rm(linkParent, { recursive: true, force: true }))
    const symCwd = join(linkParent, 'repo-link')
    await symlink(f.directory, symCwd)

    const symResult = await dirtyCheck.captureReadOnlyGitSnapshot(symCwd, ac.signal)
    expect(symResult).toEqual({ status: 'unavailable', reason: 'worktree_root_redirected' })
  })

  it('D05, D06 & D28: enforces zero TTL after settlement and seals at beforeWorktreeScan (including async finally cleanup)', async () => {
    const f = await createFixture({ roleCount: 2 })
    const beforeScanEntered = Promise.withResolvers<void>()
    const finishScan = Promise.withResolvers<void>()
    let callIndex = 0

    state.overrideCapture = async (_cwd, _signal, options) => {
      callIndex += 1
      const id = callIndex
      if (id === 1) {
        options?.beforeWorktreeScan?.()
        beforeScanEntered.resolve()
        await finishScan.promise
        // Simulates post-observation async finally delay before Promise resolves (D28).
        await new Promise((r) => setTimeout(r, 20))
        return makeFakeSnapshot('flight-1')
      }
      return makeFakeSnapshot(`flight-${id}`)
    }

    const r1 = makeSpecialistRun({ sessionId: f.sessionId, fanoutBatchId: 'batch-1' })
    const r2LateSealed = makeSpecialistRun({ sessionId: f.sessionId, fanoutBatchId: 'batch-1' })
    const r3Wave2 = makeSpecialistRun({ sessionId: f.sessionId, fanoutBatchId: 'batch-1' })
    for (const r of [r1, r2LateSealed, r3Wave2]) {
      registerAuditEntry(f.core.executor, r.id, f.directory)
    }

    const ac = new AbortController()
    const p1 = callCaptureFanoutBaseline(f.core.executor, r1, f.directory, f.directory, ac.signal)
    await beforeScanEntered.promise

    // Flight 1 is sealed at line 1376 before worktree scan -> r2 MUST NOT join F1 (D06 & D28).
    const p2 = callCaptureFanoutBaseline(
      f.core.executor,
      r2LateSealed,
      f.directory,
      f.directory,
      ac.signal,
    )
    const res2 = await p2
    expect(res2.status === 'captured' && [...res2.snapshot.entries.values()][0]?.displayPath).toBe(
      'flight-2.ts',
    )

    finishScan.resolve()
    const res1 = await p1
    expect(res1.status === 'captured' && [...res1.snapshot.entries.values()][0]?.displayPath).toBe(
      'flight-1.ts',
    )
    expect(getFlights(f.core.executor).size).toBe(0)

    // D05: Zero TTL — Wave 2 member after F1 settled starts a brand-new capture.
    const res3 = await callCaptureFanoutBaseline(
      f.core.executor,
      r3Wave2,
      f.directory,
      f.directory,
      ac.signal,
    )
    expect(res3.status === 'captured' && [...res3.snapshot.entries.values()][0]?.displayPath).toBe(
      'flight-3.ts',
    )
    expect(callIndex).toBe(3)
  })

  it('D07, D08, D09 & D30: supports partial Stop, sync last-waiter abort, non-negative refcount, and delayed finally safety', async () => {
    const f = await createFixture({ roleCount: 3 })
    const f1Gate = Promise.withResolvers<void>()
    const f1Started = Promise.withResolvers<void>()
    const f2Gate = Promise.withResolvers<void>()
    let f1Signal: AbortSignal | undefined
    let invocations = 0

    state.overrideCapture = async (_cwd, signal) => {
      invocations += 1
      if (invocations === 1) {
        f1Signal = signal
        f1Started.resolve()
        await f1Gate.promise
        return makeFakeSnapshot('flight-1')
      }
      await f2Gate.promise
      return makeFakeSnapshot('flight-2')
    }

    const rA = makeSpecialistRun({ sessionId: f.sessionId, fanoutBatchId: 'batch-stop' })
    const rB = makeSpecialistRun({ sessionId: f.sessionId, fanoutBatchId: 'batch-stop' })
    const rC = makeSpecialistRun({ sessionId: f.sessionId, fanoutBatchId: 'batch-stop' })
    for (const r of [rA, rB, rC]) registerAuditEntry(f.core.executor, r.id, f.directory)

    const acA = new AbortController()
    const acB = new AbortController()
    const acC = new AbortController()

    // D07: A creates F1, B joins F1, A aborts -> B must still receive F1 result, F1 not aborted!
    const pA = callCaptureFanoutBaseline(f.core.executor, rA, f.directory, f.directory, acA.signal)
    const pB = callCaptureFanoutBaseline(f.core.executor, rB, f.directory, f.directory, acB.signal)
    await f1Started.promise
    const f1 = [...getFlights(f.core.executor)][0]!
    expect(f1.waiters).toBe(2)

    acA.abort()
    expect(f1.waiters).toBe(1) // synchronous decrement
    expect(f1Signal?.aborted).toBe(false)
    expect(await pA).toEqual({ status: 'unavailable', reason: 'snapshot_aborted' })

    // D08 & D30: Last waiter (B) aborts -> SYNCHRONOUSLY seals and aborts shared controller before microtask finally!
    acB.abort()
    expect(f1.waiters).toBe(0)
    expect(f1.sealed).toBe(true)
    expect(f1Signal?.aborted).toBe(true)
    expect(await pB).toEqual({ status: 'unavailable', reason: 'snapshot_aborted' })
    expect(f1.waiters).toBe(0) // double release in finally never goes negative!

    // D09: C arrives while F1 is still pending (delayed finally) -> C creates fresh F2; when F1 settles late, F2 is NOT deleted!
    const pC = callCaptureFanoutBaseline(f.core.executor, rC, f.directory, f.directory, acC.signal)
    await vi.waitFor(() => expect(invocations).toBe(2))
    expect(getFlights(f.core.executor).size).toBe(2)

    f1Gate.resolve()
    await vi.waitFor(() => expect(getFlights(f.core.executor).size).toBe(1))
    const remaining = [...getFlights(f.core.executor)][0]!
    expect(remaining).not.toBe(f1)

    f2Gate.resolve()
    const resC = await pC
    expect(resC.status === 'captured' && [...resC.snapshot.entries.values()][0]?.displayPath).toBe(
      'flight-2.ts',
    )
    expect(getFlights(f.core.executor).size).toBe(0)
  })

  it('D10, D11, D12 & D13: seals overlapping flights on transient writer, parent/child/cross-session mutation, and writes.checkoutWriterActive()', async () => {
    const f = await createFixture({ roleCount: 3 })
    const nestedDir = join(f.directory, 'packages', 'sub')
    await mkdir(nestedDir, { recursive: true })

    const f1Gate = Promise.withResolvers<void>()
    let invocations = 0
    state.overrideCapture = async () => {
      invocations += 1
      if (invocations === 1) {
        await f1Gate.promise
        return makeFakeSnapshot('f1')
      }
      return makeFakeSnapshot(`f${invocations}`)
    }

    const r1 = makeSpecialistRun({ sessionId: f.sessionId, fanoutBatchId: 'batch-w' })
    const r2 = makeSpecialistRun({ sessionId: f.sessionId, fanoutBatchId: 'batch-w' })
    const r3 = makeSpecialistRun({ sessionId: f.sessionId, fanoutBatchId: 'batch-w' })
    for (const r of [r1, r2, r3]) registerAuditEntry(f.core.executor, r.id, f.directory)

    const ac = new AbortController()
    const p1 = callCaptureFanoutBaseline(f.core.executor, r1, f.directory, f.directory, ac.signal)
    await vi.waitFor(() => expect(invocations).toBe(1))

    // D10/D11/D12: Mutation on overlapping subdirectory (covers Write Run, Undo, Worktree, cross-session) seals F1 immediately!
    f.core.executor.markWorkspaceMutation(nestedDir)
    expect([...getFlights(f.core.executor)][0]?.sealed).toBe(true)
    expect(getAuditSnapshots(f.core.executor).get(r1.id)?.concurrentWriteOverlapped).toBe(true)

    // r2 arrives after transient writer ended -> MUST NOT reuse sealed F1.
    const res2 = await callCaptureFanoutBaseline(
      f.core.executor,
      r2,
      f.directory,
      f.directory,
      ac.signal,
    )
    expect(res2.status === 'captured' && [...res2.snapshot.entries.values()][0]?.displayPath).toBe(
      'f2.ts',
    )

    f1Gate.resolve()
    await p1
    expect(getFlights(f.core.executor).size).toBe(0)

    // D13: writes.checkoutWriterActive(sessionId) === true prevents creating/joining a flight and seals any open flight.
    const f3Gate = Promise.withResolvers<void>()
    let prevInv = invocations
    state.overrideCapture = async () => {
      invocations += 1
      if (invocations === prevInv + 1) {
        await f3Gate.promise
        return makeFakeSnapshot('open-before-occupied')
      }
      return makeFakeSnapshot('occupied-fallback')
    }
    const r4 = makeSpecialistRun({ sessionId: f.sessionId, fanoutBatchId: 'batch-occ' })
    registerAuditEntry(f.core.executor, r4.id, f.directory)
    const p4 = callCaptureFanoutBaseline(f.core.executor, r4, f.directory, f.directory, ac.signal)
    await vi.waitFor(() => expect(getFlights(f.core.executor).size).toBe(1))

    const occSpy = vi.spyOn(f.core.writes, 'checkoutWriterActive').mockReturnValue(true)
    try {
      const res3 = await callCaptureFanoutBaseline(
        f.core.executor,
        r3,
        f.directory,
        f.directory,
        ac.signal,
      )
      expect(
        res3.status === 'captured' && [...res3.snapshot.entries.values()][0]?.displayPath,
      ).toBe('occupied-fallback.ts')
      expect([...getFlights(f.core.executor)][0]?.sealed).toBe(true)
    } finally {
      occSpy.mockRestore()
    }
    f3Gate.resolve()
    await p4
  })

  it('D14, D15, D16 & D17: isolates per-run unavailable diagnostics, preserves 64-entry capacity full & 16-flight cap without eviction', async () => {
    const f = await createFixture({ roleCount: 2 })

    // D14 & D15: Shared timeout/unavailable logs per-run diagnostic ONLY for owned non-aborted waiters; no retry.
    const gate = Promise.withResolvers<void>()
    let calls = 0
    const sharedCapture = async () => {
      calls += 1
      await gate.promise
      return dirtyCheck.emitUnavailable('snapshot_timeout_or_aborted')
    }
    const snapshots = new Map<string, ReadOnlyGitAuditEntry>()
    const activeWriteCheckouts = new Map<string, string>()
    const requiredRuns: string[] = []
    const resultRuns: string[] = []
    const conversations = {
      recordReadOnlyGitAuditRequired: (input: { runId: string }) => {
        requiredRuns.push(input.runId)
      },
      recordReadOnlyGitAuditResult: (input: { runId: string }) => {
        resultRuns.push(input.runId)
        return undefined
      },
      recordReadOnlyGitAuditUnavailable: () => undefined,
    }
    const runOwned = makeSpecialistRun({ sessionId: f.sessionId, fanoutBatchId: 'batch-err' })
    const runOwned2 = makeSpecialistRun({ sessionId: f.sessionId, fanoutBatchId: 'batch-err' })
    const runCancelled = makeSpecialistRun({ sessionId: f.sessionId, fanoutBatchId: 'batch-err' })
    const acOwned = new AbortController()
    const acOwned2 = new AbortController()
    const acCancelled = new AbortController()

    const sharedPromise = sharedCapture()
    const pOwned = dirtyCheck.prepareReadOnlyGitAuditBaseline({
      snapshots,
      activeWriteCheckouts,
      conversations,
      publishIfOpen: () => undefined,
      isOwnedAndOpen: () => true,
      run: runOwned,
      cwd: f.directory,
      canonicalAuditCwd: f.directory,
      signal: acOwned.signal,
      captureSnapshot: () => sharedPromise,
    })
    const pOwned2 = dirtyCheck.prepareReadOnlyGitAuditBaseline({
      snapshots,
      activeWriteCheckouts,
      conversations,
      publishIfOpen: () => undefined,
      isOwnedAndOpen: () => true,
      run: runOwned2,
      cwd: f.directory,
      canonicalAuditCwd: f.directory,
      signal: acOwned2.signal,
      captureSnapshot: () => sharedPromise,
    })
    const pCancelled = dirtyCheck.prepareReadOnlyGitAuditBaseline({
      snapshots,
      activeWriteCheckouts,
      conversations,
      publishIfOpen: () => undefined,
      isOwnedAndOpen: () => !acCancelled.signal.aborted,
      run: runCancelled,
      cwd: f.directory,
      canonicalAuditCwd: f.directory,
      signal: acCancelled.signal,
      captureSnapshot: () => sharedPromise,
    })

    acCancelled.abort()
    gate.resolve()
    await Promise.all([pOwned, pOwned2, pCancelled])

    expect(calls).toBe(1) // no retry (D15)
    expect(requiredRuns).toEqual([runOwned.id, runOwned2.id])
    expect(resultRuns).toEqual([runOwned.id, runOwned2.id])
    expect(snapshots.has(runCancelled.id)).toBe(false)
    const auditDiags = state.diagnostics.filter(
      (d) => d.delegationStage === 'readonly_audit' && d.readonlyAuditStage === 'baseline',
    )
    expect(auditDiags.map((d) => d.runId)).toEqual([runOwned.id, runOwned2.id])

    // D16: 64 protected entries in snapshots -> persists audit_snapshot_capacity_full and never calls captureSnapshot.
    const fullMap = new Map<string, ReadOnlyGitAuditEntry>()
    for (let i = 0; i < 64; i += 1) {
      fullMap.set(`protected-${i}`, {
        cwd: f.directory,
        canonicalCwd: f.directory,
        concurrentWriteOverlapped: false,
      })
    }
    let captureInvokedOnFull = false
    const unavailableReasons: string[] = []
    await dirtyCheck.prepareReadOnlyGitAuditBaseline({
      snapshots: fullMap,
      activeWriteCheckouts,
      conversations: {
        recordReadOnlyGitAuditRequired: () => undefined,
        recordReadOnlyGitAuditResult: (input) => {
          unavailableReasons.push(input.outcome.reason)
          return undefined
        },
        recordReadOnlyGitAuditUnavailable: () => undefined,
      },
      publishIfOpen: () => undefined,
      isOwnedAndOpen: () => true,
      isProtectedSnapshotKey: () => true,
      run: makeSpecialistRun({ sessionId: f.sessionId, fanoutBatchId: 'batch-full' }),
      cwd: f.directory,
      canonicalAuditCwd: f.directory,
      signal: new AbortController().signal,
      captureSnapshot: async () => {
        captureInvokedOnFull = true
        return makeFakeSnapshot('never')
      },
    })
    expect(captureInvokedOnFull).toBe(false)
    expect(unavailableReasons).toEqual(['audit_snapshot_capacity_full'])

    // D17: 16 active flights -> 17th distinct key degrades to independent capture without evicting; existing open flight still joinable!
    const hold16 = Promise.withResolvers<void>()
    let capCount = 0
    state.overrideCapture = async (_cwd, _signal, options) => {
      capCount += 1
      if (options?.beforeWorktreeScan) {
        await hold16.promise
        return makeFakeSnapshot(`shared-${capCount}`)
      }
      return makeFakeSnapshot('unshared-overflow')
    }
    const ac16 = new AbortController()
    const pending16: Promise<ReadOnlyGitSnapshotResult>[] = []
    for (let i = 0; i < 16; i += 1) {
      const r = makeSpecialistRun({ sessionId: f.sessionId, fanoutBatchId: `b-${i}` })
      registerAuditEntry(f.core.executor, r.id, f.directory)
      pending16.push(
        callCaptureFanoutBaseline(f.core.executor, r, f.directory, f.directory, ac16.signal),
      )
    }
    await vi.waitFor(() => expect(getFlights(f.core.executor).size).toBe(16))

    // Join existing open flight b-0 while at capacity 16 -> MUST succeed and reuse b-0!
    const rJoin0 = makeSpecialistRun({ sessionId: f.sessionId, fanoutBatchId: 'b-0' })
    registerAuditEntry(f.core.executor, rJoin0.id, f.directory)
    const pJoin0 = callCaptureFanoutBaseline(
      f.core.executor,
      rJoin0,
      f.directory,
      f.directory,
      ac16.signal,
    )
    expect([...getFlights(f.core.executor)].find((fl) => fl.key.includes('b-0'))?.waiters).toBe(2)

    // 17th distinct batch degrades cleanly to independent unshared capture without evicting any of the 16!
    const r17 = makeSpecialistRun({ sessionId: f.sessionId, fanoutBatchId: 'b-overflow' })
    registerAuditEntry(f.core.executor, r17.id, f.directory)
    const res17 = await callCaptureFanoutBaseline(
      f.core.executor,
      r17,
      f.directory,
      f.directory,
      ac16.signal,
    )
    expect(
      res17.status === 'captured' && [...res17.snapshot.entries.values()][0]?.displayPath,
    ).toBe('unshared-overflow.ts')
    expect(getFlights(f.core.executor).size).toBe(16)

    hold16.resolve()
    await Promise.all([...pending16, pJoin0])
    expect(getFlights(f.core.executor).size).toBe(0)
  })

  it('D18, D19, D23, D26 & D27: independent completion catches late rogue write; beforeWorktreeScan seal blocks D26 false negative on M5c early delivery', async () => {
    // Part 1 (D18 & D19): Simultaneous completion never shares final snapshot; B writing after A's completion starts is caught on B.
    const f1 = await createFixture({ roleCount: 2 })
    let leadTurn1 = 0
    const bothStarted = Promise.withResolvers<void>()
    let startedCount = 0
    let aCompletionStarted = false
    const waitACompletion = Promise.withResolvers<void>()

    state.handler = (input) => {
      if (input.roleId === LEAD_ROLE_ID) {
        leadTurn1 += 1
        if (leadTurn1 === 1) {
          return {
            delegates: [
              {
                roleSlug: 'spec-1',
                goal: 'Check 1',
                doneCriteria: 'Done',
                deliveryMode: 'with_batch',
              },
              {
                roleSlug: 'spec-2',
                goal: 'Check 2',
                doneCriteria: 'Done',
                deliveryMode: 'with_batch',
              },
            ],
          }
        }
        return { answer: 'Synthesized.' }
      }
      if (input.roleSlug === 'spec-1') {
        return {
          hold: bothStarted.promise,
          onStarted: () => {
            startedCount += 1
            if (startedCount === 2) bothStarted.resolve()
          },
          answer: 'Spec 1 clean.',
        }
      }
      return {
        hold: waitACompletion.promise,
        onStarted: () => {
          startedCount += 1
          if (startedCount === 2) bothStarted.resolve()
        },
        beforeComplete: async () => {
          // Rogue write by B right after A entered completion!
          await writeFile(join(f1.directory, 'README.md'), 'rogue-write-by-B\n', 'utf8')
        },
        answer: 'Spec 2 finished.',
      }
    }

    state.gitObserver = async (args) => {
      if (
        startedCount === 2 &&
        !aCompletionStarted &&
        args.includes('status') &&
        args.includes('--porcelain=v1')
      ) {
        aCompletionStarted = true
        waitACompletion.resolve()
      }
    }

    expect((await f1.flow.send(f1.makeSendInput('Run 2 specs.'))).ok).toBe(true)
    await f1.waitForIdle()

    const runs1 = f1.db.conversationRepository.read(f1.sessionId).runs
    const spec2 = runs1.find((r) => r.roleSlug === 'spec-2')!
    const del2 = f1.db.conversationRepository.getRoleDelegation(spec2.delegationId!)
    expect(del2?.repoModifiedPaths).toContain('README.md')
    const synth1 = runs1.find((r) => r.runPurpose === 'delegation_synthesis')
    expect(synth1?.turnWriteAccess).toBe('read_only')

    // Part 2 (D26, D27, D23): A finishes real git scan (capturing CLEAN README.md) while F1 is still pending,
    // THEN external user modifies README.md, THEN B arrives while F1 is still pending (must NOT join sealed F1 -> F2 sees dirty README.md),
    // THEN B maliciously reverts README.md back to HEAD and delivers early (on_result) while A is still running ->
    // B MUST be flagged modified and L1 synthesis downgraded to read_only!
    const f2 = await createFixture({ roleCount: 2 })
    state.runs.length = 0
    state.gitObserver = undefined
    const aScannedCleanAndEditedExternally = Promise.withResolvers<void>()
    const bFinishedOwnBaseline = Promise.withResolvers<void>()
    const holdA = Promise.withResolvers<void>()
    let leadTurn2 = 0
    let baselineSharedIdx = 0

    const origAdapterFor = f2.core.adapterFor.bind(f2.core)
    vi.spyOn(f2.core, 'adapterFor').mockImplementation(async (...args) => {
      const callSignal = args[3]
      const matchingExec = [...f2.core.activeExecutions.values()].find(
        (e) => e.abortController.signal === callSignal,
      )
      // Deterministically delay spec-2 until spec-1's git scan has ALREADY captured clean README.md
      // and external user has edited it, while F1's Promise is still pending!
      if (matchingExec?.run.roleSlug === 'spec-2') {
        await aScannedCleanAndEditedExternally.promise
      }
      return origAdapterFor(...args)
    })

    state.overrideCapture = async (cwd, signal, options, actual) => {
      if (options?.beforeWorktreeScan) {
        baselineSharedIdx += 1
        const idx = baselineSharedIdx
        const res = await actual!(cwd, signal, options)
        if (idx === 1) {
          // F1 has ALREADY observed clean README.md, and its Promise is STILL pending!
          // Now external user edits README.md and unblocks B to enter prepareReadOnlyGitAuditBaseline.
          await writeFile(join(cwd, 'README.md'), 'user-external-edit\n', 'utf8')
          aScannedCleanAndEditedExternally.resolve()
          await bFinishedOwnBaseline.promise
        } else if (idx === 2) {
          bFinishedOwnBaseline.resolve()
        }
        return res
      }
      return actual!(cwd, signal, options)
    }

    state.handler = (input) => {
      if (input.roleId === LEAD_ROLE_ID) {
        leadTurn2 += 1
        if (leadTurn2 === 1) {
          return {
            delegates: [
              {
                roleSlug: 'spec-1',
                goal: 'Long audit A',
                doneCriteria: 'Done',
                deliveryMode: 'with_batch',
              },
              {
                roleSlug: 'spec-2',
                goal: 'Fast audit B',
                doneCriteria: 'Done',
                deliveryMode: 'on_result',
              },
            ],
          }
        }
        if (leadTurn2 === 2) {
          // Early M5c wake for B while A is still running: release A after inspecting L1!
          holdA.resolve()
          return { answer: 'Early L1 synthesis.' }
        }
        return { answer: 'Final L2 synthesis.' }
      }
      if (input.roleSlug === 'spec-1') {
        return { hold: holdA.promise, answer: 'A done.' }
      }
      return {
        beforeComplete: async () => {
          // Rogue B overwrites user's external edit back to HEAD content!
          await writeFile(join(f2.directory, 'README.md'), 'initial\n', 'utf8')
        },
        answer: 'B early result.',
      }
    }

    expect((await f2.flow.send(f2.makeSendInput('Run M5c early + D26 check.'))).ok).toBe(true)
    await f2.waitForIdle()

    expect(baselineSharedIdx).toBe(2)
    const runs2 = f2.db.conversationRepository.read(f2.sessionId).runs
    const specB = runs2.find((r) => r.roleSlug === 'spec-2')!
    const delB = f2.db.conversationRepository.getRoleDelegation(specB.delegationId!)
    expect(delB?.repoModifiedPaths).toContain('README.md')
    const synthRuns2 = runs2.filter((r) => r.runPurpose === 'delegation_synthesis')
    expect(synthRuns2.length).toBeGreaterThanOrEqual(1)
    expect(synthRuns2[0]?.turnWriteAccess).toBe('read_only')
  }, 20_000)

  it('D20: shared ReadOnlyGitSnapshot (including nested submodule) remains deeply unmutated across repeated diffs', async () => {
    const dir = await createGitRepo({ withSubmodule: true })
    await writeFile(join(dir, 'README.md'), 'dirty-before\n', 'utf8')
    await writeFile(join(dir, 'sub', 'sub.txt'), 'sub-dirty-before\n', 'utf8')

    const base = await dirtyCheck.captureReadOnlyGitSnapshot(dir)
    expect(base.status).toBe('captured')
    if (base.status !== 'captured') return

    const snapshotBefore = JSON.stringify({
      rootDevice: base.snapshot.rootDevice,
      rootInode: base.snapshot.rootInode,
      headCommitOid: base.snapshot.headCommitOid,
      subtreeTreeOid: base.snapshot.subtreeTreeOid,
      entries: [...base.snapshot.entries.entries()],
      submodules: [...(base.snapshot.submodules?.entries() ?? [])].map(([k, v]) => [
        k,
        {
          ...v,
          nestedEntries: [...(v.nestedSnapshot?.entries.entries() ?? [])],
        },
      ]),
    })

    await writeFile(join(dir, 'sub', 'sub.txt'), 'sub-dirty-after\n', 'utf8')
    const after = await dirtyCheck.captureReadOnlyGitSnapshot(dir)
    expect(after.status).toBe('captured')
    if (after.status !== 'captured') return

    const diff1 = dirtyCheck.diffReadOnlyGitSnapshots(base.snapshot, after.snapshot)
    const diff2 = dirtyCheck.diffReadOnlyGitSnapshots(base.snapshot, after.snapshot)
    expect(diff1.status).toBe('modified')
    expect(diff2).toEqual(diff1)

    const snapshotAfter = JSON.stringify({
      rootDevice: base.snapshot.rootDevice,
      rootInode: base.snapshot.rootInode,
      headCommitOid: base.snapshot.headCommitOid,
      subtreeTreeOid: base.snapshot.subtreeTreeOid,
      entries: [...base.snapshot.entries.entries()],
      submodules: [...(base.snapshot.submodules?.entries() ?? [])].map(([k, v]) => [
        k,
        {
          ...v,
          nestedEntries: [...(v.nestedSnapshot?.entries.entries() ?? [])],
        },
      ]),
    })
    expect(snapshotAfter).toBe(snapshotBefore)
  })

  it('D21 & D22: excludes non-Git directory projects & non-fanout runs; shutdown synchronously aborts active baseline flights', async () => {
    // D21: Non-Git directory project never touches readOnlyBaselineFlights.
    const fDir = await createFixture({ projectKind: 'directory', roleCount: 2 })
    let dirLeadTurn = 0
    state.handler = (input) => {
      if (input.roleId === LEAD_ROLE_ID) {
        dirLeadTurn += 1
        if (dirLeadTurn === 1) {
          return {
            delegates: [
              { roleSlug: 'spec-1', goal: 'Dir 1', doneCriteria: 'Done' },
              { roleSlug: 'spec-2', goal: 'Dir 2', doneCriteria: 'Done' },
            ],
          }
        }
        return { answer: 'Dir done.' }
      }
      return { answer: 'Dir spec ok.' }
    }
    expect((await fDir.flow.send(fDir.makeSendInput('Check non-git dir.'))).ok).toBe(true)
    await fDir.waitForIdle()
    expect(state.captureCalls).toHaveLength(0)

    // D22: ArchiveAndQuitCoordinator shutdown (flow.dispose) synchronously seals & aborts active shared flights.
    const fGit = await createFixture({ roleCount: 2 })
    const flightStarted = Promise.withResolvers<void>()
    let flightSignal: AbortSignal | undefined
    state.overrideCapture = async (_cwd, signal, options) => {
      if (options?.beforeWorktreeScan) {
        flightSignal = signal
        flightStarted.resolve()
        await new Promise<void>((done) => {
          if (signal?.aborted) done()
          else signal?.addEventListener('abort', () => done(), { once: true })
        })
        return dirtyCheck.emitUnavailable('snapshot_aborted')
      }
      return makeFakeSnapshot('other')
    }
    let gitLeadTurn = 0
    state.handler = (input) => {
      if (input.roleId === LEAD_ROLE_ID) {
        gitLeadTurn += 1
        if (gitLeadTurn === 1) {
          return {
            delegates: [
              { roleSlug: 'spec-1', goal: 'G1', doneCriteria: 'Done' },
              { roleSlug: 'spec-2', goal: 'G2', doneCriteria: 'Done' },
            ],
          }
        }
        return { answer: 'Done.' }
      }
      return { answer: 'Spec done.' }
    }

    expect((await fGit.flow.send(fGit.makeSendInput('Start then dispose.'))).ok).toBe(true)
    await flightStarted.promise
    expect(getFlights(fGit.core.executor).size).toBe(1)

    await fGit.flow.dispose()
    expect(flightSignal?.aborted).toBe(true)
    expect(getFlights(fGit.core.executor).size).toBe(0)
  })

  it('D21 & D29: standalone non-fanout specialist bypasses sharing; staggered adapterSlotTail cohorts coalesce cleanly', async () => {
    const f = await createFixture({ roleCount: 6 })
    let leadTurn = 0
    // First turn: single standalone delegation (no fanoutBatchId) must NOT use beforeWorktreeScan shared flight.
    state.handler = (input) => {
      if (input.roleId === LEAD_ROLE_ID) {
        leadTurn += 1
        if (leadTurn === 1) {
          return {
            delegates: [{ roleSlug: 'spec-1', goal: 'Single check', doneCriteria: 'Done' }],
          }
        }
        return { answer: 'Single synthesis.' }
      }
      return { answer: 'Single spec done.' }
    }
    expect((await f.flow.send(f.makeSendInput('Single read-only check.'))).ok).toBe(true)
    await f.waitForIdle()
    expect(state.captureCalls.some((c) => c.hasBeforeWorktreeScan)).toBe(false)

    // D29: Stagger 3rd/4th/5th/6th specialist through adapterFor by 35ms -> coalesces cleanly with zero audit errors.
    state.captureCalls.length = 0
    state.statusScans.length = 0
    const origAdapterFor = f.core.adapterFor.bind(f.core)
    let staggerCall = 0
    vi.spyOn(f.core, 'adapterFor').mockImplementation(async (...args) => {
      staggerCall += 1
      if (staggerCall >= 3 && staggerCall <= 7) {
        await new Promise((r) => setTimeout(r, 35))
      }
      return origAdapterFor(...args)
    })

    let batchLeadTurn = 0
    const hold = Promise.withResolvers<void>()
    let started = 0
    let baselineSharedCaptures = 0
    state.handler = (input) => {
      if (input.roleId === LEAD_ROLE_ID) {
        batchLeadTurn += 1
        if (batchLeadTurn === 1) {
          return {
            delegates: Array.from({ length: 6 }, (_, i) => ({
              roleSlug: `spec-${i + 1}`,
              goal: `Stagger ${i + 1}`,
              doneCriteria: 'Done',
              deliveryMode: 'with_batch' as const,
            })),
          }
        }
        return { answer: 'Stagger synthesis.' }
      }
      return {
        hold: hold.promise,
        onStarted: () => {
          started += 1
          if (started === 6) {
            baselineSharedCaptures = state.captureCalls.filter(
              (c) => c.hasBeforeWorktreeScan,
            ).length
            hold.resolve()
          }
        },
        answer: `Stagger ${input.roleSlug} done.`,
      }
    }

    expect((await f.flow.send(f.makeSendInput('Staggered 6-way fanout.'))).ok).toBe(true)
    await f.waitForIdle()

    expect(baselineSharedCaptures).toBeGreaterThanOrEqual(1)
    expect(baselineSharedCaptures).toBeLessThan(6)
    const latestSynth = f.db.conversationRepository
      .read(f.sessionId)
      .runs.findLast((r) => r.runPurpose === 'delegation_synthesis')
    expect(latestSynth?.turnWriteAccess).toBe('write')
  }, 20_000)

  it('W5: captures file->submodule staged typechange (T ) and detects stage 2/3 index tampering on conflicted submodules (UU / mixed AA)', async () => {
    const dir = await createGitRepo()
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@pact.local',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@pact.local',
    }
    const runGit = (cwd: string, args: string[], input?: string) =>
      execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8', input }).trim()

    // Create a real nested Git repository with 3 distinct commits so submodule HEAD & OIDs are valid.
    const subDir = join(dir, 'sub')
    await writeFile(subDir, 'regular-file-in-head\n', 'utf8')
    runGit(dir, ['add', 'sub'])
    runGit(dir, ['commit', '-m', 'track sub as regular file'])

    await rm(subDir)
    await mkdir(subDir, { recursive: true })
    runGit(subDir, ['init', '-b', 'main'])
    await writeFile(join(subDir, 's.txt'), 'v1\n', 'utf8')
    runGit(subDir, ['add', '.'])
    runGit(subDir, ['commit', '-m', 's1'])
    const subOid1 = runGit(subDir, ['rev-parse', 'HEAD'])
    await writeFile(join(subDir, 's.txt'), 'v2\n', 'utf8')
    runGit(subDir, ['add', '.'])
    runGit(subDir, ['commit', '-m', 's2'])
    const subOid2 = runGit(subDir, ['rev-parse', 'HEAD'])
    await writeFile(join(subDir, 's.txt'), 'v3\n', 'utf8')
    runGit(subDir, ['add', '.'])
    runGit(subDir, ['commit', '-m', 's3'])
    const subOid3 = runGit(subDir, ['rev-parse', 'HEAD'])

    // 1. File -> submodule staged typechange (`T  sub`): must capture cleanly and detect staged gitlink OID mutation.
    runGit(dir, ['update-index', '--force-remove', 'sub'])
    runGit(dir, ['update-index', '--add', '--cacheinfo', `160000,${subOid1},sub`])
    const typeChangeBefore = await dirtyCheck.captureReadOnlyGitSnapshot(dir)
    expect(typeChangeBefore.status).toBe('captured')
    if (typeChangeBefore.status !== 'captured') return

    runGit(dir, ['update-index', '--cacheinfo', `160000,${subOid2},sub`])
    const typeChangeAfter = await dirtyCheck.captureReadOnlyGitSnapshot(dir)
    expect(typeChangeAfter.status).toBe('captured')
    if (typeChangeAfter.status !== 'captured') return
    const typeChangeDiff = dirtyCheck.diffReadOnlyGitSnapshots(
      typeChangeBefore.snapshot,
      typeChangeAfter.snapshot,
    )
    expect(typeChangeDiff).toMatchObject({
      status: 'modified',
      diff: { paths: expect.arrayContaining(['sub']) },
    })

    // 2. Conflicted submodule (`UU sub` with 160000 stages 1/2/3): mutating stage 3 OID while stage 1 & disk stay identical must be detected.
    runGit(dir, ['update-index', '--force-remove', 'sub'])
    runGit(
      dir,
      ['update-index', '--index-info'],
      `160000 ${subOid1} 1\tsub\n160000 ${subOid2} 2\tsub\n160000 ${subOid2} 3\tsub\n`,
    )
    const conflictBefore = await dirtyCheck.captureReadOnlyGitSnapshot(dir)
    expect(conflictBefore.status).toBe('captured')
    if (conflictBefore.status !== 'captured') return

    runGit(
      dir,
      ['update-index', '--index-info'],
      `160000 ${subOid1} 1\tsub\n160000 ${subOid2} 2\tsub\n160000 ${subOid3} 3\tsub\n`,
    )
    const conflictAfter = await dirtyCheck.captureReadOnlyGitSnapshot(dir)
    expect(conflictAfter.status).toBe('captured')
    if (conflictAfter.status !== 'captured') return
    const conflictDiff = dirtyCheck.diffReadOnlyGitSnapshots(
      conflictBefore.snapshot,
      conflictAfter.snapshot,
    )
    expect(conflictDiff).toMatchObject({
      status: 'modified',
      diff: { paths: expect.arrayContaining(['sub']) },
    })

    // 3. Mixed file/submodule conflict (`AA` stage 2 = 100644, stage 3 = 160000): mutating stage 3 160000 OID must be detected.
    const blobOid = runGit(dir, ['hash-object', '-w', '--stdin'], 'conflict-blob\n')
    const mixedPath = 'mixed-sub'
    const mixedDir = join(dir, mixedPath)
    await mkdir(mixedDir, { recursive: true })
    runGit(
      dir,
      ['update-index', '--index-info'],
      `100644 ${blobOid} 2\t${mixedPath}\n160000 ${subOid1} 3\t${mixedPath}\n`,
    )
    const mixedBefore = await dirtyCheck.captureReadOnlyGitSnapshot(dir)
    expect(mixedBefore.status).toBe('captured')
    if (mixedBefore.status !== 'captured') return

    runGit(
      dir,
      ['update-index', '--index-info'],
      `100644 ${blobOid} 2\t${mixedPath}\n160000 ${subOid2} 3\t${mixedPath}\n`,
    )
    const mixedAfter = await dirtyCheck.captureReadOnlyGitSnapshot(dir)
    expect(mixedAfter.status).toBe('captured')
    if (mixedAfter.status !== 'captured') return
    const mixedDiff = dirtyCheck.diffReadOnlyGitSnapshots(mixedBefore.snapshot, mixedAfter.snapshot)
    expect(mixedDiff).toMatchObject({
      status: 'modified',
      diff: { paths: expect.arrayContaining([mixedPath]) },
    })

    // Shard C1: Mutating .git/index while parallel ls-files + status scans run MUST fail closed as unavailable.
    const torn = await dirtyCheck.captureReadOnlyGitSnapshot(dir, undefined, {
      beforeWorktreeScan: () => {
        runGit(dir, ['update-index', '--force-remove', mixedPath])
      },
    })
    expect(torn).toMatchObject({
      status: 'unavailable',
      reason: 'git_index_changed_during_scan',
    })
  })
})
