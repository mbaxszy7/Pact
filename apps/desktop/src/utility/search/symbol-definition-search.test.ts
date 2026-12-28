import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  classifySymbolDefinitionLine,
  searchWorkspaceSymbolDefinitions,
} from './symbol-definition-search'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    // oxlint-disable-next-line no-await-in-loop -- Sequential cleanup of temporary repos.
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

describe('classifySymbolDefinitionLine', () => {
  it('R01: recognizes multi-language and multi-line declarations with exact 1-based column and rejects call sites', () => {
    // TS/JS multi-line class method & optional interface method
    expect(
      classifySymbolDefinitionLine('  async findSymbolDefinitions(', 'findSymbolDefinitions'),
    ).toEqual({
      kind: 'method',
      column: 9,
    })
    expect(
      classifySymbolDefinitionLine(
        '  findWorkspaceSymbolDefinitions?(',
        'findWorkspaceSymbolDefinitions',
      ),
    ).toEqual({
      kind: 'interface',
      column: 3,
    })
    expect(
      classifySymbolDefinitionLine(
        '  findWorkspaceSymbolDefinitions(',
        'findWorkspaceSymbolDefinitions',
      ),
    ).toEqual({
      kind: 'definition',
      column: 3,
    })
    // Arrow function const upgrades to 'function'
    expect(
      classifySymbolDefinitionLine('export const calcTax = (n: number) => n * 0.1', 'calcTax'),
    ).toEqual({ kind: 'function', column: 14 })
    // Re-export
    expect(
      classifySymbolDefinitionLine('export { foo as calcTax } from "./tax"', 'calcTax'),
    ).toEqual({
      kind: 'export',
      column: 17,
    })
    // Python, Go generic, Rust, Kotlin, C++, Ruby, Lua, Protobuf, SQL
    expect(
      classifySymbolDefinitionLine('async def fetch_records[T](limit: int):', 'fetch_records'),
    ).toEqual({
      kind: 'function',
      column: 11,
    })
    expect(
      classifySymbolDefinitionLine(
        'func (s *Server) HandleSync[T any](ctx Context) {',
        'HandleSync',
      ),
    ).toEqual({ kind: 'function', column: 18 })
    expect(
      classifySymbolDefinitionLine(
        'pub(crate) async fn evaluate_rule(x: i32) -> i32 {',
        'evaluate_rule',
      ),
    ).toEqual({ kind: 'function', column: 21 })
    expect(classifySymbolDefinitionLine('macro_rules! build_metric {', 'build_metric')).toEqual({
      kind: 'function',
      column: 14,
    })
    expect(
      classifySymbolDefinitionLine('suspend fun loadProfile(id: String): User {', 'loadProfile'),
    ).toEqual({ kind: 'function', column: 13 })
    expect(
      classifySymbolDefinitionLine('static inline int Engine::computeScore(', 'computeScore'),
    ).toEqual({ kind: 'method', column: 27 })
    expect(classifySymbolDefinitionLine('  def self.refresh_token', 'refresh_token')).toEqual({
      kind: 'function',
      column: 12,
    })
    expect(classifySymbolDefinitionLine('local function M.run_task(x)', 'run_task')).toEqual({
      kind: 'function',
      column: 18,
    })
    expect(classifySymbolDefinitionLine('message LedgerEntry {', 'LedgerEntry')).toEqual({
      kind: 'class',
      column: 9,
    })
    expect(
      classifySymbolDefinitionLine('CREATE OR REPLACE FUNCTION calc_total(id int)', 'calc_total'),
    ).toEqual({ kind: 'function', column: 28 })

    // Call sites, comments, member accesses, string literals & control flow MUST return null
    expect(
      classifySymbolDefinitionLine('  const res = await computeScore(input)', 'computeScore'),
    ).toBeNull()
    expect(
      classifySymbolDefinitionLine('  return client.computeScore(input)', 'computeScore'),
    ).toBeNull()
    expect(
      classifySymbolDefinitionLine('  // function computeScore() {}', 'computeScore'),
    ).toBeNull()
    expect(
      classifySymbolDefinitionLine('  const name = "function computeScore()"', 'computeScore'),
    ).toBeNull()
    expect(classifySymbolDefinitionLine('  if (ready) {', 'if')).toBeNull()
    expect(classifySymbolDefinitionLine('  computeScore(1, 2);', 'computeScore')).toBeNull()
  })
})

describe('searchWorkspaceSymbolDefinitions', () => {
  it('R01/R02: stays strictly inside monorepo subtree, matches TS ESM .js->.ts hints, discovers untracked & multi-language definitions quickly', async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'pact-symbol-search-')))
    const monoRoot = join(base, 'monorepo')
    const appDir = join(monoRoot, 'packages/app')
    const siblingDir = join(monoRoot, 'packages/sibling')

    await mkdir(join(appDir, 'src/utils'), { recursive: true })
    await mkdir(join(appDir, 'src/other'), { recursive: true })
    await mkdir(join(siblingDir, 'src'), { recursive: true })

    git(monoRoot, ['init', '-b', 'main', '--quiet'])
    await writeFile(
      join(siblingDir, 'src/outside.ts'),
      'export function computeScore() { return 999 }\n',
      'utf8',
    )
    await writeFile(
      join(appDir, 'src/other/fallback.ts'),
      'export function computeScore() { return 1 }\n',
      'utf8',
    )
    await writeFile(
      join(appDir, 'src/utils/math.ts'),
      'export function computeScore() { return 42 }\n',
      'utf8',
    )
    await writeFile(
      join(appDir, 'src/caller.ts'),
      [
        "import { computeScore } from './utils/math.js'",
        'export function runCaller() {',
        '  const v = computeScore()',
        '  return v',
        '}',
        '',
      ].join('\n'),
      'utf8',
    )
    await writeFile(
      join(appDir, 'src/utils/worker.py'),
      'async def process_ledger(batch):\n    return len(batch)\n',
      'utf8',
    )
    await writeFile(
      join(appDir, 'src/utils/service.kt'),
      'suspend fun hydrateOrder(id: String): Boolean {\n    return id.isNotEmpty()\n}\n',
      'utf8',
    )
    git(monoRoot, ['add', '.'])
    git(monoRoot, ['commit', '--quiet', '-m', 'init'])

    // Untracked file inside app subtree must also be discovered via --untracked.
    await writeFile(
      join(appDir, 'src/utils/untracked-helper.ts'),
      'export const brandNewHelper = () => true\n',
      'utf8',
    )

    cleanups.push(async () => {
      await rm(base, { recursive: true, force: true })
    })

    const sessionId = randomUUID()
    const started = performance.now()
    const result = await searchWorkspaceSymbolDefinitions({
      request: {
        sessionId,
        symbol: 'computeScore',
        fromPath: 'src/caller.ts',
        importHints: ['./utils/math.js'],
      },
      projectKind: 'git',
      effectiveCwd: appDir,
    })
    const elapsedMs = performance.now() - started

    expect(elapsedMs).toBeLessThan(800)
    expect(result.unsupportedReason).toBeNull()
    expect(result.candidates.some((c) => c.path.includes('sibling'))).toBe(false)
    // Must NOT include the call site in src/caller.ts!
    expect(result.candidates.some((c) => c.path === 'src/caller.ts')).toBe(false)
    expect(result.candidates).toHaveLength(2)
    expect(result.candidates[0]?.path).toBe('src/utils/math.ts')
    expect(result.candidates[0]?.importMatch).toBe(true)

    const pyRes = await searchWorkspaceSymbolDefinitions({
      request: { sessionId, symbol: 'process_ledger', fromPath: 'src/caller.ts' },
      projectKind: 'git',
      effectiveCwd: appDir,
    })
    expect(pyRes.candidates[0]).toMatchObject({
      path: 'src/utils/worker.py',
      line: 1,
      kind: 'function',
    })

    const ktRes = await searchWorkspaceSymbolDefinitions({
      request: { sessionId, symbol: 'hydrateOrder', fromPath: 'src/caller.ts' },
      projectKind: 'git',
      effectiveCwd: appDir,
    })
    expect(ktRes.candidates[0]).toMatchObject({
      path: 'src/utils/service.kt',
      line: 1,
      kind: 'function',
    })

    // 12 indented multi-line call expressions must NOT crowd out a real declaration.
    await writeFile(
      join(appDir, 'src/many-calls.ts'),
      Array.from({ length: 14 }, () => '  computeScore(\n    1,\n  )\n').join('\n'),
      'utf8',
    )
    const crowdedRes = await searchWorkspaceSymbolDefinitions({
      request: {
        sessionId,
        symbol: 'computeScore',
        fromPath: 'src/many-calls.ts',
        importHints: ['./utils/math.js'],
      },
      projectKind: 'git',
      effectiveCwd: appDir,
    })
    expect(crowdedRes.candidates.some((c) => c.path === 'src/utils/math.ts')).toBe(true)
    expect(crowdedRes.candidates[0]?.kind).toBe('function')

    const untrackedRes = await searchWorkspaceSymbolDefinitions({
      request: {
        sessionId,
        symbol: 'brandNewHelper',
        fromPath: 'src/index.ts',
      },
      projectKind: 'git',
      effectiveCwd: appDir,
    })
    expect(untrackedRes.candidates).toHaveLength(1)
    expect(untrackedRes.candidates[0]?.path).toBe('src/utils/untracked-helper.ts')
  })

  it('R02: supports bounded symbol definition lookup in non-Git directory projects while skipping symlinks and node_modules', async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'pact-dir-symbol-')))
    const projectDir = join(base, 'plain-project')
    const outsideDir = join(base, 'outside')
    await mkdir(join(projectDir, 'src'), { recursive: true })
    await mkdir(join(projectDir, 'node_modules/pkg'), { recursive: true })
    await mkdir(outsideDir, { recursive: true })

    await writeFile(
      join(projectDir, 'src/helper.rs'),
      'pub fn compute_non_git(x: i32) -> i32 {\n    x + 1\n}\n',
      'utf8',
    )
    await writeFile(
      join(projectDir, 'node_modules/pkg/index.ts'),
      'export function compute_non_git() { return 0 }\n',
      'utf8',
    )
    await writeFile(
      join(outsideDir, 'escape.ts'),
      'export function compute_non_git() { return -1 }\n',
      'utf8',
    )
    await symlink(join(outsideDir, 'escape.ts'), join(projectDir, 'src/escape-link.ts'))

    cleanups.push(async () => {
      await rm(base, { recursive: true, force: true })
    })

    const res = await searchWorkspaceSymbolDefinitions({
      request: {
        sessionId: randomUUID(),
        symbol: 'compute_non_git',
        fromPath: 'src/main.rs',
      },
      projectKind: 'directory',
      effectiveCwd: projectDir,
    })
    expect(res.unsupportedReason).toBeNull()
    expect(res.candidates).toHaveLength(1)
    expect(res.candidates[0]).toMatchObject({
      path: 'src/helper.rs',
      line: 1,
      kind: 'function',
    })
  })

  it('R03: prioritizes fromPath and its import hints under remoteRestricted in Git repos with >2,000 files sorting earlier', async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'pact-remote-sym-cap-')))
    const repoDir = join(base, 'repo')
    await mkdir(join(repoDir, 'aaa'), { recursive: true })
    await mkdir(join(repoDir, 'zzz'), { recursive: true })

    git(repoDir, ['init', '-b', 'main', '--quiet'])
    for (let i = 0; i < 2_050; i += 1) {
      const name = `f${String(i).padStart(4, '0')}.ts`
      // oxlint-disable-next-line no-await-in-loop -- Deterministic bulk fixture creation.
      await writeFile(join(repoDir, 'aaa', name), `export const v${i} = ${i}\n`, 'utf8')
    }
    await writeFile(
      join(repoDir, 'zzz/helper.ts'),
      'export function deepLateHelper() { return 7 }\n',
      'utf8',
    )
    await writeFile(
      join(repoDir, 'zzz/target.ts'),
      "import { deepLateHelper } from './helper.js'\nexport function targetLocalFn() { return deepLateHelper() }\n",
      'utf8',
    )
    git(repoDir, ['add', '.'])
    git(repoDir, ['commit', '--quiet', '-m', 'bulk'])

    cleanups.push(async () => {
      await rm(base, { recursive: true, force: true })
    })

    const helperRes = await searchWorkspaceSymbolDefinitions({
      remoteRestricted: true,
      callerKey: 'remote:client-1',
      request: {
        sessionId: randomUUID(),
        symbol: 'deepLateHelper',
        fromPath: 'zzz/target.ts',
        importHints: ['./helper.js'],
      },
      projectKind: 'git',
      effectiveCwd: repoDir,
    })
    expect(helperRes.candidates.some((c) => c.path === 'zzz/helper.ts')).toBe(true)

    const localRes = await searchWorkspaceSymbolDefinitions({
      remoteRestricted: true,
      callerKey: 'remote:client-1',
      request: {
        sessionId: randomUUID(),
        symbol: 'targetLocalFn',
        fromPath: 'zzz/target.ts',
      },
      projectKind: 'git',
      effectiveCwd: repoDir,
    })
    expect(localRes.candidates.some((c) => c.path === 'zzz/target.ts')).toBe(true)
  })
})
