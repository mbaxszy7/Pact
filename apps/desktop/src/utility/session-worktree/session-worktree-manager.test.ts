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
      expect(shortWt.canonicalPath).toMatch(/[/\\]w[a-f0-9]{8}$/u)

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

  it('coexists across v0 legacy, v1 compact-v1, and v2 flat-v2 roots and falls back across ordered candidates', async () => {
    const f = await createFixture()
    // 1. Create a v0 legacy worktree (under <storageRoot>/worktrees)
    const sLegacy = randomUUID()
    f.db.sessionRepository.create(
      { id: sLegacy, projectId: f.projectId, title: 'v0 legacy', createdAt },
      defaultSettings,
    )
    const legacyBound = await f.manager.bindSessionWorktree({
      sessionId: sLegacy,
      target: { mode: 'new', baseRef: 'dev', branchName: 'feat/v0-legacy' },
    })
    expect(legacyBound.ok).toBe(true)
    if (!legacyBound.ok) return
    const legacyWt = legacyBound.value.change.session.worktree!

    // 2. Seed a historical v1 compact-v1 checkout with NULL location columns to verify startup backfill
    const v1Root = join(f.root, 'd-12345678')
    const v1Bucket = join(v1Root, `demo-repo-${f.projectId.slice(0, 8)}`)
    const v1Id = randomUUID()
    const v1Checkout = join(v1Bucket, `wt-${v1Id.slice(0, 8)}`)
    mkdirSync(v1Bucket, { recursive: true })
    const headOid = git(f.gitRepo, ['rev-parse', 'dev'])
    git(f.gitRepo, [
      'worktree',
      'add',
      '--lock',
      '--reason',
      'pact-session-worktree',
      '-b',
      'feat/v1-compact',
      v1Checkout,
      headOid,
    ])
    const sV1 = randomUUID()
    f.db.sessionRepository.create(
      { id: sV1, projectId: f.projectId, title: 'v1 compact', createdAt },
      defaultSettings,
    )
    const canonicalV1Root = await realpath(v1Root)
    const canonicalV1Checkout = await realpath(v1Checkout)
    f.db.sessionWorktreeRepository.registerManagedRoot(
      canonicalV1Root,
      canonicalV1Root,
      'compact-v1',
    )
    f.db.sessionWorktreeRepository.beginCreate({
      id: v1Id,
      projectId: f.projectId,
      canonicalPath: canonicalV1Checkout,
      branchName: 'feat/v1-compact',
      baseRef: 'dev',
      baseCommitOid: headOid,
      createdAt,
      location: {
        layoutVersion: 'compact-v1',
        managedRoot: canonicalV1Root,
        checkoutTopLevel: canonicalV1Checkout,
      },
    })
    f.db.sessionWorktreeRepository.activateAndBindToSession({
      worktreeId: v1Id,
      sessionId: sV1,
      canonicalPath: await realpath(v1Checkout),
      branchName: 'feat/v1-compact',
      baseCommitOid: headOid,
      requireEmptySession: true,
    })

    // 3. Restart with ordered candidates where candidate[0] is blocked by a file -> falls back to candidate[1] (flat-v2)
    const blockedCandidate = join(f.root, 'blocked-home-candidate')
    writeFileSync(blockedCandidate, 'not a dir', 'utf8')
    const v2Root = join(f.root, 'pact-wt-v2')
    const v2Manager = new SessionWorktreeManager({
      projects: f.db.projectCatalogRepository,
      sessions: f.db.sessionRepository,
      worktrees: f.db.sessionWorktreeRepository,
      storageRoot: f.storageRoot,
      worktreesRootCandidates: [blockedCandidate, v2Root],
      lockPool: f.lockPool,
    })
    await v2Manager.initialize()
    try {
      const sV2 = randomUUID()
      f.db.sessionRepository.create(
        { id: sV2, projectId: f.projectId, title: 'v2 flat', createdAt },
        defaultSettings,
      )
      const v2Bound = await v2Manager.bindSessionWorktree({
        sessionId: sV2,
        target: { mode: 'new', baseRef: 'dev', branchName: 'feat/v2-flat' },
      })
      expect(v2Bound.ok).toBe(true)
      if (!v2Bound.ok) return
      const v2Wt = v2Bound.value.change.session.worktree!
      const canonicalV2Root = await realpath(v2Root)
      expect(v2Wt.canonicalPath.startsWith(canonicalV2Root)).toBe(true)
      expect(v2Wt.canonicalPath).toMatch(/[/\\]w[a-f0-9]{8}$/u)

      // Persisted location metadata was populated for both v1 (backfilled) and v2 (created)
      const v1Record = f.db.sessionWorktreeRepository.findById(v1Id)
      const v2Record = f.db.sessionWorktreeRepository.findById(v2Wt.id)
      expect(v1Record?.layoutVersion).toBe('compact-v1')
      expect(v1Record?.checkoutTopLevel).toBe(await realpath(v1Checkout))
      expect(v2Record?.layoutVersion).toBe('flat-v2')
      expect(v2Record?.managedRoot).toBe(canonicalV2Root)
      expect(v2Record?.checkoutTopLevel).toBe(v2Wt.canonicalPath)

      // All 3 generations coexist: listed, verified, and managed-path protected
      const overview = await v2Manager.listProjectWorktrees(f.projectId)
      expect(overview.ok).toBe(true)
      if (!overview.ok) return
      expect(overview.value.worktrees.map((w) => w.id)).toEqual(
        expect.arrayContaining([legacyWt.id, v1Id, v2Wt.id]),
      )
      await expect(v2Manager.assertSessionWorkspacePresent(sLegacy)).resolves.toBeUndefined()
      await expect(v2Manager.assertSessionWorkspacePresent(sV1)).resolves.toBeUndefined()
      await expect(v2Manager.assertSessionWorkspacePresent(sV2)).resolves.toBeUndefined()
      expect(v2Manager.isManagedWorktreePath(join(v1Checkout, 'src/app.ts'))).toBe(true)
      expect(v2Manager.isManagedWorktreePath(join(v2Wt.canonicalPath, 'src/app.ts'))).toBe(true)

      // Even with >16 historical roots persisted in SQLite, overflow lookup still detects every managed root
      for (let i = 0; i < 20; i += 1) {
        const extra = join(f.root, `hist-root-${i}`)
        f.db.sessionWorktreeRepository.registerManagedRoot(extra, extra, 'flat-v2')
      }
      const overflowMgr = new SessionWorktreeManager({
        projects: f.db.projectCatalogRepository,
        sessions: f.db.sessionRepository,
        worktrees: f.db.sessionWorktreeRepository,
        storageRoot: f.storageRoot,
        worktreesRootCandidates: [v2Root],
        lockPool: f.lockPool,
      })
      await overflowMgr.initialize()
      expect(
        overflowMgr.isManagedWorktreePath(join(f.root, 'hist-root-19', 'wdeadbeef', 'a.ts')),
      ).toBe(true)
      await overflowMgr.dispose()

      // Removing all 3 generations succeeds cleanly
      await v2Manager.removeWorktreeForArchive(legacyWt.id)
      await v2Manager.removeWorktreeForArchive(v1Id)
      await v2Manager.removeWorktreeForArchive(v2Wt.id)
      expect(existsSync(legacyWt.canonicalPath)).toBe(false)
      expect(existsSync(v1Checkout)).toBe(false)
      expect(existsSync(v2Wt.canonicalPath)).toBe(false)
    } finally {
      await v2Manager.dispose()
    }
  })

  it('guards rollback against deleting an already-bound worktree and cleans up unbound preparations cleanly', async () => {
    const f = await createFixture()
    const prepared = await f.manager.prepareNewWorktree(f.projectId, {
      baseRef: 'dev',
      branchName: 'feat/bound-rollback-guard',
    })
    const sid = randomUUID()
    f.db.sessionRepository.create(
      { id: sid, projectId: f.projectId, title: 'Bound Session', createdAt },
      defaultSettings,
    )
    f.db.sessionWorktreeRepository.activateAndBindToSession({
      worktreeId: prepared.worktreeId,
      sessionId: sid,
      canonicalPath: prepared.canonicalPath,
      branchName: prepared.branchName,
      baseCommitOid: prepared.baseCommitOid,
      requireEmptySession: true,
    })

    // Once bound & active, calling stale prepared.rollback() MUST NOT delete checkout, branch, or row
    await prepared.rollback()
    expect(existsSync(prepared.canonicalPath)).toBe(true)
    expect(git(f.gitRepo, ['branch', '--list', 'feat/bound-rollback-guard'])).toContain(
      'feat/bound-rollback-guard',
    )
    expect(f.db.sessionWorktreeRepository.findById(prepared.worktreeId)?.status).toBe('active')

    // By contrast, an unbound preparation rolls back cleanly (checkout + branch + DB row removed)
    const unbound = await f.manager.prepareNewWorktree(f.projectId, {
      baseRef: 'dev',
      branchName: 'feat/unbound-rollback-ok',
    })
    expect(existsSync(unbound.canonicalPath)).toBe(true)
    await unbound.rollback()
    expect(existsSync(unbound.canonicalPath)).toBe(false)
    expect(git(f.gitRepo, ['branch', '--list', 'feat/unbound-rollback-ok'])).toBe('')
    expect(f.db.sessionWorktreeRepository.findById(unbound.worktreeId)).toBeUndefined()
  })

  it('canonicalizes non-existent legacy storageRoot under a symlinked parent in the same process', async () => {
    const f = await createFixture()
    const realParent = join(f.root, 'real-storage-parent')
    const symlinkParent = join(f.root, 'link-storage-parent')
    mkdirSync(realParent, { recursive: true })
    symlinkSync(realParent, symlinkParent, process.platform === 'win32' ? 'junction' : 'dir')

    // storageRoot does not yet exist when initialize() runs
    const uncreatedStorageRoot = join(symlinkParent, 'nested-storage')
    const mgr = new SessionWorktreeManager({
      projects: f.db.projectCatalogRepository,
      sessions: f.db.sessionRepository,
      worktrees: f.db.sessionWorktreeRepository,
      storageRoot: uncreatedStorageRoot,
      lockPool: f.lockPool,
    })
    await mgr.initialize()
    try {
      const sid = randomUUID()
      f.db.sessionRepository.create(
        { id: sid, projectId: f.projectId, title: 'Symlink Storage Legacy', createdAt },
        defaultSettings,
      )
      const bound = await mgr.bindSessionWorktree({
        sessionId: sid,
        target: { mode: 'new', baseRef: 'dev', branchName: 'feat/symlink-storage-legacy' },
      })
      expect(bound.ok).toBe(true)
      if (!bound.ok) return
      const wt = bound.value.change.session.worktree!

      // All follow-up operations in the SAME process must resolve cleanly without VALIDATION errors
      await expect(mgr.assertSessionWorkspacePresent(sid)).resolves.toBeUndefined()
      const overview = await mgr.listProjectWorktrees(f.projectId)
      expect(overview.ok).toBe(true)
      const archiveInfo = await mgr.inspectWorktreeForArchive(sid)
      expect(archiveInfo?.status).toBe('active')
      expect(archiveInfo?.statusUnavailableReason).toBeUndefined()
      await mgr.removeWorktreeForArchive(wt.id)
      expect(existsSync(wt.canonicalPath)).toBe(false)
    } finally {
      await mgr.dispose()
    }
  })

  it('reconciles unbound creating rows cleanly when dir is missing or empty while preserving non-empty unowned dirs', async () => {
    const f = await createFixture()
    const flatRoot = join(f.root, 'reconcile-flat-v2')
    mkdirSync(flatRoot, { recursive: true })
    const canonicalFlatRoot = await realpath(flatRoot)
    const headOid = git(f.gitRepo, ['rev-parse', 'dev'])

    // (a) Unbound creating row whose directory was never created (or already deleted)
    const missingId = randomUUID()
    const missingPath = join(canonicalFlatRoot, `w${missingId.slice(0, 8)}`)
    f.db.sessionWorktreeRepository.beginCreate({
      id: missingId,
      projectId: f.projectId,
      canonicalPath: missingPath,
      location: {
        layoutVersion: 'flat-v2',
        managedRoot: canonicalFlatRoot,
        checkoutTopLevel: missingPath,
      },
      branchName: 'feat/crash-missing-dir',
      baseRef: 'dev',
      baseCommitOid: headOid,
      createdAt,
    })

    // (b) Unbound creating row with an empty exclusive-mkdir stub (no .git)
    const emptyId = randomUUID()
    const emptyPath = join(canonicalFlatRoot, `w${emptyId.slice(0, 8)}`)
    mkdirSync(emptyPath, { recursive: true })
    f.db.sessionWorktreeRepository.beginCreate({
      id: emptyId,
      projectId: f.projectId,
      canonicalPath: emptyPath,
      location: {
        layoutVersion: 'flat-v2',
        managedRoot: canonicalFlatRoot,
        checkoutTopLevel: emptyPath,
      },
      branchName: 'feat/crash-empty-stub',
      baseRef: 'dev',
      baseCommitOid: headOid,
      createdAt,
    })

    // (c) Unbound creating row pointing at a non-empty unowned directory (no .git) -> MUST preserve
    const nonEmptyId = randomUUID()
    const nonEmptyPath = join(canonicalFlatRoot, `w${nonEmptyId.slice(0, 8)}`)
    mkdirSync(nonEmptyPath, { recursive: true })
    writeFileSync(join(nonEmptyPath, 'keep.txt'), 'preserve me', 'utf8')
    f.db.sessionWorktreeRepository.beginCreate({
      id: nonEmptyId,
      projectId: f.projectId,
      canonicalPath: nonEmptyPath,
      location: {
        layoutVersion: 'flat-v2',
        managedRoot: canonicalFlatRoot,
        checkoutTopLevel: nonEmptyPath,
      },
      branchName: 'feat/crash-non-empty',
      baseRef: 'dev',
      baseCommitOid: headOid,
      createdAt,
    })

    const mgr = new SessionWorktreeManager({
      projects: f.db.projectCatalogRepository,
      sessions: f.db.sessionRepository,
      worktrees: f.db.sessionWorktreeRepository,
      storageRoot: f.storageRoot,
      worktreesRootCandidates: [flatRoot],
      lockPool: f.lockPool,
    })
    await mgr.initialize()
    try {
      expect(f.db.sessionWorktreeRepository.findById(missingId)).toBeUndefined()
      expect(f.db.sessionWorktreeRepository.findById(emptyId)).toBeUndefined()
      expect(existsSync(emptyPath)).toBe(false)
      expect(f.db.sessionWorktreeRepository.findById(nonEmptyId)?.status).toBe('creating')
      expect(await readFile(join(nonEmptyPath, 'keep.txt'), 'utf8')).toBe('preserve me')
    } finally {
      await mgr.dispose()
    }
  })

  it('degrades cleanly when an entire online flat-v2 managedRoot is deleted and recreates without restart', async () => {
    const f = await createFixture()
    const flatRoot = join(f.root, 'online-flat-root', 'p')
    const mgr = new SessionWorktreeManager({
      projects: f.db.projectCatalogRepository,
      sessions: f.db.sessionRepository,
      worktrees: f.db.sessionWorktreeRepository,
      storageRoot: f.storageRoot,
      worktreesRootCandidates: [flatRoot],
      lockPool: f.lockPool,
    })
    await mgr.initialize()
    try {
      const s1 = randomUUID()
      const s2 = randomUUID()
      f.db.sessionRepository.create(
        { id: s1, projectId: f.projectId, title: 'Flat Deleted 1', createdAt },
        defaultSettings,
      )
      f.db.sessionRepository.create(
        { id: s2, projectId: f.projectId, title: 'Flat Deleted 2', createdAt },
        defaultSettings,
      )
      const b1 = await mgr.bindSessionWorktree({
        sessionId: s1,
        target: { mode: 'new', baseRef: 'dev', branchName: 'feat/flat-del-1' },
      })
      const b2 = await mgr.bindSessionWorktree({
        sessionId: s2,
        target: { mode: 'new', baseRef: 'dev', branchName: 'feat/flat-del-2' },
      })
      expect(b1.ok && b2.ok).toBe(true)
      if (!b1.ok || !b2.ok) return
      const wt1 = b1.value.change.session.worktree!
      const wt2 = b2.value.change.session.worktree!

      // Delete the ENTIRE flat-v2 managedRoot while its parent stays online
      await rm(flatRoot, { recursive: true, force: true })

      // 1. archiveRestoreNeedsRebuild returns true (not swallowed error)
      expect(await mgr.archiveRestoreNeedsRebuild(s1)).toBe(true)
      // 2. assertSessionWorkspacePresent detects 'missing' (CONTEXT_UNAVAILABLE, not RUNTIME_UNAVAILABLE)
      await expect(mgr.assertSessionWorkspacePresent(s1)).rejects.toMatchObject({
        code: 'CONTEXT_UNAVAILABLE',
      })
      expect(f.db.sessionWorktreeRepository.findById(wt1.id)?.status).toBe('missing')
      // 3. removeWorktreeForArchive succeeds cleanly for s2 even with managedRoot gone
      await expect(mgr.removeWorktreeForArchive(wt2.id)).resolves.toBeUndefined()
      // 4. withArchiveRestoreCheckout(..., true) rebuilds s1 in place
      f.db.sessionRepository.archive(s1, undefined, { removeWorktree: false })
      const rebuilt = await mgr.withArchiveRestoreCheckout(s1, true, (id) => ({
        ok: true as const,
        value: id,
      }))
      expect(rebuilt).toEqual({ ok: true, value: wt1.id })
      expect(existsSync(join(wt1.canonicalPath, 'src/app.ts'))).toBe(true)
      // 5. prepareNewWorktree succeeds without restarting the manager
      const nextPrepared = await mgr.prepareNewWorktree(f.projectId, {
        baseRef: 'dev',
        branchName: 'feat/flat-after-delete',
      })
      expect(existsSync(nextPrepared.canonicalPath)).toBe(true)
      await nextPrepared.rollback()
    } finally {
      await mgr.dispose()
    }
  })
})
