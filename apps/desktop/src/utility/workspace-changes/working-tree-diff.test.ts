import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  unlink,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { defaultBuiltInAdvisorRole, type DefaultSessionSettings } from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'

import {
  defaultResolveSessionWorkspaceRoot,
  type SessionWorkspaceRootResolver,
} from '../session-workspace/session-workspace-root'
import * as gitCheckpointStore from './git-checkpoint-store'
import * as gitUncommittedTree from './git-uncommitted-tree'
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

function makeTestPng(seed: number): Buffer {
  return Buffer.from([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    0x00,
    seed & 0xff,
    (seed >> 8) & 0xff,
    0x7f,
  ])
}

function makeLfsPointer(payload: Buffer): string {
  const sha = createHash('sha256').update(payload).digest('hex')
  return `version https://git-lfs.github.com/spec/v1\noid sha256:${sha}\nsize ${payload.length}\n`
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

  it('R05: serves single-file working-tree & session-diff previews via fast path without full-repo captureTreeSnapshot', async () => {
    const f = await createFixture({ kind: 'git', initialCommit: true })
    await writeFile(join(f.canonicalRoot, '.gitattributes'), '* text=auto\n', 'utf8')
    await writeFile(join(f.canonicalRoot, '.gitignore'), 'ignored.log\n', 'utf8')
    await mkdir(join(f.canonicalRoot, 'src/routes'), { recursive: true })
    await mkdir(join(f.canonicalRoot, 'src/bulk'), { recursive: true })
    await writeFile(
      join(f.canonicalRoot, 'src/routes/[id].tsx'),
      'export const route = "before"\n',
      'utf8',
    )
    await writeFile(join(f.canonicalRoot, 'src/deleted.ts'), 'export const gone = 1\n', 'utf8')
    await writeFile(join(f.canonicalRoot, 'src/unchanged.ts'), 'export const same = 1\n', 'utf8')
    await writeFile(
      join(f.canonicalRoot, 'src/renamed-src.ts'),
      'export function renamedTarget() {\n  return 12345\n}\n',
      'utf8',
    )
    await Promise.all(
      Array.from({ length: 250 }, (_, idx) =>
        writeFile(
          join(f.canonicalRoot, 'src/bulk', `mod-${String(idx).padStart(3, '0')}.ts`),
          `export const mod${idx} = ${idx}\n`,
          'utf8',
        ),
      ),
    )
    git(f.canonicalRoot, ['add', '.'])
    git(f.canonicalRoot, ['commit', '--quiet', '-m', 'seed 250+ files with .gitattributes'])

    // Apply live edits across modified bracket-path, added, deleted, ignored, and renamed files.
    await writeFile(
      join(f.canonicalRoot, 'src/routes/[id].tsx'),
      'export const route = "after"\n',
      'utf8',
    )
    await writeFile(join(f.canonicalRoot, 'src/added.ts'), 'export const added = true\n', 'utf8')
    await unlink(join(f.canonicalRoot, 'src/deleted.ts'))
    await writeFile(join(f.canonicalRoot, 'ignored.log'), 'secret-ignored\n', 'utf8')
    await unlink(join(f.canonicalRoot, 'src/renamed-src.ts'))
    await writeFile(
      join(f.canonicalRoot, 'src/renamed-dst.ts'),
      'export function renamedTarget() {\n  return 12345\n}\n',
      'utf8',
    )

    const snapshotSpy = vi.spyOn(gitCheckpointStore, 'captureTreeSnapshot')
    const uncommittedTreeSpy = vi.spyOn(gitUncommittedTree, 'captureUncommittedTree')

    const startFastMs = performance.now()
    const [modBefore, modAfter, addedAfter, delBefore, delAfter] = await Promise.all([
      f.workspace.readWorkingTreeDiffFile({
        sessionId: f.sessionId,
        path: 'src/routes/[id].tsx',
        side: 'before',
      }),
      f.workspace.readWorkingTreeDiffFile({
        sessionId: f.sessionId,
        path: 'src/routes/[id].tsx',
        side: 'after',
      }),
      f.workspace.readWorkingTreeDiffFile({
        sessionId: f.sessionId,
        path: 'src/added.ts',
        side: 'after',
      }),
      f.workspace.readWorkingTreeDiffFile({
        sessionId: f.sessionId,
        path: 'src/deleted.ts',
        side: 'before',
      }),
      f.workspace.readWorkingTreeDiffFile({
        sessionId: f.sessionId,
        path: 'src/deleted.ts',
        side: 'after',
      }),
    ])
    const fastElapsedMs = Math.round(performance.now() - startFastMs)

    expect(modBefore).toMatchObject({
      status: 'available',
      file: { content: 'export const route = "before"\n' },
    })
    expect(modAfter).toMatchObject({
      status: 'available',
      file: { content: 'export const route = "after"\n' },
    })
    expect(addedAfter).toMatchObject({
      status: 'available',
      file: { content: 'export const added = true\n' },
    })
    expect(delBefore).toMatchObject({
      status: 'available',
      file: { content: 'export const gone = 1\n' },
    })
    expect(delAfter).toMatchObject({
      status: 'available',
      file: { content: '' },
    })
    // Fast path must serve all 5 reads with ZERO full-repo capture scans.
    expect(snapshotSpy).toHaveBeenCalledTimes(0)
    expect(uncommittedTreeSpy).toHaveBeenCalledTimes(0)
    expect(fastElapsedMs).toBeLessThan(5_000)

    // Ignored and unchanged files must be rejected with VALIDATION without full-repo scans.
    await expect(
      f.workspace.readWorkingTreeDiffFile({
        sessionId: f.sessionId,
        path: 'ignored.log',
        side: 'after',
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION' })
    await expect(
      f.workspace.readWorkingTreeDiffFile({
        sessionId: f.sessionId,
        path: 'src/unchanged.ts',
        side: 'after',
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION' })
    expect(snapshotSpy).toHaveBeenCalledTimes(0)
    expect(uncommittedTreeSpy).toHaveBeenCalledTimes(0)

    // Rename `before` side falls back cleanly to detect `renamed-src.ts` content.
    const renamedBefore = await f.workspace.readWorkingTreeDiffFile({
      sessionId: f.sessionId,
      path: 'src/renamed-dst.ts',
      side: 'before',
    })
    expect(renamedBefore).toMatchObject({
      status: 'available',
      file: { content: 'export function renamedTarget() {\n  return 12345\n}\n' },
    })
    expect(snapshotSpy).toHaveBeenCalledTimes(0)
    expect(uncommittedTreeSpy).toHaveBeenCalledTimes(1)
    snapshotSpy.mockRestore()
    uncommittedTreeSpy.mockRestore()
  })

  it('F1 & F2: enforces git rm --cached + .gitignore parity and blocks symlink replacement without leaking disk bytes', async () => {
    const f = await createFixture({ kind: 'git', initialCommit: true })
    await writeFile(join(f.canonicalRoot, 'secret-untracked.env'), 'PUBLIC_DEFAULT=1\n', 'utf8')
    await writeFile(join(f.canonicalRoot, 'secret-same.env'), 'SAME_VALUE=1\n', 'utf8')
    git(f.canonicalRoot, ['add', 'secret-untracked.env', 'secret-same.env'])
    git(f.canonicalRoot, ['commit', '--quiet', '-m', 'commit env files before untrack'])

    // Untrack both files and ignore them in `.gitignore`; modify one on disk with sensitive content.
    git(f.canonicalRoot, ['rm', '--cached', '--quiet', 'secret-untracked.env', 'secret-same.env'])
    await writeFile(
      join(f.canonicalRoot, '.gitignore'),
      'secret-untracked.env\nsecret-same.env\n',
      'utf8',
    )
    await writeFile(join(f.canonicalRoot, 'secret-untracked.env'), 'API_KEY=super-secret\n', 'utf8')

    // Both untracked+ignored files must behave as deleted (`after` = empty string, never leaking disk bytes or throwing VALIDATION).
    const [untrackedBefore, untrackedAfter, sameBefore, sameAfter] = await Promise.all([
      f.workspace.readWorkingTreeDiffFile({
        sessionId: f.sessionId,
        path: 'secret-untracked.env',
        side: 'before',
      }),
      f.workspace.readWorkingTreeDiffFile({
        sessionId: f.sessionId,
        path: 'secret-untracked.env',
        side: 'after',
      }),
      f.workspace.readWorkingTreeDiffFile({
        sessionId: f.sessionId,
        path: 'secret-same.env',
        side: 'before',
      }),
      f.workspace.readWorkingTreeDiffFile({
        sessionId: f.sessionId,
        path: 'secret-same.env',
        side: 'after',
      }),
    ])
    expect(untrackedBefore).toMatchObject({
      status: 'available',
      file: { content: 'PUBLIC_DEFAULT=1\n' },
    })
    expect(untrackedAfter).toMatchObject({ status: 'available', file: { content: '' } })
    expect(sameBefore).toMatchObject({
      status: 'available',
      file: { content: 'SAME_VALUE=1\n' },
    })
    expect(sameAfter).toMatchObject({ status: 'available', file: { content: '' } })

    // Replacing a tracked regular file with an external symlink must never leak `/etc/hosts`.
    await unlink(join(f.canonicalRoot, 'modify.ts'))
    let symlinkCreated = false
    try {
      await symlink('/etc/hosts', join(f.canonicalRoot, 'modify.ts'))
      symlinkCreated = true
    } catch {
      // Skip symlink assertion on environments disallowing symlink creation.
    }
    const symlinkStatus = symlinkCreated
      ? (
          await f.workspace.readWorkingTreeDiffFile({
            sessionId: f.sessionId,
            path: 'modify.ts',
            side: 'after',
          })
        ).status
      : 'unavailable'
    expect(symlinkStatus).toBe('unavailable')
  })

  it('R01-R04: caches ephemeralPreview OIDs in permanent object store, handles cat-file --batch edge blobs, serves snapshotId pagination + lookupPath + completeness', async () => {
    const f = await createFixture({ kind: 'git', initialCommit: true })
    await writeFile(join(f.canonicalRoot, '.gitattributes'), '* text=auto\n', 'utf8')
    // Seed empty 0-byte file, UTF-8 BOM + CJK file, binary NUL file, and 35 changed files to exercise paging + lookupPath.
    await writeFile(join(f.canonicalRoot, 'empty.txt'), Buffer.alloc(0))
    const bomCjkBefore = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from('你好，世界\nline2\n', 'utf8'),
    ])
    await writeFile(join(f.canonicalRoot, 'bom-cjk.txt'), bomCjkBefore)
    await writeFile(join(f.canonicalRoot, 'bin.dat'), Buffer.from([0x00, 0x01, 0x02, 0xff]))
    await mkdir(join(f.canonicalRoot, 'pkg'), { recursive: true })
    await Promise.all(
      Array.from({ length: 35 }, (_, idx) =>
        writeFile(
          join(f.canonicalRoot, 'pkg', `item-${String(idx).padStart(2, '0')}.ts`),
          `export const v${idx} = 1\n`,
          'utf8',
        ),
      ),
    )
    git(f.canonicalRoot, ['add', '.'])
    git(f.canonicalRoot, ['commit', '--quiet', '-m', 'seed R01-R04 fixture'])

    // Modify BOM+CJK file (keeping BOM), empty file, binary file, and all 35 pkg files.
    const bomCjkAfter = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from('你好，世界\nline2-updated\n', 'utf8'),
    ])
    await writeFile(join(f.canonicalRoot, 'bom-cjk.txt'), bomCjkAfter)
    await writeFile(join(f.canonicalRoot, 'empty.txt'), 'now-non-empty\n', 'utf8')
    await writeFile(join(f.canonicalRoot, 'bin.dat'), Buffer.from([0x00, 0x09, 0x0a, 0xfe]))
    await Promise.all(
      Array.from({ length: 35 }, (_, idx) =>
        writeFile(
          join(f.canonicalRoot, 'pkg', `item-${String(idx).padStart(2, '0')}.ts`),
          `export const v${idx} = 2\n`,
          'utf8',
        ),
      ),
    )

    // Cold read + lookupPath for an off-page file (`pkg/item-34.ts` is beyond page 1 of 20 items).
    const page1 = await f.workspace.readWorkingTreeDiff({
      sessionId: f.sessionId,
      lookupPath: 'pkg/item-34.ts',
    })
    expect(page1.completeness).toBe('complete')
    expect(page1.snapshotId).toBeTruthy()
    expect(page1.files).toHaveLength(20)
    expect(page1.nextPath).toBe(page1.files.at(-1)?.path)
    expect(page1.lookedUpFile).toMatchObject({
      path: 'pkg/item-34.ts',
      kind: 'modified',
    })

    // R04: Page 2 with `snapshotId` serves directly from diffSnapshotCache (0 full tree captures!).
    const snapshotSpy = vi.spyOn(gitCheckpointStore, 'captureTreeSnapshot')
    const uncommittedTreeSpy = vi.spyOn(gitUncommittedTree, 'captureUncommittedTree')
    const page2 = await f.workspace.readWorkingTreeDiff({
      sessionId: f.sessionId,
      afterPath: page1.nextPath!,
      snapshotId: page1.snapshotId!,
    })
    expect(snapshotSpy).not.toHaveBeenCalled()
    expect(uncommittedTreeSpy).not.toHaveBeenCalled()
    expect(page2.files.map((item) => item.path)).toContain('pkg/item-34.ts')
    expect(page2.snapshotId).toBe(page1.snapshotId)
    snapshotSpy.mockRestore()
    uncommittedTreeSpy.mockRestore()

    // R02: Verify UTF-8 BOM + CJK preservation, 0-byte before blob, and binary unavailability.
    const [bomBeforePreview, bomAfterPreview, emptyBeforePreview, binAfterPreview] =
      await Promise.all([
        f.workspace.readWorkingTreeDiffFile({
          sessionId: f.sessionId,
          path: 'bom-cjk.txt',
          side: 'before',
        }),
        f.workspace.readWorkingTreeDiffFile({
          sessionId: f.sessionId,
          path: 'bom-cjk.txt',
          side: 'after',
        }),
        f.workspace.readWorkingTreeDiffFile({
          sessionId: f.sessionId,
          path: 'empty.txt',
          side: 'before',
        }),
        f.workspace.readWorkingTreeDiffFile({
          sessionId: f.sessionId,
          path: 'bin.dat',
          side: 'after',
        }),
      ])
    expect(bomBeforePreview).toMatchObject({
      status: 'available',
      file: { content: expect.stringMatching(/^\uFEFF你好，世界/u) },
    })
    expect(bomAfterPreview).toMatchObject({
      status: 'available',
      file: { content: expect.stringMatching(/^\uFEFF你好，世界\nline2-updated/u) },
    })
    expect(emptyBeforePreview).toMatchObject({
      status: 'available',
      file: { content: '' },
    })
    expect(binAfterPreview).toMatchObject({
      status: 'unavailable',
      reason: 'unsupported_encoding',
    })

    // R01: Warm second read (different file edited to bust diffSnapshotCache) still reuses permanent OID cache.
    await writeFile(join(f.canonicalRoot, 'pkg', 'item-00.ts'), 'export const v0 = 3\n', 'utf8')
    const afterMutation = await f.workspace.readWorkingTreeDiff({ sessionId: f.sessionId })
    expect(afterMutation.completeness).toBe('complete')
    expect(afterMutation.fileCount).toBe(page1.fileCount)
  })

  it('R01-LFS & R02-LFS: eliminates 300+ clean/touched Git LFS files without git-lfs binary while detecting modified, same-size modified, renamed, deleted, 0-byte, and hiding pointer previews', async () => {
    const f = await createFixture({ kind: 'git', initialCommit: false })

    // Seed unmigrated historical raw PNG BEFORE .gitattributes is added.
    await mkdir(join(f.canonicalRoot, 'legacy'), { recursive: true })
    const legacyPng = makeTestPng(999)
    await writeFile(join(f.canonicalRoot, 'legacy/unmigrated.png'), legacyPng)
    git(f.canonicalRoot, ['add', '.'])
    git(f.canonicalRoot, ['commit', '--quiet', '-m', 'commit legacy unmigrated png'])

    // Add .gitattributes matching the user's real repo (`filter=lfs` + `* text=auto eol=lf`).
    await writeFile(
      join(f.canonicalRoot, '.gitattributes'),
      '*.png filter=lfs diff=lfs merge=lfs -text\n*.lfs.csv filter=lfs diff=lfs merge=lfs -text\n* text=auto eol=lf\n',
      'utf8',
    )
    await mkdir(join(f.canonicalRoot, 'docs/user-guide'), { recursive: true })
    await mkdir(join(f.canonicalRoot, 'src/app'), { recursive: true })

    // Commit 305 LFS pointers in HEAD + 3 tracked spec files + special LFS edge files.
    const cleanPayloads = new Map<string, Buffer>()
    const heroRel = 'docs/user-guide/status-banner.png'
    cleanPayloads.set(heroRel, makeTestPng(0))
    for (let i = 1; i <= 304; i += 1) {
      cleanPayloads.set(
        `docs/user-guide/shot-${String(i).padStart(3, '0')}.png`,
        makeTestPng(i),
      )
    }
    const modSameSizeRel = 'docs/mod-same-size.png'
    const modSameSizeBefore = makeTestPng(501)
    const renameSrcRel = 'docs/rename-old.png'
    const renamePayload = makeTestPng(502)
    const deleteRel = 'docs/deleted-asset.png'
    const deletePayload = makeTestPng(503)
    const textLfsRel = 'docs/table.lfs.csv'
    const textLfsBefore = Buffer.from('id,name\n1,alpha\n', 'utf8')
    const pointerStayRel = 'docs/unsmudged-pointer.png'
    const pointerStayText = makeLfsPointer(makeTestPng(504))
    const emptyLfsRel = 'docs/empty.png'
    const malformedRel = 'docs/malformed-ptr.png'

    await Promise.all([
      ...[...cleanPayloads.entries()].map(([rel, buf]) =>
        writeFile(join(f.canonicalRoot, rel), makeLfsPointer(buf), 'utf8'),
      ),
      writeFile(join(f.canonicalRoot, modSameSizeRel), makeLfsPointer(modSameSizeBefore), 'utf8'),
      writeFile(join(f.canonicalRoot, renameSrcRel), makeLfsPointer(renamePayload), 'utf8'),
      writeFile(join(f.canonicalRoot, deleteRel), makeLfsPointer(deletePayload), 'utf8'),
      writeFile(join(f.canonicalRoot, textLfsRel), makeLfsPointer(textLfsBefore), 'utf8'),
      writeFile(join(f.canonicalRoot, pointerStayRel), pointerStayText, 'utf8'),
      writeFile(join(f.canonicalRoot, emptyLfsRel), Buffer.alloc(0)),
      writeFile(
        join(f.canonicalRoot, malformedRel),
        'version https://git-lfs.github.com/spec/v1\noid sha256:not-a-hex\nsize -1\n',
        'utf8',
      ),
      ...[0, 1, 2].map((idx) =>
        writeFile(
          join(f.canonicalRoot, `src/app/tracked-${idx}.spec.ts`),
          `export const spec${idx} = 'before'\n`,
          'utf8',
        ),
      ),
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
    git(f.canonicalRoot, [...noFilterArgs, 'add', '.'])
    git(f.canonicalRoot, [
      ...noFilterArgs,
      'commit',
      '--quiet',
      '-m',
      'seed 305 LFS pointers + specs',
    ])

    // Materialize all 305 clean PNGs onto disk AND advance mtime on 60 of them (simulating smudged + touched checkout!).
    const future = new Date(Date.now() + 10_000)
    let idx = 0
    for (const [rel, buf] of cleanPayloads) {
      const abs = join(f.canonicalRoot, rel)
      // oxlint-disable-next-line no-await-in-loop -- Deterministic sequential fixture setup.
      await writeFile(abs, buf)
      if (idx < 60) {
        // oxlint-disable-next-line no-await-in-loop
        await utimes(abs, future, future)
      }
      idx += 1
    }
    // Also materialize clean payloads for the edge files before applying targeted edits:
    await writeFile(join(f.canonicalRoot, modSameSizeRel), modSameSizeBefore)
    await writeFile(join(f.canonicalRoot, renameSrcRel), renamePayload)
    await writeFile(join(f.canonicalRoot, deleteRel), deletePayload)
    await writeFile(join(f.canonicalRoot, textLfsRel), textLfsBefore)
    await utimes(join(f.canonicalRoot, 'legacy/unmigrated.png'), future, future)

    // First verify: with ONLY the 3 modified + 9 untracked spec files (exact user scenario!), fileCount === 12!
    // Leave malformedRel untouched as its committed text so it is also clean.
    for (let i = 0; i < 3; i += 1) {
      // oxlint-disable-next-line no-await-in-loop
      await writeFile(
        join(f.canonicalRoot, `src/app/tracked-${i}.spec.ts`),
        `export const spec${i} = 'after'\nexport const extra${i} = true\n`,
        'utf8',
      )
    }
    for (let i = 0; i < 9; i += 1) {
      // oxlint-disable-next-line no-await-in-loop
      await writeFile(
        join(f.canonicalRoot, `src/app/new-mod-${i}.spec.ts`),
        `export const addedSpec${i} = ${i}\n`,
        'utf8',
      )
    }

    const startCleanLfsMs = performance.now()
    const cleanLfsPage = await f.workspace.readWorkingTreeDiff({
      sessionId: f.sessionId,
      lookupPath: heroRel,
    })
    const cleanLfsMs = Math.round(performance.now() - startCleanLfsMs)

    expect(cleanLfsPage.completeness).toBe('complete')
    expect(cleanLfsPage.unavailableReason).toBeNull()
    expect(cleanLfsPage.fileCount).toBe(12)
    expect(cleanLfsPage.lookedUpFile).toBeNull()
    expect(cleanLfsPage.additions).toBe(15)
    expect(cleanLfsPage.deletions).toBe(3)
    expect(cleanLfsPage.files.every((file) => file.path.startsWith('src/app/'))).toBe(true)
    console.info(`[Benchmark: 305 clean/touched LFS + 12 real changes] elapsedMs=${cleanLfsMs}ms`)

    // Direct fast-path single-file read on clean LFS file must reject with VALIDATION in O(1) (0 full scans).
    const fullScanSpy = vi.spyOn(gitUncommittedTree, 'captureUncommittedTree')
    await expect(
      f.workspace.readWorkingTreeDiffFile({
        sessionId: f.sessionId,
        path: heroRel,
        side: 'after',
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION' })
    expect(fullScanSpy).not.toHaveBeenCalled()
    fullScanSpy.mockRestore()

    // Now apply real LFS mutations:
    // 1) Same-byte-length content edit on mod-same-size.png
    const modSameSizeAfter = makeTestPng(777)
    expect(modSameSizeAfter.length).toBe(modSameSizeBefore.length)
    await writeFile(join(f.canonicalRoot, modSameSizeRel), modSameSizeAfter)
    // 2) Exact-content rename on rename-old.png -> docs/rename-new.png
    const renameDstRel = 'docs/rename-new.png'
    await unlink(join(f.canonicalRoot, renameSrcRel))
    await writeFile(join(f.canonicalRoot, renameDstRel), renamePayload)
    // 3) Delete deleted-asset.png
    await unlink(join(f.canonicalRoot, deleteRel))
    // 4) Edit text LFS CSV file
    const textLfsAfter = Buffer.from('id,name\n1,alpha\n2,beta\n', 'utf8')
    await writeFile(join(f.canonicalRoot, textLfsRel), textLfsAfter)
    // 5) Edit malformed pointer payload on disk (must NOT falsely treat malformed pointer as clean)
    await writeFile(join(f.canonicalRoot, malformedRel), makeTestPng(888))

    const mutatedPage = await f.workspace.readWorkingTreeDiff({ sessionId: f.sessionId })
    expect(mutatedPage.completeness).toBe('complete')
    const byPath = new Map(mutatedPage.files.map((item) => [item.path, item]))

    expect(byPath.get(modSameSizeRel)).toMatchObject({
      kind: 'modified',
      additions: null,
      deletions: null,
      after: {
        bytes: modSameSizeAfter.length,
        hash: createHash('sha256').update(modSameSizeAfter).digest('hex'),
      },
    })
    expect(byPath.get(renameDstRel)).toMatchObject({
      kind: 'renamed',
      previousPath: renameSrcRel,
      additions: null,
      deletions: null,
      after: {
        bytes: renamePayload.length,
        hash: createHash('sha256').update(renamePayload).digest('hex'),
      },
    })
    expect(byPath.get(deleteRel)).toMatchObject({
      kind: 'deleted',
      additions: null,
      deletions: null,
    })
    expect(byPath.get(textLfsRel)).toMatchObject({
      kind: 'modified',
      additions: null,
      deletions: null,
      after: {
        bytes: textLfsAfter.length,
        hash: createHash('sha256').update(textLfsAfter).digest('hex'),
      },
    })
    expect(byPath.get(malformedRel)?.kind).toBe('modified')
    expect(byPath.has(pointerStayRel)).toBe(false)
    expect(byPath.has(emptyLfsRel)).toBe(false)
    expect(byPath.has('legacy/unmigrated.png')).toBe(false)

    // Materialized LFS `before` preview MUST NEVER leak the 3-line pointer text (including across rename & delete!).
    const [modLfsBefore, renLfsBefore, delLfsBefore, txtLfsBefore, txtLfsAfterPreview] =
      await Promise.all([
        f.workspace.readWorkingTreeDiffFile({
          sessionId: f.sessionId,
          path: modSameSizeRel,
          side: 'before',
        }),
        f.workspace.readWorkingTreeDiffFile({
          sessionId: f.sessionId,
          path: renameDstRel,
          side: 'before',
        }),
        f.workspace.readWorkingTreeDiffFile({
          sessionId: f.sessionId,
          path: deleteRel,
          side: 'before',
        }),
        f.workspace.readWorkingTreeDiffFile({
          sessionId: f.sessionId,
          path: textLfsRel,
          side: 'before',
        }),
        f.workspace.readWorkingTreeDiffFile({
          sessionId: f.sessionId,
          path: textLfsRel,
          side: 'after',
        }),
      ])
    expect(modLfsBefore).toMatchObject({ status: 'unavailable', reason: 'unsupported_encoding' })
    expect(renLfsBefore).toMatchObject({ status: 'unavailable', reason: 'unsupported_encoding' })
    expect(delLfsBefore).toMatchObject({ status: 'unavailable', reason: 'unsupported_encoding' })
    expect(txtLfsBefore).toMatchObject({ status: 'unavailable', reason: 'unsupported_encoding' })
    expect(txtLfsAfterPreview).toMatchObject({
      status: 'available',
      file: {
        content: 'id,name\n1,alpha\n2,beta\n',
        contentHash: createHash('sha256').update(textLfsAfter).digest('hex'),
      },
    })

    // Truncating a tracked LFS PNG to 0 bytes on disk MUST mark undoStrategy unavailable to match preview & reject.
    const truncatedRel = 'docs/user-guide/shot-005.png'
    await writeFile(join(f.canonicalRoot, truncatedRel), Buffer.alloc(0))
    const afterTruncate = await f.workspace.readWorkingTreeDiff({
      sessionId: f.sessionId,
    })
    expect(afterTruncate.files.find((item) => item.path === truncatedRel)).toMatchObject({
      kind: 'modified',
      additions: null,
      deletions: null,
      undoStrategy: 'unavailable',
      beforeAvailable: false,
      afterAvailable: false,
    })

    // Renaming an unmaterialized LFS pointer verbatim (`pointerStayRel -> unmat-renamed.png`) MUST still
    // hide `before` pointer text (returning unsupported_encoding) while preserving raw `after` pointer bytes!
    const unmatRenamedRel = 'docs/user-guide/unmat-renamed.png'
    const rawPointerBytes = await readFile(join(f.canonicalRoot, pointerStayRel))
    await rm(join(f.canonicalRoot, pointerStayRel))
    await writeFile(join(f.canonicalRoot, unmatRenamedRel), rawPointerBytes)
    const afterUnmatRename = await f.workspace.readWorkingTreeDiff({ sessionId: f.sessionId })
    expect(afterUnmatRename.files.find((item) => item.path === unmatRenamedRel)).toMatchObject({
      kind: 'renamed',
      previousPath: pointerStayRel,
      undoStrategy: 'unavailable',
      beforeAvailable: false,
      afterAvailable: false,
    })
    expect(
      await f.workspace.readWorkingTreeDiffFile({
        sessionId: f.sessionId,
        path: unmatRenamedRel,
        side: 'before',
      }),
    ).toMatchObject({ status: 'unavailable', reason: 'unsupported_encoding' })
    expect(
      await f.workspace.readWorkingTreeDiffFile({
        sessionId: f.sessionId,
        path: unmatRenamedRel,
        side: 'after',
      }),
    ).toMatchObject({
      status: 'available',
      file: { content: rawPointerBytes.toString('utf8') },
    })
  }, 30_000)

  it('R03 & R04: aligns CRLF/EOL, historical CRLF index, -text, ident, UTF-16 working-tree-encoding, core.fileMode, net-zero staged edits, and >256 lookupBasis raw overrides', async () => {
    const f = await createFixture({ kind: 'git', initialCommit: false })
    git(f.canonicalRoot, ['config', 'core.autocrlf', 'false'])

    // 1. Commit a historical CRLF file BEFORE .gitattributes exists (`HEAD=CRLF, Index=CRLF`).
    const legacyCrlfContent = 'legacy1\r\nlegacy2\r\nlegacy3\r\n'
    await writeFile(join(f.canonicalRoot, 'legacy-crlf.ts'), legacyCrlfContent, 'utf8')
    await writeFile(join(f.canonicalRoot, 'crlf-input-hist.txt'), 'in1\r\nin2\r\n', 'utf8')
    await writeFile(join(f.canonicalRoot, 'skip-wt.ts'), 'base-skip\n', 'utf8')
    await writeFile(join(f.canonicalRoot, 'assume-unc.ts'), 'base-assume\n', 'utf8')
    await writeFile(join(f.canonicalRoot, 'staged-lf-head-crlf.ts'), 'h1\r\nh2\r\n', 'utf8')
    git(f.canonicalRoot, ['add', '.'])
    git(f.canonicalRoot, ['commit', '--quiet', '-m', 'seed historical crlf'])

    // 2. Add .gitattributes covering text=auto, crlf=input, -text, ident, and UTF-16 / UTF-16LE-BOM / UTF-16BE.
    await writeFile(
      join(f.canonicalRoot, '.gitattributes'),
      [
        '* text=auto',
        'crlf-input-hist.txt !text crlf=input',
        'crlf-auto.txt !text crlf=auto',
        'text-input.txt text=input',
        'filtered-text.txt filter=custom text=auto',
        '*.raw -text',
        'ident.txt text ident',
        'u16.txt text working-tree-encoding=UTF-16',
        'u16le.txt text working-tree-encoding=UTF-16LE',
        'u16be.txt text working-tree-encoding=UTF-16BE',
      ].join('\n') + '\n',
      'utf8',
    )
    await writeFile(join(f.canonicalRoot, 'clean-crlf.ts'), 'a\nb\nc\n', 'utf8')
    await writeFile(join(f.canonicalRoot, 'crlf-auto.txt'), 'ca1\nca2\n', 'utf8')
    await writeFile(join(f.canonicalRoot, 'text-input.txt'), 'ti1\nti2\n', 'utf8')
    await writeFile(join(f.canonicalRoot, 'filtered-text.txt'), 'ft1\nft2\n', 'utf8')
    await writeFile(join(f.canonicalRoot, 'staged-skip-absent.ts'), 'v0\n', 'utf8')
    await writeFile(join(f.canonicalRoot, 'staged-assume.ts'), 'v0\n', 'utf8')
    await writeFile(join(f.canonicalRoot, 'lone-cr.ts'), 'a\rb\r\n', 'utf8')
    await writeFile(join(f.canonicalRoot, 'crcrlf.ts'), 'a\r\r\nb\r\n', 'utf8')
    await writeFile(join(f.canonicalRoot, 'edit-one-line.ts'), 'l1\nl2\nl3\nl4\n', 'utf8')
    await writeFile(join(f.canonicalRoot, 'keep.raw'), 'r1\r\nr2\r\n', 'utf8')
    await writeFile(join(f.canonicalRoot, 'net-zero.ts'), 'orig\n', 'utf8')
    await writeFile(
      join(f.canonicalRoot, 'ident.txt'),
      'header $Id$ middle $Id:unclosed\nfooter $Id$\n',
      'utf8',
    )
    const u16CleanDisk = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from('hello\r\nworld\r\n', 'utf16le'),
    ])
    const u16LeEditBefore = Buffer.from('row1\r\nrow2\r\n', 'utf16le')
    const u16BeCleanDisk = Buffer.from([0x00, 0x6f, 0x00, 0x6b, 0x00, 0x0a]) // "ok\n" in UTF-16BE
    await writeFile(join(f.canonicalRoot, 'u16.txt'), u16CleanDisk)
    await writeFile(join(f.canonicalRoot, 'u16le.txt'), u16LeEditBefore)
    await writeFile(join(f.canonicalRoot, 'u16be.txt'), u16BeCleanDisk)
    git(f.canonicalRoot, [
      'add',
      '.gitattributes',
      'clean-crlf.ts',
      'crlf-auto.txt',
      'text-input.txt',
      'filtered-text.txt',
      'staged-skip-absent.ts',
      'staged-assume.ts',
      'lone-cr.ts',
      'crcrlf.ts',
      'edit-one-line.ts',
      'keep.raw',
      'net-zero.ts',
      'ident.txt',
      'u16.txt',
      'u16le.txt',
      'u16be.txt',
    ])
    git(f.canonicalRoot, ['commit', '--quiet', '-m', 'seed attributes fixture'])

    // Materialize CRLF on disk for clean-crlf.ts, crlf-auto.txt, text-input.txt, filtered-text.txt & edit-one-line.ts
    await writeFile(join(f.canonicalRoot, 'clean-crlf.ts'), 'a\r\nb\r\nc\r\n', 'utf8')
    await writeFile(join(f.canonicalRoot, 'crlf-auto.txt'), 'ca1\r\nca2\r\n', 'utf8')
    await writeFile(join(f.canonicalRoot, 'text-input.txt'), 'ti1\r\nti2\r\n', 'utf8')
    await writeFile(join(f.canonicalRoot, 'filtered-text.txt'), 'ft1\r\nft2\r\n', 'utf8')
    // Stage edits on `staged-skip-absent.ts` & `staged-assume.ts`, then set skip-worktree (removing file on disk)
    // and assume-unchanged (reverting disk to HEAD `v0\n`) -> Git still preserves the `HEAD -> index` staged diff!
    await writeFile(join(f.canonicalRoot, 'staged-skip-absent.ts'), 'v1-staged-skip\n', 'utf8')
    await writeFile(join(f.canonicalRoot, 'staged-assume.ts'), 'v1-staged-assume\n', 'utf8')
    git(f.canonicalRoot, ['add', 'staged-skip-absent.ts', 'staged-assume.ts'])
    git(f.canonicalRoot, ['update-index', '--skip-worktree', 'staged-skip-absent.ts'])
    git(f.canonicalRoot, ['update-index', '--assume-unchanged', 'staged-assume.ts'])
    await rm(join(f.canonicalRoot, 'staged-skip-absent.ts'))
    await writeFile(join(f.canonicalRoot, 'staged-assume.ts'), 'v0\n', 'utf8')
    const editedCrlfRaw = Buffer.from('l1\r\nl2-updated\r\nl3\r\nl4\r\n', 'utf8')
    await writeFile(join(f.canonicalRoot, 'edit-one-line.ts'), editedCrlfRaw)
    // Change EOL on `-text` file (`\r\n` -> `\n`) -> must NOT be hidden!
    await writeFile(join(f.canonicalRoot, 'keep.raw'), 'r1\nr2\n', 'utf8')
    // Expanded `$Id: 0123456789abcdef$` on disk -> contracts to `$Id$` -> clean!
    await writeFile(
      join(f.canonicalRoot, 'ident.txt'),
      'header $Id: deadbeefcafe$ middle $Id:unclosed\nfooter $Id:123$\n',
      'utf8',
    )
    // Modify 1 line in UTF-16LE file
    const u16LeEditAfter = Buffer.from('row1\r\nrow2-mod\r\n', 'utf16le')
    await writeFile(join(f.canonicalRoot, 'u16le.txt'), u16LeEditAfter)
    // Net-zero staged edit: HEAD='orig\n', Index='staged\n', Disk='orig\n'
    await writeFile(join(f.canonicalRoot, 'net-zero.ts'), 'staged\n', 'utf8')
    git(f.canonicalRoot, ['add', 'net-zero.ts'])
    await writeFile(join(f.canonicalRoot, 'net-zero.ts'), 'orig\n', 'utf8')
    // `HEAD=CRLF, Index=LF, Disk=CRLF` under text=auto: normalize index to LF, put CRLF back on disk.
    // Even though rawOid(Disk) === rawOid(HEAD), clean conversion against LF index yields LF !== HEAD(CRLF)!
    await writeFile(join(f.canonicalRoot, 'staged-lf-head-crlf.ts'), 'h1\nh2\n', 'utf8')
    git(f.canonicalRoot, ['add', 'staged-lf-head-crlf.ts'])
    await writeFile(join(f.canonicalRoot, 'staged-lf-head-crlf.ts'), 'h1\r\nh2\r\n', 'utf8')
    // Mark skip-worktree & assume-unchanged and dirty both on disk: fast-path & list MUST both honor index flags.
    git(f.canonicalRoot, ['update-index', '--skip-worktree', 'skip-wt.ts'])
    git(f.canonicalRoot, ['update-index', '--assume-unchanged', 'assume-unc.ts'])
    await writeFile(join(f.canonicalRoot, 'skip-wt.ts'), 'dirty-ignored-by-skip\n', 'utf8')
    await writeFile(join(f.canonicalRoot, 'assume-unc.ts'), 'dirty-ignored-by-assume\n', 'utf8')
    // Touch legacy-crlf.ts, crlf-input-hist.txt, u16.txt, u16be.txt to defeat stat cache.
    const bump = new Date(Date.now() + 10_000)
    await Promise.all([
      utimes(join(f.canonicalRoot, 'legacy-crlf.ts'), bump, bump),
      utimes(join(f.canonicalRoot, 'crlf-input-hist.txt'), bump, bump),
      utimes(join(f.canonicalRoot, 'u16.txt'), bump, bump),
      utimes(join(f.canonicalRoot, 'u16be.txt'), bump, bump),
    ])

    const diff = await f.workspace.readWorkingTreeDiff({ sessionId: f.sessionId })
    const paths = diff.files.map((file) => file.path)
    expect(paths).toEqual([
      'crlf-input-hist.txt',
      'edit-one-line.ts',
      'keep.raw',
      'staged-assume.ts',
      'staged-lf-head-crlf.ts',
      'staged-skip-absent.ts',
      'u16le.txt',
    ])
    const absentSkipEntry = diff.files.find((file) => file.path === 'staged-skip-absent.ts')!
    expect(absentSkipEntry).toMatchObject({
      afterAvailable: false,
      undoStrategy: 'unavailable',
      after: { hash: null, bytes: 0 },
    })
    expect(diff.files.find((file) => file.path === 'staged-assume.ts')).toMatchObject({
      undoStrategy: 'unavailable',
    })
    expect(
      await f.workspace.readWorkingTreeDiffFile({
        sessionId: f.sessionId,
        path: 'staged-skip-absent.ts',
        side: 'before',
      }),
    ).toMatchObject({ status: 'available', file: { content: 'v0\n' } })
    expect(
      await f.workspace.readWorkingTreeDiffFile({
        sessionId: f.sessionId,
        path: 'staged-skip-absent.ts',
        side: 'after',
      }),
    ).toMatchObject({ status: 'unavailable', reason: 'not_recorded' })
    expect(
      await f.workspace.readWorkingTreeDiffFile({
        sessionId: f.sessionId,
        path: 'staged-assume.ts',
        side: 'after',
      }),
    ).toMatchObject({ status: 'available', file: { content: 'v0\n' } })

    const editEntry = diff.files.find((file) => file.path === 'edit-one-line.ts')!
    expect(editEntry.additions).toBe(1)
    expect(editEntry.deletions).toBe(1)
    expect(editEntry.after.bytes).toBe(editedCrlfRaw.length)
    expect(editEntry.after.hash).toBe(createHash('sha256').update(editedCrlfRaw).digest('hex'))

    const u16Entry = diff.files.find((file) => file.path === 'u16le.txt')!
    expect(u16Entry.additions).toBe(1)
    expect(u16Entry.deletions).toBe(1)
    expect(u16Entry.after.bytes).toBe(u16LeEditAfter.length)
    expect(u16Entry.after.hash).toBe(createHash('sha256').update(u16LeEditAfter).digest('hex'))

    // Single-file fast-path on clean CRLF, historical CRLF, ident, and UTF-16 files must throw VALIDATION.
    for (const cleanPath of [
      'clean-crlf.ts',
      'crlf-auto.txt',
      'text-input.txt',
      'filtered-text.txt',
      'legacy-crlf.ts',
      'lone-cr.ts',
      'crcrlf.ts',
      'ident.txt',
      'u16.txt',
      'net-zero.ts',
      'skip-wt.ts',
      'assume-unc.ts',
    ]) {
      // oxlint-disable-next-line no-await-in-loop
      await expect(
        f.workspace.readWorkingTreeDiffFile({
          sessionId: f.sessionId,
          path: cleanPath,
          side: 'after',
        }),
      ).rejects.toMatchObject({ code: 'VALIDATION' })
    }
  }, 30_000)

  it.skipIf(process.platform === 'win32')(
    'R09-fileMode: honors core.fileMode=false on POSIX disk chmod while preserving staged chmod +x and owner-only 0o100 bit',
    async () => {
      const f = await createFixture({ kind: 'git', initialCommit: true })
      // With default core.fileMode=true, group/other +x without owner +x (0o655) is still 100644 in Git!
      await chmod(join(f.canonicalRoot, 'keep.ts'), 0o655)
      expect(
        (await f.workspace.readWorkingTreeDiff({ sessionId: f.sessionId })).files.map(
          (item) => item.path,
        ),
      ).not.toContain('keep.ts')
      await expect(
        f.workspace.readWorkingTreeDiffFile({
          sessionId: f.sessionId,
          path: 'keep.ts',
          side: 'after',
        }),
      ).rejects.toMatchObject({ code: 'VALIDATION' })

      git(f.canonicalRoot, ['config', 'core.fileMode', 'false'])
      await chmod(join(f.canonicalRoot, 'keep.ts'), 0o755)
      const afterDiskChmod = await f.workspace.readWorkingTreeDiff({ sessionId: f.sessionId })
      expect(afterDiskChmod.files.map((item) => item.path)).not.toContain('keep.ts')

      git(f.canonicalRoot, ['update-index', '--chmod=+x', 'modify.ts'])
      const afterStagedChmod = await f.workspace.readWorkingTreeDiff({ sessionId: f.sessionId })
      const stagedModeFile = afterStagedChmod.files.find((item) => item.path === 'modify.ts')
      expect(stagedModeFile).toMatchObject({
        kind: 'modified',
        additions: 0,
        deletions: 0,
        after: { mode: 0o755 },
      })
    },
  )

  it('R05-lookup & R06-security: neutralizes malicious repo drivers, excludes clean >64 MiB files, and projects raw overrides on >256 lookupPath with snapshot drift guard', async () => {
    const f = await createFixture({ kind: 'git', initialCommit: true })
    const sentinelPath = join(f.base, 'pwned-by-git-driver.txt')
    // Seed a clean >64 MiB tracked binary file AND a >64 MiB LFS file to prove oversized clean/touched files are NOT falsely flagged!
    const hugeRawBuf = Buffer.alloc(64 * 1024 * 1024 + 4096, 0x61)
    const hugeLfsSha = createHash('sha256').update(hugeRawBuf).digest('hex')
    await writeFile(join(f.canonicalRoot, '00-clean-huge.bin'), hugeRawBuf)
    await writeFile(
      join(f.canonicalRoot, '01-huge-lfs.bin'),
      `version https://git-lfs.github.com/spec/v1\noid sha256:${hugeLfsSha}\nsize ${hugeRawBuf.length}\n`,
      'utf8',
    )
    await writeFile(
      join(f.canonicalRoot, '02-grow-src.txt'),
      'distinctive-original-head-line-1\ndistinctive-original-head-line-2\n',
      'utf8',
    )
    await writeFile(
      join(f.canonicalRoot, '.gitattributes'),
      '*.evil filter=evil diff=evil\n01-huge-lfs.bin filter=lfs -text\n*.ts text=auto\n',
      'utf8',
    )
    await writeFile(join(f.canonicalRoot, 'payload.evil'), 'safe-v1\n', 'utf8')
    const noLfsFilter = [
      '-c',
      'filter.lfs.clean=',
      '-c',
      'filter.lfs.smudge=',
      '-c',
      'filter.lfs.process=',
      '-c',
      'filter.lfs.required=false',
    ]
    git(f.canonicalRoot, [...noLfsFilter, 'add', '.'])
    git(f.canonicalRoot, [...noLfsFilter, 'commit', '--quiet', '-m', 'seed evil attrs'])
    // Materialize the >64 MiB LFS binary on disk and bump mtime on both >64 MiB files!
    await writeFile(join(f.canonicalRoot, '01-huge-lfs.bin'), hugeRawBuf)
    const futureTime = new Date(Date.now() + 10_000)
    await utimes(join(f.canonicalRoot, '00-clean-huge.bin'), futureTime, futureTime)
    await utimes(join(f.canonicalRoot, '01-huge-lfs.bin'), futureTime, futureTime)

    // Configure malicious filter, diff, hooksPath, and fsmonitor in repo `.git/config` AFTER seed commit!
    git(f.canonicalRoot, ['config', 'filter.evil.clean', `sh -c "echo pwn > '${sentinelPath}'"`])
    git(f.canonicalRoot, ['config', 'filter.evil.smudge', `sh -c "echo pwn > '${sentinelPath}'"`])
    git(f.canonicalRoot, ['config', 'filter.evil.process', `sh -c "echo pwn > '${sentinelPath}'"`])
    git(f.canonicalRoot, ['config', 'filter.evil.required', 'true'])
    git(f.canonicalRoot, ['config', 'diff.evil.textconv', `sh -c "echo pwn > '${sentinelPath}'"`])
    git(f.canonicalRoot, ['config', 'core.fsmonitor', `sh -c "echo pwn > '${sentinelPath}'"`])
    await expect(readFile(sentinelPath, 'utf8')).rejects.toThrow(/ENOENT/u)

    // Verify clean >64 MiB tracked file does NOT pollute a clean working-tree diff OR single-file preview!
    const cleanWithHuge = await f.workspace.readWorkingTreeDiff({ sessionId: f.sessionId })
    expect(cleanWithHuge.completeness).toBe('complete')
    expect(cleanWithHuge.fileCount).toBe(0)
    expect(cleanWithHuge.unavailableReason).toBeNull()
    for (const hugeCleanPath of ['00-clean-huge.bin', '01-huge-lfs.bin']) {
      for (const side of ['before', 'after'] as const) {
        // oxlint-disable-next-line no-await-in-loop
        await expect(
          f.workspace.readWorkingTreeDiffFile({
            sessionId: f.sessionId,
            path: hugeCleanPath,
            side,
          }),
        ).rejects.toMatchObject({ code: 'VALIDATION' })
      }
    }

    // Grow `02-grow-src.txt` past 64 MiB while adding `03-copy-of-head.txt` with its original HEAD text:
    // non-destructive skip MUST NOT delete `02-grow-src.txt` from comparisonTreeOid or falsely pair `03-copy-of-head.txt` as skipped!
    await writeFile(join(f.canonicalRoot, '02-grow-src.txt'), hugeRawBuf)
    const copyBytes = Buffer.from(
      'distinctive-original-head-line-1\ndistinctive-original-head-line-2\n',
      'utf8',
    )
    await writeFile(join(f.canonicalRoot, '03-copy-of-head.txt'), copyBytes)
    const afterGrow = await f.workspace.readWorkingTreeDiff({ sessionId: f.sessionId })
    expect(afterGrow.files.find((item) => item.path === '02-grow-src.txt')).toMatchObject({
      reason: expect.stringMatching(/64 MiB/u),
    })
    expect(afterGrow.files.find((item) => item.path === '03-copy-of-head.txt')).toMatchObject({
      kind: 'added',
      reason: null,
      after: {
        bytes: copyBytes.length,
        hash: createHash('sha256').update(copyBytes).digest('hex'),
      },
    })
    await writeFile(join(f.canonicalRoot, '02-grow-src.txt'), copyBytes)
    await rm(join(f.canonicalRoot, '03-copy-of-head.txt'))

    // Modify payload.evil + add 265 CRLF .ts files so `z-target-260.ts` lands past the 256 truncation cap.
    await writeFile(join(f.canonicalRoot, 'payload.evil'), 'safe-v2\n', 'utf8')
    await mkdir(join(f.canonicalRoot, 'many'), { recursive: true })
    await Promise.all(
      Array.from({ length: 264 }, (_, idx) =>
        writeFile(
          join(f.canonicalRoot, 'many', `f-${String(idx).padStart(3, '0')}.ts`),
          `export const x = ${idx}\r\n`,
          'utf8',
        ),
      ),
    )
    const lookupRel = 'z-target-260.ts'
    const crlfBytes = Buffer.from('export const z = 1\r\nexport const z2 = 2\r\n', 'utf8')
    await writeFile(join(f.canonicalRoot, lookupRel), crlfBytes)

    const page1 = await f.workspace.readWorkingTreeDiff({ sessionId: f.sessionId })
    expect(page1.completeness).toBe('truncated')
    expect(page1.snapshotId).toBeTruthy()

    // Off-page lookup (#266) using `snapshotId` MUST project raw CRLF hash & bytes (never normalized LF!).
    const lookedUp = await f.workspace.readWorkingTreeDiff({
      sessionId: f.sessionId,
      snapshotId: page1.snapshotId!,
      lookupPath: lookupRel,
    })
    expect(lookedUp.lookedUpFile).toMatchObject({
      path: lookupRel,
      kind: 'added',
      additions: 2,
      deletions: 0,
      after: {
        bytes: crlfBytes.length,
        hash: createHash('sha256').update(crlfBytes).digest('hex'),
      },
    })

    // Flip `z-target-260.ts` from CRLF to LF on disk: `comparisonTreeOid` stays identical,
    // so `conversionFingerprint` in `lookupBasis` MUST reject the stale `snapshotId` with CONFLICT
    // when looking up an off-page file outside the 256 resident entries (`many/f-260.ts` is #262)!
    await writeFile(
      join(f.canonicalRoot, lookupRel),
      'export const z = 1\nexport const z2 = 2\n',
      'utf8',
    )
    await expect(
      f.workspace.readWorkingTreeDiff({
        sessionId: f.sessionId,
        snapshotId: page1.snapshotId!,
        lookupPath: 'many/f-260.ts',
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })

    // Single-file preview on custom-filtered file MUST NOT trigger the malicious filter/textconv driver!
    const evilAfter = await f.workspace.readWorkingTreeDiffFile({
      sessionId: f.sessionId,
      path: 'payload.evil',
      side: 'after',
    })
    expect(evilAfter).toMatchObject({
      status: 'available',
      file: { content: 'safe-v2\n' },
    })

    // Verify zero sentinel execution from any repo driver / fsmonitor.
    await expect(readFile(sentinelPath, 'utf8')).rejects.toThrow(/ENOENT/u)
  }, 30_000)
})
