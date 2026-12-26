import { and, eq } from 'drizzle-orm'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { defaultBuiltInAdvisorRole, type DefaultSessionSettings } from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'
import { agentRuns, conversationMessages, sessions } from '@pact/persistence/schema'

import { GitLockPool } from '../workspace-changes/git-lock-pool'
import { WorkspaceChanges } from '../workspace-changes/workspace-changes'
import * as workspaceGit from '../workspace-changes/workspace-git'
import { SessionWorktreeError, SessionWorktreeManager } from './session-worktree-manager'
import { WorktreeDeliveryService } from './worktree-delivery-service'

vi.mock('../workspace-changes/workspace-git', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace-changes/workspace-git')>()
  return {
    ...actual,
    workspaceGitBuffer: vi.fn<typeof actual.workspaceGitBuffer>(actual.workspaceGitBuffer),
  }
})

const migrationsFolder = resolve(import.meta.dirname, '../../../../../packages/persistence/drizzle')
const createdAt = '2026-12-26T00:00:00.000Z'

const defaultSettings: DefaultSessionSettings = {
  lead: { agentId: 'codex', model: null, effort: null },
  roles: [defaultBuiltInAdvisorRole('claude')],
}

const cleanups: Array<() => Promise<void>> = []

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Pact Test',
      GIT_AUTHOR_EMAIL: 'pact-test@example.com',
      GIT_COMMITTER_NAME: 'Pact Test',
      GIT_COMMITTER_EMAIL: 'pact-test@example.com',
    },
  }).trim()
}

async function createStage1Fixture(options?: {
  hasActiveWorkInWorktree?: (worktreeId: string, canonicalPath: string) => boolean
  evictWorktreeAdapters?: (worktreeTopLevel: string) => Promise<{ drained: boolean }>
}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pact-wt-exit-s1-')))
  const storageRoot = join(root, 'storage')
  const gitRepo = join(root, 'repo')
  const dbPath = join(root, 'pact.sqlite')
  mkdirSync(gitRepo, { recursive: true })
  mkdirSync(storageRoot, { recursive: true })

  git(gitRepo, ['init', '-b', 'dev'])
  git(gitRepo, ['config', 'user.name', 'Pact Test'])
  git(gitRepo, ['config', 'user.email', 'pact-test@example.com'])
  writeFileSync(join(gitRepo, '.gitignore'), '.env\n', 'utf8')
  writeFileSync(join(gitRepo, '.env'), 'API_KEY=base\n', 'utf8')
  writeFileSync(join(gitRepo, 'README.md'), '# Stage 1 Exit & Perf\n', 'utf8')
  git(gitRepo, ['add', '.gitignore', 'README.md'])
  git(gitRepo, ['commit', '-m', 'init'])

  const db = await PactDatabase.open({ filePath: dbPath, migrationsFolder })
  const projectId = randomUUID()
  db.projectCatalogRepository.add({
    id: projectId,
    name: 'Stage1Repo',
    directoryPath: gitRepo,
    kind: 'git',
    createdAt,
  })

  const lockPool = new GitLockPool((msg) => new SessionWorktreeError('WORKSPACE_BUSY', msg))
  let managerRef: SessionWorktreeManager | undefined
  const workspaceChanges = new WorkspaceChanges(
    db.workspaceChangesRepository,
    db.sessionRepository,
    db.projectCatalogRepository,
    storageRoot,
    dbPath,
    (session, proj) => managerRef!.resolveSessionWorkspaceRoot(session, proj),
    lockPool,
  )
  await workspaceChanges.initialize()

  const manager = new SessionWorktreeManager({
    projects: db.projectCatalogRepository,
    sessions: db.sessionRepository,
    worktrees: db.sessionWorktreeRepository,
    storageRoot,
    lockPool,
    workspaceChanges,
    ...(options?.hasActiveWorkInWorktree
      ? { hasActiveWorkInWorktree: options.hasActiveWorkInWorktree }
      : {}),
    ...(options?.evictWorktreeAdapters
      ? { evictWorktreeAdapters: options.evictWorktreeAdapters }
      : {}),
  })
  managerRef = manager
  await manager.initialize()

  const delivery = new WorktreeDeliveryService({
    projects: db.projectCatalogRepository,
    sessions: db.sessionRepository,
    worktrees: db.sessionWorktreeRepository,
    manager,
    lockPool,
  })

  cleanups.push(async () => {
    delivery.dispose()
    await manager.dispose()
    await workspaceChanges.dispose()
    db.close()
    await rm(root, { recursive: true, force: true }).catch(() => undefined)
  })

  const createNonEmptySession = async (title: string): Promise<string> => {
    const sessionId = randomUUID()
    db.sessionRepository.create({ id: sessionId, projectId, title, createdAt }, defaultSettings)
    const run = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'hi',
      expectedCommentsRevision: 0,
      commentIds: [],
      agentId: 'codex',
      settingsRevision: 1,
      model: null,
      effort: null,
    }).run
    await workspaceChanges.start(run, new AbortController().signal)
    db.conversationRepository.applyEvent(sessionId, run.id, {
      agentId: 'codex',
      type: 'text.delta',
      turnId: 't1',
      outputId: 'out-1',
      text: 'hello',
    })
    db.conversationRepository.applyEvent(sessionId, run.id, {
      agentId: 'codex',
      type: 'turn.completed',
      turnId: 't1',
      outcome: 'completed',
    })
    await workspaceChanges.finish(run.id)
    return sessionId
  }

  return { root, gitRepo, db, projectId, manager, delivery, createNonEmptySession }
}

afterEach(async () => {
  vi.clearAllMocks()
  while (cleanups.length > 0) {
    // oxlint-disable-next-line no-await-in-loop -- Clean up fixtures sequentially.
    await cleanups.pop()!()
  }
})

describe('Stage 1: menu perf, WorktreeDelivery staged inspect, and Worktree -> Main switch-back', () => {
  it('R01/R04: skips preserved-worktree git status on sessionId overview and skips Main git status when active worktree is dirty', async () => {
    const f = await createStage1Fixture()
    // Create 2 preserved worktrees with dirty files
    for (const branch of ['feat/preserved-a', 'feat/preserved-b']) {
      const s = randomUUID()
      f.db.sessionRepository.create(
        { id: s, projectId: f.projectId, title: branch, createdAt },
        defaultSettings,
      )
      // oxlint-disable-next-line no-await-in-loop -- Sequential fixture setup.
      const bound = await f.manager.bindSessionWorktree({
        sessionId: s,
        target: { mode: 'new', baseRef: 'dev', branchName: branch },
      })
      expect(bound.ok).toBe(true)
      const wt = f.db.sessionWorktreeRepository.findForSession(s)!
      // oxlint-disable-next-line no-await-in-loop -- Sequential fixture setup.
      await writeFile(join(wt.canonicalPath, 'dirty.txt'), 'change\n', 'utf8')
      // oxlint-disable-next-line no-await-in-loop -- Sequential fixture setup.
      const unbind = await f.manager.bindSessionWorktree({
        sessionId: s,
        target: { mode: 'main' },
      })
      expect(unbind.ok).toBe(true)
    }

    const activeSessionId = await f.createNonEmptySession('Active Perf Session')
    const gitMock = vi.mocked(workspaceGit.workspaceGitBuffer)

    // Same-fixture comparison: sessionId path (ProjectContextMenu) vs !sessionId path (SessionCreationView)
    gitMock.mockClear()
    const tSession0 = performance.now()
    const sessionOverview = await f.manager.listProjectWorktrees(f.projectId, activeSessionId)
    const sessionElapsedMs = performance.now() - tSession0
    const sessionGitCalls = [...gitMock.mock.calls]

    expect(sessionOverview.ok).toBe(true)
    expect(sessionGitCalls.filter((call) => call[0].includes('status'))).toHaveLength(0)

    gitMock.mockClear()
    const createOverview = await f.manager.listProjectWorktrees(f.projectId)
    const createGitCalls = [...gitMock.mock.calls]
    expect(createOverview.ok).toBe(true)
    if (!createOverview.ok) return
    expect(
      createGitCalls.filter((call) => call[0].includes('status')).length,
    ).toBeGreaterThanOrEqual(2)
    expect(createOverview.value.worktrees.every((w) => w.dirtyFileCount === 1)).toBe(true)
    expect(sessionElapsedMs).toBeGreaterThanOrEqual(0)

    // Promote activeSessionId to a worktree, modify a tracked file, and verify inspectDelivery skips Main git status
    const promoted = await f.manager.bindSessionWorktree({
      sessionId: activeSessionId,
      target: { mode: 'new', baseRef: 'dev', branchName: 'feat/delivery-perf' },
    })
    expect(promoted.ok).toBe(true)
    const activeWt = f.db.sessionWorktreeRepository.findForSession(activeSessionId)!
    await writeFile(join(activeWt.canonicalPath, 'README.md'), '# Edited\n', 'utf8')

    gitMock.mockClear()
    const inspected = await f.delivery.inspectDelivery({ sessionId: activeSessionId })
    const deliveryGitCalls = [...gitMock.mock.calls]
    expect(inspected.ok).toBe(true)
    if (!inspected.ok) return
    expect(inspected.value.dirtyFileCount).toBe(1)
    expect(inspected.value.canCommit).toBe(true)
    expect(
      deliveryGitCalls.filter((call) => call[0].includes('status') && call[1] === f.gitRepo),
    ).toHaveLength(0)
  })

  it('R06/R08/R09: supports Main(0)->WT(1)->Main(2)->WT(3), auto-cleans untouched checkout while keeping branch ref, blocks auto-clean on .env/dirty, and rejects stale fingerprint', async () => {
    const f = await createStage1Fixture()
    const sessionId = await f.createNonEmptySession('Roundtrip Session')

    // 0 -> 1: Enter worktree
    const p1 = await f.manager.bindSessionWorktree({
      sessionId,
      target: { mode: 'new', baseRef: 'dev', branchName: 'pact/wt-20261226-clean1' },
    })
    expect(p1.ok).toBe(true)
    const wt1 = f.db.sessionWorktreeRepository.findForSession(sessionId)!
    expect(f.db.sessionRepository.find(sessionId)?.workspaceGeneration).toBe(1)

    // Inspect untouched worktree -> canAutoClean === true
    const exitInspect1 = await f.manager.inspectWorktreeForExit({ sessionId })
    expect(exitInspect1.ok).toBe(true)
    if (!exitInspect1.ok) return
    expect(exitInspect1.value.canAutoClean).toBe(true)
    expect(exitInspect1.value.mainBranch).toBe('dev')

    // 1 -> 2: Auto-clean exit back to Main
    const exited1 = await f.manager.bindSessionWorktree({
      sessionId,
      target: {
        mode: 'main',
        exitAction: 'remove',
        discardChanges: false,
        expectedWorktreeId: wt1.id,
        expectedWorkspaceGeneration: 1,
        ...(exitInspect1.value.inspectionFingerprint
          ? { inspectionFingerprint: exitInspect1.value.inspectionFingerprint }
          : {}),
      },
    })
    expect(exited1.ok).toBe(true)
    if (!exited1.ok) return
    expect(f.db.sessionRepository.find(sessionId)?.worktree).toBeUndefined()
    expect(f.db.sessionRepository.find(sessionId)?.workspaceGeneration).toBe(2)
    expect(existsSync(wt1.canonicalPath)).toBe(false)
    expect(f.db.sessionWorktreeRepository.findById(wt1.id)?.status).toBe('removed')
    expect(exited1.value.promotionAction?.kind).toBe('exit_worktree')
    expect(exited1.value.promotionAction?.summary.worktreeExitDisposition).toBe('removed')
    // Git branch ref is preserved!
    expect(git(f.gitRepo, ['rev-parse', '--verify', 'refs/heads/pact/wt-20261226-clean1'])).toMatch(
      /^[a-f0-9]{40}$/u,
    )

    // 2 -> 3: Re-enter another worktree
    const p2 = await f.manager.bindSessionWorktree({
      sessionId,
      target: { mode: 'new', baseRef: 'dev', branchName: 'feat/second-trip' },
    })
    expect(p2.ok).toBe(true)
    const wt2 = f.db.sessionWorktreeRepository.findForSession(sessionId)!
    expect(f.db.sessionRepository.find(sessionId)?.workspaceGeneration).toBe(3)

    // Modify gitignored .env -> canAutoClean MUST be false, hasUnverifiedIgnoredFiles MUST be true, statusUnavailableReason null & fingerprint present so modal remove works!
    await writeFile(join(wt2.canonicalPath, '.env'), 'API_KEY=edited-secret\n', 'utf8')
    const envInspect = await f.manager.inspectWorktreeForExit({ sessionId })
    expect(envInspect.ok).toBe(true)
    if (!envInspect.ok) return
    expect(envInspect.value.canAutoClean).toBe(false)
    expect(envInspect.value.hasUnverifiedIgnoredFiles).toBe(true)
    expect(envInspect.value.statusUnavailableReason).toBeNull()
    expect(envInspect.value.inspectionFingerprint).toBeTruthy()

    // Finding #2: discardChanges: true WITHOUT inspectionFingerprint MUST fail-closed with CONFLICT
    const noFpRemove = await f.manager.bindSessionWorktree({
      sessionId,
      target: {
        mode: 'main',
        exitAction: 'remove',
        discardChanges: true,
        expectedWorktreeId: wt2.id,
        expectedWorkspaceGeneration: 3,
      },
    })
    expect(noFpRemove).toMatchObject({ ok: false, error: { code: 'CONFLICT' } })
    expect(existsSync(wt2.canonicalPath)).toBe(true)

    // Restore .env and edit tracked file -> capture fingerprint, then edit again -> stale fingerprint refused
    await writeFile(join(wt2.canonicalPath, '.env'), 'API_KEY=base\n', 'utf8')
    await writeFile(join(wt2.canonicalPath, 'README.md'), '# First edit\n', 'utf8')
    const dirtyInspect = await f.manager.inspectWorktreeForExit({ sessionId })
    expect(dirtyInspect.ok).toBe(true)
    if (!dirtyInspect.ok) return
    expect(dirtyInspect.value.canAutoClean).toBe(false)
    expect(dirtyInspect.value.dirtyFileCount).toBe(1)

    await writeFile(join(wt2.canonicalPath, 'README.md'), '# Second edit after inspect\n', 'utf8')
    const staleRemove = await f.manager.bindSessionWorktree({
      sessionId,
      target: {
        mode: 'main',
        exitAction: 'remove',
        discardChanges: true,
        expectedWorktreeId: wt2.id,
        expectedWorkspaceGeneration: 3,
        inspectionFingerprint: dirtyInspect.value.inspectionFingerprint!,
      },
    })
    expect(staleRemove.ok).toBe(false)
    expect(existsSync(wt2.canonicalPath)).toBe(true)

    // Finding #4: tracked directory replaced by a regular file (ENOTDIR) still yields valid fingerprint & allows confirmed discard
    mkdirSync(join(f.gitRepo, 'sub'), { recursive: true })
    writeFileSync(join(f.gitRepo, 'sub', 'file.txt'), 'tracked\n', 'utf8')
    git(f.gitRepo, ['add', 'sub/file.txt'])
    git(f.gitRepo, ['commit', '-m', 'add sub dir'])

    // Keep wt2 first so we can verify ENOTDIR in a fresh worktree from new HEAD
    const keptExit = await f.manager.bindSessionWorktree({
      sessionId,
      target: {
        mode: 'main',
        exitAction: 'keep',
        expectedWorktreeId: wt2.id,
        expectedWorkspaceGeneration: 3,
      },
    })
    expect(keptExit.ok).toBe(true)
    if (!keptExit.ok) return
    expect(f.db.sessionRepository.find(sessionId)?.workspaceGeneration).toBe(4)
    expect(f.db.sessionWorktreeRepository.findById(wt2.id)?.status).toBe('preserved')
    expect(existsSync(wt2.canonicalPath)).toBe(true)
    expect(keptExit.value.promotionAction?.summary.worktreeExitDisposition).toBe('kept')

    const p3 = await f.manager.bindSessionWorktree({
      sessionId,
      target: { mode: 'new', baseRef: 'dev', branchName: 'feat/enotdir-trip' },
    })
    expect(p3.ok).toBe(true)
    const wt3 = f.db.sessionWorktreeRepository.findForSession(sessionId)!
    await rm(join(wt3.canonicalPath, 'sub'), { recursive: true, force: true })
    await writeFile(join(wt3.canonicalPath, 'sub'), 'file-replacing-dir\n', 'utf8')
    const enotdirInspect = await f.manager.inspectWorktreeForExit({ sessionId })
    expect(enotdirInspect.ok).toBe(true)
    if (!enotdirInspect.ok) return
    expect(enotdirInspect.value.dirtyFileCount).toBeGreaterThanOrEqual(1)
    expect(enotdirInspect.value.inspectionFingerprint).toBeTruthy()
    const enotdirRemove = await f.manager.bindSessionWorktree({
      sessionId,
      target: {
        mode: 'main',
        exitAction: 'remove',
        discardChanges: true,
        expectedWorktreeId: wt3.id,
        expectedWorkspaceGeneration: 5,
        inspectionFingerprint: enotdirInspect.value.inspectionFingerprint!,
      },
    })
    expect(enotdirRemove.ok).toBe(true)
    expect(existsSync(wt3.canonicalPath)).toBe(false)
  })

  it('R10: blocks exit when open terminal occupies worktree and falls back to preserved when adapter eviction does not drain', async () => {
    let terminalOpen = true
    const f = await createStage1Fixture({
      hasActiveWorkInWorktree: () => terminalOpen,
      evictWorktreeAdapters: async () => ({ drained: false }),
    })
    const sessionId = await f.createNonEmptySession('Terminal & Drain Guard')
    const promoted = await f.manager.bindSessionWorktree({
      sessionId,
      target: { mode: 'new', baseRef: 'dev', branchName: 'feat/drain-test' },
    })
    expect(promoted.ok).toBe(true)
    const wt = f.db.sessionWorktreeRepository.findForSession(sessionId)!

    // Open terminal blocks exit cleanly with WORKSPACE_BUSY
    const blocked = await f.manager.bindSessionWorktree({
      sessionId,
      target: {
        mode: 'main',
        exitAction: 'remove',
        discardChanges: false,
        expectedWorktreeId: wt.id,
        expectedWorkspaceGeneration: 1,
      },
    })
    expect(blocked).toMatchObject({ ok: false, error: { code: 'WORKSPACE_BUSY' } })

    // Close terminal, attempt auto-remove while adapter fails to drain -> Main switch commits, worktree stays safely preserved!
    terminalOpen = false
    const exited = await f.manager.bindSessionWorktree({
      sessionId,
      target: {
        mode: 'main',
        exitAction: 'remove',
        discardChanges: false,
        expectedWorktreeId: wt.id,
        expectedWorkspaceGeneration: 1,
      },
    })
    expect(exited.ok).toBe(true)
    if (!exited.ok) return
    expect(f.db.sessionRepository.find(sessionId)?.worktree).toBeUndefined()
    expect(f.db.sessionWorktreeRepository.findById(wt.id)?.status).toBe('preserved')
    expect(existsSync(wt.canonicalPath)).toBe(true)
    expect(exited.value.promotionAction?.summary.worktreeExitDisposition).toBe('kept')
  })

  it('blocks removal on detached HEAD, overlapping registered Project, and staged MM index OID drift, and rejects post-exit cross-generation normal Fork', async () => {
    const f = await createStage1Fixture()
    const sessionId = await f.createNonEmptySession('Safety Guards Session')
    const promoted = await f.manager.bindSessionWorktree({
      sessionId,
      target: { mode: 'new', baseRef: 'dev', branchName: 'feat/safety-guards' },
    })
    expect(promoted.ok).toBe(true)
    const wt = f.db.sessionWorktreeRepository.findForSession(sessionId)!

    // 1. Detached HEAD blocks removal (statusUnavailableReason set, inspectionFingerprint null)
    git(wt.canonicalPath, ['checkout', '--detach', 'HEAD'])
    const detachedInspect = await f.manager.inspectWorktreeForExit({ sessionId })
    expect(detachedInspect.ok).toBe(true)
    if (!detachedInspect.ok) return
    expect(detachedInspect.value.statusUnavailableReason).toContain('Detached HEAD')
    expect(detachedInspect.value.inspectionFingerprint).toBeNull()
    expect(detachedInspect.value.canAutoClean).toBe(false)
    git(wt.canonicalPath, ['checkout', wt.branchName])

    // 2. Independently registered overlapping Project blocks removal
    const overlapProjectId = randomUUID()
    f.db.projectCatalogRepository.add({
      id: overlapProjectId,
      name: 'OverlappingWorktreeProject',
      directoryPath: wt.canonicalPath,
      kind: 'git',
      createdAt,
    })
    const overlapInspect = await f.manager.inspectWorktreeForExit({ sessionId })
    expect(overlapInspect.ok).toBe(true)
    if (!overlapInspect.ok) return
    expect(overlapInspect.value.statusUnavailableReason).toContain('Another Project')
    expect(overlapInspect.value.inspectionFingerprint).toBeNull()
    f.db.projectCatalogRepository.archive(overlapProjectId, createdAt)

    // 3. Staged MM index blob OID change invalidates inspectionFingerprint even when porcelain stays MM
    await writeFile(join(wt.canonicalPath, 'README.md'), '# staged-v1\n', 'utf8')
    git(wt.canonicalPath, ['add', 'README.md'])
    await writeFile(join(wt.canonicalPath, 'README.md'), '# worktree-final\n', 'utf8')
    const mmInspect1 = await f.manager.inspectWorktreeForExit({ sessionId })
    expect(mmInspect1.ok).toBe(true)
    if (!mmInspect1.ok) return
    expect(mmInspect1.value.inspectionFingerprint).toBeTruthy()

    await writeFile(join(wt.canonicalPath, 'README.md'), '# staged-v2-different\n', 'utf8')
    git(wt.canonicalPath, ['add', 'README.md'])
    await writeFile(join(wt.canonicalPath, 'README.md'), '# worktree-final\n', 'utf8')
    const mmInspect2 = await f.manager.inspectWorktreeForExit({ sessionId })
    expect(mmInspect2.ok).toBe(true)
    if (!mmInspect2.ok) return
    expect(mmInspect2.value.inspectionFingerprint).toBeTruthy()
    expect(mmInspect2.value.inspectionFingerprint).not.toBe(mmInspect1.value.inspectionFingerprint)

    // 4. Post-exit cross-generation normal Fork from a generation-1 Lead reply is rejected
    const commentsRev =
      f.db.drizzle
        .select({ rev: sessions.commentsRevision })
        .from(sessions)
        .where(eq(sessions.id, sessionId))
        .get()?.rev ?? 0
    const started = f.db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Worktree generation 1 reply',
      expectedCommentsRevision: commentsRev,
      commentIds: [],
      agentId: 'codex',
      settingsRevision: 1,
      model: null,
      effort: null,
    })
    f.db.conversationRepository.applyEvent(sessionId, started.run.id, {
      agentId: 'codex',
      type: 'text.delta',
      turnId: 'wt-turn-1',
      outputId: 'wt-out-1',
      text: 'Done inside worktree.',
    })
    f.db.conversationRepository.applyEvent(sessionId, started.run.id, {
      agentId: 'codex',
      type: 'turn.completed',
      turnId: 'wt-turn-1',
      outcome: 'completed',
    })
    f.db.drizzle
      .update(agentRuns)
      .set({
        status: 'completed',
        nativeOutcome: 'completed',
        dispatchPhase: 'ended',
        nativeEffectsState: 'settled',
        nativeSessionId: 'native-wt-1',
        nativeTurnId: 'wt-turn-1',
      })
      .where(eq(agentRuns.id, started.run.id))
      .run()
    const gen1Assistant = f.db.drizzle
      .select({ id: conversationMessages.id })
      .from(conversationMessages)
      .where(
        and(
          eq(conversationMessages.sessionId, sessionId),
          eq(conversationMessages.runId, started.run.id),
          eq(conversationMessages.role, 'assistant'),
        ),
      )
      .get()
    expect(gen1Assistant).toBeDefined()

    const exited = await f.manager.bindSessionWorktree({
      sessionId,
      target: {
        mode: 'main',
        exitAction: 'keep',
        discardChanges: false,
        expectedWorktreeId: wt.id,
        expectedWorkspaceGeneration: 1,
      },
    })
    expect(exited.ok).toBe(true)
    const afterExit = f.db.sessionRepository.find(sessionId)!
    expect(afterExit.workspaceGeneration).toBe(2)

    expect(() =>
      f.db.conversationRepository.selectForkSource(
        sessionId,
        gen1Assistant!.id,
        afterExit.settings,
        afterExit.settingsRevision,
      ),
    ).toThrow(/previous workspace/u)
  })
})
