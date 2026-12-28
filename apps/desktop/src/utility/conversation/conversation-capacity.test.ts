import { sql } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

import type {
  ConversationSendInput,
  DefaultSessionSettings,
  RpcResult,
  RuntimePreparation,
} from '@pact/contracts'

import { defaultBuiltInAdvisorRole } from '@pact/contracts'
import { HandoffSourceUnavailableError, PactDatabase } from '@pact/persistence'

import * as utilityLog from '../../diagnostics/utility-log.js'
import { ProjectFileReader } from '../project-file/project-file-reader.js'
import { RuntimePreparation as RuntimePreparationOwner } from '../runtime-preparation/runtime-preparation.js'
import { runDirectoryWorker } from '../workspace-changes/directory-worker.test-support.js'
import { agyCapacityLimit, agyPoolKey } from './adapter-capacity.js'
import { AgentExecutionError } from './agent-execution-error.js'
import { ConversationRuntimeCore } from './conversation-runtime-core.js'
import { adapterKeyForRun, runAdapterSlotSuffix } from './conversation-types.js'
import { Conversation } from './conversation.js'

vi.mock('./codex-agent-adapter.js', () => ({
  CodexAgentAdapter: class {
    readonly id = 'codex' as const
    preflightPrompt(input: { promptEnvelope: { handoffContext?: Array<{ content: string }> } }) {
      if (
        input.promptEnvelope.handoffContext?.some(
          (entry) => entry.content === 'Reject in preflight',
        )
      )
        throw new AgentExecutionError('response_too_large', 'Codex transport is full.', false)
    }
    async *run(input: { runId: string }) {
      yield { agentId: 'codex', type: 'session.started', nativeSessionId: input.runId }
      yield {
        agentId: 'codex',
        type: 'turn.completed',
        turnId: input.runId,
        outcome: 'completed',
      }
    }
    async dispose() {
      return undefined
    }
  },
}))

const migrationsFolder = resolve(import.meta.dirname, '../../../../../packages/persistence/drizzle')
const createdAt = '2026-09-28T00:00:00.000Z'
const settings: DefaultSessionSettings = {
  lead: { agentId: 'codex', model: null, effort: null },
  roles: [defaultBuiltInAdvisorRole('claude')],
}

async function fixture() {
  const db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
  const projectId = randomUUID()
  db.projectCatalogRepository.add({
    id: projectId,
    name: 'Capacity',
    directoryPath: '/fixture',
    kind: 'git',
    createdAt,
  })
  const sessionIds = Array.from({ length: 13 }, () => randomUUID())
  sessionIds.forEach((sessionId, index) =>
    db.sessionRepository.create(
      { id: sessionId, projectId, title: `Session ${index}`, createdAt },
      settings,
    ),
  )
  const preparation = new RuntimePreparationOwner(db.runtimePreparationRepository)
  const conversation = new Conversation(
    db.conversationRepository,
    db.sessionRepository,
    db.projectCatalogRepository,
    preparation,
    new ProjectFileReader(db.sessionRepository, db.projectCatalogRepository, runDirectoryWorker),
  )
  const core: unknown = Reflect.get(conversation, 'core')
  if (!(core instanceof ConversationRuntimeCore)) throw Error('Missing runtime')
  return { db, conversation, preparation, sessionIds, core }
}

function sendInput(sessionId: string): ConversationSendInput {
  return {
    sessionId,
    clientMessageId: randomUUID(),
    content: 'One bounded request',
    expectedCommentsRevision: 0,
    commentIds: [],
  }
}

const unavailable: RpcResult<RuntimePreparation> = {
  ok: false,
  error: { code: 'RUNTIME_UNAVAILABLE', message: 'Fixture stopped preparation.' },
}
const ready: RpcResult<RuntimePreparation> = {
  ok: true,
  value: {
    firstUse: false,
    agents: [
      {
        agentId: 'claude',
        state: 'ready',
        executablePath: '/fixture/claude',
        checkedAt: createdAt,
      },
      {
        agentId: 'codex',
        state: 'ready',
        executablePath: '/fixture/codex',
        checkedAt: createdAt,
      },
    ],
  },
}

describe('App-wide Agent admission', () => {
  it('keeps both ordered @all answers visible under one User Message', async () => {
    const f = await fixture()
    try {
      const sessionId = f.sessionIds[0]!
      const drafts = f.db.conversationRepository.readPage({ scope: 'drafts', sessionId })
      if (drafts.scope !== 'drafts') throw new Error('Missing draft page')
      const first = f.db.conversationRepository.beginRun({
        ...sendInput(sessionId),
        expectedCommentsRevision: drafts.commentsRevision,
        agentId: 'codex',
        settingsRevision: 1,
        model: null,
        effort: null,
        route: { type: 'all' },
      })
      f.db.conversationRepository.applyEvent(sessionId, first.run.id, {
        agentId: 'codex',
        type: 'text.completed',
        turnId: 'primary-turn',
        outputId: 'primary-answer',
        text: 'Primary answer',
      })
      f.db.conversationRepository.applyEvent(sessionId, first.run.id, {
        agentId: 'codex',
        type: 'turn.completed',
        turnId: 'primary-turn',
        outcome: 'completed',
      })
      const second = f.db.conversationRepository.beginRoutedContinuation({
        sessionId,
        userMessageId: first.run.userMessageId,
        agentId: 'claude',
        settingsRevision: 1,
        model: null,
        effort: null,
        handoffSourceRefs: [],
      })
      f.db.conversationRepository.applyEvent(sessionId, second.run.id, {
        agentId: 'claude',
        type: 'text.completed',
        turnId: 'secondary-turn',
        outputId: 'secondary-answer',
        text: 'Secondary answer',
      })
      f.db.conversationRepository.applyEvent(sessionId, second.run.id, {
        agentId: 'claude',
        type: 'turn.completed',
        turnId: 'secondary-turn',
        outcome: 'completed',
      })
      const page = f.db.conversationRepository.readPage({ scope: 'messages', sessionId })
      if (page.scope !== 'messages') throw new Error('Missing message page')
      const answers = page.messages.filter((item) => item.message.role === 'assistant')
      expect(answers.map((item) => item.message.agentId)).toEqual(['codex', 'claude'])
      expect(
        answers.map((item) => ('content' in item.message ? item.message.content : '')),
      ).toEqual(['Primary answer', 'Secondary answer'])
      expect(
        new Set(answers.map((item) => `${item.message.replyToMessageId}:${item.message.agentId}`))
          .size,
      ).toBe(2)
    } finally {
      await f.conversation.dispose()
      f.db.close()
    }
  })

  it('blocks Send and every Comment mutation while Native Session recovery owns the Session', async () => {
    const f = await fixture()
    try {
      const sessionId = f.sessionIds[0]!
      const original = f.db.conversationRepository.beginRun({
        ...sendInput(sessionId),
        agentId: 'codex',
        settingsRevision: 1,
        model: null,
        effort: null,
      })
      for (const event of [
        { agentId: 'codex', type: 'session.started', nativeSessionId: 'missing-native' },
        { agentId: 'codex', type: 'turn.started', turnId: 'turn-1' },
        { agentId: 'codex', type: 'turn.completed', turnId: 'turn-1', outcome: 'completed' },
      ] as const)
        f.db.conversationRepository.applyEvent(sessionId, original.run.id, event)
      f.db.conversationRepository.setContinuation(sessionId, 'codex', 'checking')

      await expect(f.conversation.send(sendInput(sessionId))).resolves.toMatchObject({
        ok: false,
        error: { code: 'NATIVE_CONTEXT_RECOVERY_REQUIRED' },
      })
      await expect(
        f.conversation.saveCommentDraft({
          mode: 'create',
          sessionId,
          commentId: randomUUID(),
          expectedCommentsRevision: 0,
          body: 'Preserve this draft',
          anchor: {
            type: 'message',
            messageId: original.run.userMessageId,
            contentHash: 'not-read-while-locked',
            textBasis: 'markdown-visible-v2',
            startOffset: 0,
            endOffset: 3,
            quote: 'One',
          },
        }),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: 'NATIVE_CONTEXT_RECOVERY_REQUIRED' },
      })
      expect(
        f.conversation.removeCommentDraft({
          sessionId,
          commentId: randomUUID(),
          expectedCommentsRevision: 0,
        }),
      ).toMatchObject({
        ok: false,
        error: { code: 'NATIVE_CONTEXT_RECOVERY_REQUIRED' },
      })
    } finally {
      await f.conversation.dispose()
      f.db.close()
    }
  })

  it('refuses an oversized cross-Agent handoff before writing the new User Message', async () => {
    const f = await fixture()
    vi.spyOn(f.preparation, 'inspectReadiness').mockResolvedValue(ready)
    try {
      const sessionId = f.sessionIds[0]!
      const previous = f.db.conversationRepository.beginRun({
        ...sendInput(sessionId),
        content: 'Peer question',
        agentId: 'claude',
        settingsRevision: 1,
        model: null,
        effort: null,
      })
      for (const event of [
        { agentId: 'claude', type: 'session.started', nativeSessionId: 'claude-native' },
        { agentId: 'claude', type: 'turn.started', turnId: 'peer-turn' },
        {
          agentId: 'claude',
          type: 'text.completed',
          turnId: 'peer-turn',
          outputId: 'peer-answer',
          text: 'Reject in preflight',
        },
        { agentId: 'claude', type: 'turn.completed', turnId: 'peer-turn', outcome: 'completed' },
      ] as const)
        f.db.conversationRepository.applyEvent(sessionId, previous.run.id, event)
      const input = sendInput(sessionId)
      const drafts = f.db.conversationRepository.readPage({ scope: 'drafts', sessionId })
      if (drafts.scope !== 'drafts') throw new Error('Unexpected page scope')
      input.expectedCommentsRevision = drafts.commentsRevision
      const before = f.db.conversationRepository.readPage({ scope: 'messages', sessionId })
      const result = await f.conversation.send(input)
      expect(result).toMatchObject({ ok: false, error: { code: 'CONTEXT_TOO_LARGE' } })
      const after = f.db.conversationRepository.readPage({ scope: 'messages', sessionId })
      expect(after.scope === 'messages' && after.messages.length).toBe(
        before.scope === 'messages' ? before.messages.length : -1,
      )
      if (after.scope !== 'messages') throw new Error('Unexpected page scope')
      expect(after.messages.some((item) => item.message.id === input.clientMessageId)).toBe(false)
    } finally {
      await f.conversation.dispose()
      f.db.close()
    }
  })

  it('fails unreadable saved history safely and reads repaired storage through the same owner', async () => {
    const f = await fixture()
    try {
      const sessionId = f.sessionIds[0]!
      const peer = f.db.conversationRepository.beginRun({
        ...sendInput(sessionId),
        content: 'Peer question',
        agentId: 'claude',
        settingsRevision: 1,
        model: null,
        effort: null,
      })
      for (const event of [
        { agentId: 'claude', type: 'session.started', nativeSessionId: 'claude-native' },
        { agentId: 'claude', type: 'turn.started', turnId: 'peer-turn' },
        {
          agentId: 'claude',
          type: 'text.completed',
          turnId: 'peer-turn',
          outputId: 'peer-answer',
          text: 'The complete saved peer answer.',
        },
        { agentId: 'claude', type: 'turn.completed', turnId: 'peer-turn', outcome: 'completed' },
      ] as const)
        f.db.conversationRepository.applyEvent(sessionId, peer.run.id, event)
      const before = await f.conversation.load({ scope: 'messages', sessionId })
      if (!before.ok || before.value.scope !== 'messages') throw new Error('Saved page unavailable')
      const answer = before.value.messages.find((row) => row.message.role === 'assistant')
      if (!answer) throw new Error('Saved answer unavailable')
      f.db.drizzle.run(sql`UPDATE conversation_messages SET id=CAST(id AS BLOB)
        WHERE id=${answer.message.id} AND session_id=${sessionId}`)
      expect(await f.conversation.load({ scope: 'messages', sessionId })).toEqual({
        ok: false,
        error: { code: 'INTERNAL', message: 'Saved conversation history could not be read.' },
      })
      f.db.drizzle.run(sql`UPDATE conversation_messages SET id=CAST(id AS TEXT)
        WHERE id=CAST(${answer.message.id} AS BLOB) AND session_id=${sessionId}`)
      const repaired = await f.conversation.load({ scope: 'messages', sessionId })
      expect(repaired).toEqual(before)
    } finally {
      await f.conversation.dispose()
      f.db.close()
    }
  })

  it('reports an unreadable handoff separately from a size refusal', async () => {
    const f = await fixture()
    vi.spyOn(f.preparation, 'inspectReadiness').mockResolvedValue(ready)
    try {
      const sessionId = f.sessionIds[0]!
      const peer = f.db.conversationRepository.beginRun({
        ...sendInput(sessionId),
        content: 'Peer question',
        agentId: 'claude',
        settingsRevision: 1,
        model: null,
        effort: null,
      })
      f.db.conversationRepository.applyEvent(sessionId, peer.run.id, {
        agentId: 'claude',
        type: 'session.started',
        nativeSessionId: 'claude-native',
      })
      f.db.conversationRepository.applyEvent(sessionId, peer.run.id, {
        agentId: 'claude',
        type: 'turn.started',
        turnId: 'peer-turn',
      })
      f.db.conversationRepository.applyEvent(sessionId, peer.run.id, {
        agentId: 'claude',
        type: 'turn.completed',
        turnId: 'peer-turn',
        outcome: 'completed',
      })
      vi.spyOn(f.db.conversationRepository, 'readHandoffSources').mockImplementation(() => {
        throw new HandoffSourceUnavailableError('A saved source changed.')
      })
      const drafts = f.db.conversationRepository.readPage({ scope: 'drafts', sessionId })
      if (drafts.scope !== 'drafts') throw new Error('Unexpected page scope')
      const input = { ...sendInput(sessionId), expectedCommentsRevision: drafts.commentsRevision }
      const result = await f.conversation.send(input)
      expect(result).toMatchObject({ ok: false, error: { code: 'CONTEXT_UNAVAILABLE' } })
      const page = f.db.conversationRepository.readPage({ scope: 'messages', sessionId })
      expect(
        page.scope === 'messages' &&
          page.messages.some((item) => item.message.id === input.clientMessageId),
      ).toBe(false)
    } finally {
      await f.conversation.dispose()
      f.db.close()
    }
  })

  it('settles a stalled preparation at its deadline without starting a Run later', async () => {
    const f = await fixture()
    const gate = Promise.withResolvers<RpcResult<RuntimePreparation>>()
    vi.spyOn(f.preparation, 'inspectReadiness').mockImplementation(() => gate.promise)
    vi.useFakeTimers()
    try {
      const input = sendInput(f.sessionIds[0]!)
      const result = f.conversation.send(input)
      await vi.advanceTimersByTimeAsync(20_000)
      let settled = false
      void result.then(() => {
        settled = true
        return undefined
      })
      await Promise.resolve()
      expect(settled).toBe(true)
      expect(await result).toMatchObject({ ok: false, error: { code: 'TIMEOUT' } })
      expect(f.conversation.diagnostics().preparingExecutions).toBe(0)
      gate.resolve(unavailable)
      await Promise.resolve()
      const page = f.db.conversationRepository.readPage({
        scope: 'messages',
        sessionId: input.sessionId,
      })
      expect(page.scope === 'messages' && page.messages.length).toBe(0)
    } finally {
      gate.resolve(unavailable)
      await f.conversation.dispose()
      f.db.close()
      vi.useRealTimers()
    }
  })

  it('separates same-CLI persistent writers and preserves them across cold teardown', async () => {
    const f = await fixture()
    try {
      const { core } = f
      const sessionId = f.sessionIds[0]!
      const writer = {
        id: randomUUID(),
        sessionId,
        agentId: 'codex' as const,
        roleId: randomUUID(),
        rolePersistence: 'persistent' as const,
        turnWriteAccess: 'write' as const,
      }
      const cold = {
        ...writer,
        id: randomUUID(),
        rolePersistence: 'ephemeral_cold' as const,
        turnWriteAccess: 'read_only' as const,
      }
      const acquire = (suffix?: string) =>
        core.adapterFor(
          sessionId,
          'codex',
          '/fixture/codex',
          undefined,
          '/fixture',
          undefined,
          suffix,
        )
      const lead = await acquire()
      const role = await acquire(runAdapterSlotSuffix(writer))
      expect(role).not.toBe(lead)
      const reader = await acquire(runAdapterSlotSuffix(cold))
      expect(reader).not.toBe(role)
      await core.evictIdleFanoutAdapterForRun(writer)
      await core.evictIdleFanoutAdapterForRun(cold)
      expect(core.adapters.has(adapterKeyForRun(cold))).toBe(false)
      expect(await acquire(runAdapterSlotSuffix({ ...writer, id: randomUUID() }))).toBe(role)
      expect(await acquire()).toBe(lead)
      expect(core.adapters.size).toBe(2)
    } finally {
      await f.conversation.dispose()
      f.db.close()
    }
  })

  it('reports native occupancy as a conflict both before preparation and at the final Send gate', async () => {
    const f = await fixture()
    try {
      const { core } = f
      vi.spyOn(f.preparation, 'inspectReadiness').mockResolvedValue(ready)
      const busy = vi.spyOn(core.gate, 'hasBusyNativeContext').mockReturnValue(true)
      const id = f.sessionIds[0]!
      expect(await f.conversation.send(sendInput(id))).toMatchObject({
        ok: false,
        error: { code: 'CONFLICT', messageKey: 'conversation.native.context_busy' },
      })
      busy.mockReturnValueOnce(false)
      expect(await f.conversation.send(sendInput(id))).toMatchObject({
        ok: false,
        error: { code: 'CONFLICT', messageKey: 'conversation.native.context_busy' },
      })
      expect(busy).toHaveBeenCalledTimes(3)
      expect(f.db.conversationRepository.read(id).runs).toHaveLength(0)
    } finally {
      await f.conversation.dispose()
      f.db.close()
    }
  })

  it('counts per-session preparation and independent skills, deduplicates a reserved skill, and caps foreground sends at eight', async () => {
    const f = await fixture()
    const { core } = f
    const id = f.sessionIds[0]!
    const skill = {
      independent: true,
      sessionId: id,
      agentId: 'codex' as const,
      controller: new AbortController(),
      refresh: false,
      readers: new Set<{ reserved: boolean; documentRead: boolean; cancel: () => void }>(),
      task: Promise.resolve([]),
    }
    const reader = { reserved: false, documentRead: false, cancel: () => undefined }
    skill.readers.add(reader)
    core.skillDiscoveries.set(id + ':codex', skill)
    const acquire: import('./coordinators/delegation-prep-slots').DelegationPrepSlotPool =
      Reflect.get(core.delegations, 'prepSlots')
    vi.spyOn(core.conversations.tasks, 'hasReaders').mockReturnValue(true)
    const batch = randomUUID()
    const slots = Array.from({ length: 6 }, () =>
      acquire.tryAcquire(id, 5000, {
        turnWriteAccess: 'read_only',
        fanoutBatchId: batch,
        delegationId: randomUUID(),
      }),
    )
    try {
      expect(slots.every(Boolean)).toBe(true)
      expect(core.gate.availableSlots('background', id)).toBe(0)
      expect(core.gate.availableSlots('foreground', id)).toBe(1)
      reader.reserved = true
      expect(core.gate.availableSlots('foreground', id)).toBe(1)
      expect(core.gate.availableSlots('background', id)).toBe(0)
      skill.independent = false
      expect(core.gate.availableSlots('foreground', id)).toBe(2)
      expect(core.gate.availableSlots('background', id)).toBe(1)
      reader.reserved = false
      expect(core.gate.availableSlots('background', id)).toBe(1)
      skill.independent = true
      core.directFanoutPreps.add(id)
      expect(core.gate.availableSlots('foreground', id)).toBe(0)
      expect(core.gate.availableSlots('foreground', f.sessionIds[1])).toBe(4)
      expect(
        await core.sendAndSteer.enqueueSend(sendInput(id), { allowDelegatedReaders: true }),
      ).toMatchObject({ ok: false, error: { code: 'AGENT_CAPACITY' } })
      expect(f.db.conversationRepository.read(id).runs).toHaveLength(0)
    } finally {
      core.skillDiscoveries.clear()
      core.directFanoutPreps.delete(id)
      for (const slot of slots) slot?.release()
      await f.conversation.dispose()
      f.db.close()
    }
  })

  it('refuses a new AGY turn on a cached key with eight live leases before consuming the draft', async () => {
    const f = await fixture()
    const { core } = f
    const id = randomUUID(),
      path = '/fixture/agy'
    f.db.sessionRepository.create(
      {
        id,
        projectId: f.db.sessionRepository.find(f.sessionIds[0]!)!.projectId,
        title: 'AGY',
        createdAt,
      },
      {
        lead: { agentId: 'agy', model: null, effort: null },
        roles: [defaultBuiltInAdvisorRole('claude')],
      },
    )
    vi.spyOn(f.preparation, 'inspectReadiness').mockResolvedValue({
      ok: true,
      value: {
        firstUse: false,
        agents: [
          { agentId: 'agy', state: 'ready', executablePath: path, checkedAt: createdAt },
          {
            agentId: 'claude',
            state: 'ready',
            executablePath: '/fixture/claude',
            checkedAt: createdAt,
          },
        ],
      },
    })
    await core.adapterFor(id, 'agy', path, undefined, '/fixture')
    const pool = core.agyConnectionPools.get(agyPoolKey(path))!
    const live = vi.spyOn(pool, 'activeLeaseCount', 'get').mockReturnValue(8)
    try {
      expect(await f.conversation.send(sendInput(id))).toMatchObject({
        ok: false,
        error: { code: 'AGENT_CAPACITY', messageKey: 'conversation.capacity.provider' },
      })
      expect(f.db.conversationRepository.read(id).runs).toHaveLength(0)
      expect(f.db.conversationRepository.read(id).commentsRevision).toBe(0)
      live.mockReturnValue(7)
      const owner = {
        sourceSessionId: f.sessionIds[0]!,
        sessionId: id,
        operationId: randomUUID(),
        controller: new AbortController(),
      }
      const forkOpSpy = vi.spyOn(f.db.conversationRepository, 'forkOperationById').mockReturnValue({
        sessionId: id,
        workspaceMode: 'main',
        workspaceGeneration: 0,
        sourceWorkspaceRoot: null,
        targetWorkspaceRoot: null,
        checkpointId: null,
        operation: {
          id: owner.operationId,
          sessionId: id,
          sourceSessionId: owner.sourceSessionId,
          sourceMessageId: randomUUID(),
          sourceSequence: 1,
          revision: 1,
          ready: false,
          sides: [
            {
              agentId: 'agy',
              state: 'prepared',
              canInitialize: false,
              canContinue: true,
            },
          ],
        },
      })
      core.nativeForks.set(owner.sourceSessionId, owner)
      try {
        const held = await core.fork['forkAdapter'](owner, 'agy')
        try {
          expect(agyCapacityLimit(core, agyPoolKey(path), 'foreground')).toBe(8)
          expect(core.tryReserveAdapterSlot('another:agy', { agyExecutable: path })).toBeUndefined()
          expect(
            agyCapacityLimit(
              core,
              agyPoolKey(path),
              'foreground',
              undefined,
              undefined,
              owner.controller.signal,
            ),
          ).toBeUndefined()
          vi.spyOn(pool, 'holdsRun').mockImplementation((r) => r === owner.operationId)
          expect(agyCapacityLimit(core, agyPoolKey(path), 'foreground')).toBeUndefined()
        } finally {
          held.releaseAdapter()
        }
      } finally {
        core.nativeForks.delete(owner.sourceSessionId)
        forkOpSpy.mockRestore()
      }
      expect(agyCapacityLimit(core, agyPoolKey(path), 'foreground')).toBeUndefined()
      live.mockReturnValue(8).mockReturnValueOnce(7)
      expect(await f.conversation.send(sendInput(id))).toMatchObject({
        ok: false,
        error: { code: 'AGENT_CAPACITY', messageKey: 'conversation.capacity.provider' },
      })
      expect(f.db.conversationRepository.read(id).runs).toHaveLength(0)
    } finally {
      live.mockRestore()
      await f.conversation.dispose()
      f.db.close()
    }
  })

  it('reserves AGY capacity per pool before launching and distinguishes the provider limit', async () => {
    const f = await fixture()
    try {
      const { core } = f
      const acquire = (id: number, foreground = false, executable = '/fixture/agy') =>
        core.tryReserveAdapterSlot(`session-${id}:agy`, {
          admissionClass: foreground ? 'foreground' : 'background',
          agyExecutable: executable,
        })
      const background = Array.from({ length: 6 }, (_, i) => acquire(i))
      expect(background.every(Boolean)).toBe(true)
      expect(acquire(6)).toBeUndefined()
      const other = acquire(7, false, '/other/agy')
      expect(other).toBeDefined()
      const interactive = [acquire(8, true), acquire(9, true)]
      expect(interactive.every(Boolean)).toBe(true)
      expect(acquire(10, true)).toBeUndefined()
      expect(core.capacityFailure('provider')).toMatchObject({
        ok: false,
        error: { messageKey: 'conversation.capacity.provider', messageParams: { limit: 8 } },
      })
      for (const slot of [...background, ...interactive, other]) slot?.release()
      expect(core.pinnedAdapterSlotCount()).toBe(0)
    } finally {
      await f.conversation.dispose()
      f.db.close()
    }
  })

  it('hands off only the original AGY reservation at eight and rejects a new turn using the same key', async () => {
    const f = await fixture()
    const { core } = f
    const log = vi.spyOn(utilityLog, 'recordDiagnostic')
    const path = '/fixture/agy'
    const reserve = (i: number) =>
      core.tryReserveAdapterSlot(`${f.sessionIds[i]}:agy`, { agyExecutable: path })
    const slots = Array.from({ length: 8 }, (_, i) => reserve(i))
    try {
      expect(slots.every(Boolean)).toBe(true)
      const renewal = slots[0]!
      expect(reserve(0)).toBeUndefined()
      expect(core.pinnedAdapterSlotCount()).toBe(8)
      expect(reserve(8)).toBeUndefined()
      expect(reserve(8)).toBeUndefined()
      expect(log.mock.calls.filter(([event]) => event.capacity)).toHaveLength(0)
      await expect(
        core.adapterFor(
          f.sessionIds[0]!,
          'agy',
          path,
          undefined,
          '/fixture',
          undefined,
          undefined,
          renewal,
        ),
      ).resolves.toBeDefined()
      const pool = core.agyConnectionPools.get(agyPoolKey(path))!
      const live = vi.spyOn(pool, 'activeLeaseCount', 'get').mockReturnValue(1)
      expect(reserve(0)).toBeUndefined()
      await expect(
        core
          .adapterFor(f.sessionIds[8]!, 'agy', path, undefined, '/fixture')
          .catch((e) => core.sendFailure(e)),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: 'AGENT_CAPACITY', messageKey: 'conversation.capacity.provider' },
      })
      expect(log.mock.calls.filter(([event]) => event.capacity)).toHaveLength(1)
      for (const slot of slots) slot?.release()
      live.mockReturnValue(8)
      expect(reserve(0)).toBeUndefined()
      live.mockRestore()
    } finally {
      log.mockRestore()
      for (const slot of slots) slot?.release()
      await f.conversation.dispose()
      f.db.close()
    }
  })

  it('does not bypass a full AGY pool for a Session running Claude', async () => {
    const f = await fixture()
    const { core } = f
    const id = f.sessionIds[8]!
    const path = '/fixture/agy'
    const slots = Array.from({ length: 8 }, (_, i) =>
      core.tryReserveAdapterSlot(`${f.sessionIds[i]}:agy`, { agyExecutable: path }),
    )
    const { run } = f.db.conversationRepository.beginRun({
      ...sendInput(id),
      agentId: 'claude',
      settingsRevision: 1,
      model: null,
      effort: null,
    })
    core.activeExecutions.add({
      run,
      deliveryPossible: false,
      abortController: new AbortController(),
    })
    try {
      expect(core.activeExecutions.hasAnyExecution(id)).toBe(true)
      await expect(core.adapterFor(id, 'agy', path, undefined, '/fixture')).rejects.toMatchObject({
        resource: 'provider',
      })
    } finally {
      core.activeExecutions.deleteByRunId(run.id)
      for (const slot of slots) slot?.release()
      await f.conversation.dispose()
      f.db.close()
    }
  })

  it('counts independent AGY background turns sharing an adapter with a foreground turn', async () => {
    const f = await fixture()
    const { core } = f
    const agyExecutable = '/fixture/agy'
    const key = agyPoolKey(agyExecutable)
    const reserve = (i: number) =>
      core.tryReserveAdapterSlot(`${f.sessionIds[i]}:agy`, {
        agyExecutable,
        admissionClass: 'background',
      })
    const fg = core.tryReserveAdapterSlot(`${f.sessionIds[0]}:agy`, { agyExecutable })
    const slots = Array.from({ length: 6 }, (_, i) => reserve(i))
    try {
      expect(slots.every(Boolean)).toBe(true)
      expect(agyCapacityLimit(core, key, 'background')).toBe(6)
      expect(
        agyCapacityLimit(core, key, 'background', slots[0]!.adapterKey, slots[0]!.token),
      ).toBeUndefined()
      slots.push(reserve(6))
      expect(slots.at(-1)).toBeUndefined()
      expect(agyCapacityLimit(core, key, 'background')).toBe(6)
      expect(agyCapacityLimit(core, key, 'foreground')).toBeUndefined()
    } finally {
      for (const slot of slots) slot?.release()
      fg?.release()
      await f.conversation.dispose()
      f.db.close()
    }
  })

  it('retires AGY Full access only after eviction of the last role in the same checkout', async () => {
    const f = await fixture()
    const { core } = f
    const sessionId = f.sessionIds[0]!
    const cwd = '/fixture'
    const retire = vi.fn<() => Promise<void>>(async () => undefined)
    const lead = await core.adapterFor(sessionId, 'agy', '/fixture/agy', undefined, cwd)
    const writer = await core.adapterFor(
      sessionId,
      'agy',
      '/fixture/agy',
      undefined,
      cwd,
      undefined,
      'role:writer',
    )
    const leadKey = `${sessionId}:agy`
    core.adapters.get(leadKey)!.retireFullAccess = retire
    core.adapters.get(leadKey + ':role:writer')!.retireFullAccess = retire
    const held = core.tryReserveAdapterSlot(leadKey)
    try {
      expect(lead).not.toBe(writer)
      await core.evictIdleAdaptersForSessions(new Set([sessionId]))
      expect(core.adapters.has(leadKey + ':role:writer')).toBe(false)
      expect(core.adapters.get(leadKey)?.adapter).toBe(lead)
      expect(retire).not.toHaveBeenCalled()
      held!.release()
      await core.evictIdleAdaptersForSessions(new Set([sessionId]))
      expect(retire).toHaveBeenCalledExactlyOnceWith({ sessionId, cwd })
    } finally {
      held?.release()
      await f.conversation.dispose()
      f.db.close()
    }
  })

  it('drops an idle entry after auxiliary disposal fails without a pending process', async () => {
    const f = await fixture()
    const { core } = f
    const sessionId = f.sessionIds[0]!
    try {
      await core.adapterFor(sessionId, 'agy', '/fixture/agy', undefined, '/fixture')
      const key = `${sessionId}:agy`
      const owner = core.adapters.get(key)!
      owner.disposeExtra = async () => {
        throw Error('cleanup failed')
      }
      await core.evictIdleAdaptersForSessions(new Set([sessionId]))
      expect(owner.disposalState).toBeUndefined()
      expect(core.adapters.has(key)).toBe(false)
      expect(core.pinnedAdapterSlotCount()).toBe(0)
    } finally {
      await f.conversation.dispose()
      f.db.close()
    }
  })

  it('skips a trim with no excess idle owners and keeps a warm Codex Lead ahead of another idle entry', async () => {
    const f = await fixture()
    const { core } = f
    const ids = f.sessionIds.slice(0, 5)
    const slots = ids.map((id) => core.tryReserveAdapterSlot(`${id}:codex`))
    try {
      await Promise.all(
        ids.map((id) => core.adapterFor(id, 'codex', '/fixture/codex', undefined, '/fixture')),
      )
      const before = core.adapterSlotTail
      core.trimIdleAdapters()
      expect(core.adapterSlotTail).toBe(before)
      vi.spyOn(core.delegations, 'hasActiveSessionDelegation').mockImplementation(
        (id) => id === ids[0],
      )
      for (const slot of slots) slot!.release()
      core.trimIdleAdapters()
      await core.adapterSlotTail
      expect(core.adapters.size).toBe(4)
      expect(core.adapters.has(`${ids[0]}:codex`)).toBe(true)
      expect(core.adapters.has(`${ids[1]}:codex`)).toBe(false)
    } finally {
      for (const slot of slots) slot?.release()
      await f.conversation.dispose()
      f.db.close()
    }
  })

  it('holds an occupied Codex fork across concurrent sends and idle trims until rebind', async () => {
    const f = await fixture()
    const { core, db } = f
    const sessionId = f.sessionIds[0]!
    const readyFork = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const executable = '/fixture/codex'
    const next = randomUUID()
    vi.spyOn(f.preparation, 'findRecoveryExecutable').mockResolvedValue(executable)
    vi.spyOn(f.preparation, 'inspectReadiness').mockResolvedValue(ready)
    const repo = db.conversationRepository
    const { run } = repo.beginRun({
      ...sendInput(sessionId),
      agentId: 'codex',
      settingsRevision: 1,
      model: null,
      effort: null,
    })
    repo.applyEvent(sessionId, run.id, {
      agentId: 'codex',
      type: 'session.started',
      nativeSessionId: randomUUID(),
    })
    repo.recordDispatch(run.id, 'rejected')
    repo.recordNativeEffects(run.id, 'not_dispatched')
    repo.failRun(run.id, 'native_session_occupied', 'Thread occupied')
    repo.setContinuation(sessionId, 'codex', 'recovery_required', 'Thread occupied', 1, {
      kind: 'native_session_occupied',
      message: 'Thread occupied',
    })
    const adapter = await core.adapterFor(sessionId, 'codex', executable, undefined, '/fixture')
    const disposed = vi.spyOn(adapter, 'dispose')
    Object.assign(adapter, {
      forkOccupiedThread: async () => {
        readyFork.resolve()
        await release.promise
        return { forkedThreadId: next, executorId: randomUUID() }
      },
    })
    const recovery = f.conversation.recoverOccupiedNativeContext({
      sessionId,
      agentId: 'codex',
      mode: 'fork',
      expectedGeneration: 1,
    })
    try {
      await Promise.race([
        readyFork.promise,
        recovery.then((r) => {
          throw Error(JSON.stringify(r))
        }),
      ])
      // Fill >4 concurrent adapters without tripping the 5-slot Git write-recording cap.
      for (const id of f.sessionIds.slice(1, 7)) {
        db.sessionRepository.saveSettings(id, {
          lead: { agentId: 'codex', model: null, effort: null, capability: 'read_only' },
          roles: settings.roles,
        })
      }
      const sent = await Promise.all(
        f.sessionIds.slice(1, 7).map((id) => f.conversation.send(sendInput(id))),
      )
      expect(sent.every((r) => r.ok)).toBe(true)
      await vi.waitFor(() => expect(core.activeExecutions.size).toBe(0))
      core.trimIdleAdapters()
      await core.adapterSlotTail
      expect(core.pinnedAdapterSlotCount()).toBe(1)
      expect(core.occupiedRecoveryAdapters.has(adapter)).toBe(true)
      expect(disposed).not.toHaveBeenCalled()
      release.resolve()
      expect(await recovery).toMatchObject({ ok: true })
      expect(repo.nativeContext(sessionId, 'codex')?.nativeSessionId).toBe(next)
      expect(core.occupiedRecoveryAdapters.size).toBe(0)
      await core.adapterSlotTail
      expect(core.adapters.size).toBeLessThanOrEqual(4)
    } finally {
      release.resolve()
      await recovery
      await f.conversation.dispose()
      db.close()
    }
  })

  it('reserves twelve slots before readiness and rejects the thirteenth without writes', async () => {
    const f = await fixture()
    const gate = Promise.withResolvers<RpcResult<RuntimePreparation>>()
    const probe = vi.spyOn(f.preparation, 'inspectReadiness').mockImplementation(() => gate.promise)
    try {
      const requests = f.sessionIds
        .slice(0, 12)
        .map((sessionId) => f.conversation.send(sendInput(sessionId)))
      expect(f.conversation.diagnostics()).toMatchObject({
        preparingExecutions: 12,
        activeExecutions: 0,
      })
      const before = f.db.conversationRepository.diagnostics().eventTransactions
      const refused = await f.conversation.send(sendInput(f.sessionIds[12]!))
      expect(refused).toMatchObject({
        ok: false,
        error: {
          code: 'AGENT_CAPACITY',
          messageKey: 'conversation.capacity.execution',
          messageParams: { limit: 12 },
        },
      })
      await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(12))
      expect(f.db.conversationRepository.diagnostics().eventTransactions).toBe(before)
      const page = f.db.conversationRepository.readPage({
        scope: 'messages',
        sessionId: f.sessionIds[12]!,
      })
      expect(page.scope === 'messages' && page.messages.length).toBe(0)

      gate.resolve(unavailable)
      await Promise.all(requests)
      expect(f.conversation.diagnostics()).toMatchObject({ preparingExecutions: 0 })
      probe.mockResolvedValue(ready)
      expect((await f.conversation.send(sendInput(f.sessionIds[12]!))).ok).toBe(true)
      expect(probe).toHaveBeenCalledTimes(13)
    } finally {
      gate.resolve(unavailable)
      await f.conversation.dispose()
      f.db.close()
    }
  })

  it('joins one preparing client ID and returns a committed receipt even when full', async () => {
    const f = await fixture()
    const gate = Promise.withResolvers<RpcResult<RuntimePreparation>>()
    const probe = vi.spyOn(f.preparation, 'inspectReadiness').mockImplementation(() => gate.promise)
    try {
      const firstInput = sendInput(f.sessionIds[0]!)
      const first = f.conversation.send(firstInput)
      const joined = f.conversation.send({
        ...firstInput,
        expectedCommentsRevision: 99,
        batchId: firstInput.clientMessageId,
        freezeDrafts: true,
      })
      expect(
        await f.conversation.send({ ...firstInput, content: 'Different content' }),
      ).toMatchObject({
        ok: false,
        error: { code: 'CONFLICT' },
      })
      const other = f.sessionIds
        .slice(1, 5)
        .map((sessionId) => f.conversation.send(sendInput(sessionId)))
      const committedInput = sendInput(f.sessionIds[5]!)
      const committed = f.db.conversationRepository.beginRun({
        ...committedInput,
        agentId: 'codex',
        settingsRevision: 1,
        model: null,
        effort: null,
      })
      f.db.conversationRepository.failRun(committed.run.id, 'unknown_delivery', 'Fixture', true)
      const repeated = await f.conversation.send(committedInput)
      expect(repeated).toMatchObject({
        ok: true,
        value: { messages: [{ message: { id: committedInput.clientMessageId } }] },
      })
      await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(5))

      gate.resolve(unavailable)
      const [firstResult, joinedResult] = await Promise.all([first, joined, ...other])
      expect(joinedResult).toEqual(firstResult)
      expect(probe).toHaveBeenCalledTimes(5)
      expect(f.conversation.diagnostics().preparingExecutions).toBe(0)
    } finally {
      gate.resolve(unavailable)
      await f.conversation.dispose()
      f.db.close()
    }
  })

  it.each([
    'freezeDrafts',
    'batchId',
    'returnedInputOperationId',
    'queueReturnOperationId',
  ] as const)(
    'rejects changed %s on a duplicate preparing message without starting another preparation',
    async (field) => {
      const f = await fixture()
      const gate = Promise.withResolvers<RpcResult<RuntimePreparation>>()
      const probe = vi
        .spyOn(f.preparation, 'inspectReadiness')
        .mockImplementation(() => gate.promise)
      try {
        const input = { ...sendInput(f.sessionIds[0]!), freezeDrafts: false }
        const first = f.conversation.send(input)
        const changed = f.conversation.send({
          ...input,
          [field]: field === 'freezeDrafts' ? true : randomUUID(),
        })
        await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(1))
        gate.resolve(unavailable)
        const [original, duplicate] = await Promise.all([first, changed])
        expect(original).toEqual(unavailable)
        expect(duplicate).toMatchObject({ ok: false, error: { code: 'CONFLICT' } })
        expect(probe).toHaveBeenCalledTimes(1)
        expect(f.conversation.diagnostics().preparingExecutions).toBe(0)
      } finally {
        gate.resolve(unavailable)
        await f.conversation.dispose()
        f.db.close()
      }
    },
  )
})

it('binds a declared field to the original Send while native preparation is still pending', async () => {
  const f = await fixture(),
    gate = Promise.withResolvers<RpcResult<RuntimePreparation>>()
  const probe = vi.spyOn(f.preparation, 'inspectReadiness').mockImplementation(() => gate.promise)
  const input: ConversationSendInput = {
    ...sendInput(f.sessionIds[0]!),
    userInformation: {
      version: 'user-information-v1',
      id: randomUUID(),
      kind: 'user_supplied_value',
      question: 'What launch date should be used?',
      input: 'text',
      options: [],
      state: { status: 'unanswered' },
    },
  }
  try {
    const first = f.conversation.send(input)
    await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(1))
    const same = f.conversation.send(structuredClone(input))
    expect(
      await f.conversation.send({
        ...input,
        userInformation: { ...input.userInformation!, question: 'A changed question' },
      }),
    ).toMatchObject({ ok: false, error: { code: 'CONFLICT' } })
    expect(
      await f.conversation.send({
        ...input,
        userInformation: {
          ...input.userInformation!,
          state: { status: 'answered', value: '2027-04-12' },
        },
      }),
    ).toMatchObject({ ok: false, error: { code: 'CONFLICT' } })
    gate.resolve(ready)
    const [original, duplicate] = await Promise.all([first, same])
    expect(original).toMatchObject({ ok: true })
    expect(duplicate).toEqual(original)
    expect(probe).toHaveBeenCalledTimes(1)
    expect(f.db.conversationRepository.read(input.sessionId).runs).toHaveLength(1)
  } finally {
    gate.resolve(unavailable)
    await f.conversation.dispose()
    f.db.close()
  }
})
