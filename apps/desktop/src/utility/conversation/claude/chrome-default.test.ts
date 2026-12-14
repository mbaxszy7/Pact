import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  buildClaudeChromeProcessEnv,
  CLAUDE_IN_CHROME_EXTENSION_ID,
  peekCachedClaudeInChromeEnabled,
  resetClaudeInChromeExtensionCacheForTests,
  resolveClaudeInChromeLaunch,
} from './chrome-default'

describe('resolveClaudeInChromeLaunch', () => {
  const tempDirs: string[] = []

  const makeTempDir = async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pact-claude-chrome-'))
    tempDirs.push(dir)
    return dir
  }

  afterEach(async () => {
    resetClaudeInChromeExtensionCacheForTests()
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  it('returns isolated disabled mode when allowChrome is false and strips inherited CFC env vars', async () => {
    const home = await makeTempDir()
    await writeFile(
      join(home, '.claude.json'),
      JSON.stringify({ claudeInChromeDefaultEnabled: true }),
    )
    const resolution = await resolveClaudeInChromeLaunch({
      allowChrome: false,
      homeDir: home,
      env: { CLAUDE_CODE_ENABLE_CFC: '1' },
      platform: 'darwin',
    })
    expect(resolution).toEqual({ enabled: false, mode: 'isolated', confirmed: true })

    const basePosix = { PATH: '/usr/bin', CLAUDE_CODE_ENABLE_CFC: '1' }
    const isolatedPosix = buildClaudeChromeProcessEnv(basePosix, resolution, 'darwin')
    expect(isolatedPosix).toEqual({ PATH: '/usr/bin', CLAUDE_CODE_ENABLE_CFC: '0' })
    expect(basePosix.CLAUDE_CODE_ENABLE_CFC).toBe('1')

    const baseWin = {
      PATH: 'C:\\Windows',
      Claude_Code_Enable_Cfc: '1',
      claude_code_enable_cfc: '1',
    }
    const isolatedWin = buildClaudeChromeProcessEnv(baseWin, resolution, 'win32')
    expect(isolatedWin).toEqual({ PATH: 'C:\\Windows', CLAUDE_CODE_ENABLE_CFC: '0' })
    expect(baseWin.Claude_Code_Enable_Cfc).toBe('1')
  })

  it('respects explicit CLAUDE_CODE_ENABLE_CFC env (case-insensitive on win32) in inherit mode', async () => {
    const home = await makeTempDir()
    await writeFile(
      join(home, '.claude.json'),
      JSON.stringify({ claudeInChromeDefaultEnabled: true }),
    )

    const off = await resolveClaudeInChromeLaunch({
      allowChrome: true,
      homeDir: home,
      env: { Claude_Code_Enable_Cfc: '0' },
      platform: 'win32',
    })
    expect(off).toEqual({ enabled: false, mode: 'inherit', confirmed: true })
    expect(
      buildClaudeChromeProcessEnv({ Claude_Code_Enable_Cfc: '0' }, off, 'win32'),
    ).toBeUndefined()

    const on = await resolveClaudeInChromeLaunch({
      allowChrome: true,
      homeDir: home,
      env: { Claude_Code_Enable_Cfc: '1' },
      platform: 'win32',
    })
    expect(on).toEqual({ enabled: true, mode: 'inherit', confirmed: true })
    expect(
      buildClaudeChromeProcessEnv({ Claude_Code_Enable_Cfc: '1' }, on, 'win32'),
    ).toBeUndefined()
  })

  it('enables Chrome via CLAUDE_CODE_ENABLE_CFC=1 when claudeInChromeDefaultEnabled is true in .claude.json', async () => {
    const home = await makeTempDir()
    await writeFile(
      join(home, '.claude.json'),
      JSON.stringify({ claudeInChromeDefaultEnabled: true }),
    )

    const resolution = await resolveClaudeInChromeLaunch({
      allowChrome: true,
      homeDir: home,
      env: {},
      platform: 'darwin',
    })
    expect(resolution).toEqual({ enabled: true, mode: 'auto_enable', confirmed: true })
    expect(buildClaudeChromeProcessEnv({ PATH: '/usr/bin' }, resolution, 'darwin')).toEqual({
      PATH: '/usr/bin',
      CLAUDE_CODE_ENABLE_CFC: '1',
    })
    expect(
      peekCachedClaudeInChromeEnabled({
        allowChrome: true,
        homeDir: home,
        env: {},
        platform: 'darwin',
      }),
    ).toBe(true)
  })

  it('immediately honors explicit opt-out without waiting for TTL and fails closed on malformed .claude.json even when extension is installed', async () => {
    const home = await makeTempDir()
    await mkdir(
      join(
        home,
        'Library',
        'Application Support',
        'Google',
        'Chrome',
        'Default',
        'Extensions',
        CLAUDE_IN_CHROME_EXTENSION_ID,
      ),
      { recursive: true },
    )

    const baseNow = 1_700_000_000_000
    await writeFile(
      join(home, '.claude.json'),
      JSON.stringify({ claudeInChromeDefaultEnabled: true }),
    )
    expect(
      await resolveClaudeInChromeLaunch({
        allowChrome: true,
        homeDir: home,
        env: {},
        platform: 'darwin',
        now: () => baseNow,
      }),
    ).toEqual({ enabled: true, mode: 'auto_enable', confirmed: true })
    // Snapshot remains valid past slow send-prep windows (30s < 60s TTL).
    expect(
      peekCachedClaudeInChromeEnabled({
        allowChrome: true,
        homeDir: home,
        env: {},
        platform: 'darwin',
        now: () => baseNow + 30_000,
      }),
    ).toBe(true)

    // Opting out takes effect immediately on the very next normal launch without waiting for TTL.
    await writeFile(
      join(home, '.claude.json'),
      JSON.stringify({ claudeInChromeDefaultEnabled: false }),
    )
    expect(
      await resolveClaudeInChromeLaunch({
        allowChrome: true,
        homeDir: home,
        env: {},
        platform: 'darwin',
      }),
    ).toEqual({ enabled: false, mode: 'inherit', confirmed: true })
    expect(
      peekCachedClaudeInChromeEnabled({
        allowChrome: true,
        homeDir: home,
        env: {},
        platform: 'darwin',
      }),
    ).toBe(false)

    await writeFile(join(home, '.claude.json'), '{not-valid-json')
    expect(
      await resolveClaudeInChromeLaunch({
        allowChrome: true,
        homeDir: home,
        env: {},
        platform: 'darwin',
      }),
    ).toEqual({ enabled: false, mode: 'inherit', confirmed: true })
    expect(
      peekCachedClaudeInChromeEnabled({
        allowChrome: true,
        homeDir: home,
        env: {},
        platform: 'darwin',
      }),
    ).toBe(false)
  })

  it('auto-detects the official Chrome extension in Chromium profiles when .claude.json has no explicit preference', async () => {
    const home = await makeTempDir()
    const cwd = await makeTempDir()
    const localAppData = join(home, 'AppData', 'Local')
    await mkdir(
      join(
        localAppData,
        'Microsoft',
        'Edge',
        'User Data',
        'Profile 2',
        'Extensions',
        CLAUDE_IN_CHROME_EXTENSION_ID,
      ),
      { recursive: true },
    )

    expect(
      await resolveClaudeInChromeLaunch({
        allowChrome: true,
        cwd,
        homeDir: home,
        env: { LOCALAPPDATA: localAppData },
        platform: 'win32',
      }),
    ).toEqual({ enabled: true, mode: 'auto_enable', confirmed: true })

    // Relative CLAUDE_CONFIG_DIR resolved against cwd overrides default home config.
    const relConfig = join(cwd, 'custom-claude')
    await mkdir(relConfig, { recursive: true })
    await writeFile(
      join(relConfig, '.claude.json'),
      JSON.stringify({ claudeInChromeDefaultEnabled: false }),
    )
    expect(
      await resolveClaudeInChromeLaunch({
        allowChrome: true,
        cwd,
        homeDir: home,
        env: { LOCALAPPDATA: localAppData, CLAUDE_CONFIG_DIR: 'custom-claude' },
        platform: 'win32',
      }),
    ).toEqual({ enabled: false, mode: 'inherit', confirmed: true })
  })

  it('stays disabled when neither .claude.json nor the browser extension is present, and fails closed unconfirmed when aborted', async () => {
    const home = await makeTempDir()
    expect(
      await resolveClaudeInChromeLaunch({
        allowChrome: true,
        homeDir: home,
        env: {},
        platform: 'linux',
      }),
    ).toEqual({ enabled: false, mode: 'inherit', confirmed: true })

    await writeFile(
      join(home, '.claude.json'),
      JSON.stringify({ claudeInChromeDefaultEnabled: true }),
    )
    const abort = new AbortController()
    abort.abort()
    expect(
      await resolveClaudeInChromeLaunch({
        allowChrome: true,
        homeDir: home,
        env: {},
        platform: 'linux',
        signal: abort.signal,
      }),
    ).toEqual({ enabled: false, mode: 'inherit', confirmed: false })
  })
})
