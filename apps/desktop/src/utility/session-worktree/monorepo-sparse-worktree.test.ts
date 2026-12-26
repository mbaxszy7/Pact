import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { defaultBuiltInAdvisorRole, type DefaultSessionSettings } from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'

import { GitLockPool } from '../workspace-changes/git-lock-pool'
import { WorkspaceChanges } from '../workspace-changes/workspace-changes'
import { SessionWorktreeManager } from './session-worktree-manager'
import { publishIsolatedWorktreeCommit } from './worktree-delivery-git'
import { WorktreeDeliveryService } from './worktree-delivery-service'

const migrationsFolder = resolve(import.meta.dirname, '../../../../../packages/persistence/drizzle')
const defaultSettings: DefaultSessionSettings = {
  lead: { agentId: 'codex', model: null, effort: null },
  roles: [defaultBuiltInAdvisorRole('claude')],
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    // oxlint-disable-next-line no-await-in-loop -- Clean up fixtures sequentially.
    await fn()
  }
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

async function createMonorepoWorktreeFixture() {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'pact-monorepo-wt-')))
  const repoRoot = join(base, 'acme-monorepo')
  const appRoot = join(repoRoot, 'acme-frontend', 'apps', 'web-portal')
  const siblingRoot = join(repoRoot, 'acme-frontend', 'apps', 'admin-portal')
  const storageRoot = join(base, 'storage')
  const dbPath = join(base, 'pact.sqlite')

  await mkdir(join(appRoot, 'src'), { recursive: true })
  await mkdir(join(siblingRoot, 'src'), { recursive: true })
  await mkdir(storageRoot, { recursive: true })

  git(repoRoot, ['init', '-b', 'main', '--quiet'])
  git(repoRoot, ['config', '--local', 'user.name', 'Test User'])
  git(repoRoot, ['config', '--local', 'user.email', 'test@example.com'])
  await writeFile(join(repoRoot, '.gitignore'), '.env.local\n.env.*.local\n', 'utf8')
  await writeFile(join(repoRoot, 'README.md'), '# Monorepo\n', 'utf8')
  await writeFile(join(appRoot, 'src', 'app.ts'), 'export const version = 1\n', 'utf8')
  await writeFile(join(siblingRoot, 'src', 'admin.ts'), 'export const admin = 1\n', 'utf8')
  git(repoRoot, ['add', '.'])
  git(repoRoot, ['commit', '-m', 'initial monorepo', '--quiet'])

  // Gitignored env files at both monorepo root and app subdir.
  await writeFile(join(repoRoot, '.env.local'), 'ROOT_ENV=1\n', 'utf8')
  await writeFile(join(appRoot, '.env.local'), 'APP_ENV=1\n', 'utf8')

  const canonicalRepoRoot = await realpath(repoRoot)
  const canonicalAppRoot = await realpath(appRoot)
  const canonicalSiblingRoot = await realpath(siblingRoot)
  const db = await PactDatabase.open({ filePath: dbPath, migrationsFolder })
  const lockPool = new GitLockPool((message) => new Error(message))

  const now = new Date().toISOString()
  const projectId = randomUUID()
  db.projectCatalogRepository.add({
    id: projectId,
    name: 'web-portal',
    directoryPath: canonicalAppRoot,
    kind: 'git',
    createdAt: now,
  })

  const manager = new SessionWorktreeManager({
    projects: db.projectCatalogRepository,
    sessions: db.sessionRepository,
    worktrees: db.sessionWorktreeRepository,
    storageRoot,
    lockPool,
  })
  const workspaceChanges = new WorkspaceChanges(
    db.workspaceChangesRepository,
    db.sessionRepository,
    db.projectCatalogRepository,
    storageRoot,
    dbPath,
    (session, project) => manager.resolveSessionWorkspaceRoot(session, project),
    lockPool,
  )
  const delivery = new WorktreeDeliveryService({
    projects: db.projectCatalogRepository,
    sessions: db.sessionRepository,
    worktrees: db.sessionWorktreeRepository,
    manager,
    lockPool,
    hasActiveWorkInRoot: (pid, root) => workspaceChanges.hasActiveOrUnsettledWorkInRoot(pid, root),
  })

  cleanups.push(async () => {
    delivery.dispose()
    await workspaceChanges.dispose()
    await manager.dispose()
    db.close()
    await rm(base, { recursive: true, force: true })
  })

  return {
    base,
    repoRoot: canonicalRepoRoot,
    appRoot: canonicalAppRoot,
    siblingRoot: canonicalSiblingRoot,
    storageRoot,
    db,
    projectId,
    manager,
    workspaceChanges,
    delivery,
  }
}

describe('Monorepo cone sparse-checkout isolated worktrees & delivery', () => {
  it('creates a zero-config cone sparse worktree, records subdir checkpoints, commits without dropping skipped siblings, squash-merges, undoes, recreates, and removes cleanly', async () => {
    const f = await createMonorepoWorktreeFixture()

    const overview = await f.manager.listProjectWorktrees(f.projectId)
    expect(overview.ok).toBe(true)
    if (!overview.ok) return
    expect(overview.value.isGitRepo).toBe(true)
    expect(overview.value.currentBranch).toBe('main')

    const sessionId = randomUUID()
    f.db.sessionRepository.create(
      {
        id: sessionId,
        projectId: f.projectId,
        title: 'Sparse Feature',
        createdAt: new Date().toISOString(),
      },
      defaultSettings,
    )

    const bound = await f.manager.bindSessionWorktree({
      sessionId,
      target: { mode: 'new', baseRef: 'main', branchName: 'feat/sparse-web' },
    })
    expect(bound.ok).toBe(true)
    if (!bound.ok) return

    const wt = bound.value.change.session.worktree!
    const wtTopLevel = resolve(wt.canonicalPath, '..', '..', '..')

    // Effective cwd is the subdirectory inside the sparse worktree.
    const resolved = f.manager.resolveSessionWorkspaceRoot(
      { id: sessionId, projectId: f.projectId },
      { id: f.projectId, directoryPath: f.appRoot },
    )
    expect(resolved.effectiveCwd).toBe(wt.canonicalPath)
    expect(existsSync(join(wt.canonicalPath, 'src', 'app.ts'))).toBe(true)
    expect(existsSync(join(wtTopLevel, 'README.md'))).toBe(true)
    // Sibling app is NOT materialized in the cone sparse worktree, while Main keeps it untouched!
    expect(existsSync(join(wtTopLevel, 'acme-frontend', 'apps', 'admin-portal', 'src', 'admin.ts'))).toBe(
      false,
    )
    expect(existsSync(join(f.siblingRoot, 'src', 'admin.ts'))).toBe(true)
    // Both app-level and root-level gitignored .env.local were copied cleanly.
    expect(await readFile(join(wt.canonicalPath, '.env.local'), 'utf8')).toBe('APP_ENV=1\n')
    expect(await readFile(join(wtTopLevel, '.env.local'), 'utf8')).toBe('ROOT_ENV=1\n')

    // Run WorkspaceChanges inside the sparse worktree subdir.
    const run = f.db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Update app version in sparse worktree',
      expectedCommentsRevision: 0,
      commentIds: [],
      agentId: 'codex',
      settingsRevision: 1,
      model: null,
      effort: null,
    }).run
    expect(await f.workspaceChanges.start(run, new AbortController().signal)).toBeUndefined()
    await writeFile(join(wt.canonicalPath, 'src', 'app.ts'), 'export const version = 2\n', 'utf8')
    await writeFile(
      join(wt.canonicalPath, 'src', 'extra.ts'),
      'export const extra = true\n',
      'utf8',
    )
    f.db.conversationRepository.applyEvent(sessionId, run.id, {
      agentId: 'codex',
      type: 'turn.completed',
      turnId: 'wt-t1',
      outcome: 'completed',
    })
    const summary = await f.workspaceChanges.finish(run.id)
    expect(summary?.state).toBe('ready')
    expect(summary?.fileCount).toBe(2)

    // Delivery inspect -> commit in sparse worktree -> index remains 100% clean (SKIP_WORKTREE preserved!).
    const preCommit = await f.delivery.inspectDelivery({ sessionId })
    expect(preCommit.ok).toBe(true)
    if (!preCommit.ok) return
    expect(preCommit.value.canCommit).toBe(true)
    expect(preCommit.value.dirtyFileCount).toBe(2)

    const committed = await f.delivery.commitWorktree({
      sessionId,
      expectedWorktreeId: wt.id,
      message: 'feat(web-portal): bump version in sparse worktree',
    })
    expect(committed.ok).toBe(true)
    if (!committed.ok) return
    expect(committed.value.status.dirtyFileCount).toBe(0)
    expect(committed.value.status.canSquashMerge).toBe(true)

    // Critical invariant: commit tree STILL contains non-checked-out sibling `admin-portal/src/admin.ts`!
    const committedFiles = git(wtTopLevel, ['ls-tree', '-r', '--name-only', 'HEAD']).split('\n')
    expect(committedFiles).toContain('acme-frontend/apps/admin-portal/src/admin.ts')
    expect(committedFiles).toContain('acme-frontend/apps/web-portal/src/extra.ts')
    expect(git(wtTopLevel, ['status', '--porcelain'])).toBe('')

    // Squash merge into Main updates `web-portal` while preserving `admin-portal` and Main `.env.local`.
    const merged = await f.delivery.squashMergeWorktree({
      sessionId,
      expectedWorktreeId: wt.id,
      message: 'feat(web-portal): squash sparse worktree',
    })
    expect(merged.ok).toBe(true)
    if (!merged.ok) return
    expect(merged.value.status.canUndoMerge).toBe(true)
    expect(await readFile(join(f.appRoot, 'src', 'app.ts'), 'utf8')).toBe(
      'export const version = 2\n',
    )
    expect(await readFile(join(f.appRoot, 'src', 'extra.ts'), 'utf8')).toBe(
      'export const extra = true\n',
    )
    expect(await readFile(join(f.siblingRoot, 'src', 'admin.ts'), 'utf8')).toBe(
      'export const admin = 1\n',
    )
    expect(await readFile(join(f.repoRoot, '.env.local'), 'utf8')).toBe('ROOT_ENV=1\n')

    // Undo merge reverts Main back cleanly without harming `admin-portal`.
    const undone = await f.delivery.undoWorktreeMerge({
      sessionId,
      expectedWorktreeId: wt.id,
    })
    expect(undone.ok).toBe(true)
    expect(await readFile(join(f.appRoot, 'src', 'app.ts'), 'utf8')).toBe(
      'export const version = 1\n',
    )
    expect(existsSync(join(f.appRoot, 'src', 'extra.ts'))).toBe(false)
    expect(await readFile(join(f.siblingRoot, 'src', 'admin.ts'), 'utf8')).toBe(
      'export const admin = 1\n',
    )

    // Recreate missing sparse worktree restores cone sparse checkout + .env.local.
    await rm(wtTopLevel, { recursive: true, force: true })
    await expect(f.manager.assertSessionWorkspacePresent(sessionId)).rejects.toThrow(
      /missing on disk/i,
    )
    const recreated = await f.manager.recreateMissingWorktree({ sessionId })
    expect(recreated.ok).toBe(true)
    expect(existsSync(join(wt.canonicalPath, 'src', 'extra.ts'))).toBe(true)
    expect(existsSync(join(wtTopLevel, 'acme-frontend', 'apps', 'admin-portal', 'src', 'admin.ts'))).toBe(
      false,
    )
    expect(await readFile(join(wt.canonicalPath, '.env.local'), 'utf8')).toBe('APP_ENV=1\n')

    // Archive + remove cleans the ENTIRE worktree top-level directory (not leaving orphan parent dirs).
    f.db.sessionRepository.archive(sessionId)
    await f.manager.removeWorktreeForArchive(wt.id)
    expect(existsSync(wtTopLevel)).toBe(false)
    expect(existsSync(dirname(wtTopLevel))).toBe(true)
  }, 20_000)

  it('materializes an empty subdirectory cwd when creating a sparse worktree for a brand-new untracked subdirectory', async () => {
    const f = await createMonorepoWorktreeFixture()
    const freshSubdir = join(f.repoRoot, 'acme-frontend', 'apps', 'brand-new')
    await mkdir(freshSubdir, { recursive: true })
    const canonicalFresh = await realpath(freshSubdir)

    const freshProjectId = randomUUID()
    const sessionId = randomUUID()
    const now = new Date().toISOString()
    f.db.projectCatalogRepository.add({
      id: freshProjectId,
      name: 'brand-new',
      directoryPath: canonicalFresh,
      kind: 'git',
      createdAt: now,
    })
    f.db.sessionRepository.create(
      { id: sessionId, projectId: freshProjectId, title: 'Fresh Sparse', createdAt: now },
      defaultSettings,
    )

    const bound = await f.manager.bindSessionWorktree({
      sessionId,
      target: { mode: 'new', baseRef: 'main', branchName: 'feat/fresh-subdir' },
    })
    expect(bound.ok).toBe(true)
    if (!bound.ok) return
    expect(existsSync(bound.value.change.session.worktree!.canonicalPath)).toBe(true)
  })

  it('enforces symlink-safe prefix creation, remoteRestricted repoPrefix boundary, and out-of-cone sparse commit guard', async () => {
    const f = await createMonorepoWorktreeFixture()
    const now = new Date().toISOString()

    // Trigger 1: Branch with a tracked symlink on an ancestor prefix segment MUST NOT follow it during mkdir.
    const outsideEscape = join(f.base, 'outside-escape')
    await mkdir(outsideEscape, { recursive: true })
    git(f.repoRoot, ['checkout', '-b', 'hostile-symlink', '--quiet'])
    await rm(join(f.repoRoot, 'acme-frontend'), { recursive: true, force: true })
    await symlink(outsideEscape, join(f.repoRoot, 'acme-frontend'))
    git(f.repoRoot, ['add', '-A'])
    git(f.repoRoot, ['commit', '-m', 'replace acme-frontend with symlink', '--quiet'])
    git(f.repoRoot, ['checkout', 'main', '--quiet'])

    const sHostile = randomUUID()
    f.db.sessionRepository.create(
      { id: sHostile, projectId: f.projectId, title: 'Hostile Symlink', createdAt: now },
      defaultSettings,
    )
    const hostileResult = await f.manager.bindSessionWorktree({
      sessionId: sHostile,
      target: { mode: 'new', baseRef: 'hostile-symlink', branchName: 'feat/hostile' },
    })
    expect(hostileResult).toMatchObject({ ok: false, error: { code: 'VALIDATION' } })
    expect(existsSync(join(outsideEscape, 'apps'))).toBe(false)

    // Create normal sparse worktree for Triggers 2 & 3.
    const sessionId = randomUUID()
    f.db.sessionRepository.create(
      { id: sessionId, projectId: f.projectId, title: 'Guards Test', createdAt: now },
      defaultSettings,
    )
    const bound = await f.manager.bindSessionWorktree({
      sessionId,
      target: { mode: 'new', baseRef: 'main', branchName: 'feat/guards' },
    })
    expect(bound.ok).toBe(true)
    if (!bound.ok) return
    const wt = bound.value.change.session.worktree!
    const wtTopLevel = resolve(wt.canonicalPath, '..', '..', '..')

    // Trigger 3: Out-of-cone untracked file surfaces clear canCommit=false + CONFLICT (never INTERNAL).
    const outOfConeDir = join(wtTopLevel, 'acme-frontend', 'libs', 'shared')
    await mkdir(outOfConeDir, { recursive: true })
    const outOfConeFile = join(outOfConeDir, 'foo.ts')
    await writeFile(outOfConeFile, 'export const foo = 1\n', 'utf8')
    const inspectedOut = await f.delivery.inspectDelivery({ sessionId })
    expect(inspectedOut).toMatchObject({
      ok: true,
      value: {
        canCommit: false,
        commitBlockReason: expect.stringMatching(/sparse-checkout/i),
      },
    })
    const commitOut = await f.delivery.commitWorktree({
      sessionId,
      expectedWorktreeId: wt.id,
      message: 'should fail cleanly',
    })
    expect(commitOut).toMatchObject({ ok: false, error: { code: 'CONFLICT' } })
    await rm(join(wtTopLevel, 'acme-frontend', 'libs'), { recursive: true, force: true })

    // Trigger 2: remoteRestricted blocks modifying repo-root README.md outside registered repoPrefix.
    await writeFile(join(wtTopLevel, 'README.md'), '# Edited outside subdir\n', 'utf8')
    const remoteCommit = await f.delivery.commitWorktree(
      { sessionId, expectedWorktreeId: wt.id, message: 'remote outside commit' },
      { remoteRestricted: true },
    )
    expect(remoteCommit).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })

    // Local commit succeeds, then remoteRestricted squash merge is STILL blocked by repoPrefix guard.
    const localCommit = await f.delivery.commitWorktree({
      sessionId,
      expectedWorktreeId: wt.id,
      message: 'local root readme edit',
    })
    expect(localCommit.ok).toBe(true)
    const remoteMerge = await f.delivery.squashMergeWorktree(
      { sessionId, expectedWorktreeId: wt.id, message: 'remote outside merge' },
      { remoteRestricted: true },
    )
    expect(remoteMerge).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })

    // Local squash merge succeeds, then remoteRestricted undo merge is STILL blocked by repoPrefix guard.
    const localMerge = await f.delivery.squashMergeWorktree({
      sessionId,
      expectedWorktreeId: wt.id,
      message: 'local squash root edit',
    })
    expect(localMerge.ok).toBe(true)
    const remoteUndo = await f.delivery.undoWorktreeMerge(
      { sessionId, expectedWorktreeId: wt.id },
      { remoteRestricted: true },
    )
    expect(remoteUndo).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })
  }, 30_000)

  it('preserves live checkout files and lock when only subdir is missing or symlinked, preserves Project dir inode on last-file deletion, and shares .env* budget across subdir + root', async () => {
    const f = await createMonorepoWorktreeFixture()
    const now = new Date().toISOString()

    // Finding 9: 3 x 900 KiB in subdir (2.7 MiB) + 3 x 900 KiB in repo root (2.7 MiB) = 5.4 MiB > 4 MiB cap.
    const chunk900k = 'A'.repeat(900 * 1024)
    await writeFile(join(f.appRoot, '.env.a.local'), chunk900k, 'utf8')
    await writeFile(join(f.appRoot, '.env.b.local'), chunk900k, 'utf8')
    await writeFile(join(f.appRoot, '.env.c.local'), chunk900k, 'utf8')
    await writeFile(join(f.repoRoot, '.env.r1.local'), chunk900k, 'utf8')
    await writeFile(join(f.repoRoot, '.env.r2.local'), chunk900k, 'utf8')
    await writeFile(join(f.repoRoot, '.env.r3.local'), chunk900k, 'utf8')

    const s1 = randomUUID()
    f.db.sessionRepository.create(
      { id: s1, projectId: f.projectId, title: 'Astra Hardening', createdAt: now },
      defaultSettings,
    )
    const bound = await f.manager.bindSessionWorktree({
      sessionId: s1,
      target: { mode: 'new', baseRef: 'main', branchName: 'feat/astra-hardening' },
    })
    expect(bound.ok).toBe(true)
    if (!bound.ok) return
    const wt = bound.value.change.session.worktree!
    const wtTopLevel = resolve(wt.canonicalPath, '..', '..', '..')

    // Subdir-first shared 4 MiB budget: all 3 subdir 900 KiB files + at most 1 root 900 KiB file fit (3.6 MiB <= 4 MiB).
    expect(existsSync(join(wt.canonicalPath, '.env.a.local'))).toBe(true)
    expect(existsSync(join(wt.canonicalPath, '.env.b.local'))).toBe(true)
    expect(existsSync(join(wt.canonicalPath, '.env.c.local'))).toBe(true)
    const copiedRootLarge = ['.env.r1.local', '.env.r2.local', '.env.r3.local'].filter((name) =>
      existsSync(join(wtTopLevel, name)),
    )
    expect(copiedRootLarge).toHaveLength(1)
    expect(bound.value.copiedEnvFiles).toEqual([
      '.env.a.local',
      '.env.b.local',
      '.env.c.local',
      '.env.local',
      '.env.local',
      '.env.r1.local',
    ])

    // Finding 3: Deleting the last tracked file in web-portal via squash merge MUST preserve f.appRoot's (dev, ino)!
    const appStatBefore = await lstat(f.appRoot)
    await rm(join(wt.canonicalPath, 'src', 'app.ts'))
    const committedDel = await f.delivery.commitWorktree({
      sessionId: s1,
      expectedWorktreeId: wt.id,
      message: 'delete last app file',
    })
    expect(committedDel.ok).toBe(true)
    const mergedDel = await f.delivery.squashMergeWorktree({
      sessionId: s1,
      expectedWorktreeId: wt.id,
      message: 'squash delete last app file',
    })
    expect(mergedDel.ok).toBe(true)
    const appStatAfter = await lstat(f.appRoot)
    expect(appStatAfter.isDirectory()).toBe(true)
    expect(appStatAfter.dev).toBe(appStatBefore.dev)
    expect(appStatAfter.ino).toBe(appStatBefore.ino)

    // Undo merge still succeeds cleanly because f.appRoot anchor remained intact!
    const undoneDel = await f.delivery.undoWorktreeMerge({
      sessionId: s1,
      expectedWorktreeId: wt.id,
    })
    expect(undoneDel.ok).toBe(true)
    expect(existsSync(join(f.appRoot, 'src', 'app.ts'))).toBe(true)

    // Finding 1: Deleting ONLY the registered subdir inside a live worktree MUST preserve top-level
    // dirty files, ignored files, and worktree lock on recreateMissingWorktree and block native Runs.
    await writeFile(join(wtTopLevel, 'top-dirty.txt'), 'keep me!\n', 'utf8')
    await rm(wt.canonicalPath, { recursive: true, force: true })
    await expect(f.manager.assertSessionWorkspacePresent(s1)).rejects.toThrow(/still exists/i)
    const recreateOnMissingSubdir = await f.manager.recreateMissingWorktree({ sessionId: s1 })
    expect(recreateOnMissingSubdir).toMatchObject({ ok: false, error: { code: 'CONFLICT' } })
    expect(await readFile(join(wtTopLevel, 'top-dirty.txt'), 'utf8')).toBe('keep me!\n')
    expect(existsSync(join(wtTopLevel, '.git'))).toBe(true)

    // Finding 1 (redirected subdir symlink): native Run MUST be rejected with PERMISSION_DENIED.
    const decoyTarget = join(f.base, 'decoy-dir')
    await mkdir(decoyTarget, { recursive: true })
    await symlink(decoyTarget, wt.canonicalPath)
    await expect(f.manager.assertSessionWorkspacePresent(s1)).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    })
    const recreateOnSymlink = await f.manager.recreateMissingWorktree({ sessionId: s1 })
    expect(recreateOnSymlink).toMatchObject({ ok: false, error: { code: 'CONFLICT' } })
    expect(await readFile(join(wtTopLevel, 'top-dirty.txt'), 'utf8')).toBe('keep me!\n')

    // Restore valid subdir & verify Finding 2 (validatePublishedTree stops ref advance before commit-tree).
    await rm(wt.canonicalPath)
    await mkdir(wt.canonicalPath, { recursive: true })
    const headBefore = git(wtTopLevel, ['rev-parse', 'HEAD'])
    const wtGitDir = git(wtTopLevel, ['rev-parse', '--absolute-git-dir'])
    const gitCommonDir = git(wtTopLevel, ['rev-parse', '--git-common-dir'])
    await expect(
      publishIsolatedWorktreeCommit({
        worktreeRoot: wtTopLevel,
        worktreeGitDir: wtGitDir,
        gitCommonDir: resolve(wtTopLevel, gitCommonDir),
        branchName: 'feat/astra-hardening',
        headOid: headBefore,
        message: 'should be blocked by tree validator',
        author: { name: 'Test User', email: 'test@example.com' },
        wtDriverDisableArgs: [],
        signal: new AbortController().signal,
        validatePublishedTree: async () => {
          throw new Error('Blocked out-of-prefix path in published tree')
        },
        withSharedGitCommonDirLock: async (_dir, task) => task(),
      }),
    ).rejects.toThrow(/Blocked out-of-prefix path/i)
    expect(git(wtTopLevel, ['rev-parse', 'HEAD'])).toBe(headBefore)

    // Finding 5: Redirecting the registered Project directory on disk via symlink fails closed in
    // resolveDeliveryCheckoutIdentity BEFORE acquiring locks, registering busy scopes, or touching pendingDelivery.
    const movedAppRoot = `${f.appRoot}-moved`
    await rename(f.appRoot, movedAppRoot)
    await symlink(movedAppRoot, f.appRoot)
    try {
      const redirectedMerge = await f.delivery.squashMergeWorktree({
        sessionId: s1,
        expectedWorktreeId: wt.id,
        message: 'must fail on redirected project root',
      })
      expect(redirectedMerge).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })
      expect(f.db.sessionWorktreeRepository.findById(wt.id)?.pendingDelivery).toBeNull()
    } finally {
      await rm(f.appRoot)
      await rename(movedAppRoot, f.appRoot)
    }

    // R2-6: handleReportedMissingWorktree (used by Terminal ENOENT) MUST NOT persist 'missing' when
    // only the registered subdirectory is absent while topLevel still exists!
    await rm(wt.canonicalPath, { recursive: true, force: true })
    expect(await f.manager.handleReportedMissingWorktree(wt.id)).toBe(false)
    expect(f.db.sessionWorktreeRepository.findById(wt.id)?.status).toBe('active')

    // R2-1: Startup reconciliation on a 'creating' record with an unowned non-git directory at
    // worktreeTopLevel MUST preserve the unrecognized directory rather than blindly rm -rf'ing it.
    await rm(join(wtTopLevel, '.git'))
    await writeFile(join(wtTopLevel, 'unowned-sentinel.txt'), 'do not wipe\n', 'utf8')
    f.db.sessionWorktreeRepository.updateStatus(wt.id, 'creating')
    await f.manager.initialize()
    expect(await readFile(join(wtTopLevel, 'unowned-sentinel.txt'), 'utf8')).toBe('do not wipe\n')
    expect(f.db.sessionWorktreeRepository.findById(wt.id)?.status).toBe('creating')
  }, 30_000)

  it('persists exact flat-v2 checkoutTopLevel even when monorepo repoPrefix contains a w<8hex> segment', async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'pact-monorepo-w8hex-')))
    const repoRoot = join(base, 'repo')
    const appRoot = join(repoRoot, 'packages', 'w12345678', 'web-app')
    const storageRoot = join(base, 'storage')
    const shortRoot = join(base, 'pact-wt-p')
    const dbPath = join(base, 'pact.sqlite')

    await mkdir(join(appRoot, 'src'), { recursive: true })
    await mkdir(storageRoot, { recursive: true })
    git(repoRoot, ['init', '-b', 'main', '--quiet'])
    git(repoRoot, ['config', '--local', 'user.name', 'Test User'])
    git(repoRoot, ['config', '--local', 'user.email', 'test@example.com'])
    await writeFile(join(appRoot, 'src', 'index.ts'), 'export const ok = 1\n', 'utf8')
    git(repoRoot, ['add', '.'])
    git(repoRoot, ['commit', '-m', 'init', '--quiet'])

    const canonicalAppRoot = await realpath(appRoot)
    const db = await PactDatabase.open({ filePath: dbPath, migrationsFolder })
    const lockPool = new GitLockPool((message) => new Error(message))
    const projectId = randomUUID()
    const now = new Date().toISOString()
    db.projectCatalogRepository.add({
      id: projectId,
      name: 'web-app',
      directoryPath: canonicalAppRoot,
      kind: 'git',
      createdAt: now,
    })
    const manager = new SessionWorktreeManager({
      projects: db.projectCatalogRepository,
      sessions: db.sessionRepository,
      worktrees: db.sessionWorktreeRepository,
      storageRoot,
      worktreesRootCandidates: [shortRoot],
      lockPool,
    })
    cleanups.push(async () => {
      await manager.dispose()
      db.close()
      await rm(base, { recursive: true, force: true })
    })

    await manager.initialize()
    const sessionId = randomUUID()
    db.sessionRepository.create(
      { id: sessionId, projectId, title: 'w8hex subdir', createdAt: now },
      defaultSettings,
    )
    const bound = await manager.bindSessionWorktree({
      sessionId,
      target: { mode: 'new', baseRef: 'main', branchName: 'feat/w8hex-subdir' },
    })
    expect(bound.ok).toBe(true)
    if (!bound.ok) return

    const wt = bound.value.change.session.worktree!
    const record = db.sessionWorktreeRepository.findById(wt.id)
    const canonicalShortRoot = await realpath(shortRoot)
    expect(record?.layoutVersion).toBe('flat-v2')
    expect(record?.managedRoot).toBe(canonicalShortRoot)
    // checkoutTopLevel MUST be `<shortRoot>/w<8hex>`, NOT `<shortRoot>/w<8hex>/packages/w12345678`
    expect(record?.checkoutTopLevel).toBe(resolve(wt.canonicalPath, '..', '..', '..'))
    expect(existsSync(join(record!.checkoutTopLevel!, '.git'))).toBe(true)

    await expect(manager.assertSessionWorkspacePresent(sessionId)).resolves.toBeUndefined()
    await manager.removeWorktreeForArchive(wt.id)
    expect(existsSync(record!.checkoutTopLevel!)).toBe(false)
  })
})
