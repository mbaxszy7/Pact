import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { AgentNativeProbeInput, AgentRunInput } from '@pact/agent-runtime'
import type { NativeProbeResult, NormalizedAgentEvent, RuntimeAgentId } from '@pact/contracts'

import {
  classifyCollaborationNotice,
  decodeDelegationResumeFailure,
  defaultBuiltInAdvisorRole,
  deriveCollaborationDecision,
  LEAD_ROLE_ID,
  sessionIssuesSchema,
} from '@pact/contracts'
import { enCatalog, zhHansCatalog } from '@pact/i18n'
import {
  isRetiredAgentRecoverySettled,
  PactDatabase,
  projectSessionIssues,
} from '@pact/persistence'

import { ProjectFileReader } from '../project-file/project-file-reader.js'
import { RuntimePreparation } from '../runtime-preparation/runtime-preparation.js'
import { runDirectoryWorker } from '../workspace-changes/directory-worker.test-support.js'
import { AgentExecutionError, NativeThreadArchivedError } from './agent-execution-error.js'
import { Conversation } from './conversation.js'
import { setBoundedMapEntry } from './coordinators/read-only-dirty-check.js'

const fakeAdapterState = vi.hoisted(() => ({
  calls: [] as AgentRunInput[],
  nextError: undefined as Error | undefined,
  nextRejectBeforeDispatch: false,
  statusCheck: undefined as
    | ((input: AgentNativeProbeInput, signal: AbortSignal) => Promise<NativeProbeResult>)
    | undefined,
}))

async function* scriptedRun(
  agentId: RuntimeAgentId,
  executorId: string,
  input: AgentRunInput,
): AsyncIterable<NormalizedAgentEvent> {
  fakeAdapterState.calls.push(input)
  input.host?.lifecycle?.recordExecutor?.(executorId)
  if (fakeAdapterState.nextError) {
    const err = fakeAdapterState.nextError
    fakeAdapterState.nextError = undefined
    if (fakeAdapterState.nextRejectBeforeDispatch) {
      fakeAdapterState.nextRejectBeforeDispatch = false
      input.host?.lifecycle?.recordDispatch?.(
        'rejected',
        input.nativeSessionId ?? undefined,
        executorId,
      )
    }
    throw err
  }
  const nativeSessionId = input.nativeSessionId ?? `native:${agentId}:${randomUUID()}`
  input.host?.lifecycle?.recordDispatch?.('possibly_sent', nativeSessionId, executorId)
  yield { type: 'session.started', agentId, nativeSessionId }
  input.host?.lifecycle?.recordDispatch?.('accepted', nativeSessionId, executorId)
  yield { type: 'turn.started', agentId, turnId: `turn:${input.runId}` }
  yield {
    type: 'text.completed',
    agentId,
    turnId: `turn:${input.runId}`,
    outputId: 'answer',
    text: `Reply ${fakeAdapterState.calls.length}`,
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
      return scriptedRun(agentId, this.executorId, input)
    }
    beginNativeStatusCheck(input: AgentNativeProbeInput, signal: AbortSignal) {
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
  fakeAdapterState.calls = []
  fakeAdapterState.nextError = undefined
  fakeAdapterState.nextRejectBeforeDispatch = false
  fakeAdapterState.statusCheck = undefined
  for (const dir of cleanupDirs.splice(0)) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Remove temporary fixture directories cleanly.
    await rm(dir, { recursive: true, force: true })
  }
})

async function createModule2Fixture(leadAgentId: RuntimeAgentId = 'codex') {
  const dir = await mkdtemp(join(tmpdir(), 'pact-sh-m2-'))
  cleanupDirs.push(dir)
  const db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
  const projectId = randomUUID()
  const sessionId = randomUUID()
  const now = '2026-12-12T00:00:00.000Z'
  db.projectCatalogRepository.add({
    id: projectId,
    name: 'Self-healing Module 2',
    directoryPath: dir,
    kind: 'directory',
    createdAt: now,
  })
  const secondaryAgentId: RuntimeAgentId = leadAgentId === 'codex' ? 'claude' : 'codex'
  db.sessionRepository.create(
    { id: sessionId, projectId, title: 'Module 2 Session', createdAt: now },
    {
      lead: { agentId: leadAgentId, model: null, effort: null },
      roles: [defaultBuiltInAdvisorRole(secondaryAgentId)],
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
  const send = async (content: string) => {
    const rev = db.conversationRepository.read(sessionId).commentsRevision
    return flow.send({
      sessionId,
      clientMessageId: randomUUID(),
      content,
      expectedCommentsRevision: rev,
      commentIds: [],
    })
  }
  const waitIdle = async () => {
    await vi.waitFor(() => expect(flow.diagnostics().activeExecutions).toBe(0), { timeout: 10_000 })
  }
  return {
    db,
    repo: db.conversationRepository,
    flow,
    sessionId,
    send,
    waitIdle,
    dispose: async () => {
      await flow.dispose()
      db.close()
    },
  }
}

describe('Module 2: Auto context-carryover, returned-input decoupling, and localized issue projection', () => {
  it('CAS-invalidates missing native context, returns unsent draft, and atomically inserts context_carryover divider in both live patch and readPage on next Send', async () => {
    const f = await createModule2Fixture('codex')
    const publishedPatches: Array<Parameters<Parameters<Conversation['subscribe']>[0]>[0]> = []
    const unsubscribe = f.flow.subscribe((patch) => {
      publishedPatches.push(patch)
    })
    try {
      // 1. Establish initial ready binding (generation 1).
      expect((await f.send('Establish original context')).ok).toBe(true)
      await f.waitIdle()
      const initialCtx = f.repo.nativeContext(f.sessionId, 'codex', LEAD_ROLE_ID)!
      expect(initialCtx.nativeSessionId).toBeTruthy()
      expect(initialCtx.bindingGeneration).toBe(1)

      // 2. Provably-missing resume failure before dispatch -> CAS invalidate + return unsent input.
      fakeAdapterState.nextError = new AgentExecutionError(
        'context_resume_failed',
        'Native thread file no longer exists locally.',
        false,
      )
      fakeAdapterState.nextRejectBeforeDispatch = true
      expect((await f.send('Resume lost native thread')).ok).toBe(true)
      await f.waitIdle()

      const missingCtx = f.repo.nativeContext(f.sessionId, 'codex', LEAD_ROLE_ID)!
      expect(missingCtx).toMatchObject({
        state: 'missing',
        continuationState: 'ready',
        bindingGeneration: 2,
        recoveryFailureKind: 'context_resume_failed',
      })
      expect(missingCtx.nativeSessionId).toBeUndefined()

      // Stale-generation CAS must be a no-op and never overwrite generation 2.
      f.repo.invalidateMissingNativeContext({
        sessionId: f.sessionId,
        agentId: 'codex',
        roleId: LEAD_ROLE_ID,
        expectedGeneration: 1,
        expectedNativeSessionId: initialCtx.nativeSessionId!,
        reason: 'Stale late check',
      })
      expect(f.repo.nativeContext(f.sessionId, 'codex', LEAD_ROLE_ID)?.bindingGeneration).toBe(2)

      // Pending Tab 3 Step 1 notice & returned draft are projected while Composer stays open.
      const beforePage = await f.flow.load({ scope: 'messages', sessionId: f.sessionId })
      if (!beforePage.ok || beforePage.value.scope !== 'messages') {
        throw new Error('Expected messages page')
      }
      expect(beforePage.value.header.sessionIssues?.inputGate).toBe('open')
      expect(beforePage.value.header.sessionIssues?.agents).toEqual([
        expect.objectContaining({
          agentId: 'codex',
          phase: 'notice',
          noticeTone: 'neutral',
          action: 'none',
          titleKey: 'conversation.notice.context_carryover_pending',
        }),
      ])
      expect(beforePage.value.header.rebuildInputRecovery).toMatchObject({
        state: 'pending',
        agentId: 'codex',
        bindingGeneration: 2,
      })

      // 3. Explicit new Send automatically carries prior context, inserts hairline carryover divider
      // atomically into BOTH live patch.messages and persisted readPage, and clears the notice!
      publishedPatches.length = 0
      expect((await f.send('Continue with automatic carryover')).ok).toBe(true)
      await f.waitIdle()

      const liveDivider = publishedPatches
        .flatMap((patch) => patch.messages ?? [])
        .find((entry) => entry.message?.systemKind === 'context_carryover')
      expect(liveDivider).toBeDefined()
      expect(liveDivider?.message?.role).toBe('system')

      const afterPage = await f.flow.load({ scope: 'messages', sessionId: f.sessionId })
      if (!afterPage.ok || afterPage.value.scope !== 'messages') {
        throw new Error('Expected messages page after carryover')
      }
      const persistedDividers = afterPage.value.messages.filter(
        (entry) => entry.message.systemKind === 'context_carryover',
      )
      expect(persistedDividers).toHaveLength(1)
      expect(afterPage.value.header.sessionIssues?.agents ?? []).toHaveLength(0)

      // The carryover adapter call started a fresh native thread with prior handoff context.
      const carryoverCall = fakeAdapterState.calls.at(-1)!
      expect(carryoverCall.nativeSessionId).toBeUndefined()
      expect(carryoverCall.promptEnvelope.handoffContext).toBeTruthy()
      const healedCtx = f.repo.nativeContext(f.sessionId, 'codex', LEAD_ROLE_ID)!
      expect(healedCtx.state).toBe('active')
      expect(healedCtx.nativeSessionId).toBeTruthy()
      expect(healedCtx.nativeSessionId).not.toBe(initialCtx.nativeSessionId)
    } finally {
      unsubscribe()
      await f.dispose()
    }
  })

  it('auto-heals pre-upgrade legacy missing + recovery_required + rebuild rows on explicit Send without deadlocking', async () => {
    const f = await createModule2Fixture('codex')
    try {
      expect((await f.send('Initial pre-upgrade turn')).ok).toBe(true)
      await f.waitIdle()
      const oldNativeId = f.repo.nativeContext(f.sessionId, 'codex', LEAD_ROLE_ID)!.nativeSessionId!

      // Simulate pre-upgrade SQLite state left by markNativeContextsMissing (state='missing', recoveryAction='rebuild').
      f.repo.markNativeContextsMissing(f.sessionId, ['codex'])
      const loaded = await f.flow.load({ scope: 'messages', sessionId: f.sessionId })
      if (!loaded.ok || loaded.value.scope !== 'messages') throw new Error('Expected messages page')
      expect(loaded.value.header.sessionIssues?.inputGate).toBe('open')
      expect(loaded.value.header.sessionIssues?.agents[0]).toMatchObject({
        phase: 'notice',
        titleKey: 'conversation.notice.context_carryover_pending',
      })

      // Explicit Send must NOT deadlock with NATIVE_CONTEXT_RECOVERY_REQUIRED.
      const healed = await f.send('Heal upgraded session')
      expect(healed.ok).toBe(true)
      await f.waitIdle()

      const after = f.repo.nativeContext(f.sessionId, 'codex', LEAD_ROLE_ID)!
      expect(after.state).toBe('active')
      expect(after.continuationState).toBe('ready')
      expect(after.nativeSessionId).toBeTruthy()
      expect(after.nativeSessionId).not.toBe(oldNativeId)
      // Carbon Finding #2 guard: pre-upgrade missing binding with stale nativeSessionId MUST preserve full prior history.
      const healedCall = fakeAdapterState.calls.at(-1)!
      expect(healedCall.nativeSessionId).toBeUndefined()
      const carriedText = JSON.stringify(healedCall.promptEnvelope.handoffContext ?? [])
      expect(carriedText).toContain('Initial pre-upgrade turn')
      expect(carriedText).toContain('Reply 1')
      const afterPage = await f.flow.load({ scope: 'messages', sessionId: f.sessionId })
      if (!afterPage.ok || afterPage.value.scope !== 'messages') throw new Error('Expected page')
      expect(
        afterPage.value.messages.some((entry) => entry.message.systemKind === 'context_carryover'),
      ).toBe(true)
    } finally {
      await f.dispose()
    }
  })

  it('returns unsent input without bumping bindingGeneration and resolves via decoupled resolveReturnedInput (claim & discard)', async () => {
    const f = await createModule2Fixture('claude')
    try {
      expect((await f.send('Establish Claude context')).ok).toBe(true)
      await f.waitIdle()
      const genBefore = f.repo.nativeContext(f.sessionId, 'claude', LEAD_ROLE_ID)!.bindingGeneration

      // Pre-dispatch authentication_required failure returns the unsent draft without bumping generation.
      fakeAdapterState.nextError = new AgentExecutionError(
        'authentication_required',
        'Session token expired.',
        false,
      )
      fakeAdapterState.nextRejectBeforeDispatch = true
      expect((await f.send('Unsent auth prompt')).ok).toBe(true)
      await f.waitIdle()

      const ctxAfterAuth = f.repo.nativeContext(f.sessionId, 'claude', LEAD_ROLE_ID)!
      expect(ctxAfterAuth.bindingGeneration).toBe(genBefore)
      expect(ctxAfterAuth.continuationState).toBe('ready')

      const page = await f.flow.load({ scope: 'messages', sessionId: f.sessionId })
      if (!page.ok || page.value.scope !== 'messages') throw new Error('Expected messages page')
      expect(page.value.header.sessionIssues?.agents).toEqual([
        expect.objectContaining({
          agentId: 'claude',
          phase: 'notice',
          noticeTone: 'warn',
          action: 'open_setup',
          titleKey: 'conversation.notice.auth_expired',
        }),
      ])
      const recovery = page.value.header.rebuildInputRecovery!
      expect(recovery).toMatchObject({
        state: 'pending',
        bindingGeneration: genBefore,
      })

      // Claim via decoupled resolveReturnedInput RPC (no Rebuild involved).
      const claimed = f.flow.resolveReturnedInput({
        sessionId: f.sessionId,
        operationId: recovery.operationId,
        action: 'claim',
        expectedGeneration: recovery.bindingGeneration,
        expectedCommentsRevision: page.value.header.commentsRevision,
      })
      expect(claimed.ok).toBe(true)
      if (!claimed.ok) throw new Error('Expected claim ok')
      expect(claimed.value.rebuildInputRecovery?.state).toBe('installed')

      // Sending clears the installed returned input; a second pre-dispatch failure produces a fresh pending recovery we can discard.
      expect((await f.send('Recover after auth')).ok).toBe(true)
      await f.waitIdle()
      fakeAdapterState.nextError = new AgentExecutionError(
        'quota_or_rate_limit',
        'Rate limit reached.',
        false,
      )
      fakeAdapterState.nextRejectBeforeDispatch = true
      expect((await f.send('Discardable unsent prompt')).ok).toBe(true)
      await f.waitIdle()
      const page2 = await f.flow.load({ scope: 'messages', sessionId: f.sessionId })
      if (!page2.ok || page2.value.scope !== 'messages') throw new Error('Expected second page')
      const recovery2 = page2.value.header.rebuildInputRecovery!
      expect(recovery2.state).toBe('pending')

      // Discard pending recovery via decoupled resolveReturnedInput RPC.
      const discarded = f.flow.resolveReturnedInput({
        sessionId: f.sessionId,
        operationId: recovery2.operationId,
        action: 'discard',
      })
      expect(discarded.ok).toBe(true)
      if (!discarded.ok) throw new Error('Expected discard ok')
      expect(discarded.value.rebuildInputRecovery).toBeNull()
    } finally {
      await f.dispose()
    }
  })

  it('removes unknown queue entries via decoupled delivery.canRemove without rebuildId', async () => {
    const f = await createModule2Fixture('codex')
    try {
      expect((await f.send('Seed conversation')).ok).toBe(true)
      await f.waitIdle()
      const ctx = f.repo.nativeContext(f.sessionId, 'codex', LEAD_ROLE_ID)!
      const rev0 = f.repo.read(f.sessionId).commentsRevision
      const active = f.repo.beginRun({
        sessionId: f.sessionId,
        clientMessageId: randomUUID(),
        content: 'Active run receiving steer',
        expectedCommentsRevision: rev0,
        commentIds: [],
        agentId: 'codex',
        settingsRevision: 1,
        model: null,
        effort: null,
      })
      const execId = randomUUID()
      f.repo.recordDispatch(active.run.id, 'accepted', ctx.nativeSessionId, execId)
      f.repo.applyEvent(f.sessionId, active.run.id, {
        agentId: 'codex',
        type: 'session.started',
        nativeSessionId: ctx.nativeSessionId!,
      })
      f.repo.applyEvent(f.sessionId, active.run.id, {
        agentId: 'codex',
        type: 'turn.started',
        turnId: 'turn-steer-target',
      })

      // Queue an entry using a properly sealed temporary body and steer it into an unknown delivery state.
      const rev = f.repo.read(f.sessionId).commentsRevision
      const ownerKey = 'module2-queue-owner'
      const clientMessageId = randomUUID()
      const startedBody = f.repo.writeConversationInput(
        { type: 'begin', sessionId: f.sessionId, clientMessageId },
        ownerKey,
      )
      f.repo.writeConversationInput(
        {
          type: 'append',
          sessionId: f.sessionId,
          inputId: startedBody.inputId,
          offset: 0,
          text: 'Unknown queued item',
        },
        ownerKey,
      )
      f.repo.writeConversationInput(
        { type: 'seal', sessionId: f.sessionId, inputId: startedBody.inputId },
        ownerKey,
      )
      f.repo.receiveQueuedInput(
        {
          sessionId: f.sessionId,
          clientMessageId,
          content: 'Unknown queued item',
          expectedCommentsRevision: rev,
          commentIds: [],
        },
        startedBody.inputId,
        'codex',
        ownerKey,
        active.run.id,
        true,
        { allowBackgroundWait: true },
      )
      const initialQueue = f.repo.queueState(f.sessionId)
      const queued = initialQueue.input!
      const steerOpId = randomUUID()
      f.repo.prepareQueuedSteer(
        {
          sessionId: f.sessionId,
          operationId: steerOpId,
          inputId: queued.id,
          expectedRevision: initialQueue.revision,
        },
        {
          runId: active.run.id,
          nativeTurnId: 'turn-steer-target',
          bindingGeneration: ctx.bindingGeneration ?? 1,
          executorId: execId,
        },
      )
      f.repo.markQueuedSteerPossiblySent(steerOpId)
      f.repo.markQueuedSteerUnknown(steerOpId, 'Delivery status could not be confirmed.')
      f.repo.failRun(active.run.id, 'transient_transport', 'Disconnected during steer.', true)

      const state = f.repo.queueState(f.sessionId)
      expect(state.input?.state).toBe('unknown')
      expect(state.input?.delivery?.canRemove).toBe(true)

      const removed = f.flow.removeQueuedConversationMessage({
        sessionId: f.sessionId,
        operationId: randomUUID(),
        inputId: queued.id,
        expectedRevision: state.revision,
      })
      expect(removed.ok).toBe(true)
      expect(f.repo.queueState(f.sessionId).input).toBeNull()
    } finally {
      await f.dispose()
    }
  })

  it('projects Tab 1-4 localized sessionIssues keys with inputGate open (never read_only for recovery)', () => {
    const sid = randomUUID()
    const baseContext = {
      agentId: 'claude' as const,
      roleId: LEAD_ROLE_ID,
      bindingGeneration: 1,
      nativeSessionId: 'native-1',
      state: 'active' as const,
      continuationState: 'ready' as const,
      recoveryFailureKind: undefined,
      recoveryAction: undefined,
      recoveryReason: undefined,
      recoveryFailureMessage: undefined,
    }
    const baseRun = {
      id: randomUUID(),
      agentId: 'claude' as const,
      roleId: LEAD_ROLE_ID,
      status: 'interrupted' as const,
      dispatchPhase: 'ended' as const,
      nativeOutcome: 'interrupted' as const,
      nativeEffectsState: 'settled' as const,
      nativeEffectsReason: undefined,
      bindingGeneration: 1,
      failureKind: undefined,
      failureMessage: undefined,
    }

    // Tab 1: network drop -> neutral notice, open input gate.
    const tab1 = projectSessionIssues(
      sid,
      [{ ...baseContext, continuationState: 'recovery_required' }],
      [
        {
          ...baseRun,
          dispatchPhase: 'possibly_sent',
          nativeOutcome: undefined,
          nativeEffectsState: 'unknown',
          failureKind: 'transient_transport',
        },
      ],
    )
    expect(tab1.inputGate).toBe('open')
    expect(tab1.agents[0]).toMatchObject({
      phase: 'notice',
      noticeTone: 'neutral',
      action: 'none',
      titleKey: 'conversation.notice.interrupted_unconfirmed',
    })

    // Tab 2: auth expired -> warn notice + open_setup CTA, open input gate.
    const tab2Auth = projectSessionIssues(
      sid,
      [{ ...baseContext, recoveryFailureKind: 'authentication_required' }],
      [
        {
          ...baseRun,
          status: 'failed',
          dispatchPhase: 'rejected',
          failureKind: 'authentication_required',
        },
      ],
    )
    expect(tab2Auth.inputGate).toBe('open')
    expect(tab2Auth.agents[0]).toMatchObject({
      phase: 'notice',
      noticeTone: 'warn',
      action: 'open_setup',
      titleKey: 'conversation.notice.auth_expired',
    })

    // Tab 2: session occupied -> warn notice, no CTA, open input gate.
    const tab2Occ = projectSessionIssues(
      sid,
      [{ ...baseContext, recoveryFailureKind: 'native_session_occupied' }],
      [
        {
          ...baseRun,
          status: 'failed',
          dispatchPhase: 'rejected',
          failureKind: 'native_session_occupied',
        },
      ],
    )
    expect(tab2Occ.inputGate).toBe('open')
    expect(tab2Occ.agents[0]).toMatchObject({
      phase: 'notice',
      noticeTone: 'warn',
      action: 'none',
      titleKey: 'conversation.notice.session_occupied',
    })

    // Resolved stopped task -> localized task_stopped keys, open input gate.
    const stopped = projectSessionIssues(sid, [baseContext], [baseRun])
    expect(stopped.inputGate).toBe('open')
    expect(stopped.agents[0]).toMatchObject({
      phase: 'resolved',
      titleKey: 'conversation.issue.task_stopped.title',
      reasonKey: 'conversation.issue.task_stopped.reason',
    })
  })

  it('Carbon Finding #1: returns and claims unsent draft on brand-new unbound first turn and isolates same-agentId specialist roleId', async () => {
    const f = await createModule2Fixture('codex')
    try {
      // 1. Brand-new session first turn (zero native_agent_contexts rows) fails pre-dispatch.
      fakeAdapterState.nextError = new AgentExecutionError(
        'authentication_required',
        'Sign-in expired before first bind.',
        false,
      )
      fakeAdapterState.nextRejectBeforeDispatch = true
      expect((await f.send('First turn unsent prompt')).ok).toBe(true)
      await f.waitIdle()

      expect(f.repo.nativeContext(f.sessionId, 'codex', LEAD_ROLE_ID)).toBeUndefined()
      const page1 = await f.flow.load({ scope: 'messages', sessionId: f.sessionId })
      if (!page1.ok || page1.value.scope !== 'messages') throw new Error('Expected messages page')
      const rec1 = page1.value.header.rebuildInputRecovery!
      expect(rec1).toMatchObject({
        state: 'pending',
        agentId: 'codex',
        roleId: LEAD_ROLE_ID,
        bindingGeneration: 1,
      })
      const claimed1 = f.flow.resolveReturnedInput({
        sessionId: f.sessionId,
        operationId: rec1.operationId,
        action: 'claim',
        expectedGeneration: rec1.bindingGeneration,
        expectedCommentsRevision: page1.value.header.commentsRevision,
      })
      expect(claimed1.ok).toBe(true)
      if (!claimed1.ok) throw new Error('Expected first-turn claim to succeed')
      expect(claimed1.value.rebuildInputRecovery?.state).toBe('installed')

      // 2. Establish Lead binding on codex, add a persistent writable @coder ALSO on codex, and fail @coder's first turn pre-dispatch.
      expect((await f.send('Bind Lead on codex')).ok).toBe(true)
      await f.waitIdle()
      const currentSession = f.db.sessionRepository.find(f.sessionId)!
      const coderRoleId = randomUUID()
      f.db.sessionRepository.saveSettings(
        f.sessionId,
        {
          lead: currentSession.settings.lead,
          roles: [
            ...currentSession.settings.roles,
            {
              id: coderRoleId,
              slug: 'coder',
              isBuiltin: false,
              displayName: 'Coder',
              specialty: 'Implementation',
              capability: 'write',
              writeScope: [],
              agentId: 'codex',
              model: null,
              effort: null,
              speed: 'native',
              instructions: 'Implement features cleanly.',
              position: currentSession.settings.roles.length,
              definitionRevision: 1,
            },
          ],
        },
        currentSession.settingsRevision,
      )
      fakeAdapterState.nextError = new AgentExecutionError(
        'quota_or_rate_limit',
        'Rate limit on @coder first turn.',
        false,
      )
      fakeAdapterState.nextRejectBeforeDispatch = true
      expect((await f.send('@coder Implement feature')).ok).toBe(true)
      await f.waitIdle()

      expect(f.repo.nativeContext(f.sessionId, 'codex', coderRoleId)).toBeUndefined()
      const page2 = await f.flow.load({ scope: 'messages', sessionId: f.sessionId })
      if (!page2.ok || page2.value.scope !== 'messages') throw new Error('Expected page 2')
      const rec2 = page2.value.header.rebuildInputRecovery!
      expect(rec2).toMatchObject({
        state: 'pending',
        agentId: 'codex',
        roleId: coderRoleId,
        bindingGeneration: 1,
      })
      const claimed2 = f.flow.resolveReturnedInput({
        sessionId: f.sessionId,
        operationId: rec2.operationId,
        action: 'claim',
        expectedCommentsRevision: page2.value.header.commentsRevision,
      })
      expect(claimed2.ok).toBe(true)
    } finally {
      await f.dispose()
    }
  })

  it('Carbon Finding #3: resets recovery_required on fresh Send, keeps retired recovery settled, and unblocks workflow continuation after disconnect', async () => {
    const f = await createModule2Fixture('codex')
    try {
      expect((await f.send('Establish Lead context')).ok).toBe(true)
      await f.waitIdle()

      // Simulate legacy passive recovery_required with recoveryAction='check' / unknown_delivery.
      f.repo.setContinuation(
        f.sessionId,
        'codex',
        'recovery_required',
        'Disconnected during check',
        1,
        { kind: 'unknown_delivery', message: 'Unconfirmed turn.', action: 'retry' },
        LEAD_ROLE_ID,
      )
      expect(
        isRetiredAgentRecoverySettled({
          continuationState: 'recovery_required',
          recoveryAction: 'check',
          recoveryFailureKind: 'unknown_delivery',
          hasPendingPermission: false,
          hasPendingRebuild: false,
          hasUnsettledRun: false,
        }),
      ).toBe(true)
      expect(f.repo.nativeRecoveryBlocksInput(f.sessionId, 'interactive_send')).toBe(false)

      // Fresh /plan workflow start must succeed and reset continuationState from passive recovery_required back to ready.
      expect((await f.send('/plan Continue after disconnect')).ok).toBe(true)
      await f.waitIdle()
      expect(f.repo.nativeContext(f.sessionId, 'codex', LEAD_ROLE_ID)?.continuationState).toBe(
        'ready',
      )

      // Collaboration workflow continuation (actOnCollaboration) must NOT deadlock under passive recovery_required.
      const taskAfterPlan = f.repo.collaboration(f.sessionId)
      if (!taskAfterPlan) throw new Error('Expected collaboration task after /plan')
      const nextAction = deriveCollaborationDecision(taskAfterPlan).availableActions[0]
      if (!nextAction) throw new Error('Expected available collaboration action after /plan')
      f.repo.setContinuation(
        f.sessionId,
        'codex',
        'recovery_required',
        'Disconnected before workflow action',
        1,
        { kind: 'unknown_delivery', message: 'Unconfirmed turn.', action: 'retry' },
        LEAD_ROLE_ID,
      )
      const actionResult = await f.flow.actOnCollaboration({
        sessionId: f.sessionId,
        taskId: taskAfterPlan.id,
        revision: taskAfterPlan.revision,
        clientMessageId: randomUUID(),
        action: nextAction,
      })
      expect(actionResult).toMatchObject({ ok: true })
      await f.waitIdle()
      expect(f.repo.nativeContext(f.sessionId, 'codex', LEAD_ROLE_ID)?.continuationState).toBe(
        'ready',
      )

      // Role replacement via saveSettings must NOT deadlock when an existing non-Lead role has passive recovery_required.
      expect((await f.send('@advisor Quick check')).ok).toBe(true)
      await f.waitIdle()
      const advisorRole = f.db.sessionRepository.find(f.sessionId)!.settings.roles[0]!
      f.repo.setContinuation(
        f.sessionId,
        advisorRole.agentId,
        'recovery_required',
        'Disconnected during check',
        1,
        { kind: 'unknown_delivery', message: 'Unconfirmed turn.', action: 'retry' },
        advisorRole.id,
      )
      const sessionBeforeReplace = f.db.sessionRepository.find(f.sessionId)!
      expect(() =>
        f.db.sessionRepository.saveSettings(
          f.sessionId,
          {
            lead: sessionBeforeReplace.settings.lead,
            roles: sessionBeforeReplace.settings.roles.map((r) =>
              r.id === advisorRole.id ? { ...r, agentId: 'agy' as const } : r,
            ),
          },
          sessionBeforeReplace.settingsRevision,
        ),
      ).not.toThrow()
    } finally {
      await f.dispose()
    }
  })

  it('Astra A1/A6/A7: supersedes legacy unconfirmed rebuilds on Send, preserves unknown destructive guard, resets legacy missing without recoveryFailureKind, and carries over standalone background reports', async () => {
    const f = await createModule2Fixture('claude')
    try {
      expect((await f.send('Turn with standalone background report')).ok).toBe(true)
      await f.waitIdle()
      const ctx1 = f.repo.nativeContext(f.sessionId, 'claude', LEAD_ROLE_ID)!
      const gen1 = ctx1.bindingGeneration ?? 1
      const firstRun = f.repo.latestAgentRun(f.sessionId, 'claude', gen1)!

      // Record a standalone background report attributed to Lead (same role & agent).
      await f.repo.recordBackgroundReport(
        {
          agentId: 'claude',
          runId: firstRun.id,
          nativeSessionId: ctx1.nativeSessionId!,
          nativeTurnId: firstRun.nativeTurnId!,
          bindingGeneration: gen1,
          executorId: firstRun.executorId!,
          frameId: 'bg-report-frame-1',
          nativeMessageId: 'bg-report-msg-1',
          text: 'Standalone background report evidence.',
        },
        async function* () {
          yield 'Standalone background report evidence.'
        },
        new AbortController().signal,
      )

      // Inject a legacy pre-upgrade `unconfirmed` rebuild operation with `nativeWorkState='unknown'`
      // AND a legacy `missing` context row whose `recoveryFailureKind` was cleared by an old no_evidence check.
      const legacyRebuildId = randomUUID()
      const now = new Date().toISOString()
      f.db.drizzle.run(
        `INSERT INTO native_rebuild_operations (id, session_id, role_id, agent_id, old_generation, old_native_session_id, old_run_id, abandon, stage, native_work_state, created_at, updated_at)
         VALUES ('${legacyRebuildId}', '${f.sessionId}', '${LEAD_ROLE_ID}', 'claude', ${gen1}, '${ctx1.nativeSessionId}', '${firstRun.id}', 0, 'unconfirmed', 'unknown', '${now}', '${now}')`,
      )
      f.db.drizzle.run(
        `UPDATE native_agent_contexts SET state = 'missing', continuation_state = 'recovery_required', recovery_failure_kind = NULL, workspace_sync_journal_seq = 9, delivered_cutoff_ids_json = '["old-cutoff"]'
         WHERE session_id = '${f.sessionId}' AND role_id = '${LEAD_ROLE_ID}'`,
      )

      // Fresh Send must supersede the unconfirmed rebuild so recordExecutor succeeds, bump generation,
      // reset old cursors, AND carry over the standalone background report in handoff!
      expect((await f.send('Continue after legacy unconfirmed rebuild')).ok).toBe(true)
      await f.waitIdle()

      const ctxAfter = f.repo.nativeContext(f.sessionId, 'claude', LEAD_ROLE_ID)!
      expect(ctxAfter.bindingGeneration).toBe(gen1 + 1)
      expect(ctxAfter.state).toBe('active')
      expect(ctxAfter.continuationState).toBe('ready')
      const lastInput = fakeAdapterState.calls.at(-1)!
      expect(JSON.stringify(lastInput.promptEnvelope.handoffContext ?? [])).toContain(
        'Standalone background report evidence.',
      )
      // Destructive archive/delete still sees the preserved unknown native_work_state on the superseded rebuild row!
      expect(
        f.repo.archives.hasNativeWork({ kind: 'session', sessionId: f.sessionId }, [], {
          destructive: true,
        }),
      ).toBe(true)
    } finally {
      await f.dispose()
    }
  })

  it('Astra A2/A3/A4: accepts late Steer consumption proof after unknown remove, preserves returned draft across queued B materialization, and never returns workflow action control prompts', async () => {
    const f = await createModule2Fixture('codex')
    try {
      expect((await f.send('Seed conversation')).ok).toBe(true)
      await f.waitIdle()
      const ctx = f.repo.nativeContext(f.sessionId, 'codex', LEAD_ROLE_ID)!

      // A2: Start an active run, queue a steer, transition it to unknown, mark the run interrupted
      // (still retained), remove the queue slot via delivery.canRemove, then deliver a late consumption proof.
      const activeRunExecId = randomUUID()
      const activeRun = f.repo.beginRun({
        sessionId: f.sessionId,
        clientMessageId: randomUUID(),
        content: 'Active run receiving late steer',
        expectedCommentsRevision: f.repo.read(f.sessionId).commentsRevision,
        commentIds: [],
        agentId: 'codex',
        settingsRevision: 1,
        model: null,
        effort: null,
      })
      f.repo.recordDispatch(activeRun.run.id, 'accepted', ctx.nativeSessionId, activeRunExecId)
      f.repo.applyEvent(f.sessionId, activeRun.run.id, {
        agentId: 'codex',
        type: 'session.started',
        nativeSessionId: ctx.nativeSessionId!,
      })
      f.repo.applyEvent(f.sessionId, activeRun.run.id, {
        agentId: 'codex',
        type: 'turn.started',
        turnId: 'turn-late-steer',
      })
      const steerClientId = randomUUID()
      const bodyInit = f.repo.writeConversationInput(
        { type: 'begin', sessionId: f.sessionId, clientMessageId: steerClientId },
        'owner-a2',
      )
      f.repo.writeConversationInput(
        {
          type: 'append',
          sessionId: f.sessionId,
          inputId: bodyInit.inputId,
          offset: 0,
          text: 'Late confirmed steer',
        },
        'owner-a2',
      )
      f.repo.writeConversationInput(
        { type: 'seal', sessionId: f.sessionId, inputId: bodyInit.inputId },
        'owner-a2',
      )
      f.repo.receiveQueuedInput(
        {
          sessionId: f.sessionId,
          clientMessageId: steerClientId,
          content: 'Late confirmed steer',
          expectedCommentsRevision: f.repo.read(f.sessionId).commentsRevision,
          commentIds: [],
        },
        bodyInit.inputId,
        'codex',
        'owner-a2',
        activeRun.run.id,
        true,
        { allowBackgroundWait: true },
      )
      const qBefore = f.repo.queueState(f.sessionId)
      const steerOpId = randomUUID()
      f.repo.prepareQueuedSteer(
        {
          sessionId: f.sessionId,
          inputId: steerClientId,
          expectedRevision: qBefore.revision,
          operationId: steerOpId,
        },
        {
          runId: activeRun.run.id,
          bindingGeneration: ctx.bindingGeneration ?? 1,
          nativeTurnId: 'turn-late-steer',
          executorId: activeRunExecId,
        },
      )
      f.repo.markQueuedSteerPossiblySent(steerOpId)
      f.repo.markQueuedSteerUnknown(steerOpId, 'Disconnected')
      f.repo.failRun(activeRun.run.id, 'transient_transport', 'Disconnected during steer.', true)
      const qUnknown = f.repo.queueState(f.sessionId)
      expect(qUnknown.input?.delivery?.canRemove).toBe(true)
      f.repo.removeQueuedConversationMessage({
        sessionId: f.sessionId,
        inputId: steerClientId,
        expectedRevision: qUnknown.revision,
        operationId: randomUUID(),
      })
      expect(f.repo.queueState(f.sessionId).input).toBeNull()
      // Late consumption proof must succeed cleanly and record steerClientId in native_input_ids_json!
      expect(() => f.repo.markQueuedSteerConsumed(steerOpId, steerClientId)).not.toThrow()
      const updatedRunRow = f.db.drizzle.get<{ native_input_ids_json: string | null }>(
        `SELECT native_input_ids_json FROM agent_runs WHERE id = '${activeRun.run.id}'`,
      )
      expect(updatedRunRow?.native_input_ids_json).toContain(steerClientId)
    } finally {
      await f.dispose()
    }
  })

  it('Astra A4: never returns workflow action control prompts to Composer on pre-dispatch failure', async () => {
    const f = await createModule2Fixture('codex')
    try {
      expect((await f.send('/plan Verify workflow control prompt isolation')).ok).toBe(true)
      await f.waitIdle()
      const task = f.repo.collaboration(f.sessionId)
      if (!task) throw new Error('Expected /plan collaboration task')
      const nextAction = deriveCollaborationDecision(task).availableActions[0]
      if (!nextAction) throw new Error('Expected available workflow action')
      fakeAdapterState.nextError = new AgentExecutionError(
        'authentication_required',
        'Auth expired on workflow action.',
        false,
      )
      fakeAdapterState.nextRejectBeforeDispatch = true
      const actRes = await f.flow.actOnCollaboration({
        sessionId: f.sessionId,
        taskId: task.id,
        revision: task.revision,
        clientMessageId: randomUUID(),
        action: nextAction,
      })
      expect(actRes.ok).toBe(true)
      await f.waitIdle()
      expect(f.repo.rebuildInputRecovery(f.sessionId)).toBeNull()
    } finally {
      await f.dispose()
    }
  })

  it('Astra R2 A2-3 & A2-6: returns draft when failedRun.nativeSessionId is undefined and bounds long-role SessionIssue titles <= 120 chars', async () => {
    const f = await createModule2Fixture('agy')
    try {
      expect((await f.send('Establish AGY binding')).ok).toBe(true)
      await f.waitIdle()
      const ctxBefore = f.repo.nativeContext(f.sessionId, 'agy', LEAD_ROLE_ID)
      if (!ctxBefore?.nativeSessionId) throw new Error('Expected AGY native session binding')

      // Simulate AGY session/load failing directly after recordExecutor without calling recordDispatch (nativeSessionId stays NULL/undefined on the failed Run).
      fakeAdapterState.nextError = new AgentExecutionError(
        'context_resume_failed',
        `Session ${ctxBefore.nativeSessionId} not found`,
        false,
      )
      fakeAdapterState.nextRejectBeforeDispatch = false
      const failed = await f.send('Prompt rejected during AGY session/load')
      expect(failed.ok).toBe(true)
      await f.waitIdle()
      const returned = f.repo.rebuildInputRecovery(f.sessionId)
      expect(returned).not.toBeNull()
      expect(returned?.state).toBe('pending')

      // 48-char role display name (with surrogate pair) MUST still satisfy sessionIssuesSchema (title <= 120).
      const longRoleId = randomUUID()
      const longRoleName = `${'A'.repeat(46)}🚀`
      const occupiedIssues = projectSessionIssues(
        f.sessionId,
        [
          {
            agentId: 'codex',
            roleId: longRoleId,
            roleDisplayName: longRoleName,
            bindingGeneration: 1,
            continuationState: 'ready',
            state: 'active',
            nativeSessionId: 'sid-1',
            recoveryFailureKind: 'native_session_occupied',
            recoveryFailureMessage: 'Occupied in another window',
          },
        ],
        [],
        [],
        [],
        [],
        { activeRoleIds: [LEAD_ROLE_ID, longRoleId] },
      )
      expect(() => sessionIssuesSchema.parse(occupiedIssues)).not.toThrow()
      expect(occupiedIssues.agents[0]?.title.length).toBeLessThanOrEqual(120)
      expect(occupiedIssues.agents[0]?.roleDisplayName).toBe(longRoleName)
    } finally {
      await f.dispose()
    }
  })

  it('Astra R2 A2-2: retired legacy unconfirmed rebuild never blocks explicit Lead Send while keeping unknown preserved', async () => {
    const f = await createModule2Fixture('codex')
    try {
      const now = new Date().toISOString()
      f.db.drizzle.run(
        `INSERT INTO native_agent_contexts (session_id, role_id, agent_id, state, continuation_state, binding_generation, updated_at)
         VALUES ('${f.sessionId}', 'legacy:claude', 'claude', 'active', 'recovery_required', 1, '${now}')`,
      )
      f.db.drizzle.run(
        `INSERT INTO native_rebuild_operations (id, session_id, role_id, agent_id, old_generation, stage, native_work_state, abandon, created_at, updated_at)
         VALUES ('${randomUUID()}', '${f.sessionId}', 'legacy:claude', 'claude', 1, 'unconfirmed', 'unknown', 0, '${now}', '${now}')`,
      )
      expect(f.repo.nativeRecoveryBlocksInput(f.sessionId, 'interactive_send')).toBe(false)
      expect(f.repo.nativeRecoveryBlocksInput(f.sessionId, 'strict')).toBe(true)
      const sent = await f.send('Explicit Lead Send succeeds despite legacy unconfirmed rebuild')
      expect(sent.ok).toBe(true)
      await f.waitIdle()
    } finally {
      await f.dispose()
    }
  })

  it('Astra R6-A2, R6-A3, R6-B1-3, R6-B2-3, R6-B2-4 & R6-B2-5: prioritizes live/anchor background within 8-item cap, keeps Codex archived separate from occupied, localizes unconfirmed delegation/workflow pauses, persists fanout cutoff across reopen, and drops session-wide delegation sweep', async () => {
    const f = await createModule2Fixture('codex')
    try {
      // 1. R6-B2-4: Codex NativeThreadArchivedError preserves binding, returns draft, and projects session_archived (NOT session_occupied).
      expect((await f.send('Establish codex thread for archive test')).ok).toBe(true)
      await f.waitIdle()
      const boundCtx = f.repo.nativeContext(f.sessionId, 'codex', LEAD_ROLE_ID)!
      expect(boundCtx.nativeSessionId).toBeTruthy()
      fakeAdapterState.nextError = new NativeThreadArchivedError(
        `Codex thread/resume rejected: thread ${boundCtx.nativeSessionId} is archived`,
      )
      fakeAdapterState.nextRejectBeforeDispatch = true
      expect((await f.send('Prompt against archived codex thread')).ok).toBe(true)
      await f.waitIdle()

      const ctxAfterArchive = f.repo.nativeContext(f.sessionId, 'codex', LEAD_ROLE_ID)!
      expect(ctxAfterArchive.state).toBe('active')
      expect(ctxAfterArchive.nativeSessionId).toBe(boundCtx.nativeSessionId)
      expect(ctxAfterArchive.recoveryFailureKind).toBe('context_resume_failed')
      expect(f.repo.rebuildInputRecovery(f.sessionId)?.state).toBe('pending')

      const archivedPage = await f.flow.load({ scope: 'messages', sessionId: f.sessionId })
      if (!archivedPage.ok || archivedPage.value.scope !== 'messages') {
        throw new Error('Expected messages page')
      }
      const leadIssue = archivedPage.value.header.sessionIssues?.agents.find(
        (issue) => (issue.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID,
      )
      expect(leadIssue?.titleKey).toBe('conversation.notice.session_archived')
      expect(leadIssue?.titleKey).not.toBe('conversation.notice.session_occupied')
      expect(archivedPage.value.header.sessionIssues?.inputGate).toBe('open')

      // 2. R6-A3 & R6-B1-3: 8 historical unknown roles + 9th live pending role + priority anchor keep live/anchor inside 8-item cap.
      const histContexts = Array.from({ length: 8 }, (_, idx) => {
        const rid = `role-0${idx}`
        const runId = randomUUID()
        return {
          context: {
            agentId: 'codex' as const,
            roleId: rid,
            roleDisplayName: `Hist ${idx}`,
            bindingGeneration: 1,
            nativeSessionId: `sid-hist-${idx}`,
            lastRunId: runId,
            state: 'active' as const,
            continuationState: 'ready' as const,
            recoveryFailureKind: undefined,
            recoveryAction: undefined,
            recoveryReason: undefined,
            recoveryFailureMessage: undefined,
          },
          run: {
            id: runId,
            agentId: 'codex' as const,
            roleId: rid,
            status: 'completed' as const,
            dispatchPhase: 'ended' as const,
            nativeOutcome: 'completed' as const,
            nativeEffectsState: 'unknown' as const,
            nativeEffectsReason: 'pact_restarted',
            bindingGeneration: 1,
            nativeSessionId: `sid-hist-${idx}`,
            failureKind: undefined,
            failureMessage: undefined,
          },
        }
      })
      const liveRunId = randomUUID()
      const liveRoleId = 'role-zz-live'
      const projected = projectSessionIssues(
        f.sessionId,
        [
          ...histContexts.map((h) => h.context),
          {
            agentId: 'codex',
            roleId: liveRoleId,
            roleDisplayName: 'Live Role',
            bindingGeneration: 1,
            nativeSessionId: 'sid-live',
            lastRunId: liveRunId,
            state: 'active',
            continuationState: 'ready',
            recoveryFailureKind: undefined,
            recoveryAction: undefined,
            recoveryReason: undefined,
            recoveryFailureMessage: undefined,
          },
        ],
        [
          ...histContexts.map((h) => h.run),
          {
            id: liveRunId,
            agentId: 'codex',
            roleId: liveRoleId,
            status: 'completed',
            dispatchPhase: 'ended',
            nativeOutcome: 'completed',
            nativeEffectsState: 'pending',
            nativeEffectsReason: undefined,
            bindingGeneration: 1,
            nativeSessionId: 'sid-live',
            failureKind: undefined,
            failureMessage: undefined,
          },
        ],
        [],
        [],
        [],
        {
          activeRoleIds: [...histContexts.map((h) => h.context.roleId), liveRoleId],
          liveBackgroundRunIds: new Set([liveRunId]),
          priorityRunIds: new Set([liveRunId]),
        },
      )
      expect(projected.agents).toHaveLength(8)
      expect(projected.agents[0]?.runId).toBe(liveRunId)

      // 3. R6-B2-5: Structured unconfirmed delegation & workflow notice codes map cleanly in en & zh-Hans.
      expect(decodeDelegationResumeFailure('background_work_unconfirmed')).toEqual({
        code: 'background_work_unconfirmed',
      })
      expect(
        decodeDelegationResumeFailure(
          'Background work could not be confirmed before resuming Lead.',
        ),
      ).toEqual({ code: 'background_work_unconfirmed' })
      expect(
        classifyCollaborationNotice(
          'Background work could not be confirmed before continuing this workflow. Resume when ready.',
        ),
      ).toEqual({ messageKey: 'collaboration.notice.background_work_unconfirmed' })
      expect(enCatalog['conversation.delegation.resume_reason_background_unconfirmed']).toBeTruthy()
      expect(
        zhHansCatalog['conversation.delegation.resume_reason_background_unconfirmed'],
      ).toBeTruthy()
      expect(enCatalog['collaboration.notice.background_work_unconfirmed']).toBeTruthy()
      expect(zhHansCatalog['collaboration.notice.background_work_unconfirmed']).toBeTruthy()
      expect(enCatalog['conversation.notice.session_archived']).toBeTruthy()
      expect(zhHansCatalog['conversation.notice.session_archived']).toBeTruthy()

      // 4. R6-B2-3: Fan-out context cutoff persists durably (including activityThroughSequence=-1) and first-frozen wins.
      const batchId = randomUUID()
      const savedCutoff = f.repo.saveFanoutContextCutoff({
        sessionId: f.sessionId,
        fanoutBatchId: batchId,
        parentRunId: boundCtx.lastRunId,
        messageThroughSequence: 4,
        activityThroughSequence: -1,
      })
      expect(savedCutoff).toEqual({ messageThroughSequence: 4, activityThroughSequence: -1 })
      const secondSave = f.repo.saveFanoutContextCutoff({
        sessionId: f.sessionId,
        fanoutBatchId: batchId,
        parentRunId: boundCtx.lastRunId,
        messageThroughSequence: 99,
        activityThroughSequence: 55,
      })
      expect(secondSave).toEqual({ messageThroughSequence: 4, activityThroughSequence: -1 })
      expect(f.repo.readFanoutContextCutoff(f.sessionId, batchId)).toEqual({
        messageThroughSequence: 4,
        activityThroughSequence: -1,
      })

      // 5. R6-A2: resolvePreviewStrictRunIds never sweeps all historical session delegations for legacy delegation:<sessionId>.
      const strictForLegacy = f.repo.archives.resolvePreviewStrictRunIds(
        { kind: 'session', sessionId: f.sessionId },
        [
          {
            sessionId: f.sessionId,
            title: 'Test',
            state: 'preparing',
            identity: `delegation:${f.sessionId}`,
          },
        ],
      )
      expect(strictForLegacy).toEqual([])
    } finally {
      await f.dispose()
    }
  })

  it('Astra R7-B2-1, R7-B2-4, R7-B2-6 & on-disk fanoutContextCutoff reopen: retains superseded unknown specialist attempt across clarification/re-dispatch, compensates post-beginRun sync throws cleanly, localizes delegation pause codes in both locales, and persists fanout cutoff across SQLite close/reopen', async () => {
    // 1. On-disk SQLite close/reopen verification for fanoutContextCutoff (activityThroughSequence=-1)
    //    AND R7-B2-1 superseded unknown specialist run detection across clarification re-dispatch!
    const dir = await mkdtemp(join(tmpdir(), 'pact-r7-disk-'))
    const dbPath = join(dir, 'pact.sqlite')
    const projectId = randomUUID()
    const sessionId = randomUUID()
    const batchId = randomUUID()
    const now = '2026-12-13T00:00:00.000Z'
    let parentRunId = ''
    let delegationAId = ''
    let firstAttemptRunId = ''
    try {
      const db1 = await PactDatabase.open({ filePath: dbPath, migrationsFolder })
      try {
        db1.projectCatalogRepository.add({
          id: projectId,
          name: 'Disk Cutoff Project',
          directoryPath: dir,
          kind: 'git',
          createdAt: now,
        })
        const advisor = defaultBuiltInAdvisorRole('codex')
        db1.sessionRepository.create(
          { id: sessionId, projectId, title: 'Disk Session', createdAt: now },
          {
            lead: { agentId: 'claude', model: null, effort: null },
            roles: [advisor],
          },
        )
        const parentStarted = db1.conversationRepository.beginRun({
          sessionId,
          clientMessageId: randomUUID(),
          content: 'Parent turn',
          commentIds: [],
          expectedCommentsRevision: 0,
          agentId: 'claude',
          settingsRevision: 1,
          model: null,
          effort: null,
        })
        parentRunId = parentStarted.run.id
        // Seed two read-only delegations so a fanoutBatchId is assigned, then make delegation A's
        // first specialist attempt end with `unknown` effects and re-dispatch attempt #2 (`settled`).
        const queuedA = db1.conversationRepository.enqueueRoleDelegation({
          sessionId,
          parentRunId,
          rootUserMessageId: parentStarted.run.userMessageId,
          nativeCallId: 'call-r7-a',
          roleSlug: advisor.slug,
          goal: 'Inspect auth',
          doneCriteria: 'Report findings',
          brief: 'Inspect auth boundary',
        })
        if (!queuedA.ok) throw new Error(`Expected enqueue A ok: ${queuedA.code}`)
        const queuedB = db1.conversationRepository.enqueueRoleDelegation({
          sessionId,
          parentRunId,
          rootUserMessageId: parentStarted.run.userMessageId,
          nativeCallId: 'call-r7-b',
          roleSlug: advisor.slug,
          goal: 'Inspect persistence',
          doneCriteria: 'Report persistence findings',
          brief: 'Inspect persistence boundary',
        })
        if (!queuedB.ok) throw new Error(`Expected enqueue B ok: ${queuedB.code}`)
        delegationAId = queuedA.delegationId
        const effectiveBatchId =
          db1.conversationRepository.getRoleDelegation(delegationAId)?.fanoutBatchId ?? batchId
        db1.conversationRepository.saveFanoutContextCutoff({
          sessionId,
          fanoutBatchId: effectiveBatchId,
          parentRunId,
          messageThroughSequence: 7,
          activityThroughSequence: -1,
        })
        db1.conversationRepository.applyEvent(sessionId, parentRunId, {
          type: 'turn.completed',
          agentId: 'claude',
          turnId: 'parent-t1',
          outcome: 'completed',
        })
        db1.conversationRepository.recordNativeEffects(parentRunId, 'settled')
        const attempt1 = db1.conversationRepository.beginDelegatedSpecialistRun({
          delegationId: delegationAId,
          authorization: { mode: 'auto', isGitRepo: true },
        })
        if (!attempt1.ok) throw new Error(`Expected attempt1 ok: ${attempt1.reason}`)
        firstAttemptRunId = attempt1.run.id
        db1.conversationRepository.applyEvent(sessionId, firstAttemptRunId, {
          type: 'turn.completed',
          agentId: 'codex',
          turnId: 'spec-a-1',
          outcome: 'completed',
        })
        db1.conversationRepository.recordNativeEffects(
          firstAttemptRunId,
          'unknown',
          'lost_transport',
        )
        db1.conversationRepository.recordDelegationClarification({
          delegationId: delegationAId,
          status: 'pending_lead',
          question: 'Need scope?',
          options: [{ label: 'Yes' }, { label: 'No' }],
        })
        db1.conversationRepository.resolveDelegationClarification({
          sessionId,
          delegationId: delegationAId,
          answer: 'Yes',
          resolvedBy: 'lead',
        })
        expect(
          db1.conversationRepository.getRoleDelegation(delegationAId)?.approvalPrompt,
        ).toMatchObject({
          baseKind: 'read_only_ask',
          promptId: expect.any(String),
        })
        const attempt2 = db1.conversationRepository.beginDelegatedSpecialistRun({
          delegationId: delegationAId,
          authorization: { mode: 'user_approved', isGitRepo: true },
        })
        if (!attempt2.ok) throw new Error(`Expected attempt2 ok: ${attempt2.reason}`)
        expect(
          db1.conversationRepository.getRoleDelegation(delegationAId)?.approvalPrompt,
        ).toBeUndefined()
        db1.conversationRepository.applyEvent(sessionId, attempt2.run.id, {
          type: 'turn.completed',
          agentId: 'codex',
          turnId: 'spec-a-2',
          outcome: 'completed',
        })
        db1.conversationRepository.recordNativeEffects(attempt2.run.id, 'settled')
        db1.conversationRepository.settleDelegatedSpecialistRun({
          delegationId: delegationAId,
          status: 'completed',
          outcomeKind: 'done',
          resultSummary: 'Second attempt done',
          expectedSpecialistRunId: attempt2.run.id,
        })
        const attemptB = db1.conversationRepository.beginDelegatedSpecialistRun({
          delegationId: queuedB.delegationId,
          authorization: { mode: 'auto', isGitRepo: true },
        })
        if (!attemptB.ok) throw new Error(`Expected attemptB ok: ${attemptB.reason}`)
        db1.conversationRepository.applyEvent(sessionId, attemptB.run.id, {
          type: 'turn.completed',
          agentId: 'codex',
          turnId: 'spec-b-1',
          outcome: 'completed',
        })
        db1.conversationRepository.recordNativeEffects(attemptB.run.id, 'settled')
        db1.conversationRepository.settleDelegatedSpecialistRun({
          delegationId: queuedB.delegationId,
          status: 'completed',
          outcomeKind: 'done',
          resultSummary: 'Sibling B done',
          expectedSpecialistRunId: attemptB.run.id,
        })
      } finally {
        db1.close()
      }

      // Reopen SQLite from disk and verify BOTH fanoutContextCutoff AND superseded unknown specialist attempt!
      const db2 = await PactDatabase.open({ filePath: dbPath, migrationsFolder })
      try {
        const persistedBatchId =
          db2.conversationRepository.getRoleDelegation(delegationAId)?.fanoutBatchId ?? batchId
        expect(
          db2.conversationRepository.readFanoutContextCutoff(sessionId, persistedBatchId),
        ).toEqual({
          messageThroughSequence: 7,
          activityThroughSequence: -1,
        })
        const unsettled = db2.conversationRepository.listUnsettledRunsForDelegationBatch(
          sessionId,
          { fanoutBatchId: persistedBatchId, delegationIds: [delegationAId] },
        )
        expect(unsettled).toEqual([{ id: firstAttemptRunId, nativeEffectsState: 'unknown' }])
        // Automatic Lead resumption MUST reject despite attempt #2 being settled!
        expect(() =>
          db2.conversationRepository.beginDelegationResumeLeadRun({
            delegationId: delegationAId,
          }),
        ).toThrow(/could not be confirmed/i)
        // Explicit manual retry is still permitted.
        expect(
          db2.conversationRepository.beginDelegationResumeLeadRun({
            delegationId: delegationAId,
            trigger: 'manual_retry',
          }),
        ).toBeDefined()
      } finally {
        db2.close()
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }

    // 2. R7-B2-6: EVERY structured delegation pause code classifies to a valid key in BOTH en and zh-Hans.
    for (const code of [
      'background_work_unconfirmed',
      'background_work_active',
      'native_recovery_required',
      'loop_breaker_paused',
      'restart_interrupted',
      'workspace_record_failed',
      'dispatch_not_started',
    ] as const) {
      const classified = classifyCollaborationNotice(code)
      expect(classified?.messageKey).toBeTruthy()
      expect(Reflect.get(enCatalog, classified!.messageKey)).toBeTruthy()
      expect(Reflect.get(zhHansCatalog, classified!.messageKey)).toBeTruthy()
      expect(decodeDelegationResumeFailure(code).code).toBe(code)
    }

    // 3. R7-B2-4: post-beginRun sync throw in inputBatchForRun settles Run + not_dispatched + workflow cleanly.
    const f = await createModule2Fixture('codex')
    try {
      const batchSpy = vi.spyOn(f.repo, 'inputBatchForRun').mockImplementationOnce(() => {
        throw new Error('Injected post-beginRun batch lookup error')
      })
      const sendRes = await f.send('/plan Build post-beginRun compensation')
      batchSpy.mockRestore()
      expect(sendRes.ok).toBe(false)
      const latestRun = f.repo.latestAgentRun(f.sessionId, 'codex', undefined, LEAD_ROLE_ID)!
      expect(latestRun.status).toBe('failed')
      expect(latestRun.nativeEffectsState).toBe('not_dispatched')
      const task = f.repo.collaboration(f.sessionId)
      expect(task?.status).not.toBe('running')
    } finally {
      vi.restoreAllMocks()
      await f.dispose()
    }
  })

  it('Astra R8-A2-3 & R8-A2-5: lost-owner terminal unknown clarification Lead micro-turn escalates atomically to pending_user on reconcile, and setBoundedMapEntry rejects 65th protected key preserving 64-entry cap', async () => {
    // 1. R8-A2-5: setBoundedMapEntry never evicts protected keys and never exceeds 64 entries.
    const protectedMap = new Map<string, number>()
    for (let i = 0; i < 64; i += 1) {
      expect(setBoundedMapEntry(protectedMap, 64, `run-${i}`, i, () => true)).toBe(true)
    }
    expect(protectedMap.size).toBe(64)
    expect(setBoundedMapEntry(protectedMap, 64, 'run-64', 64, () => true)).toBe(false)
    expect(protectedMap.size).toBe(64)
    expect(protectedMap.has('run-64')).toBe(false)
    expect(protectedMap.has('run-0')).toBe(true)

    // 2. R8-A2-3: lost-owner terminal unknown clarification Lead micro-turn escalates to pending_user!
    const f = await createModule2Fixture('codex')
    try {
      const parentStarted = f.repo.beginRun({
        sessionId: f.sessionId,
        clientMessageId: randomUUID(),
        content: 'Delegate with clarification',
        commentIds: [],
        expectedCommentsRevision: 0,
        agentId: 'codex',
        settingsRevision: 1,
        model: null,
        effort: null,
      })
      const advisor = f.db.sessionRepository.find(f.sessionId)!.settings.roles[0]!
      const queued = f.repo.enqueueRoleDelegation({
        sessionId: f.sessionId,
        parentRunId: parentStarted.run.id,
        rootUserMessageId: parentStarted.run.userMessageId,
        nativeCallId: 'call-r8-clarify',
        roleSlug: advisor.slug,
        goal: 'Analyze config',
        doneCriteria: 'Summarize findings',
        brief: 'Inspect config boundary',
      })
      if (!queued.ok) throw new Error(`Expected enqueue ok: ${queued.code}`)
      f.repo.applyEvent(f.sessionId, parentStarted.run.id, {
        type: 'turn.completed',
        agentId: 'codex',
        turnId: 'parent-clarify-1',
        outcome: 'completed',
      })
      f.repo.recordNativeEffects(parentStarted.run.id, 'settled')

      const spec = f.repo.beginDelegatedSpecialistRun({
        delegationId: queued.delegationId,
        authorization: { mode: 'auto', isGitRepo: true },
      })
      if (!spec.ok) throw new Error(`Expected specialist ok: ${spec.reason}`)
      f.repo.applyEvent(f.sessionId, spec.run.id, {
        type: 'turn.completed',
        agentId: advisor.agentId,
        turnId: 'spec-clarify-1',
        outcome: 'completed',
      })
      f.repo.recordNativeEffects(spec.run.id, 'settled')
      f.repo.recordDelegationClarification({
        delegationId: queued.delegationId,
        status: 'pending_lead',
        question: 'Prefer strict mode?',
        options: [{ label: 'Strict' }, { label: 'Relaxed' }],
      })
      const clarifyLead = f.repo.beginFanoutClarificationLeadRun({
        delegationId: queued.delegationId,
      })
      if (!clarifyLead) throw new Error('Expected clarification Lead run')
      f.repo.applyEvent(f.sessionId, clarifyLead.run.id, {
        type: 'turn.completed',
        agentId: 'codex',
        turnId: 'lead-clarify-1',
        outcome: 'completed',
      })
      // Micro-turn settles as lost-owner terminal `unknown` (e.g. post-restart or unconfirmed exit).
      f.repo.recordNativeEffects(clarifyLead.run.id, 'unknown', 'lost_transport')

      const coreObj: unknown = Reflect.get(f.flow, 'core')
      const delegationsObj: unknown =
        coreObj && typeof coreObj === 'object' ? Reflect.get(coreObj, 'delegations') : undefined
      const executionObj: unknown =
        delegationsObj && typeof delegationsObj === 'object'
          ? Reflect.get(delegationsObj, 'execution')
          : undefined
      const handleFn: unknown =
        executionObj && typeof executionObj === 'object'
          ? Reflect.get(executionObj, 'handleSettledClarificationLeadRun')
          : undefined
      if (typeof handleFn !== 'function') {
        throw new Error('Expected delegations.execution.handleSettledClarificationLeadRun')
      }
      const handled: unknown = await Reflect.apply(handleFn, executionObj, [
        f.repo.findRun(clarifyLead.run.id)!,
        f.repo.getRoleDelegation(queued.delegationId)!,
      ])
      expect(handled).toBe(true)
      const after = f.repo.getRoleDelegation(queued.delegationId)!
      expect(after.clarification?.status).toBe('pending_user')
      expect(after.approvalPrompt).toBeUndefined()
      expect(f.repo.findRun(clarifyLead.run.id)?.nativeEffectsState).toBe('unknown')
    } finally {
      await f.dispose()
    }
  })

  it('Astra post-refactor fixes: returns unsent draft on runtime_incompatible and direct ephemeral_cold auth failure, and triggers silent recovery on native_observation_released while deferring unchecked titles', async () => {
    const f = await createModule2Fixture('codex')
    try {
      // 1. runtime_incompatible before dispatch returns unsent draft cleanly
      expect((await f.send('Establish codex thread')).ok).toBe(true)
      await f.waitIdle()
      fakeAdapterState.nextError = new AgentExecutionError(
        'runtime_incompatible',
        'Codex CLI version unsupported',
        false,
      )
      fakeAdapterState.nextRejectBeforeDispatch = true
      expect((await f.send('Prompt hitting runtime_incompatible')).ok).toBe(true)
      await f.waitIdle()
      const draftAfterIncompat = f.repo.rebuildInputRecovery(f.sessionId)
      expect(draftAfterIncompat?.state).toBe('pending')
      expect(
        f.repo.readReturnedInput(f.sessionId, draftAfterIncompat!.operationId, 0)?.text,
      ).toContain('Prompt hitting runtime_incompatible')
      f.repo.discardReturnedInput(f.sessionId, draftAfterIncompat!.operationId)

      // 2. Direct ephemeral_cold (@advisor) auth failure returns unsent draft cleanly without corrupting persistent continuation
      fakeAdapterState.nextError = new AgentExecutionError(
        'authentication_required',
        'Claude sign-in expired',
        false,
      )
      fakeAdapterState.nextRejectBeforeDispatch = true
      expect((await f.send('@advisor Check this auth failure')).ok).toBe(true)
      await f.waitIdle()
      const draftAfterAdvisor = f.repo.rebuildInputRecovery(f.sessionId)
      expect(draftAfterAdvisor?.state).toBe('pending')
      expect(
        f.repo.readReturnedInput(f.sessionId, draftAfterAdvisor!.operationId, 0)?.text,
      ).toContain('Check this auth failure')
      f.repo.discardReturnedInput(f.sessionId, draftAfterAdvisor!.operationId)

      // 3. Codex native_observation_released triggers silent check on reload, and no_evidence does NOT commit checked title
      expect((await f.send('Establish run before disconnect')).ok).toBe(true)
      await f.waitIdle()
      const leadCtx = f.repo.nativeContext(f.sessionId, 'codex', LEAD_ROLE_ID)!
      const latestLeadId = leadCtx.lastRunId!
      f.db.drizzle.run(
        `UPDATE native_agent_contexts
         SET continuation_state = 'recovery_required'
         WHERE session_id = '${f.sessionId}' AND role_id = '${LEAD_ROLE_ID}'`,
      )
      f.db.drizzle.run(
        `UPDATE agent_runs
         SET status = 'completed',
             dispatch_phase = 'accepted',
             native_outcome = NULL,
             native_effects_state = 'unknown',
             native_effects_reason = 'native_observation_released'
         WHERE id = '${latestLeadId}'`,
      )
      const checkCalls: string[] = []
      fakeAdapterState.statusCheck = async (input) => {
        checkCalls.push(input.nativeSessionId)
        return {
          kind: 'no_evidence',
          reason: 'not_found_yet',
          nativeTitle: 'Premature Unchecked Title',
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
      }
      const titleBeforeCheck = f.db.sessionRepository.find(f.sessionId)?.title
      f.flow.setInterests([f.sessionId])
      const loaded = await f.flow.load({ scope: 'messages', sessionId: f.sessionId })
      expect(loaded.ok).toBe(true)
      await vi.waitFor(() => expect(checkCalls.length).toBeGreaterThanOrEqual(1))
      await new Promise((done) => setTimeout(done, 40))
      expect(f.db.sessionRepository.find(f.sessionId)?.title).toBe(titleBeforeCheck)
      expect(f.db.sessionRepository.find(f.sessionId)?.title).not.toBe('Premature Unchecked Title')
    } finally {
      await f.dispose()
    }
  })

  it('auto-resumes write Lead after parallel read-only fanout when an earlier restart-interrupted Lead run on the same binding generation was superseded by a settled write turn', async () => {
    const f = await createModule2Fixture('claude')
    try {
      // 1. Seed a historical restart-interrupted Lead run on binding_generation = 1 (unknown + retained).
      const interrupted = f.repo.beginRun({
        sessionId: f.sessionId,
        clientMessageId: randomUUID(),
        content: 'Interrupted Lead work before restart',
        commentIds: [],
        expectedCommentsRevision: 0,
        agentId: 'claude',
        settingsRevision: 1,
        model: null,
        effort: null,
      }).run
      f.repo.applyEvent(f.sessionId, interrupted.id, {
        type: 'session.started',
        agentId: 'claude',
        nativeSessionId: 'lead-same-gen-sid',
      })
      f.repo.recordDispatch(interrupted.id, 'accepted', 'lead-same-gen-sid', randomUUID())
      f.repo.recordNativeEffects(interrupted.id, 'pending')
      f.repo.recoverInterruptedRuns()
      expect(f.repo.findRun(interrupted.id)).toMatchObject({
        status: 'interrupted',
        nativeEffectsState: 'unknown',
        nativeEffectsReason: 'pact_restarted',
        controlDisposition: 'retained',
      })
      expect(f.repo.hasUnsettledPersistentBindingWork(f.sessionId, LEAD_ROLE_ID)).toBe(true)

      // 2. User explicitly sends a follow-up write turn on the SAME binding generation -> completes & settles cleanly.
      const continueRes = await f.send('继续排查并派发并行核查')
      expect(continueRes.ok).toBe(true)
      await f.waitIdle()
      const recoveredLead = f.repo.latestAgentRun(f.sessionId, 'claude', 1, LEAD_ROLE_ID)!
      expect(recoveredLead.id).not.toBe(interrupted.id)
      expect(recoveredLead).toMatchObject({
        status: 'completed',
        turnWriteAccess: 'write',
        nativeEffectsState: 'settled',
        bindingGeneration: 1,
      })
      expect(f.repo.hasUnsettledPersistentBindingWork(f.sessionId, LEAD_ROLE_ID)).toBe(false)

      // 3. Start a subsequent Lead fanout turn on the same binding generation, enqueue two parallel
      //    read-only specialist delegations while the parent run is active, then complete & settle parentLead.
      const parentLead = f.repo.beginRun({
        sessionId: f.sessionId,
        clientMessageId: randomUUID(),
        content: '派发两路并行只读核查',
        commentIds: [],
        expectedCommentsRevision: f.repo.read(f.sessionId).commentsRevision,
        agentId: 'claude',
        settingsRevision: 1,
        model: null,
        effort: null,
      }).run
      const advisor = f.db.sessionRepository.find(f.sessionId)!.settings.roles[0]!
      const delA = f.repo.enqueueRoleDelegation({
        sessionId: f.sessionId,
        parentRunId: parentLead.id,
        rootUserMessageId: parentLead.userMessageId,
        nativeCallId: 'call-fanout-a',
        roleSlug: advisor.slug,
        goal: 'Inspect shard A',
        doneCriteria: 'Report shard A findings',
        brief: 'Check shard A',
      })
      const delB = f.repo.enqueueRoleDelegation({
        sessionId: f.sessionId,
        parentRunId: parentLead.id,
        rootUserMessageId: parentLead.userMessageId,
        nativeCallId: 'call-fanout-b',
        roleSlug: advisor.slug,
        goal: 'Inspect shard B',
        doneCriteria: 'Report shard B findings',
        brief: 'Check shard B',
      })
      if (!delA.ok || !delB.ok) {
        throw new Error(
          `Expected both fanout delegations to enqueue: delA=${delA.ok ? 'ok' : delA.code}, delB=${delB.ok ? 'ok' : delB.code}`,
        )
      }
      f.repo.applyEvent(f.sessionId, parentLead.id, {
        type: 'turn.completed',
        agentId: 'claude',
        turnId: 'lead-fanout-parent-1',
        outcome: 'completed',
      })
      f.repo.recordNativeEffects(parentLead.id, 'settled', 'native_work_drained')
      for (const delId of [delA.delegationId, delB.delegationId]) {
        const started = f.repo.beginDelegatedSpecialistRun({
          delegationId: delId,
          authorization: { mode: 'auto', isGitRepo: true },
        })
        if (!started.ok) throw new Error(`Expected specialist start ok: ${started.reason}`)
        f.repo.applyEvent(f.sessionId, started.run.id, {
          type: 'turn.completed',
          agentId: advisor.agentId,
          turnId: `spec:${started.run.id}`,
          outcome: 'completed',
        })
        f.repo.recordNativeEffects(started.run.id, 'settled', 'native_work_drained')
        f.repo.settleDelegatedSpecialistRun({
          delegationId: delId,
          status: 'completed',
          outcomeKind: 'done',
          resultSummary: `Done ${delId}`,
          expectedSpecialistRunId: started.run.id,
        })
      }

      // 4. Automatic (non-manualRetry) write Lead resumption MUST succeed without `background_work_unconfirmed`!
      const coreObj: unknown = Reflect.get(f.flow, 'core')
      const delegationsObj: unknown =
        coreObj && typeof coreObj === 'object' ? Reflect.get(coreObj, 'delegations') : undefined
      const executionObj: unknown =
        delegationsObj && typeof delegationsObj === 'object'
          ? Reflect.get(delegationsObj, 'execution')
          : undefined
      const resumeFn: unknown =
        executionObj && typeof executionObj === 'object'
          ? Reflect.get(executionObj, 'resumeLeadAfterDelegation')
          : undefined
      if (typeof resumeFn !== 'function') {
        throw new Error('Expected resumeLeadAfterDelegation on execution coordinator')
      }
      const resumed: unknown = await Promise.resolve(
        Reflect.apply(resumeFn, executionObj, [delA.delegationId]),
      )
      expect(resumed).toBe(true)
      await f.waitIdle()

      const finalA = f.repo.getRoleDelegation(delA.delegationId)!
      const finalB = f.repo.getRoleDelegation(delB.delegationId)!
      expect(finalA.resumeFailureReason).toBeNull()
      expect(finalB.resumeFailureReason).toBeNull()
      expect(finalA.resumeLeadRunId).toBeTruthy()
      expect(finalB.resumeLeadRunId).toBe(finalA.resumeLeadRunId)
      expect(f.repo.findRun(finalA.resumeLeadRunId!)).toMatchObject({
        status: 'completed',
        turnWriteAccess: 'write',
        nativeEffectsState: 'settled',
      })
      // Historical interrupted row retains honest physical fact (`unknown` + `retained`).
      expect(f.repo.findRun(interrupted.id)).toMatchObject({
        nativeEffectsState: 'unknown',
        controlDisposition: 'retained',
      })
    } finally {
      await f.dispose()
    }
  })

  it('pre-dispatch agent_process_crash projects warn start_failed notice with reason, returns composer input, and preserves DelegationResumeRecoveryBar until an accepted run', async () => {
    const f = await createModule2Fixture('codex')
    try {
      // 1. Complete an initial Lead turn + delegation whose automatic Lead resumption fails.
      expect(enCatalog['conversation.notice.start_failed']).toContain(
        'couldn’t start before sending',
      )
      expect(zhHansCatalog['conversation.notice.start_failed']).toContain('启动失败')

      const send1 = await f.send('Start work with advisor')
      expect(send1.ok).toBe(true)
      await f.waitIdle()

      // 1b. Run a Lead turn that enqueues an advisor delegation, completes Lead + advisor, then fails Lead auto-resume.
      const parentRun = f.repo.beginRun({
        sessionId: f.sessionId,
        clientMessageId: randomUUID(),
        content: 'Ask advisor to review shortcuts',
        commentIds: [],
        expectedCommentsRevision: f.repo.read(f.sessionId).commentsRevision,
        agentId: 'codex',
        settingsRevision: 1,
        model: null,
        effort: null,
      }).run
      const advisor = f.db.sessionRepository
        .find(f.sessionId)!
        .settings.roles.find((r) => r.slug === 'advisor')!
      const del = f.repo.enqueueRoleDelegation({
        sessionId: f.sessionId,
        parentRunId: parentRun.id,
        rootUserMessageId: parentRun.userMessageId,
        nativeCallId: 'call-pre-dispatch-1',
        roleSlug: advisor.slug,
        goal: 'Review shortcuts',
        doneCriteria: 'Provide findings',
        brief: 'Inspect shortcut handling',
      })
      if (!del.ok) throw new Error(`Expected delegation enqueue ok: ${del.code}`)
      f.repo.applyEvent(f.sessionId, parentRun.id, {
        type: 'turn.completed',
        agentId: 'codex',
        turnId: `lead:${parentRun.id}`,
        outcome: 'completed',
      })
      f.repo.recordNativeEffects(parentRun.id, 'settled', 'native_work_drained')
      const startedSpec = f.repo.beginDelegatedSpecialistRun({
        delegationId: del.delegationId,
        authorization: { mode: 'auto', isGitRepo: true },
      })
      if (!startedSpec.ok) throw new Error('Expected specialist start')
      f.repo.applyEvent(f.sessionId, startedSpec.run.id, {
        type: 'turn.completed',
        agentId: advisor.agentId,
        turnId: `spec:${startedSpec.run.id}`,
        outcome: 'completed',
      })
      f.repo.recordNativeEffects(startedSpec.run.id, 'settled', 'native_work_drained')
      f.repo.settleDelegatedSpecialistRun({
        delegationId: del.delegationId,
        status: 'completed',
        outcomeKind: 'done',
        resultSummary: 'Findings ready',
        expectedSpecialistRunId: startedSpec.run.id,
      })
      f.repo.pausePlanOnDelegationResumeFailure({
        delegationId: del.delegationId,
        reason: 'Windows process ownership could not be confirmed.',
      })
      expect(f.repo.getRoleDelegation(del.delegationId)?.resumeFailedAt).toBeTruthy()

      // 2. User sends "继续" while Codex fails pre-dispatch with agent_process_crash.
      fakeAdapterState.nextRejectBeforeDispatch = true
      fakeAdapterState.nextError = new AgentExecutionError(
        'agent_process_crash',
        'Windows process ownership could not be confirmed.',
        true,
      )
      const send2 = await f.send('继续')
      expect(send2.ok).toBe(true)
      await f.waitIdle()

      // 2a. Issue projects warn `conversation.notice.start_failed` AND preserves single-sentence reason.
      const loadedAfterFail = await f.flow.load({ scope: 'messages', sessionId: f.sessionId })
      if (!loadedAfterFail.ok || loadedAfterFail.value.scope !== 'messages')
        throw new Error('Expected messages page')
      const pageAfterFail = loadedAfterFail.value
      const leadIssue = pageAfterFail.header.sessionIssues?.agents.find(
        (item) => (item.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID,
      )
      expect(leadIssue).toMatchObject({
        phase: 'notice',
        noticeTone: 'warn',
        titleKey: 'conversation.notice.start_failed',
        titleParams: { agent: 'Codex' },
        reason: 'Windows process ownership could not be confirmed.',
        inputDisposition: 'not_submitted',
        action: 'none',
      })

      // 2b. Unsent "继续" input was returned to composer (no orphan visible user bubble).
      expect(
        pageAfterFail.messages.some(
          (entry) =>
            entry.kind === 'complete' &&
            entry.message.role === 'user' &&
            entry.message.content === '继续',
        ),
      ).toBe(false)
      expect(pageAfterFail.header.rebuildInputRecovery).toMatchObject({
        state: 'pending',
        agentId: 'codex',
      })
      const claimedDraft = f.flow.resolveReturnedInput({
        sessionId: f.sessionId,
        operationId: pageAfterFail.header.rebuildInputRecovery!.operationId,
        action: 'claim',
        expectedGeneration: pageAfterFail.header.rebuildInputRecovery!.bindingGeneration,
        expectedCommentsRevision: pageAfterFail.header.commentsRevision,
      })
      expect(claimedDraft.ok).toBe(true)
      if (!claimedDraft.ok) throw new Error('Expected returned input claim ok')
      expect(claimedDraft.value.rebuildInputRecovery?.state).toBe('installed')

      // 2c. DelegationResumeRecoveryBar (`resumeFailedAt`) was NOT wiped by the unstarted send!
      const delAfterFail = f.repo.getRoleDelegation(del.delegationId)!
      expect(delAfterFail.resumeFailedAt).toBeTruthy()

      // 2d. Clicking "Resume Lead" (`retryDelegationResume`) MUST STILL SUCCEED despite the unstarted failed run!
      const retryOutcome = f.repo.retryDelegationResume({
        sessionId: f.sessionId,
        delegationId: del.delegationId,
      })
      expect(retryOutcome.action).toBe('retried')

      // Re-stamp failure to verify step 3: once a new user send IS accepted, stale resumeFailedAt clears.
      f.repo.pausePlanOnDelegationResumeFailure({
        delegationId: del.delegationId,
        reason: 'Transient Lead failure',
      })
      expect(f.repo.getRoleDelegation(del.delegationId)?.resumeFailedAt).toBeTruthy()

      const send3 = await f.send('Move on now')
      expect(send3.ok).toBe(true)
      await f.waitIdle()
      expect(f.repo.getRoleDelegation(del.delegationId)?.resumeFailedAt).toBeNull()
    } finally {
      await f.dispose()
    }
  })
})
