import { app } from 'electron'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, parse, resolve as resolvePath } from 'node:path'

import type { ApplicationIdentity } from '../application-identity'

import { defaultProductPaths, readProductIdentity } from '../product-identity'

export interface RuntimePaths {
  databaseFile: string
  migrationsFolder: string
  workspaceStorageRoot: string
  worktreesRoot?: string
  simulateAppearanceWriteFailure?: boolean
}

const TEST_DATABASE_FILE_ENV = 'PACT_TEST_DB_FILE'
const TEST_APPEARANCE_WRITE_FAILURE_ENV = 'PACT_TEST_APPEARANCE_WRITE_FAILURE'
const ISOLATED_ROOT_ENV = 'PACT_E2E_ROOT'
const WINDOWS_LOCAL_DRIVE_PATH_RE = /^[A-Za-z]:[\\/]/u
const repositoryRoot = resolvePath(__dirname, '../../../..')
const repositoryIdentity = createHash('sha256').update(repositoryRoot).digest('hex')

function canonicalizeWithExistingAncestor(targetPath: string): string {
  const normalized = resolvePath(targetPath)
  const trailing: string[] = []
  let current = normalized
  while (true) {
    try {
      const canonical =
        typeof realpathSync.native === 'function'
          ? realpathSync.native(current)
          : realpathSync(current)
      return trailing.length > 0 ? join(canonical, ...trailing.toReversed()) : canonical
    } catch {
      const parent = dirname(current)
      if (parent === current) return normalized
      trailing.push(basename(current))
      current = parent
    }
  }
}

function isValidWindowsLocalAppData(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim()
  if (!trimmed || !WINDOWS_LOCAL_DRIVE_PATH_RE.test(trimmed)) return undefined
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed.charCodeAt(i) < 32) return undefined
  }
  const segments = trimmed.split(/[\\/]+/u)
  if (segments.includes('..')) return undefined
  const resolved = resolvePath(trimmed)
  if (!WINDOWS_LOCAL_DRIVE_PATH_RE.test(resolved)) return undefined
  if (parse(resolved).root.toLowerCase() === resolved.toLowerCase()) return undefined
  return resolved
}

function windowsPathsOverlap(left: string, right: string): boolean {
  const a = resolvePath(left).toLowerCase()
  const b = resolvePath(right).toLowerCase()
  if (a === b) return true
  const aPrefix = a.endsWith('\\') || a.endsWith('/') ? a : `${a}\\`
  const bPrefix = b.endsWith('\\') || b.endsWith('/') ? b : `${b}\\`
  return b.startsWith(aPrefix) || a.startsWith(bPrefix)
}

export interface ResolveWindowsWorktreesRootOptions {
  readonly platform?: NodeJS.Platform
  readonly appData: string
  readonly localAppDataEnv?: string | undefined
  readonly userData?: string | undefined
  readonly repositoryRootPath?: string | undefined
  readonly executableDir?: string | undefined
  readonly isPackaged: boolean
}

/**
 * Computes a short Windows managed worktrees root (`<localBase>/pact-wt/<instanceTag>`) to avoid
 * `MAX_PATH` (260-char) failures in deep `node_modules` toolchains (`oxlint-tsgolint`, `pnpm`,
 * `esbuild`) while keeping `workspaceStorageRoot` untouched for historical objects/images.
 */
export function resolveWindowsWorktreesRoot(
  options: ResolveWindowsWorktreesRootOptions,
): string | undefined {
  if ((options.platform ?? process.platform) !== 'win32') return undefined
  const resolvedAppData = resolvePath(options.appData)
  let localBase: string
  if (basename(resolvedAppData).toLowerCase() === 'roaming') {
    const validatedLocal = isValidWindowsLocalAppData(options.localAppDataEnv)
    if (!validatedLocal) return undefined
    localBase = validatedLocal
  } else {
    localBase = resolvedAppData
  }

  let instanceTag: string
  if (options.isPackaged) {
    if (!options.userData || !options.executableDir) return undefined
    const userDataKey = resolvePath(options.userData).toLowerCase()
    const hash = createHash('sha256').update(userDataKey).digest('hex').slice(0, 8)
    instanceTag = `p-${hash}`
  } else {
    const repoKey = canonicalizeWithExistingAncestor(
      options.repositoryRootPath ?? repositoryRoot,
    ).toLowerCase()
    const hash = createHash('sha256').update(repoKey).digest('hex').slice(0, 8)
    instanceTag = `d-${hash}`
  }

  const candidate = join(localBase, 'pact-wt', instanceTag)
  if (options.isPackaged && options.executableDir) {
    const canonicalCandidate = canonicalizeWithExistingAncestor(candidate)
    const canonicalExeDir = canonicalizeWithExistingAncestor(options.executableDir)
    if (
      windowsPathsOverlap(candidate, options.executableDir) ||
      windowsPathsOverlap(canonicalCandidate, canonicalExeDir) ||
      windowsPathsOverlap(canonicalCandidate, options.executableDir) ||
      windowsPathsOverlap(candidate, canonicalExeDir)
    ) {
      return undefined
    }
  }
  return candidate
}

let configuredDefaultPaths: ReturnType<typeof defaultProductPaths> | undefined

/** Sole browser-profile owner; local durable paths remain repository compatible. */
export function configureApplicationProfile(identity: ApplicationIdentity): void {
  const root = isolatedRoot()
  if (root) {
    const appData = join(root, 'channel-app-data')
    mkdirSync(appData, { recursive: true, mode: 0o700 })
    app.setPath('appData', appData)
  }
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
    const worktreesRoot = resolveWindowsWorktreesRoot({
      appData: app.getPath('appData'),
      localAppDataEnv: process.env.LOCALAPPDATA,
      userData: app.getPath('userData'),
      executableDir,
      isPackaged: true,
    })
    return {
      databaseFile: join(app.getPath('userData'), 'pact.sqlite'),
      workspaceStorageRoot: join(app.getPath('userData'), 'workspace-versions'),
      ...(worktreesRoot ? { worktreesRoot } : {}),
      migrationsFolder: join(process.resourcesPath, 'persistence-migrations'),
    }
  }

  const worktreesRoot = resolveWindowsWorktreesRoot({
    appData: app.getPath('appData'),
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
    ...(worktreesRoot ? { worktreesRoot } : {}),
    migrationsFolder: join(repositoryRoot, 'packages/persistence/drizzle'),
  }
}
