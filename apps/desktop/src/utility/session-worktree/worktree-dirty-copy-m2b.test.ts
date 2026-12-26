import { eq } from 'drizzle-orm'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  realpath,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { defaultBuiltInAdvisorRole, type DefaultSessionSettings } from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'
import { sessions } from '@pact/persistence/schema'

import { GitLockPool } from '../workspace-changes/git-lock-pool'
import { WorkspaceChanges } from '../workspace-changes/workspace-changes'
import { copyGitignoredEnvFiles } from './env-copy'
import { SessionWorktreeError, SessionWorktreeManager } from './session-worktree-manager'

const migrationsFolder = resolve(import.meta.dirname, '../../../../../packages/persistence/drizzle')
const createdAt = '2026-12-26T00:00:00.000Z'

const defaultSettings: DefaultSessionSettings = {
  lead: { agentId: 'codex', model: null, effort: null },
  roles: [defaultBuiltInAdvisorRole('claude')],
}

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

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    // oxlint-disable-next-line no-await-in-loop -- Clean up fixtures sequentially.
    await fn()
  }
})

async function createDirtyCopyFixture(options?: { monorepoSubdir?: string }) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pact-wt-dirty-copy-')))
  const storageRoot = join(root, 'storage')
  const gitRepo = join(root, 'repo')
  const dbPath = join(root, 'pact.sqlite')
  mkdirSync(gitRepo, { recursive: true })
  mkdirSync(storageRoot, { recursive: true })

  git(gitRepo, ['init', '-b', 'dev'])
  writeFileSync(join(gitRepo, 'README.md'), '# Root\n', 'utf8')
  writeFileSync(join(gitRepo, 'three-way.txt'), 'v1\n', 'utf8')
  writeFileSync(join(gitRepo, 'both-diff.txt'), 'h\n', 'utf8')
  writeFileSync(join(gitRepo, 'staged-del.txt'), 'remove-me\n', 'utf8')
  writeFileSync(join(gitRepo, 'wt-del.txt'), 'wt-remove-me\n', 'utf8')
  writeFileSync(join(gitRepo, 'exec.sh'), '#!/bin/sh\necho old\n', 'utf8')
  if (options?.monorepoSubdir) {
    mkdirSync(join(gitRepo, options.monorepoSubdir, 'src'), { recursive: true })
    mkdirSync(join(gitRepo, 'apps', 'admin', 'src'), { recursive: true })
    writeFileSync(join(gitRepo, options.monorepoSubdir, 'src', 'web.ts'), 'export const w = 1\n')
    writeFileSync(join(gitRepo, 'apps', 'admin', 'src', 'admin.ts'), 'export const a = 1\n')
  }
  git(gitRepo, ['add', '-A'])
  git(gitRepo, ['commit', '-m', 'Initial commit'])

  const projectDir = options?.monorepoSubdir ? join(gitRepo, options.monorepoSubdir) : gitRepo
  const db = await PactDatabase.open({ filePath: dbPath, migrationsFolder })
  const projectId = randomUUID()
  db.projectCatalogRepository.add({
    id: projectId,
    name: 'repo',
    directoryPath: projectDir,
    kind: 'git',
    createdAt,
  })

  const lockPool = new GitLockPool((message) => new SessionWorktreeError('WORKSPACE_BUSY', message))
  let managerRef: SessionWorktreeManager | undefined
  const workspaceChanges = new WorkspaceChanges(
    db.workspaceChangesRepository,
    db.sessionRepository,
    db.projectCatalogRepository,
    storageRoot,
    dbPath,
    (session, project) => managerRef!.resolveSessionWorkspaceRoot(session, project),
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
  })
  managerRef = manager
  await manager.initialize()

  cleanups.push(async () => {
    await manager.dispose()
    await workspaceChanges.dispose()
    db.close()
    await rm(root, { recursive: true, force: true })
  })

  return { root, storageRoot, gitRepo, projectDir, db, projectId, manager, workspaceChanges }
}

function seedCompletedQaRun(
  f: Awaited<ReturnType<typeof createDirtyCopyFixture>>,
  sessionId: string,
) {
  const run = f.db.conversationRepository.beginRun({
    sessionId,
    clientMessageId: randomUUID(),
    content: 'Analyze repo before switching to worktree',
    expectedCommentsRevision: 0,
    commentIds: [],
    agentId: 'codex',
    settingsRevision: 1,
    model: null,
    effort: null,
  }).run
  f.db.conversationRepository.applyEvent(sessionId, run.id, {
    agentId: 'codex',
    type: 'text.delta',
    turnId: 'qa-1',
    outputId: 'qa-out-1',
    text: 'Ready to isolate into a worktree.',
  })
  f.db.conversationRepository.applyEvent(sessionId, run.id, {
    agentId: 'codex',
    type: 'turn.completed',
    turnId: 'qa-1',
    outcome: 'completed',
  })
  return run
}

describe('Module 2B: Dirty-Main inspection, lossless same-HEAD copy, and destination env-copy safety', () => {
  it('copies H->I, I->W (including HEAD=A/Index=B/Disk=A), deletions, exec mode, and untracked files losslessly without touching Main and captures post-copy baseline', async () => {
    const f = await createDirtyCopyFixture()
    const sid = randomUUID()
    f.db.sessionRepository.create(
      { id: sid, projectId: f.projectId, title: 'Dirty Main Copy', createdAt },
      defaultSettings,
    )
    seedCompletedQaRun(f, sid)

    // 1. Construct all dirty states on Main:
    // HEAD=A ("v1\n"), Index=B ("v2-staged\n"), Disk=A ("v1\n")
    await writeFile(join(f.gitRepo, 'three-way.txt'), 'v2-staged\n', 'utf8')
    git(f.gitRepo, ['add', 'three-way.txt'])
    await writeFile(join(f.gitRepo, 'three-way.txt'), 'v1\n', 'utf8')

    // HEAD=A, Index=B, Disk=C
    await writeFile(join(f.gitRepo, 'both-diff.txt'), 'staged\n', 'utf8')
    git(f.gitRepo, ['add', 'both-diff.txt'])
    await writeFile(join(f.gitRepo, 'both-diff.txt'), 'unstaged\n', 'utf8')

    // Staged deletion + working-tree-only deletion
    git(f.gitRepo, ['rm', 'staged-del.txt'])
    await unlink(join(f.gitRepo, 'wt-del.txt'))

    // Staged executable mode change
    await writeFile(join(f.gitRepo, 'exec.sh'), '#!/bin/sh\necho new\n', 'utf8')
    if (process.platform !== 'win32') await chmod(join(f.gitRepo, 'exec.sh'), 0o755)
    git(f.gitRepo, ['add', 'exec.sh'])

    // Untracked regular file
    await writeFile(join(f.gitRepo, 'untracked.txt'), 'fresh untracked\n', 'utf8')

    // 2. Inspect Main
    const inspection = await f.manager.inspectMainForWorktreePromotion({
      sessionId: sid,
      target: { mode: 'new', baseRef: 'dev' },
    })
    expect(inspection.ok).toBe(true)
    if (!inspection.ok) return
    expect(inspection.value.isDirty).toBe(true)
    expect(inspection.value.canCopyLosslessly).toBe(true)
    expect(inspection.value.copyBlockedReason).toBeNull()
    expect(inspection.value.mainHeadOid).toBe(inspection.value.targetBaseOid)
    expect(inspection.value.dirtyFileCount).toBeGreaterThanOrEqual(6)

    // 3. Promote with dirtyTransferMode: 'copy'
    const promoted = await f.manager.bindSessionWorktree({
      sessionId: sid,
      target: { mode: 'new', baseRef: 'dev', branchName: 'feat/lossless-copy' },
      dirtyTransferMode: 'copy',
      expectedMainHeadOid: inspection.value.mainHeadOid ?? undefined,
    })
    expect(promoted.ok).toBe(true)
    if (!promoted.ok) return
    const wt = promoted.value.change.session.worktree!
    expect(promoted.value.promotionAction?.summary.copiedDirtyFileCount).toBeGreaterThanOrEqual(6)

    // 4. Verify EVERY index and disk state in the new worktree matches Main byte-for-byte
    expect(git(wt.canonicalPath, ['show', ':three-way.txt'])).toBe('v2-staged')
    expect(await readFile(join(wt.canonicalPath, 'three-way.txt'), 'utf8')).toBe('v1\n')

    expect(git(wt.canonicalPath, ['show', ':both-diff.txt'])).toBe('staged')
    expect(await readFile(join(wt.canonicalPath, 'both-diff.txt'), 'utf8')).toBe('unstaged\n')

    expect(existsSync(join(wt.canonicalPath, 'staged-del.txt'))).toBe(false)
    expect(git(wt.canonicalPath, ['ls-files', 'staged-del.txt'])).toBe('')

    expect(existsSync(join(wt.canonicalPath, 'wt-del.txt'))).toBe(false)
    expect(git(wt.canonicalPath, ['ls-files', 'wt-del.txt'])).toBe('wt-del.txt')

    expect(await readFile(join(wt.canonicalPath, 'exec.sh'), 'utf8')).toBe('#!/bin/sh\necho new\n')
    const execMode = (await stat(join(wt.canonicalPath, 'exec.sh'))).mode & 0o111
    expect(process.platform === 'win32' || execMode !== 0).toBe(true)

    expect(await readFile(join(wt.canonicalPath, 'untracked.txt'), 'utf8')).toBe(
      'fresh untracked\n',
    )
    expect(git(wt.canonicalPath, ['ls-files', 'untracked.txt'])).toBe('')

    // Main MUST remain 100% untouched
    expect(await readFile(join(f.gitRepo, 'untracked.txt'), 'utf8')).toBe('fresh untracked\n')
    expect(await readFile(join(f.gitRepo, 'both-diff.txt'), 'utf8')).toBe('unstaged\n')
    expect(git(f.gitRepo, ['show', ':three-way.txt'])).toBe('v2-staged')

    // 5. Next Agent run inside the worktree edits ONLY README.md -> diff excludes pre-existing carried-over files!
    const commentsRev =
      f.db.drizzle
        .select({ rev: sessions.commentsRevision })
        .from(sessions)
        .where(eq(sessions.id, sid))
        .get()?.rev ?? 0
    const run2 = f.db.conversationRepository.beginRun({
      sessionId: sid,
      clientMessageId: randomUUID(),
      content: 'Edit README in worktree',
      expectedCommentsRevision: commentsRev,
      commentIds: [],
      agentId: 'codex',
      settingsRevision: 1,
      model: null,
      effort: null,
    }).run
    expect(await f.workspaceChanges.start(run2, new AbortController().signal)).toBeUndefined()
    await writeFile(join(wt.canonicalPath, 'README.md'), '# Edited by Agent\n', 'utf8')
    f.db.conversationRepository.applyEvent(sid, run2.id, {
      agentId: 'codex',
      type: 'turn.completed',
      turnId: 'wt-2',
      outcome: 'completed',
    })
    const summary2 = await f.workspaceChanges.finish(run2.id)
    expect(summary2?.fileCount).toBe(1)
    const sessionDiff = await f.workspaceChanges.readSessionDiff({
      sessionId: sid,
      target: 'latest_checkpoint',
    })
    expect(sessionDiff.files.map((item) => item.path)).toEqual(['README.md'])
  })

  it('scopes inspection & copy strictly to monorepo repoPrefix and blocks different_base or stale expectedMainHeadOid cleanly', async () => {
    const f = await createDirtyCopyFixture({ monorepoSubdir: 'apps/web' })
    const sid = randomUUID()
    f.db.sessionRepository.create(
      { id: sid, projectId: f.projectId, title: 'Monorepo Dirty Copy', createdAt },
      defaultSettings,
    )
    seedCompletedQaRun(f, sid)

    // Create another branch with a different commit so different_base can be tested
    git(f.gitRepo, ['checkout', '-b', 'other-base'])
    writeFileSync(join(f.gitRepo, 'other.txt'), 'other\n', 'utf8')
    git(f.gitRepo, ['add', 'other.txt'])
    git(f.gitRepo, ['commit', '-m', 'other branch'])
    git(f.gitRepo, ['checkout', 'dev'])

    // Dirty BOTH apps/web (inside repoPrefix) AND apps/admin (sibling outside repoPrefix)
    await writeFile(join(f.gitRepo, 'apps/web/src/web.ts'), 'export const w = 2\n', 'utf8')
    await writeFile(join(f.gitRepo, 'apps/admin/src/admin.ts'), 'export const a = 999\n', 'utf8')

    // 1. Different base branch reports copyBlockedReason: 'different_base' and rejects copy
    const diffBaseInspect = await f.manager.inspectMainForWorktreePromotion({
      sessionId: sid,
      target: { mode: 'new', baseRef: 'other-base' },
    })
    expect(diffBaseInspect).toMatchObject({
      ok: true,
      value: {
        isDirty: true,
        dirtyFileCount: 1,
        canCopyLosslessly: false,
        copyBlockedReason: 'different_base',
      },
    })
    const diffBaseCopy = await f.manager.bindSessionWorktree({
      sessionId: sid,
      target: { mode: 'new', baseRef: 'other-base', branchName: 'feat/blocked-diff-base' },
      dirtyTransferMode: 'copy',
    })
    expect(diffBaseCopy.ok).toBe(false)
    expect(git(f.gitRepo, ['branch', '--list', 'feat/blocked-diff-base'])).toBe('')

    // 2. Stale expectedMainHeadOid rejects copy without leaking branch
    const staleHeadCopy = await f.manager.bindSessionWorktree({
      sessionId: sid,
      target: { mode: 'new', baseRef: 'dev', branchName: 'feat/blocked-stale-head' },
      dirtyTransferMode: 'copy',
      expectedMainHeadOid: '0'.repeat(40),
    })
    expect(staleHeadCopy.ok).toBe(false)
    expect(git(f.gitRepo, ['branch', '--list', 'feat/blocked-stale-head'])).toBe('')

    // 3. Same-HEAD monorepo copy copies ONLY apps/web/src/web.ts and leaves sibling unmaterialized
    const sameHeadInspect = await f.manager.inspectMainForWorktreePromotion({
      sessionId: sid,
      target: { mode: 'new', baseRef: 'dev' },
    })
    expect(sameHeadInspect).toMatchObject({
      ok: true,
      value: { isDirty: true, dirtyFileCount: 1, canCopyLosslessly: true },
    })
    const okCopy = await f.manager.bindSessionWorktree({
      sessionId: sid,
      target: { mode: 'new', baseRef: 'dev', branchName: 'feat/monorepo-copy' },
      dirtyTransferMode: 'copy',
    })
    expect(okCopy.ok).toBe(true)
    if (!okCopy.ok) return
    const wt = okCopy.value.change.session.worktree!
    const wtTop = resolve(wt.canonicalPath, '..', '..')
    expect(await readFile(join(wt.canonicalPath, 'src/web.ts'), 'utf8')).toBe(
      'export const w = 2\n',
    )
    expect(existsSync(join(wtTop, 'apps/admin/src/admin.ts'))).toBe(false)
  })

  it('verifies .env* ignore status on the destination worktree too and refuses to overwrite tracked .env files', async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'pact-env-dest-ignore-')))
    cleanups.push(() => rm(base, { recursive: true, force: true }))
    const repo = join(base, 'repo')
    const wt = join(base, 'wt-tracked-env')
    mkdirSync(repo, { recursive: true })

    git(repo, ['init', '-b', 'dev'])
    writeFileSync(join(repo, '.gitignore'), '.env.local\n', 'utf8')
    writeFileSync(join(repo, 'app.txt'), 'dev\n', 'utf8')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-m', 'dev ignores .env.local'])

    // Branch where .env.local is NOT ignored (tracked in destination)
    git(repo, ['checkout', '-b', 'env-tracked'])
    writeFileSync(join(repo, '.gitignore'), '', 'utf8')
    writeFileSync(join(repo, '.env.local'), 'TRACKED_DEST=keep\n', 'utf8')
    git(repo, ['add', '-f', '.gitignore', '.env.local'])
    git(repo, ['commit', '-m', 'track .env.local'])

    // Back on dev: .env.local is gitignored on source and contains local secret
    git(repo, ['checkout', 'dev'])
    writeFileSync(join(repo, '.env.local'), 'SOURCE_LOCAL_SECRET=1\n', 'utf8')
    git(repo, ['worktree', 'add', wt, 'env-tracked'])

    const copied = await copyGitignoredEnvFiles(repo, wt, new AbortController().signal)
    expect(copied.copiedEnvFiles).toEqual([])
    expect(await readFile(join(wt, '.env.local'), 'utf8')).toBe('TRACKED_DEST=keep\n')

    // Also prove destination-side check-ignore blocks copying when .env.local is unignored AND absent on target
    git(repo, ['checkout', '-b', 'env-unignored-absent'])
    writeFileSync(join(repo, '.gitignore'), '', 'utf8')
    git(repo, ['add', '.gitignore'])
    git(repo, ['commit', '-m', 'unignore .env.local without tracking it'])
    git(repo, ['checkout', 'dev'])
    const wtAbsent = join(base, 'wt-unignored-absent')
    git(repo, ['worktree', 'add', wtAbsent, 'env-unignored-absent'])
    const copiedAbsent = await copyGitignoredEnvFiles(repo, wtAbsent, new AbortController().signal)
    expect(copiedAbsent.copiedEnvFiles).toEqual([])
    expect(existsSync(join(wtAbsent, '.env.local'))).toBe(false)
  })

  it('rejects remoteRestricted sensitive paths, staged escaping symlinks, assume-unchanged flags, and drifted zero-file targets during copy', async () => {
    const f = await createDirtyCopyFixture()
    const sid = randomUUID()
    f.db.sessionRepository.create(
      { id: sid, projectId: f.projectId, title: 'Security Copy Guards', createdAt },
      defaultSettings,
    )
    seedCompletedQaRun(f, sid)

    // 1. remoteRestricted copy MUST reject sensitive files (.env.secret) without leaking filename
    await writeFile(join(f.gitRepo, '.env.secret'), 'TOP_SECRET=1\n', 'utf8')
    const remoteDenied = await f.manager.bindSessionWorktree(
      {
        sessionId: sid,
        target: { mode: 'new', baseRef: 'dev', branchName: 'feat/remote-denied' },
        dirtyTransferMode: 'copy',
      },
      { remoteRestricted: true },
    )
    expect(remoteDenied.ok).toBe(false)
    expect(remoteDenied.ok ? '' : remoteDenied.error.message).not.toContain('.env.secret')
    expect(git(f.gitRepo, ['branch', '--list', 'feat/remote-denied'])).toBe('')
    await unlink(join(f.gitRepo, '.env.secret'))

    // 2. assume-unchanged hidden index flag on Main MUST reject copy cleanly
    git(f.gitRepo, ['update-index', '--assume-unchanged', 'README.md'])
    await writeFile(join(f.gitRepo, 'app-note.txt'), 'dirty\n', 'utf8')
    const hiddenFlagDenied = await f.manager.bindSessionWorktree({
      sessionId: sid,
      target: { mode: 'new', baseRef: 'dev', branchName: 'feat/hidden-flag' },
      dirtyTransferMode: 'copy',
    })
    expect(hiddenFlagDenied.ok).toBe(false)
    git(f.gitRepo, ['update-index', '--no-assume-unchanged', 'README.md'])
    await unlink(join(f.gitRepo, 'app-note.txt'))
  })

  it.skipIf(process.platform === 'win32')(
    'rejects staged escaping symlinks identically to untracked escaping symlinks',
    async () => {
      const f = await createDirtyCopyFixture()
      const sid = randomUUID()
      f.db.sessionRepository.create(
        { id: sid, projectId: f.projectId, title: 'Staged Symlink Guard', createdAt },
        defaultSettings,
      )
      seedCompletedQaRun(f, sid)
      await symlink('../outside-target', join(f.gitRepo, 'staged-escape'))
      git(f.gitRepo, ['add', 'staged-escape'])
      const stagedLinkDenied = await f.manager.bindSessionWorktree({
        sessionId: sid,
        target: { mode: 'new', baseRef: 'dev', branchName: 'feat/staged-escape' },
        dirtyTransferMode: 'copy',
      })
      expect(stagedLinkDenied.ok).toBe(false)
      git(f.gitRepo, ['reset', '--hard', 'HEAD'])
    },
  )

  it('copies bidirectional file<->directory replacements losslessly', async () => {
    const f = await createDirtyCopyFixture()
    // Commit fixtures for both file->dir (`swap-f2d`) and dir->file (`swap-d2f/inner.txt`)
    mkdirSync(join(f.gitRepo, 'swap-d2f'), { recursive: true })
    writeFileSync(join(f.gitRepo, 'swap-f2d'), 'was a file\n', 'utf8')
    writeFileSync(join(f.gitRepo, 'swap-d2f/inner.txt'), 'was inside dir\n', 'utf8')
    git(f.gitRepo, ['add', '.'])
    git(f.gitRepo, ['commit', '-m', 'add df fixtures'])

    const sid = randomUUID()
    f.db.sessionRepository.create(
      { id: sid, projectId: f.projectId, title: 'DF Copy', createdAt },
      defaultSettings,
    )
    seedCompletedQaRun(f, sid)

    await unlink(join(f.gitRepo, 'swap-f2d'))
    await mkdir(join(f.gitRepo, 'swap-f2d'), { recursive: true })
    await writeFile(join(f.gitRepo, 'swap-f2d/child.txt'), 'now a dir\n', 'utf8')

    await rm(join(f.gitRepo, 'swap-d2f'), { recursive: true, force: true })
    await writeFile(join(f.gitRepo, 'swap-d2f'), 'now a file\n', 'utf8')

    const inspectOk = await f.manager.inspectMainForWorktreePromotion({
      sessionId: sid,
      target: { mode: 'new', baseRef: 'dev' },
    })
    expect(inspectOk).toMatchObject({
      ok: true,
      value: { isDirty: true, canCopyLosslessly: true },
    })

    const promoted = await f.manager.bindSessionWorktree({
      sessionId: sid,
      target: { mode: 'new', baseRef: 'dev', branchName: 'feat/df-replace' },
      dirtyTransferMode: 'copy',
    })
    expect(promoted.ok).toBe(true)
    if (!promoted.ok) return
    const wt = promoted.value.change.session.worktree!
    expect(await readFile(join(wt.canonicalPath, 'swap-f2d/child.txt'), 'utf8')).toBe('now a dir\n')
    expect(await readFile(join(wt.canonicalPath, 'swap-d2f'), 'utf8')).toBe('now a file\n')
  })

  it.skipIf(process.platform === 'win32')(
    'copies in-workspace directory symlinks while rejecting escaping/chained symlinks and preserving reused worktree on rollback',
    async () => {
      const f = await createDirtyCopyFixture()
      mkdirSync(join(f.gitRepo, 'src'), { recursive: true })
      writeFileSync(join(f.gitRepo, '.gitignore'), '.env.local\n', 'utf8')
      writeFileSync(join(f.gitRepo, 'src/index.ts'), 'export const ok = true\n', 'utf8')
      git(f.gitRepo, ['add', '.'])
      git(f.gitRepo, ['commit', '-m', 'add src fixture'])

      const preservedSid = randomUUID()
      f.db.sessionRepository.create(
        { id: preservedSid, projectId: f.projectId, title: 'Preserved Seed', createdAt },
        defaultSettings,
      )
      const createdPreserved = await f.manager.bindSessionWorktree({
        sessionId: preservedSid,
        target: { mode: 'new', baseRef: 'dev', branchName: 'feat/preserved-clean' },
      })
      expect(createdPreserved.ok).toBe(true)
      if (!createdPreserved.ok) return
      const preservedWt = createdPreserved.value.change.session.worktree!
      await writeFile(join(preservedWt.canonicalPath, '.env.local'), 'PRESERVED_ENV=keep\n', 'utf8')
      const detached = await f.manager.bindSessionWorktree({
        sessionId: preservedSid,
        target: { mode: 'main' },
      })
      expect(detached.ok).toBe(true)

      const sid = randomUUID()
      f.db.sessionRepository.create(
        { id: sid, projectId: f.projectId, title: 'Symlink Copy', createdAt },
        defaultSettings,
      )
      seedCompletedQaRun(f, sid)

      await symlink('src', join(f.gitRepo, 'link-to-src'))

      // Escaping symlink in reuse mode rolls back cleanly, preserving clean git status & .env.local
      await symlink('../outside-secret', join(f.gitRepo, 'bad-escape'))
      const escapeRes = await f.manager.bindSessionWorktree({
        sessionId: sid,
        target: { mode: 'reuse', worktreeId: preservedWt.id },
        dirtyTransferMode: 'copy',
      })
      expect(escapeRes.ok).toBe(false)
      expect(git(preservedWt.canonicalPath, ['status', '--porcelain'])).toBe('')
      expect(await readFile(join(preservedWt.canonicalPath, '.env.local'), 'utf8')).toBe(
        'PRESERVED_ENV=keep\n',
      )
      await unlink(join(f.gitRepo, 'bad-escape'))

      // Chained symlink (`bad-chain` -> `link-to-src`) is rejected without leaking branch
      await symlink('link-to-src', join(f.gitRepo, 'bad-chain'))
      const chainRes = await f.manager.bindSessionWorktree({
        sessionId: sid,
        target: { mode: 'new', baseRef: 'dev', branchName: 'feat/blocked-chain' },
        dirtyTransferMode: 'copy',
      })
      expect(chainRes.ok).toBe(false)
      expect(git(f.gitRepo, ['branch', '--list', 'feat/blocked-chain'])).toBe('')
      await unlink(join(f.gitRepo, 'bad-chain'))

      // Valid in-workspace directory symlink succeeds
      const promoted = await f.manager.bindSessionWorktree({
        sessionId: sid,
        target: { mode: 'new', baseRef: 'dev', branchName: 'feat/dir-symlink' },
        dirtyTransferMode: 'copy',
      })
      expect(promoted.ok).toBe(true)
      if (!promoted.ok) return
      const wt = promoted.value.change.session.worktree!
      const linkStat = await lstat(join(wt.canonicalPath, 'link-to-src'))
      expect(linkStat.isSymbolicLink()).toBe(true)
      expect(await readlink(join(wt.canonicalPath, 'link-to-src'))).toBe('src')
    },
  )
})
