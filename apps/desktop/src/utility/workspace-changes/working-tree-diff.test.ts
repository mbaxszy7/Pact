import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { defaultBuiltInAdvisorRole, type DefaultSessionSettings } from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'

import {
  defaultResolveSessionWorkspaceRoot,
  type SessionWorkspaceRootResolver,
} from '../session-workspace/session-workspace-root'
import { NON_GIT_UNAVAILABLE_REASON, WorkspaceChanges } from './workspace-changes'

const migrationsFolder = resolve(import.meta.dirname, '../../../../../packages/persistence/drizzle')
const defaultSettings: DefaultSessionSettings = {
  lead: { agentId: 'codex', model: null, effort: null },
  roles: [defaultBuiltInAdvisorRole('claude')],
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    // oxlint-disable-next-line no-await-in-loop -- Clean up each temporary fixture sequentially.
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

async function createFixture(options: {
  kind: 'git' | 'directory'
  initialCommit?: boolean
  resolveWorkspaceRoot?: (canonicalRoot: string) => SessionWorkspaceRootResolver | undefined
}) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'pact-wt-diff-')))
  const rootDir = join(base, 'repo')
  const storageRoot = join(base, 'storage')
  const dbPath = join(base, 'pact.sqlite')
  await mkdir(rootDir, { recursive: true })
  await mkdir(storageRoot, { recursive: true })

  if (options.kind === 'git') {
    git(rootDir, ['init', '-b', 'main', '--quiet'])
    if (options.initialCommit !== false) {
      await writeFile(join(rootDir, 'keep.ts'), 'export const keep = 1\n', 'utf8')
      await writeFile(join(rootDir, 'modify.ts'), 'export const value = 1\n', 'utf8')
      await writeFile(join(rootDir, 'remove.ts'), 'export const obsolete = true\n', 'utf8')
      await writeFile(
        join(rootDir, 'rename-src.ts'),
        'export function stable() {\n  return 42\n}\n',
        'utf8',
      )
      git(rootDir, ['add', '.'])
      git(rootDir, ['commit', '--quiet', '-m', 'initial'])
    }
  } else {
    await writeFile(join(rootDir, 'plain.txt'), 'plain directory\n', 'utf8')
  }

  const canonicalRoot = await realpath(rootDir)
  const db = await PactDatabase.open({ filePath: dbPath, migrationsFolder })
  const projectId = randomUUID()
  const sessionId = randomUUID()
  const createdAt = new Date().toISOString()

  db.projectCatalogRepository.add({
    id: projectId,
    name: 'Test Project',
    directoryPath: canonicalRoot,
    kind: options.kind,
    createdAt,
  })
  db.sessionRepository.create(
    {
      id: sessionId,
      projectId,
      title: 'Test Session',
      createdAt,
    },
    defaultSettings,
  )

  const resolver =
    options.resolveWorkspaceRoot?.(canonicalRoot) ?? defaultResolveSessionWorkspaceRoot
  const workspace = new WorkspaceChanges(
    db.workspaceChangesRepository,
    db.sessionRepository,
    db.projectCatalogRepository,
    storageRoot,
    dbPath,
    resolver,
  )

  cleanups.push(async () => {
    await workspace.dispose()
    db.close()
    await rm(base, { recursive: true, force: true })
  })

  return { base, canonicalRoot, db, projectId, sessionId, workspace }
}

describe('WorkspaceChanges.readWorkingTreeDiff (HEAD -> Working tree)', () => {
  it('diffs an unborn Git repository with zero commits against Git empty tree and serves file previews', async () => {
    const f = await createFixture({ kind: 'git', initialCommit: false })
    await writeFile(join(f.canonicalRoot, 'staged.ts'), 'export const staged = true\n', 'utf8')
    await writeFile(join(f.canonicalRoot, 'untracked.ts'), 'export const untracked = 1\n', 'utf8')
    git(f.canonicalRoot, ['add', 'staged.ts'])

    const page = await f.workspace.readWorkingTreeDiff({ sessionId: f.sessionId })
    expect(page.gitSupported).toBe(true)
    expect(page.branchName).toBe('main')
    expect(page.headCommitOid).toBeNull()
    expect(page.fileCount).toBe(2)
    expect(page.files.map((file) => ({ path: file.path, kind: file.kind }))).toEqual([
      { path: 'staged.ts', kind: 'added' },
      { path: 'untracked.ts', kind: 'added' },
    ])

    const before = await f.workspace.readWorkingTreeDiffFile({
      sessionId: f.sessionId,
      path: 'untracked.ts',
      side: 'before',
    })
    const after = await f.workspace.readWorkingTreeDiffFile({
      sessionId: f.sessionId,
      path: 'untracked.ts',
      side: 'after',
    })
    expect(before).toMatchObject({ status: 'available', file: { content: '' } })
    expect(after).toMatchObject({
      status: 'available',
      file: { content: 'export const untracked = 1\n' },
    })
  })

  it('returns a clean diff and preserves HEAD identity on detached checkout', async () => {
    const f = await createFixture({ kind: 'git', initialCommit: true })

    const clean = await f.workspace.readWorkingTreeDiff({ sessionId: f.sessionId })
    expect(clean.gitSupported).toBe(true)
    expect(clean.branchName).toBe('main')
    expect(clean.headCommitOid).toMatch(/^[a-f\d]{40}$/u)
    expect(clean.fileCount).toBe(0)
    expect(clean.files).toEqual([])

    git(f.canonicalRoot, ['checkout', '--quiet', '--detach', 'HEAD'])
    const detached = await f.workspace.readWorkingTreeDiff({ sessionId: f.sessionId })
    expect(detached.branchName).toBeNull()
    expect(detached.headCommitOid).toBe(clean.headCommitOid)
  })

  it('classifies mixed working-tree changes and honors ignoreWhitespace', async () => {
    const f = await createFixture({ kind: 'git', initialCommit: true })
    // Mix staged modification, unstaged modification, untracked file, deletion, and rename.
    await writeFile(join(f.canonicalRoot, 'modify.ts'), 'export const value = 2\n', 'utf8')
    git(f.canonicalRoot, ['add', 'modify.ts'])
    await writeFile(join(f.canonicalRoot, 'modify.ts'), 'export const value = 3\n', 'utf8')
    await writeFile(join(f.canonicalRoot, 'keep.ts'), 'export const keep =   1\n', 'utf8')
    await writeFile(join(f.canonicalRoot, 'brand-new.ts'), 'export const fresh = 99\n', 'utf8')
    await unlink(join(f.canonicalRoot, 'remove.ts'))
    await unlink(join(f.canonicalRoot, 'rename-src.ts'))
    await writeFile(
      join(f.canonicalRoot, 'rename-dst.ts'),
      'export function stable() {\n  return 42\n}\n',
      'utf8',
    )

    const dirty = await f.workspace.readWorkingTreeDiff({ sessionId: f.sessionId })
    expect(dirty.fileCount).toBe(5)
    const byPath = new Map(dirty.files.map((item) => [item.path, item]))
    expect(byPath.get('brand-new.ts')?.kind).toBe('added')
    expect(byPath.get('modify.ts')?.kind).toBe('modified')
    expect(byPath.get('keep.ts')?.kind).toBe('modified')
    expect(byPath.get('remove.ts')?.kind).toBe('deleted')
    expect(byPath.get('rename-dst.ts')?.kind).toBe('renamed')
    expect(byPath.get('rename-dst.ts')?.previousPath).toBe('rename-src.ts')

    // ignoreWhitespace hides whitespace-only change in keep.ts.
    const ignoreWs = await f.workspace.readWorkingTreeDiff({
      sessionId: f.sessionId,
      ignoreWhitespace: true,
    })
    expect(ignoreWs.files.map((item) => item.path)).not.toContain('keep.ts')
    expect(ignoreWs.fileCount).toBe(4)
  })

  it('previews working-tree bytes after staged edits and deleted files', async () => {
    const f = await createFixture({ kind: 'git', initialCommit: true })
    await writeFile(join(f.canonicalRoot, 'modify.ts'), 'export const value = 2\n', 'utf8')
    git(f.canonicalRoot, ['add', 'modify.ts'])
    await writeFile(join(f.canonicalRoot, 'modify.ts'), 'export const value = 3\n', 'utf8')
    await unlink(join(f.canonicalRoot, 'remove.ts'))

    const modBefore = await f.workspace.readWorkingTreeDiffFile({
      sessionId: f.sessionId,
      path: 'modify.ts',
      side: 'before',
    })
    const modAfter = await f.workspace.readWorkingTreeDiffFile({
      sessionId: f.sessionId,
      path: 'modify.ts',
      side: 'after',
    })
    expect(modBefore).toMatchObject({
      status: 'available',
      file: { content: 'export const value = 1\n' },
    })
    expect(modAfter).toMatchObject({
      status: 'available',
      file: { content: 'export const value = 3\n' },
    })

    const delAfter = await f.workspace.readWorkingTreeDiffFile({
      sessionId: f.sessionId,
      path: 'remove.ts',
      side: 'after',
    })
    expect(delAfter).toMatchObject({ status: 'available', file: { content: '' } })
  })

  it('isolates linked Git worktree changes from main repository directory', async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'pact-wt-diff-iso-')))
    const mainRoot = join(base, 'repo')
    const wtRoot = join(base, 'wt-isolated')
    const storageRoot = join(base, 'storage')
    const dbPath = join(base, 'pact.sqlite')
    await mkdir(mainRoot, { recursive: true })
    await mkdir(storageRoot, { recursive: true })

    git(mainRoot, ['init', '-b', 'main', '--quiet'])
    await writeFile(join(mainRoot, 'shared.ts'), 'export const shared = 0\n', 'utf8')
    git(mainRoot, ['add', '.'])
    git(mainRoot, ['commit', '--quiet', '-m', 'initial'])
    git(mainRoot, ['worktree', 'add', '-q', '-b', 'feat/isolated', wtRoot])

    const canonicalMain = await realpath(mainRoot)
    const canonicalWt = await realpath(wtRoot)

    const db = await PactDatabase.open({ filePath: dbPath, migrationsFolder })
    const projectId = randomUUID()
    const mainSessionId = randomUUID()
    const wtSessionId = randomUUID()
    const createdAt = new Date().toISOString()

    db.projectCatalogRepository.add({
      id: projectId,
      name: 'Worktree Project',
      directoryPath: canonicalMain,
      kind: 'git',
      createdAt,
    })
    db.sessionRepository.create(
      { id: mainSessionId, projectId, title: 'Main', createdAt },
      defaultSettings,
    )
    db.sessionRepository.create(
      { id: wtSessionId, projectId, title: 'WT', createdAt },
      defaultSettings,
    )

    const workspace = new WorkspaceChanges(
      db.workspaceChangesRepository,
      db.sessionRepository,
      db.projectCatalogRepository,
      storageRoot,
      dbPath,
      (session, project) =>
        session.id === wtSessionId
          ? {
              projectId: project.id,
              projectRoot: project.directoryPath,
              effectiveCwd: canonicalWt,
              worktreeId: 'wt-isolated',
              worktreeBranch: 'feat/isolated',
              isIsolatedWorktree: true,
            }
          : defaultResolveSessionWorkspaceRoot(session, project),
    )
    cleanups.push(async () => {
      await workspace.dispose()
      db.close()
      await rm(base, { recursive: true, force: true })
    })

    await writeFile(join(canonicalMain, 'main-only.ts'), 'main\n', 'utf8')
    await writeFile(join(canonicalWt, 'wt-only.ts'), 'worktree\n', 'utf8')

    const mainDiff = await workspace.readWorkingTreeDiff({ sessionId: mainSessionId })
    const wtDiff = await workspace.readWorkingTreeDiff({ sessionId: wtSessionId })

    expect(mainDiff.branchName).toBe('main')
    expect(mainDiff.files.map((item) => item.path)).toEqual(['main-only.ts'])
    expect(wtDiff.branchName).toBe('feat/isolated')
    expect(wtDiff.files.map((item) => item.path)).toEqual(['wt-only.ts'])
  })

  it('returns gitSupported:false for non-Git directories and rejects file preview reads', async () => {
    const f = await createFixture({ kind: 'directory' })
    const page = await f.workspace.readWorkingTreeDiff({ sessionId: f.sessionId })
    expect(page).toMatchObject({
      gitSupported: false,
      branchName: null,
      headCommitOid: null,
      fileCount: 0,
      files: [],
      unavailableReason: NON_GIT_UNAVAILABLE_REASON,
    })

    await expect(
      f.workspace.readWorkingTreeDiffFile({
        sessionId: f.sessionId,
        path: 'plain.txt',
        side: 'after',
      }),
    ).rejects.toThrow(NON_GIT_UNAVAILABLE_REASON)
  })

  it('truncates diffs exceeding 256 files and supports keyset pagination via afterPath', async () => {
    const f = await createFixture({ kind: 'git', initialCommit: true })
    await mkdir(join(f.canonicalRoot, 'many'), { recursive: true })
    await Promise.all(
      Array.from({ length: 270 }, (_, idx) =>
        writeFile(
          join(f.canonicalRoot, 'many', `file-${String(idx).padStart(3, '0')}.ts`),
          'export const n = 1\n',
          'utf8',
        ),
      ),
    )

    const page1 = await f.workspace.readWorkingTreeDiff({ sessionId: f.sessionId })
    expect(page1.fileCount).toBe(256)
    expect(page1.files.length).toBe(20)
    expect(page1.nextPath).toBe(page1.files.at(-1)?.path)
    expect(page1.unavailableReason).toContain('256 files')

    const page2 = await f.workspace.readWorkingTreeDiff({
      sessionId: f.sessionId,
      afterPath: page1.nextPath!,
    })
    expect(page2.files.length).toBe(20)
    expect(page2.files[0]?.path).not.toBe(page1.files.at(-1)?.path)
  })

  it('blocks binary previews, oversized >1 MiB previews, symlinks, and path traversal', async () => {
    const f = await createFixture({ kind: 'git', initialCommit: true })
    await writeFile(join(f.canonicalRoot, 'binary.bin'), Buffer.from([0x00, 0xff, 0x01, 0x02]))
    await writeFile(join(f.canonicalRoot, 'huge.txt'), 'a'.repeat(1_100_000), 'utf8')
    try {
      await symlink('/etc/hosts', join(f.canonicalRoot, 'escape-link'))
    } catch {
      // Skip symlink assertion on environments disallowing symlink creation.
    }

    const page = await f.workspace.readWorkingTreeDiff({ sessionId: f.sessionId })
    expect(page.files.map((item) => item.path)).toContain('binary.bin')
    expect(page.files.map((item) => item.path)).toContain('huge.txt')

    const binPreview = await f.workspace.readWorkingTreeDiffFile({
      sessionId: f.sessionId,
      path: 'binary.bin',
      side: 'after',
    })
    expect(binPreview).toMatchObject({ status: 'unavailable', reason: 'unsupported_encoding' })

    const hugePreview = await f.workspace.readWorkingTreeDiffFile({
      sessionId: f.sessionId,
      path: 'huge.txt',
      side: 'after',
    })
    expect(hugePreview).toMatchObject({ status: 'unavailable', reason: 'too_large' })

    const linkStatus = page.files.some((item) => item.path === 'escape-link')
      ? (
          await f.workspace.readWorkingTreeDiffFile({
            sessionId: f.sessionId,
            path: 'escape-link',
            side: 'after',
          })
        ).status
      : 'unavailable'
    expect(linkStatus).toBe('unavailable')

    await expect(
      f.workspace.readWorkingTreeDiffFile({
        sessionId: f.sessionId,
        path: '../outside.txt',
        side: 'after',
      }),
    ).rejects.toThrow(/relative|invalid|path|escape/iu)
  })
})
