import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { defaultBuiltInAdvisorRole } from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'

import { GitLockPool } from '../workspace-changes/git-lock-pool'
import { SessionWorktreeError, SessionWorktreeManager } from './session-worktree-manager'

const migrationsFolder = resolve(import.meta.dirname, '../../../../../packages/persistence/drizzle')
const createdAt = '2026-11-30T00:00:00.000Z'

const defaultSettings = {
  lead: { agentId: 'codex' as const, model: null, effort: null },
  roles: [defaultBuiltInAdvisorRole('claude' as const)],
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

const cleanupDirs: string[] = []
const openManagers: Array<{ manager: SessionWorktreeManager; db: PactDatabase }> = []

afterEach(async () => {
  while (openManagers.length > 0) {
    const item = openManagers.pop()!
    // oxlint-disable-next-line no-await-in-loop -- Dispose managers cleanly before removing temp roots.
    await item.manager.dispose()
    item.db.close()
  }
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!
    // oxlint-disable-next-line no-await-in-loop
    await rm(dir, { recursive: true, force: true })
  }
})

async function createFixture(options?: {
  worktreesRoot?: string
  onWorktreesRootFallback?: (code: string) => void
  hasActiveWork?: () => boolean
  assertIdle?: (sessionId: string) => void
  onStatusChanged?: (rootSessionId: string) => void
  onSwitched?: (sessionId: string, previousWorktreePath?: string) => void
}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pact-wt-mgr-')))
  cleanupDirs.push(root)
  const storageRoot = join(root, 'storage')
  const gitRepo = join(root, 'repo')
  const plainDir = join(root, 'plain')
  mkdirSync(join(gitRepo, 'src'), { recursive: true })
  mkdirSync(plainDir, { recursive: true })

  git(gitRepo, ['init', '-b', 'dev'])
  git(gitRepo, ['config', 'user.name', 'Pact Test'])
  git(gitRepo, ['config', 'user.email', 'test@pact.local'])
  writeFileSync(
    join(gitRepo, '.gitignore'),
    '.env\n.env.local\n.env.*.local\nnode_modules/\n',
    'utf8',
  )
  writeFileSync(join(gitRepo, 'src/app.ts'), 'export const v = 1\n', 'utf8')
  writeFileSync(join(gitRepo, '.env.tracked'), 'TRACKED=1\n', 'utf8')
  git(gitRepo, ['add', '-A'])
  git(gitRepo, ['commit', '-m', 'Initial commit'])
  git(gitRepo, ['branch', 'main'])

  // Local gitignored regular files, symlink, oversized file, and node_modules
  writeFileSync(join(gitRepo, '.env'), 'ROOT_ENV=ok\n', 'utf8')
  writeFileSync(join(gitRepo, '.env.local'), 'LOCAL_SECRET=copied\n', 'utf8')
  const externalSecret = join(root, 'outside.txt')
  writeFileSync(externalSecret, 'DO_NOT_COPY=1\n', 'utf8')
  symlinkSync(externalSecret, join(gitRepo, '.env.symlink.local'))
  mkdirSync(join(gitRepo, 'node_modules/pkg'), { recursive: true })
  writeFileSync(join(gitRepo, 'node_modules/pkg/index.js'), 'module.exports = {}\n', 'utf8')

  const db = await PactDatabase.open({
    filePath: join(root, 'pact.sqlite'),
    migrationsFolder,
  })
  const projectId = randomUUID()
  const plainProjectId = randomUUID()
  db.projectCatalogRepository.add({
    id: projectId,
    name: 'repo',
    directoryPath: gitRepo,
    kind: 'git',
    createdAt,
  })
  db.projectCatalogRepository.add({
    id: plainProjectId,
    name: 'plain',
    directoryPath: plainDir,
    kind: 'directory',
    createdAt,
  })

  const lockPool = new GitLockPool((message) => new SessionWorktreeError('WORKSPACE_BUSY', message))
  const manager = new SessionWorktreeManager({
    projects: db.projectCatalogRepository,
    sessions: db.sessionRepository,
    worktrees: db.sessionWorktreeRepository,
    storageRoot,
    ...(options?.worktreesRoot ? { worktreesRoot: options.worktreesRoot } : {}),
    ...(options?.onWorktreesRootFallback
      ? { onWorktreesRootFallback: options.onWorktreesRootFallback }
      : {}),
    lockPool,
    ...(options?.assertIdle ? { assertSessionIdleForWorkspaceSwitch: options.assertIdle } : {}),
    ...(options?.hasActiveWork ? { hasActiveWorkInWorktree: options.hasActiveWork } : {}),
    ...(options?.onStatusChanged ? { onWorktreeStatusChanged: options.onStatusChanged } : {}),
    ...(options?.onSwitched ? { onSessionWorkspaceSwitched: options.onSwitched } : {}),
  })
  openManagers.push({ manager, db })
  await manager.initialize()
  return { root, storageRoot, gitRepo, plainDir, db, projectId, plainProjectId, manager, lockPool }
}

describe('SessionWorktreeManager', () => {
  it('hides worktree metadata on non-Git projects and creates isolated checkouts with safe .env* copy', async () => {
    const f = await createFixture()

    const plainOverview = await f.manager.listProjectWorktrees(f.plainProjectId)
    expect(plainOverview).toMatchObject({
      ok: true,
      value: { isGitRepo: false, worktrees: [] },
    })

    const gitOverview = await f.manager.listProjectWorktrees(f.projectId)
    expect(gitOverview).toMatchObject({
      ok: true,
      value: {
        isGitRepo: true,
        currentBranch: 'dev',
        branches: expect.arrayContaining(['dev', 'main']),
      },
    })

    // Option-injection leading '-' rejected for both branchName and baseRef
    await expect(
      f.manager.prepareNewWorktree(f.projectId, { branchName: '--orphan-flag' }),
    ).rejects.toThrow(/valid Git branch/i)
    await expect(f.manager.prepareNewWorktree(f.projectId, { baseRef: '--all' })).rejects.toThrow(
      /valid Git base ref/i,
    )

    const prepared = await f.manager.prepareNewWorktree(f.projectId, {
      baseRef: 'dev',
      branchName: 'feat/env-check',
    })
    expect(prepared.canonicalPath.startsWith(join(f.storageRoot, 'worktrees'))).toBe(true)
    expect(prepared.copiedEnvFiles).toEqual(['.env', '.env.local'])
    expect(prepared.skippedEnvSymlinks).toEqual(['.env.symlink.local'])
    expect(await readFile(join(prepared.canonicalPath, '.env.local'), 'utf8')).toBe(
      'LOCAL_SECRET=copied\n',
    )
    expect(existsSync(join(prepared.canonicalPath, '.env.symlink.local'))).toBe(false)
    expect(existsSync(join(prepared.canonicalPath, 'node_modules'))).toBe(false)
    expect(git(prepared.canonicalPath, ['status', '--porcelain'])).toBe('')

    // Clean rollback removes checkout and deletes created branch
    await prepared.rollback()
    expect(existsSync(prepared.canonicalPath)).toBe(false)
    expect(f.db.sessionWorktreeRepository.findById(prepared.worktreeId)).toBeUndefined()
  })

  it('binds empty sessions, enforces single-flight mutex, and notifies workspace switches', async () => {
    const onSwitched = vi.fn<(sessionId: string, previousWorktreePath?: string) => void>()
    const onStatusChanged = vi.fn<(rootSessionId: string) => void>()
    const f = await createFixture({ onSwitched, onStatusChanged })

    const s1 = randomUUID()
    f.db.sessionRepository.create(
      { id: s1, projectId: f.projectId, title: 'S1', createdAt },
      defaultSettings,
    )

    // Bind empty session to new worktree
    const bound = await f.manager.bindSessionWorktree({
      sessionId: s1,
      target: { mode: 'new', baseRef: 'dev', branchName: 'feat/bind-1' },
    })
    expect(bound.ok).toBe(true)
    if (!bound.ok) return
    const wt1 = bound.value.change.session.worktree!
    expect(wt1.branchName).toBe('feat/bind-1')
    expect(onSwitched).toHaveBeenLastCalledWith(s1, undefined)

    // Concurrent bind on same session rejects cleanly with WORKSPACE_BUSY (Carbon High F5)
    const [first, second] = await Promise.all([
      f.manager.bindSessionWorktree({
        sessionId: s1,
        target: { mode: 'new', baseRef: 'dev', branchName: 'feat/race-a' },
      }),
      f.manager.bindSessionWorktree({
        sessionId: s1,
        target: { mode: 'new', baseRef: 'dev', branchName: 'feat/race-b' },
      }),
    ])
    const results = [first, second]
    expect(results.filter((r) => r.ok)).toHaveLength(1)
    const rejected = results.find((r) => !r.ok)
    expect(rejected && !rejected.ok ? rejected.error.code : undefined).toBe('WORKSPACE_BUSY')

    // Switch back to Main notifies previous worktree path for adapter eviction
    const activeWtPath = f.db.sessionRepository.find(s1)!.worktree!.canonicalPath
    const backToMain = await f.manager.bindSessionWorktree({
      sessionId: s1,
      target: { mode: 'main' },
    })
    expect(backToMain.ok).toBe(true)
    expect(f.db.sessionRepository.find(s1)?.worktree).toBeUndefined()
    expect(onSwitched).toHaveBeenLastCalledWith(s1, activeWtPath)
  })

  it('inspects dirty/ahead status, removes worktrees safely, and never downgrades unarchived owners to removed (F1)', async () => {
    let workActive = true
    const onStatusChanged = vi.fn<(rootSessionId: string) => void>()
    const f = await createFixture({ hasActiveWork: () => workActive, onStatusChanged })

    const s1 = randomUUID()
    f.db.sessionRepository.create(
      { id: s1, projectId: f.projectId, title: 'Dirty', createdAt },
      defaultSettings,
    )
    const bound = await f.manager.bindSessionWorktree({
      sessionId: s1,
      target: { mode: 'new', baseRef: 'dev', branchName: 'feat/dirty-archive' },
    })
    expect(bound.ok).toBe(true)
    if (!bound.ok) return
    const wt = bound.value.change.session.worktree!

    // Make 1 ahead commit + 1 dirty untracked file
    await writeFile(join(wt.canonicalPath, 'src/added.ts'), 'export const x = 2\n', 'utf8')
    git(wt.canonicalPath, ['add', 'src/added.ts'])
    git(wt.canonicalPath, ['commit', '-m', 'Add file'])
    await writeFile(join(wt.canonicalPath, 'uncommitted.txt'), 'dirty\n', 'utf8')

    const info = await f.manager.inspectWorktreeForArchive(s1)
    expect(info).toMatchObject({
      id: wt.id,
      branchName: 'feat/dirty-archive',
      dirtyFileCount: 1,
      aheadCommitCount: 1,
    })

    // Active work blocks removal fail-closed
    await expect(f.manager.removeWorktreeForArchive(wt.id)).rejects.toThrow(/Active work/i)
    expect(existsSync(wt.canonicalPath)).toBe(true)

    // Allow removal -> deletes checkout dir on disk while status is 'removing'
    workActive = false
    await f.manager.removeWorktreeForArchive(wt.id)
    expect(existsSync(wt.canonicalPath)).toBe(false)
    expect(f.db.sessionWorktreeRepository.findById(wt.id)?.status).toBe('removing')

    // If SQLite archive commit fails afterward, reconcileFailedArchiveRemoval transitions to 'missing' (NOT 'removed')
    f.manager.reconcileFailedArchiveRemoval(wt.id)
    expect(f.db.sessionWorktreeRepository.findById(wt.id)?.status).toBe('missing')
    expect(onStatusChanged).toHaveBeenCalledWith(s1)

    // resolveSessionWorkspaceRoot must NOT fall back to Main directory, and assertSessionWorkspacePresent fails closed
    const project = f.db.projectCatalogRepository.find(f.projectId)!
    const resolved = f.manager.resolveSessionWorkspaceRoot(
      { id: s1, projectId: f.projectId },
      project,
    )
    expect(resolved.isIsolatedWorktree).toBe(true)
    expect(resolved.effectiveCwd).toBe(wt.canonicalPath)
    await expect(f.manager.assertSessionWorkspacePresent(s1)).rejects.toThrow(/missing on disk/i)
  })

  it('reconciles crashed creating/removing records safely and recreates missing locked worktrees without clobbering existing dirs (F1 & F2)', async () => {
    const onStatusChanged = vi.fn<(rootSessionId: string) => void>()
    const f = await createFixture({ onStatusChanged })

    const s1 = randomUUID()
    f.db.sessionRepository.create(
      { id: s1, projectId: f.projectId, title: 'Recover', createdAt },
      defaultSettings,
    )
    const bound = await f.manager.bindSessionWorktree({
      sessionId: s1,
      target: { mode: 'new', baseRef: 'dev', branchName: 'feat/recreate-me' },
    })
    expect(bound.ok).toBe(true)
    if (!bound.ok) return
    const wt = bound.value.change.session.worktree!

    // Delete checkout externally -> assertSessionWorkspacePresent detects & transitions to missing
    await rm(wt.canonicalPath, { recursive: true, force: true })
    await expect(f.manager.assertSessionWorkspacePresent(s1)).rejects.toThrow(/missing on disk/i)
    expect(f.db.sessionWorktreeRepository.findById(wt.id)?.status).toBe('missing')
    expect(onStatusChanged).toHaveBeenCalledWith(s1)

    // Recreate missing locked worktree -> unlocks, prunes, checks out files & copies .env*
    const recreated = await f.manager.recreateMissingWorktree({ sessionId: s1 })
    expect(recreated.ok).toBe(true)
    if (!recreated.ok) return
    expect(existsSync(join(wt.canonicalPath, 'src/app.ts'))).toBe(true)
    expect(existsSync(join(wt.canonicalPath, '.env.local'))).toBe(true)
    expect(f.db.sessionWorktreeRepository.findById(wt.id)?.status).toBe('active')

    // Fast-path when directory already exists must NOT run reset --hard and erase dirty user files (F2)
    await writeFile(join(wt.canonicalPath, 'src/app.ts'), 'export const v = 999\n', 'utf8')
    f.db.sessionWorktreeRepository.updateStatus(wt.id, 'missing')
    const fastRestored = await f.manager.recreateMissingWorktree({ sessionId: s1 })
    expect(fastRestored.ok).toBe(true)
    expect(await readFile(join(wt.canonicalPath, 'src/app.ts'), 'utf8')).toBe(
      'export const v = 999\n',
    )

    // Startup reconciliation: crashed mid-recreate ('creating' with active owner) cleans stub and marks 'missing' (F2)
    f.db.sessionWorktreeRepository.updateStatus(wt.id, 'creating')
    await f.manager.initialize()
    expect(existsSync(wt.canonicalPath)).toBe(false)
    expect(f.db.sessionWorktreeRepository.findById(wt.id)?.status).toBe('missing')

    // Startup reconciliation: crashed mid-remove ('removing' with active unarchived owner and missing dir) -> 'missing' (F1)
    f.db.sessionWorktreeRepository.updateStatus(wt.id, 'removing')
    await f.manager.initialize()
    expect(f.db.sessionWorktreeRepository.findById(wt.id)?.status).toBe('missing')
  })

  it('creates compact worktrees under a separate worktreesRoot while preserving legacy checkout inspection, in-place rebuild, and removal', async () => {
    const f = await createFixture()
    const longProjectName = 'very-long-enterprise-project-name-exceeding-twelve-chars'
    f.db.projectCatalogRepository.rename({ projectId: f.projectId, name: longProjectName })

    // 1. Create a pre-existing legacy worktree under <storageRoot>/worktrees
    const legacySessionId = randomUUID()
    f.db.sessionRepository.create(
      { id: legacySessionId, projectId: f.projectId, title: 'Legacy', createdAt },
      defaultSettings,
    )
    const legacyBound = await f.manager.bindSessionWorktree({
      sessionId: legacySessionId,
      target: { mode: 'new', baseRef: 'dev', branchName: 'feat/legacy-wt' },
    })
    expect(legacyBound.ok).toBe(true)
    if (!legacyBound.ok) return
    const legacyWt = legacyBound.value.change.session.worktree!
    expect(legacyWt.canonicalPath.startsWith(join(f.storageRoot, 'worktrees'))).toBe(true)

    // 2. Restart with a separate compact worktreesRoot
    const shortRoot = join(f.root, 'wt-short')
    const shortManager = new SessionWorktreeManager({
      projects: f.db.projectCatalogRepository,
      sessions: f.db.sessionRepository,
      worktrees: f.db.sessionWorktreeRepository,
      storageRoot: f.storageRoot,
      worktreesRoot: shortRoot,
      lockPool: f.lockPool,
    })
    await shortManager.initialize()
    try {
      const canonicalShortRoot = await realpath(shortRoot)
      expect(shortManager.blockedInternalRoots()).toContain(canonicalShortRoot)

      // New worktree uses compact readable segments inside shortRoot
      const shortSessionId = randomUUID()
      f.db.sessionRepository.create(
        { id: shortSessionId, projectId: f.projectId, title: 'Compact', createdAt },
        defaultSettings,
      )
      const shortBound = await shortManager.bindSessionWorktree({
        sessionId: shortSessionId,
        target: { mode: 'new', baseRef: 'dev', branchName: 'feat/short-wt' },
      })
      expect(shortBound.ok).toBe(true)
      if (!shortBound.ok) return
      const shortWt = shortBound.value.change.session.worktree!
      expect(shortWt.canonicalPath.startsWith(canonicalShortRoot)).toBe(true)
      expect(shortWt.canonicalPath).toMatch(/very-long-en-[a-f0-9]{8}[/\\]wt-[a-f0-9]{8}$/u)

      // Both short and legacy worktrees are listed and verified cleanly
      const overview = await shortManager.listProjectWorktrees(f.projectId)
      expect(overview.ok).toBe(true)
      if (!overview.ok) return
      expect(overview.value.worktrees.map((item) => item.id)).toEqual(
        expect.arrayContaining([legacyWt.id, shortWt.id]),
      )
      await expect(
        shortManager.assertSessionWorkspacePresent(legacySessionId),
      ).resolves.toBeUndefined()

      // Deleting the entire legacy worktrees/ dir still allows in-place archive restore without changing effectiveCwd
      await rm(join(f.storageRoot, 'worktrees'), { recursive: true, force: true })
      expect(await shortManager.archiveRestoreNeedsRebuild(legacySessionId)).toBe(true)
      const blockedWithoutRebuild = await shortManager.withArchiveRestoreCheckout(
        legacySessionId,
        false,
        () => ({ ok: true as const, value: 'restored' }),
      )
      expect(blockedWithoutRebuild.ok).toBe(false)
      expect(existsSync(join(f.storageRoot, 'worktrees'))).toBe(false)

      const rebuilt = await shortManager.withArchiveRestoreCheckout(
        legacySessionId,
        true,
        (verifiedId) => ({ ok: true as const, value: verifiedId }),
      )
      expect(rebuilt).toEqual({ ok: true, value: legacyWt.id })
      expect(existsSync(join(legacyWt.canonicalPath, 'src/app.ts'))).toBe(true)
      expect(f.db.sessionWorktreeRepository.findById(legacyWt.id)?.canonicalPath).toBe(
        legacyWt.canonicalPath,
      )

      // Removing both legacy and short checkouts succeeds cleanly
      await shortManager.removeWorktreeForArchive(legacyWt.id)
      await shortManager.removeWorktreeForArchive(shortWt.id)
      expect(existsSync(legacyWt.canonicalPath)).toBe(false)
      expect(existsSync(shortWt.canonicalPath)).toBe(false)
    } finally {
      await shortManager.dispose()
    }
  })

  it('falls back to legacy worktrees root without failing startup when configured worktreesRoot is invalid or nested', async () => {
    const baseRoot = await realpath(await mkdtemp(join(tmpdir(), 'pact-wt-fallback-')))
    cleanupDirs.push(baseRoot)

    // File-occupied path prevents mkdir -> fallback without throwing
    const blockedFile = join(baseRoot, 'not-a-dir')
    writeFileSync(blockedFile, 'occupied', 'utf8')
    const fallbackCodes: string[] = []
    const f1 = await createFixture({
      worktreesRoot: blockedFile,
      onWorktreesRootFallback: (code) => fallbackCodes.push(code),
    })
    expect(fallbackCodes.length).toBe(1)
    const prepared1 = await f1.manager.prepareNewWorktree(f1.projectId, {
      baseRef: 'dev',
      branchName: 'feat/fallback-file',
    })
    expect(prepared1.canonicalPath.startsWith(join(f1.storageRoot, 'worktrees'))).toBe(true)
    await prepared1.rollback()

    // Nested worktreesRoot inside legacy worktrees dir -> rejected via CONFLICT fallback
    const nestedCodes: string[] = []
    const f2 = await createFixture()
    const nestedManager = new SessionWorktreeManager({
      projects: f2.db.projectCatalogRepository,
      sessions: f2.db.sessionRepository,
      worktrees: f2.db.sessionWorktreeRepository,
      storageRoot: f2.storageRoot,
      worktreesRoot: join(f2.storageRoot, 'worktrees', 'nested'),
      onWorktreesRootFallback: (code) => nestedCodes.push(code),
      lockPool: f2.lockPool,
    })
    await nestedManager.initialize()
    try {
      expect(nestedCodes).toEqual(['CONFLICT'])
      const prepared2 = await nestedManager.prepareNewWorktree(f2.projectId, {
        baseRef: 'dev',
        branchName: 'feat/fallback-nested',
      })
      expect(prepared2.canonicalPath.startsWith(join(f2.storageRoot, 'worktrees'))).toBe(true)
      await prepared2.rollback()
    } finally {
      await nestedManager.dispose()
    }
  })

  it('preserves list availability, SQLite status, and historical blocked roots when short root disappears or legacy root is redirected', async () => {
    const f = await createFixture()
    const legacySessionId = randomUUID()
    f.db.sessionRepository.create(
      { id: legacySessionId, projectId: f.projectId, title: 'Legacy Still Valid', createdAt },
      defaultSettings,
    )
    const legacyBound = await f.manager.bindSessionWorktree({
      sessionId: legacySessionId,
      target: { mode: 'new', baseRef: 'dev', branchName: 'feat/legacy-stays-valid' },
    })
    expect(legacyBound.ok).toBe(true)
    if (!legacyBound.ok) return
    const legacyWt = legacyBound.value.change.session.worktree!

    // Create a short-root worktree through a junction whose physical target omits the 'pact-wt' segment
    const physicalJunctionBase = join(f.root, 'alt-storage-volume')
    mkdirSync(physicalJunctionBase, { recursive: true })
    const localParent = join(f.root, 'local')
    mkdirSync(localParent, { recursive: true })
    symlinkSync(
      physicalJunctionBase,
      join(localParent, 'pact-wt'),
      process.platform === 'win32' ? 'junction' : 'dir',
    )
    const shortRoot = join(localParent, 'pact-wt', 'd-12345678')
    const shortManager = new SessionWorktreeManager({
      projects: f.db.projectCatalogRepository,
      sessions: f.db.sessionRepository,
      worktrees: f.db.sessionWorktreeRepository,
      storageRoot: f.storageRoot,
      worktreesRoot: shortRoot,
      lockPool: f.lockPool,
    })
    await shortManager.initialize()
    const shortSessionId = randomUUID()
    f.db.sessionRepository.create(
      { id: shortSessionId, projectId: f.projectId, title: 'Short Root Wt', createdAt },
      defaultSettings,
    )
    const shortBound = await shortManager.bindSessionWorktree({
      sessionId: shortSessionId,
      target: { mode: 'new', baseRef: 'dev', branchName: 'feat/short-offline' },
    })
    await shortManager.dispose()
    expect(shortBound.ok).toBe(true)
    if (!shortBound.ok) return
    const shortWt = shortBound.value.change.session.worktree!
    expect(shortWt.canonicalPath.startsWith(await realpath(physicalJunctionBase))).toBe(true)

    // 1. Restart WITHOUT worktreesRoot (simulates missing/changed LOCALAPPDATA):
    //    project listing stays healthy, short-root status is NOT marked missing, and historical
    //    canonical short root (even without a 'pact-wt' segment) stays in blockedInternalRoots.
    const noShortRootManager = new SessionWorktreeManager({
      projects: f.db.projectCatalogRepository,
      sessions: f.db.sessionRepository,
      worktrees: f.db.sessionWorktreeRepository,
      storageRoot: f.storageRoot,
      lockPool: f.lockPool,
    })
    await noShortRootManager.initialize()
    try {
      const overview = await noShortRootManager.listProjectWorktrees(f.projectId)
      expect(overview.ok).toBe(true)
      if (!overview.ok) return
      expect(overview.value.worktrees.map((item) => item.id)).toEqual(
        expect.arrayContaining([legacyWt.id, shortWt.id]),
      )
      expect(f.db.sessionWorktreeRepository.findById(shortWt.id)?.status).toBe('active')
      expect(noShortRootManager.blockedInternalRoots()).toContain(await realpath(shortRoot))
    } finally {
      await noShortRootManager.dispose()
    }

    // 2. Restart when configured short root fails probe (e.g. file/offline):
    //    must fail closed with RUNTIME_UNAVAILABLE without flipping active record to missing.
    const canonicalShortRoot = await realpath(shortRoot)
    const redirectedShort = join(f.root, 'offline-file')
    writeFileSync(redirectedShort, 'offline', 'utf8')
    const offlineFallback: string[] = []
    const offlineManager = new SessionWorktreeManager({
      projects: f.db.projectCatalogRepository,
      sessions: f.db.sessionRepository,
      worktrees: f.db.sessionWorktreeRepository,
      storageRoot: f.storageRoot,
      worktreesRoot: redirectedShort,
      onWorktreesRootFallback: (code) => offlineFallback.push(code),
      lockPool: f.lockPool,
    })
    await offlineManager.initialize()
    try {
      expect(offlineFallback.length).toBe(1)
      expect(f.db.sessionWorktreeRepository.findById(shortWt.id)?.status).toBe('active')
      expect(offlineManager.blockedInternalRoots()).toContain(canonicalShortRoot)
    } finally {
      await offlineManager.dispose()
    }

    // Clean up both worktrees cleanly before testing symlinked legacy root
    const cleanupManager = new SessionWorktreeManager({
      projects: f.db.projectCatalogRepository,
      sessions: f.db.sessionRepository,
      worktrees: f.db.sessionWorktreeRepository,
      storageRoot: f.storageRoot,
      worktreesRoot: shortRoot,
      lockPool: f.lockPool,
    })
    await cleanupManager.initialize()
    await cleanupManager.removeWorktreeForArchive(shortWt.id)
    await cleanupManager.removeWorktreeForArchive(legacyWt.id)
    await cleanupManager.dispose()

    // 3. Redirected/symlinked legacy worktrees root must NOT crash Utility startup during initialize()
    const symlinkTarget = join(f.root, 'redirect-target')
    mkdirSync(symlinkTarget, { recursive: true })
    await rm(join(f.storageRoot, 'worktrees'), { recursive: true, force: true })
    symlinkSync(
      symlinkTarget,
      join(f.storageRoot, 'worktrees'),
      process.platform === 'win32' ? 'junction' : 'dir',
    )
    const legacySymlinkCodes: string[] = []
    const symlinkManager = new SessionWorktreeManager({
      projects: f.db.projectCatalogRepository,
      sessions: f.db.sessionRepository,
      worktrees: f.db.sessionWorktreeRepository,
      storageRoot: f.storageRoot,
      onWorktreesRootFallback: (code) => legacySymlinkCodes.push(code),
      lockPool: f.lockPool,
    })
    await expect(symlinkManager.initialize()).resolves.toBeUndefined()
    expect(legacySymlinkCodes).toEqual(['CONFLICT'])
    await expect(
      symlinkManager.prepareNewWorktree(f.projectId, {
        baseRef: 'dev',
        branchName: 'feat/blocked-symlink',
      }),
    ).rejects.toThrow(/redirected or invalid/i)
    await symlinkManager.dispose()
  })

  it('rejects repeated in-place archive restores without creating directories when createRoot parent is redirected', async () => {
    const f = await createFixture()
    const parentHolder = join(f.root, 'short-parent')
    const shortRoot = join(parentHolder, 'd-abcdef01')
    const mgr = new SessionWorktreeManager({
      projects: f.db.projectCatalogRepository,
      sessions: f.db.sessionRepository,
      worktrees: f.db.sessionWorktreeRepository,
      storageRoot: f.storageRoot,
      worktreesRoot: shortRoot,
      lockPool: f.lockPool,
    })
    await mgr.initialize()
    try {
      const s1 = randomUUID()
      f.db.sessionRepository.create(
        { id: s1, projectId: f.projectId, title: 'Redirect Guard', createdAt },
        defaultSettings,
      )
      const bound = await mgr.bindSessionWorktree({
        sessionId: s1,
        target: { mode: 'new', baseRef: 'dev', branchName: 'feat/redirect-guard' },
      })
      expect(bound.ok).toBe(true)
      if (!bound.ok) return
      const wt = bound.value.change.session.worktree!

      // Remove the worktree and its parent holder, then replace parentHolder with a junction to redirectedTarget
      await mgr.removeWorktreeForArchive(wt.id)
      f.db.sessionWorktreeRepository.updateStatus(wt.id, 'removed', { removedAt: createdAt })
      await rm(parentHolder, { recursive: true, force: true })
      const redirectedTarget = join(f.root, 'hijacked-target')
      mkdirSync(redirectedTarget, { recursive: true })
      symlinkSync(redirectedTarget, parentHolder, process.platform === 'win32' ? 'junction' : 'dir')

      // Both first and second restore attempts must fail closed without creating any directory inside redirectedTarget
      const first = await mgr.withArchiveRestoreCheckout(s1, true, (id) => ({
        ok: true as const,
        value: id,
      }))
      const second = await mgr.withArchiveRestoreCheckout(s1, true, (id) => ({
        ok: true as const,
        value: id,
      }))
      expect(first).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })
      expect(second).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })
      expect(existsSync(join(redirectedTarget, 'd-abcdef01'))).toBe(false)
    } finally {
      await mgr.dispose()
    }
  })
})
