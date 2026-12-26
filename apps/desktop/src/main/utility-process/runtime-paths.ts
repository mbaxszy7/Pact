import { app } from 'electron'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, realpathSync } from 'node:fs'
import {
  type PlatformPath,
  basename,
  dirname,
  isAbsolute,
  join,
  posix,
  resolve as resolvePath,
  win32,
} from 'node:path'

import type { ApplicationIdentity } from '../application-identity'

import { defaultProductPaths, readProductIdentity } from '../product-identity'

export interface RuntimePaths {
  databaseFile: string
  migrationsFolder: string
  workspaceStorageRoot: string
  worktreesRoot?: string
  worktreesRootCandidates?: string[]
  simulateAppearanceWriteFailure?: boolean
}

const TEST_DATABASE_FILE_ENV = 'PACT_TEST_DB_FILE'
const TEST_APPEARANCE_WRITE_FAILURE_ENV = 'PACT_TEST_APPEARANCE_WRITE_FAILURE'
const ISOLATED_ROOT_ENV = 'PACT_E2E_ROOT'
const WINDOWS_LOCAL_DRIVE_PATH_RE = /^[A-Za-z]:[\\/]/u
const repositoryRoot = resolvePath(__dirname, '../../../..')
const repositoryIdentity = createHash('sha256').update(repositoryRoot).digest('hex')

function isWindowsFormattedPath(targetPath: string): boolean {
  return (
    process.platform === 'win32' ||
    WINDOWS_LOCAL_DRIVE_PATH_RE.test(targetPath) ||
    targetPath.startsWith('\\\\')
  )
}

function pathApiFor(targetPath: string): PlatformPath {
  return isWindowsFormattedPath(targetPath) ? win32 : posix
}

function canonicalizeWithExistingAncestor(targetPath: string): string {
  const isWindowsPath = isWindowsFormattedPath(targetPath)
  const pathApi = isWindowsPath ? win32 : posix
  const normalized = pathApi.resolve(targetPath)
  if (process.platform !== 'win32' && isWindowsPath) {
    return normalized
  }
  const trailing: string[] = []
  let current = normalized
  while (true) {
    try {
      const canonical =
        typeof realpathSync.native === 'function'
          ? realpathSync.native(current)
          : realpathSync(current)
      return trailing.length > 0 ? pathApi.join(canonical, ...trailing.toReversed()) : canonical
    } catch {
      const parent = pathApi.dirname(current)
      if (parent === current) return normalized
      trailing.push(pathApi.basename(current))
      current = parent
    }
  }
}

function validatedWindowsDirectory(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim()
  if (!trimmed || raw !== trimmed || !WINDOWS_LOCAL_DRIVE_PATH_RE.test(trimmed)) return undefined
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed.charCodeAt(i) < 32) return undefined
  }
  const segments = trimmed.split(/[\\/]+/u)
  if (
    segments
      .slice(1)
      .some(
        (part) =>
          /[<>:"|?*]|[. ]$/u.test(part) ||
          /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part),
      )
  )
    return undefined
  const resolved = win32.resolve(trimmed)
  if (!WINDOWS_LOCAL_DRIVE_PATH_RE.test(resolved)) return undefined
  if (win32.parse(resolved).root.toLowerCase() === resolved.toLowerCase()) return undefined
  return resolved
}

function windowsPathsOverlap(left: string, right: string): boolean {
  const a = pathApiFor(left).resolve(left).replaceAll('/', '\\').toLowerCase()
  const b = pathApiFor(right).resolve(right).replaceAll('/', '\\').toLowerCase()
  if (a === b) return true
  const aPrefix = a.endsWith('\\') ? a : `${a}\\`
  const bPrefix = b.endsWith('\\') ? b : `${b}\\`
  return b.startsWith(aPrefix) || a.startsWith(bPrefix)
}

export interface ResolveWindowsWorktreesRootOptions {
  readonly platform?: NodeJS.Platform
  readonly appData: string
  readonly homeDir?: string | undefined
  readonly identityKind?: ApplicationIdentity['kind'] | undefined
  readonly localAppDataEnv?: string | undefined
  readonly userData?: string | undefined
  readonly repositoryRootPath?: string | undefined
  readonly executableDir?: string | undefined
  readonly isPackaged: boolean
}

// Main validates launch paths. Utility probes the ordered candidates before creating checkouts.
export function resolveWindowsWorktreesRootCandidates(
  options: ResolveWindowsWorktreesRootOptions,
): string[] {
  if ((options.platform ?? process.platform) !== 'win32') return []
  const api = pathApiFor(options.appData)
  const appData = api.resolve(options.appData)
  const roaming = api.basename(appData).toLowerCase() === 'roaming'
  const bases = roaming
    ? [
        validatedWindowsDirectory(options.homeDir),
        validatedWindowsDirectory(options.localAppDataEnv),
      ]
    : [appData]

  let tag: string
  if (options.isPackaged) {
    if (!options.userData || !options.executableDir) return []
    const profile = canonicalizeWithExistingAncestor(options.userData).toLowerCase()
    const standard = api.join(appData, 'Pact')
    tag =
      roaming &&
      options.identityKind === 'production-ci' &&
      pathApiFor(options.userData).resolve(options.userData).toLowerCase() ===
        standard.toLowerCase() &&
      profile === api.join(canonicalizeWithExistingAncestor(appData), 'Pact').toLowerCase()
        ? 'p'
        : `p-${createHash('sha256').update(profile).digest('hex').slice(0, 8)}`
  } else {
    const repo = canonicalizeWithExistingAncestor(options.repositoryRootPath ?? repositoryRoot)
    tag = `d-${createHash('sha256').update(repo.toLowerCase()).digest('hex').slice(0, 8)}`
  }
  const candidates: string[] = []
  for (const base of bases) {
    if (!base) continue
    const candidate = pathApiFor(base).join(base, 'pact-wt', tag)
    const canonical = canonicalizeWithExistingAncestor(candidate)
    if (candidate.length > 4096 || (roaming && !validatedWindowsDirectory(canonical))) continue
    if (!roaming) {
      const rel = api.relative(canonicalizeWithExistingAncestor(appData), canonical)
      if (!rel || rel === '..' || rel.startsWith(`..${api.sep}`) || api.isAbsolute(rel)) continue
    }
    const exe = options.executableDir
    if (
      exe &&
      [exe, canonicalizeWithExistingAncestor(exe)].some(
        (dir) => windowsPathsOverlap(candidate, dir) || windowsPathsOverlap(canonical, dir),
      )
    )
      continue
    if (!candidates.some((path) => path.toLowerCase() === candidate.toLowerCase()))
      candidates.push(candidate)
  }
  return candidates
}

export function resolveWindowsWorktreesRoot(
  options: ResolveWindowsWorktreesRootOptions,
): string | undefined {
  return resolveWindowsWorktreesRootCandidates(options)[0]
}

let configuredIdentityKind: ApplicationIdentity['kind'] | undefined
let configuredDefaultPaths: ReturnType<typeof defaultProductPaths> | undefined

/** Sole browser-profile owner; local durable paths remain repository compatible. */
export function configureApplicationProfile(identity: ApplicationIdentity): void {
  const root = isolatedRoot()
  if (root) {
    const appData = join(root, 'channel-app-data')
    mkdirSync(appData, { recursive: true, mode: 0o700 })
    app.setPath('appData', appData)
  }
  configuredIdentityKind = identity.kind
  const paths = defaultProductPaths(readProductIdentity(identity), repositoryIdentity)
  mkdirSync(paths.sessionData, { recursive: true, mode: 0o700 })
  app.setPath('userData', paths.userData)
  app.setPath('sessionData', paths.sessionData)
  app.setAppLogsPath(paths.logs)
  configuredDefaultPaths = {
    userData: app.getPath('userData'),
    sessionData: app.getPath('sessionData'),
    logs: app.getPath('logs'),
  }
  if (
    root &&
    !(
      process.env.PACT_PACKAGE_SMOKE === '1' &&
      process.env.PACT_PACKAGE_SMOKE_PHASE === 'production-paths'
    )
  )
    configureIsolatedProfile()
}

export function readConfiguredDefaultPaths(): ReturnType<typeof defaultProductPaths> {
  if (!configuredDefaultPaths) throw new Error('Product paths have not been configured.')
  return configuredDefaultPaths
}

/** Data location only: isolated launches retain the normal IPC, permissions and runtime. */
function configureIsolatedProfile(): void {
  const root = isolatedRoot()
  if (!root) return
  app.setPath('userData', realpathSync(join(root, 'electron-profile')))
  app.setPath('sessionData', realpathSync(join(root, 'electron-session')))
  app.setPath('temp', realpathSync(join(root, 'tmp')))
}

function isolatedRoot(): string | undefined {
  const supplied = process.env[ISOLATED_ROOT_ENV]
  if (supplied === undefined) return undefined
  if (!supplied || !isAbsolute(supplied)) {
    throw new Error(`${ISOLATED_ROOT_ENV} must name an existing absolute private directory.`)
  }
  return realpathSync(supplied)
}

export function resolveRuntimePaths(): RuntimePaths {
  const root = isolatedRoot()
  if (root) {
    const databaseFile = join(root, 'pact.sqlite')
    const override = process.env[TEST_DATABASE_FILE_ENV]
    if (override && realpathSync(dirname(override)) !== root) {
      throw new Error('An isolated launch cannot select a database outside its private directory.')
    }
    if (override && basename(override) !== 'pact.sqlite') {
      throw new Error('An isolated launch cannot select a different database file.')
    }
    return {
      databaseFile,
      workspaceStorageRoot: join(root, 'workspace-versions'),
      migrationsFolder: app.isPackaged
        ? join(process.resourcesPath, 'persistence-migrations')
        : join(repositoryRoot, 'packages/persistence/drizzle'),
      ...(process.env.NODE_ENV === 'test' && !app.isPackaged
        ? {
            simulateAppearanceWriteFailure: process.env[TEST_APPEARANCE_WRITE_FAILURE_ENV] === '1',
          }
        : {}),
    }
  }

  if (process.env.NODE_ENV === 'test' && !app.isPackaged) {
    const testDatabaseFile = process.env[TEST_DATABASE_FILE_ENV]
    if (testDatabaseFile && !isAbsolute(testDatabaseFile)) {
      throw new Error(`${TEST_DATABASE_FILE_ENV} must be an absolute path during Electron tests.`)
    }

    return {
      databaseFile: testDatabaseFile ?? ':memory:',
      workspaceStorageRoot: testDatabaseFile
        ? join(dirname(testDatabaseFile), 'workspace-versions')
        : join(app.getPath('temp'), `pact-workspace-memory-${randomUUID()}`),
      migrationsFolder: join(repositoryRoot, 'packages/persistence/drizzle'),
      simulateAppearanceWriteFailure: process.env[TEST_APPEARANCE_WRITE_FAILURE_ENV] === '1',
    }
  }

  if (app.isPackaged) {
    let executableDir: string | undefined
    try {
      const exePath = app.getPath('exe')
      if (typeof exePath === 'string' && exePath) executableDir = dirname(exePath)
    } catch {
      executableDir = undefined
    }
    const worktreesRootCandidates = resolveWindowsWorktreesRootCandidates({
      appData: app.getPath('appData'),
      homeDir: process.platform === 'win32' ? app.getPath('home') : undefined,
      identityKind: configuredIdentityKind,
      localAppDataEnv: process.env.LOCALAPPDATA,
      userData: app.getPath('userData'),
      executableDir,
      isPackaged: true,
    })
    return {
      databaseFile: join(app.getPath('userData'), 'pact.sqlite'),
      workspaceStorageRoot: join(app.getPath('userData'), 'workspace-versions'),
      ...(worktreesRootCandidates[0]
        ? { worktreesRoot: worktreesRootCandidates[0], worktreesRootCandidates }
        : {}),
      migrationsFolder: join(process.resourcesPath, 'persistence-migrations'),
    }
  }

  const worktreesRootCandidates = resolveWindowsWorktreesRootCandidates({
    appData: app.getPath('appData'),
    homeDir: process.platform === 'win32' ? app.getPath('home') : undefined,
    identityKind: configuredIdentityKind,
    localAppDataEnv: process.env.LOCALAPPDATA,
    repositoryRootPath: repositoryRoot,
    isPackaged: false,
  })
  return {
    databaseFile: join(repositoryRoot, '.pact-data/dev/pact.sqlite'),
    workspaceStorageRoot: join(
      // Existing development image/file references use this historical object root.
      app.getPath('appData'),
      'Pact',
      'workspace-versions-development',
      repositoryIdentity,
    ),
    ...(worktreesRootCandidates[0]
      ? { worktreesRoot: worktreesRootCandidates[0], worktreesRootCandidates }
      : {}),
    migrationsFolder: join(repositoryRoot, 'packages/persistence/drizzle'),
  }
}
