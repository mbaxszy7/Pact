import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  copyFile,
  cp as copyDirectory,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type {
  AgentNativeForkInput,
  AgentNativeForkSourceInput,
  AgentPromptEnvelope,
} from '@pact/agent-runtime'
import type {
  AgentNativeForkWitness,
  ConversationPatch,
  DefaultSessionSettings,
  RuntimeAgentId,
} from '@pact/contracts'

import {
  WORKSPACE_STATE_SYNC_MAX_BYTES,
  WORKSPACE_STATE_SYNC_MAX_EVENTS,
  defaultBuiltInAdvisorRole,
} from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'
import { agentEventJournal, agentRuns, conversationMessages } from '@pact/persistence/schema'

import { ProjectFileReader } from '../project-file/project-file-reader.js'
import { RuntimePreparation } from '../runtime-preparation/runtime-preparation.js'
import { runDirectoryWorker } from '../workspace-changes/directory-worker.test-support.js'
import { WorkspaceChanges } from '../workspace-changes/workspace-changes.js'
import { Conversation } from './conversation.js'
import {
  CONTEXT_BROKER_L1_MAX_BYTES,
  CrossAgentContextBroker,
} from './cross-agent-context-broker.js'

const migrationsFolder = resolve(import.meta.dirname, '../../../../../packages/persistence/drizzle')

const native = vi.hoisted(() => ({
  failPrepare: false,
  holdPrepare: false,
  releasePrepare: undefined as (() => void) | undefined,
  preparing: [] as AgentNativeForkSourceInput[],
  forking: [] as AgentNativeForkInput[],
}))

function buildWitness(
  input: AgentNativeForkInput,
  agentId: RuntimeAgentId,
): AgentNativeForkWitness {
  return {
    version: 'pact-native-fork-v1',
    sourceNativeSessionId: input.source.nativeSessionId,
    nativeSessionId: `child-${agentId}`,
    sourceCutId: input.source.nativeCutId,
    sourcePrefixHash: input.source.prefixHash,
    candidatePrefixHash: input.source.prefixHash,
    idMap: [[input.source.nativeTurnId, input.source.nativeTurnId]],
    model: input.model,
    effort: input.effort,
    permissionMode: input.permissionMode,
    initializedAt: new Date().toISOString(),
    initializedPrefixHash: input.source.prefixHash,
    initializedPrefixBytes: 100,
    initializedPrefixRecords: 2,
  }
}

class FakeForkAdapter {
  constructor(readonly id: RuntimeAgentId) {}

  async prepareNativeFork(input: AgentNativeForkSourceInput) {
    native.preparing.push(input)
    if (native.holdPrepare) {
      await new Promise<void>((resolveHold) => {
        const previous = native.releasePrepare
        native.releasePrepare = () => {
          previous?.()
          resolveHold()
        }
      })
    }
    if (native.failPrepare) {
      throw new Error(`Native fork preparation failed for ${this.id}.`)
    }
    return {
      nativeSessionId: input.nativeSessionId,
      nativeTurnId: input.nativeTurnId,
      nativeCutId: input.nativeTurnId,
      bindingGeneration: input.bindingGeneration,
      throughSequence: input.throughSequence,
      deliveryCursor: input.deliveryCursor,
      prefixHash: createHash('sha256').update(input.nativeSessionId).digest('hex'),
      prefixRecords: 2,
      prefixBytes: 100,
    }
  }

  async forkNativeContext(input: AgentNativeForkInput) {
    native.forking.push(input)
    const executorId = randomUUID()
    await input.onDispatched(executorId)
    input.reportNativeWork({ executorId, state: 'settled' })
    const witness = buildWitness(input, this.id)
    await input.onCandidate(witness.nativeSessionId, witness)
    return { nativeSessionId: witness.nativeSessionId, witness }
  }

  async inspectNativeFork(input: AgentNativeForkInput) {
    if (!input.nativeSessionId) {
      return { kind: 'unconfirmed' as const, reason: 'Original candidate identity is unknown.' }
    }
    const witness = buildWitness(input, this.id)
    return {
      kind: 'verified' as const,
      ready: true,
      workSettled: true,
      result: { nativeSessionId: witness.nativeSessionId, witness },
    }
  }

  async initializeNativeFork(input: AgentNativeForkInput) {
    const witness = buildWitness(input, this.id)
    return { nativeSessionId: witness.nativeSessionId, witness }
  }

  async dispose() {
    return undefined
  }
}

vi.mock('./claude-agent-adapter.js', () => ({
  ClaudeAgentAdapter: function ClaudeFixture() {
    return new FakeForkAdapter('claude')
  },
}))
vi.mock('./codex-agent-adapter.js', () => ({
  CodexAgentAdapter: function CodexFixture() {
    return new FakeForkAdapter('codex')
  },
}))

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  native.releasePrepare?.()
  await Promise.all(cleanups.splice(0).map((fn) => fn()))
  native.failPrepare = false
  native.holdPrepare = false
  native.releasePrepare = undefined
  native.preparing = []
  native.forking = []
  vi.restoreAllMocks()
})

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim()
}

const defaultSettings: DefaultSessionSettings = {
  lead: { agentId: 'codex', model: null, effort: null },
  roles: [defaultBuiltInAdvisorRole('claude')],
}

let templateRoot: string | undefined
let templateRepo: string | undefined
let templateDbPath: string | undefined

beforeAll(async () => {
  templateRoot = await realpath(await mkdtemp(join(tmpdir(), 'pact-restore-fork-tpl-')))
  templateRepo = join(templateRoot, 'repo')
  templateDbPath = join(templateRoot, 'pact.sqlite')
  await mkdir(join(templateRepo, 'src'), { recursive: true })
  git(templateRepo, ['init', '--quiet'])
  await writeFile(join(templateRepo, 'src', 'app.ts'), 'export const version = 0\n')
  git(templateRepo, ['add', '-A'])
  const templateDb = await PactDatabase.open({ filePath: templateDbPath, migrationsFolder })
  templateDb.close()
})

afterAll(async () => {
  if (templateRoot) {
    await rm(templateRoot, { recursive: true, force: true })
    templateRoot = undefined
    templateRepo = undefined
    templateDbPath = undefined
  }
})

async function createEndToEndFixture(options: { claudeFullAccess?: boolean } = {}) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'pact-restore-fork-')))
  const projectRoot = join(base, 'repo')
  const storageRoot = join(base, 'storage')
  const dbPath = join(base, 'pact.sqlite')
  await mkdir(storageRoot, { recursive: true })
  await copyDirectory(templateRepo!, projectRoot, { recursive: true })
  await copyFile(templateDbPath!, dbPath)

  const db = await PactDatabase.open({ filePath: dbPath, migrationsFolder })
  const now = new Date().toISOString()
  const projectId = randomUUID()
  const sessionId = randomUUID()

  db.projectCatalogRepository.add({
    id: projectId,
    name: 'RestoreFork',
    directoryPath: projectRoot,
    kind: 'git',
    createdAt: now,
  })
  const sessionSettings: DefaultSessionSettings = options.claudeFullAccess
    ? {
        lead: { agentId: 'claude', model: null, effort: null },
        roles: [defaultBuiltInAdvisorRole('codex')],
      }
    : defaultSettings
  db.sessionRepository.create(
    { id: sessionId, projectId, title: 'Restore & Fork Session', createdAt: now },
    sessionSettings,
  )
  if (options.claudeFullAccess) {
    const created = db.sessionRepository.find(sessionId)!
    db.sessionRepository.savePermission({
      sessionId,
      agentId: 'claude',
      mode: 'full',
      confirmedFullAccess: true,
      expectedRevision: created.settingsRevision,
    })
  }
  const activeSettingsRevision = db.sessionRepository.find(sessionId)!.settingsRevision

  const workspaceChanges = new WorkspaceChanges(
    db.workspaceChangesRepository,
    db.sessionRepository,
    db.projectCatalogRepository,
    storageRoot,
    dbPath,
  )
  const preparation = new RuntimePreparation(db.runtimePreparationRepository)
  vi.spyOn(preparation, 'inspectReadiness').mockResolvedValue({
    ok: true,
    value: {
      firstUse: false,
      agents: [
        { agentId: 'claude', state: 'ready', executablePath: '/fixture/claude', checkedAt: now },
        { agentId: 'codex', state: 'ready', executablePath: '/fixture/codex', checkedAt: now },
      ],
    },
  })

  const flow = new Conversation(
    db.conversationRepository,
    db.sessionRepository,
    db.projectCatalogRepository,
    preparation,
    new ProjectFileReader(db.sessionRepository, db.projectCatalogRepository, runDirectoryWorker),
    workspaceChanges,
  )
  const patches: ConversationPatch[] = []
  flow.subscribe((patch) => patches.push(patch))

  cleanups.push(async () => {
    await flow.dispose()
    await workspaceChanges.dispose()
    db.close()
    await rm(base, { recursive: true, force: true })
  })

  // Record 3 turns so both Claude & Codex have confirmed native history by Turn 2,
  // and Turn 3 modifies disk further so we can restore back to Turn 2 cleanly.
  const turns: Array<{
    agentId: 'claude' | 'codex'
    userMsgId: string
    assistantMsgId: string
    runId: string
    content: string
    fileBody: string
  }> = [
    {
      agentId: 'claude',
      userMsgId: randomUUID(),
      assistantMsgId: randomUUID(),
      runId: randomUUID(),
      content: 'Implemented lock in src/app.ts.',
      fileBody: 'export const version = 1\n',
    },
    {
      agentId: 'codex',
      userMsgId: randomUUID(),
      assistantMsgId: randomUUID(),
      runId: randomUUID(),
      content: 'Refined retry policy in src/app.ts.',
      fileBody: 'export const version = 2\n',
    },
    {
      agentId: 'claude',
      userMsgId: randomUUID(),
      assistantMsgId: randomUUID(),
      runId: randomUUID(),
      content: 'Experimental rewrite that broke behavior.',
      fileBody: 'export const version = 3\n',
    },
  ]

  const postCheckpointIds: string[] = []
  let seq = 0
  const recordTurn = async (turn: (typeof turns)[number]): Promise<void> => {
    db.drizzle
      .insert(conversationMessages)
      .values({
        id: turn.userMsgId,
        sessionId,
        role: 'user',
        content: `Prompt for ${turn.agentId}`,
        state: 'complete',
        sequence: seq++,
        createdAt: now,
        updatedAt: now,
      })
      .run()
    db.drizzle
      .insert(agentRuns)
      .values({
        id: turn.runId,
        sessionId,
        contextMode: 'incremental_handoff' as const,
        userMessageId: turn.userMsgId,
        agentId: turn.agentId,
        roleId: turn.agentId === sessionSettings.lead.agentId ? 'lead' : 'builtin:advisor',
        status: 'completed',
        attemptCount: 1,
        settingsRevision: activeSettingsRevision,
        model: null,
        effort: null,
        nativeSessionId: `source-${turn.agentId}`,
        nativeTurnId: turn.runId,
        nativeOutcome: 'completed',
        nativeEffectsState: 'settled',
        dispatchPhase: 'ended',
        createdAt: now,
        updatedAt: now,
      })
      .run()

    const run = db.conversationRepository.findRun(turn.runId)!
    await workspaceChanges.start(run, new AbortController().signal)
    await writeFile(join(projectRoot, 'src', 'app.ts'), turn.fileBody)
    const finalized = await workspaceChanges.finish(turn.runId)
    expect(finalized?.postCheckpointId).toBeTruthy()
    postCheckpointIds.push(finalized!.postCheckpointId!)

    db.drizzle
      .insert(conversationMessages)
      .values({
        id: turn.assistantMsgId,
        sessionId,
        runId: turn.runId,
        role: 'assistant',
        agentId: turn.agentId,
        content: turn.content,
        state: 'complete',
        sequence: seq++,
        createdAt: now,
        updatedAt: now,
      })
      .run()
  }
  await recordTurn(turns[0]!)
  await recordTurn(turns[1]!)
  await recordTurn(turns[2]!)

  const baselineCheckpoint = db.workspaceChangesRepository.findBaselineCheckpoint(sessionId)!

  return {
    db,
    flow,
    workspaceChanges,
    projectRoot,
    sessionId,
    turns,
    postCheckpointIds,
    baselineCheckpoint,
    patches,
  }
}

describe('CrossAgentContextBroker workspaceStateEvents bounds', () => {
  it('enforces <= 4 events, <= 4 KiB JSON byte cap, and shared 32 KiB L1 budget with handoffContext', async () => {
    const db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
    cleanups.push(async () => db.close())
    const now = '2026-11-29T00:00:00.000Z'
    const projectId = randomUUID()
    const sessionId = randomUUID()
    db.projectCatalogRepository.add({
      id: projectId,
      name: 'Broker',
      directoryPath: '/broker',
      kind: 'git',
      createdAt: now,
    })
    db.sessionRepository.create(
      { id: sessionId, projectId, title: 'Broker Session', createdAt: now },
      defaultSettings,
    )

    // Insert 6 restore events with long file paths to force both event-count and 4 KiB trimming.
    for (let index = 0; index < 6; index += 1) {
      db.drizzle
        .insert(agentEventJournal)
        .values({
          sessionId,
          sequence: index,
          runId: `checkpoint_restore:${randomUUID()}`,
          eventType: 'workspace.checkpoint_restored',
          payload: JSON.stringify({
            checkpointId: randomUUID(),
            appliedFileCount: 25,
            files: Array.from({ length: 25 }, (_, fileIdx) => ({
              path: `packages/very-long-workspace-path-${index}/nested/module-${fileIdx}/component.ts`,
              action: 'modify',
            })),
          }),
          createdAt: now,
        })
        .run()
    }

    const broker = new CrossAgentContextBroker({ conversations: db.conversationRepository })
    const envelope: AgentPromptEnvelope = {
      version: 'pact-agent-prompt-v1',
      sessionId,
      targetAgentId: 'claude',
      message: { id: randomUUID(), content: 'Continue work' },
      comments: [],
      handoffContext: Array.from({ length: 8 }, (_, idx) => ({
        messageId: randomUUID(),
        speaker: 'codex' as const,
        content: `Handoff ${idx}: ${'x'.repeat(3900)}`,
        comments: [],
      })),
    }

    broker.attachWorkspaceStateEvents(envelope, sessionId, 'claude', 1)

    expect(envelope.workspaceStateEvents).toBeDefined()
    expect(envelope.workspaceStateEvents!.length).toBeGreaterThan(0)
    expect(envelope.workspaceStateEvents!.length).toBeLessThanOrEqual(
      WORKSPACE_STATE_SYNC_MAX_EVENTS,
    )
    const eventsBytes = Buffer.byteLength(JSON.stringify(envelope.workspaceStateEvents), 'utf8')
    expect(eventsBytes).toBeLessThanOrEqual(WORKSPACE_STATE_SYNC_MAX_BYTES)
    // Newest sequence (5) is preserved when older/excess paths are trimmed.
    expect(envelope.workspaceStateEvents!.at(-1)?.sequence).toBe(5)

    // Shared 32 KiB L1 budget holds across workspaceStateEvents + handoffSpine + handoffContext.
    const totalL1Bytes =
      Buffer.byteLength(JSON.stringify(envelope.workspaceStateEvents ?? []), 'utf8') +
      Buffer.byteLength(JSON.stringify(envelope.handoffSpine ?? []), 'utf8') +
      Buffer.byteLength(JSON.stringify(envelope.handoffContext ?? []), 'utf8')
    expect(totalL1Bytes).toBeLessThanOrEqual(CONTEXT_BROKER_L1_MAX_BYTES)
  })
})

describe('Checkpoint Restore + Layer 1 Sync + Layer 2 Restore & Fork end-to-end', () => {
  describe('default 3-turn session fixture', () => {
    let f: Awaited<ReturnType<typeof createEndToEndFixture>>

    beforeEach(async () => {
      f = await createEndToEndFixture()
    })

    it('previews targetAnchor + forkEligibility and restores files with neutral system divider and Layer 1 sync', async () => {
      const turn2CheckpointId = f.postCheckpointIds[1]!
      const turn2MessageId = f.turns[1]!.assistantMsgId

      const turn2Preview = await f.flow.previewSessionCheckpointRestore({
        sessionId: f.sessionId,
        checkpointId: turn2CheckpointId,
      })
      expect(turn2Preview.ok).toBe(true)
      if (!turn2Preview.ok) return
      expect(turn2Preview.value.targetAnchor).toMatchObject({
        agentId: 'codex',
        messageId: turn2MessageId,
        preview: 'Refined retry policy in src/app.ts.',
      })
      expect(turn2Preview.value.forkEligibility).toMatchObject({
        eligible: true,
        reason: null,
        targetMessageId: turn2MessageId,
        messageRevision: 0,
        settingsRevision: 1,
        fullAccessAgents: [],
      })
      expect(turn2Preview.value.forkEligibility?.sourceRevision).toBeTruthy()

      const baselinePreview = await f.flow.previewSessionCheckpointRestore({
        sessionId: f.sessionId,
        checkpointId: f.baselineCheckpoint.id,
      })
      expect(baselinePreview.ok).toBe(true)
      if (!baselinePreview.ok) return
      expect(baselinePreview.value.forkEligibility?.eligible).toBe(false)
      expect(baselinePreview.value.targetAnchor).toBeNull()

      // Execute Restore only (no fork).
      const restored = await f.flow.restoreSessionCheckpoint({
        sessionId: f.sessionId,
        checkpointId: turn2CheckpointId,
        expectedLiveTreeOid: turn2Preview.value.liveTreeOid,
      })
      expect(restored.ok).toBe(true)
      if (!restored.ok) return
      expect(restored.value.appliedFileCount).toBe(1)
      expect(restored.value.protectiveCheckpoint).not.toBeNull()
      expect(await readFile(join(f.projectRoot, 'src', 'app.ts'), 'utf8')).toBe(
        'export const version = 2\n',
      )

      // Live patch emitted neutral system divider with protectiveCheckpointAvailable = true.
      const dividerPatch = f.patches.find((patch) =>
        patch.messages.some((change) => change.message?.workspaceRestore !== undefined),
      )
      expect(dividerPatch).toBeDefined()
      const dividerChange = dividerPatch!.messages[0]!
      const dividerMessage = dividerChange.message
      expect(dividerMessage.role).toBe('system')
      expect(dividerChange.mode).toBe('replace')
      expect(dividerChange.text).toBe('Restored 1 file')
      expect(dividerMessage.workspaceRestore).toMatchObject({
        targetCheckpointId: turn2CheckpointId,
        protectiveCheckpointId: restored.value.protectiveCheckpoint!.id,
        protectiveCheckpointAvailable: true,
        appliedFileCount: 1,
      })

      // Both Agents now have the Layer 1 workspace.checkpoint_restored sync event unseen.
      for (const agentId of ['claude', 'codex'] as const) {
        const unseen = f.db.conversationRepository.unseenWorkspaceStateEvents(
          f.sessionId,
          agentId,
          1,
        ).events
        expect(unseen).toHaveLength(1)
        expect(unseen[0]).toMatchObject({
          kind: 'checkpoint_restored',
          checkpointId: turn2CheckpointId,
          appliedFileCount: 1,
          files: [{ path: 'src/app.ts', action: 'modify' }],
        })
      }
    })

    it('restores disk and forks cleanly without sourceRevision self-collision, keeping child clean and supporting idempotent replay', async () => {
      const turn2CheckpointId = f.postCheckpointIds[1]!
      const turn2MessageId = f.turns[1]!.assistantMsgId
      const preview = await f.flow.previewSessionCheckpointRestore({
        sessionId: f.sessionId,
        checkpointId: turn2CheckpointId,
      })
      expect(preview.ok).toBe(true)
      if (!preview.ok) return
      const eligibility = preview.value.forkEligibility!
      const operationId = randomUUID()

      const result = await f.flow.restoreAndForkSessionCheckpoint({
        operationId,
        sessionId: f.sessionId,
        checkpointId: turn2CheckpointId,
        expectedLiveTreeOid: preview.value.liveTreeOid,
        messageId: turn2MessageId,
        messageRevision: eligibility.messageRevision!,
        settingsRevision: eligibility.settingsRevision!,
        sourceRevision: eligibility.sourceRevision!,
        confirmedFullAccessAgents: [],
      })
      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.value.restoreResult.appliedFileCount).toBe(1)
      expect(result.value.restoreResult.protectiveCheckpoint).not.toBeNull()
      expect(result.value.fork.status).toBe('created')
      if (result.value.fork.status !== 'created') return

      const childSessionId = result.value.fork.operation.sessionId
      await vi.waitFor(
        () => expect(f.db.conversationRepository.forkOperation(childSessionId)?.ready).toBe(true),
        { interval: 10 },
      )

      // Disk matches Turn 2.
      expect(await readFile(join(f.projectRoot, 'src', 'app.ts'), 'utf8')).toBe(
        'export const version = 2\n',
      )

      // Parent gets the "Restored 1 file & forked" divider + Layer 1 sync event.
      const parentMessages = f.db.conversationRepository.read(f.sessionId).messages
      const parentDivider = parentMessages.find((message) => message.workspaceRestore !== undefined)
      expect(parentDivider).toMatchObject({
        role: 'system',
        content: 'Restored 1 file & forked',
        workspaceRestore: {
          targetCheckpointId: turn2CheckpointId,
          protectiveCheckpointId: result.value.restoreResult.protectiveCheckpoint!.id,
          protectiveCheckpointAvailable: true,
          appliedFileCount: 1,
          forkedSessionId: childSessionId,
        },
      })
      expect(
        f.db.conversationRepository.unseenWorkspaceStateEvents(f.sessionId, 'claude', 1).events,
      ).toHaveLength(1)

      // Child session contains ONLY Turn 1 & Turn 2 messages (4 total), NO restore divider, and ZERO unseen sync events.
      const childMessages = f.db.conversationRepository.read(childSessionId).messages
      expect(childMessages).toHaveLength(4)
      expect(childMessages.some((message) => message.workspaceRestore !== undefined)).toBe(false)
      expect(
        f.db.conversationRepository.unseenWorkspaceStateEvents(childSessionId, 'claude').events,
      ).toEqual([])
      expect(
        f.db.conversationRepository.unseenWorkspaceStateEvents(childSessionId, 'codex').events,
      ).toEqual([])

      // [MED-4]: Idempotent replay with the same operationId returns the truthful persisted receipt
      // without re-mutating disk, and rejects mismatched checkpointId or ordinary forkSession operationIds.
      await writeFile(join(f.projectRoot, 'src', 'app.ts'), 'export const version = 99\n')
      const replay = await f.flow.restoreAndForkSessionCheckpoint({
        operationId,
        sessionId: f.sessionId,
        checkpointId: turn2CheckpointId,
        messageId: turn2MessageId,
        messageRevision: eligibility.messageRevision!,
        settingsRevision: eligibility.settingsRevision!,
        sourceRevision: eligibility.sourceRevision!,
        confirmedFullAccessAgents: [],
      })
      expect(replay).toMatchObject({
        ok: true,
        value: {
          restoreResult: {
            appliedFileCount: 1,
            protectiveCheckpoint: { id: result.value.restoreResult.protectiveCheckpoint!.id },
          },
          fork: {
            status: 'created',
            operation: { sessionId: childSessionId },
          },
        },
      })
      expect(await readFile(join(f.projectRoot, 'src', 'app.ts'), 'utf8')).toBe(
        'export const version = 99\n',
      )

      const swappedCheckpointReplay = await f.flow.restoreAndForkSessionCheckpoint({
        operationId,
        sessionId: f.sessionId,
        checkpointId: f.postCheckpointIds[0]!,
        messageId: turn2MessageId,
        messageRevision: eligibility.messageRevision!,
        settingsRevision: eligibility.settingsRevision!,
        sourceRevision: eligibility.sourceRevision!,
        confirmedFullAccessAgents: [],
      })
      expect(swappedCheckpointReplay).toMatchObject({
        ok: false,
        error: { code: 'CONFLICT', message: expect.stringMatching(/another checkpoint/i) },
      })

      // [MED-2]: Forking the parent AFTER a restore divider was written strips workspaceRestoreJson in the new child.
      const ordinaryForkPrep = await f.flow.forkSession({
        action: 'prepare',
        sourceSessionId: f.sessionId,
        messageId: f.turns[2]!.assistantMsgId,
      })
      expect(ordinaryForkPrep.ok).toBe(true)
      if (!ordinaryForkPrep.ok || ordinaryForkPrep.value.kind !== 'prepared') return
      const ordinaryForkOpId = randomUUID()
      const ordinaryForkRes = await f.flow.forkSession({
        action: 'create',
        operationId: ordinaryForkOpId,
        sourceSessionId: f.sessionId,
        messageId: f.turns[2]!.assistantMsgId,
        sourceRevision: ordinaryForkPrep.value.prepared.sourceRevision,
        messageRevision: ordinaryForkPrep.value.prepared.messageRevision,
        settingsRevision: ordinaryForkPrep.value.prepared.settingsRevision,
        confirmedFullAccessAgents: [],
        workspaceMode: 'main',
      })
      expect(ordinaryForkRes.ok).toBe(true)
      if (!ordinaryForkRes.ok || ordinaryForkRes.value.kind !== 'created') return
      const ordinaryChildId = ordinaryForkRes.value.operation.sessionId
      await vi.waitFor(
        () => expect(f.db.conversationRepository.forkOperation(ordinaryChildId)?.ready).toBe(true),
        { interval: 10 },
      )

      // Replaying ordinary forkSession's operationId via restoreAndForkSessionCheckpoint must return CONFLICT.
      const crossOpReplay = await f.flow.restoreAndForkSessionCheckpoint({
        operationId: ordinaryForkOpId,
        sessionId: f.sessionId,
        checkpointId: f.postCheckpointIds[2]!,
        messageId: f.turns[2]!.assistantMsgId,
        messageRevision: ordinaryForkPrep.value.prepared.messageRevision,
        settingsRevision: ordinaryForkPrep.value.prepared.settingsRevision,
        sourceRevision: ordinaryForkPrep.value.prepared.sourceRevision,
        confirmedFullAccessAgents: [],
      })
      expect(crossOpReplay).toMatchObject({
        ok: false,
        error: {
          code: 'CONFLICT',
          message: expect.stringMatching(/without a checkpoint restore/i),
        },
      })

      // Child created after a parent restore divider must NOT inherit parent workspaceRestoreJson metadata.
      const child2Page = f.db.conversationRepository.readPage({
        scope: 'messages',
        sessionId: ordinaryChildId,
      })
      expect(child2Page.scope).toBe('messages')
      const child2Messages = child2Page.scope === 'messages' ? child2Page.messages : []
      expect(child2Messages.length).toBeGreaterThan(0)
      expect(child2Messages.every((entry) => entry.message.workspaceRestore === undefined)).toBe(
        true,
      )
    })

    it('aborts restoreAndForkSessionCheckpoint on Phase 1 preflight failures with ZERO disk writes', async () => {
      const turn2CheckpointId = f.postCheckpointIds[1]!
      const turn2MessageId = f.turns[1]!.assistantMsgId
      const preview = await f.flow.previewSessionCheckpointRestore({
        sessionId: f.sessionId,
        checkpointId: turn2CheckpointId,
      })
      expect(preview.ok).toBe(true)
      if (!preview.ok) return
      const eligibility = preview.value.forkEligibility!

      // 1. Stale sourceRevision fails before touching disk.
      const staleRes = await f.flow.restoreAndForkSessionCheckpoint({
        operationId: randomUUID(),
        sessionId: f.sessionId,
        checkpointId: turn2CheckpointId,
        messageId: turn2MessageId,
        messageRevision: eligibility.messageRevision!,
        settingsRevision: eligibility.settingsRevision!,
        sourceRevision: 'stale-revision',
        confirmedFullAccessAgents: [],
      })
      expect(staleRes.ok).toBe(false)
      expect(await readFile(join(f.projectRoot, 'src', 'app.ts'), 'utf8')).toBe(
        'export const version = 3\n',
      )

      // 2. Mismatched messageId fails before touching disk.
      const mismatchRes = await f.flow.restoreAndForkSessionCheckpoint({
        operationId: randomUUID(),
        sessionId: f.sessionId,
        checkpointId: turn2CheckpointId,
        messageId: f.turns[0]!.assistantMsgId,
        messageRevision: eligibility.messageRevision!,
        settingsRevision: eligibility.settingsRevision!,
        sourceRevision: eligibility.sourceRevision!,
        confirmedFullAccessAgents: [],
      })
      expect(mismatchRes.ok).toBe(false)
      expect(await readFile(join(f.projectRoot, 'src', 'app.ts'), 'utf8')).toBe(
        'export const version = 3\n',
      )

      // 3. prepareNativeFork failure aborts before touching disk.
      native.failPrepare = true
      const prepFailRes = await f.flow.restoreAndForkSessionCheckpoint({
        operationId: randomUUID(),
        sessionId: f.sessionId,
        checkpointId: turn2CheckpointId,
        messageId: turn2MessageId,
        messageRevision: eligibility.messageRevision!,
        settingsRevision: eligibility.settingsRevision!,
        sourceRevision: eligibility.sourceRevision!,
        confirmedFullAccessAgents: [],
      })
      expect(prepFailRes.ok).toBe(false)
      expect(await readFile(join(f.projectRoot, 'src', 'app.ts'), 'utf8')).toBe(
        'export const version = 3\n',
      )

      // Confirm zero protective snapshots, zero dividers, zero sync events.
      const checkpoints = f.db.workspaceChangesRepository.listCheckpointsPage(
        f.sessionId,
      ).checkpoints
      expect(checkpoints.some((cp) => cp.kind === 'protective_restore')).toBe(false)
      expect(
        f.db.conversationRepository
          .read(f.sessionId)
          .messages.some((message) => message.workspaceRestore !== undefined),
      ).toBe(false)
      expect(
        f.db.conversationRepository.unseenWorkspaceStateEvents(f.sessionId, 'claude', 1).events,
      ).toEqual([])
    })
  })

  describe('claude Full Access session fixture', () => {
    let f: Awaited<ReturnType<typeof createEndToEndFixture>>

    beforeEach(async () => {
      f = await createEndToEndFixture({ claudeFullAccess: true })
    })

    it('enforces Full Access consent in Phase 1 before touching disk, and returns structured partial-failure result when Phase 3 commitFork fails', async () => {
      const turn2CheckpointId = f.postCheckpointIds[1]!
      const turn2MessageId = f.turns[1]!.assistantMsgId
      const preview = await f.flow.previewSessionCheckpointRestore({
        sessionId: f.sessionId,
        checkpointId: turn2CheckpointId,
      })
      expect(preview.ok).toBe(true)
      if (!preview.ok) return
      const eligibility = preview.value.forkEligibility!
      expect(eligibility.fullAccessAgents).toEqual(['claude'])

      // 1. Missing Full Access consent fails in Phase 1 with ZERO disk writes.
      const unconsented = await f.flow.restoreAndForkSessionCheckpoint({
        operationId: randomUUID(),
        sessionId: f.sessionId,
        checkpointId: turn2CheckpointId,
        expectedLiveTreeOid: preview.value.liveTreeOid,
        messageId: turn2MessageId,
        messageRevision: eligibility.messageRevision!,
        settingsRevision: eligibility.settingsRevision!,
        sourceRevision: eligibility.sourceRevision!,
        confirmedFullAccessAgents: [],
      })
      expect(unconsented).toMatchObject({
        ok: false,
        error: { message: expect.stringMatching(/Full access/i) },
      })
      expect(await readFile(join(f.projectRoot, 'src', 'app.ts'), 'utf8')).toBe(
        'export const version = 3\n',
      )

      // 2. With Full Access confirmed, simulate a genuine Phase 3 commitFork failure after Phase 2 disk restore succeeds.
      vi.spyOn(f.db.conversationRepository, 'commitFork').mockImplementationOnce(() => {
        throw new Error('Simulated Phase 3 fork commit failure.')
      })
      const result = await f.flow.restoreAndForkSessionCheckpoint({
        operationId: randomUUID(),
        sessionId: f.sessionId,
        checkpointId: turn2CheckpointId,
        expectedLiveTreeOid: preview.value.liveTreeOid,
        messageId: turn2MessageId,
        messageRevision: eligibility.messageRevision!,
        settingsRevision: eligibility.settingsRevision!,
        sourceRevision: eligibility.sourceRevision!,
        confirmedFullAccessAgents: ['claude'],
      })
      expect(result).toMatchObject({
        ok: true,
        value: {
          restoreResult: { appliedFileCount: 1 },
          fork: {
            status: 'failed',
            error: { message: expect.stringMatching(/Simulated Phase 3 fork commit failure/i) },
          },
        },
      })
      if (!result.ok) return
      expect(result.value.restoreResult.protectiveCheckpoint).not.toBeNull()

      // Restored disk and protective checkpoint remain intact.
      expect(await readFile(join(f.projectRoot, 'src', 'app.ts'), 'utf8')).toBe(
        'export const version = 2\n',
      )
      // Parent gets "Restored 1 file" divider (without forkedSessionId) + Layer 1 sync event.
      const parentDivider = f.db.conversationRepository
        .read(f.sessionId)
        .messages.find((message) => message.workspaceRestore !== undefined)
      expect(parentDivider).toMatchObject({
        role: 'system',
        content: 'Restored 1 file',
        workspaceRestore: {
          targetCheckpointId: turn2CheckpointId,
          protectiveCheckpointId: result.value.restoreResult.protectiveCheckpoint!.id,
          protectiveCheckpointAvailable: true,
          appliedFileCount: 1,
        },
      })
      expect(parentDivider?.workspaceRestore?.forkedSessionId).toBeUndefined()
      expect(
        f.db.conversationRepository.unseenWorkspaceStateEvents(f.sessionId, 'codex', 1).events,
      ).toHaveLength(1)
    })
  })

  describe('post-restore lock and worktree preview tests', () => {
    let f: Awaited<ReturnType<typeof createEndToEndFixture>>

    beforeEach(async () => {
      f = await createEndToEndFixture()
    })

    it('blocks concurrent Restore and Undo during native Fork preparation', async () => {
      const turn2CheckpointId = f.postCheckpointIds[1]!
      const turn2MessageId = f.turns[1]!.assistantMsgId
      const preview = await f.flow.previewSessionCheckpointRestore({
        sessionId: f.sessionId,
        checkpointId: turn2CheckpointId,
      })
      expect(preview.ok).toBe(true)
      if (!preview.ok) return
      const eligibility = preview.value.forkEligibility!

      // 1. Pause Phase 1 inside prepareNativeFork -> concurrent restoreSessionCheckpoint & undoWorkspaceChanges are immediately blocked!
      native.holdPrepare = true
      const inFlight = f.flow.restoreAndForkSessionCheckpoint({
        operationId: randomUUID(),
        sessionId: f.sessionId,
        checkpointId: turn2CheckpointId,
        expectedLiveTreeOid: preview.value.liveTreeOid,
        messageId: turn2MessageId,
        messageRevision: eligibility.messageRevision!,
        settingsRevision: eligibility.settingsRevision!,
        sourceRevision: eligibility.sourceRevision!,
        confirmedFullAccessAgents: [],
      })
      await vi.waitFor(() => expect(native.preparing.length).toBeGreaterThanOrEqual(1))

      const concurrentRestore = await f.flow.restoreSessionCheckpoint({
        sessionId: f.sessionId,
        checkpointId: f.baselineCheckpoint.id,
      })
      expect(concurrentRestore.ok).toBe(false)

      const concurrentUndo = await f.flow.undoWorkspaceChanges({
        changeSetId: f.turns[2]!.runId,
      })
      expect(concurrentUndo.ok).toBe(false)

      // Disk was not touched by either blocked concurrent call.
      expect(await readFile(join(f.projectRoot, 'src', 'app.ts'), 'utf8')).toBe(
        'export const version = 3\n',
      )
      native.failPrepare = true
      native.holdPrepare = false
      native.releasePrepare?.()
      expect((await inFlight).ok).toBe(false)
    })

    it('returns the applied restore result when both Fork commit and divider persistence fail', async () => {
      const turn2CheckpointId = f.postCheckpointIds[1]!
      const turn2MessageId = f.turns[1]!.assistantMsgId
      const preview = await f.flow.previewSessionCheckpointRestore({
        sessionId: f.sessionId,
        checkpointId: turn2CheckpointId,
      })
      expect(preview.ok).toBe(true)
      if (!preview.ok) return
      const eligibility = preview.value.forkEligibility!

      // Fail both post-restore persistence operations.
      vi.spyOn(f.db.conversationRepository, 'commitFork').mockImplementationOnce(() => {
        throw new Error('Simulated commitFork failure')
      })
      vi.spyOn(f.db.conversationRepository, 'recordWorkspaceRestoreOutcome').mockImplementationOnce(
        () => {
          throw new Error('Simulated divider write failure')
        },
      )

      const outcome = await f.flow.restoreAndForkSessionCheckpoint({
        operationId: randomUUID(),
        sessionId: f.sessionId,
        checkpointId: turn2CheckpointId,
        expectedLiveTreeOid: preview.value.liveTreeOid,
        messageId: turn2MessageId,
        messageRevision: eligibility.messageRevision!,
        settingsRevision: eligibility.settingsRevision!,
        sourceRevision: eligibility.sourceRevision!,
        confirmedFullAccessAgents: [],
      })
      // [MED-5]: Even when both commitFork and recordWorkspaceRestoreOutcome fail, restoreResult is NEVER swallowed!
      expect(outcome).toMatchObject({
        ok: true,
        value: {
          restoreResult: { appliedFileCount: 1 },
          fork: {
            status: 'failed',
            error: { message: expect.stringMatching(/Simulated commitFork failure/i) },
          },
        },
      })
      expect(await readFile(join(f.projectRoot, 'src', 'app.ts'), 'utf8')).toBe(
        'export const version = 2\n',
      )
    })

    it('returns schema-valid forkEligibility with targetMessageId: null when previewing checkpoint restore on an isolated worktree session', async () => {
      const projectId = f.db.sessionRepository.find(f.sessionId)!.projectId
      const wtId = randomUUID()
      const now = '2026-11-29T00:00:00.000Z'
      f.db.sessionWorktreeRepository.beginCreate({
        id: wtId,
        projectId,
        branchName: 'feat/isolated-preview',
        baseRef: 'main',
        baseCommitOid: 'a'.repeat(40),
        canonicalPath: f.projectRoot,
        createdAt: now,
      })
      f.db.sessionWorktreeRepository.activateAndBindToSession({
        worktreeId: wtId,
        sessionId: f.sessionId,
        canonicalPath: f.projectRoot,
        branchName: 'feat/isolated-preview',
        baseCommitOid: 'a'.repeat(40),
        requireEmptySession: false,
      })

      const preview = await f.flow.previewSessionCheckpointRestore({
        sessionId: f.sessionId,
        checkpointId: f.postCheckpointIds[1]!,
      })
      expect(preview.ok).toBe(true)
      if (!preview.ok) return
      expect(preview.value.forkEligibility).toEqual({
        eligible: false,
        targetMessageId: null,
        reason:
          'Restore and fork is not supported for isolated worktree Sessions yet. Use Restore without forking instead.',
      })
      expect(preview.value.targetAnchor?.messageId).toBe(f.turns[1]!.assistantMsgId)
    })
  })

  it('[MED-3] returns -1 sentinel when attachWorkspaceStateEvents has no unseen events', async () => {
    const db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
    cleanups.push(async () => db.close())
    const now = '2026-11-29T00:00:00.000Z'
    const projectId = randomUUID()
    const sessionId = randomUUID()
    db.projectCatalogRepository.add({
      id: projectId,
      name: 'Sentinel',
      directoryPath: '/sentinel',
      kind: 'git',
      createdAt: now,
    })
    db.sessionRepository.create(
      { id: sessionId, projectId, title: 'Sentinel Session', createdAt: now },
      defaultSettings,
    )
    const broker = new CrossAgentContextBroker({ conversations: db.conversationRepository })
    const envelope: AgentPromptEnvelope = {
      version: 'pact-agent-prompt-v1',
      sessionId,
      targetAgentId: 'claude',
      message: { id: randomUUID(), content: 'Hello' },
      comments: [],
    }
    expect(broker.attachWorkspaceStateEvents(envelope, sessionId, 'claude', 1)).toBe(-1)
    expect(envelope.workspaceStateEvents).toBeUndefined()
  })
})
