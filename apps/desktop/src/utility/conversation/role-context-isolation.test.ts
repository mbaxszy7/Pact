import { eq } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { AgentAdapter, AgentPromptEnvelope, AgentRunInput } from '@pact/agent-runtime'
import type { ConversationPatch, NormalizedAgentEvent } from '@pact/contracts'

import { BUILTIN_ADVISOR_ROLE_ID, defaultBuiltInAdvisorRole, LEAD_ROLE_ID } from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'
import { agentEventJournal, nativeAgentContexts } from '@pact/persistence/schema'

import { ProjectFileReader } from '../project-file/project-file-reader.js'
import { RuntimePreparation } from '../runtime-preparation/runtime-preparation.js'
import { runDirectoryWorker } from '../workspace-changes/directory-worker.test-support.js'
import { AgentExecutionError } from './agent-execution-error.js'
import { ConversationRuntimeCore } from './conversation-runtime-core.js'
import { Conversation } from './conversation.js'
import { USER_FACING_REPLY_REMINDER } from './coordinators/role-delegation-prompt'

const migrationsFolder = resolve(import.meta.dirname, '../../../../../packages/persistence/drizzle')

const mockAdapterState = vi.hoisted(() => ({
  calls: [] as Array<{
    runId: string
    nativeSessionId?: string | undefined
    turnWriteAccess?: 'read_only' | 'write' | undefined
    roleInstructions?: string | undefined
    envelope: AgentPromptEnvelope
  }>,
  preflightCalls: [] as Array<{
    runId: string
    turnWriteAccess?: 'read_only' | 'write' | undefined
    roleInstructions?: string | undefined
  }>,
  nextBehavior: 'complete' as 'complete' | 'fail_not_sent',
}))

class FakeSingleCliAdapter implements AgentAdapter {
  readonly id = 'claude' as const
  readonly executorId = randomUUID()

  async probe() {
    return { id: 'claude' as const, available: true, version: '2.0.0' }
  }

  preflightPrompt(input: AgentRunInput): void {
    mockAdapterState.preflightCalls.push({
      runId: input.runId,
      turnWriteAccess: input.turnWriteAccess,
      roleInstructions: input.roleInstructions,
    })
  }

  async rebuildNativeContext(): Promise<never> {
    throw new Error('Lead rebuild MUST NOT be invoked during cold run recovery.')
  }

  async *run(input: AgentRunInput, _signal: AbortSignal): AsyncIterable<NormalizedAgentEvent> {
    mockAdapterState.calls.push({
      runId: input.runId,
      nativeSessionId: input.nativeSessionId,
      turnWriteAccess: input.turnWriteAccess,
      roleInstructions: input.roleInstructions,
      envelope: structuredClone(input.promptEnvelope),
    })
    const behavior = mockAdapterState.nextBehavior
    mockAdapterState.nextBehavior = 'complete'
    input.host?.lifecycle?.recordExecutor?.(this.executorId)
    if (behavior === 'fail_not_sent') {
      input.host?.lifecycle?.recordDispatch?.('rejected', undefined, this.executorId)
      input.host?.effects?.reportNativeEffects?.({
        runId: input.runId,
        generation: input.nativeGeneration ?? '',
        state: 'settled',
        reason: 'native_turn_not_started',
      })
      throw new AgentExecutionError('transient_transport', 'Simulated pre-dispatch error', true)
    }
    const nativeId = input.nativeSessionId ?? `native-session-${input.runId}`
    const turnId = `turn-${input.runId}`
    input.host?.lifecycle?.recordDispatch?.('possibly_sent', nativeId, this.executorId)
    yield {
      agentId: 'claude',
      type: 'session.started',
      nativeSessionId: nativeId,
    }
    input.host?.lifecycle?.recordDispatch?.('accepted', nativeId, this.executorId)
    yield {
      agentId: 'claude',
      type: 'turn.started',
      turnId,
    }
    if (input.promptEnvelope.collaboration?.stage === 'code_review') {
      input.host?.workflow?.recordReview?.({ verdict: 'accepted' })
    }
    yield {
      agentId: 'claude',
      type: 'text.completed',
      turnId,
      outputId: `out-${input.runId}`,
      text: `Reply for ${input.runId}`,
    }
    yield {
      agentId: 'claude',
      type: 'turn.completed',
      turnId,
      outcome: 'completed',
    }
    input.host?.effects?.reportNativeEffects?.({
      runId: input.runId,
      generation: input.nativeGeneration ?? '',
      state: 'settled',
      reason: 'native_work_drained',
    })
  }

  async dispose() {
    return undefined
  }
}

vi.mock('./claude-agent-adapter.js', () => ({
  ClaudeAgentAdapter: function MockClaudeAdapter() {
    return new FakeSingleCliAdapter()
  },
}))

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  mockAdapterState.calls.length = 0
  mockAdapterState.nextBehavior = 'complete'
  await Promise.all(cleanups.splice(0).map((fn) => fn()))
})

async function createSingleCliFixture() {
  const dir = await mkdtemp(join(tmpdir(), 'pact-role-iso-'))
  const db = await PactDatabase.open({
    filePath: join(dir, 'pact.sqlite'),
    migrationsFolder,
  })
  const now = new Date().toISOString()
  const projectId = randomUUID()
  const sessionId = randomUUID()
  db.projectCatalogRepository.add({
    id: projectId,
    name: 'Single CLI',
    kind: 'directory',
    directoryPath: dir,
    createdAt: now,
  })
  db.sessionRepository.create(
    { id: sessionId, projectId, title: 'Same-CLI Isolation', createdAt: now },
    {
      lead: { agentId: 'claude', model: null, effort: null },
      roles: [defaultBuiltInAdvisorRole('claude')],
    },
  )
  const runtimePreparation = new RuntimePreparation(db.runtimePreparationRepository)
  vi.spyOn(runtimePreparation, 'prepareEnvironment').mockResolvedValue(undefined)
  vi.spyOn(runtimePreparation, 'findRecoveryExecutable').mockResolvedValue(process.execPath)
  vi.spyOn(runtimePreparation, 'inspectReadiness').mockResolvedValue({
    ok: true,
    value: {
      firstUse: false,
      agents: [
        {
          agentId: 'claude',
          state: 'ready',
          executablePath: process.execPath,
          checkedAt: now,
        },
        { agentId: 'codex', state: 'missing', checkedAt: now },
      ],
    },
  })
  const patches: ConversationPatch[] = []
  const conversation = new Conversation(
    db.conversationRepository,
    db.sessionRepository,
    db.projectCatalogRepository,
    runtimePreparation,
    new ProjectFileReader(db.sessionRepository, db.projectCatalogRepository, runDirectoryWorker),
  )
  conversation.subscribe((patch) => patches.push(patch))
  cleanups.push(async () => {
    await conversation.dispose()
    db.close()
    await rm(dir, { recursive: true, force: true })
  })
  return { db, conversation, sessionId, patches, now, dir }
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    // oxlint-disable-next-line no-await-in-loop -- Polling test settle predicate.
    await new Promise((resolveWait) => setTimeout(resolveWait, 15))
  }
  throw new Error('Timed out waiting for condition')
}

describe('Single-CLI ephemeral cold run isolation and recovery', () => {
  it('keeps Lead native_agent_contexts and workspace sync watermark untouched across cold pre-dispatch failure and completion', async () => {
    const f = await createSingleCliFixture()
    const commentsRev = () => f.db.conversationRepository.read(f.sessionId).commentsRevision
    const leadSend = await f.conversation.send({
      sessionId: f.sessionId,
      clientMessageId: randomUUID(),
      content: 'Lead initial prompt',
      expectedCommentsRevision: commentsRev(),
      commentIds: [],
    })
    expect(leadSend.ok).toBe(true)
    await waitForCondition(() => {
      const ctx = f.db.conversationRepository.nativeContext(f.sessionId, 'claude', LEAD_ROLE_ID)
      return Boolean(ctx?.nativeSessionId && ctx.continuationState === 'ready')
    })
    const initialLeadCtx = f.db.drizzle
      .select()
      .from(nativeAgentContexts)
      .where(eq(nativeAgentContexts.sessionId, f.sessionId))
      .get()!
    expect(initialLeadCtx.roleId).toBe(LEAD_ROLE_ID)
    expect(initialLeadCtx.continuationState).toBe('ready')
    expect(initialLeadCtx.bindingGeneration).toBe(1)

    // Record an unseen workspace.checkpoint_restored sync event for Lead
    const restoreCheckpointId = randomUUID()
    f.db.drizzle
      .insert(agentEventJournal)
      .values({
        sessionId: f.sessionId,
        runId: `checkpoint_restore:${restoreCheckpointId}`,
        sequence: 500,
        eventType: 'workspace.checkpoint_restored',
        payload: JSON.stringify({
          checkpointId: restoreCheckpointId,
          appliedFileCount: 1,
          files: [{ path: 'src/index.ts', action: 'restore' }],
        }),
        createdAt: f.now,
      })
      .run()

    // (a) Cold @advisor /review run completing cleanly MUST receive Lead's turn in handoff AND NOT advance Lead's watermark
    const coldOkRes = await f.conversation.send({
      sessionId: f.sessionId,
      clientMessageId: randomUUID(),
      content: '/review first pass',
      expectedCommentsRevision: commentsRev(),
      commentIds: [],
    })
    if (!coldOkRes.ok) throw new Error(`coldOkRes failed: ${JSON.stringify(coldOkRes.error)}`)
    await waitForCondition(() => {
      const runs = f.db.conversationRepository.read(f.sessionId).runs
      const latest = runs.at(-1)
      return latest?.roleId === BUILTIN_ADVISOR_ROLE_ID && latest.status === 'completed'
    })
    await new Promise((resolveWait) => setTimeout(resolveWait, 30))

    // Verify 1-CLI cold @advisor received Lead's prior Q&A in handoffContext
    const coldOkCall = mockAdapterState.calls[1]!
    expect(coldOkCall.nativeSessionId).toBeUndefined()
    expect(coldOkCall.envelope.handoffContext?.map((entry) => entry.content)).toEqual(
      expect.arrayContaining(['Lead initial prompt']),
    )

    const afterCompleteCtxs = f.db.drizzle
      .select()
      .from(nativeAgentContexts)
      .where(eq(nativeAgentContexts.sessionId, f.sessionId))
      .all()
    expect(afterCompleteCtxs).toHaveLength(1)
    expect(afterCompleteCtxs[0]).toMatchObject({
      roleId: LEAD_ROLE_ID,
      state: 'active',
      continuationState: 'ready',
      nativeSessionId: initialLeadCtx.nativeSessionId,
      bindingGeneration: 1,
      workspaceSyncJournalSeq: initialLeadCtx.workspaceSyncJournalSeq,
      deliveredCutoffIdsJson: null,
    })

    // (b) Cold @advisor /review run failing with pre-dispatch rejection MUST NOT mutate Lead context
    mockAdapterState.nextBehavior = 'fail_not_sent'
    const completedTask = f.db.conversationRepository.collaboration(f.sessionId)
    const coldFailRes = await f.conversation.send({
      sessionId: f.sessionId,
      clientMessageId: randomUUID(),
      content: '/review failing pass',
      expectedCommentsRevision: commentsRev(),
      commentIds: [],
      ...(completedTask
        ? { replaceTask: { taskId: completedTask.id, revision: completedTask.revision } }
        : {}),
    })
    if (!coldFailRes.ok) throw new Error(`coldFailRes failed: ${JSON.stringify(coldFailRes.error)}`)
    await waitForCondition(() => {
      const runs = f.db.conversationRepository.read(f.sessionId).runs
      const latest = runs.at(-1)
      return latest?.roleId === BUILTIN_ADVISOR_ROLE_ID && latest.status === 'failed'
    })
    await new Promise((resolveWait) => setTimeout(resolveWait, 30))

    const afterFailCtxs = f.db.drizzle
      .select()
      .from(nativeAgentContexts)
      .where(eq(nativeAgentContexts.sessionId, f.sessionId))
      .all()
    expect(afterFailCtxs).toHaveLength(1)
    expect(afterFailCtxs[0]).toMatchObject({
      roleId: LEAD_ROLE_ID,
      state: 'active',
      continuationState: 'ready',
      nativeSessionId: initialLeadCtx.nativeSessionId,
      bindingGeneration: 1,
      workspaceSyncJournalSeq: initialLeadCtx.workspaceSyncJournalSeq,
      deliveredCutoffIdsJson: null,
    })

    // Complete the failed /review via Retry so no unfinished /review task intercepts the Lead turn;
    // the retried cold @advisor run MUST ALSO leave Lead's context and watermark untouched.
    const failedReviewTask = f.db.conversationRepository.collaboration(f.sessionId)!
    expect(failedReviewTask.status).toBe('failed')
    const retryRes = await f.conversation.actOnCollaboration({
      sessionId: f.sessionId,
      taskId: failedReviewTask.id,
      revision: failedReviewTask.revision,
      action: 'retry',
      clientMessageId: randomUUID(),
    })
    if (!retryRes.ok) {
      throw new Error(`retryRes failed: ${JSON.stringify(retryRes.error)}`)
    }
    await waitForCondition(() => {
      const task = f.db.conversationRepository.collaboration(f.sessionId)
      return task?.id === failedReviewTask.id && task.status === 'complete'
    })
    await new Promise((resolveWait) => setTimeout(resolveWait, 30))

    // Subsequent Lead run MUST still receive the unseen checkpoint_restored event!
    const callsBeforeLeadFollowup = mockAdapterState.calls.length
    const leadFollowup = await f.conversation.send({
      sessionId: f.sessionId,
      clientMessageId: randomUUID(),
      content: 'Lead follow-up after advisor runs',
      expectedCommentsRevision: commentsRev(),
      commentIds: [],
    })
    if (!leadFollowup.ok) {
      throw new Error(`leadFollowup failed: ${JSON.stringify(leadFollowup.error)}`)
    }
    await waitForCondition(() => mockAdapterState.calls.length > callsBeforeLeadFollowup)
    const leadFollowupCall = mockAdapterState.calls.at(-1)!
    expect(leadFollowupCall.nativeSessionId).toBe(initialLeadCtx.nativeSessionId)
    expect(leadFollowupCall.envelope.workspaceStateEvents).toEqual([
      expect.objectContaining({
        sequence: 500,
        kind: 'checkpoint_restored',
        checkpointId: restoreCheckpointId,
      }),
    ])
  })

  it('recovers an unconfirmed ephemeral_cold run via rebuildNativeContext without touching Lead native_agent_contexts', async () => {
    const f = await createSingleCliFixture()
    const leadSend = await f.conversation.send({
      sessionId: f.sessionId,
      clientMessageId: randomUUID(),
      content: 'Establish Lead binding',
      expectedCommentsRevision: 0,
      commentIds: [],
    })
    expect(leadSend.ok).toBe(true)
    await waitForCondition(() => {
      const ctx = f.db.conversationRepository.nativeContext(f.sessionId, 'claude', LEAD_ROLE_ID)
      return Boolean(ctx?.nativeSessionId && ctx.continuationState === 'ready')
    })
    const initialLead = f.db.conversationRepository.nativeContext(
      f.sessionId,
      'claude',
      LEAD_ROLE_ID,
    )!

    // Create an unconfirmed cold @advisor run in possibly_sent + nativeOutcome=null
    const cold = f.db.conversationRepository.beginRun({
      sessionId: f.sessionId,
      clientMessageId: randomUUID(),
      content: 'Unconfirmed cold review',
      expectedCommentsRevision: f.db.conversationRepository.read(f.sessionId).commentsRevision,
      commentIds: [],
      agentId: 'claude',
      roleId: BUILTIN_ADVISOR_ROLE_ID,
      roleSlug: 'advisor',
      roleDisplayName: 'Chief Advisor',
      roleCapability: 'read_only',
      rolePersistence: 'ephemeral_cold',
      turnWriteAccess: 'read_only',
      settingsRevision: 1,
      model: null,
      effort: null,
    })
    f.db.conversationRepository.recordDispatch(cold.run.id, 'possibly_sent')
    f.db.conversationRepository.failRun(
      cold.run.id,
      'unknown_delivery',
      'Interrupted mid-send',
      true,
    )
    expect(f.db.conversationRepository.nativeRecoveryBlocksInput(f.sessionId, 'strict')).toBe(true)

    f.db.conversationRepository.abandonColdUnacknowledgedRun({
      sessionId: f.sessionId,
      runId: cold.run.id,
      agentId: 'claude',
      abandon: true,
    })
    expect(f.db.conversationRepository.nativeRecoveryBlocksInput(f.sessionId, 'strict')).toBe(false)
    const contexts = f.db.conversationRepository.nativeContexts(f.sessionId)
    expect(contexts).toHaveLength(1)
    expect(contexts[0]).toMatchObject({
      roleId: LEAD_ROLE_ID,
      nativeSessionId: initialLead.nativeSessionId,
      bindingGeneration: 1,
      continuationState: 'ready',
    })
  })

  it('preserves frozen turnWriteAccess=read_only and roleInstructions across preflightPrompt and adapter.run for write-capable roles', async () => {
    const f = await createSingleCliFixture()
    const current = f.db.sessionRepository.find(f.sessionId)!
    const frontendRoleId = randomUUID()
    f.db.sessionRepository.saveSettings(f.sessionId, {
      lead: current.settings.lead,
      roles: [
        ...current.settings.roles,
        {
          id: frontendRoleId,
          slug: 'frontend',
          displayName: 'Frontend Engineer',
          specialty: 'UI architecture and styling',
          capability: 'write',
          isBuiltin: false,
          agentId: 'claude',
          model: null,
          effort: null,
          speed: 'native',
          instructions: 'Audit component boundaries strictly without editing files.',
          definitionRevision: 1,
          position: 1,
        },
      ],
    })
    const updated = f.db.sessionRepository.find(f.sessionId)!
    const createdFrontend = updated.settings.roles.find((r) => r.slug === 'frontend')!

    mockAdapterState.calls.length = 0
    mockAdapterState.preflightCalls.length = 0

    // Freeze an ephemeral read-only turn for a write-capable custom role (e.g. /review @frontend).
    const started = f.db.conversationRepository.beginRun({
      sessionId: f.sessionId,
      clientMessageId: randomUUID(),
      content: 'Read-only review by @frontend',
      expectedCommentsRevision: f.db.conversationRepository.read(f.sessionId).commentsRevision,
      commentIds: [],
      agentId: 'claude',
      roleId: createdFrontend.id,
      roleSlug: createdFrontend.slug,
      roleDisplayName: createdFrontend.displayName,
      roleCapability: 'write',
      rolePersistence: 'ephemeral_cold',
      turnWriteAccess: 'read_only',
      settingsRevision: updated.settingsRevision,
      model: null,
      effort: null,
    })

    // Dispatch directly through RunExecutor.execute for this frozen read_only run (without collaborationReadOnly).
    const core: unknown = Reflect.get(f.conversation, 'core')
    if (!(core instanceof ConversationRuntimeCore)) {
      throw new Error('Expected ConversationRuntimeCore on Conversation instance')
    }
    await core.executor.execute(
      started.run,
      {
        version: 'pact-agent-prompt-v1',
        sessionId: f.sessionId,
        message: { id: started.run.userMessageId, content: 'Read-only review by @frontend' },
        comments: [],
      },
      f.dir,
      updated.settings,
      { claude: process.execPath, codex: '', agy: '' },
    )

    expect(mockAdapterState.preflightCalls.at(-1)).toEqual({
      runId: started.run.id,
      turnWriteAccess: 'read_only',
      roleInstructions:
        'Audit component boundaries strictly without editing files.\n\nRead-only role boundary: do not modify repository files; write any temporary scratch files only under the system temp directory.' +
        '\n\n' +
        USER_FACING_REPLY_REMINDER,
    })
    expect(mockAdapterState.calls.at(-1)).toMatchObject({
      runId: started.run.id,
      turnWriteAccess: 'read_only',
      roleInstructions:
        'Audit component boundaries strictly without editing files.\n\nRead-only role boundary: do not modify repository files; write any temporary scratch files only under the system temp directory.' +
        '\n\n' +
        USER_FACING_REPLY_REMINDER,
    })
  })
})
