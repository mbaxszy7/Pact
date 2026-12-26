import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import identities from '../../app-identities.json'
import { resolveApplicationIdentity } from './application-identity'
import { readProductIdentity } from './product-identity'
import {
  configureApplicationProfile,
  resolveRuntimePaths,
  resolveWindowsWorktreesRoot,
  resolveWindowsWorktreesRootCandidates,
  readConfiguredDefaultPaths,
} from './utility-process/runtime-paths'

const native = vi.hoisted(() => ({ packaged: true, root: '', paths: {} as Record<string, string> }))
vi.mock('electron', () => ({
  app: {
    get isPackaged() {
      return native.packaged
    },
    getAppPath: () => native.root,
    getVersion: () => '0.1.0',
    getPath: (name: string) => native.paths[name]!,
    setPath: (name: string, path: string) => {
      native.paths[name] = path
    },
    setAppLogsPath: (path: string) => {
      native.paths.logs = path
    },
  },
}))

beforeEach(() => {
  native.root = mkdtempSync(join(tmpdir(), 'pact-identity-integration-'))
  native.packaged = true
  native.paths = { appData: join(native.root, 'app-data'), temp: join(native.root, 'temp') }
  vi.stubEnv('PACT_E2E_ROOT', undefined)
  vi.stubEnv('PACT_PACKAGE_SMOKE', undefined)
  vi.stubEnv('NODE_ENV', 'development')
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(native.root, { recursive: true, force: true })
})

function metadata(profile: keyof typeof identities) {
  const identity = identities[profile]
  const value = {
    name: identity.packageName,
    productName: identity.name,
    version: '0.1.0',
    pactBuildProfile: profile,
  }
  writeFileSync(join(native.root, 'package.json'), JSON.stringify(value))
  return value
}

for (const profile of ['development-ci', 'production-ci'] as const) {
  it(`resolves ${profile} consistently from the CI producer metadata`, () => {
    const value = metadata(profile)
    const identity = identities[profile]
    const pactDistribution = {
      channel: profile === 'development-ci' ? 'dev' : 'stable',
      appId: identity.appId,
      productName: identity.name,
      smokeProtocolVersion: 2,
      platform: process.platform,
      arch: process.arch,
      sourceSha: 'a'.repeat(40),
      buildNumber: '12',
    }
    // Channel mapping also works without the legacy profile field.
    const { pactBuildProfile: _profile, ...unprofiled } = value
    writeFileSync(
      join(native.root, 'package.json'),
      JSON.stringify({ ...unprofiled, pactDistribution }),
    )
    expect(resolveApplicationIdentity()).toMatchObject({ kind: profile, ...identity })
    expect(readProductIdentity()).toMatchObject({
      productName: identity.name,
      appId: identity.appId,
      channel: pactDistribution.channel,
      sourceSha: pactDistribution.sourceSha,
    })
    configureApplicationProfile(resolveApplicationIdentity())
    const expectedRoot = join(
      native.root,
      'app-data',
      profile === 'development-ci' ? 'Pact Dev' : 'Pact',
    )
    expect(native.paths.userData).toBe(expectedRoot)
    expect(native.paths.sessionData).toBe(join(expectedRoot, 'electron-session'))
    expect(native.paths.logs).toBe(join(expectedRoot, 'logs'))
    expect(readConfiguredDefaultPaths().userData).toBe(expectedRoot)
    writeFileSync(
      join(native.root, 'package.json'),
      JSON.stringify({
        ...value,
        pactBuildProfile: profile === 'development-ci' ? 'production-ci' : 'development-ci',
        pactDistribution,
      }),
    )
    expect(() => resolveApplicationIdentity()).toThrow(/identity|identities/iu)
  })
}

it('rejects invalid macSigning in distribution metadata', () => {
  const value = metadata('production-ci')
  const identity = identities['production-ci']
  writeFileSync(
    join(native.root, 'package.json'),
    JSON.stringify({
      ...value,
      pactDistribution: {
        channel: 'stable',
        appId: identity.appId,
        productName: identity.name,
        smokeProtocolVersion: 2,
        platform: process.platform,
        arch: process.arch,
        sourceSha: 'b'.repeat(40),
        buildNumber: '42',
        macSigning: 'invalid-signing',
      },
    }),
  )
  expect(() => resolveApplicationIdentity()).toThrow(/signing identity is invalid/iu)
})

it.skipIf(process.platform !== 'darwin')(
  'exposes macSigning from distribution metadata on macOS',
  () => {
    const value = metadata('production-ci')
    const identity = identities['production-ci']
    const baseDistribution = {
      channel: 'stable',
      appId: identity.appId,
      productName: identity.name,
      smokeProtocolVersion: 2,
      platform: process.platform,
      arch: process.arch,
      sourceSha: 'b'.repeat(40),
      buildNumber: '42',
    }

    writeFileSync(
      join(native.root, 'package.json'),
      JSON.stringify({
        ...value,
        pactDistribution: { ...baseDistribution, macSigning: 'ad-hoc' },
      }),
    )
    expect(resolveApplicationIdentity().macSigning).toBe('ad-hoc')

    writeFileSync(
      join(native.root, 'package.json'),
      JSON.stringify({
        ...value,
        pactDistribution: { ...baseDistribution, macSigning: 'developer-id' },
      }),
    )
    expect(resolveApplicationIdentity().macSigning).toBe('developer-id')
  },
)

it('retains local Production metadata and its existing default paths', () => {
  metadata('production-local')
  const identity = resolveApplicationIdentity()
  expect(readProductIdentity(identity)).toMatchObject({
    channel: 'stable',
    productName: 'Pact - Production - Local',
    sourceSha: undefined,
  })
  configureApplicationProfile(identity)
  const expected = join(native.root, 'app-data', 'Pact - Production - Local')
  expect(native.paths.userData).toBe(expected)
  expect(native.paths.sessionData).toBe(expected)
  expect(readConfiguredDefaultPaths().userData).toBe(expected)
  expect(existsSync(join(expected, 'pact.sqlite'))).toBe(false)
})

it('preserves local development SQLite and historical object roots', () => {
  native.packaged = false
  const identity = resolveApplicationIdentity()
  configureApplicationProfile(identity)
  expect(native.paths.userData).toMatch(/Pact - Development - Local[/\\][a-f0-9]{64}$/u)
  const paths = resolveRuntimePaths()
  expect(paths.databaseFile).toMatch(/[/\\]\.pact-data[/\\]dev[/\\]pact.sqlite$/u)
  expect(paths.workspaceStorageRoot).toMatch(
    /[/\\]Pact[/\\]workspace-versions-development[/\\][a-f0-9]{64}$/u,
  )
})

it('keeps fixture profiles private before creating normal channel paths', () => {
  native.packaged = false
  const rootPath = join(native.root, 'fixture')
  for (const name of ['electron-profile', 'electron-session', 'tmp'])
    mkdirSync(join(rootPath, name), { recursive: true })
  const root = realpathSync(rootPath)
  vi.stubEnv('PACT_E2E_ROOT', root)
  configureApplicationProfile(resolveApplicationIdentity())
  expect(native.paths.userData).toBe(join(root, 'electron-profile'))
  expect(native.paths.sessionData).toBe(join(root, 'electron-session'))
  expect(existsSync(join(native.root, 'app-data'))).toBe(false)
  const isolatedPaths = resolveRuntimePaths()
  expect(isolatedPaths.databaseFile).toBe(join(root, 'pact.sqlite'))
  expect(isolatedPaths.worktreesRoot).toBeUndefined()
})

it('computes short Windows worktreesRoot cleanly with safety guards and leaves non-Windows unchanged', () => {
  expect(
    resolveWindowsWorktreesRoot({
      platform: 'darwin',
      appData: '/Users/dev/Library/Application Support',
      isPackaged: false,
    }),
  ).toBeUndefined()

  const devWinRoot = resolveWindowsWorktreesRoot({
    platform: 'win32',
    appData: 'C:\\Users\\alice\\AppData\\Roaming',
    localAppDataEnv: 'C:\\Users\\alice\\AppData\\Local',
    repositoryRootPath: 'C:\\git-repos\\Pact-public',
    isPackaged: false,
  })
  const devWinRootLower = resolveWindowsWorktreesRoot({
    platform: 'win32',
    appData: 'C:\\Users\\alice\\AppData\\Roaming',
    localAppDataEnv: 'C:\\Users\\alice\\AppData\\Local',
    repositoryRootPath: 'c:\\git-repos\\pact-public',
    isPackaged: false,
  })
  expect(devWinRoot).toMatch(/^C:\\Users\\alice\\AppData\\Local\\pact-wt\\d-[a-f0-9]{8}$/u)
  expect(devWinRoot).toBe(devWinRootLower)

  // Missing or invalid LOCALAPPDATA under Roaming must return undefined instead of guessing
  expect(
    resolveWindowsWorktreesRoot({
      platform: 'win32',
      appData: 'C:\\Users\\alice\\AppData\\Roaming',
      localAppDataEnv: '\\\\server\\share\\Local',
      repositoryRootPath: 'C:\\git-repos\\Pact-public',
      isPackaged: false,
    }),
  ).toBeUndefined()
  expect(
    resolveWindowsWorktreesRoot({
      platform: 'win32',
      appData: 'C:\\Users\\alice\\AppData\\Roaming',
      localAppDataEnv: 'C:\\',
      repositoryRootPath: 'C:\\git-repos\\Pact-public',
      isPackaged: false,
    }),
  ).toBeUndefined()

  // Distinct packaged profiles get distinct short roots without spaces
  const prodLocal = resolveWindowsWorktreesRoot({
    platform: 'win32',
    appData: 'C:\\Users\\alice\\AppData\\Roaming',
    localAppDataEnv: 'C:\\Users\\alice\\AppData\\Local',
    userData: 'C:\\Users\\alice\\AppData\\Roaming\\Pact - Production - Local',
    executableDir: 'C:\\Users\\alice\\AppData\\Local\\Programs\\Pact',
    isPackaged: true,
  })
  const prodCi = resolveWindowsWorktreesRoot({
    platform: 'win32',
    appData: 'C:\\Users\\alice\\AppData\\Roaming',
    localAppDataEnv: 'C:\\Users\\alice\\AppData\\Local',
    userData: 'C:\\Users\\alice\\AppData\\Roaming\\Pact',
    executableDir: 'C:\\Users\\alice\\AppData\\Local\\Programs\\Pact',
    isPackaged: true,
  })
  expect(prodLocal).toMatch(/^C:\\Users\\alice\\AppData\\Local\\pact-wt\\p-[a-f0-9]{8}$/u)
  expect(prodCi).toMatch(/^C:\\Users\\alice\\AppData\\Local\\pact-wt\\p-[a-f0-9]{8}$/u)
  expect(prodLocal).not.toBe(prodCi)
  expect(prodLocal).not.toContain(' ')

  // Guard against NSIS installer directory overlap, missing executableDir, and parent junction overlap
  expect(
    resolveWindowsWorktreesRoot({
      platform: 'win32',
      appData: 'C:\\Users\\alice\\AppData\\Roaming',
      localAppDataEnv: 'C:\\Users\\alice\\AppData\\Local',
      userData: 'C:\\Users\\alice\\AppData\\Roaming\\Pact',
      executableDir: 'C:\\Users\\alice\\AppData\\Local\\pact-wt',
      isPackaged: true,
    }),
  ).toBeUndefined()
  expect(
    resolveWindowsWorktreesRoot({
      platform: 'win32',
      appData: 'C:\\Users\\alice\\AppData\\Roaming',
      localAppDataEnv: 'C:\\Users\\alice\\AppData\\Local',
      userData: 'C:\\Users\\alice\\AppData\\Roaming\\Pact',
      isPackaged: true,
    }),
  ).toBeUndefined()

  const fakeLocalDir = join(native.root, 'fake-local')
  const containedInstallDir = join(fakeLocalDir, 'install-dir')
  const otherInstallDir = join(native.root, 'other-install-dir')
  const outsideTargetDir = join(native.root, 'outside-target')
  const escapingAppData = join(native.root, 'escaping-local')
  mkdirSync(containedInstallDir, { recursive: true })
  mkdirSync(otherInstallDir, { recursive: true })
  mkdirSync(outsideTargetDir, { recursive: true })
  mkdirSync(escapingAppData, { recursive: true })
  symlinkSync(
    containedInstallDir,
    join(fakeLocalDir, 'pact-wt'),
    process.platform === 'win32' ? 'junction' : 'dir',
  )
  symlinkSync(
    outsideTargetDir,
    join(escapingAppData, 'pact-wt'),
    process.platform === 'win32' ? 'junction' : 'dir',
  )
  expect(
    resolveWindowsWorktreesRoot({
      platform: 'win32',
      appData: fakeLocalDir,
      userData: 'C:\\Users\\alice\\AppData\\Roaming\\Pact',
      executableDir: containedInstallDir,
      isPackaged: true,
    }),
  ).toBeUndefined()
  expect(
    resolveWindowsWorktreesRoot({
      platform: 'win32',
      appData: fakeLocalDir,
      userData: 'C:\\Users\\alice\\AppData\\Roaming\\Pact',
      executableDir: otherInstallDir,
      isPackaged: true,
    }),
  ).toBeDefined()
  // Non-Roaming appData must never escape via a symlinked pact-wt directory
  expect(
    resolveWindowsWorktreesRoot({
      platform: 'win32',
      appData: escapingAppData,
      userData: 'C:\\Users\\alice\\AppData\\Roaming\\Pact',
      executableDir: otherInstallDir,
      isPackaged: true,
    }),
  ).toBeUndefined()

  // Ordered candidates: prefer %USERPROFILE%\pact-wt\<tag>, fall back to %LOCALAPPDATA%\pact-wt\<tag>
  const prodCiCandidates = resolveWindowsWorktreesRootCandidates({
    platform: 'win32',
    appData: 'C:\\Users\\alice\\AppData\\Roaming',
    homeDir: 'C:\\Users\\alice',
    localAppDataEnv: 'C:\\Users\\alice\\AppData\\Local',
    identityKind: 'production-ci',
    userData: 'C:\\Users\\alice\\AppData\\Roaming\\Pact',
    executableDir: 'C:\\Users\\alice\\AppData\\Local\\Programs\\Pact',
    isPackaged: true,
  })
  expect(prodCiCandidates).toEqual([
    'C:\\Users\\alice\\pact-wt\\p',
    'C:\\Users\\alice\\AppData\\Local\\pact-wt\\p',
  ])

  // Tag `p` is reserved strictly for production-ci with canonical Roaming\Pact userData
  const prodLocalCandidates = resolveWindowsWorktreesRootCandidates({
    platform: 'win32',
    appData: 'C:\\Users\\alice\\AppData\\Roaming',
    homeDir: 'C:\\Users\\alice',
    localAppDataEnv: 'C:\\Users\\alice\\AppData\\Local',
    identityKind: 'production-local',
    userData: 'C:\\Users\\alice\\AppData\\Roaming\\Pact',
    executableDir: 'C:\\Users\\alice\\AppData\\Local\\Programs\\Pact',
    isPackaged: true,
  })
  expect(prodLocalCandidates[0]).toMatch(/^C:\\Users\\alice\\pact-wt\\p-[a-f0-9]{8}$/u)
  expect(prodLocalCandidates[1]).toMatch(
    /^C:\\Users\\alice\\AppData\\Local\\pact-wt\\p-[a-f0-9]{8}$/u,
  )

  const customProfileCiCandidates = resolveWindowsWorktreesRootCandidates({
    platform: 'win32',
    appData: 'C:\\Users\\alice\\AppData\\Roaming',
    homeDir: 'C:\\Users\\alice',
    localAppDataEnv: 'C:\\Users\\alice\\AppData\\Local',
    identityKind: 'production-ci',
    userData: 'C:\\Users\\alice\\AppData\\Roaming\\Pact-Custom',
    executableDir: 'C:\\Users\\alice\\AppData\\Local\\Programs\\Pact',
    isPackaged: true,
  })
  expect(customProfileCiCandidates[0]).toMatch(/^C:\\Users\\alice\\pact-wt\\p-[a-f0-9]{8}$/u)

  // Invalid homeDir or executable overlap skips first candidate and keeps LOCALAPPDATA fallback
  const fallbackCandidates = resolveWindowsWorktreesRootCandidates({
    platform: 'win32',
    appData: 'C:\\Users\\alice\\AppData\\Roaming',
    homeDir: '\\\\server\\share\\alice',
    localAppDataEnv: 'C:\\Users\\alice\\AppData\\Local',
    identityKind: 'production-ci',
    userData: 'C:\\Users\\alice\\AppData\\Roaming\\Pact',
    executableDir: 'C:\\Users\\alice\\AppData\\Local\\Programs\\Pact',
    isPackaged: true,
  })
  expect(fallbackCandidates).toEqual(['C:\\Users\\alice\\AppData\\Local\\pact-wt\\p'])

  const exeOverlapFallback = resolveWindowsWorktreesRootCandidates({
    platform: 'win32',
    appData: 'C:\\Users\\alice\\AppData\\Roaming',
    homeDir: 'C:\\Users\\alice',
    localAppDataEnv: 'C:\\Users\\alice\\AppData\\Local',
    identityKind: 'production-ci',
    userData: 'C:\\Users\\alice\\AppData\\Roaming\\Pact',
    executableDir: 'C:\\Users\\alice\\pact-wt',
    isPackaged: true,
  })
  expect(exeOverlapFallback).toEqual(['C:\\Users\\alice\\AppData\\Local\\pact-wt\\p'])

  // Non-Roaming appData must never receive the reserved 'p' tag even with production-ci + <appData>\Pact
  const nonRoamingCiCandidates = resolveWindowsWorktreesRootCandidates({
    platform: 'win32',
    appData: 'C:\\Sandbox\\AppData',
    identityKind: 'production-ci',
    userData: 'C:\\Sandbox\\AppData\\Pact',
    executableDir: 'C:\\Program Files\\Pact',
    isPackaged: true,
  })
  expect(nonRoamingCiCandidates).toHaveLength(1)
  expect(nonRoamingCiCandidates[0]).toMatch(/^C:\\Sandbox\\AppData\\pact-wt\\p-[a-f0-9]{8}$/u)

  // Non-Roaming test appData stays hermetically inside appData
  const sandboxRoot = resolveWindowsWorktreesRoot({
    platform: 'win32',
    appData: join(native.root, 'app-data'),
    localAppDataEnv: 'C:\\Users\\alice\\AppData\\Local',
    repositoryRootPath: 'C:\\git-repos\\Pact-public',
    isPackaged: false,
  })
  expect(sandboxRoot).toBeDefined()
  expect(sandboxRoot!.startsWith(join(native.root, 'app-data'))).toBe(true)
})

it.skipIf(process.platform !== 'win32')(
  'blocks Roaming LOCALAPPDATA junction overlap with executableDir on Windows',
  () => {
    const realInstallDir = join(native.root, 'install-dir')
    const otherInstallDir = join(native.root, 'other-install-dir')
    const fakeLocalDir = join(native.root, 'fake-local')
    mkdirSync(realInstallDir, { recursive: true })
    mkdirSync(otherInstallDir, { recursive: true })
    mkdirSync(fakeLocalDir, { recursive: true })
    symlinkSync(realInstallDir, join(fakeLocalDir, 'pact-wt'), 'junction')
    expect(
      resolveWindowsWorktreesRoot({
        platform: 'win32',
        appData: 'C:\\Users\\alice\\AppData\\Roaming',
        localAppDataEnv: fakeLocalDir,
        userData: 'C:\\Users\\alice\\AppData\\Roaming\\Pact',
        executableDir: realInstallDir,
        isPackaged: true,
      }),
    ).toBeUndefined()
    expect(
      resolveWindowsWorktreesRoot({
        platform: 'win32',
        appData: 'C:\\Users\\alice\\AppData\\Roaming',
        localAppDataEnv: fakeLocalDir,
        userData: 'C:\\Users\\alice\\AppData\\Roaming\\Pact',
        executableDir: otherInstallDir,
        isPackaged: true,
      }),
    ).toBeDefined()
  },
)
