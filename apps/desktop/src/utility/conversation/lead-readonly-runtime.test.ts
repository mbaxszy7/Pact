import { eq } from 'drizzle-orm'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { linkSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { copyFile, cp as copyDirectory, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import type {
  AgentNativeForkInput,
  AgentNativeForkSourceInput,
  AgentRunInput,
} from '@pact/agent-runtime'
import type {
  ConversationSendInput,
  NormalizedAgentEvent,
  RuntimeAgentId,
  SessionRoleInput,
} from '@pact/contracts'

import {
  BUILTIN_ADVISOR_ROLE_ID,
  COLLABORATION_PROTOCOL,
  defaultBuiltInAdvisorRole,
  deriveCollaborationDecision,
  LEAD_ROLE_ID,
} from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'
import { roleDelegations } from '@pact/persistence/schema'

import { ProjectFileReader } from '../project-file/project-file-reader.js'
import { RuntimePreparation } from '../runtime-preparation/runtime-preparation.js'
import { runDirectoryWorker } from '../workspace-changes/directory-worker.test-support.js'
import { WorkspaceChanges } from '../workspace-changes/workspace-changes.js'
import { verifyNonSymlinkBrainEntry } from './agy/frame-validator.js'
import { AgySessionBootstrapper } from './agy/session-bootstrap.js'
import { relayPermissionInputFromRun } from './codex/types.js'
import { collaborationInstructions } from './collaboration-prompt.js'
import { resolveSessionRoleConfig } from './conversation-types.js'
import { Conversation } from './conversation.js'

interface TurnDirective {
  readonly delegate?: {
    readonly roleSlug: string
    readonly goal: string
    readonly doneCriteria: string
  }
  readonly submitPlan?: string
  readonly reviewVerdict?: 'accepted' | 'changes_requested'
  readonly answer?: string
  readonly fail?: boolean
  readonly editFile?: { readonly path: string; readonly content: string }
  readonly hold?: Promise<void>
  readonly onRun?: (input: AgentRunInput) => Promise<void> | void
}

const harness = vi.hoisted(() => ({
  runs: [] as AgentRunInput[],
  forkInputs: [] as AgentNativeForkInput[],
  retireFullAccessCalls: [] as Array<{ sessionId: string; nativeSessionId?: string }>,
  queue: [] as TurnDirective[],
  handler: undefined as ((input: AgentRunInput) => TurnDirective | undefined) | undefined,
}))

function makeForkWitness(input: AgentNativeForkInput, agentId: RuntimeAgentId) {
  return {
    version: 'pact-native-fork-v1' as const,
    sourceNativeSessionId: input.source.nativeSessionId,
    nativeSessionId: input.nativeSessionId ?? `forked-${agentId}-${randomUUID().slice(0, 8)}`,
    sourceCutId: input.source.nativeCutId,
    sourcePrefixHash: input.source.prefixHash,
    candidatePrefixHash: input.source.prefixHash,
    idMap: [[input.source.nativeTurnId, input.source.nativeTurnId] as [string, string]],
    model: input.model,
    effort: input.effort,
    permissionMode: input.permissionMode,
    initializedAt: new Date().toISOString(),
    initializedPrefixHash: input.source.prefixHash,
    initializedPrefixBytes: 100,
    initializedPrefixRecords: 2,
  }
}

function createMockAdapterClass(agentId: RuntimeAgentId) {
  return class {
    readonly executorId = randomUUID()
    async *run(input: AgentRunInput, signal: AbortSignal): AsyncGenerator<NormalizedAgentEvent> {
      yield* runMockAgent(agentId, this.executorId, input, signal)
    }
    async prepareNativeFork(input: AgentNativeForkSourceInput) {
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
      harness.forkInputs.push(input)
      await input.onDispatched(this.executorId)
      input.reportNativeWork({ executorId: this.executorId, state: 'settled' })
      const witness = makeForkWitness(input, agentId)
      await input.onCandidate(witness.nativeSessionId, witness)
      return { nativeSessionId: witness.nativeSessionId, witness }
    }
    async inspectNativeFork(input: AgentNativeForkInput) {
      const witness = makeForkWitness(input, agentId)
      return {
        kind: 'verified' as const,
        ready: true,
        workSettled: true,
        result: { nativeSessionId: witness.nativeSessionId, witness },
      }
    }
    async initializeNativeFork(input: AgentNativeForkInput) {
      harness.forkInputs.push(input)
      const witness = makeForkWitness(input, agentId)
      return { nativeSessionId: witness.nativeSessionId, witness }
    }
    retireFullAccess(args: { cwd?: string; sessionId: string }) {
      harness.retireFullAccessCalls.push({ sessionId: args.sessionId })
      return Promise.resolve()
    }
    dispose() {
      return Promise.resolve()
    }
  }
}

vi.mock('./claude-agent-adapter.js', () => ({
  ClaudeAgentAdapter: createMockAdapterClass('claude'),
}))

vi.mock('./codex-agent-adapter.js', () => ({
  CodexAgentAdapter: createMockAdapterClass('codex'),
}))

vi.mock('./agy-agent-adapter.js', () => ({
  AgyAgentAdapter: createMockAdapterClass('agy'),
}))

async function* runMockAgent(
  agentId: RuntimeAgentId,
  executorId: string,
  input: AgentRunInput,
  signal: AbortSignal,
): AsyncGenerator<NormalizedAgentEvent> {
  harness.runs.push(input)
  const directive = harness.handler?.(input) ?? harness.queue.shift()
  if (directive?.onRun) await directive.onRun(input)

  const nativeSessionId = input.nativeSessionId ?? randomUUID()
  input.host?.lifecycle?.recordExecutor?.(executorId)
  input.host?.lifecycle?.recordDispatch?.('possibly_sent', nativeSessionId, executorId)
  yield { agentId, type: 'session.started', nativeSessionId }
  input.host?.lifecycle?.recordDispatch?.('accepted', nativeSessionId, executorId)
  yield { agentId, type: 'turn.started', turnId: input.runId }

  if (directive?.hold) {
    await new Promise<void>((resolveHold) => {
      const done = () => resolveHold()
      if (signal.aborted) {
        done()
        return
      }
      signal.addEventListener('abort', done, { once: true })
      void directive.hold!.finally(() => {
        signal.removeEventListener('abort', done)
        done()
      })
    })
    if (signal.aborted) {
      yield { agentId, type: 'turn.completed', turnId: input.runId, outcome: 'interrupted' }
      input.host?.effects?.reportNativeEffects?.({
        runId: input.runId,
        generation: input.nativeGeneration!,
        state: 'settled',
      })
      return
    }
  }

  if (directive?.fail) {
    yield {
      agentId,
      type: 'turn.completed',
      turnId: input.runId,
      outcome: 'failed',
    }
    input.host?.effects?.reportNativeEffects?.({
      runId: input.runId,
      generation: input.nativeGeneration!,
      state: 'settled',
    })
    return
  }

  if (directive?.editFile) {
    await writeFile(join(input.cwd, directive.editFile.path), directive.editFile.content, 'utf8')
  }
  if (directive?.delegate) {
    await input.host?.workflow?.enqueueDelegation?.({
      nativeCallId: randomUUID(),
      roleSlug: directive.delegate.roleSlug,
      goal: directive.delegate.goal,
      doneCriteria: directive.delegate.doneCriteria,
    })
  }
  if (directive?.submitPlan) {
    input.host?.workflow?.recordPlan?.({ nativeId: randomUUID(), text: directive.submitPlan })
  }
  const stage = input.promptEnvelope.collaboration?.stage
  if (stage === 'plan_review' || stage === 'code_review') {
    input.host?.workflow?.recordReview?.({
      verdict: directive?.reviewVerdict ?? 'accepted',
    })
  }

  yield {
    agentId,
    type: 'text.completed',
    turnId: input.runId,
    outputId: input.runId,
    text: directive?.answer ?? `${input.roleSlug ?? agentId} ok`,
  }
  yield { agentId, type: 'turn.completed', turnId: input.runId, outcome: 'completed' }
  input.host?.effects?.reportNativeEffects?.({
    runId: input.runId,
    generation: input.nativeGeneration!,
    state: 'settled',
  })
}

const migrationsFolder = resolve(import.meta.dirname, '../../../../../packages/persistence/drizzle')
const cleanups: Array<() => Promise<void>> = []
let templateRoot: string | undefined
let templateGitRepo: string | undefined
let templateDbPath: string | undefined

beforeAll(async () => {
  templateRoot = realpathSync(await mkdtemp(join(tmpdir(), 'pact-lead-ro-tpl-')))
  templateGitRepo = join(templateRoot, 'repo')
  templateDbPath = join(templateRoot, 'pact.sqlite')
  await mkdir(templateGitRepo, { recursive: true })
  execFileSync('git', ['init', '-q'], { cwd: templateGitRepo })
  execFileSync('git', ['config', 'user.email', 'test@pact.local'], { cwd: templateGitRepo })
  execFileSync('git', ['config', 'user.name', 'Pact Test'], { cwd: templateGitRepo })
  await writeFile(join(templateGitRepo, 'README.md'), '# Lead Read-Only Runtime Test\n', 'utf8')
  execFileSync('git', ['add', 'README.md'], { cwd: templateGitRepo })
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: templateGitRepo })
  const tplDb = await PactDatabase.open({ filePath: templateDbPath, migrationsFolder })
  tplDb.close()
})

afterAll(async () => {
  if (templateRoot) {
    await rm(templateRoot, { recursive: true, force: true })
    templateRoot = undefined
    templateGitRepo = undefined
    templateDbPath = undefined
  }
})

afterEach(async () => {
  harness.runs.length = 0
  harness.forkInputs.length = 0
  harness.retireFullAccessCalls.length = 0
  harness.queue.length = 0
  harness.handler = undefined
  await Promise.all(cleanups.splice(0).map((fn) => fn()))
})

function makeCoderRole(overrides: Partial<SessionRoleInput> = {}): SessionRoleInput {
  return {
    id: overrides.id ?? randomUUID(),
    slug: overrides.slug ?? 'coder',
    isBuiltin: false,
    displayName: overrides.displayName ?? 'Coder',
    specialty: overrides.specialty ?? 'Implements code changes and tests',
    capability: overrides.capability ?? 'write',
    writeScope: overrides.writeScope ?? ['*'],
    agentId: overrides.agentId ?? 'claude',
    model: overrides.model ?? null,
    effort: overrides.effort ?? null,
    speed: overrides.speed ?? 'native',
    instructions: overrides.instructions ?? 'Implement approved edits carefully.',
    position: overrides.position ?? 1,
  }
}

async function createFixture(
  options: {
    leadAgent?: RuntimeAgentId
    leadCapability?: 'read_only' | 'write'
    leadPermissionMode?: 'ask' | 'auto' | 'full' | 'native'
    advisorAgent?: RuntimeAgentId
    extraRoles?: SessionRoleInput[]
    projectKind?: 'git' | 'directory'
    initGitOnDisk?: boolean
  } = {},
) {
  const leadAgent = options.leadAgent ?? 'codex'
  const advisorAgent = options.advisorAgent ?? 'claude'
  const directory = realpathSync(await mkdtemp(join(tmpdir(), 'pact-lead-ro-rt-')))
  const storageDir = realpathSync(await mkdtemp(join(tmpdir(), 'pact-lead-ro-storage-')))
  const dbDir = realpathSync(await mkdtemp(join(tmpdir(), 'pact-lead-ro-db-')))
  if (options.initGitOnDisk !== false) {
    await copyDirectory(templateGitRepo!, directory, { recursive: true })
  }

  const dbPath = join(dbDir, 'pact.sqlite')
  await copyFile(templateDbPath!, dbPath)
  const db = await PactDatabase.open({ filePath: dbPath, migrationsFolder })
  const projectId = randomUUID()
  const sessionId = randomUUID()
  const createdAt = new Date().toISOString()
  db.projectCatalogRepository.add({
    id: projectId,
    name: 'Lead RO Runtime',
    directoryPath: directory,
    kind: options.projectKind ?? (options.initGitOnDisk === false ? 'directory' : 'git'),
    createdAt,
  })
  db.sessionRepository.create(
    { id: sessionId, projectId, title: 'Lead RO Runtime Session', createdAt },
    {
      lead: {
        agentId: leadAgent,
        model: null,
        effort: null,
        speed: 'native',
        ...(options.leadCapability ? { capability: options.leadCapability } : {}),
        ...(options.leadPermissionMode ? { permissionMode: options.leadPermissionMode } : {}),
      },
      roles: [defaultBuiltInAdvisorRole(advisorAgent), ...(options.extraRoles ?? [])],
    },
    null,
    undefined,
    undefined,
    options.leadPermissionMode === 'full' ? { confirmedFullAccess: true } : undefined,
  )

  const preparation = new RuntimePreparation(db.runtimePreparationRepository)
  vi.spyOn(preparation, 'prepareEnvironment').mockResolvedValue(undefined)
  vi.spyOn(preparation, 'findRecoveryExecutable').mockResolvedValue(process.execPath)
  vi.spyOn(preparation, 'inspectReadiness').mockImplementation(async () => ({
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
  }))

  const workspace = new WorkspaceChanges(
    db.workspaceChangesRepository,
    db.sessionRepository,
    db.projectCatalogRepository,
    storageDir,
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

  cleanups.push(async () => {
    await flow.dispose()
    await workspace.dispose()
    db.close()
    await rm(directory, { recursive: true, force: true })
    await rm(storageDir, { recursive: true, force: true })
    await rm(dbDir, { recursive: true, force: true })
  })

  const makeSendInput = (
    content: string,
    targetSessionId: string = sessionId,
  ): ConversationSendInput => {
    const page = db.conversationRepository.readPage({ scope: 'drafts', sessionId: targetSessionId })
    if (page.scope !== 'drafts') throw new Error('Missing drafts page')
    return {
      sessionId: targetSessionId,
      clientMessageId: randomUUID(),
      content,
      commentIds: [],
      expectedCommentsRevision: page.commentsRevision,
    }
  }

  const waitUntilEvent = <T>(
    label: string,
    read: () => T | undefined,
    timeoutMs = 8_000,
  ): Promise<T> => {
    const initial = read()
    if (initial !== undefined) return Promise.resolve(initial)
    return new Promise<T>((resolveWait, rejectWait) => {
      let settled = false
      let unsubscribe: (() => void) | undefined
      let timer: ReturnType<typeof setTimeout> | undefined
      const cleanup = () => {
        if (timer !== undefined) clearTimeout(timer)
        unsubscribe?.()
      }
      const check = () => {
        if (settled) return
        try {
          const value = read()
          if (value !== undefined) {
            settled = true
            cleanup()
            resolveWait(value)
          }
        } catch (error) {
          settled = true
          cleanup()
          rejectWait(error)
        }
      }
      timer = setTimeout(() => {
        if (settled) return
        settled = true
        cleanup()
        rejectWait(new Error(`Timed out waiting for event signal: ${label}`))
      }, timeoutMs)
      unsubscribe = flow.subscribe(() => {
        check()
      })
      check()
    })
  }

  const waitForAwaitingApproval = async (label: string, targetSessionId: string = sessionId) => {
    const pending = await waitUntilEvent(label, () => {
      const candidate = db.conversationRepository.findPendingDelegationForSession(targetSessionId)
      return candidate?.status === 'awaiting_approval' ? candidate : undefined
    })
    expect(pending.status).toBe('awaiting_approval')
    return pending
  }

  const waitForIdle = async (
    targetSessionId: string = sessionId,
    label = 'idle',
    allowedStatuses: readonly string[] = ['idle'],
  ) => {
    await vi.waitFor(
      () => {
        const s = db.sessionRepository.find(targetSessionId)
        const task = db.conversationRepository.collaboration(targetSessionId)
        const pendingDel = db.conversationRepository.hasPendingDelegationForSession(targetSessionId)
        expect({
          label,
          statusOk: Boolean(s && allowedStatuses.includes(s.status)),
          pendingDel,
          taskRunning: task?.status === 'running',
          awaiting: task?.awaitingDelegationId,
          activeExecutions: flow.diagnostics().activeExecutions,
        }).toEqual({
          label,
          statusOk: true,
          pendingDel: false,
          taskRunning: false,
          awaiting: undefined,
          activeExecutions: 0,
        })
      },
      { timeout: 8_000 },
    )
  }

  return {
    db,
    flow,
    sessionId,
    projectId,
    directory,
    makeSendInput,
    waitUntilEvent,
    waitForAwaitingApproval,
    waitForIdle,
  }
}

describe('Lead Read-only Mode runtime & 3-CLI adapter invariants (Astra Checks #1-#5)', () => {
  it('Check #1: 3-CLI physical guards, interactive questions, Agy readOnly fingerprint, hardlink rejection & Agy Full pool release', async () => {
    // 1a. Prompt guidance adapts when Lead is Read-only coordinator
    const roImplPrompt = collaborationInstructions(
      {
        protocol: COLLABORATION_PROTOCOL,
        id: randomUUID(),
        sessionId: randomUUID(),
        kind: 'plan',
        revision: 1,
        owner: 'codex',
        reviewer: 'claude',
        task: 'Ship parser refactor',
        taskMessageId: randomUUID(),
        stage: 'implement',
        actor: 'codex',
        status: 'running',
        automation: 'active',
        openMode: true,
        planAuthor: 'codex',
        runId: randomUUID(),
        inputSequence: 1,
        handledInputSequence: 0,
        planVersion: 1,
        discussionRounds: 0,
        reviewCycles: 0,
        repairAttempts: 0,
      },
      undefined,
      undefined,
      { leadReadOnly: true },
    )
    expect(roImplPrompt).toContain('Read-only')
    expect(roImplPrompt).toContain('delegate_role')

    // 1b. Codex relay permission input allows interactive questions on Read-only Lead root turns,
    //     inherits permissionMode on non-frozen roleReadOnly, clamps permissionMode to 'ask' on
    //     strictFrozenReadOnly, and blocks interactive questions on specialists / review stages.
    const relaySessionId = randomUUID()
    const basePromptEnvelope: AgentRunInput['promptEnvelope'] = {
      version: 'pact-agent-prompt-v1',
      sessionId: relaySessionId,
      message: { id: randomUUID(), content: 'Clarify requirements' },
      comments: [],
    }
    const leadRoRelay = relayPermissionInputFromRun({
      sessionId: relaySessionId,
      runId: randomUUID(),
      cwd: '/tmp',
      permissionMode: 'full',
      roleId: LEAD_ROLE_ID,
      subagentDepth: 0,
      turnWriteAccess: 'read_only',
      model: null,
      effort: null,
      promptEnvelope: basePromptEnvelope,
    })
    expect(leadRoRelay.readOnly).toBe(true)
    expect(leadRoRelay.roleReadOnly).toBe(true)
    expect(leadRoRelay.strictFrozenReadOnly).toBe(false)
    expect(leadRoRelay.permissionMode).toBe('full')
    expect(leadRoRelay.allowInteractiveQuestions).toBe(true)

    const frozenLeadRoRelay = relayPermissionInputFromRun({
      sessionId: relaySessionId,
      runId: randomUUID(),
      cwd: '/tmp',
      permissionMode: 'full',
      roleId: LEAD_ROLE_ID,
      subagentDepth: 0,
      turnWriteAccess: 'read_only',
      strictFrozenReadOnly: true,
      model: null,
      effort: null,
      promptEnvelope: basePromptEnvelope,
    })
    expect(frozenLeadRoRelay.strictFrozenReadOnly).toBe(true)
    expect(frozenLeadRoRelay.permissionMode).toBe('ask')

    const specialistRoRelay = relayPermissionInputFromRun({
      sessionId: relaySessionId,
      runId: randomUUID(),
      cwd: '/tmp',
      permissionMode: 'full',
      roleId: BUILTIN_ADVISOR_ROLE_ID,
      subagentDepth: 1,
      turnWriteAccess: 'read_only',
      model: null,
      effort: null,
      promptEnvelope: basePromptEnvelope,
    })
    expect(specialistRoRelay.readOnly).toBe(true)
    expect(specialistRoRelay.roleReadOnly).toBe(true)
    expect(specialistRoRelay.permissionMode).toBe('full')
    expect(specialistRoRelay.allowInteractiveQuestions).toBe(false)

    // 1c. Agy effective settings fingerprint changes when readOnly toggles
    const writeFp = AgySessionBootstrapper.prototype.buildEffectiveExecutionSettings(
      'gemini-4',
      'high',
      true,
      'ask',
      false,
    )
    const roFp = AgySessionBootstrapper.prototype.buildEffectiveExecutionSettings(
      'gemini-4',
      'high',
      true,
      'ask',
      true,
    )
    expect(writeFp?.configurationSha256).toBeTruthy()
    expect(roFp?.configurationSha256).toBeTruthy()
    expect(writeFp?.configurationSha256).not.toBe(roFp?.configurationSha256)

    // 1d. Agy brain entry hardlink guard rejects files with nlink > 1
    const rawBrainDir = await mkdtemp(join(tmpdir(), 'pact-agy-hardlink-'))
    cleanups.push(() => rm(rawBrainDir, { recursive: true, force: true }))
    const brainDir = realpathSync(rawBrainDir)
    const singleFile = join(brainDir, 'plan.md')
    const linkedFile = join(brainDir, 'plan-hardlink.md')
    mkdirSync(join(brainDir, 'sub'), { recursive: true })
    writeFileSync(singleFile, '# Plan\n', 'utf8')
    expect(verifyNonSymlinkBrainEntry(singleFile, 'file')).toBe('exists')
    linkSync(singleFile, linkedFile)
    expect(verifyNonSymlinkBrainEntry(linkedFile, 'file')).toBe('invalid')

    // 1e. Agy Full lease release on Lead switch to read_only vs preservation when writable agy role exists
    const fNoWriter = await createFixture({
      leadAgent: 'agy',
      leadCapability: 'write',
      leadPermissionMode: 'full',
      advisorAgent: 'claude',
    })
    harness.queue.push({ answer: 'Agy write turn done.' })
    expect((await fNoWriter.flow.send(fNoWriter.makeSendInput('Warm up Agy'))).ok).toBe(true)
    await fNoWriter.waitForIdle()
    const sNoWriter = fNoWriter.db.sessionRepository.find(fNoWriter.sessionId)!
    fNoWriter.db.sessionRepository.saveSettings(fNoWriter.sessionId, {
      lead: { ...sNoWriter.settings.lead, capability: 'read_only' },
      roles: sNoWriter.settings.roles,
    })
    await fNoWriter.flow.reconcileSessionSettingsChanged(fNoWriter.sessionId)
    expect(harness.retireFullAccessCalls.some((c) => c.sessionId === fNoWriter.sessionId)).toBe(
      true,
    )

    harness.retireFullAccessCalls.length = 0
    const fWithAgyCoder = await createFixture({
      leadAgent: 'agy',
      leadCapability: 'write',
      leadPermissionMode: 'full',
      advisorAgent: 'claude',
      extraRoles: [makeCoderRole({ slug: 'agy-coder', agentId: 'agy', capability: 'write' })],
    })
    harness.queue.push({ answer: 'Agy write turn done.' })
    expect((await fWithAgyCoder.flow.send(fWithAgyCoder.makeSendInput('Warm up Agy 2'))).ok).toBe(
      true,
    )
    await fWithAgyCoder.waitForIdle()
    const sWithAgyCoder = fWithAgyCoder.db.sessionRepository.find(fWithAgyCoder.sessionId)!
    fWithAgyCoder.db.sessionRepository.saveSettings(fWithAgyCoder.sessionId, {
      lead: { ...sWithAgyCoder.settings.lead, capability: 'read_only' },
      roles: sWithAgyCoder.settings.roles,
    })
    await fWithAgyCoder.flow.reconcileSessionSettingsChanged(fWithAgyCoder.sessionId)
    expect(harness.retireFullAccessCalls.some((c) => c.sessionId === fWithAgyCoder.sessionId)).toBe(
      false,
    )
  })

  it('Check #2: pauses queued Lead input on read_only->write upgrade and clamps resumed Lead on write->read_only downgrade during specialist', async () => {
    // 2a. Downgrade write -> read_only while @coder specialist is running -> resumed Lead MUST run read_only + ask!
    let releaseSpecialist!: () => void
    const specialistHold = new Promise<void>((resolveHold) => {
      releaseSpecialist = resolveHold
    })
    const f = await createFixture({
      leadAgent: 'codex',
      leadCapability: 'write',
      leadPermissionMode: 'full',
      advisorAgent: 'claude',
      extraRoles: [makeCoderRole({ agentId: 'claude' })],
    })
    harness.queue.push(
      {
        delegate: { roleSlug: 'coder', goal: 'Edit foo.ts', doneCriteria: 'foo.ts created' },
        answer: 'Delegating foo.ts to @coder.',
      },
      {
        hold: specialistHold,
        editFile: { path: 'foo.ts', content: 'export const foo = 1\n' },
        answer: 'Created foo.ts.',
      },
      {
        answer: 'Verified foo.ts as read-only Lead.',
      },
    )
    expect((await f.flow.send(f.makeSendInput('Create foo.ts via coder'))).ok).toBe(true)

    // Under leadPermissionMode='full', @coder write delegation auto-approves immediately without awaiting_approval.
    // Wait until specialist is actively running, then downgrade Lead to read_only!
    await vi.waitFor(
      () => {
        expect(harness.runs.some((r) => r.roleSlug === 'coder')).toBe(true)
      },
      { timeout: 5_000 },
    )
    expect(
      f.db.conversationRepository.findPendingDelegationForSession(f.sessionId)?.status,
    ).not.toBe('awaiting_approval')
    const cur = f.db.sessionRepository.find(f.sessionId)!
    f.db.sessionRepository.saveSettings(f.sessionId, {
      lead: { ...cur.settings.lead, capability: 'read_only' },
      roles: cur.settings.roles,
    })
    await f.flow.reconcileSessionSettingsChanged(f.sessionId)
    releaseSpecialist()
    await f.waitForIdle()

    // The resumed Lead run MUST have been monotonically clamped to turnWriteAccess='read_only'
    // (while non-frozen roleReadOnly inherits session leadPermissionMode).
    const leadRuns = harness.runs.filter((r) => (r.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID)
    expect(leadRuns.length).toBeGreaterThanOrEqual(2)
    const resumedLead = leadRuns.at(-1)!
    expect(resumedLead.turnWriteAccess).toBe('read_only')
    expect(resumedLead.permissionMode).toBe('full')

    // 2b. Upgrading read_only -> write while a Lead message is queued pauses the queue (no silent escalation)
    let releaseLeadRun!: () => void
    const leadHold = new Promise<void>((resolveHold) => {
      releaseLeadRun = resolveHold
    })
    harness.runs.length = 0
    harness.queue.push({ hold: leadHold, answer: 'First read-only turn done.' })
    expect((await f.flow.send(f.makeSendInput('First turn while read-only'))).ok).toBe(true)
    await f.waitUntilEvent('check2-lead-running', () =>
      harness.runs.length === 1 ? harness.runs[0] : undefined,
    )

    // Queue a second Lead message while Lead is read_only
    expect((await f.flow.send(f.makeSendInput('Queued read-only message'))).ok).toBe(true)
    const beforeRelease = f.db.conversationRepository.queueState(f.sessionId)
    expect(beforeRelease.input).toBeTruthy()

    releaseLeadRun()
    await f.waitForIdle()
    // Queued message drained as read_only (never escalated)
    expect(harness.runs.every((r) => r.turnWriteAccess === 'read_only')).toBe(true)

    // 2c. An idle read-only Lead can answer alongside the writer. A second message
    // queues behind that reply and must retain its original read-only authority.
    const progress = Promise.withResolvers<void>()
    let releaseSpec2!: () => void
    const specHold2 = new Promise<void>((r) => {
      releaseSpec2 = r
    })
    harness.runs.length = 0
    harness.queue.push(
      {
        delegate: { roleSlug: 'coder', goal: 'Edit bar.ts', doneCriteria: 'bar.ts created' },
        answer: 'Delegating bar.ts.',
      },
      {
        hold: specHold2,
        editFile: { path: 'bar.ts', content: 'export const bar = 1\n' },
        answer: 'Created bar.ts.',
      },
      { hold: progress.promise, answer: 'Editing bar.ts.' },
      { answer: 'Resumed after bar.ts.' },
    )
    expect((await f.flow.send(f.makeSendInput('Create bar.ts'))).ok).toBe(true)
    await vi.waitFor(() => expect(harness.runs.some((r) => r.roleSlug === 'coder')).toBe(true), {
      timeout: 5_000,
    })
    expect((await f.flow.send(f.makeSendInput('Status while editing'))).ok).toBe(true)
    await vi.waitFor(() => expect(harness.runs).toHaveLength(3))
    expect(harness.runs[2]?.turnWriteAccess).toBe('read_only')
    expect(f.db.conversationRepository.queueState(f.sessionId).input).toBeNull()
    expect((await f.flow.send(f.makeSendInput('Follow-up queued as read-only'))).ok).toBe(true)
    expect(f.db.conversationRepository.queueState(f.sessionId).input).toBeTruthy()
    // Upgrade at the committed Lead ending, before the next queue scan.
    const leadId = harness.runs[2]!.runId
    const ended = f.waitUntilEvent('check2-lead-ended', () =>
      f.db.conversationRepository.findRun(leadId)?.status === 'completed' ? true : undefined,
    )
    progress.resolve()
    await ended
    const curBeforeUpgrade = f.db.sessionRepository.find(f.sessionId)!
    f.db.sessionRepository.saveSettings(f.sessionId, {
      lead: { ...curBeforeUpgrade.settings.lead, capability: 'write' },
      roles: curBeforeUpgrade.settings.roles,
    })
    await f.flow.reconcileSessionSettingsChanged(f.sessionId)
    releaseSpec2()
    await f.waitForIdle()
    // The queued read-only follow-up MUST have paused the input rather than silently escalating to write!
    await vi.waitFor(
      () => {
        const afterUpgradeQueue = f.db.conversationRepository.queueState(f.sessionId)
        expect(afterUpgradeQueue.input?.state).toBe('paused')
        expect(afterUpgradeQueue.input?.reason).toMatch(/Lead was upgraded to file-editing/iu)
      },
      { timeout: 5_000 },
    )
    expect(
      harness.runs.some(
        (r) => r.promptEnvelope.message.content === 'Follow-up queued as read-only',
      ),
    ).toBe(false)
  }, 15_000)

  it('Check #3: /plan -> Implement plan under Read-only Lead with 2 sequential @coder delegations + Review code', async () => {
    const f = await createFixture({
      leadAgent: 'codex',
      leadCapability: 'read_only',
      leadPermissionMode: 'full',
      advisorAgent: 'claude',
      extraRoles: [makeCoderRole({ agentId: 'claude' })],
    })

    // 1. /plan -> Lead drafts plan v1 (turnWriteAccess: read_only, permissionMode: ask)
    harness.queue.push({
      submitPlan: '# Implementation Plan\n\n1. Create part1.ts\n2. Create part2.ts',
      answer: 'Drafted Plan v1.',
    })
    expect((await f.flow.send(f.makeSendInput('/plan Create two helper modules'))).ok).toBe(true)
    await f.waitForIdle()
    expect(harness.runs[0]?.turnWriteAccess).toBe('read_only')
    expect(harness.runs[0]?.permissionMode).toBe('ask')

    // 2. Chief Advisor reviews and accepts Plan v1
    const afterPlan = f.db.conversationRepository.collaboration(f.sessionId)!
    harness.queue.push({ reviewVerdict: 'accepted', answer: 'Plan v1 approved.' })
    expect(
      (
        await f.flow.actOnCollaboration({
          sessionId: f.sessionId,
          taskId: afterPlan.id,
          revision: afterPlan.revision,
          clientMessageId: randomUUID(),
          action: 'review_plan',
        })
      ).ok,
    ).toBe(true)
    await f.waitForIdle()

    // 3. Implement plan -> Read-only Lead delegates part 1 to @coder, then part 2 to @coder
    const approved = f.db.conversationRepository.collaboration(f.sessionId)!
    harness.queue.push(
      {
        delegate: { roleSlug: 'coder', goal: 'Write part1.ts', doneCriteria: 'part1.ts exists' },
        answer: 'Delegating part 1 to @coder.',
      },
      {
        editFile: { path: 'part1.ts', content: 'export const part1 = 1\n' },
        answer: 'Wrote part1.ts.',
      },
      {
        delegate: { roleSlug: 'coder', goal: 'Write part2.ts', doneCriteria: 'part2.ts exists' },
        answer: 'Delegating part 2 to @coder.',
      },
      {
        answer: 'Part 1 implemented via @coder; part 2 blocked without approval prompt under Full.',
      },
    )
    expect(
      (
        await f.flow.actOnCollaboration({
          sessionId: f.sessionId,
          taskId: approved.id,
          revision: approved.revision,
          clientMessageId: randomUUID(),
          action: 'execute',
        })
      ).ok,
    ).toBe(true)

    // The first edit changed the checkout covered by plan review. Under double Full access,
    // unverified workspace review evidence must settle blocked (0 awaiting_approval cards).
    await f.waitForIdle()
    expect(f.db.conversationRepository.findPendingDelegationForSession(f.sessionId)).toBeUndefined()
    const delegations = f.db.drizzle
      .select()
      .from(roleDelegations)
      .where(eq(roleDelegations.sessionId, f.sessionId))
      .all()
    expect(delegations).toHaveLength(2)
    expect(delegations.find((d) => d.goal === 'Write part1.ts')?.status).toBe('completed')
    const secondDelegation = delegations.find((d) => d.goal === 'Write part2.ts')
    expect(secondDelegation?.status).toBe('failed')
    expect(secondDelegation?.declineCode).toBe('dispatch_failed')
    expect(secondDelegation?.declineReason).toMatch(/Full access|workspace/iu)

    // Lead stayed read_only on every turn: frozen /plan clamped to 'ask', implement coordinator inherits 'full'.
    const leadRuns = harness.runs.filter((r) => (r.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID)
    for (const run of leadRuns) {
      expect(run.turnWriteAccess).toBe('read_only')
      expect(run.permissionMode).toBe(run.strictFrozenReadOnly ? 'ask' : 'full')
    }
    const coderRuns = harness.runs.filter((r) => r.roleSlug === 'coder')
    expect(coderRuns).toHaveLength(1)

    // 4. Review code runs Chief Advisor cleanly
    const afterImpl = f.db.conversationRepository.collaboration(f.sessionId)!
    expect(afterImpl.codeRunId).toBeTruthy()
    harness.queue.push({ reviewVerdict: 'accepted', answer: 'Both modules look clean.' })
    expect(
      (
        await f.flow.actOnCollaboration({
          sessionId: f.sessionId,
          taskId: afterImpl.id,
          revision: afterImpl.revision,
          clientMessageId: randomUUID(),
          action: 'review_code',
        })
      ).ok,
    ).toBe(true)
    await f.waitForIdle()
    expect(f.db.conversationRepository.collaboration(f.sessionId)?.review?.verdict).toBe('accepted')
  }, 15_000)

  it('Check #4: Fix issues under Read-only Lead stays unresolved on Skip, specialist failure, and Stop, and resolves once @coder completes', async () => {
    const f = await createFixture({
      leadAgent: 'codex',
      leadCapability: 'read_only',
      leadPermissionMode: 'ask',
      advisorAgent: 'claude',
      extraRoles: [makeCoderRole({ agentId: 'claude' })],
    })

    // Seed an open-mode plan -> implement -> code_review(changes_requested)
    harness.queue.push({
      submitPlan: '# Plan\n\nWrite target.ts',
      answer: 'Drafted plan.',
    })
    expect((await f.flow.send(f.makeSendInput('/plan Write target.ts'))).ok).toBe(true)
    await f.waitForIdle()

    let task = f.db.conversationRepository.collaboration(f.sessionId)!
    harness.queue.push({ reviewVerdict: 'accepted', answer: 'Approved.' })
    await f.flow.actOnCollaboration({
      sessionId: f.sessionId,
      taskId: task.id,
      revision: task.revision,
      clientMessageId: randomUUID(),
      action: 'review_plan',
    })
    await f.waitForIdle()

    task = f.db.conversationRepository.collaboration(f.sessionId)!
    harness.queue.push(
      {
        delegate: { roleSlug: 'coder', goal: 'Write target.ts', doneCriteria: 'target.ts written' },
        answer: 'Delegating initial write.',
      },
      { editFile: { path: 'target.ts', content: 'export const v = 1\n' }, answer: 'Done.' },
      { answer: 'Implemented.' },
    )
    await f.flow.actOnCollaboration({
      sessionId: f.sessionId,
      taskId: task.id,
      revision: task.revision,
      clientMessageId: randomUUID(),
      action: 'execute',
    })
    const initDel = await f.waitForAwaitingApproval('init')
    await f.flow.respondRoleDelegation({
      sessionId: f.sessionId,
      delegationId: initDel.id,
      decision: 'allow_once',
      expectedPromptId: initDel.approvalPrompt!.promptId,
    })
    await f.waitForIdle()

    // Code review requests changes
    task = f.db.conversationRepository.collaboration(f.sessionId)!
    harness.queue.push({ reviewVerdict: 'changes_requested', answer: 'Bump v to 2.' })
    await f.flow.actOnCollaboration({
      sessionId: f.sessionId,
      taskId: task.id,
      revision: task.revision,
      clientMessageId: randomUUID(),
      action: 'review_code',
    })
    await f.waitForIdle()

    // Outcome A: User clicks Skip (decline) -> finding stays unresolved!
    task = f.db.conversationRepository.collaboration(f.sessionId)!
    expect(task.review?.verdict).toBe('changes_requested')
    harness.queue.push(
      {
        delegate: { roleSlug: 'coder', goal: 'Bump v to 2', doneCriteria: 'v === 2' },
        answer: 'Delegating fix.',
      },
      { answer: 'Skipped by user, no file edited.' },
    )
    await f.flow.actOnCollaboration({
      sessionId: f.sessionId,
      taskId: task.id,
      revision: task.revision,
      clientMessageId: randomUUID(),
      action: 'fix',
    })
    const skipDel = await f.waitForAwaitingApproval('outcomeA-skip')
    await f.flow.respondRoleDelegation({
      sessionId: f.sessionId,
      delegationId: skipDel.id,
      decision: 'decline',
      expectedPromptId: skipDel.approvalPrompt!.promptId,
    })
    await f.waitForIdle(f.sessionId, 'outcomeA-skip')
    task = f.db.conversationRepository.collaboration(f.sessionId)!
    expect(task.review?.resolvedByRunId).toBeUndefined()

    // Outcome B: Specialist fails -> finding STILL stays unresolved!
    harness.queue.push(
      {
        delegate: { roleSlug: 'coder', goal: 'Bump v to 2', doneCriteria: 'v === 2' },
        answer: 'Delegating fix retry.',
      },
      { fail: true },
      { answer: 'Specialist failed, no file edited.' },
    )
    await f.flow.actOnCollaboration({
      sessionId: f.sessionId,
      taskId: task.id,
      revision: task.revision,
      clientMessageId: randomUUID(),
      action: 'fix',
    })
    const failDel = await f.waitForAwaitingApproval('outcomeB-fail')
    await f.flow.respondRoleDelegation({
      sessionId: f.sessionId,
      delegationId: failDel.id,
      decision: 'allow_once',
      expectedPromptId: failDel.approvalPrompt!.promptId,
    })
    await f.waitForIdle(f.sessionId, 'outcomeB-fail')
    task = f.db.conversationRepository.collaboration(f.sessionId)!
    expect(task.review?.resolvedByRunId).toBeUndefined()

    // Outcome C: User clicks Stop while specialist is running -> finding STILL stays unresolved!
    let releaseStopped!: () => void
    const stopHold = new Promise<void>((r) => {
      releaseStopped = r
    })
    harness.queue.push(
      {
        delegate: { roleSlug: 'coder', goal: 'Bump v to 2', doneCriteria: 'v === 2' },
        answer: 'Delegating fix before stop.',
      },
      { hold: stopHold },
    )
    await f.flow.actOnCollaboration({
      sessionId: f.sessionId,
      taskId: task.id,
      revision: task.revision,
      clientMessageId: randomUUID(),
      action: 'fix',
    })
    const stopDel = await f.waitForAwaitingApproval('outcomeC-stop')
    await f.flow.respondRoleDelegation({
      sessionId: f.sessionId,
      delegationId: stopDel.id,
      decision: 'allow_once',
      expectedPromptId: stopDel.approvalPrompt!.promptId,
    })
    const stoppedCoderRun = await f.waitUntilEvent('outcomeC-coder-running', () => {
      const latest = harness.runs.at(-1)
      if (latest?.roleSlug !== 'coder') return undefined
      return f.db.conversationRepository.findRun(latest.runId)?.status === 'running'
        ? latest
        : undefined
    })
    expect(stoppedCoderRun.roleSlug).toBe('coder')
    const stoppedCoderRunId = stoppedCoderRun.runId
    expect(f.flow.stop({ sessionId: f.sessionId }).ok).toBe(true)
    releaseStopped()
    await f.waitForIdle(f.sessionId, 'outcomeC-stop', ['idle', 'paused'])
    await f.waitUntilEvent('outcomeC-settled', () => {
      const stoppedRun = f.db.conversationRepository.findRun(stoppedCoderRunId)
      return stoppedRun?.nativeEffectsState === 'settled' ? stoppedRun : undefined
    })
    expect(f.db.conversationRepository.findRun(stoppedCoderRunId)?.nativeEffectsState).toBe(
      'settled',
    )
    task = f.db.conversationRepository.collaboration(f.sessionId)!
    expect(task.review?.resolvedByRunId).toBeUndefined()

    // Outcome D: Retry/Fix succeeds via @coder -> finding IS resolved!
    const nextActions = deriveCollaborationDecision(task).availableActions
    const finalAction = nextActions.includes('fix') ? 'fix' : 'retry'
    expect(nextActions).toContain(finalAction)
    harness.queue.push(
      {
        delegate: { roleSlug: 'coder', goal: 'Bump v to 2', doneCriteria: 'v === 2' },
        answer: 'Delegating final fix.',
      },
      {
        editFile: { path: 'target.ts', content: 'export const v = 2\n' },
        answer: 'Bumped v to 2.',
      },
      { answer: 'Fix verified.' },
    )
    await vi.waitFor(
      async () => {
        const latestTask = f.db.conversationRepository.collaboration(f.sessionId)!
        const finalRes = await f.flow.actOnCollaboration({
          sessionId: f.sessionId,
          taskId: latestTask.id,
          revision: latestTask.revision,
          clientMessageId: randomUUID(),
          action: finalAction,
        })
        expect(finalRes.ok).toBe(true)
      },
      { timeout: 5_000 },
    )
    const okDel = await f.waitForAwaitingApproval('outcomeD-ok')
    await f.flow.respondRoleDelegation({
      sessionId: f.sessionId,
      delegationId: okDel.id,
      decision: 'allow_once',
      expectedPromptId: okDel.approvalPrompt!.promptId,
    })
    await f.waitForIdle(f.sessionId, 'outcomeD-ok')
    task = f.db.conversationRepository.collaboration(f.sessionId)!
    expect(task.review?.resolvedByRunId).toBeTruthy()
  }, 30_000)

  it('Check #5: Read-only + full main session inherits full for non-frozen Lead and Side-Chat while clamping Fork to ask + readOnly', async () => {
    const f = await createFixture({
      leadAgent: 'codex',
      leadCapability: 'read_only',
      leadPermissionMode: 'full',
      advisorAgent: 'claude',
    })
    const session = f.db.sessionRepository.find(f.sessionId)!
    const resolved = resolveSessionRoleConfig(session.settings, 'codex', LEAD_ROLE_ID)
    expect(resolved.roleCapability).toBe('read_only')
    expect(resolved.permissionMode).toBe('full')

    // Run one main turn so native session exists for Side-Chat & Fork (non-frozen roleReadOnly inherits 'full')
    harness.queue.push({ answer: 'Main read-only answer.' })
    expect((await f.flow.send(f.makeSendInput('Inspect architecture'))).ok).toBe(true)
    await f.waitForIdle()
    expect(harness.runs[0]?.permissionMode).toBe('full')
    expect(harness.runs[0]?.turnWriteAccess).toBe('read_only')
    expect(harness.runs[0]?.strictFrozenReadOnly).toBe(false)

    // Create Side-Chat and send a question -> inherits parent permissionMode='full' live while keeping turnWriteAccess='read_only'
    const sideCreated = await f.flow.createSideChat({
      parentSessionId: f.sessionId,
      origin: 'btw',
      operationId: randomUUID(),
    })
    expect(sideCreated.ok).toBe(true)
    if (!sideCreated.ok) throw new Error('expected sideCreated ok')
    harness.queue.push({ answer: 'Side answer.' })
    expect(
      (await f.flow.send(f.makeSendInput('Why this design?', sideCreated.value.sideChat.id))).ok,
    ).toBe(true)
    await f.waitForIdle(sideCreated.value.sideChat.id)
    const sideRun = harness.runs.at(-1)!
    expect(sideRun.permissionMode).toBe('full')
    expect(sideRun.turnWriteAccess).toBe('read_only')
    expect(sideRun.strictFrozenReadOnly).toBe(false)

    // Fork main session -> adapter forkNativeSession receives readOnly: true and permissionMode: 'ask'
    const mainRead = f.db.conversationRepository.read(f.sessionId)
    const assistantMsg = mainRead.messages.find((m) => m.role === 'assistant')!
    expect(assistantMsg).toBeTruthy()
    const prep = await f.flow.forkSession({
      action: 'prepare',
      sourceSessionId: f.sessionId,
      messageId: assistantMsg.id,
    })
    expect(prep.ok).toBe(true)
    if (!prep.ok || prep.value.kind !== 'prepared') throw new Error('expected fork prepare ok')
    const createdFork = await f.flow.forkSession({
      action: 'create',
      sourceSessionId: f.sessionId,
      messageId: assistantMsg.id,
      operationId: randomUUID(),
      sourceRevision: prep.value.prepared.sourceRevision,
      messageRevision: prep.value.prepared.messageRevision,
      settingsRevision: prep.value.prepared.settingsRevision,
      confirmedFullAccessAgents: ['codex'],
      workspaceMode: 'main',
    })
    expect(createdFork.ok).toBe(true)
    await vi.waitFor(() => expect(harness.forkInputs.length).toBeGreaterThanOrEqual(1), {
      timeout: 5_000,
    })
    for (const forkInput of harness.forkInputs) {
      expect(forkInput.readOnly).toBe(true)
      expect(forkInput.permissionMode).toBe('ask')
    }
  }, 15_000)
})
