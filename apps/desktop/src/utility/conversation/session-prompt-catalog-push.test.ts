import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { AgentRunInput } from '@pact/agent-runtime'

import {
  defaultBuiltInAdvisorRole,
  type NormalizedAgentEvent,
  type RuntimeAgentId,
  type SessionCatalogPushEvent,
} from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'

import { ProjectFileReader } from '../project-file/project-file-reader.js'
import { RuntimePreparation } from '../runtime-preparation/runtime-preparation.js'
import { runDirectoryWorker } from '../workspace-changes/directory-worker.test-support.js'
import { Conversation } from './conversation.js'

const gate = vi.hoisted(() => ({
  releaseStream: undefined as (() => void) | undefined,
  deltaSent: undefined as (() => void) | undefined,
}))

function streamingAdapter(agentId: RuntimeAgentId) {
  return class {
    readonly id = agentId
    readonly executorId = randomUUID()
    async probe() {
      return { id: agentId, available: true }
    }
    async *run(input: AgentRunInput): AsyncGenerator<NormalizedAgentEvent> {
      const nativeSessionId = input.nativeSessionId ?? `${agentId}-native`
      input.host?.lifecycle?.recordExecutor?.(this.executorId)
      input.host?.lifecycle?.recordDispatch?.('possibly_sent', nativeSessionId, this.executorId)
      yield { agentId, type: 'session.started', nativeSessionId }
      input.host?.lifecycle?.recordDispatch?.('accepted', nativeSessionId, this.executorId)
      yield { agentId, type: 'turn.started', turnId: input.runId }
      yield {
        agentId,
        type: 'text.delta',
        turnId: input.runId,
        outputId: 'answer',
        text: 'chunk-1 ',
      }
      yield {
        agentId,
        type: 'text.delta',
        turnId: input.runId,
        outputId: 'answer',
        text: 'chunk-2',
      }
      gate.deltaSent?.()
      await new Promise<void>((done) => {
        gate.releaseStream = done
      })
      yield {
        agentId,
        type: 'text.completed',
        turnId: input.runId,
        outputId: 'answer',
        text: 'chunk-1 chunk-2',
      }
      yield { agentId, type: 'turn.completed', turnId: input.runId, outcome: 'completed' }
      input.host?.effects?.reportNativeEffects?.({
        runId: input.runId,
        generation: input.nativeGeneration!,
        state: 'settled',
      })
    }
    async dispose() {}
  }
}

vi.mock('./codex-agent-adapter.js', () => ({ CodexAgentAdapter: streamingAdapter('codex') }))
vi.mock('./claude-agent-adapter.js', () => ({ ClaudeAgentAdapter: streamingAdapter('claude') }))

const owners: Array<{ db: PactDatabase; flow?: Conversation | undefined; directory: string }> = []

afterEach(async () => {
  gate.releaseStream?.()
  gate.releaseStream = undefined
  gate.deltaSent = undefined
  await Promise.all(
    owners.splice(0).map(async (owner) => {
      await owner.flow?.dispose()
      owner.db.close()
      await rm(owner.directory, { recursive: true, force: true })
    }),
  )
})

async function createFixture() {
  const directory = await mkdtemp(join(tmpdir(), 'pact-prompt-catalog-push-'))
  const filePath = join(directory, 'fixture.sqlite')
  const migrationsFolder = resolve(
    import.meta.dirname,
    '../../../../../packages/persistence/drizzle',
  )
  const db = await PactDatabase.open({ filePath, migrationsFolder })
  const owner: (typeof owners)[number] = { db, directory }
  owners.push(owner)
  const projectId = randomUUID()
  const sessionId = randomUUID()
  const createdAt = new Date().toISOString()
  db.projectCatalogRepository.add({
    id: projectId,
    directoryPath: directory,
    name: 'PromptPushRepo',
    kind: 'directory',
    createdAt,
  })
  db.sessionRepository.create(
    { id: sessionId, projectId, title: 'PromptPushSession', createdAt },
    {
      lead: { agentId: 'codex', model: null, effort: null },
      roles: [defaultBuiltInAdvisorRole('claude')],
    },
    null,
    undefined,
    undefined,
    { titleSource: 'user' },
  )
  const preparation = new RuntimePreparation(db.runtimePreparationRepository)
  vi.spyOn(preparation, 'inspectReadiness').mockResolvedValue({
    ok: true,
    value: {
      firstUse: false,
      agents: [
        {
          agentId: 'codex',
          state: 'ready',
          executablePath: process.execPath,
          checkedAt: createdAt,
        },
        {
          agentId: 'claude',
          state: 'ready',
          executablePath: process.execPath,
          checkedAt: createdAt,
        },
      ],
    },
  })
  owner.flow = new Conversation(
    db.conversationRepository,
    db.sessionRepository,
    db.projectCatalogRepository,
    preparation,
    new ProjectFileReader(db.sessionRepository, db.projectCatalogRepository, runDirectoryWorker),
  )
  return { db, flow: owner.flow, sessionId }
}

describe('Session prompt catalog refresh pushes (R14)', () => {
  it('emits a root session-change catalog push with latestUserPromptPreview on send, none on streaming deltas, and skips side chats', async () => {
    const { db, flow, sessionId } = await createFixture()
    const pushedEvents: SessionCatalogPushEvent[] = []
    const unsubscribe = flow.subscribeSessionCatalogPush((event) => {
      pushedEvents.push(event)
    })
    try {
      const deltasArrived = new Promise<void>((done) => {
        gate.deltaSent = done
      })
      const drafts = db.conversationRepository.readPage({ scope: 'drafts', sessionId })
      if (drafts.scope !== 'drafts') throw new Error('Missing drafts')
      const sendResult = await flow.send({
        sessionId,
        clientMessageId: randomUUID(),
        content: 'Investigate hover card live prompt sync',
        expectedCommentsRevision: drafts.commentsRevision,
        commentIds: [],
      })
      expect(sendResult.ok).toBe(true)

      // Immediately after beginRun, a session-change catalog push carries the new prompt preview.
      const promptPushes = pushedEvents.filter(
        (event) =>
          event.kind === 'session-change' &&
          event.change.session.id === sessionId &&
          event.change.session.latestUserPromptPreview ===
            'Investigate hover card live prompt sync',
      )
      expect(promptPushes).toHaveLength(1)

      // Streaming text.delta progress events must not emit additional session-change catalog pushes.
      await deltasArrived
      const pushesAfterDeltas = pushedEvents.filter(
        (event) => event.kind === 'session-change' && event.change.session.id === sessionId,
      )
      expect(pushesAfterDeltas).toHaveLength(1)

      gate.releaseStream?.()
      await vi.waitFor(() => {
        const runs = db.conversationRepository.read(sessionId).runs
        expect(runs.at(-1)?.status).toBe('completed')
      })

      // Sending in a Side Chat must not emit a session-change catalog push.
      const sideChat = db.conversationRepository.createSideChat({
        operationId: randomUUID(),
        parentSessionId: sessionId,
        origin: 'btw',
      }).sideChat
      const pushesBeforeSideChat = pushedEvents.length
      const sideDeltasArrived = new Promise<void>((done) => {
        gate.deltaSent = done
      })
      const sideDrafts = db.conversationRepository.readPage({
        scope: 'drafts',
        sessionId: sideChat.id,
      })
      if (sideDrafts.scope !== 'drafts') throw new Error('Missing side chat drafts')
      const sideResult = await flow.send({
        sessionId: sideChat.id,
        clientMessageId: randomUUID(),
        content: 'Side chat internal question',
        expectedCommentsRevision: sideDrafts.commentsRevision,
        commentIds: [],
      })
      expect(sideResult.ok).toBe(true)
      await sideDeltasArrived
      gate.releaseStream?.()
      await vi.waitFor(() => {
        const runs = db.conversationRepository.read(sideChat.id).runs
        expect(runs.at(-1)?.status).toBe('completed')
      })
      const sideChatCatalogPushes = pushedEvents
        .slice(pushesBeforeSideChat)
        .filter((event) => event.kind === 'session-change')
      expect(sideChatCatalogPushes).toHaveLength(0)
    } finally {
      unsubscribe()
    }
  })
})
