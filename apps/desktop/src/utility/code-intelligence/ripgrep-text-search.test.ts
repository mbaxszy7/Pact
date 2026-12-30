import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import type { WorkspaceScope } from './workspace-scope'

import { RipgrepTextSearch } from './ripgrep-text-search'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    // oxlint-disable-next-line no-await-in-loop -- Sequential temp directory cleanup.
    await cleanups.pop()!()
  }
})

async function createTempScope(): Promise<WorkspaceScope> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'pact-rg-test-')))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return {
    sessionId: 'sess-rg',
    projectId: 'proj-rg',
    cwd: dir,
    repoRoot: dir,
    repoPrefix: '',
    workspaceGeneration: 'gen-rg',
    assertPresent: async () => undefined,
    blockedRoots: [dir],
  }
}

describe('RipgrepTextSearch', () => {
  it('converts UTF-8 byte offsets to UTF-16 code units, supports case/whole-word, and works in non-Git folders', async () => {
    const scope = await createTempScope()
    await mkdir(join(scope.cwd, 'src'), { recursive: true })
    // '中文🚀' = 2 CJK chars (6 UTF-8 bytes, 2 UTF-16 units) + 1 surrogate-pair emoji (4 UTF-8 bytes, 2 UTF-16 units) => offset 4 in UTF-16
    await writeFile(
      join(scope.cwd, 'src/demo.ts'),
      'const label = "中文🚀targetName"\nconst target = 1\n',
    )

    const searcher = new RipgrepTextSearch()
    cleanups.push(() => searcher.dispose(Date.now() + 3000))

    const result = await searcher.search(
      scope,
      {
        sessionId: scope.sessionId,
        operationId: 'op-utf16',
        query: 'target',
        caseSensitive: true,
        wholeWord: false,
      },
      AbortSignal.timeout(8000),
    )

    expect(result.truncated).toBe(false)
    expect(result.scopeApplied.excludedSensitiveFiles).toBe(true)
    expect(result.hits).toHaveLength(2)
    expect(result.hits[0]).toMatchObject({
      relativePath: 'src/demo.ts',
      range: {
        start: { line: 0, character: 'const label = "中文🚀'.length },
        end: { line: 0, character: 'const label = "中文🚀target'.length },
      },
    })

    const wholeWord = await searcher.search(
      scope,
      {
        sessionId: scope.sessionId,
        operationId: 'op-whole',
        query: 'target',
        caseSensitive: true,
        wholeWord: true,
      },
      AbortSignal.timeout(8000),
    )
    expect(wholeWord.hits).toHaveLength(1)
    expect(wholeWord.hits[0]?.range.start.line).toBe(1)
  })

  it('excludes sensitive files (.env, .ssh, *.pem, .git) before reading while allowing nested src/sys/ paths', async () => {
    const scope = await createTempScope()
    await mkdir(join(scope.cwd, '.ssh'), { recursive: true })
    await mkdir(join(scope.cwd, '.git'), { recursive: true })
    await mkdir(join(scope.cwd, 'sys'), { recursive: true })
    await mkdir(join(scope.cwd, 'src/sys'), { recursive: true })
    await writeFile(join(scope.cwd, '.env'), 'SECRET_TOKEN_MARKER=1\n')
    await writeFile(join(scope.cwd, '.env.local'), 'SECRET_TOKEN_MARKER=2\n')
    await writeFile(join(scope.cwd, '.ssh/id_rsa'), 'SECRET_TOKEN_MARKER=3\n')
    await writeFile(join(scope.cwd, 'cert.pem'), 'SECRET_TOKEN_MARKER=4\n')
    await writeFile(join(scope.cwd, '.git/config'), 'SECRET_TOKEN_MARKER=5\n')
    await writeFile(join(scope.cwd, 'sys/kernel.txt'), 'SECRET_TOKEN_MARKER=6\n')
    await writeFile(join(scope.cwd, 'src/safe.ts'), 'export const k = "SECRET_TOKEN_MARKER"\n')
    await writeFile(join(scope.cwd, 'src/sys/ok.ts'), 'export const s = "SECRET_TOKEN_MARKER"\n')

    const searcher = new RipgrepTextSearch()
    cleanups.push(() => searcher.dispose(Date.now() + 3000))

    const result = await searcher.search(
      scope,
      {
        sessionId: scope.sessionId,
        operationId: 'op-sensitive',
        query: 'SECRET_TOKEN_MARKER',
      },
      AbortSignal.timeout(8000),
    )
    expect(result.hits.map((h) => h.relativePath).toSorted()).toEqual([
      'src/safe.ts',
      'src/sys/ok.ts',
    ])
  })

  it('rejects explicitly cancelled searches instead of returning fake deadline results', async () => {
    const scope = await createTempScope()
    await writeFile(join(scope.cwd, 'file.ts'), 'const x = "HELLO_CANCEL"\n')

    const searcher = new RipgrepTextSearch()
    cleanups.push(() => searcher.dispose(Date.now() + 3000))

    const abort = new AbortController()
    abort.abort(new DOMException('Cancelled', 'AbortError'))
    await expect(
      searcher.search(
        scope,
        {
          sessionId: scope.sessionId,
          operationId: 'op-cancel',
          query: 'HELLO_CANCEL',
        },
        abort.signal,
      ),
    ).rejects.toThrow(/Cancel|Abort/iu)
  })

  it('returns truncated: true with item_limit at 500 hits without throwing an error', async () => {
    const scope = await createTempScope()
    const lines = Array.from({ length: 650 }, (_, i) => `const match_${i} = "NEEDLE_HIT"`).join(
      '\n',
    )
    await writeFile(join(scope.cwd, 'many.ts'), lines)

    const searcher = new RipgrepTextSearch()
    cleanups.push(() => searcher.dispose(Date.now() + 3000))

    const result = await searcher.search(
      scope,
      {
        sessionId: scope.sessionId,
        operationId: 'op-500',
        query: 'NEEDLE_HIT',
      },
      AbortSignal.timeout(8000),
    )
    expect(result.hits).toHaveLength(500)
    expect(result.truncated).toBe(true)
    expect(result.partialReason).toBe('item_limit')
  })
})
