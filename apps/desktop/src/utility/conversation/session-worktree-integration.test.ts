import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ConversationPatch, DefaultSessionSettings } from '@pact/contracts'

import { PactDatabase } from '@pact/persistence'
import { agentRuns, conversationMessages } from '@pact/persistence/schema'

import { ProjectFileReader } from '../project-file/project-file-reader.js'
import { RuntimePreparation } from '../runtime-preparation/runtime-preparation.js'
import {
  SessionWorktreeError,
  SessionWorktreeManager,
} from '../session-worktree/session-worktree-manager.js'
import { runDirectoryWorker } from '../workspace-changes/directory-worker.test-support.js'
import { GitLockPool } from '../workspace-changes/git-lock-pool.js'
import { Conversation } from './conversation.js'

const migrationsFolder = resolve(import.meta.dirname, '../../../../../packages/persistence/drizzle')
const createdAt = '2026-11-30T00:00:00.000Z'

const defaultSettings: DefaultSessionSettings = {
  primaryAgentId: 'codex',
  secondaryAgentId: 'claude',
  agents: {
    claude: { model: null, effort: null, speed: 'native' },
    codex: { model: null, effort: null, speed: 'native' },
    agy: { model: null, effort: null, speed: 'native' },
  },
  maxDiscussionRounds: 3,
  maxReviewCycles: 2,
  maxRepairAttempts: 2,
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

const cleanupDirs: string[] = []
const activeFixtures: Array<{
  db: PactDatabase
  conversation: Conversation
  worktrees: SessionWorktreeManager
}> = []

afterEach(async () => {
  while (activeFixtures.length > 0) {
    const item = activeFixtures.pop()!
    // oxlint-disable-next-line no-await-in-loop -- Clean teardown of each Conversation + Manager + DB.
    await item.conversation.dispose()
    // oxlint-disable-next-line no-await-in-loop
    await item.worktrees.dispose()
    item.db.close()
  }
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!
    // oxlint-disable-next-line no-await-in-loop
    await rm(dir, { recursive: true, force: true })
  }
  vi.restoreAllMocks()
})

async function createIntegrationFixture(options?: { closeWorktreeTerminalsOk?: boolean }) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pact-wt-conv-')))
  cleanupDirs.push(root)
  const storageRoot = join(root, 'storage')
  const gitRepo = join(root, 'repo')
  mkdirSync(join(gitRepo, 'src'), { recursive: true })

  git(gitRepo, ['init', '-b', 'dev'])
  git(gitRepo, ['config', 'user.name', 'Pact Test'])
  git(gitRepo, ['config', 'user.email', 'test@pact.local'])
  writeFileSync(join(gitRepo, 'src/index.ts'), 'export const ok = true\n', 'utf8')
  git(gitRepo, ['add', '-A'])
  git(gitRepo, ['commit', '-m', 'Initial commit'])

  const db = await PactDatabase.open({
    filePath: join(root, 'pact.sqlite'),
    migrationsFolder,
  })
  const projectId = randomUUID()
  db.projectCatalogRepository.add({
    id: projectId,
    name: 'repo',
    directoryPath: gitRepo,
    kind: 'git',
    createdAt,
  })

  const lockPool = new GitLockPool((message) => new SessionWorktreeError('WORKSPACE_BUSY', message))
  let conversationRef: Conversation | undefined
  const worktrees = new SessionWorktreeManager({
    projects: db.projectCatalogRepository,
    sessions: db.sessionRepository,
    worktrees: db.sessionWorktreeRepository,
    storageRoot,
    lockPool,
    assertSessionIdleForWorkspaceSwitch: (sessionId) => {
      if (conversationRef?.hasActiveSessionWork(sessionId)) {
        throw new SessionWorktreeError(
          'WORKSPACE_BUSY',
          'Wait for active work in this Session to finish before changing its workspace.',
        )
      }
    },
    onWorktreeStatusChanged: (rootSessionId) =>
      conversationRef?.refreshSessionWorktreeMetadata(rootSessionId),
    onSessionWorkspaceSwitched: (sessionId, prevPath) =>
      conversationRef?.handleSessionWorkspaceSwitched(sessionId, prevPath),
  })
  await worktrees.initialize()

  const closeWorktreeTerminals = vi.fn<(worktreeId: string) => Promise<{ closedAll: boolean }>>(
    async () => ({ closedAll: options?.closeWorktreeTerminalsOk ?? true }),
  )
  const acquireWorktreeArchiveLock = vi.fn<(worktreeId: string) => () => void>(() =>
    vi.fn<() => void>(),
  )
  const listBlockingWorktreeSummaries = vi.fn<
    () => Array<{
      terminalId: string
      projectId: string
      title: string
      state: 'running'
      hasActiveChild: boolean
      foregroundCommand: null
    }>
  >(() => [
    {
      terminalId: randomUUID(),
      projectId,
      title: 'Terminal 1',
      state: 'running' as const,
      hasActiveChild: false,
      foregroundCommand: null,
    },
  ])
  const terminalCoordinator = {
    listBlockingProjectSummaries: () => [],
    acquireProjectArchiveLock: () => () => undefined,
    releaseIdleProjectTerminals: async () => undefined,
    listBlockingWorktreeSummaries,
    acquireWorktreeArchiveLock,
    closeWorktreeTerminals,
  }

  const preparation = new RuntimePreparation(db.runtimePreparationRepository)
  vi.spyOn(preparation, 'inspectReadiness').mockResolvedValue({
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
  })

  const resolveWorkspace = (
    session: { id: string; projectId: string },
    project: { id: string; directoryPath: string },
  ) => worktrees.resolveSessionWorkspaceRoot(session, project)

  const conversation = new Conversation(
    db.conversationRepository,
    db.sessionRepository,
    db.projectCatalogRepository,
    preparation,
    new ProjectFileReader(
      db.sessionRepository,
      db.projectCatalogRepository,
      runDirectoryWorker,
      resolveWorkspace,
    ),
    undefined,
    undefined,
    undefined,
    undefined,
    terminalCoordinator,
    resolveWorkspace,
    worktrees,
  )
  conversationRef = conversation
  activeFixtures.push({ db, conversation, worktrees })

  return {
    root,
    gitRepo,
    db,
    projectId,
    worktrees,
    conversation,
    closeWorktreeTerminals,
    acquireWorktreeArchiveLock,
    listBlockingWorktreeSummaries,
  }
}

describe('Phase 1 Conversation + Worktree coordinator integration', () => {
  it('blocks Fork cleanly on isolated worktree sessions without mutating fork tables (F3)', async () => {
    const f = await createIntegrationFixture()
    const sessionId = randomUUID()
    f.db.sessionRepository.create(
      { id: sessionId, projectId: f.projectId, title: 'Worktree Session', createdAt },
      defaultSettings,
    )
    const bound = await f.worktrees.bindSessionWorktree({
      sessionId,
      target: { mode: 'new', baseRef: 'dev', branchName: 'feat/no-fork' },
    })
    expect(bound.ok).toBe(true)

    const userMsgId = randomUUID()
    const assistantMsgId = randomUUID()
    const runId = randomUUID()
    f.db.drizzle
      .insert(agentRuns)
      .values({
        id: runId,
        sessionId,
        userMessageId: userMsgId,
        agentId: 'codex',
        status: 'completed',
        attemptCount: 1,
        settingsRevision: 1,
        model: null,
        effort: null,
        nativeSessionId: 'source-codex',
        nativeTurnId: runId,
        nativeOutcome: 'completed',
        nativeEffectsState: 'settled',
        dispatchPhase: 'ended',
        createdAt,
        updatedAt: createdAt,
      })
      .run()
    f.db.drizzle
      .insert(conversationMessages)
      .values([
        {
          id: userMsgId,
          sessionId,
          runId,
          role: 'user',
          content: 'question',
          state: 'complete',
          sequence: 0,
          createdAt,
          updatedAt: createdAt,
        },
        {
          id: assistantMsgId,
          sessionId,
          runId,
          role: 'assistant',
          agentId: 'codex',
          content: 'answer',
          state: 'complete',
          sequence: 1,
          createdAt,
          updatedAt: createdAt,
        },
      ])
      .run()

    const prepareResult = await f.conversation.forkSession({
      action: 'prepare',
      sourceSessionId: sessionId,
      messageId: assistantMsgId,
    })
    expect(prepareResult).toMatchObject({
      ok: false,
      error: {
        code: 'CONFLICT',
        message: expect.stringMatching(/isolated worktree/i),
      },
    })
    expect(f.db.conversationRepository.sourceHasPendingFork(sessionId)).toBe(false)
  })

  it('fails closed on missing worktree during send and broadcasts missing/active metadata patches to main session and side chat (F4 & F5)', async () => {
    const f = await createIntegrationFixture()
    const sessionId = randomUUID()
    f.db.sessionRepository.create(
      { id: sessionId, projectId: f.projectId, title: 'Main WT', createdAt },
      defaultSettings,
    )
    const bound = await f.worktrees.bindSessionWorktree({
      sessionId,
      target: { mode: 'new', baseRef: 'dev', branchName: 'feat/live-missing' },
    })
    expect(bound.ok).toBe(true)
    if (!bound.ok) return
    const wt = bound.value.change.session.worktree!

    const createdSideChat = await f.conversation.createSideChat({
      origin: 'btw',
      operationId: randomUUID(),
      parentSessionId: sessionId,
    })
    expect(createdSideChat.ok).toBe(true)
    if (!createdSideChat.ok) return
    const sideChat = createdSideChat.value.sideChat
    const sideChatSnapshot = f.db.conversationRepository.read(sideChat.id)
    expect(sideChatSnapshot.session.worktree?.branchName).toBe('feat/live-missing')

    // Subscribe to live ConversationPatches on both root session and side chat
    const patches: ConversationPatch[] = []
    const unsub = f.conversation.subscribe((patch) => {
      patches.push(patch)
    })
    f.conversation.setInterests([sessionId, sideChat.id])

    // Externally remove checkout directory -> send fails closed & broadcasts 'missing' to both sessions
    await rm(wt.canonicalPath, { recursive: true, force: true })
    const sendRes = await f.conversation.send({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Should fail closed',
      expectedCommentsRevision: 0,
      commentIds: [],
    })
    expect(sendRes).toMatchObject({
      ok: false,
      error: { code: 'CONTEXT_UNAVAILABLE' },
    })
    expect(
      patches.some((p) => p.sessionId === sessionId && p.session.worktree?.status === 'missing'),
    ).toBe(true)
    expect(
      patches.some((p) => p.sessionId === sideChat.id && p.session.worktree?.status === 'missing'),
    ).toBe(true)

    // Recreate worktree (exercises hasActiveSessionWork ignoreWorkspaceSwitch = true; no self-deadlock!)
    patches.length = 0
    const recreated = await f.worktrees.recreateMissingWorktree({ sessionId: sideChat.id })
    expect(recreated.ok).toBe(true)
    expect(existsSync(wt.canonicalPath)).toBe(true)
    expect(
      patches.some((p) => p.sessionId === sessionId && p.session.worktree?.status === 'active'),
    ).toBe(true)
    expect(
      patches.some((p) => p.sessionId === sideChat.id && p.session.worktree?.status === 'active'),
    ).toBe(true)
    unsub()
  })

  it('archives and removes worktree with terminal lock, close, disk removal, durable receipt, and fail-closed recovery on commit error', async () => {
    const f = await createIntegrationFixture({ closeWorktreeTerminalsOk: true })
    const sessionId = randomUUID()
    f.db.sessionRepository.create(
      { id: sessionId, projectId: f.projectId, title: 'Archive Me', createdAt },
      defaultSettings,
    )
    const bound = await f.worktrees.bindSessionWorktree({
      sessionId,
      target: { mode: 'new', baseRef: 'dev', branchName: 'feat/archive-remove' },
    })
    expect(bound.ok).toBe(true)
    if (!bound.ok) return
    const wt = bound.value.change.session.worktree!

    await writeFile(join(wt.canonicalPath, 'dirty.txt'), 'uncommitted\n', 'utf8')

    // 1. Prepare preview includes live worktree dirty status & worktree terminals
    const opId = randomUUID()
    const preview = await f.conversation.prepareWorkspaceArchiveWithWorktreeStatus({
      operationId: opId,
      scope: { kind: 'session', sessionId },
    })
    expect(preview.ok).toBe(true)
    if (!preview.ok) return
    expect(preview.value.worktree?.dirtyFileCount).toBe(1)
    expect(preview.value.terminals).toHaveLength(1)

    // 2. Archive with remove locks worktree terminals -> closes them -> deletes checkout -> commits DB
    const archived = await f.conversation.archiveWorkspace(
      { kind: 'session', sessionId },
      opId,
      (id) => ({
        ok: true,
        value: f.db.sessionRepository.archive(sessionId, id, { removeWorktree: true }),
      }),
      () => ({ ok: true, value: f.db.sessionRepository.change(sessionId) }),
      { worktreeDisposition: 'remove' },
    )
    expect(archived.ok).toBe(true)
    expect(f.acquireWorktreeArchiveLock).toHaveBeenCalledWith(wt.id)
    expect(f.closeWorktreeTerminals).toHaveBeenCalledWith(wt.id)
    expect(existsSync(wt.canonicalPath)).toBe(false)
    expect(f.db.sessionWorktreeRepository.findById(wt.id)?.status).toBe('removed')
    expect(f.db.conversationRepository.archives.read(opId)?.worktreeRemoved).toBe(true)
  })

  it('reconciles worktree back to missing (not removed) if SQLite archive commit fails after disk removal (F1)', async () => {
    const f = await createIntegrationFixture({ closeWorktreeTerminalsOk: true })
    const sessionId = randomUUID()
    f.db.sessionRepository.create(
      { id: sessionId, projectId: f.projectId, title: 'Commit Fails', createdAt },
      defaultSettings,
    )
    const bound = await f.worktrees.bindSessionWorktree({
      sessionId,
      target: { mode: 'new', baseRef: 'dev', branchName: 'feat/commit-fail' },
    })
    expect(bound.ok).toBe(true)
    if (!bound.ok) return
    const wt = bound.value.change.session.worktree!

    const opId = randomUUID()
    const prep = await f.conversation.prepareWorkspaceArchiveWithWorktreeStatus({
      operationId: opId,
      scope: { kind: 'session', sessionId },
    })
    expect(prep.ok).toBe(true)

    const failed = await f.conversation.archiveWorkspace(
      { kind: 'session', sessionId },
      opId,
      () => ({ ok: false, error: { code: 'CONFLICT', message: 'Simulated commit failure' } }),
      () => ({ ok: true, value: f.db.sessionRepository.change(sessionId) }),
      { worktreeDisposition: 'remove' },
    )
    expect(failed.ok).toBe(false)
    expect(existsSync(wt.canonicalPath)).toBe(false)
    // Unarchived session's worktree MUST be 'missing', never 'removed'
    expect(f.db.sessionRepository.find(sessionId)?.status).not.toBe('archived')
    expect(f.db.sessionWorktreeRepository.findById(wt.id)?.status).toBe('missing')
  })
})
