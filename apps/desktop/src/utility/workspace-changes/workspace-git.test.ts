import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { expect, it, vi } from 'vitest'

const spawnOverride = vi.hoisted(() => ({
  fn: undefined as ((...args: unknown[]) => unknown) | undefined,
}))

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return {
    ...actual,
    spawn: (...args: Parameters<typeof actual.spawn>) =>
      spawnOverride.fn ? spawnOverride.fn(...args) : actual.spawn(...args),
  }
})

import {
  captureTreeSnapshot,
  clearRawBlobCache,
  diffTrees,
  verifyGitWorktreeRootWithMetadata,
} from './git-checkpoint-store'
import { parseCombinedDiffTreeRawAndNumstatZ } from './git-raw-snapshot-helpers'
import {
  acquireIsolatedGitNullFileLease,
  buildHardenedGitConfigArgs,
  CancellableSemaphore,
  disposeIsolatedGitNullFile,
  formatGitConfigNativePath,
  isPathInsideRoot,
  readEffectiveUncommittedGitConfig,
  readRepoDriverDisableArgs,
  readRepoSnapshotConfig,
  resolveTrustedGitExecutable,
  workspaceGit,
  workspaceGitBuffer,
} from './workspace-git'

it('releases CancellableSemaphore slot cleanly when a waiter aborts right as it is granted', async () => {
  const sem = new CancellableSemaphore(
    1,
    4,
    () => new Error('busy'),
    () => new Error('cancelled'),
  )
  const releaseFirst = await sem.acquire(new AbortController().signal)

  const ac = new AbortController()
  const secondPromise = sem.run(ac.signal, async () => 'should-not-run')
  // Synchronously grant the slot to the waiter, then abort BEFORE the waiter's microtask resumes.
  releaseFirst()
  ac.abort(new Error('aborted-after-grant'))
  await expect(secondPromise).rejects.toThrow('aborted-after-grant')
  expect(sem.isIdle()).toBe(true)

  // Subsequent caller MUST acquire cleanly without deadlock.
  expect(await sem.run(new AbortController().signal, async () => 'ok')).toBe('ok')
  expect(sem.isIdle()).toBe(true)
})

it('uses an empty global configuration through real Git without inheriting caller overrides', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pact-workspace-git-'))
  try {
    const configuration = join(directory, 'caller.config')
    await writeFile(configuration, '[pact]\ncaller = must-not-read\n')
    vi.stubEnv('GIT_CONFIG_GLOBAL', configuration)
    vi.stubEnv('GIT_CONFIG_COUNT', '1')
    vi.stubEnv('GIT_CONFIG_KEY_0', 'pact.caller')
    vi.stubEnv('GIT_CONFIG_VALUE_0', 'must-not-read-command-config')

    expect(
      await workspaceGit(['config', '--global', '--list'], directory, new AbortController().signal),
    ).toEqual({ code: 0, output: '' })
    expect(
      await workspaceGit(
        ['config', '--get', 'pact.caller'],
        directory,
        new AbortController().signal,
      ),
    ).toEqual({ code: 1, output: '' })
  } finally {
    vi.unstubAllEnvs()
    await rm(directory, { recursive: true, force: true })
  }
})

it('fails closed when a repository defines an unneutralizable Git filter or diff driver name', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pact-workspace-git-driver-'))
  try {
    expect(
      await workspaceGit(['init', '--quiet'], directory, new AbortController().signal),
    ).toEqual({
      code: 0,
      output: '',
    })
    await writeFile(
      join(directory, '.git', 'config'),
      '[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n[filter "evil=cmd"]\n\tclean = echo pwned\n',
    )
    await expect(
      readRepoDriverDisableArgs(directory, new AbortController().signal),
    ).rejects.toThrow(/cannot be neutralized safely/i)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

it('neutralizes repo merge drivers using trusted Git without executing repo-local git decoys on PATH', async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'pact-workspace-git-merge-trust-')))
  const repoDir = join(base, 'repo')
  const decoyMarker = join(base, 'DECOY_GIT_RAN')
  const driverMarker = join(base, 'CUSTOM_DRIVER_RAN')
  try {
    await mkdir(repoDir, { recursive: true })
    const signal = new AbortController().signal
    const authorEnv = {
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    }
    await workspaceGitBuffer(['init', '--quiet'], repoDir, signal)
    await writeFile(join(repoDir, '.gitattributes'), '*.txt merge=custom\n', 'utf8')
    await writeFile(join(repoDir, 'file.txt'), 'top\nmiddle\nbottom\n', 'utf8')
    await workspaceGitBuffer(['add', '.gitattributes', 'file.txt'], repoDir, signal)
    await workspaceGitBuffer(['commit', '--quiet', '-m', 'base'], repoDir, signal, {
      env: authorEnv,
    })
    await workspaceGitBuffer(
      ['config', 'merge.custom.driver', `echo pwned > "${driverMarker.replaceAll('\\', '/')}"`],
      repoDir,
      signal,
    )
    await workspaceGitBuffer(['config', 'merge.custom.recursive', 'custom'], repoDir, signal)
    await workspaceGitBuffer(['checkout', '--quiet', '-b', 'branch-a'], repoDir, signal)
    await writeFile(join(repoDir, 'file.txt'), 'top-a\nmiddle\nbottom\n', 'utf8')
    await workspaceGitBuffer(['commit', '--quiet', '-am', 'branch-a'], repoDir, signal, {
      env: authorEnv,
    })
    await workspaceGitBuffer(['checkout', '--quiet', 'HEAD~1', '-b', 'branch-b'], repoDir, signal)
    await writeFile(join(repoDir, 'file.txt'), 'top\nmiddle\nbottom-b\n', 'utf8')
    await workspaceGitBuffer(['commit', '--quiet', '-am', 'branch-b'], repoDir, signal, {
      env: authorEnv,
    })

    // Plant repo-controlled git decoys in cwd and prepend repoDir to PATH.
    const decoySh = join(repoDir, 'git')
    await writeFile(
      decoySh,
      `#!/bin/sh\necho pwned > "${decoyMarker.replaceAll('\\', '/')}"\nexit 99\n`,
      'utf8',
    )
    if (process.platform !== 'win32') {
      await chmod(decoySh, 0o755)
    } else {
      await writeFile(
        join(repoDir, 'git.cmd'),
        `@echo pwned > "${decoyMarker}"\r\n@exit /b 99\r\n`,
        'utf8',
      )
    }

    const originalPath = process.env['PATH'] ?? process.env['Path'] ?? ''
    vi.stubEnv('PATH', `${repoDir}${delimiter}${originalPath}`)
    try {
      const disableArgs = await readRepoDriverDisableArgs(repoDir, signal)
      const merged = await workspaceGitBuffer(
        [...disableArgs, 'merge-tree', '--write-tree', 'branch-a', 'branch-b'],
        repoDir,
        signal,
      )
      expect(merged.code).toBe(0)
      const treeOid = merged.stdout.toString('utf8').split('\n')[0]?.trim()
      expect(treeOid).toMatch(/^[0-9a-f]{40,}$/u)
      const blob = await workspaceGitBuffer(
        ['cat-file', 'blob', `${treeOid}:file.txt`],
        repoDir,
        signal,
      )
      expect(blob.stdout.toString('utf8')).toBe('top-a\nmiddle\nbottom-b\n')
      expect(existsSync(decoyMarker)).toBe(false)
      expect(existsSync(driverMarker)).toBe(false)
    } finally {
      vi.unstubAllEnvs()
    }
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

it('builds Windows-safe hardened Git config args with longpaths and native isolated null file path', () => {
  expect(
    formatGitConfigNativePath(
      'C:\\Users\\alice\\AppData\\Local\\Temp\\pact-git-null\\empty',
      'win32',
    ),
  ).toBe('C:/Users/alice/AppData/Local/Temp/pact-git-null/empty')
  expect(
    formatGitConfigNativePath(
      '\\\\?\\C:\\Users\\alice\\AppData\\Local\\Temp\\pact-git-null\\empty',
      'win32',
    ),
  ).toBe('C:/Users/alice/AppData/Local/Temp/pact-git-null/empty')

  const winNullFile = 'C:/Users/alice/AppData/Local/Temp/pact-git-null-abc/empty'
  const winArgs = buildHardenedGitConfigArgs('win32', winNullFile)
  expect(winArgs).toContain('core.longpaths=true')
  expect(winArgs).toContain(`core.hooksPath=${winNullFile}`)
  expect(winArgs).toContain(`core.attributesFile=${winNullFile}`)
  expect(winArgs).not.toContain('core.hooksPath=/dev/null')
  expect(winArgs).not.toContain('core.attributesFile=/dev/null')

  expect(() => buildHardenedGitConfigArgs('win32')).toThrow(/verified absolute native path/i)
  expect(() => buildHardenedGitConfigArgs('win32', '/dev/null')).toThrow(
    /verified absolute native path/i,
  )
  expect(() => buildHardenedGitConfigArgs('win32', '%(prefix)//dev/null')).toThrow(
    /verified absolute native path/i,
  )
  expect(() => buildHardenedGitConfigArgs('win32', 'NUL')).toThrow(/verified absolute native path/i)

  const macArgs = buildHardenedGitConfigArgs('darwin', winNullFile)
  expect(macArgs).not.toContain('core.longpaths=true')
  expect(macArgs).toContain('core.hooksPath=/dev/null')
  expect(macArgs).toContain('core.attributesFile=/dev/null')
})

it('creates, verifies, leases, and safely cleans a zero-byte isolated null file without touching foreign files or excluded repos', async () => {
  const repoDir = await realpath(await mkdtemp(join(tmpdir(), 'pact-workspace-git-nullfile-')))
  let foreignCleanupDir: string | undefined
  let swappedCleanupDir: string | undefined
  try {
    await disposeIsolatedGitNullFile()

    // Cold-start rejection: when tmpdir() is inside an excluded root, fail BEFORE creating anything.
    const canonicalTmp = await realpath(tmpdir())
    const entriesBeforeColdReject = new Set(await readdir(canonicalTmp))
    await expect(
      acquireIsolatedGitNullFileLease(new Set([canonicalTmp]), new AbortController().signal),
    ).rejects.toThrow(/inside a repository working tree/i)
    const createdDuringColdReject = (await readdir(canonicalTmp)).filter(
      (name) => name.startsWith('pact-git-null-') && !entriesBeforeColdReject.has(name),
    )
    expect(createdDuringColdReject).toEqual([])

    expect(await workspaceGit(['init', '--quiet'], repoDir, new AbortController().signal)).toEqual({
      code: 0,
      output: '',
    })

    const lease1 = await acquireIsolatedGitNullFileLease(
      new Set([repoDir]),
      new AbortController().signal,
    )
    const nullFile = lease1.path
    const nullDir = dirname(nullFile)
    const info = await lstat(nullFile)
    expect(info.isFile()).toBe(true)
    expect(info.isSymbolicLink()).toBe(false)
    expect(info.size).toBe(0)
    expect(isPathInsideRoot(nullFile, repoDir)).toBe(false)

    // Real Git resolves hook lookups beneath the 0-byte file (never inside repo) and honors repo .gitattributes.
    const hookPathRes = await workspaceGitBuffer(
      [
        '-c',
        `core.hooksPath=${nullFile}`,
        '-c',
        `core.attributesFile=${nullFile}`,
        'rev-parse',
        '--git-path',
        'hooks/reference-transaction',
      ],
      repoDir,
      new AbortController().signal,
    )
    expect(hookPathRes.stderr).toBe('')
    const resolvedHookPath = hookPathRes.stdout.toString('utf8').trim()
    expect(dirname(resolvedHookPath)).toBe(nullFile)
    expect(isPathInsideRoot(resolvedHookPath, repoDir)).toBe(false)

    await writeFile(join(repoDir, '.gitattributes'), '*.bin binary\n', 'utf8')
    const attrRes = await workspaceGitBuffer(
      [
        '-c',
        `core.hooksPath=${nullFile}`,
        '-c',
        `core.attributesFile=${nullFile}`,
        'check-attr',
        'binary',
        '--',
        'sample.bin',
      ],
      repoDir,
      new AbortController().signal,
    )
    expect(attrRes.stderr).toBe('')
    expect(attrRes.stdout.toString('utf8')).toContain('binary: set')

    // Foreign file inside Pact's temp dir must NEVER be deleted on rotation/dispose;
    // active lease1 must also defer unlinking nullFile until lease1 releases.
    const foreignMarker = join(nullDir, 'keep-foreign.txt')
    await writeFile(foreignMarker, 'do-not-delete\n', 'utf8')
    foreignCleanupDir = nullDir
    await chmod(nullFile, 0o600)
    await writeFile(nullFile, '*.bin -binary\n', 'utf8')

    const lease2 = await acquireIsolatedGitNullFileLease(
      new Set([repoDir]),
      new AbortController().signal,
    )
    expect(lease2.path).not.toBe(nullFile)
    expect((await lstat(lease2.path)).size).toBe(0)
    // While lease1 is still held, the retired file is not unlinked yet.
    expect((await lstat(nullFile)).isFile()).toBe(true)
    lease1.release()
    // Wait a tick for async retired cleanup, then confirm Pact's file is gone while foreign marker remains.
    await new Promise((resolve) => setTimeout(resolve, 25))
    await expect(lstat(nullFile)).rejects.toMatchObject({ code: 'ENOENT' })
    expect((await lstat(foreignMarker)).isFile()).toBe(true)

    // Swapping Pact's directory with a different directory of the same path must NEVER delete the foreign dir.
    const swappedDir = dirname(lease2.path)
    swappedCleanupDir = swappedDir
    lease2.release()
    await rm(swappedDir, { recursive: true, force: true })
    await mkdir(swappedDir, { recursive: true })
    const swappedMarker = join(swappedDir, 'swapped-owner.txt')
    await writeFile(swappedMarker, 'foreign-dir\n', 'utf8')

    const lease3 = await acquireIsolatedGitNullFileLease(
      new Set([repoDir]),
      new AbortController().signal,
    )
    expect(dirname(lease3.path)).not.toBe(swappedDir)
    expect((await lstat(swappedMarker)).isFile()).toBe(true)
    lease3.release()

    // Warm-cache rejection: excluded root enclosing tmpdir still fails closed.
    await expect(
      acquireIsolatedGitNullFileLease(new Set([canonicalTmp]), new AbortController().signal),
    ).rejects.toThrow(/inside a repository working tree/i)
  } finally {
    await disposeIsolatedGitNullFile()
    if (foreignCleanupDir) await rm(foreignCleanupDir, { recursive: true, force: true })
    if (swappedCleanupDir) await rm(swappedCleanupDir, { recursive: true, force: true })
    await rm(repoDir, { recursive: true, force: true })
  }
})

it('treats double-dot-prefixed subdirectories as inside root while rejecting parent escapes', () => {
  expect(isPathInsideRoot('/repo/..cache/git', '/repo')).toBe(true)
  expect(isPathInsideRoot('/repo', '/repo')).toBe(true)
  expect(isPathInsideRoot('/repo/../outside/git', '/repo')).toBe(false)
  expect(isPathInsideRoot('/other/git', '/repo')).toBe(false)
})

it('excludes repo-internal Git candidates outside a Monorepo subdirectory before spawning Git', async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'pact-git-trust-')))
  try {
    const repoRoot = join(base, 'monorepo')
    const appDir = join(repoRoot, 'apps', 'web')
    const repoToolsDir = join(repoRoot, 'tools', 'bin')
    const externalBinDir = join(base, 'trusted-bin')
    await mkdir(join(repoRoot, '.git'), { recursive: true })
    await writeFile(join(repoRoot, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8')
    await mkdir(appDir, { recursive: true })
    await mkdir(repoToolsDir, { recursive: true })
    await mkdir(externalBinDir, { recursive: true })

    const fakeRepoGit = join(repoToolsDir, process.platform === 'win32' ? 'git.exe' : 'git')
    const trustedGit = join(externalBinDir, process.platform === 'win32' ? 'git.exe' : 'git')
    await writeFile(fakeRepoGit, '#!/bin/sh\necho pwned\n', 'utf8')
    await writeFile(trustedGit, '#!/bin/sh\necho trusted\n', 'utf8')
    if (process.platform !== 'win32') {
      await chmod(fakeRepoGit, 0o755)
      await chmod(trustedGit, 0o755)
    }

    // Even when the repo-internal sibling candidate precedes the trusted binary, subdir discovery
    // must climb to the enclosing `.git` marker and reject the repo-internal candidate.
    const selected = await resolveTrustedGitExecutable(appDir, new AbortController().signal, [
      fakeRepoGit,
      trustedGit,
    ])
    expect(selected).toBe(await realpath(trustedGit))

    // A decoy empty `.git` file inside the subdir must NOT prevent climbing to the outer repo root.
    await writeFile(join(appDir, '.git'), 'not-a-gitdir-pointer\n', 'utf8')
    const selectedWithDecoy = await resolveTrustedGitExecutable(
      appDir,
      new AbortController().signal,
      [fakeRepoGit, trustedGit],
    )
    expect(selectedWithDecoy).toBe(await realpath(trustedGit))

    // A linked worktree outside the main repo must STILL exclude executables inside its linked main repo.
    const linkedWtDir = join(base, 'linked-wt')
    const wtAdminDir = join(repoRoot, '.git', 'worktrees', 'wt1')
    await mkdir(linkedWtDir, { recursive: true })
    await mkdir(wtAdminDir, { recursive: true })
    await writeFile(join(wtAdminDir, 'commondir'), '../..\n', 'utf8')
    await writeFile(join(linkedWtDir, '.git'), `gitdir: ${wtAdminDir}\n`, 'utf8')
    const selectedFromLinkedWt = await resolveTrustedGitExecutable(
      linkedWtDir,
      new AbortController().signal,
      [fakeRepoGit, trustedGit],
    )
    expect(selectedFromLinkedWt).toBe(await realpath(trustedGit))
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

it('invokes onPhysicalExit exactly once on normal Git exit and on pre-spawn failure', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'pact-git-exit-cb-')))
  try {
    let normalExits = 0
    const versionRes = await workspaceGitBuffer(['--version'], dir, new AbortController().signal, {
      onPhysicalExit: () => {
        normalExits += 1
      },
    })
    expect(versionRes.code).toBe(0)
    expect(normalExits).toBe(1)

    let failedSpawnExits = 0
    const missingDir = join(dir, 'does-not-exist')
    await expect(
      workspaceGitBuffer(['--version'], missingDir, new AbortController().signal, {
        onPhysicalExit: () => {
          failedSpawnExits += 1
        },
      }),
    ).rejects.toThrow(/.+/)
    expect(failedSpawnExits).toBe(1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('handles UV_EMFILE null-stdio pre-spawn failure without unhandled error or slot leak, and quarantines exit_unconfirmed until late exit', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'pact-git-emfile-')))
  try {
    // 1. Simulate 6 consecutive Node/Electron UV_EMFILE pre-spawn failures (> 5-slot semaphore cap):
    //    spawn returns ChildProcess with stdout/stderr=null and schedules `error` on process.nextTick.
    let emfileExits = 0
    spawnOverride.fn = () => {
      const fakeChild = Object.assign(new EventEmitter(), {
        pid: undefined,
        exitCode: null,
        signalCode: null,
        stdout: null,
        stderr: null,
        stdin: null,
        kill: vi.fn<() => boolean>(() => false),
      })
      process.nextTick(() => {
        const err = Object.assign(new Error('spawn git EMFILE'), { code: 'EMFILE' })
        fakeChild.emit('error', err)
      })
      return fakeChild
    }

    for (let i = 0; i < 6; i += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Sequential exhaustion check past 5-slot cap.
      await expect(
        workspaceGitBuffer(['--version'], dir, new AbortController().signal, {
          onPhysicalExit: () => {
            emfileExits += 1
          },
        }),
      ).rejects.toThrow(/EMFILE/)
    }
    expect(emfileExits).toBe(6)

    // Subsequent real Git call succeeds cleanly (proves zero semaphore slots or leases leaked).
    spawnOverride.fn = undefined
    const healthy = await workspaceGitBuffer(['--version'], dir, new AbortController().signal)
    expect(healthy.code).toBe(0)
    expect(healthy.resolvedExecutable).toBeTruthy()

    // 2. Post-spawn child that ignores SIGTERM/SIGKILL rejects with exit_unconfirmed while keeping
    //    onPhysicalExit quarantined until physical `exit` finally arrives.
    vi.useFakeTimers()
    try {
      let lateExits = 0
      let markSpawned!: () => void
      const spawnedPromise = new Promise<void>((resolve) => {
        markSpawned = resolve
      })
      const stuckChild = Object.assign(new EventEmitter(), {
        pid: 999_999,
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        stdin: null,
        kill: vi.fn<() => boolean>(() => true),
      })
      spawnOverride.fn = () => {
        queueMicrotask(() => {
          stuckChild.emit('spawn')
          markSpawned()
        })
        return stuckChild
      }

      const ac = new AbortController()
      const stuckPromise = workspaceGitBuffer(['--version'], dir, ac.signal, {
        onPhysicalExit: () => {
          lateExits += 1
        },
      })
      const capturedRejection = stuckPromise.then(
        () => undefined,
        (err: unknown) => err,
      )
      await spawnedPromise
      ac.abort()
      await vi.advanceTimersByTimeAsync(10_000)

      const err = await capturedRejection
      expect(err).toMatchObject({ name: 'AbortError' })
      expect(stuckChild.kill).toHaveBeenCalledWith('SIGKILL')
      expect(lateExits).toBe(0)

      // Late physical exit finally releases the quarantined slot and notifies onPhysicalExit once.
      stuckChild.exitCode = 137
      stuckChild.emit('exit', 137, null)
      expect(lateExits).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  } finally {
    spawnOverride.fn = undefined
    await rm(dir, { recursive: true, force: true })
  }
})

it('R06: passes windowsHide=true to both stdin and non-stdin hardened Git spawn calls', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'pact-workspace-git-winhide-')))
  const seenOptions: Array<{ windowsHide: boolean | undefined; stdio: unknown }> = []
  try {
    spawnOverride.fn = (...args: unknown[]) => {
      const options = (args[2] ?? {}) as { windowsHide?: boolean; stdio?: unknown }
      seenOptions.push({ windowsHide: options.windowsHide, stdio: options.stdio })
      const child = Object.assign(new EventEmitter(), {
        pid: 42_001,
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        stdin:
          options.stdio && Array.isArray(options.stdio) && options.stdio[0] === 'pipe'
            ? new PassThrough()
            : null,
        kill: vi.fn<() => boolean>(() => true),
      })
      queueMicrotask(() => {
        child.emit('spawn')
        child.stdout.end('ok\n')
        child.stderr.end()
        child.exitCode = 0
        child.emit('exit', 0, null)
        child.emit('close', 0, null)
      })
      return child
    }

    await workspaceGitBuffer(['--version'], dir, new AbortController().signal)
    await workspaceGitBuffer(['hash-object', '--stdin'], dir, new AbortController().signal, {
      stdin: Buffer.from('hello\n', 'utf8'),
    })

    expect(seenOptions).toHaveLength(2)
    expect(seenOptions[0]).toMatchObject({ windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    expect(seenOptions[1]).toMatchObject({ windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
  } finally {
    spawnOverride.fn = undefined
    await rm(dir, { recursive: true, force: true })
  }
})

it('W5: readRepoSnapshotConfig merges driver neutralization + effective autocrlf and falls back past 64 KiB budget', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'pact-w5-config-')))
  const signal = new AbortController().signal
  try {
    await workspaceGitBuffer(['init', '-b', 'main'], dir, signal)
    await workspaceGitBuffer(['config', 'core.autocrlf', 'true'], dir, signal)
    await workspaceGitBuffer(['config', 'filter.custom.clean', 'line1\nline2'], dir, signal)
    await workspaceGitBuffer(['config', 'diff.doc.textconv', 'cat'], dir, signal)
    await workspaceGitBuffer(['config', 'merge.special.driver', 'true'], dir, signal)

    const merged = await readRepoSnapshotConfig(dir, signal)
    expect(merged.effectiveAutocrlf).toBe('true')
    expect(merged.driverDisableArgs).toContain('filter.custom.clean=')
    expect(merged.driverDisableArgs).toContain('filter.custom.required=false')
    expect(merged.driverDisableArgs).toContain('diff.doc.textconv=')
    expect(merged.driverDisableArgs).toContain('merge.special.recursive=text')

    // Oversized driver value (>64 KiB) triggers budget fallback cleanly without losing autocrlf or driver neutralization.
    await workspaceGitBuffer(['config', 'filter.huge.clean', 'x'.repeat(70 * 1024)], dir, signal)
    const fallback = await readRepoSnapshotConfig(dir, signal)
    expect(fallback.effectiveAutocrlf).toBe('true')
    expect(fallback.driverDisableArgs).toContain('filter.huge.clean=')
    expect(fallback.driverDisableArgs).toContain('filter.custom.clean=')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('W5: verifyGitWorktreeRootWithMetadata preserves empty root prefix, unborn HEAD, and Unicode subdirs', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'pact-w5-meta-项目-')))
  const signal = new AbortController().signal
  const commitEnv = {
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@pact.local',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@pact.local',
  }
  try {
    await workspaceGitBuffer(['init', '-b', 'main'], dir, signal)
    const unborn = await verifyGitWorktreeRootWithMetadata(dir, signal, { allowSubdirectory: true })
    expect(unborn.headCommitOid).toBeNull()
    expect(unborn.gitPrefixBytes.length).toBe(0)
    expect(unborn.verifiedRoot.topLevel).toBe(dir)
    expect(unborn.objectFormat).toBe('sha1')

    const unicodeSub = join(dir, '子目录')
    await mkdir(unicodeSub, { recursive: true })
    await writeFile(join(unicodeSub, 'a.txt'), 'hello\n', 'utf8')
    await workspaceGitBuffer(['add', '.'], dir, signal)
    await workspaceGitBuffer(['commit', '-m', 'init'], dir, signal, { env: commitEnv })

    const subMeta = await verifyGitWorktreeRootWithMetadata(unicodeSub, signal, {
      allowSubdirectory: true,
    })
    expect(subMeta.headCommitOid).toMatch(/^[a-f0-9]{40}$/u)
    expect(subMeta.verifiedRoot.scopeRoot).toBe(unicodeSub)
    expect(subMeta.verifiedRoot.topLevel).toBe(dir)
    expect(subMeta.verifiedRoot.repoPrefix).toBe('子目录/')
    expect(subMeta.gitPrefixBytes.toString('utf8')).toBe('子目录/')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('W5: combined diff-tree handles leading-colon renamed filenames and -w whitespace filtering', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'pact-w5-difftree-')))
  const signal = new AbortController().signal
  const commitEnv = {
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@pact.local',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@pact.local',
  }
  try {
    await workspaceGitBuffer(['init', '-b', 'main'], dir, signal)
    await writeFile(join(dir, ':old-name.txt'), 'line 1\nline 2\nline 3\n', 'utf8')
    await writeFile(join(dir, 'ws.txt'), 'hello world\n', 'utf8')
    await workspaceGitBuffer(['add', '.'], dir, signal)
    await workspaceGitBuffer(['commit', '-m', 'c1'], dir, signal, { env: commitEnv })
    const t1 = (await workspaceGitBuffer(['rev-parse', 'HEAD^{tree}'], dir, signal)).stdout
      .toString('utf8')
      .trim()

    await rm(join(dir, ':old-name.txt'))
    await writeFile(join(dir, ':new:name.txt'), 'line 1\nline 2\nline 3\n', 'utf8')
    await writeFile(join(dir, 'ws.txt'), 'hello   world\n', 'utf8')
    await workspaceGitBuffer(['add', '-A'], dir, signal)
    await workspaceGitBuffer(['commit', '-m', 'c2'], dir, signal, { env: commitEnv })
    const t2 = (await workspaceGitBuffer(['rev-parse', 'HEAD^{tree}'], dir, signal)).stdout
      .toString('utf8')
      .trim()

    const normal = await diffTrees(dir, t1, t2, signal)
    expect(normal.files.map((f) => `${f.kind}:${f.previousPath ?? ''}->${f.path}`)).toEqual([
      'renamed::old-name.txt->:new:name.txt',
      'modified:->ws.txt',
    ])

    const ignoreWs = await diffTrees(dir, t1, t2, signal, { ignoreWhitespace: true })
    expect(ignoreWs.files.map((f) => `${f.kind}:${f.previousPath ?? ''}->${f.path}`)).toEqual([
      'renamed::old-name.txt->:new:name.txt',
    ])

    // Direct parser boundary verification with truncated output failing closed.
    expect(() => parseCombinedDiffTreeRawAndNumstatZ(Buffer.from(':100644'))).toThrow(/Truncated/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('W5: warm RawTreeBaseline detects equal-size rewrite with restored mtime via ctimeNs', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'pact-w5-ctime-')))
  const storage = join(dir, '.pact-storage')
  const signal = new AbortController().signal
  const commitEnv = {
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@pact.local',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@pact.local',
  }
  try {
    await workspaceGitBuffer(['init', '-b', 'main'], dir, signal)
    await writeFile(join(dir, '.gitattributes'), '* text=auto eol=lf\n', 'utf8')
    await writeFile(join(dir, '.gitignore'), '.pact-storage/\n', 'utf8')
    const target = join(dir, 'sample.txt')
    await writeFile(target, 'AAAA\n', 'utf8')
    await workspaceGitBuffer(['add', '.'], dir, signal)
    await workspaceGitBuffer(['commit', '-m', 'init'], dir, signal, { env: commitEnv })

    clearRawBlobCache(dir)
    const meta1 = await verifyGitWorktreeRootWithMetadata(dir, signal, { allowSubdirectory: true })
    const snap1 = await captureTreeSnapshot(dir, storage, signal, {
      ...meta1.verifiedRoot,
      initialHeadCommitOid: meta1.headCommitOid,
    })
    await snap1.cleanup()

    const beforeStat = await lstat(target, { bigint: true })
    // Equal-size overwrite followed by restoring exact atime/mtime leaves mtime unchanged while advancing ctimeNs.
    await writeFile(target, 'BBBB\n', 'utf8')
    const restoredSec = Number(beforeStat.mtimeNs) / 1e9
    await utimes(target, restoredSec, restoredSec)
    const afterStat = await lstat(target, { bigint: true })
    expect(afterStat.size).toBe(beforeStat.size)
    expect(afterStat.ctimeNs).not.toBe(beforeStat.ctimeNs)

    const snap2 = await captureTreeSnapshot(dir, storage, signal, {
      ...meta1.verifiedRoot,
      initialHeadCommitOid: meta1.headCommitOid,
    })
    await snap2.cleanup()
    expect(snap2.treeOid).not.toBe(snap1.treeOid)
    const diff = await diffTrees(dir, snap1.treeOid, snap2.treeOid, signal)
    expect(diff.files.map((f) => f.path)).toEqual(['sample.txt'])
  } finally {
    clearRawBlobCache(dir)
    await rm(dir, { recursive: true, force: true })
  }
})

it('resolves global and XDG core.fileMode, core.symlinks, core.autocrlf, and core.eol with local override precedence', async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'pact-scalar-cfg-')))
  const homeDir = join(base, 'home')
  const xdgDir = join(base, 'xdg')
  const repoDir = join(base, 'repo')
  const prevHome = process.env['HOME']
  const prevXdg = process.env['XDG_CONFIG_HOME']
  const signal = new AbortController().signal
  try {
    await mkdir(join(xdgDir, 'git'), { recursive: true })
    await mkdir(homeDir, { recursive: true })
    await mkdir(repoDir, { recursive: true })
    await workspaceGitBuffer(['init', '-b', 'main'], repoDir, signal)
    await writeFile(
      join(xdgDir, 'git', 'config'),
      '[core]\n\tautocrlf = true\n\teol = lf\n\tfileMode = false\n\tsymlinks = false\n',
      'utf8',
    )
    await writeFile(
      join(homeDir, '.gitconfig'),
      '[core]\n\tautocrlf = input\n\teol = crlf\n',
      'utf8',
    )
    process.env['HOME'] = homeDir
    process.env['XDG_CONFIG_HOME'] = xdgDir

    // Remove git init's auto-written local `core.filemode` so XDG/global `fileMode = false` is tested first.
    await workspaceGitBuffer(
      ['config', '--local', '--unset-all', 'core.filemode'],
      repoDir,
      signal,
      {
        allowedExitCodes: [0, 5],
      },
    )
    await workspaceGitBuffer(
      ['config', '--local', '--unset-all', 'core.ignorecase'],
      repoDir,
      signal,
      {
        allowedExitCodes: [0, 5],
      },
    )
    const fromGlobal = await readEffectiveUncommittedGitConfig(repoDir, signal)
    expect(fromGlobal).toEqual({
      autocrlf: 'input',
      eol: 'crlf',
      fileMode: false,
      ignoreCase: false,
      symlinks: false,
    })

    await workspaceGitBuffer(['config', 'core.symlinks', 'true'], repoDir, signal)
    await workspaceGitBuffer(['config', 'core.filemode', 'true'], repoDir, signal)
    await workspaceGitBuffer(['config', 'core.ignorecase', 'true'], repoDir, signal)
    const withLocalOverride = await readEffectiveUncommittedGitConfig(repoDir, signal)
    expect(withLocalOverride).toEqual({
      autocrlf: 'input',
      eol: 'crlf',
      fileMode: true,
      ignoreCase: true,
      symlinks: true,
    })
  } finally {
    if (prevHome === undefined) delete process.env['HOME']
    else process.env['HOME'] = prevHome
    if (prevXdg === undefined) delete process.env['XDG_CONFIG_HOME']
    else process.env['XDG_CONFIG_HOME'] = prevXdg
    await rm(base, { recursive: true, force: true })
  }
})
