import { eq, sql } from 'drizzle-orm'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  chmod,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type {
  AgentNativeForkInput,
  AgentNativeForkSourceInput,
  AgentRunInput,
} from '@pact/agent-runtime'
import type {
  AgentNativeForkWitness,
  DefaultSessionSettings,
  NormalizedAgentEvent,
  RuntimeAgentId,
} from '@pact/contracts'

import { serializeAgentPromptEnvelope } from '@pact/agent-runtime'
import { defaultBuiltInAdvisorRole, defaultBuiltInSessionAdvisorRole } from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'
import { agentRuns, conversationMessages } from '@pact/persistence/schema'

import type { UtilityProcessClient } from '../../main/utility-process/client.js'
import type { SessionWorkspaceRootResolver } from '../session-workspace/session-workspace-root.js'

import {
  createRemoteConnectionQuotaState,
  RemoteRpcExecutor,
} from '../../main/modules/remote-host/remote-rpc-executor.js'
import { ProjectFileReader } from '../project-file/project-file-reader.js'
import { RuntimePreparation } from '../runtime-preparation/runtime-preparation.js'
import { SessionWorktreeManager } from '../session-worktree/session-worktree-manager.js'
import { SessionWorktreeError } from '../session-worktree/worktree-path-inspection.js'
import { runDirectoryWorker } from '../workspace-changes/directory-worker.test-support.js'
import { GitLockPool } from '../workspace-changes/git-lock-pool.js'
import { WorkspaceChanges } from '../workspace-changes/workspace-changes.js'
import { Conversation } from './conversation.js'

const migrationsFolder = resolve(import.meta.dirname, '../../../../../packages/persistence/drizzle')

const native = vi.hoisted(() => ({
  forkInputs: [] as AgentNativeForkInput[],
  runInputs: [] as Array<{
    agentId: RuntimeAgentId
    cwd: string
    promptEnvelope: AgentRunInput['promptEnvelope']
    serialized: string
  }>,
}))

function makeWitness(input: AgentNativeForkInput, agentId: RuntimeAgentId): AgentNativeForkWitness {
  const nativeSessionId = `child-${agentId}-${input.operationId.slice(0, 8)}`
  const base: AgentNativeForkWitness = {
    version: 'pact-native-fork-v1',
    sourceNativeSessionId: input.source.nativeSessionId,
    nativeSessionId,
    sourceCutId: input.source.nativeCutId,
    sourcePrefixHash: input.source.prefixHash,
    candidatePrefixHash: input.source.prefixHash,
    candidatePrefixRecords: 2,
    idMap: [[input.source.nativeTurnId, input.source.nativeTurnId]],
    model: input.model,
    effort: input.effort,
    permissionMode: input.permissionMode,
    initializedAt: new Date().toISOString(),
    initializedPrefixHash: input.source.prefixHash,
    initializedPrefixBytes: 120,
    initializedPrefixRecords: 2,
  }
  if (agentId === 'agy' && input.source.agyCut) {
    return {
      ...base,
      provider: 'agy',
      agyCut: input.source.agyCut,
      cutStepIdx: input.source.agyCut.cutStepIdx,
      sourceTrajectoryId: input.source.agyCut.trajectoryId,
      candidateTrajectoryId: nativeSessionId,
    }
  }
  return base
}

class StubForkAdapter {
  constructor(readonly id: RuntimeAgentId) {}
  async prepareNativeFork(input: AgentNativeForkSourceInput) {
    return {
      ...(this.id === 'agy'
        ? {
            provider: 'agy' as const,
            agyCut: {
              version: 'pact-agy-fork-cut-v1' as const,
              trajectoryId: input.nativeSessionId,
              executionId: input.nativeTurnId,
              cutStepIdx: 2,
              genMetadataCount: 1,
              executorMetadataCount: 1,
              mediaCount: 0,
            },
          }
        : {}),
      nativeSessionId: input.nativeSessionId,
      nativeTurnId: input.nativeTurnId,
      nativeCutId: input.nativeTurnId,
      bindingGeneration: input.bindingGeneration,
      throughSequence: input.throughSequence,
      deliveryCursor: input.deliveryCursor,
      prefixHash: createHash('sha256').update(input.nativeSessionId).digest('hex'),
      prefixRecords: 2,
      prefixBytes: 120,
    }
  }
  async forkNativeContext(input: AgentNativeForkInput) {
    native.forkInputs.push(input)
    const executorId = randomUUID()
    await input.onDispatched(executorId)
    input.reportNativeWork({ executorId, state: 'settled' })
    const witness = makeWitness(input, this.id)
    await input.onCandidate(witness.nativeSessionId, witness)
    return { nativeSessionId: witness.nativeSessionId, witness }
  }
  async inspectNativeFork(input: AgentNativeForkInput) {
    const witness = makeWitness(input, this.id)
    return {
      kind: 'verified' as const,
      ready: true,
      workSettled: true,
      result: { nativeSessionId: witness.nativeSessionId, witness },
    }
  }
  async initializeNativeFork(input: AgentNativeForkInput) {
    const witness = makeWitness(input, this.id)
    return { nativeSessionId: witness.nativeSessionId, witness }
  }
  async *run(input: AgentRunInput): AsyncIterable<NormalizedAgentEvent> {
    native.runInputs.push({
      agentId: this.id,
      cwd: input.cwd,
      promptEnvelope: input.promptEnvelope,
      serialized: serializeAgentPromptEnvelope(input.promptEnvelope),
    })
    const nativeSessionId = input.nativeSessionId ?? `native-${this.id}-${randomUUID().slice(0, 8)}`
    const turnId = `turn-${randomUUID().slice(0, 8)}`
    yield { agentId: this.id, type: 'session.started', nativeSessionId }
    yield { agentId: this.id, type: 'turn.started', turnId }
    yield {
      agentId: this.id,
      type: 'text.completed',
      turnId,
      outputId: `out-${turnId}`,
      text: `ack:${this.id}`,
    }
    yield { agentId: this.id, type: 'turn.completed', turnId, outcome: 'completed' }
  }
  async dispose() {
    return undefined
  }
}

vi.mock('./claude-agent-adapter.js', () => ({
  ClaudeAgentAdapter: function ClaudeForkStub() {
    return new StubForkAdapter('claude')
  },
}))
vi.mock('./codex-agent-adapter.js', () => ({
  CodexAgentAdapter: function CodexForkStub() {
    return new StubForkAdapter('codex')
  },
}))
vi.mock('./agy-agent-adapter.js', () => ({
  AgyAgentAdapter: function AgyForkStub() {
    return new StubForkAdapter('agy')
  },
}))

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  native.forkInputs = []
  native.runInputs = []
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    // oxlint-disable-next-line no-await-in-loop -- Sequential fixture teardown.
    await fn()
  }
  vi.restoreAllMocks()
})

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Pact Test',
      GIT_AUTHOR_EMAIL: 'test@pact.local',
      GIT_COMMITTER_NAME: 'Pact Test',
      GIT_COMMITTER_EMAIL: 'test@pact.local',
    },
  }).trim()
}

async function createWorktreeForkFixture(
  options: { monorepoSubdir?: string; leadAgentId?: RuntimeAgentId } = {},
) {
  const leadAgentId: RuntimeAgentId = options.leadAgentId ?? 'codex'
  const advisorAgentId: RuntimeAgentId = leadAgentId === 'claude' ? 'codex' : 'claude'
  const sessionSettings: DefaultSessionSettings = {
    lead: { agentId: leadAgentId, model: null, effort: null },
    roles: [defaultBuiltInAdvisorRole(advisorAgentId)],
  }
  const base = await realpath(await mkdtemp(join(tmpdir(), 'pact-m2-fork-')))
  const repoDir = join(base, 'repo')
  const storageRoot = join(base, 'storage')
  const worktreesRoot = join(base, 'worktrees')
  const dbPath = join(base, 'pact.sqlite')
  mkdirSync(repoDir, { recursive: true })
  mkdirSync(storageRoot, { recursive: true })
  mkdirSync(worktreesRoot, { recursive: true })

  git(repoDir, ['init', '-b', 'main', '--quiet'])
  writeFileSync(join(repoDir, '.gitignore'), '.env.local\nnode_modules/\n', 'utf8')
  writeFileSync(join(repoDir, 'README.md'), '# Monorepo Root\n', 'utf8')

  let projectDir = repoDir
  if (options.monorepoSubdir) {
    projectDir = join(repoDir, options.monorepoSubdir)
    mkdirSync(projectDir, { recursive: true })
    writeFileSync(join(projectDir, 'index.ts'), 'export const app = 0\n', 'utf8')
  } else {
    mkdirSync(join(repoDir, 'src'), { recursive: true })
    writeFileSync(join(repoDir, 'src/app.ts'), 'export const value = 0\n', 'utf8')
    writeFileSync(join(repoDir, 'remove.ts'), 'export const old = true\n', 'utf8')
    writeFileSync(join(repoDir, '.env.tracked'), 'TRACKED=initial\n', 'utf8')
  }
  git(repoDir, ['add', '-A'])
  git(repoDir, ['commit', '--quiet', '-m', 'Initial commit'])
  const initialHeadOid = git(repoDir, ['rev-parse', 'HEAD'])

  // Gitignored local env file in project scope (copied post-materialize with no-overwrite).
  writeFileSync(join(projectDir, '.env.local'), 'SECRET_TOKEN=local-only\n', 'utf8')

  const canonicalProjectDir = await realpath(projectDir)
  const db = await PactDatabase.open({ filePath: dbPath, migrationsFolder })
  const projectId = randomUUID()
  const sourceSessionId = randomUUID()
  const now = new Date().toISOString()

  db.projectCatalogRepository.add({
    id: projectId,
    name: 'M2 Fork Repo',
    directoryPath: canonicalProjectDir,
    kind: 'git',
    createdAt: now,
  })
  db.sessionRepository.create(
    { id: sourceSessionId, projectId, title: 'Main Session', createdAt: now },
    sessionSettings,
  )

  const lockPool = new GitLockPool((msg) => new SessionWorktreeError('WORKSPACE_BUSY', msg))
  let worktreesRef: SessionWorktreeManager | undefined
  const rootResolver: SessionWorkspaceRootResolver = (session, project) =>
    worktreesRef!.resolveSessionWorkspaceRoot(session, project)
  const workspaceChanges = new WorkspaceChanges(
    db.workspaceChangesRepository,
    db.sessionRepository,
    db.projectCatalogRepository,
    storageRoot,
    dbPath,
    rootResolver,
    lockPool,
  )
  const worktrees = new SessionWorktreeManager({
    projects: db.projectCatalogRepository,
    sessions: db.sessionRepository,
    worktrees: db.sessionWorktreeRepository,
    storageRoot,
    worktreesRoot,
    lockPool,
    workspaceChanges,
  })
  worktreesRef = worktrees
  await workspaceChanges.initialize()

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

  const conversation = new Conversation(
    db.conversationRepository,
    db.sessionRepository,
    db.projectCatalogRepository,
    preparation,
    new ProjectFileReader(
      db.sessionRepository,
      db.projectCatalogRepository,
      runDirectoryWorker,
      rootResolver,
    ),
    workspaceChanges,
    undefined,
    undefined,
    undefined,
    rootResolver,
    worktrees,
  )

  cleanups.push(async () => {
    await conversation.dispose()
    await workspaceChanges.dispose()
    await worktrees.dispose()
    db.close()
    await rm(base, { recursive: true, force: true })
  })

  async function recordLeadStep(prompt: string, reply: string, mutate?: () => Promise<void>) {
    const revRow = db.drizzle.all<{ commentsRevision: number; settingsRevision: number }>(
      sql`SELECT comments_revision AS commentsRevision, settings_revision AS settingsRevision FROM sessions WHERE id = ${sourceSessionId}`,
    )[0]
    const started = db.conversationRepository.beginRun({
      sessionId: sourceSessionId,
      clientMessageId: randomUUID(),
      content: prompt,
      expectedCommentsRevision: revRow?.commentsRevision ?? 0,
      commentIds: [],
      agentId: leadAgentId,
      settingsRevision: revRow?.settingsRevision ?? 1,
      model: null,
      effort: null,
    })
    const run = started.run
    const issue = await workspaceChanges.start(run, new AbortController().signal)
    expect(issue).toBeUndefined()
    if (mutate) await mutate()
    const settled = await workspaceChanges.finish(run.id)

    // Complete the Lead run with a visible assistant message + native session/turn IDs.
    db.conversationRepository.applyEvent(sourceSessionId, run.id, {
      agentId: leadAgentId,
      type: 'session.started',
      nativeSessionId: `source-${leadAgentId}-native`,
    })
    db.conversationRepository.applyEvent(sourceSessionId, run.id, {
      agentId: leadAgentId,
      type: 'turn.started',
      turnId: run.id,
    })
    db.conversationRepository.applyEvent(sourceSessionId, run.id, {
      agentId: leadAgentId,
      type: 'text.completed',
      turnId: run.id,
      outputId: `out-${run.id}`,
      text: reply,
    })
    db.conversationRepository.applyEvent(sourceSessionId, run.id, {
      agentId: leadAgentId,
      type: 'turn.completed',
      turnId: run.id,
      outcome: 'completed',
    })
    db.drizzle
      .update(agentRuns)
      .set({ nativeEffectsState: 'settled', dispatchPhase: 'ended' })
      .where(eq(agentRuns.id, run.id))
      .run()

    const assistantMsg = db.drizzle
      .select({ id: conversationMessages.id })
      .from(conversationMessages)
      .where(eq(conversationMessages.runId, run.id))
      .all()
      .find((row) => row.id !== run.userMessageId)
    expect(assistantMsg).toBeDefined()
    return { run, settled, assistantMessageId: assistantMsg!.id }
  }

  return {
    base,
    repoDir,
    projectDir: canonicalProjectDir,
    worktreesRoot,
    initialHeadOid,
    db,
    projectId,
    sourceSessionId,
    workspaceChanges,
    worktrees,
    conversation,
    recordLeadStep,
  }
}

describe('Dual-State Time-Travel Fork into Worktree (M2 R07–R13)', () => {
  it('restores historical checkpoint files (tracked/untracked/deleted/0o755/.env.local) into a new worktree while leaving dirty Main untouched, supports post-prune idempotent replay, and blocks pure Q&A & worktree-source forks (R08, R10, R11, R13)', async () => {
    const f = await createWorktreeForkFixture()

    // Step 1: pure Q&A (0 file edits) -> worktreeFork MUST be disabled with no_code_changes (R13).
    const qaStep = await f.recordLeadStep('Explain architecture', 'Here is an overview.')
    const qaPrep = await f.conversation.forkSession({
      action: 'prepare',
      sourceSessionId: f.sourceSessionId,
      messageId: qaStep.assistantMessageId,
    })
    expect(qaPrep.ok).toBe(true)
    if (!qaPrep.ok || qaPrep.value.kind !== 'prepared') throw new Error('Expected prepared')
    expect(qaPrep.value.prepared.worktreeFork).toEqual({
      available: false,
      unavailableReason: 'no_code_changes',
      checkpointId: null,
      activeWorktreeCount: 0,
    })

    // Step 2: real code edits (modify, untracked, delete, executable bit).
    const step2 = await f.recordLeadStep('Implement Plan A v1', 'Implemented v1.', async () => {
      writeFileSync(join(f.projectDir, 'src/app.ts'), 'export const value = 2\n', 'utf8')
      writeFileSync(join(f.projectDir, 'untracked.ts'), 'export const created = true\n', 'utf8')
      unlinkSync(join(f.projectDir, 'remove.ts'))
      writeFileSync(join(f.projectDir, 'run.sh'), '#!/bin/sh\necho ok\n', 'utf8')
      await new Promise<void>((resolveChmod, rejectChmod) =>
        chmod(join(f.projectDir, 'run.sh'), 0o755, (err) =>
          err ? rejectChmod(err) : resolveChmod(),
        ),
      )
    })
    expect(step2.settled?.postCheckpointId).toBeTruthy()

    // Step 3 + uncommitted Plan A edits in Main (must stay 100% untouched!).
    await f.recordLeadStep('Take route A further', 'Extended route A.', async () => {
      writeFileSync(join(f.projectDir, 'src/app.ts'), 'export const value = 3\n', 'utf8')
      writeFileSync(join(f.projectDir, 'route-a-only.ts'), 'export const a = 3\n', 'utf8')
    })
    writeFileSync(join(f.projectDir, 'src/app.ts'), 'export const value = 999\n', 'utf8')
    writeFileSync(join(f.projectDir, 'dirty-main.ts'), 'export const dirty = true\n', 'utf8')

    // Prepare fork at Step 2 -> worktreeFork MUST be available!
    const prep = await f.conversation.forkSession({
      action: 'prepare',
      sourceSessionId: f.sourceSessionId,
      messageId: step2.assistantMessageId,
    })
    expect(prep.ok).toBe(true)
    if (!prep.ok || prep.value.kind !== 'prepared') throw new Error('Expected prepared')
    expect(prep.value.prepared.worktreeFork).toEqual({
      available: true,
      unavailableReason: null,
      checkpointId: step2.settled!.postCheckpointId!,
      activeWorktreeCount: 0,
    })

    // Create dual-state worktree fork at Step 2.
    const operationId = randomUUID()
    const created = await f.conversation.forkSession({
      action: 'create',
      operationId,
      sourceSessionId: f.sourceSessionId,
      messageId: step2.assistantMessageId,
      messageRevision: prep.value.prepared.messageRevision,
      settingsRevision: prep.value.prepared.settingsRevision,
      sourceRevision: prep.value.prepared.sourceRevision,
      confirmedFullAccessAgents: [],
      workspaceMode: 'worktree',
    })
    expect(created.ok).toBe(true)
    if (!created.ok || created.value.kind !== 'created') throw new Error('Expected created')

    const childSession = created.value.change.session
    expect(childSession.worktree).toBeTruthy()
    expect(childSession.worktree?.status).toBe('active')
    const wtPath = childSession.worktree!.canonicalPath

    // Wait briefly for the background stub native fork to finish.
    await vi.waitFor(() => {
      expect(native.forkInputs.length).toBeGreaterThanOrEqual(1)
    })

    // Verify native fork received targetWorktreeCwd AND sourceCwd (R11).
    expect(native.forkInputs[0]).toMatchObject({
      cwd: wtPath,
      sourceCwd: f.projectDir,
    })

    // Verify target worktree files match Step 2 EXACTLY + .env.local copied + no dirty Main leakage (R08).
    expect(readFileSync(join(wtPath, 'src/app.ts'), 'utf8')).toBe('export const value = 2\n')
    expect(readFileSync(join(wtPath, 'untracked.ts'), 'utf8')).toBe('export const created = true\n')
    expect(existsSync(join(wtPath, 'remove.ts'))).toBe(false)
    expect(existsSync(join(wtPath, 'route-a-only.ts'))).toBe(false)
    expect(existsSync(join(wtPath, 'dirty-main.ts'))).toBe(false)
    expect(readFileSync(join(wtPath, '.env.local'), 'utf8')).toBe('SECRET_TOKEN=local-only\n')
    expect(readFileSync(join(wtPath, '.env.tracked'), 'utf8')).toBe('TRACKED=initial\n')
    expect(
      process.platform === 'win32' || (statSync(join(wtPath, 'run.sh')).mode & 0o111) !== 0,
    ).toBe(true)

    // Verify target HEAD === checkpoint.headCommitOid and clean index (no Pact internal commits).
    expect(git(wtPath, ['rev-parse', 'HEAD'])).toBe(f.initialHeadOid)
    expect(git(wtPath, ['diff', '--cached', '--name-only'])).toBe('')

    // Verify Main directory is 100% untouched.
    expect(readFileSync(join(f.projectDir, 'src/app.ts'), 'utf8')).toBe(
      'export const value = 999\n',
    )
    expect(readFileSync(join(f.projectDir, 'dirty-main.ts'), 'utf8')).toBe(
      'export const dirty = true\n',
    )

    // Verify child session's fresh Session Diff is empty (baseline === materialized treeOid).
    const childDiff = await f.workspaceChanges.readSessionDiff({
      sessionId: childSession.id,
      target: 'working_tree',
    })
    expect(childDiff.unavailableReason).toBeNull()
    expect(childDiff.fileCount).toBe(0)

    // R10 idempotent replay: even AFTER source Step 2 checkpoint is pruned, replaying same operationId succeeds!
    f.db.workspaceChangesRepository.deleteCheckpoints([step2.settled!.postCheckpointId!])
    const replaySame = await f.conversation.forkSession({
      action: 'create',
      operationId,
      sourceSessionId: f.sourceSessionId,
      messageId: step2.assistantMessageId,
      messageRevision: prep.value.prepared.messageRevision,
      settingsRevision: prep.value.prepared.settingsRevision,
      sourceRevision: prep.value.prepared.sourceRevision,
      confirmedFullAccessAgents: [],
      workspaceMode: 'worktree',
    })
    expect(replaySame.ok).toBe(true)
    if (!replaySame.ok || replaySame.value.kind !== 'created') throw new Error('Expected replay')
    expect(replaySame.value.change.session.id).toBe(childSession.id)

    // Replaying same operationId with mismatched workspaceMode='main' fails closed with CONFLICT.
    const replayMismatch = await f.conversation.forkSession({
      action: 'create',
      operationId,
      sourceSessionId: f.sourceSessionId,
      messageId: step2.assistantMessageId,
      messageRevision: prep.value.prepared.messageRevision,
      settingsRevision: prep.value.prepared.settingsRevision,
      sourceRevision: prep.value.prepared.sourceRevision,
      confirmedFullAccessAgents: [],
      workspaceMode: 'main',
    })
    expect(replayMismatch.ok).toBe(false)

    // R13: already-isolated worktree child session still forbids Fork.
    const worktreeSourcePrep = await f.conversation.forkSession({
      action: 'prepare',
      sourceSessionId: childSession.id,
      messageId: step2.assistantMessageId,
    })
    expect(worktreeSourcePrep.ok).toBe(false)
  })

  it('materializes Monorepo subdirectory checkpoints strictly inside sparse-checkout cone scopeRoot (R07)', async () => {
    const f = await createWorktreeForkFixture({ monorepoSubdir: 'packages/app-a' })

    const step1 = await f.recordLeadStep('Update app-a v1', 'Done v1.', async () => {
      writeFileSync(join(f.projectDir, 'index.ts'), 'export const app = 1\n', 'utf8')
      writeFileSync(join(f.projectDir, 'feature.ts'), 'export const feat = 1\n', 'utf8')
    })
    await f.recordLeadStep('Update app-a v2', 'Done v2.', async () => {
      writeFileSync(join(f.projectDir, 'index.ts'), 'export const app = 2\n', 'utf8')
    })

    const prep = await f.conversation.forkSession({
      action: 'prepare',
      sourceSessionId: f.sourceSessionId,
      messageId: step1.assistantMessageId,
    })
    expect(prep.ok).toBe(true)
    if (!prep.ok || prep.value.kind !== 'prepared') throw new Error('Expected prepared')
    expect(prep.value.prepared.worktreeFork?.available).toBe(true)

    const created = await f.conversation.forkSession({
      action: 'create',
      operationId: randomUUID(),
      sourceSessionId: f.sourceSessionId,
      messageId: step1.assistantMessageId,
      messageRevision: prep.value.prepared.messageRevision,
      settingsRevision: prep.value.prepared.settingsRevision,
      sourceRevision: prep.value.prepared.sourceRevision,
      confirmedFullAccessAgents: [],
      workspaceMode: 'worktree',
    })
    expect(created.ok).toBe(true)
    if (!created.ok || created.value.kind !== 'created') throw new Error('Expected created')

    const wtScope = created.value.change.session.worktree!.canonicalPath
    expect(wtScope.endsWith(join('packages', 'app-a'))).toBe(true)
    expect(readFileSync(join(wtScope, 'index.ts'), 'utf8')).toBe('export const app = 1\n')
    expect(readFileSync(join(wtScope, 'feature.ts'), 'utf8')).toBe('export const feat = 1\n')
    expect(readFileSync(join(wtScope, '..', '..', 'README.md'), 'utf8')).toBe('# Monorepo Root\n')
    // Main monorepo keeps v2 untouched.
    expect(readFileSync(join(f.projectDir, 'index.ts'), 'utf8')).toBe('export const app = 2\n')
  })

  it('protects checkpoint against concurrent FIFO pruning and rolls back worktree/branch/DB completely on pre-commit failure (R09, R10)', async () => {
    const f = await createWorktreeForkFixture()
    const step1 = await f.recordLeadStep('Initial edit', 'Done.', async () => {
      writeFileSync(join(f.projectDir, 'src/app.ts'), 'export const value = 1\n', 'utf8')
    })
    const cpId = step1.settled!.postCheckpointId!

    // Protect cpId while running 12 additional rounds (exceeding FIFO retention=10).
    await f.workspaceChanges.withProtectedCheckpoint(f.sourceSessionId, cpId, async () => {
      for (let i = 2; i <= 13; i += 1) {
        // oxlint-disable-next-line no-await-in-loop -- Sequential step commits.
        await f.recordLeadStep(`Step ${i}`, `Done ${i}.`, async () => {
          writeFileSync(join(f.projectDir, 'src/app.ts'), `export const value = ${i}\n`, 'utf8')
        })
      }
      expect(f.workspaceChanges.findCheckpoint(f.sourceSessionId, cpId)).toBeDefined()
    })

    // Inject a pre-commit failure in commitFork -> MUST roll back worktree dir, branch, and DB rows cleanly.
    const latestStep = await f.recordLeadStep('Rollback target', 'Ready.', async () => {
      writeFileSync(join(f.projectDir, 'src/app.ts'), 'export const value = 77\n', 'utf8')
    })
    const prep = await f.conversation.forkSession({
      action: 'prepare',
      sourceSessionId: f.sourceSessionId,
      messageId: latestStep.assistantMessageId,
    })
    if (!prep.ok || prep.value.kind !== 'prepared') throw new Error('Expected prepared')
    const branchesBefore = git(f.repoDir, ['branch', '--list'])
    vi.spyOn(f.db.conversationRepository, 'commitFork').mockImplementationOnce(() => {
      throw new Error('Simulated SQLite commit crash')
    })

    const failed = await f.conversation.forkSession({
      action: 'create',
      operationId: randomUUID(),
      sourceSessionId: f.sourceSessionId,
      messageId: latestStep.assistantMessageId,
      messageRevision: prep.value.prepared.messageRevision,
      settingsRevision: prep.value.prepared.settingsRevision,
      sourceRevision: prep.value.prepared.sourceRevision,
      confirmedFullAccessAgents: [],
      workspaceMode: 'worktree',
    })
    expect(failed.ok).toBe(false)
    expect(f.worktrees.countActiveProjectWorktrees(f.projectId)).toBe(0)
    expect(git(f.repoDir, ['branch', '--list'])).toBe(branchesBefore)
  }, 30_000)

  it('forwards workspaceMode=worktree and preserves worktreeFork availability over RemoteRpcExecutor (v5 R19)', async () => {
    const worktreeFork = {
      available: true as const,
      unavailableReason: null,
      checkpointId: randomUUID(),
      activeWorktreeCount: 1,
    }
    const forkSession = vi.fn<NonNullable<UtilityProcessClient['forkSession']>>(async (input) => {
      if (input.action === 'prepare') {
        return {
          ok: true,
          value: {
            kind: 'prepared',
            prepared: {
              sourceSessionId: input.sourceSessionId,
              messageId: input.messageId,
              messageRevision: 1,
              settingsRevision: 1,
              sourceRevision: 'rev-1',
              sequence: 2,
              preview: 'Reply',
              settings: {
                lead: { agentId: 'codex', model: null, effort: null },
                roles: [defaultBuiltInSessionAdvisorRole('claude')],
              },
              worktreeFork,
            },
          },
        }
      }
      return { ok: false, error: { code: 'CONFLICT', message: 'forwarded-create' } }
    })
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Narrow stub for RemoteRpcExecutor boundary check.
    const executor = new RemoteRpcExecutor({ forkSession } as unknown as UtilityProcessClient)
    const quota = createRemoteConnectionQuotaState(randomUUID())

    const createRes = await executor.execute(
      'session.fork.request',
      {
        input: {
          action: 'create',
          operationId: randomUUID(),
          sourceSessionId: randomUUID(),
          messageId: randomUUID(),
          messageRevision: 1,
          settingsRevision: 1,
          sourceRevision: 'rev-1',
          confirmedFullAccessAgents: [],
          workspaceMode: 'worktree',
        },
      },
      quota,
    )
    expect(createRes).toMatchObject({ ok: false, error: { message: 'forwarded-create' } })
    expect(forkSession).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'create', workspaceMode: 'worktree' }),
    )

    const prepRes = await executor.execute(
      'session.fork.request',
      {
        input: {
          action: 'prepare',
          sourceSessionId: randomUUID(),
          messageId: randomUUID(),
        },
      },
      quota,
    )
    expect(prepRes).toMatchObject({
      ok: true,
      value: {
        kind: 'prepared',
        prepared: { worktreeFork },
      },
    })
  })

  it('materializes checkpoints cleanly in repos with .gitattributes text eol=crlf (Astra XHigh A#8/B#4)', async () => {
    const f = await createWorktreeForkFixture()
    writeFileSync(join(f.repoDir, '.gitattributes'), '*.txt text eol=crlf\n', 'utf8')
    writeFileSync(join(f.repoDir, 'notes.txt'), 'line1\r\nline2\r\n', 'utf8')
    git(f.repoDir, ['add', '.gitattributes', 'notes.txt'])
    git(f.repoDir, ['commit', '--quiet', '-m', 'Add CRLF attributes'])

    const step1 = await f.recordLeadStep('Edit CRLF and TS', 'Done.', async () => {
      writeFileSync(join(f.projectDir, 'src/app.ts'), 'export const value = 42\n', 'utf8')
    })
    const prep = await f.conversation.forkSession({
      action: 'prepare',
      sourceSessionId: f.sourceSessionId,
      messageId: step1.assistantMessageId,
    })
    if (!prep.ok || prep.value.kind !== 'prepared') throw new Error('Expected prepared')
    expect(prep.value.prepared.worktreeFork?.available).toBe(true)

    const created = await f.conversation.forkSession({
      action: 'create',
      operationId: randomUUID(),
      sourceSessionId: f.sourceSessionId,
      messageId: step1.assistantMessageId,
      messageRevision: prep.value.prepared.messageRevision,
      settingsRevision: prep.value.prepared.settingsRevision,
      sourceRevision: prep.value.prepared.sourceRevision,
      confirmedFullAccessAgents: [],
      workspaceMode: 'worktree',
    })
    expect(created.ok).toBe(true)
    if (!created.ok || created.value.kind !== 'created') throw new Error('Expected created')
    const wtPath = created.value.change.session.worktree!.canonicalPath
    expect(readFileSync(join(wtPath, 'notes.txt'), 'utf8')).toBe('line1\r\nline2\r\n')
    expect(readFileSync(join(wtPath, 'src/app.ts'), 'utf8')).toBe('export const value = 42\n')
  })

  it.each(['claude', 'codex', 'agy'] as const)(
    'injects <pact_workspace_transition> exactly once on the first %s worktree-forked turn, never on turn 2, never on main-mode forks, and never duplicates on operationId replay (Opus Finding #1)',
    async (leadAgentId) => {
      const f = await createWorktreeForkFixture({ leadAgentId })
      const step1 = await f.recordLeadStep('Edit app.ts', 'Updated app.ts.', async () => {
        writeFileSync(join(f.projectDir, 'src/app.ts'), 'export const value = 10\n', 'utf8')
      })

      const prep = await f.conversation.forkSession({
        action: 'prepare',
        sourceSessionId: f.sourceSessionId,
        messageId: step1.assistantMessageId,
      })
      if (!prep.ok || prep.value.kind !== 'prepared') throw new Error('Expected prepared')
      expect(prep.value.prepared.worktreeFork?.available).toBe(true)

      const wtOpId = randomUUID()
      const wtCreated = await f.conversation.forkSession({
        action: 'create',
        operationId: wtOpId,
        sourceSessionId: f.sourceSessionId,
        messageId: step1.assistantMessageId,
        messageRevision: prep.value.prepared.messageRevision,
        settingsRevision: prep.value.prepared.settingsRevision,
        sourceRevision: prep.value.prepared.sourceRevision,
        confirmedFullAccessAgents: [],
        workspaceMode: 'worktree',
      })
      if (!wtCreated.ok || wtCreated.value.kind !== 'created') throw new Error('Expected created')
      const wtChild = wtCreated.value.change.session
      const wtPath = wtChild.worktree!.canonicalPath
      const wtBranch = wtChild.worktree!.branchName

      // Wait for native fork side to settle ready before sending child turns.
      await vi.waitFor(() => {
        const op = f.db.conversationRepository.forkOperation(wtChild.id)
        expect(op?.ready).toBe(true)
      })

      // Idempotent replay before first turn must NOT duplicate the transition event.
      const replay = await f.conversation.forkSession({
        action: 'create',
        operationId: wtOpId,
        sourceSessionId: f.sourceSessionId,
        messageId: step1.assistantMessageId,
        messageRevision: prep.value.prepared.messageRevision,
        settingsRevision: prep.value.prepared.settingsRevision,
        sourceRevision: prep.value.prepared.sourceRevision,
        confirmedFullAccessAgents: [],
        workspaceMode: 'worktree',
      })
      expect(replay.ok).toBe(true)

      const sendAndWait = async (sessionId: string, content: string) => {
        const expectedBefore = native.runInputs.length
        const commentsRevision =
          f.db.drizzle.all<{ commentsRevision: number }>(
            sql`SELECT comments_revision AS commentsRevision FROM sessions WHERE id = ${sessionId}`,
          )[0]?.commentsRevision ?? 0
        const res = await f.conversation.send({
          sessionId,
          clientMessageId: randomUUID(),
          content,
          expectedCommentsRevision: commentsRevision,
          commentIds: [],
        })
        expect(res).toMatchObject({ ok: true })
        await vi.waitFor(() => {
          expect(native.runInputs.length).toBeGreaterThan(expectedBefore)
          const runs = f.db.drizzle
            .select({ status: agentRuns.status })
            .from(agentRuns)
            .where(eq(agentRuns.sessionId, sessionId))
            .all()
          expect(runs.every((r) => r.status === 'completed')).toBe(true)
          expect(f.conversation.hasActiveSessionWork(sessionId)).toBe(false)
        })
        return native.runInputs.at(-1)!
      }

      // Turn 1 in worktree child -> MUST contain <pact_workspace_transition> exactly once!
      const turn1 = await sendAndWait(wtChild.id, 'Keep modifying src/app.ts')
      expect(turn1.agentId).toBe(leadAgentId)
      expect(turn1.cwd).toBe(wtPath)
      expect(turn1.promptEnvelope.workspaceStateEvents).toHaveLength(1)
      expect(turn1.promptEnvelope.workspaceStateEvents?.[0]).toMatchObject({
        kind: 'checkpoint_worktree_forked',
        sourceWorkspaceRoot: f.projectDir,
        targetWorkspaceRoot: wtPath,
        branchName: wtBranch,
      })
      expect('appliedFileCount' in (turn1.promptEnvelope.workspaceStateEvents?.[0] ?? {})).toBe(
        false,
      )
      expect('files' in (turn1.promptEnvelope.workspaceStateEvents?.[0] ?? {})).toBe(false)
      expect(turn1.serialized.match(/<pact_workspace_transition>/g)).toHaveLength(1)
      expect(turn1.serialized).toContain(wtBranch)
      expect(turn1.serialized).toContain(wtPath)
      expect(turn1.serialized).toContain(f.projectDir)

      // Turn 2 in worktree child -> MUST NOT contain <pact_workspace_transition>!
      const turn2 = await sendAndWait(wtChild.id, 'Now run checks')
      expect(turn2.promptEnvelope.workspaceStateEvents).toBeUndefined()
      expect(turn2.serialized).not.toContain('<pact_workspace_transition>')

      // R16: structured columns on session_fork_operations hold immutable worktree fork facts.
      const opRow = f.db.drizzle.all<{
        workspace_mode: string
        source_workspace_root: string | null
        target_workspace_root: string | null
        checkpoint_id: string | null
      }>(
        sql`SELECT workspace_mode, source_workspace_root, target_workspace_root, checkpoint_id
            FROM session_fork_operations WHERE session_id = ${wtChild.id}`,
      )[0]
      expect(opRow).toEqual({
        workspace_mode: 'worktree',
        source_workspace_root: f.projectDir,
        target_workspace_root: wtPath,
        checkpoint_id: step1.settled!.postCheckpointId!,
      })

      // Main-mode fork -> Turn 1 MUST NOT contain <pact_workspace_transition>!
      const mainCreated = await f.conversation.forkSession({
        action: 'create',
        operationId: randomUUID(),
        sourceSessionId: f.sourceSessionId,
        messageId: step1.assistantMessageId,
        messageRevision: prep.value.prepared.messageRevision,
        settingsRevision: prep.value.prepared.settingsRevision,
        sourceRevision: prep.value.prepared.sourceRevision,
        confirmedFullAccessAgents: [],
        workspaceMode: 'main',
      })
      if (!mainCreated.ok || mainCreated.value.kind !== 'created')
        throw new Error('Expected main fork created')
      const mainChildId = mainCreated.value.change.session.id
      await vi.waitFor(() => {
        const op = f.db.conversationRepository.forkOperation(mainChildId)
        expect(op?.ready).toBe(true)
      })
      const mainTurn1 = await sendAndWait(mainChildId, 'Continue on main')
      expect(mainTurn1.cwd).toBe(f.projectDir)
      expect(mainTurn1.promptEnvelope.workspaceStateEvents).toBeUndefined()
      expect(mainTurn1.serialized).not.toContain('<pact_workspace_transition>')
    },
    30_000,
  )

  it('rejects oversized >4 KiB worktree transition payloads inside commitFork before SQLite commit, rolls back staged baseline & worktree, and enforces exact 4096/4097 byte boundary (R17)', async () => {
    const f = await createWorktreeForkFixture()
    const step1 = await f.recordLeadStep('Edit app', 'Done.', async () => {
      writeFileSync(join(f.projectDir, 'src/app.ts'), 'export const value = 42\n', 'utf8')
    })
    const prep = await f.conversation.forkSession({
      action: 'prepare',
      sourceSessionId: f.sourceSessionId,
      messageId: step1.assistantMessageId,
    })
    if (!prep.ok || prep.value.kind !== 'prepared') throw new Error('Expected prepared')
    const sessionsBefore = f.db.sessionRepository.readPage(f.projectId).sessions.length

    // Keep scopeRoot <= 4096 chars (valid workspaceStorageRootSchema) while serialized [event] exceeds 4096 bytes,
    // and stage the baseline against the real on-disk directory so execution genuinely reaches commitFork's 4 KiB check.
    const realPrepare = f.worktrees.prepareCheckpointWorktree.bind(f.worktrees)
    const realStage = f.workspaceChanges.stageCheckpointForkBaseline.bind(f.workspaceChanges)
    let realScopeRoot = ''
    let rolledBack = false
    let baselineCleanedUp = false
    vi.spyOn(f.worktrees, 'prepareCheckpointWorktree').mockImplementationOnce(async (inp) => {
      const prepared = await realPrepare(inp)
      realScopeRoot = prepared.scopeRoot
      const origRollback = prepared.rollback
      const paddedLen = Math.max(100, 3950 - prepared.scopeRoot.length)
      return {
        ...prepared,
        scopeRoot: `${prepared.scopeRoot}/${'x'.repeat(paddedLen)}`,
        rollback: async () => {
          rolledBack = true
          await origRollback()
        },
      }
    })
    vi.spyOn(f.workspaceChanges, 'stageCheckpointForkBaseline').mockImplementationOnce(
      async (inp) => {
        const staged = await realStage({ ...inp, scopeRoot: realScopeRoot })
        const origCleanup = staged.cleanup
        return {
          ...staged,
          cleanup: async () => {
            baselineCleanedUp = true
            await origCleanup()
          },
        }
      },
    )

    const failed = await f.conversation.forkSession({
      action: 'create',
      operationId: randomUUID(),
      sourceSessionId: f.sourceSessionId,
      messageId: step1.assistantMessageId,
      messageRevision: prep.value.prepared.messageRevision,
      settingsRevision: prep.value.prepared.settingsRevision,
      sourceRevision: prep.value.prepared.sourceRevision,
      confirmedFullAccessAgents: [],
      workspaceMode: 'worktree',
    })
    expect(failed).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining('workspace sync budget') },
    })
    expect(baselineCleanedUp).toBe(true)
    expect(rolledBack).toBe(true)
    expect(f.db.sessionRepository.readPage(f.projectId).sessions).toHaveLength(sessionsBefore)

    // Direct commitFork boundary test: exact 4096 bytes succeeds while 4097 bytes throws workspace sync budget.
    const selection = f.db.conversationRepository.selectForkSource(
      f.sourceSessionId,
      step1.assistantMessageId,
      prep.value.prepared.settings,
      prep.value.prepared.settingsRevision,
    )
    const boundary = {
      nativeSessionId: 'source-codex-session',
      nativeTurnId: 'source-codex-turn',
      nativeCutId: 'source-codex-cut',
      prefixHash: 'a'.repeat(64),
      prefixBytes: 120,
      prefixRecords: 2,
      bindingGeneration: 1,
      throughSequence: selection.prepared.sequence,
      deliveryCursor: 1,
    }
    const checkpointId = step1.settled!.postCheckpointId!
    const branchName = 'pact/wt-budget-check'
    const baseEvent = {
      checkpointId,
      sourceWorkspaceRoot: f.projectDir,
      targetWorkspaceRoot: '/wt/',
      branchName,
      sequence: 0,
      createdAt: '2026-12-28T00:00:00.000Z',
      kind: 'checkpoint_worktree_forked' as const,
    }
    const overheadBytes = Buffer.byteLength(JSON.stringify([baseEvent]))
    const exact4096Target = `/wt/${'y'.repeat(4096 - overheadBytes)}`
    const over4097Target = `/wt/${'y'.repeat(4097 - overheadBytes)}`
    expect(Buffer.byteLength(exact4096Target)).toBeLessThanOrEqual(4096)
    expect(Buffer.byteLength(over4097Target)).toBeLessThanOrEqual(4096)

    expect(() =>
      f.db.conversationRepository.commitFork(randomUUID(), selection, { codex: boundary }, [], {
        mode: 'worktree',
        sessionId: randomUUID(),
        workspaceGeneration: 1,
        checkpointId,
        sourceWorkspaceRoot: f.projectDir,
        targetWorkspaceRoot: over4097Target,
        branchName,
        afterCommitInTx: () => undefined,
      }),
    ).toThrow(/workspace sync budget/iu)

    const exactChildId = randomUUID()
    const committed = f.db.conversationRepository.commitFork(
      randomUUID(),
      selection,
      { codex: boundary },
      [],
      {
        mode: 'worktree',
        sessionId: exactChildId,
        workspaceGeneration: 1,
        checkpointId,
        sourceWorkspaceRoot: f.projectDir,
        targetWorkspaceRoot: exact4096Target,
        branchName,
        afterCommitInTx: () => undefined,
      },
    )
    expect(committed.sessionId).toBe(exactChildId)
  })
})
