import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { TerminalSummary } from '@pact/contracts'

import { PactDatabase } from '@pact/persistence'

import {
  MAX_PACKAGE_JSON_PREVIEW_BYTES,
  ProjectScriptsService,
  type ProjectScriptsTerminalPort,
} from './project-scripts-service'
import {
  selectReusableScriptTerminal,
  type ReusableScriptTerminalCandidate,
} from './terminal-manager'

const migrationsFolder = resolve(import.meta.dirname, '../../../../../packages/persistence/drizzle')

function makeTerminalCandidate(
  overrides: Partial<ReusableScriptTerminalCandidate> = {},
): ReusableScriptTerminalCandidate {
  return {
    id: randomUUID(),
    projectId: randomUUID(),
    index: 1,
    title: 'Terminal 1',
    shell: 'zsh',
    cwd: '/tmp/repo-main',
    state: 'running',
    hasActiveChild: false,
    childCount: 0,
    foregroundCommand: null,
    exitCode: null,
    exitSignal: null,
    cols: 80,
    rows: 24,
    seq: 0,
    inputEpoch: 1,
    inputModes: { bracketedPaste: false, applicationCursor: false },
    ...overrides,
  }
}

describe('selectReusableScriptTerminal', () => {
  it('prefers active clean idle same-CWD terminal and falls back to lowest index', () => {
    const t1 = makeTerminalCandidate({ index: 1, cwd: '/repo/main' })
    const t2 = makeTerminalCandidate({ index: 2, cwd: '/repo/main' })
    expect(selectReusableScriptTerminal([t2, t1], '/repo/main', t2.id)?.id).toBe(t2.id)
    expect(selectReusableScriptTerminal([t2, t1], '/repo/main', null)?.id).toBe(t1.id)
  })

  it('never hijacks busy, interactive-touched, cd-dirty, dispatch-locked, non-running, or different-CWD terminals', () => {
    const busyMain = makeTerminalCandidate({
      index: 1,
      cwd: '/repo/main',
      hasActiveChild: true,
      foregroundCommand: 'vite',
    })
    const interactiveMain = makeTerminalCandidate({
      index: 2,
      cwd: '/repo/main',
      interactiveTouched: true,
    })
    const cdDirtyMain = makeTerminalCandidate({
      index: 3,
      cwd: '/repo/main',
      cwdPotentiallyChanged: true,
    })
    const lockedMain = makeTerminalCandidate({
      index: 4,
      cwd: '/repo/main',
      scriptDispatchBusy: true,
    })
    const exitedMain = makeTerminalCandidate({ index: 5, cwd: '/repo/main', state: 'exited' })
    const idleWorktree = makeTerminalCandidate({ index: 6, cwd: '/repo/worktrees/feat' })
    const pool = [busyMain, interactiveMain, cdDirtyMain, lockedMain, exitedMain, idleWorktree]

    expect(selectReusableScriptTerminal(pool, '/repo/main', interactiveMain.id)).toBeUndefined()
    expect(selectReusableScriptTerminal(pool, '/repo/worktrees/feat', busyMain.id)?.id).toBe(
      idleWorktree.id,
    )
  })
})

describe('ProjectScriptsService', () => {
  const tempDirs: string[] = []
  let db: PactDatabase | undefined

  const makeTempDir = (prefix: string): string => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
    tempDirs.push(dir)
    return dir
  }

  afterEach(() => {
    db?.close()
    db = undefined
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!
      rmSync(dir, { recursive: true, force: true })
    }
  })

  async function createFixture(projectDir: string) {
    db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
    const added = db.projectCatalogRepository.add({
      id: randomUUID(),
      directoryPath: projectDir,
      name: 'Test Project',
      kind: 'git',
      createdAt: new Date().toISOString(),
    })
    const project = added.projects[0]!
    const terminals: TerminalSummary[] = []
    const writtenCommands: Array<{ terminalId: string; command: string }> = []
    let beforeResolveCommandHook: (() => void) | undefined

    const terminalPort: ProjectScriptsTerminalPort = {
      runScriptCommand: vi.fn<ProjectScriptsTerminalPort['runScriptCommand']>(async (input) => {
        beforeResolveCommandHook?.()
        const resolved = input.resolveCommand()
        if (!resolved.ok) return resolved
        const reusable = selectReusableScriptTerminal(
          terminals.filter((t) => t.projectId === input.projectId),
          projectDir,
          null,
        )
        if (reusable) {
          writtenCommands.push({ terminalId: reusable.id, command: resolved.value })
          return {
            ok: true as const,
            value: {
              terminal: reusable,
              reusedTerminal: true,
              executedCommand: resolved.value,
            },
          }
        }
        const created = makeTerminalCandidate({
          projectId: input.projectId,
          index: terminals.length + 1,
          title: input.title,
          cwd: projectDir,
        })
        terminals.push(created)
        writtenCommands.push({ terminalId: created.id, command: resolved.value })
        return {
          ok: true as const,
          value: {
            terminal: created,
            reusedTerminal: false,
            executedCommand: resolved.value,
          },
        }
      }),
    }

    const service = new ProjectScriptsService({
      projectCatalog: db.projectCatalogRepository,
      scripts: db.projectScriptsRepository,
      terminals: terminalPort,
    })
    return {
      db,
      project,
      service,
      terminals,
      writtenCommands,
      terminalPort,
      setBeforeResolveCommandHook: (hook: (() => void) | undefined) => {
        beforeResolveCommandHook = hook
      },
    }
  }

  it('previewPackageJson is read-only, filters whitespace/option/metacharacter keys, allows in-root symlinks, and rejects escaping symlinks & >256 KiB files', async () => {
    const projectDir = makeTempDir('pact-pkg-preview-')
    writeFileSync(join(projectDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n')
    writeFileSync(
      join(projectDir, 'package.json'),
      JSON.stringify({
        name: 'demo',
        scripts: {
          dev: 'vite',
          test: 'vitest run',
          'build:prod': 'vite build',
          ' lint ': 'oxlint',
          '--help': 'echo option-injection',
          '@args': 'echo ps-splat',
          '-v': 'echo flag',
          'bad;rm -rf /': 'echo nope',
        },
      }),
    )

    const { db: testDb, project, service } = await createFixture(projectDir)
    const preview = await service.previewPackageJson({ projectId: project.id })
    expect(preview.ok).toBe(true)
    if (!preview.ok) return
    expect(preview.value.found).toBe(true)
    expect(preview.value.packageManager).toBe('pnpm')
    expect(preview.value.scripts.map((s) => s.name)).toEqual(['dev', 'test', 'build:prod'])
    expect(preview.value.scripts.find((s) => s.name === 'test')).toEqual({
      name: 'test',
      command: 'pnpm run test',
      suggestedIcon: 'test',
    })
    // Strictly read-only: zero scripts written to DB.
    expect(testDb.projectScriptsRepository.list(project.id)).toEqual([])

    // In-root symlink to regular file inside project works safely.
    const inRootDir = makeTempDir('pact-pkg-inroot-')
    mkdirSync(join(inRootDir, 'config'))
    writeFileSync(
      join(inRootDir, 'config', 'real-package.json'),
      JSON.stringify({ scripts: { check: 'tsc --noEmit' } }),
    )
    symlinkSync(join(inRootDir, 'config', 'real-package.json'), join(inRootDir, 'package.json'))
    const inRootProj = testDb.projectCatalogRepository
      .add({
        id: randomUUID(),
        directoryPath: inRootDir,
        name: 'InRoot',
        kind: 'git',
        createdAt: new Date().toISOString(),
      })
      .projects.find((p) => p.name === 'InRoot')!
    const inRootRes = await service.previewPackageJson({ projectId: inRootProj.id })
    expect(inRootRes).toMatchObject({
      ok: true,
      value: {
        found: true,
        scripts: [expect.objectContaining({ name: 'check' })],
      },
    })

    // Oversized package.json (> 256 KiB) rejected cleanly.
    const bigDir = makeTempDir('pact-pkg-big-')
    writeFileSync(join(bigDir, 'package.json'), ' '.repeat(MAX_PACKAGE_JSON_PREVIEW_BYTES + 64))
    const bigProj = testDb.projectCatalogRepository
      .add({
        id: randomUUID(),
        directoryPath: bigDir,
        name: 'Big',
        kind: 'git',
        createdAt: new Date().toISOString(),
      })
      .projects.find((p) => p.name === 'Big')!
    const bigRes = await service.previewPackageJson({ projectId: bigProj.id })
    expect(bigRes).toMatchObject({ ok: false, error: { code: 'VALIDATION' } })

    // Symlink escaping project root is rejected.
    const outsideDir = makeTempDir('pact-pkg-outside-')
    const outsideFile = join(outsideDir, 'secret.json')
    writeFileSync(outsideFile, JSON.stringify({ scripts: { leak: 'cat /etc/passwd' } }))
    const escapeDir = makeTempDir('pact-pkg-escape-')
    symlinkSync(outsideFile, join(escapeDir, 'package.json'))
    const escapeProj = testDb.projectCatalogRepository
      .add({
        id: randomUUID(),
        directoryPath: escapeDir,
        name: 'Escape',
        kind: 'git',
        createdAt: new Date().toISOString(),
      })
      .projects.find((p) => p.name === 'Escape')!
    const escapeRes = await service.previewPackageJson({ projectId: escapeProj.id })
    expect(escapeRes).toMatchObject({ ok: false, error: { code: 'VALIDATION' } })

    // Registered project root swapped to a symlink resolving elsewhere is rejected.
    const symlinkRootHolder = makeTempDir('pact-pkg-root-holder-')
    const symlinkedRoot = join(symlinkRootHolder, 'linked-project')
    symlinkSync(outsideDir, symlinkedRoot)
    const swappedProj = testDb.projectCatalogRepository
      .add({
        id: randomUUID(),
        directoryPath: symlinkedRoot,
        name: 'SwappedRoot',
        kind: 'git',
        createdAt: new Date().toISOString(),
      })
      .projects.find((p) => p.name === 'SwappedRoot')!
    const swappedRes = await service.previewPackageJson({ projectId: swappedProj.id })
    expect(swappedRes).toMatchObject({ ok: false, error: { code: 'VALIDATION' } })
  })

  it('runScript aborts on concurrent edit/delete before write and never fails receipt if touchLastUsed throws after commit', async () => {
    const projectDir = makeTempDir('pact-script-run-')
    const {
      db: testDb,
      project,
      service,
      writtenCommands,
      setBeforeResolveCommandHook,
    } = await createFixture(projectDir)

    const saved = service.save({
      projectId: project.id,
      name: 'Run Tests',
      command: 'pnpm test',
      icon: 'test',
    })
    expect(saved.ok).toBe(true)
    if (!saved.ok) return

    // Case 1: Normal run executes and updates lastUsedAt.
    const firstRun = await service.runScript({ projectId: project.id, scriptId: saved.value.id })
    expect(firstRun.ok).toBe(true)
    if (!firstRun.ok) return
    expect(firstRun.value.reusedTerminal).toBe(false)
    expect(firstRun.value.script.lastUsedAt).not.toBeNull()
    expect(writtenCommands).toHaveLength(1)

    // Case 1b: Concurrent touchLastUsed (e.g. another worktree running same untouched script) must NOT
    // invalidate definition updatedAt and must allow execution cleanly.
    setBeforeResolveCommandHook(() => {
      testDb.projectScriptsRepository.touchLastUsed(project.id, saved.value.id)
    })
    const concurrentSameDef = await service.runScript({
      projectId: project.id,
      scriptId: saved.value.id,
    })
    expect(concurrentSameDef.ok).toBe(true)
    expect(writtenCommands).toHaveLength(2)
    setBeforeResolveCommandHook(undefined)

    // Case 2: Concurrent edit before PTY write returns CONFLICT with ZERO extra writes.
    setBeforeResolveCommandHook(() => {
      testDb.projectScriptsRepository.save({
        id: saved.value.id,
        projectId: project.id,
        name: 'Run Tests',
        command: 'pnpm test:changed',
        icon: 'test',
      })
    })
    const staleRun = await service.runScript({ projectId: project.id, scriptId: saved.value.id })
    expect(staleRun).toMatchObject({ ok: false, error: { code: 'CONFLICT' } })
    expect(writtenCommands).toHaveLength(2)
    setBeforeResolveCommandHook(undefined)

    // Case 3: If touchLastUsed throws AFTER PTY commit, runScript still returns ok: true with committed script!
    const touchSpy = vi
      .spyOn(testDb.projectScriptsRepository, 'touchLastUsed')
      .mockImplementation(() => {
        throw new Error('transient sqlite busy')
      })
    const metadataFailRun = await service.runScript({
      projectId: project.id,
      scriptId: saved.value.id,
    })
    touchSpy.mockRestore()
    expect(metadataFailRun).toMatchObject({
      ok: true,
      value: { script: { command: 'pnpm test:changed' } },
    })
    expect(writtenCommands).toHaveLength(3)

    // Unknown scriptId is rejected cleanly.
    const missing = await service.runScript({ projectId: project.id, scriptId: randomUUID() })
    expect(missing).toMatchObject({ ok: false, error: { code: 'CONTEXT_UNAVAILABLE' } })
  })
})
