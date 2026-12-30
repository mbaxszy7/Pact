import { and, eq } from 'drizzle-orm'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import {
  copyFile,
  cp as copyDirectory,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type { AgentNativeProbeInput, AgentRunInput } from '@pact/agent-runtime'
import type { NativeProbeResult, NormalizedAgentEvent, RuntimeAgentId } from '@pact/contracts'

import { BUILTIN_ADVISOR_ROLE_ID, defaultBuiltInAdvisorRole, LEAD_ROLE_ID } from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'
import { agentEventJournal, agentRuns } from '@pact/persistence/schema'

import { ProjectFileReader } from '../project-file/project-file-reader.js'
import { RuntimePreparation } from '../runtime-preparation/runtime-preparation.js'
import { runDirectoryWorker } from '../workspace-changes/directory-worker.test-support.js'
import { WorkspaceChanges } from '../workspace-changes/workspace-changes.js'
import { Conversation } from './conversation.js'

const fakeNative = vi.hoisted(() => ({
  inputs: new Map<string, AgentRunInput>(),
  background: new Set<string>(),
  stopResult: 'settled' as 'settled' | 'unconfirmed' | 'throw',
  stopCalls: [] as Array<{ runId: string; executorId: string }>,
  actors: 0,
  retainNext: false,
  suppressTextNext: false,
  runDelayMs: 0,
  statusCheck: undefined as
    | ((input: AgentNativeProbeInput, signal: AbortSignal) => Promise<NativeProbeResult>)
    | undefined,
  onRunStarted: undefined as ((input: AgentRunInput) => void) | undefined,
  canAcceptLiveBackground: undefined as
    | ((input: {
        readonly sessionId: string
        readonly permissionMode?: string | undefined
      }) => boolean)
    | undefined,
}))

async function* scriptedAdapterRun(
  agentId: RuntimeAgentId,
  executorId: string,
  input: AgentRunInput,
): AsyncIterable<NormalizedAgentEvent> {
  fakeNative.actors += 1
  fakeNative.inputs.set(input.runId, input)
  fakeNative.onRunStarted?.(input)
  input.host?.lifecycle?.recordExecutor?.(executorId)
  const nativeSessionId =
    input.nativeSessionId ?? `native:${input.sessionId}:${input.roleId ?? 'lead'}`
  input.host?.lifecycle?.recordDispatch?.('possibly_sent', nativeSessionId, executorId)
  yield { type: 'session.started', agentId, nativeSessionId }
  input.host?.lifecycle?.recordDispatch?.('accepted', nativeSessionId, executorId)
  yield { type: 'turn.started', agentId, turnId: `turn:${input.runId}` }
  if (fakeNative.runDelayMs > 0) {
    await new Promise((resolveDelay) => setTimeout(resolveDelay, fakeNative.runDelayMs))
  }
  if (fakeNative.retainNext) {
    fakeNative.retainNext = false
    fakeNative.background.add(input.runId)
  }
  const suppressText = fakeNative.suppressTextNext
  fakeNative.suppressTextNext = false
  if (!suppressText) {
    yield {
      type: 'text.completed',
      agentId,
      turnId: `turn:${input.runId}`,
      outputId: 'answer',
      text: `Reply ${fakeNative.actors}`,
    }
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
  if (!fakeNative.background.has(input.runId)) {
    input.host?.effects?.reportNativeEffects?.({
      runId: input.runId,
      generation: input.nativeGeneration!,
      state: 'settled',
    })
  }
}

function makeFakeAdapterClass(agentId: RuntimeAgentId) {
  return class {
    readonly id = agentId
    readonly executorId = randomUUID()
    hasActiveBackgroundWork(runId?: string) {
      return runId ? fakeNative.background.has(runId) : fakeNative.background.size > 0
    }
    hasLiveBackgroundWork(runId?: string) {
      return this.hasActiveBackgroundWork(runId)
    }
    backgroundWork(runId: string, executorId: string) {
      return executorId === this.executorId && fakeNative.background.has(runId)
        ? ('stoppable' as const)
        : undefined
    }
    canAcceptTurnWithLiveBackground(input: {
      readonly sessionId: string
      readonly permissionMode?: string | undefined
    }): boolean {
      return fakeNative.canAcceptLiveBackground ? fakeNative.canAcceptLiveBackground(input) : false
    }
    async stopBackgroundWork(runId: string, executorId: string) {
      fakeNative.stopCalls.push({ runId, executorId })
      if (fakeNative.stopResult === 'throw') throw new Error('Simulated stop RPC failure')
      if (fakeNative.stopResult === 'unconfirmed') return false
      const input = fakeNative.inputs.get(runId)
      fakeNative.background.delete(runId)
      input?.host?.effects?.reportNativeEffects?.({
        runId,
        generation: input.nativeGeneration!,
        state: 'settled',
        reason: 'stopped_by_user',
      })
      return true
    }
    beginNativeStatusCheck(input: AgentNativeProbeInput, signal: AbortSignal) {
      const done = Promise.withResolvers<void>()
      const result = (async (): Promise<NativeProbeResult> => {
        try {
          if (fakeNative.statusCheck) return await fakeNative.statusCheck(input, signal)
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
    run(input: AgentRunInput) {
      return scriptedAdapterRun(this.id, this.executorId, input)
    }
    async retireFullAccess() {
      return undefined
    }
    async dispose() {
      fakeNative.background.clear()
    }
  }
}

vi.mock('./claude-agent-adapter.js', () => ({ ClaudeAgentAdapter: makeFakeAdapterClass('claude') }))
vi.mock('./codex-agent-adapter.js', () => ({ CodexAgentAdapter: makeFakeAdapterClass('codex') }))
vi.mock('./agy-agent-adapter.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./agy-agent-adapter.js')>()
  return { ...actual, AgyAgentAdapter: makeFakeAdapterClass('agy') }
})

const migrationsFolder = resolve(import.meta.dirname, '../../../../../packages/persistence/drizzle')
const cleanupDirs: string[] = []

afterEach(async () => {
  fakeNative.inputs.clear()
  fakeNative.background.clear()
  fakeNative.stopResult = 'settled'
  fakeNative.stopCalls.length = 0
  fakeNative.actors = 0
  fakeNative.retainNext = false
  fakeNative.suppressTextNext = false
  fakeNative.runDelayMs = 0
  fakeNative.statusCheck = undefined
  fakeNative.onRunStarted = undefined
  fakeNative.canAcceptLiveBackground = undefined
  vi.useRealTimers()
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!
    // oxlint-disable-next-line no-await-in-loop -- Bounded per-test temp directory cleanup.
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

let templateRoot: string | undefined
let templateGitRepo: string | undefined
let templateDbPath: string | undefined

beforeAll(async () => {
  templateRoot = await realpath(await mkdtemp(join(tmpdir(), 'pact-m1-git-tpl-')))
  templateGitRepo = join(templateRoot, 'repo')
  templateDbPath = join(templateRoot, 'pact.sqlite')
  await mkdir(templateGitRepo, { recursive: true })
  await writeFile(join(templateGitRepo, 'index.ts'), 'export const ok = true\n')
  // Exercise workspace checkpoints from an initialized working tree with a staged baseline.
  execFileSync('git', ['init', '--quiet'], { cwd: templateGitRepo })
  execFileSync('git', ['add', '-A'], { cwd: templateGitRepo })
  const templateDb = await PactDatabase.open({ filePath: templateDbPath, migrationsFolder })
  templateDb.close()
  await import('@pact/shared/message-anchor-text')
})

afterAll(async () => {
  if (templateRoot) {
    await rm(templateRoot, { recursive: true, force: true }).catch(() => undefined)
    templateRoot = undefined
    templateGitRepo = undefined
    templateDbPath = undefined
  }
})

async function createFixture(
  agentId: RuntimeAgentId = 'claude',
  extraRoles = false,
  kind: 'git' | 'directory' = 'git',
) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'pact-m1-self-heal-')))
  cleanupDirs.push(directory)
  const projectDirectory = join(directory, 'project')
  if (kind === 'git') {
    await copyDirectory(templateGitRepo!, projectDirectory, { recursive: true })
  } else {
    await mkdir(projectDirectory)
    await writeFile(join(projectDirectory, 'index.ts'), 'export const ok = true\n')
  }

  const dbPath = join(directory, 'pact.sqlite')
  await copyFile(templateDbPath!, dbPath)
  const db = await PactDatabase.open({ filePath: dbPath, migrationsFolder })
  const projectId = randomUUID()
  const sessionId = randomUUID()
  const now = new Date().toISOString()
  db.projectCatalogRepository.add({
    id: projectId,
    name: 'M1 Self-Heal Project',
    directoryPath: projectDirectory,
    kind,
    createdAt: now,
  })
  const triageRoles = extraRoles
    ? [
        {
          id: randomUUID(),
          slug: 'triage1',
          displayName: 'Triage 1',
          specialty: 'Inspect failure traces',
          instructions: 'Inspect failure traces thoroughly.',
          position: 1,
          agentId: 'claude' as const,
          model: null,
          effort: null,
          capability: 'read_only' as const,
          isBuiltin: false,
          definitionRevision: 1,
        },
        {
          id: randomUUID(),
          slug: 'triage2',
          displayName: 'Triage 2',
          specialty: 'Inspect failure traces',
          instructions: 'Inspect failure traces thoroughly.',
          position: 2,
          agentId: 'claude' as const,
          model: null,
          effort: null,
          capability: 'read_only' as const,
          isBuiltin: false,
          definitionRevision: 1,
        },
        {
          id: randomUUID(),
          slug: 'triage3',
          displayName: 'Triage 3',
          specialty: 'Inspect failure traces',
          instructions: 'Inspect failure traces thoroughly.',
          position: 3,
          agentId: 'claude' as const,
          model: null,
          effort: null,
          capability: 'read_only' as const,
          isBuiltin: false,
          definitionRevision: 1,
        },
        {
          id: randomUUID(),
          slug: 'triage4',
          displayName: 'Triage 4',
          specialty: 'Inspect failure traces',
          instructions: 'Inspect failure traces thoroughly.',
          position: 4,
          agentId: 'claude' as const,
          model: null,
          effort: null,
          capability: 'read_only' as const,
          isBuiltin: false,
          definitionRevision: 1,
        },
      ]
    : []
  db.sessionRepository.create(
    { id: sessionId, projectId, title: 'M1 Session', createdAt: now },
    {
      lead: { agentId, model: null, effort: null },
      roles: [defaultBuiltInAdvisorRole(agentId === 'claude' ? 'codex' : 'claude'), ...triageRoles],
    },
  )
  const preparation = new RuntimePreparation(db.runtimePreparationRepository)
  vi.spyOn(preparation, 'inspectReadiness').mockResolvedValue({
    ok: true,
    value: {
      firstUse: false,
      agents: [
        { agentId: 'claude', state: 'ready', executablePath: '/fake/claude', checkedAt: now },
        { agentId: 'codex', state: 'ready', executablePath: '/fake/codex', checkedAt: now },
        { agentId: 'agy', state: 'ready', executablePath: '/fake/agy', checkedAt: now },
      ],
    },
  })
  vi.spyOn(preparation, 'findRecoveryExecutable').mockImplementation(async (targetAgentId) =>
    targetAgentId === 'claude'
      ? '/fake/claude'
      : targetAgentId === 'agy'
        ? '/fake/agy'
        : '/fake/codex',
  )
  const workspace = new WorkspaceChanges(
    db.workspaceChangesRepository,
    db.sessionRepository,
    db.projectCatalogRepository,
    join(directory, 'storage'),
  )
  await workspace.initialize()
  const flow = new Conversation(
    db.conversationRepository,
    db.sessionRepository,
    db.projectCatalogRepository,
    preparation,
    new ProjectFileReader(db.sessionRepository, db.projectCatalogRepository, runDirectoryWorker),
    workspace,
  )
  await flow.initializeNativePresence()
  return {
    directory,
    projectDirectory,
    db,
    projectId,
    sessionId,
    preparation,
    workspace,
    flow,
    async send(content: string, sid = sessionId) {
      const drafts = db.conversationRepository.readPage({ scope: 'drafts', sessionId: sid })
      if (drafts.scope !== 'drafts') throw new Error('Expected drafts page')
      return flow.send({
        sessionId: sid,
        clientMessageId: randomUUID(),
        content,
        expectedCommentsRevision: drafts.commentsRevision,
        commentIds: [],
      })
    },
    settleBackground(runId: string) {
      const input = fakeNative.inputs.get(runId)
      fakeNative.background.delete(runId)
      input?.host?.effects?.reportNativeEffects?.({
        runId,
        generation: input.nativeGeneration!,
        state: 'settled',
      })
    },
    async dispose() {
      await flow.dispose()
      await workspace.dispose()
      db.close()
    },
  }
}

function seedUnknownAdvisorRun(f: Awaited<ReturnType<typeof createFixture>>) {
  // Seed historical post-restart unknown on @advisor (unrelated role).
  const advisorOld = f.db.conversationRepository.beginRun({
    sessionId: f.sessionId,
    clientMessageId: randomUUID(),
    content: '@advisor old analysis',
    expectedCommentsRevision: 0,
    commentIds: [],
    agentId: 'codex',
    roleId: BUILTIN_ADVISOR_ROLE_ID,
    roleCapability: 'read_only',
    rolePersistence: 'persistent',
    turnWriteAccess: 'read_only',
    settingsRevision: 1,
    model: null,
    effort: null,
  })
  f.db.conversationRepository.applyEvent(f.sessionId, advisorOld.run.id, {
    type: 'session.started',
    agentId: 'codex',
    nativeSessionId: 'advisor-old-sid',
  })
  f.db.conversationRepository.recordDispatch(
    advisorOld.run.id,
    'accepted',
    'advisor-old-sid',
    randomUUID(),
  )
  f.db.conversationRepository.recordNativeEffects(advisorOld.run.id, 'pending')
  f.db.conversationRepository.recoverInterruptedRuns()
  expect(f.db.conversationRepository.findRun(advisorOld.run.id)?.nativeEffectsState).toBe('unknown')
}

describe('Module 1 P0/P1 self-healing, single-writer queue, composite stop, and decoupling', () => {
  it('routes background Send into single-slot queue even with queueEnabled=false and executes composite Stop-and-Send serially', async () => {
    const f = await createFixture('claude', false, 'directory')
    try {
      // Disable global queue setting to prove single-shot allowBackgroundWait does NOT flip it.
      const toggle = f.flow.setConversationQueueEnabled({
        sessionId: f.sessionId,
        enabled: false,
        expectedRevision: 0,
        operationId: randomUUID(),
      })
      expect(toggle.ok).toBe(true)

      fakeNative.retainNext = true
      const first = await f.send('Start background task')
      expect(first.ok).toBe(true)
      await vi.waitFor(() => expect(f.flow.diagnostics().activeExecutions).toBe(0))
      const firstRun = f.db.conversationRepository.latestAgentRun(f.sessionId, 'claude')!
      expect(firstRun.nativeEffectsState).toBe('pending')

      // Send while background is live -> enters single-slot queue, never spawns concurrent actor #2.
      const queuedSend = await f.send('Follow-up after background')
      expect(queuedSend.ok).toBe(true)
      expect(fakeNative.actors).toBe(1)

      const pageDuringBg = await f.flow.load({ scope: 'messages', sessionId: f.sessionId })
      if (!pageDuringBg.ok || pageDuringBg.value.scope !== 'messages')
        throw new Error('Load failed')
      expect(pageDuringBg.value.header.queue).toMatchObject({
        enabled: false,
        input: expect.objectContaining({
          state: 'queued',
          waitingForBackground: true,
          preview: 'Follow-up after background',
        }),
      })
      const queueSnapshot = pageDuringBg.value.header.queue!
      const queuedInput = queueSnapshot.input!
      expect(queuedInput.waitingForWriteLease).toBeUndefined()

      // Composite Stop-and-Send: stops background and dispatches the queued message once serially.
      const composite = f.flow.stop({
        sessionId: f.sessionId,
        background: {
          runId: firstRun.id,
          nativeSessionId: firstRun.nativeSessionId!,
          bindingGeneration: firstRun.bindingGeneration ?? 1,
          executorId: firstRun.executorId!,
        },
        dispatchQueuedInput: {
          inputId: queuedInput.id,
          expectedRevision: queueSnapshot.revision,
          operationId: randomUUID(),
        },
      })
      expect(composite.ok).toBe(true)
      await vi.waitFor(() => expect(fakeNative.actors).toBe(2))
      await vi.waitFor(() => expect(f.flow.diagnostics().activeExecutions).toBe(0))
      expect(fakeNative.stopCalls).toHaveLength(1)
      expect(f.db.conversationRepository.receivedCollaborationInput(f.sessionId)).toBeUndefined()
      expect(f.db.conversationRepository.metadataPatch(f.sessionId).queue?.enabled).toBe(false)
    } finally {
      await f.dispose()
    }
  })

  it('revokes dispatchAfterStop and pauses queue when composite Stop fails or cannot confirm settlement', async () => {
    const f = await createFixture('claude', false, 'directory')
    try {
      fakeNative.retainNext = true
      expect((await f.send('Start unconfirmed background')).ok).toBe(true)
      await vi.waitFor(() => expect(f.flow.diagnostics().activeExecutions).toBe(0))
      const firstRun = f.db.conversationRepository.latestAgentRun(f.sessionId, 'claude')!

      expect((await f.send('Queued behind failing stop')).ok).toBe(true)
      const queueBeforeStop = f.db.conversationRepository.metadataPatch(f.sessionId).queue!
      const queuedInput = queueBeforeStop.input!
      fakeNative.stopResult = 'throw'

      const composite = f.flow.stop({
        sessionId: f.sessionId,
        background: {
          runId: firstRun.id,
          nativeSessionId: firstRun.nativeSessionId!,
          bindingGeneration: firstRun.bindingGeneration ?? 1,
          executorId: firstRun.executorId!,
        },
        dispatchQueuedInput: {
          inputId: queuedInput.id,
          expectedRevision: queueBeforeStop.revision,
          operationId: randomUUID(),
        },
      })
      expect(composite.ok).toBe(true)
      await vi.waitFor(() =>
        expect(f.db.conversationRepository.metadataPatch(f.sessionId).queue?.input).toMatchObject({
          state: 'paused',
          reasonKey: 'conversation.queue.paused_background_unconfirmed',
        }),
      )
      expect(fakeNative.actors).toBe(1)
      expect(
        f.db.conversationRepository.metadataPatch(f.sessionId).queue?.input
          ?.dispatchAfterStopTarget,
      ).toBeUndefined()
    } finally {
      await f.dispose()
    }
  })

  it('handles composite Stop when target background already ended naturally without stopping any successor Run', async () => {
    const f = await createFixture('claude', false, 'directory')
    try {
      fakeNative.retainNext = true
      expect((await f.send('Natural finish run')).ok).toBe(true)
      await vi.waitFor(() => expect(f.flow.diagnostics().activeExecutions).toBe(0))
      const firstRun = f.db.conversationRepository.latestAgentRun(f.sessionId, 'claude')!

      expect((await f.send('Queued follow-up')).ok).toBe(true)
      // Pause queue manually so natural settlement does not auto-dispatch before the stale composite Stop arrives.
      f.db.conversationRepository.pauseConversationQueue(f.sessionId, 'Paused for stale stop test.')
      f.settleBackground(firstRun.id)
      await vi.waitFor(() =>
        expect(f.db.conversationRepository.findRun(firstRun.id)?.nativeEffectsState).toBe(
          'settled',
        ),
      )
      const queueBeforeNaturalStop = f.db.conversationRepository.metadataPatch(f.sessionId).queue!
      const queuedInput = queueBeforeNaturalStop.input!

      const composite = f.flow.stop({
        sessionId: f.sessionId,
        background: {
          runId: firstRun.id,
          nativeSessionId: firstRun.nativeSessionId!,
          bindingGeneration: firstRun.bindingGeneration ?? 1,
          executorId: firstRun.executorId!,
        },
        dispatchQueuedInput: {
          inputId: queuedInput.id,
          expectedRevision: queueBeforeNaturalStop.revision,
          operationId: randomUUID(),
        },
      })
      expect(composite.ok).toBe(true)
      expect(fakeNative.stopCalls).toHaveLength(0)
      await vi.waitFor(() => expect(fakeNative.actors).toBe(2))
      await vi.waitFor(() => expect(f.flow.diagnostics().activeExecutions).toBe(0))
    } finally {
      await f.dispose()
    }
  })

  it('avoids >128 unresolved unknown Undo cliff for unrelated checkouts while protecting overlapping checkouts', async () => {
    const f = await createFixture('claude')
    try {
      const now = new Date().toISOString()
      const otherProjectId = randomUUID()
      const otherDir = join(f.directory, 'unrelated-repo')
      await mkdir(otherDir)
      f.db.projectCatalogRepository.add({
        id: otherProjectId,
        name: 'Unrelated Repo',
        directoryPath: otherDir,
        kind: 'directory',
        createdAt: now,
      })
      // Seed 135 unrelated sessions with historical unknown effects (> old 128 cap).
      for (let idx = 0; idx < 135; idx += 1) {
        const sid = randomUUID()
        f.db.sessionRepository.create(
          { id: sid, projectId: otherProjectId, title: `Unrelated ${idx}`, createdAt: now },
          {
            lead: { agentId: 'claude', model: null, effort: null },
            roles: [defaultBuiltInAdvisorRole('codex')],
          },
        )
        const started = f.db.conversationRepository.beginRun({
          sessionId: sid,
          clientMessageId: randomUUID(),
          content: `Run ${idx}`,
          expectedCommentsRevision: 0,
          commentIds: [],
          agentId: 'claude',
          settingsRevision: 1,
          model: null,
          effort: null,
        })
        f.db.drizzle
          .update(agentRuns)
          .set({
            status: 'interrupted',
            nativeEffectsState: 'unknown',
            nativeEffectsReason: 'pact_restarted',
          })
          .where(eq(agentRuns.id, started.run.id))
          .run()
      }

      // Current checkout has zero native work -> MUST NOT fail closed at 128!
      expect(f.flow.hasActiveWorkInWorkspaceRoot(f.projectId, f.projectDirectory)).toBe(false)

      // Seed 1 overlapping session in the current checkout with not_sent + unknown (pre-recordDispatch crash) -> MUST protect Undo (F06)!
      const overlappingNotSent = f.db.conversationRepository.beginRun({
        sessionId: f.sessionId,
        clientMessageId: randomUUID(),
        content: 'Overlapping not_sent unknown',
        expectedCommentsRevision: 0,
        commentIds: [],
        agentId: 'claude',
        settingsRevision: 1,
        model: null,
        effort: null,
      })
      f.db.drizzle
        .update(agentRuns)
        .set({
          status: 'interrupted',
          dispatchPhase: 'not_sent',
          nativeOutcome: null,
          nativeEffectsState: 'unknown',
          nativeEffectsReason: 'pact_restarted',
        })
        .where(eq(agentRuns.id, overlappingNotSent.run.id))
        .run()
      expect(f.flow.hasActiveWorkInWorkspaceRoot(f.projectId, f.projectDirectory)).toBe(true)

      // Foreground-ended with nativeOutcome (State X) -> unblocks checkout immediately without mutating unknown!
      f.db.drizzle
        .update(agentRuns)
        .set({ status: 'completed', dispatchPhase: 'ended', nativeOutcome: 'completed' })
        .where(eq(agentRuns.id, overlappingNotSent.run.id))
        .run()
      expect(
        f.db.conversationRepository.findRun(overlappingNotSent.run.id)?.nativeEffectsState,
      ).toBe('unknown')
      expect(f.flow.hasActiveWorkInWorkspaceRoot(f.projectId, f.projectDirectory)).toBe(false)

      // Independent F06 case: accepted + NULL outcome + unknown (State Y) -> MUST protect overlapping checkout!
      const overlappingAccepted = f.db.conversationRepository.beginRun({
        sessionId: f.sessionId,
        clientMessageId: randomUUID(),
        content: 'Overlapping accepted unknown',
        expectedCommentsRevision: f.db.conversationRepository.read(f.sessionId).commentsRevision,
        commentIds: [],
        agentId: 'claude',
        settingsRevision: 1,
        model: null,
        effort: null,
      })
      f.db.drizzle
        .update(agentRuns)
        .set({
          status: 'interrupted',
          dispatchPhase: 'accepted',
          nativeOutcome: null,
          nativeEffectsState: 'unknown',
          nativeEffectsReason: 'pact_restarted',
        })
        .where(eq(agentRuns.id, overlappingAccepted.run.id))
        .run()
      expect(f.flow.hasActiveWorkInWorkspaceRoot(f.projectId, f.projectDirectory)).toBe(true)
    } finally {
      await f.dispose()
    }
  })

  it('prevents >5 blocked queued sessions from starving a 6th ready queued session', async () => {
    const f = await createFixture('claude', false, 'directory')
    try {
      const now = new Date().toISOString()
      // Create 5 sessions whose queued inputs are blocked behind historical unknown effects (0 adapter slots held).
      for (let idx = 0; idx < 5; idx += 1) {
        const sid = randomUUID()
        f.db.sessionRepository.create(
          { id: sid, projectId: f.projectId, title: `Blocked ${idx}`, createdAt: now },
          {
            lead: { agentId: 'claude', model: null, effort: null },
            roles: [defaultBuiltInAdvisorRole('codex')],
          },
        )
        const prior = f.db.conversationRepository.beginRun({
          sessionId: sid,
          clientMessageId: randomUUID(),
          content: `Prior unknown ${idx}`,
          expectedCommentsRevision: 0,
          commentIds: [],
          agentId: 'claude',
          settingsRevision: 1,
          model: null,
          effort: null,
        })
        const draftsPage = f.db.conversationRepository.readPage({ scope: 'drafts', sessionId: sid })
        const commentsRev = draftsPage.scope === 'drafts' ? draftsPage.commentsRevision : 0
        const ownerKey = `queue:${sid}`
        const bodyText = `Blocked follow-up ${idx}`
        const clientMessageId = randomUUID()
        const begun = f.db.conversationRepository.writeConversationInput(
          {
            type: 'begin',
            sessionId: sid,
            clientMessageId,
          },
          ownerKey,
        )
        f.db.conversationRepository.writeConversationInput(
          { type: 'append', sessionId: sid, inputId: begun.inputId, offset: 0, text: bodyText },
          ownerKey,
        )
        f.db.conversationRepository.writeConversationInput(
          { type: 'seal', sessionId: sid, inputId: begun.inputId },
          ownerKey,
        )
        f.db.conversationRepository.receiveQueuedInput(
          {
            sessionId: sid,
            clientMessageId,
            content: bodyText,
            expectedCommentsRevision: commentsRev,
            commentIds: [],
          },
          begun.inputId,
          'claude',
          ownerKey,
          prior.run.id,
          true,
          { allowBackgroundWait: true },
        )
        f.db.drizzle
          .update(agentRuns)
          .set({
            status: 'interrupted',
            nativeEffectsState: 'unknown',
            nativeEffectsReason: 'pact_restarted',
          })
          .where(eq(agentRuns.id, prior.run.id))
          .run()
      }

      // 6th session has a queued input ready to run after its background settles.
      const readySid = randomUUID()
      f.db.sessionRepository.create(
        { id: readySid, projectId: f.projectId, title: 'Ready 6th', createdAt: now },
        {
          lead: { agentId: 'claude', model: null, effort: null },
          roles: [defaultBuiltInAdvisorRole('codex')],
        },
      )
      fakeNative.retainNext = true
      expect((await f.send('Prior bg on 6th', readySid)).ok).toBe(true)
      await vi.waitFor(() => expect(f.flow.diagnostics().activeExecutions).toBe(0))
      const readyFirstRun = f.db.conversationRepository.latestAgentRun(readySid, 'claude')!
      expect((await f.send('Ready 6th queued message', readySid)).ok).toBe(true)
      expect(fakeNative.actors).toBe(1)

      // Settling the 6th session's background MUST dispatch it even while sessions 1..5 occupy the first 5 queue rows!
      f.settleBackground(readyFirstRun.id)
      await vi.waitFor(() => expect(fakeNative.actors).toBe(2), { timeout: 5_000 })
      await vi.waitFor(() =>
        expect(f.db.conversationRepository.receivedCollaborationInput(readySid)).toBeUndefined(),
      )
    } finally {
      await f.dispose()
    }
  })

  it('launches 4 parallel @triage read-only roles cleanly even with historical unknown on Lead', async () => {
    const f = await createFixture('claude', true)
    try {
      // Seed historical unknown Lead run after cold restart (zero live owner).
      const oldRun = f.db.conversationRepository.beginRun({
        sessionId: f.sessionId,
        clientMessageId: randomUUID(),
        content: 'Pre-restart Lead work',
        expectedCommentsRevision: 0,
        commentIds: [],
        agentId: 'claude',
        settingsRevision: 1,
        model: null,
        effort: null,
      })
      f.db.conversationRepository.recordDispatch(
        oldRun.run.id,
        'accepted',
        'lead-old-sid',
        randomUUID(),
      )
      f.db.conversationRepository.recordNativeEffects(oldRun.run.id, 'pending')
      f.db.conversationRepository.applyEvent(f.sessionId, oldRun.run.id, {
        type: 'session.started',
        agentId: 'claude',
        nativeSessionId: 'lead-old-sid',
      })
      f.db.conversationRepository.recoverInterruptedRuns()
      expect(f.db.conversationRepository.findRun(oldRun.run.id)?.nativeEffectsState).toBe('unknown')

      // Dispatch 4 parallel read-only @triage roles directly via multi-mention fanout.
      const fanout = await f.send('@triage1 @triage2 @triage3 @triage4 inspect failure traces')
      expect(fanout.ok).toBe(true)
      await vi.waitFor(() => expect(fakeNative.actors).toBe(4), { timeout: 5_000 })
      await vi.waitFor(() => expect(f.flow.diagnostics().activeExecutions).toBe(0))
      const runs = f.db.drizzle
        .select()
        .from(agentRuns)
        .where(eq(agentRuns.sessionId, f.sessionId))
        .all()
      const completedFanout = runs.filter(
        (row) => row.status === 'completed' && row.turnWriteAccess === 'read_only',
      )
      expect(completedFanout).toHaveLength(4)
    } finally {
      await f.dispose()
    }
  })

  describe('decouples post-restart unknown from non-destructive session operations', () => {
    let f!: Awaited<ReturnType<typeof createFixture>>
    let startedRunId!: string

    beforeEach(async () => {
      f = await createFixture('claude', false, 'directory')
      const idx = cleanupDirs.indexOf(f.directory)
      if (idx >= 0) cleanupDirs.splice(idx, 1)
      const started = f.db.conversationRepository.beginRun({
        sessionId: f.sessionId,
        clientMessageId: randomUUID(),
        content: 'Interrupted across restart',
        expectedCommentsRevision: 0,
        commentIds: [],
        agentId: 'claude',
        settingsRevision: 1,
        model: null,
        effort: null,
      })
      startedRunId = started.run.id
      f.db.conversationRepository.applyEvent(f.sessionId, started.run.id, {
        type: 'session.started',
        agentId: 'claude',
        nativeSessionId: 'lead-restart-sid',
      })
      f.db.conversationRepository.recordDispatch(
        started.run.id,
        'accepted',
        'lead-restart-sid',
        randomUUID(),
      )
      f.db.conversationRepository.recordNativeEffects(started.run.id, 'pending')
      f.db.conversationRepository.recoverInterruptedRuns()
    })

    afterEach(async () => {
      const dir = f.directory
      try {
        await f.dispose()
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined)
      }
    })

    it('decouples post-restart unknown from Lead permissions, Quit, and non-destructive Archive while keeping Delete strict and protecting newer handoff proposals', async () => {
      const afterRestart = f.db.conversationRepository.findRun(startedRunId)!
      expect(afterRestart.nativeEffectsState).toBe('unknown')
      expect(afterRestart.nativeOutcome).toBeUndefined()

      // 1. Lead permission settings change succeeds despite dead historical unknown.
      const existingSettings = f.db.sessionRepository.find(f.sessionId)!.settings
      expect(() =>
        f.db.sessionRepository.saveSettings(
          f.sessionId,
          {
            ...existingSettings,
            lead: { ...existingSettings.lead, permissionMode: 'full' },
          },
          1,
        ),
      ).not.toThrow()

      // 2. Quit preparation returns idle_prepared despite dead historical unknown.
      const quit = f.flow.prepareNativeQuit({ operationId: randomUUID() })
      if (!quit.ok) throw new Error('Expected quit ok')
      expect(quit.value.state).toBe('idle_prepared')
      f.flow.cancelNativeQuit({ operationId: quit.value.operationId })

      // 3. Unconfirmed State Y (accepted + NULL outcome + unknown) allows Permanent Delete (Keep worktree) escape hatch
      //    while continuing to protect ordinary Archive until confirmed ended or retired.
      const deletePreview = await f.flow.prepareDeleteSession({
        operationId: randomUUID(),
        sessionId: f.sessionId,
      })
      if (!deletePreview.ok) throw new Error('Expected deletePreview ok')
      expect(deletePreview.value.blockedReason).toBeUndefined()

      const archivePreview = f.flow.prepareWorkspaceArchive({
        operationId: randomUUID(),
        scope: { kind: 'session', sessionId: f.sessionId },
      })
      if (!archivePreview.ok) throw new Error('Expected archivePreview ok')
      expect(archivePreview.value.blockedReason).toBeTruthy()

      // 4. Old-Run guard on settleKnownNativeEnding: newer Advisor run's pending Lead handoff survives late old Lead settlement.
      const advisorDrafts = f.db.conversationRepository.readPage({
        scope: 'drafts',
        sessionId: f.sessionId,
      })
      const advisorCommentsRev =
        advisorDrafts.scope === 'drafts' ? advisorDrafts.commentsRevision : 0
      const advisorRun = f.db.conversationRepository.beginRun({
        sessionId: f.sessionId,
        clientMessageId: randomUUID(),
        content: '@advisor propose handoff',
        expectedCommentsRevision: advisorCommentsRev,
        commentIds: [],
        agentId: 'codex',
        roleId: BUILTIN_ADVISOR_ROLE_ID,
        roleCapability: 'read_only',
        rolePersistence: 'persistent',
        turnWriteAccess: 'read_only',
        settingsRevision: 2,
        model: null,
        effort: null,
      })
      f.db.drizzle
        .update(agentRuns)
        .set({
          status: 'completed',
          leadHandoffState: 'pending',
          leadHandoffProposalJson: JSON.stringify({
            actionKind: 'create_session',
            targetLabel: 'Follow-up Session',
            draftInstruction: 'Continue work.',
            crossProject: false,
          }),
        })
        .where(eq(agentRuns.id, advisorRun.run.id))
        .run()
      // Late settlement of old Lead run as interrupted MUST NOT supersede advisorRun's pending handoff!
      f.db.drizzle
        .update(agentRuns)
        .set({ dispatchPhase: 'ended', nativeOutcome: 'interrupted' })
        .where(eq(agentRuns.id, startedRunId))
        .run()
      f.db.conversationRepository.settleKnownNativeEnding(startedRunId)
      const advisorRow = f.db.drizzle
        .select({ leadHandoffState: agentRuns.leadHandoffState })
        .from(agentRuns)
        .where(eq(agentRuns.id, advisorRun.run.id))
        .get()
      expect(advisorRow?.leadHandoffState).toBe('pending')
    })

    it('allows /btw side chat and explicit new Send after post-restart unknown without Rebuild', async () => {
      // 4b. /btw side chat succeeds on post-restart accepted + unknown session (decoupled from dead history).
      const btw = await f.flow.createSideChat({
        operationId: randomUUID(),
        parentSessionId: f.sessionId,
        origin: 'btw',
      })
      expect(btw.ok ? 'ok' : btw.error).toBe('ok')

      // 5. Explicit new Send succeeds immediately without Rebuild.
      const nextSend = await f.send('Continue after restart')
      expect(nextSend.ok).toBe(true)
      await vi.waitFor(() => expect(fakeNative.actors).toBe(1))
      await vi.waitFor(() => expect(f.flow.diagnostics().activeExecutions).toBe(0))
    })
  })

  it('prevents silent check timeout from escalating to Rebuild and drops late check results by CAS after new Send', async () => {
    const f = await createFixture('claude')
    const lateCheckGate = Promise.withResolvers<void>()
    let checkStarted = false
    fakeNative.statusCheck = async (input) => {
      checkStarted = true
      await lateCheckGate.promise
      return {
        kind: 'missing',
        source: 'native_error',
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
    try {
      const started = f.db.conversationRepository.beginRun({
        sessionId: f.sessionId,
        clientMessageId: randomUUID(),
        content: 'Before silent check timeout',
        expectedCommentsRevision: 0,
        commentIds: [],
        agentId: 'claude',
        settingsRevision: 1,
        model: null,
        effort: null,
      })
      f.db.conversationRepository.applyEvent(f.sessionId, started.run.id, {
        type: 'session.started',
        agentId: 'claude',
        nativeSessionId: 'lead-cas-sid',
      })
      f.db.conversationRepository.recordDispatch(
        started.run.id,
        'accepted',
        'lead-cas-sid',
        randomUUID(),
      )
      f.db.conversationRepository.recordNativeEffects(started.run.id, 'pending')
      f.db.conversationRepository.recoverInterruptedRuns()

      // Opening the interested session triggers a silent background check with short foreground wait.
      f.flow.setInterests([f.sessionId])
      const loaded = await f.flow.load({ scope: 'messages', sessionId: f.sessionId })
      expect(loaded.ok).toBe(true)
      await vi.waitFor(() => expect(checkStarted).toBe(true))

      // Explicit new Send cancels the silent check and succeeds without waiting for late physical completion.
      const sent = await f.send('New send supersedes stale check')
      expect(sent.ok ? 'ok' : sent.error).toBe('ok')
      await vi.waitFor(() => expect(fakeNative.actors).toBe(1))
      await vi.waitFor(() => expect(f.flow.diagnostics().activeExecutions).toBe(0))

      // Now let the late check resolve with `missing` -> CAS MUST ignore it so the healthy context stays active!
      lateCheckGate.resolve()
      await new Promise((resolveTick) => setTimeout(resolveTick, 50))
      const ctx = f.db.conversationRepository.nativeContext(f.sessionId, 'claude', LEAD_ROLE_ID)
      expect(ctx?.state).toBe('active')
      expect(ctx?.continuationState).toBe('ready')
      expect(ctx?.recoveryAction).toBeUndefined()
    } finally {
      lateCheckGate.resolve()
      await f.dispose()
    }
  })

  it('serializes per-adapter silent checks on 5-role restarted sessions without blocking immediate Send with AGENT_CAPACITY', async () => {
    const f = await createFixture('claude', true)
    let concurrentChecks = 0
    let maxConcurrentChecks = 0
    const checkGates: Array<PromiseWithResolvers<void>> = []
    fakeNative.statusCheck = async (input, signal) => {
      concurrentChecks += 1
      maxConcurrentChecks = Math.max(maxConcurrentChecks, concurrentChecks)
      const gate = Promise.withResolvers<void>()
      checkGates.push(gate)
      const onAbort = () => gate.resolve()
      signal.addEventListener('abort', onAbort, { once: true })
      try {
        await gate.promise
      } finally {
        signal.removeEventListener('abort', onAbort)
        concurrentChecks -= 1
      }
      return {
        kind: 'no_evidence',
        reason: 'Aborted or stubbed.',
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
    try {
      // Seed 5 restarted roles sharing the same (sessionId, 'claude') Adapter.
      const session = f.db.sessionRepository.find(f.sessionId)!
      const roleIds = [
        LEAD_ROLE_ID,
        ...session.settings.roles
          .filter((role) => role.agentId === 'claude')
          .map((role) => role.id),
      ]
      expect(roleIds).toHaveLength(5)
      for (const roleId of roleIds) {
        const drafts = f.db.conversationRepository.readPage({
          scope: 'drafts',
          sessionId: f.sessionId,
        })
        const commentsRev = drafts.scope === 'drafts' ? drafts.commentsRevision : 0
        const started = f.db.conversationRepository.beginRun({
          sessionId: f.sessionId,
          clientMessageId: randomUUID(),
          content: `Pre-restart ${roleId}`,
          expectedCommentsRevision: commentsRev,
          commentIds: [],
          agentId: 'claude',
          roleId,
          roleCapability: roleId === LEAD_ROLE_ID ? 'write' : 'read_only',
          rolePersistence: 'persistent',
          turnWriteAccess: roleId === LEAD_ROLE_ID ? 'write' : 'read_only',
          settingsRevision: 1,
          model: null,
          effort: null,
        })
        f.db.conversationRepository.applyEvent(f.sessionId, started.run.id, {
          type: 'session.started',
          agentId: 'claude',
          nativeSessionId: `sid-${roleId}`,
        })
        f.db.conversationRepository.recordDispatch(
          started.run.id,
          'accepted',
          `sid-${roleId}`,
          randomUUID(),
        )
        f.db.conversationRepository.recordNativeEffects(started.run.id, 'pending')
        f.db.conversationRepository.recoverInterruptedRuns()
      }

      // Loading the session must serialize silent checks per Adapter (maxConcurrentChecks <= 1).
      f.flow.setInterests([f.sessionId])
      const loaded = await f.flow.load({ scope: 'messages', sessionId: f.sessionId })
      expect(loaded.ok).toBe(true)
      await vi.waitFor(() => expect(checkGates.length).toBeGreaterThanOrEqual(1))
      expect(maxConcurrentChecks).toBe(1)

      // Immediate explicit Send MUST NOT fail with AGENT_CAPACITY even while silent check cleans up.
      const sent = await f.send('Immediate user send during silent check')
      expect(sent.ok ? 'ok' : sent.error).toBe('ok')
      await vi.waitFor(() => expect(fakeNative.actors).toBe(1))
      await vi.waitFor(() => expect(f.flow.diagnostics().activeExecutions).toBe(0))
      expect(maxConcurrentChecks).toBe(1)
    } finally {
      for (const gate of checkGates) gate.resolve()
      await f.dispose()
    }
  })

  it('allows interactive Send right after silent 2s timeout to preempt cleanup_unconfirmed and succeed cleanly', async () => {
    const f = await createFixture('claude', false, 'directory')
    let callCount = 0
    const firstProbeGate = Promise.withResolvers<void>()
    fakeNative.statusCheck = async (input) => {
      callCount += 1
      if (callCount === 1) {
        // Silent probe ignores abort for a short window after logical timeout.
        await firstProbeGate.promise
        return {
          kind: 'no_evidence',
          reason: 'Timed out silent probe.',
          identity: {
            sessionId: input.sessionId,
            agentId: input.agentId,
            requestId: input.requestId,
            ...(input.runId ? { runId: input.runId } : {}),
            nativeSessionId: input.nativeSessionId,
            nativeTurnId: 'turn-big-1',
            bindingGeneration: input.bindingGeneration,
          },
        }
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
          bindingGeneration: input.bindingGeneration,
        },
      }
    }
    try {
      const started = f.db.conversationRepository.beginRun({
        sessionId: f.sessionId,
        clientMessageId: randomUUID(),
        content: 'Interrupted before silent timeout',
        expectedCommentsRevision: 0,
        commentIds: [],
        agentId: 'claude',
        settingsRevision: 1,
        model: null,
        effort: null,
      })
      f.db.conversationRepository.applyEvent(f.sessionId, started.run.id, {
        type: 'session.started',
        agentId: 'claude',
        nativeSessionId: 'lead-timeout-sid',
      })
      f.db.conversationRepository.recordDispatch(
        started.run.id,
        'accepted',
        'lead-timeout-sid',
        randomUUID(),
      )
      f.db.conversationRepository.recordNativeEffects(started.run.id, 'pending')
      f.db.conversationRepository.recoverInterruptedRuns()

      // Opening the interested session triggers the real 2s silent check while firstProbeGate
      // keeps the physical probe alive past the 2s logical timeout.
      f.flow.setInterests([f.sessionId])
      const loaded = await f.flow.load({ scope: 'messages', sessionId: f.sessionId })
      expect(loaded.ok).toBe(true)
      await vi.waitFor(() => expect(callCount).toBe(1))
      await new Promise((resolveWait) => setTimeout(resolveWait, 2_150))

      // While silent probe is still in cleanup_unconfirmed, interactive Send preempts and waits for cleanup.
      const sendPromise = f.flow.send({
        sessionId: f.sessionId,
        clientMessageId: randomUUID(),
        content: 'Continue after silent check timeout',
        expectedCommentsRevision: f.db.conversationRepository.read(f.sessionId).commentsRevision,
        commentIds: [],
      })
      // Release the silent physical probe shortly after.
      setTimeout(() => firstProbeGate.resolve(), 25)
      const sendResult = await sendPromise
      expect(sendResult.ok ? 'ok' : sendResult.error).toBe('ok')
      await vi.waitFor(() => {
        const ctx = f.db.conversationRepository.nativeContext(f.sessionId, 'claude', LEAD_ROLE_ID)
        expect(ctx?.continuationState).toBe('ready')
      })
    } finally {
      firstProbeGate.resolve()
      await f.dispose()
    }
  })

  it('dispatches Lead queue after a wake-only background report with historical Advisor unknown', async () => {
    const f = await createFixture('claude', false, 'directory')
    try {
      seedUnknownAdvisorRun(f)
      // (a) Lead foreground zero-text + background work + wake recordBackgroundReport -> auto-dispatches queued message!
      fakeNative.retainNext = true
      fakeNative.suppressTextNext = true
      expect((await f.send('Lead spawn background without foreground text')).ok).toBe(true)
      await vi.waitFor(() => expect(f.flow.diagnostics().activeExecutions).toBe(0))
      const leadRun1 = f.db.conversationRepository.latestAgentRun(
        f.sessionId,
        'claude',
        undefined,
        LEAD_ROLE_ID,
      )!
      expect(f.db.conversationRepository.hasCompleteResponse(leadRun1.id)).toBe(false)

      // Queue follow-up while Lead background is pending.
      expect((await f.send('Queued behind wake-only Lead')).ok).toBe(true)
      expect(f.db.conversationRepository.queueState(f.sessionId).input?.state).toBe('queued')

      // Deliver wake summary via recordBackgroundReport and settle Lead background.
      const run1Input = fakeNative.inputs.get(leadRun1.id)!
      await run1Input.host?.effects?.recordBackgroundReport?.({
        agentId: 'claude',
        runId: leadRun1.id,
        nativeSessionId: leadRun1.nativeSessionId!,
        nativeTurnId: leadRun1.nativeTurnId!,
        bindingGeneration: leadRun1.bindingGeneration ?? 1,
        executorId: leadRun1.executorId!,
        frameId: randomUUID(),
        nativeMessageId: 'wake-msg-1',
        text: 'Background summary complete.',
      })
      expect(f.db.conversationRepository.hasCompleteBackgroundReport(leadRun1.id)).toBe(true)
      f.settleBackground(leadRun1.id)
      await vi.waitFor(() => expect(fakeNative.actors).toBe(2), { timeout: 5_000 })
      await vi.waitFor(() =>
        expect(f.db.conversationRepository.receivedCollaborationInput(f.sessionId)).toBeUndefined(),
      )
      await vi.waitFor(() => expect(f.flow.diagnostics().activeExecutions).toBe(0))
    } finally {
      await f.dispose()
    }
  })

  it('stops Lead background and sends queued input with historical Advisor unknown', async () => {
    const f = await createFixture('claude', false, 'directory')
    try {
      seedUnknownAdvisorRun(f)
      // (b) Composite Stop-and-Send on Lead works cleanly despite @advisor historical unknown.
      fakeNative.retainNext = true
      expect((await f.send('Lead background for Stop-and-Send')).ok).toBe(true)
      await vi.waitFor(() => expect(f.flow.diagnostics().activeExecutions).toBe(0))
      const leadRun3 = f.db.conversationRepository.latestAgentRun(
        f.sessionId,
        'claude',
        undefined,
        LEAD_ROLE_ID,
      )!
      expect((await f.send('Immediate Stop-and-Send message')).ok).toBe(true)
      const q3 = f.db.conversationRepository.queueState(f.sessionId)
      const stopSend = f.flow.stop({
        sessionId: f.sessionId,
        background: {
          runId: leadRun3.id,
          executorId: leadRun3.executorId!,
          nativeSessionId: leadRun3.nativeSessionId!,
          bindingGeneration: leadRun3.bindingGeneration ?? 1,
        },
        dispatchQueuedInput: {
          operationId: randomUUID(),
          inputId: q3.input!.id,
          expectedRevision: q3.revision,
        },
      })
      expect(stopSend.ok ? 'ok' : stopSend.error).toBe('ok')
      await vi.waitFor(() => expect(fakeNative.actors).toBe(2), { timeout: 5_000 })
      await vi.waitFor(() =>
        expect(f.db.conversationRepository.receivedCollaborationInput(f.sessionId)).toBeUndefined(),
      )
      await vi.waitFor(() => expect(f.flow.diagnostics().activeExecutions).toBe(0))
    } finally {
      await f.dispose()
    }
  })

  it('manually resumes the Lead queue with historical Advisor unknown', async () => {
    const f = await createFixture('claude', false, 'directory')
    try {
      seedUnknownAdvisorRun(f)
      // (c) Manual resumeConversationQueue dispatches cleanly despite @advisor historical unknown.
      fakeNative.retainNext = true
      expect((await f.send('Lead background for manual pause & resume')).ok).toBe(true)
      await vi.waitFor(() => expect(f.flow.diagnostics().activeExecutions).toBe(0))
      const leadRun5 = f.db.conversationRepository.latestAgentRun(
        f.sessionId,
        'claude',
        undefined,
        LEAD_ROLE_ID,
      )!
      expect((await f.send('Paused then resumed message')).ok).toBe(true)
      f.db.conversationRepository.pauseConversationQueue(f.sessionId, 'Paused for review')
      f.settleBackground(leadRun5.id)
      const q5 = f.db.conversationRepository.queueState(f.sessionId)
      expect(q5.input?.state).toBe('paused')
      const resumed = f.flow.resumeConversationQueue({
        sessionId: f.sessionId,
        inputId: q5.input!.id,
        expectedRevision: q5.revision,
        operationId: randomUUID(),
      })
      expect(resumed.ok ? 'ok' : resumed.error).toBe('ok')
      await vi.waitFor(() => expect(fakeNative.actors).toBe(2), { timeout: 5_000 })
      await vi.waitFor(() =>
        expect(f.db.conversationRepository.receivedCollaborationInput(f.sessionId)).toBeUndefined(),
      )
    } finally {
      await f.dispose()
    }
  })

  it('revokes background-wait auto-dispatch when user explicitly disables the queue after enqueueing', async () => {
    const f = await createFixture('claude', false, 'directory')
    try {
      fakeNative.retainNext = true
      expect((await f.send('Start background task before disabling queue')).ok).toBe(true)
      await vi.waitFor(() => expect(f.flow.diagnostics().activeExecutions).toBe(0))
      const leadRun = f.db.conversationRepository.latestAgentRun(
        f.sessionId,
        'claude',
        undefined,
        LEAD_ROLE_ID,
      )!
      expect((await f.send('Queued while queue enabled')).ok).toBe(true)
      const qBefore = f.db.conversationRepository.queueState(f.sessionId)
      expect(qBefore.input?.state).toBe('queued')

      // Explicitly turn the queue OFF while the background task is still running.
      const disabled = f.flow.setConversationQueueEnabled({
        sessionId: f.sessionId,
        enabled: false,
        expectedRevision: qBefore.revision,
        operationId: randomUUID(),
      })
      expect(disabled.ok ? 'ok' : disabled.error).toBe('ok')

      // Background finishes naturally -> MUST NOT auto-dispatch because queue was explicitly disabled!
      f.settleBackground(leadRun.id)
      await new Promise((resolveTick) => setTimeout(resolveTick, 60))
      expect(fakeNative.actors).toBe(1)
      expect(f.db.conversationRepository.receivedCollaborationInput(f.sessionId)?.id).toBe(
        qBefore.input!.id,
      )
    } finally {
      await f.dispose()
    }
  })

  it('rejects output_unavailable background reports from hasCompleteBackgroundReport and excludes replyToDecision drafts from returned input', async () => {
    const f = await createFixture('claude', false, 'directory')
    try {
      fakeNative.retainNext = true
      fakeNative.suppressTextNext = true
      expect((await f.send('Background report check')).ok).toBe(true)
      await vi.waitFor(() => expect(f.flow.diagnostics().activeExecutions).toBe(0))
      const run1 = f.db.conversationRepository.latestAgentRun(
        f.sessionId,
        'claude',
        undefined,
        LEAD_ROLE_ID,
      )!
      const run1Input = fakeNative.inputs.get(run1.id)!
      await run1Input.host?.effects?.recordBackgroundReport?.({
        agentId: 'claude',
        runId: run1.id,
        nativeSessionId: run1.nativeSessionId!,
        nativeTurnId: run1.nativeTurnId!,
        bindingGeneration: run1.bindingGeneration ?? 1,
        executorId: run1.executorId!,
        frameId: randomUUID(),
        nativeMessageId: 'bg-msg-1',
        text: 'Completed background summary.',
      })
      expect(f.db.conversationRepository.hasCompleteBackgroundReport(run1.id)).toBe(true)

      // Marking output unavailable invalidates completeness even when a background report exists.
      f.db.conversationRepository.recordOutputFailure(run1.id, {
        kind: 'protocol_error',
        message: 'Output lost.',
      })
      expect(f.db.conversationRepository.hasCompleteBackgroundReport(run1.id)).toBe(false)
      f.settleBackground(run1.id)

      // replyToDecision and askOnly runs must NEVER freeze into ordinary composer returnedInput.
      const patchUserPayload = (runId: string, extra: Record<string, unknown>): void => {
        const row = f.db.drizzle
          .select({ sequence: agentEventJournal.sequence, payload: agentEventJournal.payload })
          .from(agentEventJournal)
          .where(
            and(
              eq(agentEventJournal.runId, runId),
              eq(agentEventJournal.eventType, 'user.message'),
            ),
          )
          .get()
        const parsed: unknown = JSON.parse(row!.payload)
        const merged = parsed && typeof parsed === 'object' ? { ...parsed, ...extra } : extra
        f.db.drizzle
          .update(agentEventJournal)
          .set({ payload: JSON.stringify(merged) })
          .where(eq(agentEventJournal.sequence, row!.sequence))
          .run()
      }
      const currentCommentsRevision = (): number => {
        const page = f.db.conversationRepository.readPage({
          scope: 'drafts',
          sessionId: f.sessionId,
        })
        return page.scope === 'drafts' ? page.commentsRevision : 0
      }
      const run2 = f.db.conversationRepository.beginRun({
        sessionId: f.sessionId,
        clientMessageId: randomUUID(),
        content: 'Decision card reply',
        expectedCommentsRevision: currentCommentsRevision(),
        commentIds: [],
        agentId: 'claude',
        settingsRevision: 1,
        model: null,
        effort: null,
      })
      patchUserPayload(run2.run.id, {
        replyToDecision: {
          taskId: randomUUID(),
          runId: run1.id,
          decisionInputSequence: 1,
          expectedInputSequence: 1,
        },
      })
      f.db.conversationRepository.failRun(run2.run.id, 'authentication_required', 'Auth required')
      expect(
        f.db.conversationRepository.returnUnsentRunInput(f.sessionId, run2.run.id),
      ).toBeUndefined()

      const run3 = f.db.conversationRepository.beginRun({
        sessionId: f.sessionId,
        clientMessageId: randomUUID(),
        content: 'Ask-only question',
        expectedCommentsRevision: currentCommentsRevision(),
        commentIds: [],
        agentId: 'claude',
        settingsRevision: 1,
        model: null,
        effort: null,
      })
      patchUserPayload(run3.run.id, { askOnly: true })
      f.db.conversationRepository.failRun(run3.run.id, 'authentication_required', 'Auth required')
      expect(
        f.db.conversationRepository.returnUnsentRunInput(f.sessionId, run3.run.id),
      ).toBeUndefined()
      expect(f.db.conversationRepository.queueState(f.sessionId).returnedInput ?? null).toBeNull()
    } finally {
      await f.dispose()
    }
  })

  it('R4-A1/A2/A6: unsettled persistent binding blocks auto-write, disabling queue pauses compound Stop, and submittedRunReceipt hides returned message', async () => {
    const f = await createFixture('claude', false, 'directory')
    try {
      // 1. R4-A1: accepted + unknown + nativeSessionId (no nativeOutcome) is detected by hasUnsettledPersistentBindingWork.
      const drafts1 = f.db.conversationRepository.readPage({
        scope: 'drafts',
        sessionId: f.sessionId,
      })
      const rev1 = drafts1.scope === 'drafts' ? drafts1.commentsRevision : 0
      const started1 = f.db.conversationRepository.beginRun({
        sessionId: f.sessionId,
        clientMessageId: randomUUID(),
        content: 'Initial work',
        expectedCommentsRevision: rev1,
        commentIds: [],
        agentId: 'claude',
        settingsRevision: 1,
        model: null,
        effort: null,
      })
      f.db.conversationRepository.recordDispatch(
        started1.run.id,
        'accepted',
        'native-sess-r4-a1',
        randomUUID(),
      )
      f.db.conversationRepository.recordNativeEffects(started1.run.id, 'pending')
      f.db.conversationRepository.recoverInterruptedRuns()
      expect(f.db.conversationRepository.hasUnsettledPersistentBindingWork(f.sessionId)).toBe(true)

      // 2. R4-A2: Arm compound Stop, then disable queue BEFORE Stop settles -> transitions to paused so re-enabling does not auto-dispatch!
      fakeNative.retainNext = true
      expect((await f.send('Run 2 with background work')).ok).toBe(true)
      await vi.waitFor(() => expect(f.flow.diagnostics().activeExecutions).toBe(0))
      const run2 = f.db.conversationRepository.latestAgentRun(
        f.sessionId,
        'claude',
        undefined,
        LEAD_ROLE_ID,
      )!
      const queuedMsgId = randomUUID()
      const queuedDrafts = f.db.conversationRepository.readPage({
        scope: 'drafts',
        sessionId: f.sessionId,
      })
      const queuedRev = queuedDrafts.scope === 'drafts' ? queuedDrafts.commentsRevision : 0
      const queued = await f.flow.send({
        sessionId: f.sessionId,
        clientMessageId: queuedMsgId,
        content: 'Follow-up behind background',
        expectedCommentsRevision: queuedRev,
        commentIds: [],
        route: { type: 'agent', agentId: 'claude' },
      })
      expect(queued.ok).toBe(true)
      const qStateBefore = f.db.conversationRepository.queueState(f.sessionId)
      expect(qStateBefore.input?.state).toBe('queued')

      f.db.conversationRepository.armQueuedDispatchAfterStop(
        {
          operationId: randomUUID(),
          sessionId: f.sessionId,
          inputId: queuedMsgId,
          expectedRevision: qStateBefore.revision,
        },
        {
          runId: run2.id,
          nativeSessionId: run2.nativeSessionId ?? 'native-sess-r4-a2',
          bindingGeneration: run2.bindingGeneration ?? 1,
          executorId: run2.executorId ?? 'exec-1',
        },
      )
      // User disables queue -> compound Stop item MUST transition to paused.
      const qArmed = f.db.conversationRepository.queueState(f.sessionId)
      f.db.conversationRepository.setConversationQueueEnabled({
        operationId: randomUUID(),
        sessionId: f.sessionId,
        enabled: false,
        expectedRevision: qArmed.revision,
      })
      const qDisabled = f.db.conversationRepository.queueState(f.sessionId)
      expect(qDisabled.input?.state).toBe('paused')
      // Re-enabling queue MUST keep it paused until explicit Resume!
      f.db.conversationRepository.setConversationQueueEnabled({
        operationId: randomUUID(),
        sessionId: f.sessionId,
        enabled: true,
        expectedRevision: qDisabled.revision,
      })
      expect(f.db.conversationRepository.queueState(f.sessionId).input?.state).toBe('paused')
      f.settleBackground(run2.id)

      // 3. R4-A6: Hidden returned user message must NOT be resurrected by idempotent submittedRunReceipt.
      const hiddenClientId = randomUUID()
      const draftsBeforeHidden = f.db.conversationRepository.readPage({
        scope: 'drafts',
        sessionId: f.sessionId,
      })
      const hiddenRev =
        draftsBeforeHidden.scope === 'drafts' ? draftsBeforeHidden.commentsRevision : 0
      const startedHidden = f.db.conversationRepository.beginRun({
        sessionId: f.sessionId,
        clientMessageId: hiddenClientId,
        content: 'Will fail pre-dispatch and return to composer',
        expectedCommentsRevision: hiddenRev,
        commentIds: [],
        agentId: 'claude',
        route: { type: 'agent', agentId: 'claude' },
        settingsRevision: 1,
        model: null,
        effort: null,
      })
      f.db.conversationRepository.failRun(
        startedHidden.run.id,
        'authentication_required',
        'Auth required',
      )
      const returned = f.db.conversationRepository.returnUnsentRunInput(
        f.sessionId,
        startedHidden.run.id,
      )
      expect(returned).toBeDefined()
      const receipt = f.db.conversationRepository.submittedRunReceipt({
        sessionId: f.sessionId,
        clientMessageId: hiddenClientId,
        content: 'Will fail pre-dispatch and return to composer',
        expectedCommentsRevision: hiddenRev,
        commentIds: [],
        route: { type: 'agent', agentId: 'claude' },
      })
      expect(receipt).toBeDefined()
      expect(receipt!.patch.messages).toEqual([])
      expect(receipt!.patch.removedMessageIds).toContain(hiddenClientId)
    } finally {
      await f.dispose()
    }
  })

  it('R5-B1-2 & R5-B1-3: explicit missing check clears temporary checking while preserving binding, and publish failure rolls back only newly armed composite stop', async () => {
    const f = await createFixture('codex')
    fakeNative.statusCheck = async (input) => ({
      kind: 'missing',
      source: 'native_error',
      identity: {
        sessionId: input.sessionId,
        agentId: input.agentId,
        requestId: input.requestId,
        ...(input.runId ? { runId: input.runId } : {}),
        nativeSessionId: input.nativeSessionId,
        bindingGeneration: input.bindingGeneration,
      },
    })
    try {
      // Seed an ended completed run whose native session was deleted externally (e.g. recover_plan target).
      const started = f.db.conversationRepository.beginRun({
        sessionId: f.sessionId,
        clientMessageId: randomUUID(),
        content: '/plan Check missing session',
        expectedCommentsRevision: 0,
        commentIds: [],
        agentId: 'codex',
        settingsRevision: 1,
        model: null,
        effort: null,
      })
      f.db.conversationRepository.applyEvent(f.sessionId, started.run.id, {
        type: 'session.started',
        agentId: 'codex',
        nativeSessionId: 'codex-missing-sid',
      })
      f.db.conversationRepository.recordDispatch(
        started.run.id,
        'accepted',
        'codex-missing-sid',
        randomUUID(),
      )
      f.db.conversationRepository.applyEvent(f.sessionId, started.run.id, {
        type: 'turn.completed',
        agentId: 'codex',
        turnId: 'turn-missing',
        outcome: 'completed',
      })
      f.db.conversationRepository.recordNativeEffects(started.run.id, 'settled')

      // Explicit (non-silent) checkNativeBinding returning `missing` on an ended run MUST clear
      // temporary `checking` and preserve the original binding, generation, and lastRunId!
      const coreObj: unknown = Reflect.get(f.flow, 'core')
      const recoveryObj: unknown =
        coreObj && typeof coreObj === 'object' ? Reflect.get(coreObj, 'recovery') : undefined
      const checkFn: unknown =
        recoveryObj && typeof recoveryObj === 'object'
          ? Reflect.get(recoveryObj, 'checkNativeBinding')
          : undefined
      if (typeof checkFn !== 'function') throw new Error('Expected recovery.checkNativeBinding')
      const checkRes: unknown = await Reflect.apply(checkFn, recoveryObj, [
        f.sessionId,
        'codex',
        started.run.id,
      ])
      expect(checkRes).toMatchObject({ ok: false })
      const ctxAfter = f.db.conversationRepository.nativeContext(f.sessionId, 'codex', LEAD_ROLE_ID)
      expect(ctxAfter?.continuationState).toBe('ready')
      expect(ctxAfter?.nativeSessionId).toBe('codex-missing-sid')
      expect(ctxAfter?.bindingGeneration).toBe(1)
      expect(ctxAfter?.lastRunId).toBe(started.run.id)

      // R5-B1-3: On natural-settlement composite Stop fast path, a post-arm runtime failure MUST
      // roll back the newly armed dispatchAfterStop so the message is paused (not auto-dispatched),
      // while unified publish() listener isolation ensures a throwing UI subscriber cannot abort
      // a committed Stop.
      const qMsgId = randomUUID()
      const qOwner = `test-owner-${randomUUID()}`
      const qBody = f.db.conversationRepository.writeConversationInput(
        { type: 'begin', sessionId: f.sessionId, clientMessageId: qMsgId },
        qOwner,
      )
      f.db.conversationRepository.writeConversationInput(
        {
          type: 'append',
          sessionId: f.sessionId,
          inputId: qBody.inputId,
          offset: 0,
          text: 'Follow-up after natural settle',
        },
        qOwner,
      )
      f.db.conversationRepository.writeConversationInput(
        { type: 'seal', sessionId: f.sessionId, inputId: qBody.inputId },
        qOwner,
      )
      const draftsAfter = f.db.conversationRepository.readPage({
        scope: 'drafts',
        sessionId: f.sessionId,
      })
      const commentsRevAfter = draftsAfter.scope === 'drafts' ? draftsAfter.commentsRevision : 0
      f.db.conversationRepository.receiveCollaborationInput(
        {
          sessionId: f.sessionId,
          clientMessageId: qMsgId,
          content: 'Follow-up after natural settle',
          commentIds: [],
          expectedCommentsRevision: commentsRevAfter,
        },
        qBody.inputId,
        'codex',
        'next_round',
        qOwner,
        false,
        started.run.id,
      )
      const qState1 = f.db.conversationRepository.queueState(f.sessionId)
      const target = {
        runId: started.run.id,
        nativeSessionId: 'codex-missing-sid',
        bindingGeneration: 1,
        executorId: f.db.conversationRepository.findRun(started.run.id)!.executorId!,
      }
      const collabObj: unknown =
        coreObj && typeof coreObj === 'object' ? Reflect.get(coreObj, 'collaboration') : undefined
      if (!collabObj || typeof collabObj !== 'object') {
        throw new Error('Expected core.collaboration')
      }
      const originalSchedule: unknown = Reflect.get(collabObj, 'schedulePendingRoutedContinuations')
      Reflect.set(collabObj, 'schedulePendingRoutedContinuations', () => {
        throw new Error('Injected post-arm schedule failure')
      })
      try {
        const failedStop = f.flow.stop({
          sessionId: f.sessionId,
          background: target,
          dispatchQueuedInput: {
            operationId: randomUUID(),
            inputId: qMsgId,
            expectedRevision: qState1.revision,
          },
        })
        expect(failedStop.ok).toBe(false)
        const afterFailQueue = f.db.conversationRepository.queueState(f.sessionId)
        expect(afterFailQueue.input?.state).toBe('paused')
        expect(
          f.db.conversationRepository.readReceivedInput(f.sessionId)?.metadata.dispatchAfterStop,
        ).toBeUndefined()
      } finally {
        Reflect.set(collabObj, 'schedulePendingRoutedContinuations', originalSchedule)
      }

      // Unified publish() subscriber isolation: a throwing subscriber must not break Stop or
      // block healthy subscribers from receiving the committed patch.
      const qState2 = f.db.conversationRepository.queueState(f.sessionId)
      let healthyPatches = 0
      const unsubThrowing = f.flow.subscribe(() => {
        throw new Error('Injected subscriber failure')
      })
      const unsubHealthy = f.flow.subscribe(() => {
        healthyPatches += 1
      })
      try {
        const isolatedStop = f.flow.stop({
          sessionId: f.sessionId,
          background: target,
          dispatchQueuedInput: {
            operationId: randomUUID(),
            inputId: qMsgId,
            expectedRevision: qState2.revision,
          },
        })
        expect(isolatedStop.ok).toBe(true)
        expect(healthyPatches).toBeGreaterThan(0)
      } finally {
        unsubThrowing()
        unsubHealthy()
      }
    } finally {
      await f.dispose()
    }
  })

  it('resumes sealing large output when the session regains interest', async () => {
    // 1. R6-B1-1: >16 KiB output sealing aborted mid-flight by setInterests recovers cleanly on reload with 0 native executions.
    {
      const f = await createFixture('codex')
      const bigBody = `${'Recovered paragraph line.\n'.repeat(800)}END_MARKER`
      expect(Buffer.byteLength(bigBody)).toBeGreaterThan(16 * 1024)
      let probeCalls = 0
      fakeNative.statusCheck = async (input) => {
        probeCalls += 1
        return {
          kind: 'ended',
          source: 'stored_terminal',
          outcome: 'completed',
          output: { outputId: 'answer', completeness: 'complete', text: bigBody },
          identity: {
            sessionId: input.sessionId,
            agentId: input.agentId,
            requestId: input.requestId,
            ...(input.runId ? { runId: input.runId } : {}),
            nativeSessionId: input.nativeSessionId,
            nativeTurnId: 'turn-big-1',
            bindingGeneration: input.bindingGeneration,
          },
        }
      }
      try {
        const started = f.db.conversationRepository.beginRun({
          sessionId: f.sessionId,
          clientMessageId: randomUUID(),
          content: 'Long reply interrupted by restart',
          expectedCommentsRevision: 0,
          commentIds: [],
          agentId: 'codex',
          settingsRevision: 1,
          model: null,
          effort: null,
        })
        f.db.conversationRepository.applyEvent(f.sessionId, started.run.id, {
          type: 'session.started',
          agentId: 'codex',
          nativeSessionId: 'codex-big-sid',
        })
        f.db.conversationRepository.applyEvent(f.sessionId, started.run.id, {
          type: 'turn.started',
          agentId: 'codex',
          turnId: 'turn-big-1',
        })
        f.db.conversationRepository.recordDispatch(
          started.run.id,
          'accepted',
          'codex-big-sid',
          randomUUID(),
        )
        f.db.conversationRepository.recordNativeEffects(started.run.id, 'pending')
        f.db.conversationRepository.recoverInterruptedRuns()

        // Abort right after recordNativeEvidence commits (simulating interest switch during >16 KiB body sealing).
        let abortedOnce = false
        const unsub = f.flow.subscribe(() => {
          if (
            !abortedOnce &&
            f.db.conversationRepository.findRun(started.run.id)?.nativeOutcome === 'completed'
          ) {
            abortedOnce = true
            f.flow.setInterests([])
          }
        })
        f.flow.setInterests([f.sessionId])
        await f.flow.load({ scope: 'messages', sessionId: f.sessionId })
        await vi.waitFor(() => expect(abortedOnce).toBe(true))
        unsub()
        // Wait for aborted check cleanup so interrupted run still lacks complete body.
        await new Promise((r) => setTimeout(r, 80))
        expect(f.db.conversationRepository.findRun(started.run.id)?.status).toBe('interrupted')
        expect(f.db.conversationRepository.hasCompleteResponse(started.run.id)).toBe(false)

        // Switching back and reloading MUST re-enter recovery, seal the full >16 KiB body, and settle completed.
        f.flow.setInterests([f.sessionId])
        await f.flow.load({ scope: 'messages', sessionId: f.sessionId })
        await vi.waitFor(() =>
          expect(f.db.conversationRepository.findRun(started.run.id)?.status).toBe('completed'),
        )
        expect(f.db.conversationRepository.hasCompleteResponse(started.run.id)).toBe(true)
        expect(probeCalls).toBe(2)
        expect(fakeNative.actors).toBe(0)
      } finally {
        await f.dispose()
      }
    }
  })

  it('checks the sibling role after a timed-out silent check physically releases', async () => {
    // R6-B1-2: 2 restarted roles on same Adapter — Lead times out logically (>2s) then physically releases -> sibling role is checked automatically!
    {
      const f = await createFixture('claude', true, 'directory')
      const leadGate = Promise.withResolvers<void>()
      const checkedSessionIds: string[] = []
      fakeNative.statusCheck = async (input) => {
        checkedSessionIds.push(input.nativeSessionId)
        if (input.nativeSessionId === 'sid-lead-timeout') {
          await leadGate.promise
          return {
            kind: 'no_evidence',
            reason: 'Timed out.',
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
        return {
          kind: 'ended',
          source: 'stored_terminal',
          outcome: 'completed',
          output: { outputId: 'answer', completeness: 'complete', text: 'Sibling recovered.' },
          identity: {
            sessionId: input.sessionId,
            agentId: input.agentId,
            requestId: input.requestId,
            ...(input.runId ? { runId: input.runId } : {}),
            nativeSessionId: input.nativeSessionId,
            nativeTurnId: 'turn-big-1',
            bindingGeneration: input.bindingGeneration,
          },
        }
      }
      try {
        const session = f.db.sessionRepository.find(f.sessionId)!
        const siblingRole = session.settings.roles.find((r) => r.agentId === 'claude')!
        f.db.sessionRepository.saveSettings(f.sessionId, {
          lead: session.settings.lead,
          roles: session.settings.roles.map((r) =>
            r.id === siblingRole.id ? Object.assign({}, r, { capability: 'write' as const }) : r,
          ),
        })
        for (const [roleId, sid] of [
          [LEAD_ROLE_ID, 'sid-lead-timeout'],
          [siblingRole.id, 'sid-sibling-ok'],
        ] as const) {
          const drafts = f.db.conversationRepository.readPage({
            scope: 'drafts',
            sessionId: f.sessionId,
          })
          const started = f.db.conversationRepository.beginRun({
            sessionId: f.sessionId,
            clientMessageId: randomUUID(),
            content: `Restarted ${roleId}`,
            expectedCommentsRevision: drafts.scope === 'drafts' ? drafts.commentsRevision : 0,
            commentIds: [],
            agentId: 'claude',
            roleId,
            roleCapability: 'write',
            rolePersistence: 'persistent',
            turnWriteAccess: 'write',
            settingsRevision: f.db.sessionRepository.find(f.sessionId)!.settingsRevision,
            model: null,
            effort: null,
          })
          f.db.conversationRepository.applyEvent(f.sessionId, started.run.id, {
            type: 'session.started',
            agentId: 'claude',
            nativeSessionId: sid,
          })
          f.db.conversationRepository.recordDispatch(started.run.id, 'accepted', sid, randomUUID())
          f.db.conversationRepository.recordNativeEffects(started.run.id, 'pending')
          f.db.conversationRepository.recoverInterruptedRuns()
        }

        f.flow.setInterests([f.sessionId])
        await f.flow.load({ scope: 'messages', sessionId: f.sessionId })
        await vi.waitFor(() => expect(checkedSessionIds).toEqual(['sid-lead-timeout']))
        // Wait past the 2s silent check logical timeout, then physically release Lead's probe.
        await new Promise((r) => setTimeout(r, 2_150))
        leadGate.resolve()
        await vi.waitFor(() => expect(checkedSessionIds).toContain('sid-sibling-ok'), {
          timeout: 4_000,
        })
      } finally {
        leadGate.resolve()
        await f.dispose()
      }
    }
  })

  it('contains compound Stop revocation and settled subscriber failures', async () => {
    // R6-B1-5 & R6-B2-2: Compound Stop revocation SQLite failure emits zero unhandledRejection & blocks auto-dispatch; throwing subscriber on settled patch still releases runtime ownership.
    {
      const f = await createFixture('codex')
      const unhandled: unknown[] = []
      const onUnhandled = (reason: unknown) => unhandled.push(reason)
      process.on('unhandledRejection', onUnhandled)
      try {
        fakeNative.retainNext = true
        expect((await f.send('Background work for R6-B1-5')).ok).toBe(true)
        await vi.waitFor(() => expect(f.flow.diagnostics().activeExecutions).toBe(0))
        const bgRun = f.db.conversationRepository.latestAgentRun(
          f.sessionId,
          'codex',
          undefined,
          LEAD_ROLE_ID,
        )!
        expect((await f.send('Queued message for R6-B1-5')).ok).toBe(true)
        const q = f.db.conversationRepository.queueState(f.sessionId)
        expect(q.input?.anchorRunId).toBe(bgRun.id)

        // Inject one SQLite revocation throw when adapter stopBackgroundWork rejects.
        fakeNative.stopResult = 'throw'
        let failRevokeOnce = true
        const origRevoke = f.db.conversationRepository.revokeQueuedDispatchAfterStop.bind(
          f.db.conversationRepository,
        )
        vi.spyOn(f.db.conversationRepository, 'revokeQueuedDispatchAfterStop').mockImplementation(
          (...args) => {
            if (failRevokeOnce) {
              failRevokeOnce = false
              throw new Error('Injected SQLite busy during stop revocation')
            }
            return origRevoke(...args)
          },
        )
        const stopRes = f.flow.stop({
          sessionId: f.sessionId,
          background: {
            runId: bgRun.id,
            executorId: bgRun.executorId!,
            nativeSessionId: bgRun.nativeSessionId!,
            bindingGeneration: bgRun.bindingGeneration ?? 1,
          },
          dispatchQueuedInput: {
            operationId: randomUUID(),
            inputId: q.input!.id,
            expectedRevision: q.revision,
          },
        })
        expect(stopRes.ok).toBe(true)
        await new Promise((r) => setTimeout(r, 50))
        expect(unhandled).toEqual([])

        // Now throw from a subscriber on the background settled patch (R6-B2-2) and settle naturally.
        let throwOnceOnSettle = true
        const unsub = f.flow.subscribe(() => {
          if (throwOnceOnSettle) {
            throwOnceOnSettle = false
            throw new Error('Injected subscriber failure during settled projection')
          }
        })
        try {
          f.settleBackground(bgRun.id)
          await vi.waitFor(() =>
            expect(f.db.conversationRepository.findRun(bgRun.id)?.nativeEffectsState).toBe(
              'settled',
            ),
          )
        } finally {
          unsub()
        }
        // Runtime ownership released: sessionIssues reports no live background owner!
        const pageAfterSettle = await f.flow.load({ scope: 'messages', sessionId: f.sessionId })
        if (!pageAfterSettle.ok || pageAfterSettle.value.scope !== 'messages') {
          throw new Error('Expected messages page')
        }
        expect(
          pageAfterSettle.value.header.sessionIssues?.agents.some(
            (issue) => issue.phase === 'background_working',
          ),
        ).toBe(false)
        // Deferred revocation must pause the queued message instead of auto-dispatching it!
        await vi.waitFor(() =>
          expect(f.db.conversationRepository.queueState(f.sessionId).input?.state).toBe('paused'),
        )
        expect(fakeNative.actors).toBe(1)
        expect(unhandled).toEqual([])
      } finally {
        vi.restoreAllMocks()
        process.off('unhandledRejection', onUnhandled)
        await f.dispose()
      }
    }
  })

  it('Astra R6-B1-4 & R6-B2-1: recovers empty-queue failed workspace finalization on explicit Send and reflects it in prepareNativeQuit and archiveWork', async () => {
    const f = await createFixture('codex')
    try {
      // Inject a single failure in WorkspaceChanges.finish during a background Run settlement with empty queue.
      let failFinishOnce = true
      const origFinish = f.workspace.finish.bind(f.workspace)
      vi.spyOn(f.workspace, 'finish').mockImplementation(async (runId) => {
        if (failFinishOnce) {
          failFinishOnce = false
          throw new Error('Transient workspace storage failure')
        }
        return await origFinish(runId)
      })

      fakeNative.retainNext = true
      expect((await f.send('Background run whose finish fails once')).ok).toBe(true)
      await vi.waitFor(() => expect(f.flow.diagnostics().activeExecutions).toBe(0))
      const bgRun = f.db.conversationRepository.latestAgentRun(
        f.sessionId,
        'codex',
        undefined,
        LEAD_ROLE_ID,
      )!
      f.settleBackground(bgRun.id)
      await vi.waitFor(() =>
        expect(f.db.conversationRepository.findRun(bgRun.id)?.nativeEffectsState).toBe('settled'),
      )
      await new Promise((r) => setTimeout(r, 80))

      // prepareNativeQuit must NOT report idle_prepared while failed workspace finalization is active!
      const quitPrep = f.flow.prepareNativeQuit({ operationId: randomUUID() })
      if (!quitPrep.ok) throw new Error('Expected quit preparation receipt')
      expect(quitPrep.value.activeCount).toBeGreaterThanOrEqual(1)
      f.flow.cancelNativeQuit({ operationId: quitPrep.value.operationId })

      // archiveWork / prepareWorkspaceArchive must report blockedReason before claim!
      const archivePreview = f.flow.prepareWorkspaceArchive({
        operationId: randomUUID(),
        scope: { kind: 'session', sessionId: f.sessionId },
      })
      if (!archivePreview.ok) throw new Error('Expected archive preview receipt')
      expect(archivePreview.value.blockedReason).toBeTruthy()

      // Explicit user Send on this empty-queue session retries the failed finalization, clears it, and runs cleanly!
      const recoveredSend = await f.send('Explicit Send recovers failed workspace finalization')
      expect(recoveredSend.ok ? 'ok' : recoveredSend.error).toBe('ok')
      await vi.waitFor(() => expect(fakeNative.actors).toBe(2))
      await vi.waitFor(() => expect(f.flow.diagnostics().activeExecutions).toBe(0))
    } finally {
      vi.restoreAllMocks()
      await f.dispose()
    }
  })

  it('arms compound Stop atomically and omits a new revision on replay', async () => {
    // 1. R7-B1-3: armQueuedDispatchAfterStop returns atomic newlyArmedRevision without post-commit read,
    //    and idempotent replay returns newlyArmedRevision=undefined.
    {
      const f = await createFixture('codex')
      try {
        fakeNative.retainNext = true
        expect((await f.send('Run with retained background')).ok).toBe(true)
        await vi.waitFor(() => expect(f.flow.diagnostics().activeExecutions).toBe(0))
        const bgRun = f.db.conversationRepository.latestAgentRun(
          f.sessionId,
          'codex',
          undefined,
          LEAD_ROLE_ID,
        )!
        const qInputId = randomUUID()
        const drafts0 = f.db.conversationRepository.readPage({
          scope: 'drafts',
          sessionId: f.sessionId,
        })
        if (drafts0.scope !== 'drafts') throw new Error('Expected drafts page')
        expect(
          (
            await f.flow.send({
              sessionId: f.sessionId,
              clientMessageId: qInputId,
              content: 'Queued follow-up',
              expectedCommentsRevision: drafts0.commentsRevision,
              commentIds: [],
            })
          ).ok,
        ).toBe(true)
        const target = {
          runId: bgRun.id,
          executorId: bgRun.executorId!,
          nativeSessionId: bgRun.nativeSessionId!,
          bindingGeneration: bgRun.bindingGeneration ?? 1,
        }
        const rev0 = f.db.conversationRepository.queueState(f.sessionId).revision
        const armed1 = f.db.conversationRepository.armQueuedDispatchAfterStop(
          {
            sessionId: f.sessionId,
            inputId: qInputId,
            expectedRevision: rev0,
            operationId: randomUUID(),
          },
          target,
        )
        expect(armed1.newlyArmedRevision).toBe(rev0 + 1)
        const armed2 = f.db.conversationRepository.armQueuedDispatchAfterStop(
          {
            sessionId: f.sessionId,
            inputId: qInputId,
            expectedRevision: rev0,
            operationId: randomUUID(),
          },
          target,
        )
        expect(armed2.newlyArmedRevision).toBeUndefined()
        f.settleBackground(bgRun.id)
        await vi.waitFor(() => expect(fakeNative.actors).toBe(2))
      } finally {
        vi.restoreAllMocks()
        await f.dispose()
      }
    }
  })

  it('replays the cancelled silent check after physical cleanup when interest returns', async () => {
    // R7-B1-4: cancelled silent check whose physical cleanup is still in flight replays automatically
    //    when the session regains interest before physicalCompletion resolves (no 3rd load needed).
    {
      const f = await createFixture('codex')
      const blockFirstCheck = Promise.withResolvers<void>()
      let probeCalls = 0
      fakeNative.statusCheck = async (input) => {
        probeCalls += 1
        if (probeCalls === 1) {
          await blockFirstCheck.promise
          throw new Error('aborted')
        }
        return {
          kind: 'ended',
          source: 'stored_terminal',
          outcome: 'completed',
          output: { outputId: 'answer', completeness: 'complete', text: 'Replayed after cleanup!' },
          identity: {
            sessionId: input.sessionId,
            agentId: input.agentId,
            requestId: input.requestId,
            ...(input.runId ? { runId: input.runId } : {}),
            nativeSessionId: input.nativeSessionId,
            nativeTurnId: 'turn-replay-1',
            bindingGeneration: input.bindingGeneration,
          },
        }
      }
      try {
        const started = f.db.conversationRepository.beginRun({
          sessionId: f.sessionId,
          clientMessageId: randomUUID(),
          content: 'Interrupted prompt for pending silent check replay',
          expectedCommentsRevision: 0,
          commentIds: [],
          agentId: 'codex',
          settingsRevision: 1,
          model: null,
          effort: null,
        })
        f.db.conversationRepository.applyEvent(f.sessionId, started.run.id, {
          type: 'session.started',
          agentId: 'codex',
          nativeSessionId: 'codex-replay-sid',
        })
        f.db.conversationRepository.applyEvent(f.sessionId, started.run.id, {
          type: 'turn.started',
          agentId: 'codex',
          turnId: 'turn-replay-1',
        })
        f.db.conversationRepository.recordDispatch(
          started.run.id,
          'accepted',
          'codex-replay-sid',
          randomUUID(),
        )
        f.db.conversationRepository.recordNativeEffects(started.run.id, 'pending')
        f.db.conversationRepository.recoverInterruptedRuns()

        f.flow.setInterests([f.sessionId])
        await f.flow.load({ scope: 'messages', sessionId: f.sessionId })
        await vi.waitFor(() => expect(probeCalls).toBe(1))

        // Switch away (aborts probe 1 while its physical cleanup is still blocked), then IMMEDIATELY
        // switch back and reload BEFORE probe 1 finishes cleanup.
        f.flow.setInterests([])
        f.flow.setInterests([f.sessionId])
        await f.flow.load({ scope: 'messages', sessionId: f.sessionId })

        // Now release probe 1's physical cleanup -> probe 2 MUST auto-launch and converge WITHOUT a 3rd load!
        blockFirstCheck.resolve()
        await vi.waitFor(() => expect(probeCalls).toBe(2))
        await vi.waitFor(() =>
          expect(f.db.conversationRepository.findRun(started.run.id)?.status).toBe('completed'),
        )
      } finally {
        blockFirstCheck.resolve()
        vi.restoreAllMocks()
        await f.dispose()
      }
    }
  })

  it('settles a check and releases the adapter slot after subscriber or synchronous Fork failure', async () => {
    // R7-B1-5 & R7-B1-6: throwing subscriber on checking/output projection leaves zero orphaned
    //    `checking` and still settles the run; sync throw in forkOperation releases adapter slot reservation.
    {
      const f = await createFixture('codex')
      fakeNative.statusCheck = async (input) => ({
        kind: 'ended',
        source: 'stored_terminal',
        outcome: 'completed',
        output: {
          outputId: 'answer',
          completeness: 'complete',
          text: 'Sealed despite subscriber throw.',
        },
        identity: {
          sessionId: input.sessionId,
          agentId: input.agentId,
          requestId: input.requestId,
          ...(input.runId ? { runId: input.runId } : {}),
          nativeSessionId: input.nativeSessionId,
          nativeTurnId: 'turn-sub-throw',
          bindingGeneration: input.bindingGeneration,
        },
      })
      try {
        const started = f.db.conversationRepository.beginRun({
          sessionId: f.sessionId,
          clientMessageId: randomUUID(),
          content: 'Check subscriber isolation',
          expectedCommentsRevision: 0,
          commentIds: [],
          agentId: 'codex',
          settingsRevision: 1,
          model: null,
          effort: null,
        })
        f.db.conversationRepository.applyEvent(f.sessionId, started.run.id, {
          type: 'session.started',
          agentId: 'codex',
          nativeSessionId: 'codex-sub-throw-sid',
        })
        f.db.conversationRepository.applyEvent(f.sessionId, started.run.id, {
          type: 'turn.started',
          agentId: 'codex',
          turnId: 'turn-sub-throw',
        })
        f.db.conversationRepository.recordDispatch(
          started.run.id,
          'accepted',
          'codex-sub-throw-sid',
          randomUUID(),
        )
        f.db.conversationRepository.recordNativeEffects(started.run.id, 'pending')
        f.db.conversationRepository.recoverInterruptedRuns()

        // R7-B1-6: sync throw in forkOperation during silent check MUST release adapter slot reservation.
        const forkSpy = vi
          .spyOn(f.db.conversationRepository, 'forkOperation')
          .mockImplementationOnce(() => {
            throw new Error('Injected forkOperation sync error')
          })
        f.flow.setInterests([f.sessionId])
        await f.flow.load({ scope: 'messages', sessionId: f.sessionId })
        forkSpy.mockRestore()
        expect(f.flow.diagnostics().adapterSlots).toBe(0)

        // R7-B1-5: throwing subscriber on checking & output patches MUST NOT strand `checking` or skip settlement.
        const unsubThrow = f.flow.subscribe(() => {
          throw new Error('Injected subscriber failure')
        })
        const res = await f.flow.load({ scope: 'messages', sessionId: f.sessionId })
        expect(res.ok).toBe(true)
        await vi.waitFor(() =>
          expect(f.db.conversationRepository.findRun(started.run.id)?.status).toBe('completed'),
        )
        unsubThrow()
        const ctxAfter = f.db.conversationRepository.nativeContext(
          f.sessionId,
          'codex',
          LEAD_ROLE_ID,
        )
        expect(ctxAfter?.continuationState).not.toBe('checking')
      } finally {
        vi.restoreAllMocks()
        await f.dispose()
      }
    }
  })

  it('isolates a subscriber that throws when a real workspace summary is published', async () => {
    const f = await createFixture('codex')
    const summaryPublished = Promise.withResolvers<void>()
    let threw = false
    const unsub = f.flow.subscribe((patch) => {
      if (threw || !patch.runs?.some((run) => run.workspaceChanges?.fileCount === 1)) return
      threw = true
      summaryPublished.resolve()
      throw new Error('Subscriber throw on workspace summary')
    })
    try {
      fakeNative.onRunStarted = () => {
        writeFileSync(join(f.projectDirectory, 'index.ts'), 'export const ok = false\n')
      }
      expect((await f.send('Normal run with workspace summary subscriber throw')).ok).toBe(true)
      await summaryPublished.promise
      await new Promise<void>((resolveTick) => setImmediate(resolveTick))
      await vi.waitFor(() => expect(f.flow.diagnostics().activeExecutions).toBe(0))
      const quit = f.flow.prepareNativeQuit({ operationId: randomUUID() })
      expect(quit).toMatchObject({ ok: true, value: { state: 'idle_prepared' } })
      if (quit.ok) f.flow.cancelNativeQuit({ operationId: quit.value.operationId })
    } finally {
      unsub()
      await f.dispose()
    }
  })

  it('recovers a failed workspace finalization on Send carrying user information', async () => {
    const f = await createFixture('codex')
    try {
      const failureReached = Promise.withResolvers<void>()
      const nextRunFinalized = Promise.withResolvers<void>()
      let failedRunId: string | undefined
      const origFinish = f.workspace.finish.bind(f.workspace)
      vi.spyOn(f.workspace, 'finish').mockImplementation(async (runId) => {
        if (!failedRunId) {
          failedRunId = runId
          failureReached.resolve()
          throw new Error('Transient disk error')
        }
        const result = await origFinish(runId)
        if (runId !== failedRunId) nextRunFinalized.resolve()
        return result
      })
      fakeNative.retainNext = true
      expect((await f.send('Background run with real finish failure')).ok).toBe(true)
      await vi.waitFor(() => expect(f.flow.diagnostics().activeExecutions).toBe(0))
      const failedRun = f.db.conversationRepository.latestAgentRun(
        f.sessionId,
        'codex',
        undefined,
        LEAD_ROLE_ID,
      )!
      f.settleBackground(failedRun.id)
      await vi.waitFor(() =>
        expect(f.db.conversationRepository.findRun(failedRun.id)?.nativeEffectsState).toBe(
          'settled',
        ),
      )
      await failureReached.promise
      // The rejection handler records the failure and releases the finalization
      // reservation in microtasks before the next Send can recover it.
      await new Promise<void>((resolveTick) => setImmediate(resolveTick))
      expect(failedRunId).toBe(failedRun.id)

      const drafts1 = f.db.conversationRepository.readPage({
        scope: 'drafts',
        sessionId: f.sessionId,
      })
      if (drafts1.scope !== 'drafts') throw new Error('Expected drafts page')
      const infoSend = await f.flow.send({
        sessionId: f.sessionId,
        clientMessageId: randomUUID(),
        content: 'Recover after failed turn',
        expectedCommentsRevision: drafts1.commentsRevision,
        commentIds: [],
      })
      expect(infoSend.ok ? 'ok' : infoSend.error).toBe('ok')
      await nextRunFinalized.promise
      await vi.waitFor(() => expect(f.flow.diagnostics().activeExecutions).toBe(0))
    } finally {
      vi.restoreAllMocks()
      await f.dispose()
    }
  })

  it('pauses compound Stop after an unknown target ending and failed permit revocation', async () => {
    // R7-B1-2 & R7-B2-2: Stop-and-Send targeting background run whose Stop ends `unknown` while
    //    `revokeQueuedDispatchAfterStop` throws once MUST NOT auto-dispatch the queued input on a
    //    subsequent reconcile — it verifies actual Stop target settlement and pauses cleanly.
    {
      const f = await createFixture('codex', false, 'directory')
      try {
        fakeNative.retainNext = true
        expect((await f.send('Background run for revocation-failure check')).ok).toBe(true)
        await vi.waitFor(() => expect(f.flow.diagnostics().activeExecutions).toBe(0))
        const actorsAfterBg = fakeNative.actors
        const bgRun = f.db.conversationRepository.latestAgentRun(
          f.sessionId,
          'codex',
          undefined,
          LEAD_ROLE_ID,
        )!
        const queuedId = randomUUID()
        const drafts2 = f.db.conversationRepository.readPage({
          scope: 'drafts',
          sessionId: f.sessionId,
        })
        if (drafts2.scope !== 'drafts') throw new Error('Expected drafts page')
        expect(
          (
            await f.flow.send({
              sessionId: f.sessionId,
              clientMessageId: queuedId,
              content: 'Do not auto-send on unknown stop',
              expectedCommentsRevision: drafts2.commentsRevision,
              commentIds: [],
            })
          ).ok,
        ).toBe(true)
        fakeNative.stopResult = 'unconfirmed'
        vi.spyOn(
          f.db.conversationRepository,
          'revokeQueuedDispatchAfterStop',
        ).mockImplementationOnce(() => {
          throw new Error('Injected transient revocation failure')
        })
        const qBeforeStop = f.db.conversationRepository.queueState(f.sessionId)
        const stopRes = f.flow.stop({
          sessionId: f.sessionId,
          background: {
            runId: bgRun.id,
            executorId: bgRun.executorId!,
            nativeSessionId: bgRun.nativeSessionId!,
            bindingGeneration: bgRun.bindingGeneration ?? 1,
          },
          dispatchQueuedInput: {
            operationId: randomUUID(),
            inputId: queuedId,
            expectedRevision: qBeforeStop.revision,
          },
        })
        expect(stopRes.ok).toBe(true)
        const bgInput = fakeNative.inputs.get(bgRun.id)
        fakeNative.background.delete(bgRun.id)
        bgInput?.host?.effects?.reportNativeEffects?.({
          runId: bgRun.id,
          generation: bgInput.nativeGeneration!,
          state: 'unknown',
          reason: 'stop_unconfirmed',
        })
        await vi.waitFor(() =>
          expect(f.db.conversationRepository.findRun(bgRun.id)?.nativeEffectsState).toBe('unknown'),
        )
        await new Promise((r) => setTimeout(r, 60))
        // Must NOT have dispatched a second actor despite the failed initial revocation!
        expect(fakeNative.actors).toBe(actorsAfterBg)
        const qAfter = f.db.conversationRepository.queueState(f.sessionId)
        expect(qAfter.input?.id).toBe(queuedId)
        expect(qAfter.input?.state).toBe('paused')
      } finally {
        vi.restoreAllMocks()
        await f.dispose()
      }
    }
  })

  it('checks three adapters once each and contains presence subscriber failure', async () => {
    // 1. R8-B1-2 & R8-B1-4: 3 adapters (codex, claude, agy) returning no_evidence run once each
    //    without chaining an infinite loop, and throwing subscribeNativePresence causes 0 unhandled rejections.
    {
      const f = await createFixture('codex', true, 'directory')
      const unhandled: unknown[] = []
      const onUnhandled = (reason: unknown) => unhandled.push(reason)
      process.on('unhandledRejection', onUnhandled)
      const probedAgents: string[] = []
      fakeNative.statusCheck = async (input) => {
        probedAgents.push(input.agentId)
        return {
          kind: 'no_evidence',
          reason: 'No evidence.',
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
      const unsubPresence = f.flow.subscribeNativePresence(() => {
        throw new Error('Injected presence listener throw')
      })
      try {
        // Seed 3 restarted roles across codex, claude, and agy.
        const session = f.db.sessionRepository.find(f.sessionId)!
        const agyRoleId = randomUUID()
        const roles = [
          ...session.settings.roles,
          {
            ...session.settings.roles[0]!,
            id: randomUUID(),
            slug: 'claudewriter',
            displayName: 'Claude Writer',
            agentId: 'claude' as const,
            isBuiltin: false,
            capability: 'write' as const,
            position: session.settings.roles.length + 1,
          },
          {
            id: agyRoleId,
            slug: 'agycheck',
            displayName: 'AGY Check',
            specialty: 'Check AGY recovery',
            instructions: 'Check recovery',
            position: session.settings.roles.length + 2,
            agentId: 'agy' as const,
            model: null,
            effort: null,
            capability: 'write' as const,
            isBuiltin: false,
            definitionRevision: 1,
          },
        ]
        f.db.sessionRepository.saveSettings(f.sessionId, {
          lead: session.settings.lead,
          roles,
        })
        const claudeRole = roles.find((r) => r.slug === 'claudewriter')!
        const targets: Array<{ agentId: RuntimeAgentId; roleId: string; sid: string }> = [
          { agentId: 'codex', roleId: LEAD_ROLE_ID, sid: 'sid-codex-r8' },
          { agentId: 'claude', roleId: claudeRole.id, sid: 'sid-claude-r8' },
          { agentId: 'agy', roleId: agyRoleId, sid: 'sid-agy-r8' },
        ]
        for (const t of targets) {
          const drafts = f.db.conversationRepository.readPage({
            scope: 'drafts',
            sessionId: f.sessionId,
          })
          const started = f.db.conversationRepository.beginRun({
            sessionId: f.sessionId,
            clientMessageId: randomUUID(),
            content: `Restarted ${t.agentId}`,
            expectedCommentsRevision: drafts.scope === 'drafts' ? drafts.commentsRevision : 0,
            commentIds: [],
            agentId: t.agentId,
            roleId: t.roleId,
            roleCapability: 'write',
            rolePersistence: 'persistent',
            turnWriteAccess: 'write',
            settingsRevision: f.db.sessionRepository.find(f.sessionId)!.settingsRevision,
            model: null,
            effort: null,
          })
          f.db.conversationRepository.applyEvent(f.sessionId, started.run.id, {
            type: 'session.started',
            agentId: t.agentId,
            nativeSessionId: t.sid,
          })
          f.db.conversationRepository.recordDispatch(
            started.run.id,
            'accepted',
            t.sid,
            randomUUID(),
          )
          f.db.conversationRepository.recordNativeEffects(started.run.id, 'pending')
          f.db.conversationRepository.recoverInterruptedRuns()
        }

        f.flow.setInterests([f.sessionId])
        await f.flow.load({ scope: 'messages', sessionId: f.sessionId })
        await vi.waitFor(() => expect(probedAgents).toHaveLength(3), { timeout: 3_000 })
        // Give any accidental re-entry loop a window to fire — must remain exactly 3!
        await new Promise((r) => setTimeout(r, 150))
        expect(probedAgents.toSorted()).toEqual(['agy', 'claude', 'codex'])
        expect(unhandled).toEqual([])
      } finally {
        unsubPresence()
        process.off('unhandledRejection', onUnhandled)
        await f.dispose()
      }
    }
  })

  it('pauses a manually resumed queue after one unavailable dispatch while the queue stays disabled', async () => {
    // R8-B2-1: manualResumePermit with queueEnabled=false and RUNTIME_UNAVAILABLE pauses cleanly
    //    after one attempt without leaving the item queued or re-enabling the queue.
    {
      const f = await createFixture('codex')
      try {
        const rev0 = f.db.conversationRepository.queueState(f.sessionId).revision
        f.db.conversationRepository.setConversationQueueEnabled({
          operationId: randomUUID(),
          sessionId: f.sessionId,
          enabled: false,
          expectedRevision: rev0,
        })
        fakeNative.retainNext = true
        expect((await f.send('Background work for R8-B2-1')).ok).toBe(true)
        await vi.waitFor(() => expect(f.flow.diagnostics().activeExecutions).toBe(0))
        const bgRun = f.db.conversationRepository.latestAgentRun(
          f.sessionId,
          'codex',
          undefined,
          LEAD_ROLE_ID,
        )!
        const queuedId = randomUUID()
        const drafts = f.db.conversationRepository.readPage({
          scope: 'drafts',
          sessionId: f.sessionId,
        })
        if (drafts.scope !== 'drafts') throw new Error('Expected drafts page')
        expect(
          (
            await f.flow.send({
              sessionId: f.sessionId,
              clientMessageId: queuedId,
              content: 'Manual resume when runtime unavailable',
              expectedCommentsRevision: drafts.commentsRevision,
              commentIds: [],
            })
          ).ok,
        ).toBe(true)
        // Pause item while background settles naturally.
        const qBeforePause = f.db.conversationRepository.queueState(f.sessionId)
        f.db.conversationRepository.pauseConversationQueue(
          f.sessionId,
          'Paused before manual resume test',
        )
        f.settleBackground(bgRun.id)
        await vi.waitFor(() =>
          expect(f.db.conversationRepository.findRun(bgRun.id)?.nativeEffectsState).toBe('settled'),
        )
        // Make RuntimePreparation report RUNTIME_UNAVAILABLE on resume dispatch.
        vi.spyOn(f.preparation, 'inspectReadiness').mockResolvedValueOnce({
          ok: true,
          value: {
            firstUse: false,
            agents: [
              {
                agentId: 'codex',
                state: 'missing',
                checkedAt: new Date().toISOString(),
              },
              {
                agentId: 'claude',
                state: 'ready',
                executablePath: '/fake/claude',
                checkedAt: new Date().toISOString(),
              },
            ],
          },
        })
        const resumeRes = f.flow.resumeConversationQueue({
          sessionId: f.sessionId,
          inputId: queuedId,
          expectedRevision: f.db.conversationRepository.queueState(f.sessionId).revision,
          operationId: randomUUID(),
        })
        expect(resumeRes.ok).toBe(true)
        await vi.waitFor(() =>
          expect(f.db.conversationRepository.queueState(f.sessionId).input?.state).toBe('paused'),
        )
        expect(f.db.conversationRepository.queueState(f.sessionId).enabled).toBe(false)
        expect(qBeforePause.input?.id).toBe(queuedId)
      } finally {
        vi.restoreAllMocks()
        await f.dispose()
      }
    }
  })

  it('decouples Side Chat send from live background tasks with full permissionMode and surfaces honest queued hint otherwise', async () => {
    const f = await createFixture('claude')
    try {
      // Elevate parent session to permissionMode: 'full', then create a Side Chat that inherits it.
      const parent = f.db.sessionRepository.find(f.sessionId)!
      f.db.sessionRepository.savePermission({
        sessionId: f.sessionId,
        agentId: 'claude',
        mode: 'full',
        expectedRevision: parent.settingsRevision,
        confirmedFullAccess: true,
      })
      const created = await f.flow.createSideChat({
        operationId: randomUUID(),
        parentSessionId: f.sessionId,
        origin: 'btw',
      })
      if (!created.ok) throw new Error('Expected side chat creation')
      const sideChatId = created.value.sideChat.id

      // 1. When adapter does NOT support direct send during live background, issue projects honest queued hint.
      fakeNative.retainNext = true
      const bgSend = await f.flow.send({
        sessionId: sideChatId,
        clientMessageId: randomUUID(),
        content: 'Start side-chat background job',
        expectedCommentsRevision: 0,
        commentIds: [],
      })
      expect(bgSend.ok).toBe(true)
      await vi.waitFor(() => expect(f.flow.diagnostics().activeExecutions).toBe(0))
      const queuedPage = await f.flow.load({ scope: 'messages', sessionId: sideChatId })
      if (!queuedPage.ok || queuedPage.value.scope !== 'messages') {
        throw new Error('Expected side chat messages page')
      }
      const queuedBgIssue = queuedPage.value.header.sessionIssues?.agents.find(
        (issue) => issue.phase === 'background_working',
      )
      expect(queuedBgIssue?.reasonKey).toBe('conversation.background.strip_hint_queued')

      // 2. When adapter supports live background turns matching permissionMode='full', Side Chat must NOT
      // force 'ask' (which previously broke signature matching) and must dispatch immediately!
      const seenPermissionModes: Array<string | undefined> = []
      fakeNative.canAcceptLiveBackground = (input) => {
        seenPermissionModes.push(input.permissionMode)
        return input.permissionMode === 'full'
      }
      const directPage = await f.flow.load({ scope: 'messages', sessionId: sideChatId })
      if (!directPage.ok || directPage.value.scope !== 'messages') {
        throw new Error('Expected side chat messages page')
      }
      const directBgIssue = directPage.value.header.sessionIssues?.agents.find(
        (issue) => issue.phase === 'background_working',
      )
      expect(directBgIssue?.reasonKey).toBeUndefined()
      expect(seenPermissionModes).toContain('full')

      const followUp = await f.flow.send({
        sessionId: sideChatId,
        clientMessageId: randomUUID(),
        content: 'Follow up while background runs',
        expectedCommentsRevision: directPage.value.header.commentsRevision,
        commentIds: [],
      })
      expect(followUp.ok ? 'ok' : followUp.error).toBe('ok')
      await vi.waitFor(() => expect(fakeNative.actors).toBe(2))
      await vi.waitFor(() => expect(f.flow.diagnostics().activeExecutions).toBe(0))
    } finally {
      await f.dispose()
    }
  })

  it('keeps observation.sequence contiguous and avoids infinite re-probe loop when Silent Check returns ended without recoverable output', async () => {
    const f = await createFixture('claude')
    try {
      // Seed a persistent Lead run: completed, ended, nativeEffectsState='unknown', NO complete assistant response.
      const started = f.db.conversationRepository.beginRun({
        sessionId: f.sessionId,
        clientMessageId: randomUUID(),
        content: 'Run completed without sealed text',
        expectedCommentsRevision: 0,
        commentIds: [],
        agentId: 'claude',
        settingsRevision: 1,
        model: null,
        effort: null,
      })
      f.db.conversationRepository.applyEvent(f.sessionId, started.run.id, {
        type: 'session.started',
        agentId: 'claude',
        nativeSessionId: 'claude-sid-no-output',
      })
      f.db.conversationRepository.applyEvent(f.sessionId, started.run.id, {
        type: 'turn.started',
        agentId: 'claude',
        turnId: 'turn-no-output',
      })
      f.db.conversationRepository.applyEvent(f.sessionId, started.run.id, {
        type: 'turn.completed',
        agentId: 'claude',
        turnId: 'turn-no-output',
        outcome: 'completed',
      })
      f.db.conversationRepository.recordNativeEffects(started.run.id, 'unknown')

      let inspectCount = 0
      fakeNative.statusCheck = async (input) => {
        inspectCount += 1
        return {
          kind: 'ended',
          outcome: 'completed',
          source: 'stored_terminal',
          identity: {
            sessionId: input.sessionId,
            agentId: input.agentId,
            requestId: input.requestId,
            ...(input.runId ? { runId: input.runId } : {}),
            nativeSessionId: input.nativeSessionId,
            ...(input.nativeTurnId ? { nativeTurnId: input.nativeTurnId } : {}),
            bindingGeneration: input.bindingGeneration,
          },
        }
      }

      const patches: Array<{ sequence: number; forkBlocked?: boolean | undefined }> = []
      const unsubscribe = f.flow.subscribe((patch) => {
        if (patch.sessionId === f.sessionId) {
          patches.push({ sequence: patch.observation.sequence, forkBlocked: patch.forkBlocked })
        }
      })
      try {
        f.flow.setInterests([f.sessionId])
        const page = await f.flow.load({ scope: 'messages', sessionId: f.sessionId })
        if (!page.ok || page.value.scope !== 'messages') {
          throw new Error('Expected messages page')
        }
        const initialSeq = page.value.observation.sequence

        await vi.waitFor(() => {
          expect(inspectCount).toBe(1)
          expect(patches.at(-1)?.forkBlocked).toBe(false)
        })
        // Allow post-cleanup microtasks to flush
        await new Promise((r) => setTimeout(r, 40))

        // Must run exactly once (no sequence gap -> no resync loop) and deliver strictly contiguous sequences
        expect(inspectCount).toBe(1)
        expect(patches.length).toBeGreaterThan(0)
        let expectedSeq = initialSeq + 1
        for (const entry of patches) {
          expect(entry.sequence).toBe(expectedSeq)
          expectedSeq += 1
        }
        // Final post-cleanup metadataPatch unlocks forkBlocked
        expect(patches.at(-1)?.forkBlocked).toBe(false)
      } finally {
        unsubscribe()
      }
    } finally {
      await f.dispose()
    }
  })
})
