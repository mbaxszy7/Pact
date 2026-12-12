import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'

import type { AgentRunInput } from '@pact/agent-runtime'

import {
  defaultBuiltInAdvisorRole,
  type NormalizedAgentEvent,
  type RuntimeAgentId,
} from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'

import { ProjectFileReader } from '../project-file/project-file-reader.js'
import { RuntimePreparation } from '../runtime-preparation/runtime-preparation.js'
import { runDirectoryWorker } from '../workspace-changes/directory-worker.test-support.js'
import { Conversation } from './conversation.js'

const native = vi.hoisted(() => ({
  inputs: [] as Array<{ agentId: RuntimeAgentId; input: AgentRunInput }>,
}))

function adapter(agentId: RuntimeAgentId) {
  return class {
    readonly id = agentId
    async *run(input: AgentRunInput): AsyncGenerator<NormalizedAgentEvent> {
      native.inputs.push({ agentId, input })
      const nativeSessionId = input.nativeSessionId ?? `${agentId}-native`
      input.host?.lifecycle?.recordDispatch?.('possibly_sent', nativeSessionId)
      yield { agentId, type: 'session.started', nativeSessionId }
      input.host?.lifecycle?.recordDispatch?.('accepted', nativeSessionId)
      yield { agentId, type: 'turn.started', turnId: input.runId }
      yield {
        agentId,
        type: 'text.completed',
        turnId: input.runId,
        outputId: 'answer',
        text: 'ok',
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
vi.mock('./codex-agent-adapter.js', () => ({ CodexAgentAdapter: adapter('codex') }))
vi.mock('./claude-agent-adapter.js', () => ({ ClaudeAgentAdapter: adapter('claude') }))

const owners: Array<{ db: PactDatabase; flow?: Conversation | undefined; directory: string }> = []
afterEach(async () => {
  await Promise.all(
    owners.splice(0).map(async (owner) => {
      await owner.flow?.dispose()
      owner.db.close()
      await rm(owner.directory, { recursive: true, force: true })
    }),
  )
  native.inputs = []
})

async function fixture(primaryAgentId: RuntimeAgentId) {
  const directory = await mkdtemp(join(tmpdir(), 'pact-all-retired-'))
  const filePath = join(directory, 'fixture.sqlite')
  const migrationsFolder = resolve(
    import.meta.dirname,
    '../../../../../packages/persistence/drizzle',
  )
  const db = await PactDatabase.open({ filePath, migrationsFolder })
  const owner: (typeof owners)[number] = { db, directory }
  owners.push(owner)
  const projectId = randomUUID(),
    sessionId = randomUUID(),
    createdAt = new Date().toISOString()
  db.projectCatalogRepository.add({
    id: projectId,
    directoryPath: directory,
    name: 'AllRetired',
    kind: 'directory',
    createdAt,
  })
  db.sessionRepository.create(
    { id: sessionId, projectId, title: 'AllRetired', createdAt },
    {
      lead: { agentId: primaryAgentId, model: null, effort: null },
      roles: [defaultBuiltInAdvisorRole(primaryAgentId === 'claude' ? 'codex' : 'claude')],
    },
  )
  const preparation = new RuntimePreparation(owner.db.runtimePreparationRepository)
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
    owner.db.conversationRepository,
    owner.db.sessionRepository,
    owner.db.projectCatalogRepository,
    preparation,
    new ProjectFileReader(
      owner.db.sessionRepository,
      owner.db.projectCatalogRepository,
      runDirectoryWorker,
    ),
  )
  const input = (content: string) => {
    const drafts = owner.db.conversationRepository.readPage({ scope: 'drafts', sessionId })
    if (drafts.scope !== 'drafts') throw new Error('Missing drafts')
    return {
      sessionId,
      clientMessageId: randomUUID(),
      content,
      expectedCommentsRevision: drafts.commentsRevision,
      commentIds: [] as string[],
    }
  }
  return { owner, flow: owner.flow, sessionId, input }
}

it('rejects leading @all, bare @all, /btw @all, and direct IPC route: { type: all } with zero Runs dispatched', async () => {
  const f = await fixture('codex')
  const results = await Promise.all([
    f.flow.send(f.input('@all compare approaches')),
    f.flow.send(f.input('@all')),
    f.flow.send(f.input('/btw @all compare approaches')),
    f.flow.send({ ...f.input('Check this message'), route: { type: 'all' as const } }),
  ])
  for (const result of results) {
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'CONFLICT',
        message: expect.stringContaining('@all has been retired'),
      },
    })
  }
  expect(native.inputs).toEqual([])
  expect(f.owner.db.conversationRepository.read(f.sessionId).runs).toEqual([])
  expect(f.owner.db.conversationRepository.read(f.sessionId).messages).toEqual([])
})
