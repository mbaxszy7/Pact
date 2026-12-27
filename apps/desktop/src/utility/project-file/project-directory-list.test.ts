import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { defaultBuiltInAdvisorRole, type DefaultSessionSettings } from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'

import { defaultResolveSessionWorkspaceRoot } from '../session-workspace/session-workspace-root'
import { runDirectoryWorker } from '../workspace-changes/directory-worker.test-support'
import { ProjectFileReader } from './project-file-reader'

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

function git(cwd: string, args: string[]): void {
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  })
}

describe('ProjectFileReader.listDirectory & 3-slot concurrency', () => {
  it('strictly scopes directory listings to a monorepo subtree, excludes .git/symlinks/SQLite, and applies git check-ignore', async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'pact-dir-list-')))
    const monoRoot = join(base, 'monorepo')
    const appSubtree = join(monoRoot, 'packages/app')
    const otherSubtree = join(monoRoot, 'packages/other')
    const dbPath = join(base, 'pact.sqlite')

    await mkdir(join(appSubtree, 'src'), { recursive: true })
    await mkdir(otherSubtree, { recursive: true })
    git(monoRoot, ['init', '-b', 'main', '--quiet'])
    await writeFile(join(monoRoot, '.gitignore'), 'ignored.log\n', 'utf8')
    await writeFile(join(otherSubtree, 'secret.ts'), 'export const outside = true\n', 'utf8')
    await writeFile(join(appSubtree, 'src/index.ts'), 'export const ok = 1\n', 'utf8')
    await writeFile(join(appSubtree, 'ignored.log'), 'ignored content\n', 'utf8')
    await writeFile(join(appSubtree, 'pact.sqlite'), 'internal\n', 'utf8')
    await symlink(join(otherSubtree, 'secret.ts'), join(appSubtree, 'escape-link.ts'))
    git(monoRoot, ['add', '.gitignore', 'packages/other/secret.ts', 'packages/app/src/index.ts'])
    git(monoRoot, ['commit', '--quiet', '-m', 'init'])

    const canonicalApp = await realpath(appSubtree)
    const db = await PactDatabase.open({ filePath: dbPath, migrationsFolder })
    const projectId = randomUUID()
    const sessionId = randomUUID()
    const now = new Date().toISOString()

    db.projectCatalogRepository.add({
      id: projectId,
      name: 'app',
      directoryPath: canonicalApp,
      kind: 'git',
      createdAt: now,
    })
    db.sessionRepository.create(
      { id: sessionId, projectId, title: 'Subtree Session', createdAt: now },
      defaultSettings,
    )

    const reader = new ProjectFileReader(
      db.sessionRepository,
      db.projectCatalogRepository,
      (input, signal) => runDirectoryWorker(input, signal),
      defaultResolveSessionWorkspaceRoot,
    )

    cleanups.push(async () => {
      await reader.dispose()
      db.close()
      await rm(base, { recursive: true, force: true })
    })

    const rootList = await reader.listDirectory({ sessionId, relativePath: '' })
    expect(rootList.ok).toBe(true)
    if (!rootList.ok) return
    expect(rootList.value.scopeRootLabel).toBe('app')
    const names = rootList.value.entries.map((e) => e.name)
    expect(names).toEqual(['src'])
    expect(names).not.toContain('ignored.log')
    expect(names).not.toContain('escape-link.ts')
    expect(names).not.toContain('pact.sqlite')
    expect(names).not.toContain('.git')

    const withIgnored = await reader.listDirectory({
      sessionId,
      relativePath: '',
      includeIgnored: true,
    })
    expect(withIgnored.ok).toBe(true)
    if (!withIgnored.ok) throw new Error('Expected listDirectory withIgnored to succeed')
    const ignoredEntry = withIgnored.value.entries.find((e) => e.name === 'ignored.log')
    expect(ignoredEntry?.ignored).toBe(true)

    const traversal = await reader.listDirectory({ sessionId, relativePath: '../other' })
    expect(traversal.ok).toBe(false)

    const gitDirect = await reader.listDirectory({ sessionId, relativePath: '.git' })
    expect(gitDirect.ok).toBe(false)
    const gitNested = await reader.listDirectory({ sessionId, relativePath: '.git/refs' })
    expect(gitNested.ok).toBe(false)
  })

  it('runs up to 3 concurrent directory listings without starving parallel file reads', async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'pact-reader-pool-')))
    const rootDir = join(base, 'proj')
    const dbPath = join(base, 'pact.sqlite')
    await mkdir(join(rootDir, 'a'), { recursive: true })
    await mkdir(join(rootDir, 'b'), { recursive: true })
    await mkdir(join(rootDir, 'c'), { recursive: true })
    await writeFile(join(rootDir, 'root.ts'), 'export const root = 1\n', 'utf8')

    const canonicalRoot = await realpath(rootDir)
    const db = await PactDatabase.open({ filePath: dbPath, migrationsFolder })
    const projectId = randomUUID()
    const sessionId = randomUUID()
    const now = new Date().toISOString()

    db.projectCatalogRepository.add({
      id: projectId,
      name: 'proj',
      directoryPath: canonicalRoot,
      kind: 'directory',
      createdAt: now,
    })
    db.sessionRepository.create(
      { id: sessionId, projectId, title: 'Pool Session', createdAt: now },
      defaultSettings,
    )

    let active = 0
    let peak = 0
    const releases: Array<() => void> = []
    const reader = new ProjectFileReader(
      db.sessionRepository,
      db.projectCatalogRepository,
      async (input) => {
        active += 1
        peak = Math.max(peak, active)
        await new Promise<void>((resolveWait) => {
          releases.push(resolveWait)
          if (releases.length === 4) {
            for (const release of releases.splice(0)) release()
          }
        })
        active -= 1
        if (input.operation === 'listDirectory') {
          return {
            ok: true,
            existed: true,
            hash: null,
            bytes: 0,
            mode: 0o755,
            directoryListing: { entries: [], nextCursor: null, truncated: false },
          }
        }
        return {
          ok: true,
          existed: true,
          hash: 'a'.repeat(64),
          bytes: 22,
          mode: 0o644,
          preview: { content: 'export const root = 1\n', updatedAt: now },
        }
      },
      defaultResolveSessionWorkspaceRoot,
    )

    cleanups.push(async () => {
      await reader.dispose()
      db.close()
      await rm(base, { recursive: true, force: true })
    })

    const results = await Promise.all([
      reader.listDirectory({ sessionId, relativePath: 'a' }),
      reader.listDirectory({ sessionId, relativePath: 'b' }),
      reader.listDirectory({ sessionId, relativePath: 'c' }),
      reader.read({ sessionId, path: 'root.ts' }),
    ])

    expect(peak).toBe(4)
    expect(results.every((r) => r.ok)).toBe(true)
  })
})
