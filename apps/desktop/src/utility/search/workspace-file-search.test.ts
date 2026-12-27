import { execFile } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { WORKSPACE_SEARCH_MAX_FILE_RESULTS } from '@pact/contracts'

import {
  parseGitPorcelainStatusZ,
  WorkspaceFileSearch,
  type WorkspaceFileListingResult,
} from './workspace-file-search'

const execFileAsync = promisify(execFile)
const cleanupDirs: string[] = []

afterEach(async () => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!
    // oxlint-disable-next-line no-await-in-loop -- Clean up each temporary workspace directory.
    await rm(dir, { recursive: true, force: true })
  }
})

async function createTempDir(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)))
  cleanupDirs.push(dir)
  return dir
}

describe('WorkspaceFileSearch', () => {
  it('enumerates tracked and untracked files in a real Git repository while respecting .gitignore', async () => {
    const repoDir = await createTempDir('pact-file-search-git-')
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoDir })
    await mkdir(join(repoDir, 'src', 'search'), { recursive: true })
    await mkdir(join(repoDir, 'ignored-dir'), { recursive: true })
    await writeFile(join(repoDir, '.gitignore'), 'ignored-dir/\n*.secret\n', 'utf8')
    await writeFile(join(repoDir, 'src', 'search', 'palette.ts'), 'export {}\n', 'utf8')
    await writeFile(join(repoDir, 'src', 'search', 'palette-store.ts'), 'export {}\n', 'utf8')
    await writeFile(join(repoDir, 'ignored-dir', 'palette-ignored.ts'), 'export {}\n', 'utf8')
    await writeFile(join(repoDir, 'palette.secret'), 'secret\n', 'utf8')
    await execFileAsync('git', ['add', '.gitignore', 'src/search/palette.ts'], { cwd: repoDir })

    const fileSearch = new WorkspaceFileSearch()
    try {
      const result = await fileSearch.searchFiles({
        projectId: '00000000-0000-4000-8000-000000000001',
        effectiveCwd: repoDir,
        query: 'palette',
        signal: new AbortController().signal,
      })

      const paths = result.hits.map((hit) => hit.filePath)
      expect(paths).toContain('src/search/palette.ts')
      expect(paths).toContain('src/search/palette-store.ts')
      expect(paths).not.toContain('ignored-dir/palette-ignored.ts')
      expect(paths).not.toContain('palette.secret')
      // Exact prefix / shorter basename ranks ahead of longer compound name
      expect(paths[0]).toBe('src/search/palette.ts')
    } finally {
      fileSearch.dispose()
    }
  })

  it('uses bounded non-symlink BFS fallback for non-Git directories and skips node_modules and symlinks', async () => {
    const dir = await createTempDir('pact-file-search-plain-')
    const outsideDir = await createTempDir('pact-file-search-outside-')
    await mkdir(join(dir, 'src'), { recursive: true })
    await mkdir(join(dir, 'node_modules', 'pkg'), { recursive: true })
    await writeFile(join(dir, 'src', 'index.ts'), 'export {}\n', 'utf8')
    await writeFile(join(dir, 'node_modules', 'pkg', 'index.ts'), 'export {}\n', 'utf8')
    await writeFile(join(outsideDir, 'index-escaped.ts'), 'export {}\n', 'utf8')
    try {
      await symlink(outsideDir, join(dir, 'linked-outside'))
    } catch {
      // Symlinks may require elevated privileges on some Windows setups; safe to skip symlink creation if unsupported.
    }

    const fileSearch = new WorkspaceFileSearch()
    try {
      const result = await fileSearch.searchFiles({
        projectId: '00000000-0000-4000-8000-000000000001',
        effectiveCwd: dir,
        query: 'index',
        signal: new AbortController().signal,
      })
      expect(result.hits.map((h) => h.filePath)).toEqual(['src/index.ts'])
    } finally {
      fileSearch.dispose()
    }
  })

  it('enforces single-flight deduplication, 15s TTL, LRU root eviction, invalidation, and file hit caps', async () => {
    let clock = 1_000
    const rootA = await createTempDir('pact-cache-a-')
    const rootB = await createTempDir('pact-cache-b-')
    const rootC = await createTempDir('pact-cache-c-')

    const canonicalRootA = realpathSync(rootA)
    const manyFiles = Array.from({ length: 20 }, (_, i) => `src/module-${i}.ts`)
    let resolveDeferred: ((value: WorkspaceFileListingResult) => void) | undefined
    const enumerateRoot = vi.fn<
      (root: string, signal: AbortSignal) => Promise<WorkspaceFileListingResult>
    >(async (root) => {
      if (root === canonicalRootA && resolveDeferred === undefined) {
        return new Promise<WorkspaceFileListingResult>((resolve) => {
          resolveDeferred = resolve
        })
      }
      return {
        paths: manyFiles,
        bytes: manyFiles.join('\0').length,
        truncated: false,
      }
    })

    const fileSearch = new WorkspaceFileSearch({
      now: () => clock,
      ttlMs: 15_000,
      maxRoots: 2,
      enumerateRoot,
    })

    try {
      // Two concurrent queries on rootA trigger enumerateRoot only ONCE (single-flight)
      const req1 = fileSearch.searchFiles({
        projectId: '00000000-0000-4000-8000-000000000001',
        effectiveCwd: rootA,
        query: 'module',
        signal: new AbortController().signal,
      })
      const req2 = fileSearch.searchFiles({
        projectId: '00000000-0000-4000-8000-000000000001',
        effectiveCwd: rootA,
        query: 'module',
        signal: new AbortController().signal,
      })
      expect(enumerateRoot).toHaveBeenCalledTimes(1)
      resolveDeferred!({
        paths: manyFiles,
        bytes: manyFiles.join('\0').length,
        truncated: false,
      })
      const [res1, res2] = await Promise.all([req1, req2])
      expect(res1.hits).toHaveLength(WORKSPACE_SEARCH_MAX_FILE_RESULTS)
      expect(res1.truncated).toBe(true)
      expect(res2.hits).toHaveLength(WORKSPACE_SEARCH_MAX_FILE_RESULTS)

      // Within TTL: served from cache (still 1 call)
      clock += 5_000
      await fileSearch.searchFiles({
        projectId: '00000000-0000-4000-8000-000000000001',
        effectiveCwd: rootA,
        query: 'module-1',
        signal: new AbortController().signal,
      })
      expect(enumerateRoot).toHaveBeenCalledTimes(1)

      // Invalidate rootA forces reload
      fileSearch.invalidateRoot(rootA)
      await fileSearch.searchFiles({
        projectId: '00000000-0000-4000-8000-000000000001',
        effectiveCwd: rootA,
        query: 'module-1',
        signal: new AbortController().signal,
      })
      expect(enumerateRoot).toHaveBeenCalledTimes(2)

      // Fill rootB and rootC (maxRoots=2 evicts LRU rootA)
      clock += 100
      await fileSearch.searchFiles({
        projectId: '00000000-0000-4000-8000-000000000001',
        effectiveCwd: rootB,
        query: 'module-1',
        signal: new AbortController().signal,
      })
      clock += 100
      await fileSearch.searchFiles({
        projectId: '00000000-0000-4000-8000-000000000001',
        effectiveCwd: rootC,
        query: 'module-1',
        signal: new AbortController().signal,
      })
      expect(enumerateRoot).toHaveBeenCalledTimes(4)

      // rootA was evicted, so querying it re-enumerates
      clock += 100
      await fileSearch.searchFiles({
        projectId: '00000000-0000-4000-8000-000000000001',
        effectiveCwd: rootA,
        query: 'module-1',
        signal: new AbortController().signal,
      })
      expect(enumerateRoot).toHaveBeenCalledTimes(5)

      // After TTL expiry, rootA reloads
      clock += 20_000
      await fileSearch.searchFiles({
        projectId: '00000000-0000-4000-8000-000000000001',
        effectiveCwd: rootA,
        query: 'module-1',
        signal: new AbortController().signal,
      })
      expect(enumerateRoot).toHaveBeenCalledTimes(6)
    } finally {
      fileSearch.dispose()
    }
  })

  it('parses NUL-delimited git porcelain status including rename pairs and prioritizes changed files on empty @ mention queries', async () => {
    const raw = Buffer.from(
      [
        ' M src/router.ts',
        '?? src/new-file.ts',
        'D  src/deleted.ts',
        'R  src/renamed-new.ts',
        'src/renamed-old.ts',
        '',
      ].join('\0'),
      'utf8',
    )
    const parsed = parseGitPorcelainStatusZ(raw)
    expect(parsed.statusByPath.get('src/router.ts')).toBe('M')
    expect(parsed.statusByPath.get('src/new-file.ts')).toBe('A')
    expect(parsed.statusByPath.get('src/deleted.ts')).toBe('D')
    expect(parsed.statusByPath.get('src/renamed-new.ts')).toBe('R')
    expect(parsed.statusByPath.has('src/renamed-old.ts')).toBe(false)

    const repoDir = await createTempDir('pact-file-mention-git-')
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoDir })
    await mkdir(join(repoDir, 'src', 'views'), { recursive: true })
    await writeFile(join(repoDir, 'src', 'a-clean.ts'), 'export const a = 1\n', 'utf8')
    await writeFile(join(repoDir, 'src', 'views', 'diff-view.tsx'), 'export const d = 1\n', 'utf8')
    await execFileAsync('git', ['add', '.'], { cwd: repoDir })
    await execFileAsync('git', ['commit', '-m', 'init'], {
      cwd: repoDir,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
    })
    // Modify diff-view.tsx and add untracked z-fresh.ts
    await writeFile(join(repoDir, 'src', 'views', 'diff-view.tsx'), 'export const d = 2\n', 'utf8')
    await writeFile(join(repoDir, 'src', 'z-fresh.ts'), 'export const z = 1\n', 'utf8')

    const fileSearch = new WorkspaceFileSearch()
    try {
      const zeroQuery = await fileSearch.searchFilesForMention({
        effectiveCwd: repoDir,
        query: '',
        limit: 10,
        signal: new AbortController().signal,
      })
      expect(zeroQuery.query).toBe('')
      expect(
        zeroQuery.hits.slice(0, 2).map((h) => ({ path: h.path, status: h.gitStatus })),
      ).toEqual([
        { path: 'src/views/diff-view.tsx', status: 'M' },
        { path: 'src/z-fresh.ts', status: 'A' },
      ])
      expect(zeroQuery.hits[2]).toMatchObject({
        path: 'src/a-clean.ts',
        name: 'a-clean.ts',
        parentDir: 'src',
      })

      const filtered = await fileSearch.searchFilesForMention({
        effectiveCwd: repoDir,
        query: 'diff',
        limit: 10,
        signal: new AbortController().signal,
      })
      expect(filtered.hits).toEqual([
        {
          path: 'src/views/diff-view.tsx',
          name: 'diff-view.tsx',
          parentDir: 'src/views',
          gitStatus: 'M',
          matchStart: 0,
          matchLength: 4,
        },
      ])
    } finally {
      fileSearch.dispose()
    }
  })

  it('scopes git status badges to a Monorepo subdirectory and strips repoPrefix', async () => {
    const repoDir = await createTempDir('pact-file-mention-monorepo-')
    const appDir = join(repoDir, 'packages', 'web-portal')
    const siblingDir = join(repoDir, 'packages', 'other-app')
    await mkdir(join(appDir, 'src'), { recursive: true })
    await mkdir(join(siblingDir, 'src'), { recursive: true })
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoDir })
    await writeFile(join(appDir, 'src', 'app.ts'), 'export const app = 1\n', 'utf8')
    await writeFile(join(appDir, 'src', 'clean.ts'), 'export const clean = 1\n', 'utf8')
    await writeFile(join(siblingDir, 'src', 'sibling.ts'), 'export const s = 1\n', 'utf8')
    await execFileAsync('git', ['add', '.'], { cwd: repoDir })
    await execFileAsync('git', ['commit', '-m', 'init'], {
      cwd: repoDir,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
    })

    // Dirty both the target subdir and a sibling subdir outside the project.
    await writeFile(join(appDir, 'src', 'app.ts'), 'export const app = 2\n', 'utf8')
    await writeFile(join(appDir, 'src', 'added.ts'), 'export const added = true\n', 'utf8')
    await writeFile(join(siblingDir, 'src', 'sibling.ts'), 'export const s = 2\n', 'utf8')
    await writeFile(join(siblingDir, 'src', 'sibling-new.ts'), 'export const sn = 1\n', 'utf8')

    const fileSearch = new WorkspaceFileSearch()
    try {
      const zeroQuery = await fileSearch.searchFilesForMention({
        effectiveCwd: appDir,
        query: '',
        limit: 10,
        signal: new AbortController().signal,
      })
      expect(zeroQuery.hits.map((h) => ({ path: h.path, status: h.gitStatus }))).toEqual([
        { path: 'src/added.ts', status: 'A' },
        { path: 'src/app.ts', status: 'M' },
        { path: 'src/clean.ts', status: undefined },
      ])
    } finally {
      fileSearch.dispose()
    }
  })

  it('R05: streams >2 MiB git ls-files -z without readdir BFS fallback and fences invalidation across in-flight enumeration', async () => {
    const repoDir = await createTempDir('pact-file-search-large-git-')
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoDir })

    // Build a Git index with 22,600 long paths (~2.3 MiB of NUL-delimited ls-files output) via git update-index --index-info
    // (pure index write takes <300ms without writing 22,600 files to disk!).
    await writeFile(join(repoDir, 'seed.txt'), 'ok\n', 'utf8')
    const seedOid = (
      await execFileAsync('git', ['hash-object', '-w', 'seed.txt'], { cwd: repoDir })
    ).stdout.trim()

    const indexLines: string[] = []
    for (let i = 0; i < 22_599; i += 1) {
      const bucket = String(Math.floor(i / 500)).padStart(2, '0')
      const num = String(i).padStart(5, '0')
      indexLines.push(
        `100644 ${seedOid}\tpackages/monorepo-workspace-module-${bucket}/src/components/feature-directory-${bucket}/component-item-${num}.ts`,
      )
    }
    indexLines.push(`100644 ${seedOid}\tz_tail/payments/invoice/tail-target-handler.ts`)
    const { spawnSync } = await import('node:child_process')
    const upd = spawnSync('git', ['update-index', '--index-info'], {
      cwd: repoDir,
      input: `${indexLines.join('\n')}\n`,
      encoding: 'utf8',
    })
    expect(upd.status).toBe(0)

    const fileSearch = new WorkspaceFileSearch()
    try {
      const quickOpenRes = await fileSearch.searchFiles({
        projectId: '00000000-0000-4000-8000-000000000001',
        effectiveCwd: repoDir,
        query: 'payments/invoice/tail-target',
        signal: new AbortController().signal,
      })
      expect(quickOpenRes.hits.map((h) => h.filePath)).toContain(
        'z_tail/payments/invoice/tail-target-handler.ts',
      )

      const mentionRes = await fileSearch.searchFilesForMention({
        effectiveCwd: repoDir,
        query: 'tail-target-handler',
        limit: 10,
        signal: new AbortController().signal,
      })
      expect(mentionRes.hits.map((h) => h.path)).toContain(
        'z_tail/payments/invoice/tail-target-handler.ts',
      )
    } finally {
      fileSearch.dispose()
    }

    // Also verify cacheGeneration fence: invalidating while enumerateRoot is in flight prevents stale cache write.
    let resolveFirst: ((value: WorkspaceFileListingResult) => void) | undefined
    let callCount = 0
    const fencedSearch = new WorkspaceFileSearch({
      enumerateRoot: async () => {
        callCount += 1
        if (callCount === 1) {
          return new Promise<WorkspaceFileListingResult>((resolve) => {
            resolveFirst = resolve
          })
        }
        return {
          paths: ['src/fresh.ts'],
          bytes: 'src/fresh.ts'.length,
          truncated: false,
          isGit: true,
        }
      },
    })
    try {
      const p1 = fencedSearch.searchFiles({
        projectId: '00000000-0000-4000-8000-000000000001',
        effectiveCwd: repoDir,
        query: 'fresh',
        signal: new AbortController().signal,
      })
      fencedSearch.invalidateRoot(repoDir)
      resolveFirst!({
        paths: ['src/stale.ts'],
        bytes: 'src/stale.ts'.length,
        truncated: false,
        isGit: true,
      })
      await p1
      const p2 = await fencedSearch.searchFiles({
        projectId: '00000000-0000-4000-8000-000000000001',
        effectiveCwd: repoDir,
        query: 'fresh',
        signal: new AbortController().signal,
      })
      expect(callCount).toBe(2)
      expect(p2.hits.map((h) => h.filePath)).toEqual(['src/fresh.ts'])
    } finally {
      fencedSearch.dispose()
    }

    // Round 2 regression: >252-character relative path produces bounded <=256-char hit id.
    const longPath = `${'a/'.repeat(130)}deep-target.ts`
    expect(longPath.length).toBeGreaterThan(256)
    const longSearch = new WorkspaceFileSearch({
      enumerateRoot: async () => ({
        paths: [longPath],
        bytes: longPath.length,
        truncated: false,
        isGit: true,
      }),
    })
    try {
      const longRes = await longSearch.searchFiles({
        projectId: '00000000-0000-4000-8000-000000000001',
        effectiveCwd: repoDir,
        query: 'deep-target',
        signal: new AbortController().signal,
      })
      expect(longRes.hits).toHaveLength(1)
      expect(longRes.hits[0]!.id.length).toBeLessThanOrEqual(256)
      expect(longRes.hits[0]!.filePath).toBe(longPath)
    } finally {
      longSearch.dispose()
    }
  }, 20_000)
})
