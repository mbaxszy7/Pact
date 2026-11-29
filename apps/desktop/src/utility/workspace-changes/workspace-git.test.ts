import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'

import {
  CancellableSemaphore,
  isPathInsideRoot,
  readRepoDriverDisableArgs,
  workspaceGit,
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

it('treats double-dot-prefixed subdirectories as inside root while rejecting parent escapes', () => {
  expect(isPathInsideRoot('/repo/..cache/git', '/repo')).toBe(true)
  expect(isPathInsideRoot('/repo', '/repo')).toBe(true)
  expect(isPathInsideRoot('/repo/../outside/git', '/repo')).toBe(false)
  expect(isPathInsideRoot('/other/git', '/repo')).toBe(false)
})
