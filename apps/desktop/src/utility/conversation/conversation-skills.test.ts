import { randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { AgentRunInput } from '@pact/agent-runtime'
import type { ConversationSendInput, NormalizedAgentEvent, RuntimeAgentId } from '@pact/contracts'

import { defaultBuiltInAdvisorRole } from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'

import { ProjectFileReader } from '../project-file/project-file-reader.js'
import { RuntimePreparation } from '../runtime-preparation/runtime-preparation.js'
import { overlaps, workspaceIdentity } from '../session-workspace/workspace-identity'
import { runDirectoryWorker } from '../workspace-changes/directory-worker.test-support.js'
import { Conversation } from './conversation.js'
import { nativeSkillCatalog } from './native-skill-catalog.js'

type Record = Parameters<typeof nativeSkillCatalog>[3][number]
const native = vi.hoisted(() => ({
  records: { codex: [] as Record[], claude: [] as Record[], agy: [] as Record[] },
  inputs: [] as AgentRunInput[],
  discoveries: [] as AbortSignal[],
  blocked: undefined as Promise<void> | undefined,
}))

function adapter(id: RuntimeAgentId) {
  return class {
    readonly id = id
    async probe() {
      return { id, available: true }
    }
    async discoverSkills(cwd: string, signal: AbortSignal) {
      if (native.discoveries.length >= 32) throw new Error('Fixture discovery bound exceeded')
      native.discoveries.push(signal)
      if (native.blocked) {
        let abort!: () => void
        try {
          await Promise.race([
            native.blocked,
            new Promise<void>((_resolve, reject) => {
              abort = () => reject(new Error('Owned discovery cancelled'))
              signal.addEventListener('abort', abort, { once: true })
              if (signal.aborted) abort()
            }),
          ])
        } finally {
          signal.removeEventListener('abort', abort)
        }
      }
      return nativeSkillCatalog(id, cwd, process.execPath, native.records[id])
    }
    async *run(input: AgentRunInput): AsyncGenerator<NormalizedAgentEvent> {
      if (native.inputs.length >= 8) throw new Error('Fixture input bound exceeded')
      native.inputs.push(input)
      yield { agentId: id, type: 'session.started', nativeSessionId: input.runId }
      yield {
        agentId: id,
        type: 'text.completed',
        turnId: input.runId,
        outputId: 'owned-answer',
        text: 'Owned answer',
      }
      yield { agentId: id, type: 'turn.completed', turnId: input.runId, outcome: 'completed' }
      input.host?.effects?.reportNativeEffects?.({
        runId: input.runId,
        generation: input.nativeGeneration!,
        state: 'settled',
      })
    }
    async dispose() {}
  }
}
vi.mock('./codex-agent-adapter.js', () => ({ CodexAgentAdapter: adapter('codex') }))
vi.mock('./claude-agent-adapter.js', () => ({ ClaudeAgentAdapter: adapter('claude') }))

const owned: Array<{ db?: PactDatabase; conversation?: Conversation; directory: string }> = []
beforeEach(() => {
  native.inputs.length = 0
  native.discoveries.length = 0
  native.blocked = undefined
})
afterEach(async () => {
  await Promise.all(
    owned.splice(0).map(async (value) => {
      try {
        await value.conversation?.dispose()
      } finally {
        try {
          value.db?.close()
        } finally {
          await rm(value.directory, { recursive: true, force: true })
        }
      }
    }),
  )
  vi.restoreAllMocks()
})

async function fixture(staleWriter = false) {
  if (owned.length !== 0) throw new Error('Each admission test owns one fixture')
  const directory = await mkdtemp(join(tmpdir(), 'pact-skill-admission-'))
  const owner: (typeof owned)[number] = { directory }
  owned.push(owner)
  const db = await PactDatabase.open({
    filePath: ':memory:',
    migrationsFolder: resolve(import.meta.dirname, '../../../../../packages/persistence/drizzle'),
  })
  owner.db = db
  const sessionId = randomUUID(),
    projectId = randomUUID(),
    createdAt = '2026-10-07T00:00:00.000Z'
  await Promise.all(
    (['codex', 'claude'] as const).map(async (agentId) => {
      const folder = join(directory, agentId)
      await mkdir(folder)
      const path = join(folder, 'SKILL.md')
      await writeFile(path, `# ${agentId} definition\n`)
      native.records[agentId] = [
        { name: 'x', description: `${agentId} definition`, scope: 'user', path },
      ]
    }),
  )
  db.projectCatalogRepository.add({
    id: projectId,
    name: 'Owned Skills',
    directoryPath: directory,
    kind: 'directory',
    createdAt,
  })
  db.sessionRepository.create(
    { id: sessionId, projectId, title: 'Owned Skills', createdAt },
    {
      lead: { agentId: 'codex', model: null, effort: null },
      roles: [defaultBuiltInAdvisorRole('claude')],
    },
  )
  const preparation = new RuntimePreparation(db.runtimePreparationRepository)
  vi.spyOn(preparation, 'findRecoveryExecutable').mockResolvedValue(process.execPath)
  vi.spyOn(preparation, 'inspectReadiness').mockResolvedValue({
    ok: true,
    value: {
      firstUse: false,
      agents: [
        {
          agentId: 'codex',
          executablePath: process.execPath,
          state: 'ready',
          checkedAt: createdAt,
        },
        {
          agentId: 'claude',
          executablePath: process.execPath,
          state: 'ready',
          checkedAt: createdAt,
        },
      ],
    },
  })
  const siblingId = randomUUID()
  if (staleWriter) {
    db.sessionRepository.create(
      { id: siblingId, projectId, title: 'Claude', createdAt },
      {
        lead: { agentId: 'claude', model: null, effort: null },
        roles: [defaultBuiltInAdvisorRole('codex')],
      },
    )
    const repo = db.conversationRepository
    const prior = repo.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'interrupted edit',
      agentId: 'codex',
      settingsRevision: 1,
      model: null,
      effort: null,
      commentIds: [],
      expectedCommentsRevision: 0,
    }).run
    repo.recordNativeEffects(prior.id, 'pending')
    const lease = repo.writes.acquire(
      { ...workspaceIdentity(directory), sessionId, recording: false },
      overlaps,
      5,
      () => false,
    )
    if (lease.kind !== 'acquired') throw Error('Expected a stale lease')
    repo.writes.bind(lease.token, sessionId, prior.id)
  }
  const conversation = new Conversation(
    db.conversationRepository,
    db.sessionRepository,
    db.projectCatalogRepository,
    preparation,
    new ProjectFileReader(db.sessionRepository, db.projectCatalogRepository, runDirectoryWorker),
  )
  owner.conversation = conversation
  const input = (content: string): ConversationSendInput => ({
    sessionId,
    clientMessageId: randomUUID(),
    content,
    expectedCommentsRevision: 0,
    commentIds: [],
  })
  const catalog = async (
    agentId: RuntimeAgentId = 'codex',
    refresh = false,
    generation?: string,
  ) => {
    const result = await conversation.readSkillCatalog({
      sessionId,
      agentId,
      query: '',
      offset: 0,
      refresh,
      ...(generation ? { generation } : {}),
    })
    if (!result.ok) throw new Error(result.error.message)
    return result.value
  }
  return { db, conversation, directory, sessionId, siblingId, input, catalog }
}

describe('Skill admission through Conversation', () => {
  it('admits both same-checkout Leads including Claude Skill after recovering a stale writer', async () => {
    const f = await fixture(true)
    const repo = f.db.conversationRepository
    const prior = repo.latestAgentRun(f.sessionId, 'codex')!
    expect(prior.nativeEffectsState).toBe('unknown')
    expect(repo.writes.owners()).toHaveLength(0)
    expect((await f.conversation.send({ ...f.input('/x audit'), sessionId: f.siblingId })).ok).toBe(
      true,
    )
    await vi.waitFor(() => expect(native.inputs).toHaveLength(1))
    await vi.waitFor(() => expect(f.conversation.diagnostics().activeExecutions).toBe(0))
    expect(native.inputs[0]).toMatchObject({
      turnWriteAccess: 'write',
      strictFrozenReadOnly: false,
      promptEnvelope: {
        skillInvocation: { arguments: 'audit', bindings: [{ agentId: 'claude' }] },
      },
    })
    expect(
      await f.conversation.send({
        ...f.input('Continue'),
        expectedCommentsRevision: repo.read(f.sessionId).commentsRevision,
      }),
    ).toMatchObject({ ok: true })
    await vi.waitFor(() => expect(native.inputs).toHaveLength(2))
    expect(native.inputs[1]).toMatchObject({
      turnWriteAccess: 'write',
      strictFrozenReadOnly: false,
    })
    expect(repo.findRun(prior.id)?.nativeEffectsState).toBe('unknown')
  })

  it('rejects a later stale repeated selection before persisting or dispatching input', async () => {
    const f = await fixture(),
      page = await f.catalog()
    const entry = page.skills[0]!
    const result = await f.conversation.send({
      ...f.input('/x /x task'),
      skills: [
        { id: entry.id, name: 'x', agentId: 'codex', start: 0, end: 2 },
        { id: 'b'.repeat(64), name: 'x', agentId: 'codex', start: 3, end: 5 },
      ],
    })
    expect(result).toMatchObject({ ok: false })
    expect(native.inputs).toHaveLength(0)
    expect(f.db.conversationRepository.latestAgentRun(f.sessionId, 'codex')).toBeUndefined()
  })

  it('rejects retired @all Skill sends before creating any User input', async () => {
    const f = await fixture()
    const result = await f.conversation.send(f.input('/x @all task\nnext line'))
    expect(result).toMatchObject({ ok: false })
    expect(native.inputs).toHaveLength(0)
    expect(f.db.conversationRepository.read(f.sessionId).messages).toHaveLength(0)
  })

  it('freezes native skill invocation definition for an explicit target role', async () => {
    const f = await fixture()
    const result = await f.conversation.send(f.input('/x @advisor task\nnext line'))
    expect(result.ok).toBe(true)
    await vi.waitFor(() => expect(native.inputs).toHaveLength(1))
    const invocation = native.inputs[0]!.promptEnvelope.skillInvocation!
    expect(invocation.arguments).toBe('task\nnext line')
    expect(invocation.bindings.map((entry) => [entry.agentId, entry.description])).toEqual([
      ['claude', 'claude definition'],
    ])
    const message = f.db.conversationRepository
      .read(f.sessionId)
      .messages.find((entry) => entry.role === 'user')!
    expect(f.db.conversationRepository.skillInvocation(message.id)).toEqual(invocation)
  })

  it('preserves an unchanged catalog generation on a refresh but fences changed definitions', async () => {
    const f = await fixture(),
      first = await f.catalog()
    expect((await f.catalog('codex', true, first.generation)).generation).toBe(first.generation)
    native.records.codex[0]!.description = 'changed definition'
    const result = await f.conversation.readSkillCatalog({
      sessionId: f.sessionId,
      agentId: 'codex',
      query: '',
      offset: 0,
      refresh: true,
      generation: first.generation,
    })
    expect(result).toMatchObject({ ok: false, error: { code: 'CONFLICT' } })
    expect((await f.catalog()).skills[0]?.id).not.toBe(first.skills[0]?.id)
    expect(native.inputs).toHaveLength(0)
  })

  it('reads only the advertised document and returns truthful unavailability without invoking a model', async () => {
    const f = await fixture(),
      page = await f.catalog()
    const document = await f.conversation.readSkillDocument({
      sessionId: f.sessionId,
      agentId: 'codex',
      skillId: page.skills[0]!.id,
      requestId: randomUUID(),
    })
    expect(document).toMatchObject({
      ok: true,
      value: { status: 'available', content: '# codex definition\n' },
    })
    delete native.records.claude[0]!.path
    const claude = await f.catalog('claude')
    expect(
      await f.conversation.readSkillDocument({
        sessionId: f.sessionId,
        agentId: 'claude',
        skillId: claude.skills[0]!.id,
        requestId: randomUUID(),
      }),
    ).toMatchObject({
      ok: true,
      value: { status: 'unavailable', reason: 'native_document_not_exposed' },
    })
    expect(native.inputs).toHaveLength(0)
  })

  it('requires a background reservation before an independent reader can outlive its Send', async () => {
    const f = await fixture()
    const core: import('./conversation-runtime-core').ConversationRuntimeCore = Reflect.get(
      f.conversation,
      'core',
    )
    const blocked = Promise.withResolvers<void>(),
      controller = new AbortController()
    native.blocked = blocked.promise
    const send = core.skills.skillBindings(f.sessionId, 'codex', controller.signal, false, true)
    await vi.waitFor(() => expect(native.discoveries).toHaveLength(1))
    const owner = [...core.skillDiscoveries.values()][0]!
    vi.spyOn(core.gate, 'backgroundOperationCount').mockReturnValueOnce(8)
    await expect(core.skills.skillBindings(f.sessionId, 'codex')).rejects.toThrow(/busy/)
    expect(owner.independent).toBe(false)
    const joined = core.skills.skillBindings(f.sessionId, 'codex')
    expect(core.gate.backgroundOperationCount()).toBe(1)
    controller.abort()
    await expect(send).rejects.toThrow(/cancelled/)
    expect(core.gate.backgroundOperationCount()).toBe(1)
    const wake = vi.spyOn(core.collaboration, 'schedulePendingRoutedContinuations')
    blocked.resolve()
    await joined
    expect(core.gate.backgroundOperationCount()).toBe(0)
    expect(wake).toHaveBeenCalled()
  })
  it('cancels discovery, releases its signal, and permits a fresh metadata read', async () => {
    const f = await fixture(),
      blocked = Promise.withResolvers<void>()
    native.blocked = blocked.promise
    const read = f.conversation.readSkillCatalog({
      sessionId: f.sessionId,
      agentId: 'codex',
      query: '',
      offset: 0,
      refresh: false,
    })
    await vi.waitFor(() => expect(native.discoveries).toHaveLength(1))
    const core: import('./conversation-runtime-core').ConversationRuntimeCore = Reflect.get(
      f.conversation,
      'core',
    )
    const wake = vi.spyOn(core.collaboration, 'schedulePendingRoutedContinuations')
    expect([...core.skillDiscoveries.values()][0]?.independent).toBe(true)
    f.conversation.cancelSkillCatalog(f.sessionId)
    expect((await read).ok).toBe(false)
    expect(native.discoveries[0]?.aborted).toBe(true)
    blocked.resolve()
    native.blocked = undefined
    // Logical cancellation precedes physical actor settlement. Let its Promise cleanup finish.
    await new Promise<void>((done) => setImmediate(done))
    expect(wake).toHaveBeenCalled()
    expect((await f.catalog()).skills.map((entry) => entry.name)).toEqual(['x'])
    expect(native.inputs).toHaveLength(0)
  })

  it('R16: blocks Claude native /skill pre-send on askOnly and /plan while keeping ordinary roleReadOnly @advisor and Pact Universal Skills working', async () => {
    const f = await fixture(false)
    const claudeLeadSessionId = randomUUID()
    const projectId = f.db.sessionRepository.find(f.sessionId)!.projectId
    f.db.sessionRepository.create(
      {
        id: claudeLeadSessionId,
        projectId,
        title: 'Claude Lead',
        createdAt: '2026-10-07T00:00:00.000Z',
      },
      {
        lead: { agentId: 'claude', model: null, effort: null },
        roles: [defaultBuiltInAdvisorRole('codex')],
      },
    )
    const claudeCatalog = await f.catalog('claude')
    const claudeSkill = claudeCatalog.skills[0]!

    // 1. Ordinary roleReadOnly (@advisor on Claude) STILL allows Claude native /skill!
    const roleRoReply = await f.conversation.send({
      ...f.input('@advisor /x inspect status'),
      skills: [
        {
          agentId: 'claude',
          id: claudeSkill.id,
          name: claudeSkill.name,
          start: '@advisor '.length,
          end: '@advisor /x'.length,
        },
      ],
    })
    expect(roleRoReply.ok).toBe(true)
    await vi.waitFor(() => expect(native.inputs).toHaveLength(1))
    await vi.waitFor(() => expect(f.conversation.diagnostics().activeExecutions).toBe(0))
    expect(native.inputs[0]?.promptEnvelope.skillInvocation?.bindings[0]?.agentId).toBe('claude')
    expect(native.inputs[0]?.promptEnvelope.skillInvocation?.bindings[0]?.name).toBe('x')

    // 2. Mixed /review + Claude native /x targeting @advisor (Claude) rejects pre-send and preserves draft.
    const reviewReply = await f.conversation.send({
      ...f.input('/review /x explain this'),
      skills: [
        {
          agentId: 'claude',
          id: claudeSkill.id,
          name: claudeSkill.name,
          start: '/review '.length,
          end: '/review /x'.length,
        },
      ],
    })
    expect(reviewReply).toMatchObject({
      ok: false,
      error: { message: expect.stringMatching(/Claude native Skills are unavailable/u) },
    })
    expect(native.inputs).toHaveLength(1)

    // 3. Mixed /plan + Claude native /x on Claude Lead rejects pre-send and preserves draft (0 runs dispatched).
    const planReply = await f.conversation.send({
      ...f.input('/plan /x audit'),
      sessionId: claudeLeadSessionId,
      skills: [
        {
          agentId: 'claude',
          id: claudeSkill.id,
          name: claudeSkill.name,
          start: '/plan '.length,
          end: '/plan /x'.length,
        },
      ],
    })
    expect(planReply).toMatchObject({
      ok: false,
      error: { message: expect.stringMatching(/Claude native Skills are unavailable/u) },
    })
    expect(native.inputs).toHaveLength(1)

    // 4. Direct prepareSkillInvocation with rejectNativeSkillAgents blocks Claude native skill
    //    but allows a frozen Pact Universal Skill without native bindings.
    const core: import('./conversation-runtime-core').ConversationRuntimeCore = Reflect.get(
      f.conversation,
      'core',
    )
    await expect(
      core.skills.prepareSkillInvocation(
        {
          sessionId: f.sessionId,
          content: '/x test',
          skills: [{ agentId: 'claude', id: claudeSkill.id, name: 'x', start: 0, end: 2 }],
        },
        ['claude'],
        new AbortController().signal,
        { rejectNativeSkillAgents: new Set(['claude']) },
      ),
    ).rejects.toThrow(/Claude native Skills are unavailable/u)

    const frozenUniversal = {
      version: 'pact-universal-v1' as const,
      entries: [
        {
          scope: 'global' as const,
          id: 'a'.repeat(64),
          name: 'u-skill',
          contentHash: 'a'.repeat(64),
          body: '# Universal',
        },
      ],
    }
    const universalPrepared = await core.skills.prepareSkillInvocation(
      {
        sessionId: f.sessionId,
        content: '/u-skill run',
        skills: [
          {
            origin: 'universal',
            scope: 'global',
            id: 'a'.repeat(64),
            name: 'u-skill',
            start: 0,
            end: 8,
          },
        ],
      },
      ['claude'],
      new AbortController().signal,
      { frozenUniversal, rejectNativeSkillAgents: new Set(['claude']) },
    )
    expect(universalPrepared?.version).toBe('pact-universal-v1')

    // 5. Real askOnly on an active collaboration task rejects Claude native /x pre-send (via prepareSkillInvocation,
    //    not prefix.error!) for BOTH explicit selection and bare /x token, while Side Chat on Claude STILL allows /x.
    const activePlan = await f.conversation.send({
      ...f.input('/plan outline architecture'),
      sessionId: claudeLeadSessionId,
    })
    expect(activePlan.ok).toBe(true)
    await vi.waitFor(() => expect(native.inputs).toHaveLength(2))
    await vi.waitFor(() => expect(f.conversation.diagnostics().activeExecutions).toBe(0))
    const taskState = f.db.conversationRepository.collaboration(claudeLeadSessionId)!
    expect(taskState.stage).toBe('plan')

    const askOnlyExplicit = await f.conversation.send({
      ...f.input('/x clarify'),
      sessionId: claudeLeadSessionId,
      askOnly: { taskId: taskState.id, expectedRevision: taskState.revision },
      skills: [
        {
          agentId: 'claude',
          id: claudeSkill.id,
          name: claudeSkill.name,
          start: 0,
          end: 2,
        },
      ],
    })
    expect(askOnlyExplicit).toMatchObject({
      ok: false,
      error: { message: expect.stringMatching(/Claude native Skills are unavailable/u) },
    })
    const askOnlyBare = await f.conversation.send({
      ...f.input('/x clarify bare'),
      sessionId: claudeLeadSessionId,
      askOnly: { taskId: taskState.id, expectedRevision: taskState.revision },
    })
    expect(askOnlyBare).toMatchObject({
      ok: false,
      error: { message: expect.stringMatching(/Claude native Skills are unavailable/u) },
    })
    expect(native.inputs).toHaveLength(2)

    // 6. Ordinary Side Chat on Claude STILL allows Claude native /x!
    const sideChatId = f.db.conversationRepository.createSideChat({
      operationId: randomUUID(),
      parentSessionId: claudeLeadSessionId,
      origin: 'btw',
    }).sideChat.id
    const sideChatSend = await f.conversation.send({
      ...f.input('/x quick side check'),
      sessionId: sideChatId,
      skills: [
        {
          agentId: 'claude',
          id: claudeSkill.id,
          name: claudeSkill.name,
          start: 0,
          end: 2,
        },
      ],
    })
    expect(sideChatSend.ok).toBe(true)
    await vi.waitFor(() => expect(native.inputs).toHaveLength(3))
    await vi.waitFor(() => expect(f.conversation.diagnostics().activeExecutions).toBe(0))
    expect(native.inputs[2]?.promptEnvelope.skillInvocation?.bindings[0]?.name).toBe('x')
  })
})
