import { eq } from 'drizzle-orm'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { defaultBuiltInAdvisorRole, type DefaultSessionSettings } from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'
import { sessions } from '@pact/persistence/schema'

import { ProjectCatalog } from '../project-catalog/project-catalog'
import { verifyGitWorktreeRoot } from './git-checkpoint-store'
import { WorkspaceChanges } from './workspace-changes'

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

async function createMonorepoFixture() {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'pact-monorepo-subtree-')))
  const repoRoot = join(base, 'acme-monorepo')
  const appRoot = join(repoRoot, 'acme-frontend', 'apps', 'web-portal')
  const siblingRoot = join(repoRoot, 'acme-frontend', 'apps', 'admin-portal')
  const plainDir = join(base, 'plain-notes')
  const storageRoot = join(base, 'storage')
  const dbPath = join(base, 'pact.sqlite')

  await mkdir(join(appRoot, 'src'), { recursive: true })
  await mkdir(join(siblingRoot, 'src'), { recursive: true })
  await mkdir(plainDir, { recursive: true })
  await mkdir(storageRoot, { recursive: true })

  git(repoRoot, ['init', '-b', 'main', '--quiet'])
  await writeFile(join(repoRoot, 'README.md'), '# Monorepo\n', 'utf8')
  await writeFile(join(appRoot, 'src', 'index.ts'), 'export const v = 1\n', 'utf8')
  await writeFile(join(appRoot, 'src', 'keep.ts'), 'export const keep = true\n', 'utf8')
  await writeFile(join(siblingRoot, 'src', 'admin.ts'), 'export const admin = 1\n', 'utf8')
  await writeFile(join(plainDir, 'notes.txt'), 'not a git repo\n', 'utf8')
  git(repoRoot, ['add', '.'])
  git(repoRoot, ['commit', '-m', 'initial monorepo', '--quiet'])

  const canonicalRepoRoot = await realpath(repoRoot)
  const canonicalAppRoot = await realpath(appRoot)
  const canonicalSiblingRoot = await realpath(siblingRoot)
  const canonicalPlainDir = await realpath(plainDir)
  const db = await PactDatabase.open({ filePath: dbPath, migrationsFolder })
  const workspace = new WorkspaceChanges(
    db.workspaceChangesRepository,
    db.sessionRepository,
    db.projectCatalogRepository,
    storageRoot,
    dbPath,
  )
  const catalog = new ProjectCatalog(db.projectCatalogRepository, db.sessionRepository)

  cleanups.push(async () => {
    catalog.dispose()
    await workspace.dispose()
    db.close()
    await rm(base, { recursive: true, force: true })
  })

  return {
    base,
    repoRoot: canonicalRepoRoot,
    appRoot: canonicalAppRoot,
    siblingRoot: canonicalSiblingRoot,
    plainDir: canonicalPlainDir,
    storageRoot,
    db,
    workspace,
    catalog,
  }
}

describe('Monorepo Subtree-Scoped Git support', () => {
  it('classifies Monorepo subdirectories as git, rejects .git internals, and auto-upgrades legacy directory records', async () => {
    const f = await createMonorepoFixture()

    // Default allowSubdirectory=false stays fail-closed for callers not yet adapted for subdirs.
    await expect(verifyGitWorktreeRoot(f.appRoot, new AbortController().signal)).rejects.toThrow(
      /repository root directory rather than a subdirectory/i,
    )

    const verified = await verifyGitWorktreeRoot(f.appRoot, new AbortController().signal, {
      allowSubdirectory: true,
    })
    expect(verified.scopeRoot).toBe(f.appRoot)
    expect(verified.topLevel).toBe(f.repoRoot)
    expect(verified.repoPrefix).toBe('acme-frontend/apps/web-portal/')

    await expect(
      verifyGitWorktreeRoot(join(f.repoRoot, '.git', 'objects'), new AbortController().signal, {
        allowSubdirectory: true,
      }),
    ).rejects.toThrow(/work tree|working tree|not a Git repository/i)

    // Adding a Monorepo subdir directly classifies it as 'git' while keeping exact directoryPath.
    const added = await f.catalog.add({ directoryPath: f.appRoot })
    expect(added).toMatchObject({
      ok: true,
      value: {
        projects: [expect.objectContaining({ directoryPath: f.appRoot, kind: 'git' })],
      },
    })

    // Adding `.git/objects` classifies as 'directory' (never 'git').
    const gitInternalAdd = await f.catalog.add({
      directoryPath: join(f.repoRoot, '.git', 'objects'),
    })
    expect(gitInternalAdd.ok).toBe(true)
    const internalProj = gitInternalAdd.ok
      ? gitInternalAdd.value.projects.find((p) => p.directoryPath.endsWith('objects'))
      : undefined
    expect(internalProj?.kind).toBe('directory')

    // Legacy persisted Monorepo subdir with kind='directory' upgrades on startup calibration;
    // plain non-Git directory remains 'directory'.
    const legacySiblingId = randomUUID()
    const plainId = randomUUID()
    const now = new Date().toISOString()
    f.db.projectCatalogRepository.add({
      id: legacySiblingId,
      name: 'admin-portal',
      directoryPath: f.siblingRoot,
      kind: 'directory',
      createdAt: now,
    })
    f.db.projectCatalogRepository.add({
      id: plainId,
      name: 'plain-notes',
      directoryPath: f.plainDir,
      kind: 'directory',
      createdAt: now,
    })

    expect(f.db.projectCatalogRepository.listDirectoryProjects(64).map((p) => p.id)).toContain(
      legacySiblingId,
    )
    expect(f.db.projectCatalogRepository.listDirectoryProjects(64).map((p) => p.id)).toContain(
      plainId,
    )

    const upgradedCount = await f.catalog.reconcileProjectKinds()
    expect(upgradedCount).toBe(1)
    expect(f.db.projectCatalogRepository.find(legacySiblingId)?.kind).toBe('git')
    expect(f.db.projectCatalogRepository.find(plainId)?.kind).toBe('directory')
    expect(f.db.projectCatalogRepository.listDirectoryProjects(64).map((p) => p.id)).not.toContain(
      legacySiblingId,
    )
  })

  it('scopes Checkpoints, Per-Round Changes, Session Diff, Working-Tree Diff, Undo, and Restore strictly to the subdirectory without touching dirty sibling projects', async () => {
    const f = await createMonorepoFixture()
    const now = new Date().toISOString()
    const appProjectId = randomUUID()
    const siblingProjectId = randomUUID()
    f.db.projectCatalogRepository.add({
      id: appProjectId,
      name: 'web-portal',
      directoryPath: f.appRoot,
      kind: 'git',
      createdAt: now,
    })
    f.db.projectCatalogRepository.add({
      id: siblingProjectId,
      name: 'admin-portal',
      directoryPath: f.siblingRoot,
      kind: 'git',
      createdAt: now,
    })

    const appSessionId = randomUUID()
    const siblingSessionId = randomUUID()
    f.db.sessionRepository.create(
      { id: appSessionId, projectId: appProjectId, title: 'App Session', createdAt: now },
      defaultSettings,
    )
    f.db.sessionRepository.create(
      {
        id: siblingSessionId,
        projectId: siblingProjectId,
        title: 'Sibling Session',
        createdAt: now,
      },
      defaultSettings,
    )

    // Pre-existing dirty files in sibling project MUST NOT leak into web-portal clean fast-path diff.
    await writeFile(join(f.siblingRoot, 'src', 'admin.ts'), 'export const admin = 999\n', 'utf8')
    await writeFile(
      join(f.siblingRoot, 'src', 'sibling-untracked.ts'),
      'export const s = 1\n',
      'utf8',
    )
    const cleanFastPathDiff = await f.workspace.readWorkingTreeDiff({ sessionId: appSessionId })
    expect(cleanFastPathDiff.gitSupported).toBe(true)
    expect(cleanFastPathDiff.fileCount).toBe(0)
    expect(cleanFastPathDiff.files).toEqual([])

    // Now test fast-path round (without root .gitattributes) first.
    const fastRun = f.db.conversationRepository.beginRun({
      sessionId: appSessionId,
      clientMessageId: randomUUID(),
      content: 'Fast-path edit in web-portal',
      expectedCommentsRevision: 0,
      commentIds: [],
      agentId: 'codex',
      settingsRevision: 1,
      model: null,
      effort: null,
    }).run
    expect(await f.workspace.start(fastRun, new AbortController().signal)).toBeUndefined()
    await writeFile(join(f.appRoot, 'src', 'keep.ts'), 'export const keep = false\n', 'utf8')
    f.db.conversationRepository.applyEvent(appSessionId, fastRun.id, {
      agentId: 'codex',
      type: 'turn.completed',
      turnId: 'fast-t1',
      outcome: 'completed',
    })
    const fastSummary = await f.workspace.finish(fastRun.id)
    expect(fastSummary?.state).toBe('ready')
    expect(fastSummary?.fileCount).toBe(1)
    await f.workspace.undo(fastRun.id)
    expect(await readFile(join(f.appRoot, 'src', 'keep.ts'), 'utf8')).toBe(
      'export const keep = true\n',
    )

    // Root `.gitattributes` triggers ancestor full-raw-scan cleanly while staying isolated from sibling edits.
    await writeFile(join(f.repoRoot, '.gitattributes'), '* text=auto\n', 'utf8')

    // Run sibling subdirectory edit, then app subdirectory edit — dirty sibling files stay strictly
    // isolated from web-portal's Checkpoints, Diffs, Undo, and Restore (while truly concurrent writers
    // sharing the same physical Git checkout conservatively mark concurrent_write_overlap).
    const appSessionRow = f.db.drizzle
      .select({ commentsRevision: sessions.commentsRevision })
      .from(sessions)
      .where(eq(sessions.id, appSessionId))
      .get()
    const siblingRun = f.db.conversationRepository.beginRun({
      sessionId: siblingSessionId,
      clientMessageId: randomUUID(),
      content: 'Update sibling admin',
      expectedCommentsRevision: 0,
      commentIds: [],
      agentId: 'codex',
      settingsRevision: 1,
      model: null,
      effort: null,
    }).run
    expect(await f.workspace.start(siblingRun, new AbortController().signal)).toBeUndefined()
    await writeFile(join(f.siblingRoot, 'src', 'admin.ts'), 'export const admin = 1000\n', 'utf8')
    const siblingSummary = await f.workspace.finish(siblingRun.id)
    expect(siblingSummary?.effectsUncertain).toBe(false)

    const appRun = f.db.conversationRepository.beginRun({
      sessionId: appSessionId,
      clientMessageId: randomUUID(),
      content: 'Update app index',
      expectedCommentsRevision: appSessionRow?.commentsRevision ?? 0,
      commentIds: [],
      agentId: 'codex',
      settingsRevision: 1,
      model: null,
      effort: null,
    }).run
    expect(await f.workspace.start(appRun, new AbortController().signal)).toBeUndefined()
    await writeFile(join(f.appRoot, 'src', 'index.ts'), 'export const v = 2\n', 'utf8')
    await writeFile(join(f.appRoot, 'src', 'added.ts'), 'export const added = true\n', 'utf8')

    const appSummary = await f.workspace.finish(appRun.id)
    expect(appSummary).toBeDefined()
    expect(appSummary?.state).toBe('ready')
    expect(appSummary?.effectsUncertain).toBe(false)
    expect(appSummary?.fileCount).toBe(2)

    // Per-round changes & file preview use scopeRoot-relative paths and scopeRoot absolutePath.
    const roundPage = f.workspace.readPage({ changeSetId: appRun.id })
    expect(roundPage.files.map((item) => item.path)).toEqual(['src/added.ts', 'src/index.ts'])
    const afterPreview = await f.workspace.readFile({
      changeSetId: appRun.id,
      path: 'src/index.ts',
      side: 'after',
    })
    expect(afterPreview).toMatchObject({
      status: 'available',
      file: {
        absolutePath: join(f.appRoot, 'src', 'index.ts'),
        content: 'export const v = 2\n',
      },
    })

    // Whole-Session Diff & Uncommitted Changes (HEAD -> Working tree) only see web-portal files.
    const sessionDiff = await f.workspace.readSessionDiff({
      sessionId: appSessionId,
      target: 'latest_checkpoint',
    })
    expect(sessionDiff.files.map((item) => item.path)).toEqual(['src/added.ts', 'src/index.ts'])

    const wtDiff = await f.workspace.readWorkingTreeDiff({ sessionId: appSessionId })
    expect(wtDiff.gitSupported).toBe(true)
    expect(wtDiff.branchName).toBe('main')
    expect(wtDiff.files.map((item) => item.path)).toEqual(['src/added.ts', 'src/index.ts'])
    const wtPreview = await f.workspace.readWorkingTreeDiffFile({
      sessionId: appSessionId,
      path: 'src/index.ts',
      side: 'before',
    })
    expect(wtPreview).toMatchObject({
      status: 'available',
      file: {
        absolutePath: join(f.appRoot, 'src', 'index.ts'),
        content: 'export const v = 1\n',
      },
    })

    // Per-round Undo reverts web-portal files cleanly while leaving sibling files untouched.
    const undone = await f.workspace.undo(appRun.id)
    expect(undone.state).toBe('undone')
    expect(await readFile(join(f.appRoot, 'src', 'index.ts'), 'utf8')).toBe('export const v = 1\n')
    expect(await readFile(join(f.siblingRoot, 'src', 'admin.ts'), 'utf8')).toBe(
      'export const admin = 1000\n',
    )

    // Session Checkpoint Restore restores the turn_settled checkpoint back to v = 2 without touching sibling.
    const checkpoints = f.workspace.listCheckpoints({ sessionId: appSessionId })
    expect(checkpoints.gitSupported).toBe(true)
    const settledCp = checkpoints.checkpoints.find(
      (cp) => cp.kind === 'turn_settled' && cp.runId === appRun.id,
    )
    expect(settledCp).toBeDefined()

    const preview = await f.workspace.previewCheckpointRestore({
      sessionId: appSessionId,
      checkpointId: settledCp!.id,
    })
    expect(preview.blockers).toEqual([])
    expect(preview.files.map((item) => item.path).toSorted()).toEqual([
      'src/added.ts',
      'src/index.ts',
    ])

    const restored = await f.workspace.restoreCheckpoint({
      sessionId: appSessionId,
      checkpointId: settledCp!.id,
      expectedLiveTreeOid: preview.liveTreeOid,
    })
    expect(restored.appliedFileCount).toBe(2)
    expect(await readFile(join(f.appRoot, 'src', 'index.ts'), 'utf8')).toBe('export const v = 2\n')
    expect(await readFile(join(f.appRoot, 'src', 'added.ts'), 'utf8')).toBe(
      'export const added = true\n',
    )
    expect(await readFile(join(f.siblingRoot, 'src', 'admin.ts'), 'utf8')).toBe(
      'export const admin = 1000\n',
    )
  }, 30_000)

  it('handles a brand-new untracked subdirectory inside an existing Git repo with zero HEAD subtree', async () => {
    const f = await createMonorepoFixture()
    const freshSubdir = join(f.repoRoot, 'acme-frontend', 'apps', 'brand-new')
    await mkdir(freshSubdir, { recursive: true })
    await writeFile(join(freshSubdir, 'hello.ts'), 'export const hi = "new"\n', 'utf8')
    const canonicalFresh = await realpath(freshSubdir)

    const now = new Date().toISOString()
    const projectId = randomUUID()
    const sessionId = randomUUID()
    f.db.projectCatalogRepository.add({
      id: projectId,
      name: 'brand-new',
      directoryPath: canonicalFresh,
      kind: 'git',
      createdAt: now,
    })
    f.db.sessionRepository.create(
      { id: sessionId, projectId, title: 'Fresh Subdir', createdAt: now },
      defaultSettings,
    )

    const wtDiff = await f.workspace.readWorkingTreeDiff({ sessionId })
    expect(wtDiff.gitSupported).toBe(true)
    expect(wtDiff.files.map((item) => ({ path: item.path, kind: item.kind }))).toEqual([
      { path: 'hello.ts', kind: 'added' },
    ])

    const run = f.db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Edit hello.ts in untracked subdir',
      expectedCommentsRevision: 0,
      commentIds: [],
      agentId: 'codex',
      settingsRevision: 1,
      model: null,
      effort: null,
    }).run
    expect(await f.workspace.start(run, new AbortController().signal)).toBeUndefined()
    await writeFile(join(canonicalFresh, 'hello.ts'), 'export const hi = "updated"\n', 'utf8')
    const summary = await f.workspace.finish(run.id)
    expect(summary?.state).toBe('ready')
    expect(summary?.fileCount).toBe(1)

    await f.workspace.undo(run.id)
    expect(await readFile(join(canonicalFresh, 'hello.ts'), 'utf8')).toBe(
      'export const hi = "new"\n',
    )
  })

  it('enforces overlapping parent/child recovery_required barriers without blocking unrelated sibling subdirectories', async () => {
    const f = await createMonorepoFixture()
    const now = new Date().toISOString()
    const repoProjectId = randomUUID()
    const appProjectId = randomUUID()
    const siblingProjectId = randomUUID()
    for (const [id, name, directoryPath] of [
      [repoProjectId, 'acme-monorepo', f.repoRoot],
      [appProjectId, 'web-portal', f.appRoot],
      [siblingProjectId, 'admin-portal', f.siblingRoot],
    ] as const) {
      f.db.projectCatalogRepository.add({ id, name, directoryPath, kind: 'git', createdAt: now })
    }
    const repoSessionId = randomUUID()
    const appSessionId = randomUUID()
    f.db.sessionRepository.create(
      { id: repoSessionId, projectId: repoProjectId, title: 'Root Session', createdAt: now },
      defaultSettings,
    )
    f.db.sessionRepository.create(
      { id: appSessionId, projectId: appProjectId, title: 'Subdir Session', createdAt: now },
      defaultSettings,
    )

    // Record an undoable round at the monorepo root.
    const repoRun = f.db.conversationRepository.beginRun({
      sessionId: repoSessionId,
      clientMessageId: randomUUID(),
      content: 'Edit README at root',
      expectedCommentsRevision: 0,
      commentIds: [],
      agentId: 'codex',
      settingsRevision: 1,
      model: null,
      effort: null,
    }).run
    expect(await f.workspace.start(repoRun, new AbortController().signal)).toBeUndefined()
    await writeFile(join(f.repoRoot, 'README.md'), '# Monorepo updated\n', 'utf8')
    const settled = await f.workspace.finish(repoRun.id)
    expect(settled?.state).toBe('ready')

    // Persist an unresolved recovery_required restore op on the child subdir `f.appRoot`.
    const verifiedApp = await verifyGitWorktreeRoot(f.appRoot, new AbortController().signal, {
      allowSubdirectory: true,
    })
    const op = f.db.workspaceChangesRepository.beginRestoreOp({
      projectId: appProjectId,
      sessionId: appSessionId,
      changeSetId: null,
      kind: 'checkpoint_restore',
      root: verifiedApp.scopeRoot,
      rootDevice: verifiedApp.rootDevice,
      rootInode: verifiedApp.rootInode,
      protectiveCheckpointId: null,
      targetCheckpointId: null,
      targets: ['src/index.ts'],
    })
    f.db.workspaceChangesRepository.markRestoreOpRecoveryRequired(
      op.id,
      'Simulated interrupted subdir restore.',
    )

    // Parent root sees overlapping child recovery; unrelated sibling does NOT.
    expect(f.workspace.hasActiveOrUnsettledWorkInRoot(repoProjectId, f.repoRoot)).toBe(true)
    expect(f.workspace.hasActiveOrUnsettledWorkInRoot(siblingProjectId, f.siblingRoot)).toBe(false)

    // Undo on parent root is blocked by the child subdir's unresolved recovery barrier.
    await expect(f.workspace.undo(repoRun.id)).rejects.toThrow(/did not finish cleanly/i)
  }, 30_000)

  it('fails closed when overlapping recovery rows exceed the bounded query window while leaving sibling subdirs unblocked', async () => {
    const f = await createMonorepoFixture()
    const now = new Date().toISOString()
    const repoProjectId = randomUUID()
    const appProjectId = randomUUID()
    const siblingProjectId = randomUUID()
    for (const [id, name, directoryPath] of [
      [repoProjectId, 'acme-monorepo', f.repoRoot],
      [appProjectId, 'web-portal', f.appRoot],
      [siblingProjectId, 'admin-portal', f.siblingRoot],
    ] as const) {
      f.db.projectCatalogRepository.add({ id, name, directoryPath, kind: 'git', createdAt: now })
    }
    const appSessionId = randomUUID()
    f.db.sessionRepository.create(
      { id: appSessionId, projectId: appProjectId, title: 'Overflow Subdir', createdAt: now },
      defaultSettings,
    )
    const verifiedApp = await verifyGitWorktreeRoot(f.appRoot, new AbortController().signal, {
      allowSubdirectory: true,
    })

    // 66 distinct stale roots exceed the 64-row cap ahead of a live child recovery row.
    for (let i = 0; i < 66; i += 1) {
      const staleOp = f.db.workspaceChangesRepository.beginRestoreOp({
        projectId: appProjectId,
        sessionId: appSessionId,
        changeSetId: null,
        kind: 'checkpoint_restore',
        root: join(f.repoRoot, 'acme-frontend', 'apps', `stale-${String(i).padStart(3, '0')}`),
        rootDevice: '999999',
        rootInode: String(100_000 + i),
        protectiveCheckpointId: null,
        targetCheckpointId: null,
        targets: ['a.ts'],
      })
      f.db.workspaceChangesRepository.markRestoreOpRecoveryRequired(
        staleOp.id,
        'Stale historical recovery row.',
      )
    }
    const liveOp = f.db.workspaceChangesRepository.beginRestoreOp({
      projectId: appProjectId,
      sessionId: appSessionId,
      changeSetId: null,
      kind: 'checkpoint_restore',
      root: verifiedApp.scopeRoot,
      rootDevice: verifiedApp.rootDevice,
      rootInode: verifiedApp.rootInode,
      protectiveCheckpointId: null,
      targetCheckpointId: null,
      targets: ['src/index.ts'],
    })
    f.db.workspaceChangesRepository.markRestoreOpRecoveryRequired(
      liveOp.id,
      'Live recovery after >64 stale rows.',
    )

    expect(f.workspace.hasActiveOrUnsettledWorkInRoot(repoProjectId, f.repoRoot)).toBe(true)
    expect(f.workspace.hasActiveOrUnsettledWorkInRoot(siblingProjectId, f.siblingRoot)).toBe(false)
  }, 30_000)

  it('preserves raw CRLF bytes in subdir checkpoints when ancestor .gitattributes exists only in the Git index', async () => {
    const f = await createMonorepoFixture()
    const now = new Date().toISOString()

    // Commit a repo-root .gitattributes (* text=auto) and a CRLF file under web-portal, then delete
    // .gitattributes from disk ONLY (leaving it active in the Git index per gitattributes(5)).
    await writeFile(join(f.repoRoot, '.gitattributes'), '* text=auto\n', 'utf8')
    const crlfPath = join(f.appRoot, 'src', 'win.ts')
    await writeFile(crlfPath, 'export const a = 1\r\nexport const b = 2\r\n', 'utf8')
    git(f.repoRoot, ['add', '.gitattributes', 'acme-frontend/apps/web-portal/src/win.ts'])
    git(f.repoRoot, ['commit', '-m', 'add gitattributes and win.ts', '--quiet'])
    // Restore CRLF bytes on disk while Git's index still has .gitattributes so git status sees clean win.ts.
    await writeFile(crlfPath, 'export const a = 1\r\nexport const b = 2\r\n', 'utf8')
    await rm(join(f.repoRoot, '.gitattributes'))

    const appProjectId = randomUUID()
    const appSessionId = randomUUID()
    f.db.projectCatalogRepository.add({
      id: appProjectId,
      name: 'web-portal',
      directoryPath: f.appRoot,
      kind: 'git',
      createdAt: now,
    })
    f.db.sessionRepository.create(
      { id: appSessionId, projectId: appProjectId, title: 'CRLF Index Attrs', createdAt: now },
      defaultSettings,
    )

    const run = f.db.conversationRepository.beginRun({
      sessionId: appSessionId,
      clientMessageId: randomUUID(),
      content: 'Edit win.ts',
      expectedCommentsRevision: 0,
      commentIds: [],
      agentId: 'codex',
      settingsRevision: 1,
      model: null,
      effort: null,
    }).run
    expect(await f.workspace.start(run, new AbortController().signal)).toBeUndefined()
    await writeFile(crlfPath, 'export const a = 99\r\nexport const b = 2\r\n', 'utf8')
    const summary = await f.workspace.finish(run.id)
    expect(summary?.state).toBe('ready')
    expect(summary?.fileCount).toBe(1)

    // Undo MUST restore the exact raw CRLF bytes from the baseline snapshot (never HEAD's LF blob).
    await f.workspace.undo(run.id)
    expect(await readFile(crlfPath, 'utf8')).toBe('export const a = 1\r\nexport const b = 2\r\n')

    // And Uncommitted diff MUST recognize index-only ancestor `.gitattributes` so clean CRLF `win.ts`
    // is NOT falsely reported as modified, while a 1-line edit reports exact `+1 -1` with raw CRLF hash!
    const cleanUncommitted = await f.workspace.readWorkingTreeDiff({ sessionId: appSessionId })
    expect(cleanUncommitted.fileCount).toBe(0)
    expect(cleanUncommitted.files).toEqual([])

    const editedRaw = Buffer.from('export const a = 42\r\nexport const b = 2\r\n', 'utf8')
    await writeFile(crlfPath, editedRaw)
    const dirtyUncommitted = await f.workspace.readWorkingTreeDiff({ sessionId: appSessionId })
    expect(dirtyUncommitted.fileCount).toBe(1)
    expect(dirtyUncommitted.files[0]).toMatchObject({
      path: 'src/win.ts',
      kind: 'modified',
      additions: 1,
      deletions: 1,
      after: {
        bytes: editedRaw.length,
        hash: createHash('sha256').update(editedRaw).digest('hex'),
      },
    })
  }, 30_000)

  it('reproduces monorepo subdir with ancestor LFS + 300 clean PNGs + 12 dirty specs while isolating sibling edits and enforcing remoteRestricted rename source checks', async () => {
    const f = await createMonorepoFixture()
    const now = new Date().toISOString()

    await writeFile(
      join(f.repoRoot, '.gitattributes'),
      '*.png filter=lfs diff=lfs merge=lfs -text\n* text=auto eol=lf\n',
      'utf8',
    )
    await mkdir(join(f.appRoot, 'docs/user-guide'), { recursive: true })
    await mkdir(join(f.appRoot, '.ssh'), { recursive: true })
    const pngs = Array.from({ length: 300 }, (_, i) => ({
      rel: `docs/user-guide/img-${String(i).padStart(3, '0')}.png`,
      buf: Buffer.from([
        0x89,
        0x50,
        0x4e,
        0x47,
        0x0d,
        0x0a,
        0x1a,
        0x0a,
        0x00,
        i & 0xff,
        (i >> 8) & 0xff,
      ]),
    }))
    await Promise.all([
      ...pngs.map(({ rel, buf }) => {
        const sha = createHash('sha256').update(buf).digest('hex')
        return writeFile(
          join(f.appRoot, rel),
          `version https://git-lfs.github.com/spec/v1\noid sha256:${sha}\nsize ${buf.length}\n`,
          'utf8',
        )
      }),
      writeFile(
        join(f.appRoot, '.ssh/secret-src.ts'),
        'export function secretHelper() {\n  return "top-secret-value-12345"\n}\n',
        'utf8',
      ),
      writeFile(join(f.appRoot, '.ssh/large-secret.bin'), Buffer.alloc(1_150_000, 0x5a)),
    ])
    const noFilterArgs = [
      '-c',
      'filter.lfs.clean=',
      '-c',
      'filter.lfs.smudge=',
      '-c',
      'filter.lfs.process=',
      '-c',
      'filter.lfs.required=false',
    ]
    git(f.repoRoot, [...noFilterArgs, 'add', '.'])
    git(f.repoRoot, [
      ...noFilterArgs,
      'commit',
      '-m',
      'seed ancestor LFS + sensitive rename source',
      '--quiet',
    ])

    // Materialize all 300 binary PNGs on disk under web-portal + dirty sibling project.
    await Promise.all([
      ...pngs.map(({ rel, buf }) => writeFile(join(f.appRoot, rel), buf)),
      writeFile(join(f.siblingRoot, 'src/admin.ts'), 'export const admin = 777\n', 'utf8'),
    ])
    // Edit 2 tracked files + rename `.ssh/secret-src.ts` -> `src/public-dst.ts` + add 9 untracked specs = 12 files.
    await writeFile(join(f.appRoot, 'src/index.ts'), 'export const v = 99\n', 'utf8')
    await writeFile(join(f.appRoot, 'src/keep.ts'), 'export const keep = false\n', 'utf8')
    await rm(join(f.appRoot, '.ssh/secret-src.ts'))
    await writeFile(
      join(f.appRoot, 'src/public-dst.ts'),
      'export function secretHelper() {\n  return "top-secret-value-12345"\n}\n',
      'utf8',
    )
    await rm(join(f.appRoot, '.ssh/large-secret.bin'))
    await writeFile(join(f.appRoot, 'src/public-large.bin'), Buffer.alloc(1_150_000, 0x5a))
    await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        writeFile(join(f.appRoot, `src/mod-${i}.spec.ts`), `export const s${i} = 1\n`, 'utf8'),
      ),
    )

    const appProjectId = randomUUID()
    const appSessionId = randomUUID()
    f.db.projectCatalogRepository.add({
      id: appProjectId,
      name: 'web-portal',
      directoryPath: f.appRoot,
      kind: 'git',
      createdAt: now,
    })
    f.db.sessionRepository.create(
      { id: appSessionId, projectId: appProjectId, title: 'Subdir LFS', createdAt: now },
      defaultSettings,
    )

    const wtDiff = await f.workspace.readWorkingTreeDiff({ sessionId: appSessionId })
    expect(wtDiff.completeness).toBe('complete')
    expect(wtDiff.unavailableReason).toBeNull()
    expect(wtDiff.fileCount).toBe(12)
    expect(wtDiff.files.some((item) => item.path.startsWith('docs/'))).toBe(false)
    expect(wtDiff.files.find((item) => item.path === 'src/public-dst.ts')).toMatchObject({
      kind: 'renamed',
      previousPath: '.ssh/secret-src.ts',
    })

    // Remote restricted file preview MUST block BOTH `before` and `after` when rename source is `.ssh/...`
    // (including >1 MiB renamed files that exceed WORKSPACE_PREVIEW_BYTES on fast-path)!
    for (const dstPath of ['src/public-dst.ts', 'src/public-large.bin']) {
      for (const side of ['before', 'after'] as const) {
        // oxlint-disable-next-line no-await-in-loop
        await expect(
          f.workspace.readWorkingTreeDiffFile(
            { sessionId: appSessionId, path: dstPath, side },
            { remoteRestricted: true },
          ),
        ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
      }
    }
  }, 30_000)

  it('enforces remoteRestricted sensitive segment checks across repoPrefix in previews and Undo', async () => {
    const f = await createMonorepoFixture()
    const now = new Date().toISOString()

    // Register a subdirectory located under a sensitive `.ssh` repoPrefix segment.
    const sensitiveSubdir = join(f.repoRoot, '.ssh', 'profiles')
    await mkdir(sensitiveSubdir, { recursive: true })
    await writeFile(join(sensitiveSubdir, 'config.txt'), 'Host demo\n', 'utf8')
    git(f.repoRoot, ['add', '.ssh/profiles/config.txt'])
    git(f.repoRoot, ['commit', '-m', 'add sensitive subdir fixture', '--quiet'])
    const canonicalSensitive = await realpath(sensitiveSubdir)

    const projectId = randomUUID()
    const sessionId = randomUUID()
    f.db.projectCatalogRepository.add({
      id: projectId,
      name: 'profiles',
      directoryPath: canonicalSensitive,
      kind: 'git',
      createdAt: now,
    })
    f.db.sessionRepository.create(
      { id: sessionId, projectId, title: 'Sensitive Prefix', createdAt: now },
      defaultSettings,
    )

    const run = f.db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Edit config.txt',
      expectedCommentsRevision: 0,
      commentIds: [],
      agentId: 'codex',
      settingsRevision: 1,
      model: null,
      effort: null,
    }).run
    expect(await f.workspace.start(run, new AbortController().signal)).toBeUndefined()
    await writeFile(join(canonicalSensitive, 'config.txt'), 'Host updated\n', 'utf8')
    const settled = await f.workspace.finish(run.id)
    expect(settled?.state).toBe('ready')

    // Local preview works, while remoteRestricted rejects because full repo path starts with `.ssh/`.
    await expect(
      f.workspace.readFile(
        { changeSetId: run.id, path: 'config.txt', side: 'after' },
        { remoteRestricted: true },
      ),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    await expect(
      f.workspace.readWorkingTreeDiffFile(
        { sessionId, path: 'config.txt', side: 'after' },
        { remoteRestricted: true },
      ),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    await expect(
      f.workspace.undo(run.id, undefined, undefined, { remoteRestricted: true }),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    expect(await readFile(join(canonicalSensitive, 'config.txt'), 'utf8')).toBe('Host updated\n')
  }, 30_000)
})
