import type { BigIntStats } from 'node:fs'

import { spawn } from 'node:child_process'
import {
  chmodSync,
  constants as fsConstants,
  createWriteStream,
  lstatSync,
  rmdirSync,
  unlinkSync,
} from 'node:fs'
import {
  access,
  chmod,
  lstat,
  mkdtemp,
  open,
  readFile,
  realpath,
  rmdir,
  stat,
  unlink,
} from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import {
  basename,
  delimiter,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve as resolvePath,
} from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'

import { WORKSPACE_FILE_BYTES, WORKSPACE_OPERATION_TIMEOUT_MS } from '@pact/contracts'

const DEFAULT_OUTPUT_BYTES = 128 * 1024
const STDERR_BYTES = 16 * 1024
const EXIT_GRACE_MS = 1_000
const EXIT_CONFIRM_MS = 1_000
const PIPE_DRAIN_GRACE_MS = 500
const MAX_GIT_CHILDREN = 5
const MAX_GIT_WAITERS = 32
const GIT_NULL_PATH_POSIX = '/dev/null'
const WINDOWS_ABSOLUTE_NULL_FILE_PATTERN = /^(?:[A-Za-z]:\/|\\\\[^\\/]+\\[^\\/]+)/u
const REPO_MERGE_DRIVER_POSIX = 'git-merge-file --marker-size=%L %A %O %B'
const REPO_MERGE_DRIVER_WIN32 = 'git merge-file --marker-size=%L %A %O %B'

interface VerifiedGitNullFile {
  dir: string
  file: string
  dirDev: bigint
  dirIno: bigint
  fileDev: bigint
  fileIno: bigint
  activeUsers: number
  retired: boolean
  cleaned: boolean
}

export interface IsolatedGitNullFileLease {
  path: string
  release: () => void
}

let cachedIsolatedGitNullFile: VerifiedGitNullFile | null = null
let inFlightIsolatedGitNullFile: Promise<VerifiedGitNullFile> | null = null
const retiredIsolatedGitNullFiles = new Set<VerifiedGitNullFile>()
let nullFileExitCleanupRegistered = false

function matchesOwnedDir(info: BigIntStats, entry: VerifiedGitNullFile): boolean {
  return (
    !info.isSymbolicLink() &&
    info.isDirectory() &&
    info.dev === entry.dirDev &&
    info.ino === entry.dirIno
  )
}

function matchesOwnedFile(info: BigIntStats, entry: VerifiedGitNullFile): boolean {
  return (
    !info.isSymbolicLink() &&
    info.isFile() &&
    info.dev === entry.fileDev &&
    info.ino === entry.fileIno
  )
}

function cleanupIsolatedGitNullFileSync(entry: VerifiedGitNullFile): void {
  if (entry.cleaned) return
  entry.cleaned = true
  try {
    if (!matchesOwnedDir(lstatSync(entry.dir, { bigint: true }), entry)) return
    try {
      if (matchesOwnedFile(lstatSync(entry.file, { bigint: true }), entry)) {
        try {
          chmodSync(entry.file, 0o600)
        } catch {
          /* ignore */
        }
        unlinkSync(entry.file)
      }
    } catch {
      /* file already absent */
    }
    // Non-recursive rmdir preserves the directory if any non-Pact entry appeared inside it.
    rmdirSync(entry.dir)
  } catch {
    /* best-effort process exit cleanup */
  }
}

async function cleanupIsolatedGitNullFile(entry: VerifiedGitNullFile): Promise<void> {
  if (entry.cleaned || entry.activeUsers > 0) return
  entry.cleaned = true
  try {
    if (!matchesOwnedDir(await lstat(entry.dir, { bigint: true }), entry)) return
    try {
      if (matchesOwnedFile(await lstat(entry.file, { bigint: true }), entry)) {
        await chmod(entry.file, 0o600).catch(() => undefined)
        await unlink(entry.file).catch(() => undefined)
      }
    } catch {
      /* file already absent */
    }
    // Non-recursive rmdir preserves the directory if any non-Pact entry appeared inside it.
    await rmdir(entry.dir).catch(() => undefined)
  } catch {
    /* dir already absent or inaccessible */
  }
}

function retireIsolatedGitNullFile(entry: VerifiedGitNullFile): Promise<void> {
  entry.retired = true
  if (cachedIsolatedGitNullFile === entry) {
    cachedIsolatedGitNullFile = null
  }
  if (entry.activeUsers > 0) {
    retiredIsolatedGitNullFiles.add(entry)
    return Promise.resolve()
  }
  retiredIsolatedGitNullFiles.delete(entry)
  return cleanupIsolatedGitNullFile(entry)
}

function registerNullFileExitCleanup(): void {
  if (nullFileExitCleanupRegistered) return
  nullFileExitCleanupRegistered = true
  process.once('exit', () => {
    const entries = new Set<VerifiedGitNullFile>(retiredIsolatedGitNullFiles)
    if (cachedIsolatedGitNullFile) entries.add(cachedIsolatedGitNullFile)
    cachedIsolatedGitNullFile = null
    retiredIsolatedGitNullFiles.clear()
    for (const entry of entries) {
      cleanupIsolatedGitNullFileSync(entry)
    }
  })
}

/** Disposes Pact's process-scoped isolated Git null file (intended for tests/shutdown). */
export async function disposeIsolatedGitNullFile(): Promise<void> {
  const inFlight = inFlightIsolatedGitNullFile
  if (inFlight) {
    await inFlight.catch(() => undefined)
  }
  const toRetire: VerifiedGitNullFile[] = []
  if (cachedIsolatedGitNullFile) {
    toRetire.push(cachedIsolatedGitNullFile)
  }
  for (const retired of retiredIsolatedGitNullFiles) {
    toRetire.push(retired)
  }
  await Promise.all(toRetire.map((entry) => retireIsolatedGitNullFile(entry)))
}

const BASE_ENV_ALLOWLIST = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TMPDIR',
  'TEMP',
  'TMP',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'PATHEXT',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
])

const ALLOWED_EXTRA_ENV_KEYS = new Set([
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_AUTHOR_NAME',
  'GIT_AUTHOR_EMAIL',
  'GIT_AUTHOR_DATE',
  'GIT_COMMITTER_NAME',
  'GIT_COMMITTER_EMAIL',
  'GIT_COMMITTER_DATE',
])

export type GitOperationPriority = 'interactive' | 'background'

interface SemaphoreWaiter {
  grant: () => void
  signal: AbortSignal
  onAbort: () => void
}

/**
 * Bounded cancellable semaphore shared by Git child slots and per-checkout/repo locks.
 * Grants `'interactive'` waiters ahead of `'background'` waiters (FIFO within each tier)
 * while strictly preserving the configured `capacity` and total `maxWaiters` budgets.
 */
export class CancellableSemaphore {
  private held = 0
  private readonly interactiveWaiters: SemaphoreWaiter[] = []
  private readonly backgroundWaiters: SemaphoreWaiter[] = []
  private readonly drainResolvers: Array<() => void> = []

  constructor(
    private readonly capacity: number,
    private readonly maxWaiters: number,
    private readonly onBusy: () => Error,
    private readonly onCancel: () => Error,
  ) {}

  private totalWaiters(): number {
    return this.interactiveWaiters.length + this.backgroundWaiters.length
  }

  private dequeueNextWaiter(): SemaphoreWaiter | undefined {
    return this.interactiveWaiters.shift() ?? this.backgroundWaiters.shift()
  }

  private notifyDrainIfIdle(): void {
    if (this.isIdle()) {
      for (const resolveDrain of this.drainResolvers.splice(0)) resolveDrain()
    }
  }

  acquire(
    signal: AbortSignal,
    priority: GitOperationPriority = 'interactive',
  ): Promise<() => void> {
    if (signal.aborted) {
      return Promise.reject(signal.reason instanceof Error ? signal.reason : this.onCancel())
    }
    let released = false
    const release = (): void => {
      if (released) return
      released = true
      this.held = Math.max(0, this.held - 1)
      while (this.held < this.capacity && this.totalWaiters() > 0) {
        const next = this.dequeueNextWaiter()
        if (!next || next.signal.aborted) continue
        this.held += 1
        next.grant()
        return
      }
      this.notifyDrainIfIdle()
    }
    if (this.held < this.capacity) {
      this.held += 1
      return Promise.resolve(release)
    }
    if (this.totalWaiters() >= this.maxWaiters) return Promise.reject(this.onBusy())
    const queue = priority === 'background' ? this.backgroundWaiters : this.interactiveWaiters
    return new Promise<() => void>((resolve, reject) => {
      const waiter: SemaphoreWaiter = {
        grant: () => {
          signal.removeEventListener('abort', waiter.onAbort)
          resolve(release)
        },
        signal,
        onAbort: () => {
          const idx = queue.indexOf(waiter)
          if (idx >= 0) queue.splice(idx, 1)
          this.notifyDrainIfIdle()
          reject(signal.reason instanceof Error ? signal.reason : this.onCancel())
        },
      }
      signal.addEventListener('abort', waiter.onAbort, { once: true })
      queue.push(waiter)
    })
  }

  async run<T>(
    signal: AbortSignal,
    task: () => Promise<T>,
    priority: GitOperationPriority = 'interactive',
  ): Promise<T> {
    const release = await this.acquire(signal, priority)
    try {
      signal.throwIfAborted()
      return await task()
    } finally {
      release()
    }
  }

  isIdle(): boolean {
    return this.held === 0 && this.totalWaiters() === 0
  }

  drain(): Promise<void> {
    return this.isIdle()
      ? Promise.resolve()
      : new Promise((resolve) => this.drainResolvers.push(resolve))
  }
}

const gitChildSemaphore = new CancellableSemaphore(
  MAX_GIT_CHILDREN,
  MAX_GIT_WAITERS,
  () => new Error('Git concurrency queue is full. Wait for active workspace operations to finish.'),
  () => new Error('Git operation was cancelled while waiting for a slot.'),
)

function buildMinimalGitEnv(cwd: string, extraEnv?: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    if (BASE_ENV_ALLOWLIST.has(key) || BASE_ENV_ALLOWLIST.has(key.toUpperCase())) {
      env[key] = value
    }
  }
  env['GIT_CONFIG_NOSYSTEM'] = '1'
  env['GIT_ATTR_NOSYSTEM'] = '1'
  env['LC_ALL'] = 'C'
  env['GIT_LITERAL_PATHSPECS'] = '0'
  env['GIT_GLOB_PATHSPECS'] = '0'
  env['GIT_NOGLOB_PATHSPECS'] = '0'
  env['GIT_ICASE_PATHSPECS'] = '0'
  // Git for Windows maps /dev/null itself; its config reader can reject the NUL device.
  env['GIT_CONFIG_GLOBAL'] = '/dev/null'
  env['GIT_OPTIONAL_LOCKS'] = '0'
  env['GIT_TERMINAL_PROMPT'] = '0'
  env['GIT_NO_LAZY_FETCH'] = '1'
  env['GIT_ALLOW_PROTOCOL'] = ''
  env['GIT_ASKPASS'] = ''
  env['GIT_LFS_SKIP_SMUDGE'] = '1'
  env['GIT_CEILING_DIRECTORIES'] = cwd
  if (extraEnv) {
    for (const [key, value] of Object.entries(extraEnv)) {
      if (!ALLOWED_EXTRA_ENV_KEYS.has(key)) {
        throw new Error(`Disallowed Git environment override: ${key}`)
      }
      env[key] = value
    }
  }
  return env
}

export interface WorkspaceGitBufferOptions {
  env?: Record<string, string>
  stdin?: Buffer | string
  maxOutputBytes?: number
  outputFile?: string
  /** Consume bounded chunks with backpressure instead of retaining stdout. */
  consumeStdout?: (chunks: AsyncIterable<Buffer>, signal: AbortSignal) => Promise<void>
  /** Explicit non-zero exit codes treated as non-fatal (e.g. `[0, 1]` for `merge-file`). */
  allowedExitCodes?: readonly number[]
  /** When true, any exit code < 128 returns normally; caller MUST inspect `result.code`. */
  allowNonZero?: boolean
  /** Override per-command timeout (still bounded by parent `signal`). */
  timeoutMs?: number
  /** Outer trusted project root whose subtree must never supply the Git executable (e.g. for submodule queries). */
  trustRoot?: string
  /** Additional repository/checkout roots whose internal binaries must never be selected from PATH. */
  excludeRoots?: readonly string[]
  /** Scheduling tier within the fixed 5-child Git budget (defaults to `'interactive'`). */
  priority?: GitOperationPriority
  /**
   * Optional one-shot callback invoked ONLY once no physical OS child process remains running
   * (either setup failed before `spawn()` started a child, or the spawned child emitted `'exit'`).
   * Used by isolated temporary `GIT_DIR` leases so directory cleanup never races a still-exiting child.
   */
  onPhysicalExit?: (() => void) | undefined
}

export interface WorkspaceGitBufferResult {
  code: number
  stdout: Buffer
  stderr: string
  /** Canonical path of the trusted Git executable actually spawned for this invocation. */
  readonly resolvedExecutable?: string | undefined
}

/**
 * Inspects effective repo/worktree/included config read-only and returns `-c` overrides that
 * neutralize any repo-defined `filter.*`, `diff.*`, or `merge.*` drivers so Git never runs repo-configured code.
 */
export async function readRepoDriverDisableArgs(
  cwd: string,
  signal: AbortSignal,
  platform: NodeJS.Platform = process.platform,
): Promise<string[]> {
  const result = await workspaceGitBuffer(
    ['config', '--includes', '--name-only', '-z', '--get-regexp', '^(filter|diff|merge)\\.'],
    cwd,
    signal,
    { maxOutputBytes: 64 * 1024, allowedExitCodes: [0, 1] },
  )
  if (result.code !== 0 || result.stdout.length === 0) return []
  return driverDisableArgsFor(decodeDriverKeys(result.stdout).split('\0'), platform)
}

export interface EffectiveUncommittedGitConfig {
  readonly autocrlf: 'true' | 'false' | 'input'
  readonly eol: 'lf' | 'crlf' | 'native'
  readonly fileMode: boolean
  readonly ignoreCase: boolean
  readonly symlinks: boolean
}

function gitBoolean(value: string, fallback: boolean): boolean {
  if (['true', 'yes', 'on', '1'].includes(value)) return true
  if (['false', 'no', 'off', '0', ''].includes(value)) return false
  return fallback
}

const scalarQuery = ['--includes', '--show-scope', '-z', '--get-regexp']
const scalarKeys = '^core\\.(autocrlf|eol|filemode|ignorecase|symlinks)$'
const systemScalarQuery = ['config', '--system', ...scalarQuery, scalarKeys]

/** Only these scalar values cross from the user's Git environment into discovery. */
export async function readEffectiveUncommittedGitConfig(
  cwd: string,
  signal: AbortSignal,
  platform: NodeJS.Platform = process.platform,
): Promise<EffectiveUncommittedGitConfig> {
  const userHome = process.env['HOME']
  const home = userHome && isAbsolute(userHome) ? userHome : homedir()
  const xdg = process.env['XDG_CONFIG_HOME']
  const globalQuery = (file: string) => ['config', '--file', file, ...scalarQuery, scalarKeys]
  const repoQuery = ['config', ...scalarQuery, scalarKeys]
  const sources = [
    systemScalarQuery,
    globalQuery(join(xdg && isAbsolute(xdg) ? xdg : join(home, '.config'), 'git', 'config')),
    globalQuery(join(home, '.gitconfig')),
    repoQuery,
  ]
  const values = new Map<string, string>()
  for (const args of sources) {
    const repo = args === repoQuery
    // oxlint-disable-next-line no-await-in-loop -- Respect Git precedence without occupying four child slots per preview.
    const result = await workspaceGitBuffer(args, cwd, signal, {
      allowedExitCodes: [0, 1],
      maxOutputBytes: 16 * 1024,
    }).catch((error: unknown) => {
      signal.throwIfAborted()
      if (repo || !(error instanceof WorkspaceGitCommandError)) throw error
      return null
    })
    if (!result) continue
    const records = result.stdout.toString('utf8').split('\0')
    for (let i = 0; i + 1 < records.length; i += 2) {
      const scope = records[i]
      // Explicit --file sources are reported as command scope, without injected -c records.
      if (repo && scope !== 'local' && scope !== 'worktree') continue
      const record = records[i + 1]!
      const lf = record.indexOf('\n')
      values.set(
        lf < 0 ? record : record.slice(0, lf),
        lf < 0
          ? 'true'
          : record
              .slice(lf + 1)
              .trim()
              .toLowerCase(),
      )
    }
  }
  const autocrlf = values.get('core.autocrlf') ?? 'false'
  const eol = values.get('core.eol')
  return {
    autocrlf: autocrlf === 'input' ? 'input' : gitBoolean(autocrlf, false) ? 'true' : 'false',
    eol: eol === 'lf' || eol === 'crlf' ? eol : 'native',
    fileMode: platform !== 'win32' && gitBoolean(values.get('core.filemode') ?? 'true', true),
    ignoreCase: gitBoolean(values.get('core.ignorecase') ?? 'false', false),
    symlinks: gitBoolean(values.get('core.symlinks') ?? 'true', true),
  }
}

function normalizeAutocrlf(value: string | undefined): string {
  const normalized = value?.trim().toLowerCase()
  if (normalized === 'input') return 'input'
  if (normalized !== undefined && ['false', 'no', 'off', '0', ''].includes(normalized))
    return 'false'
  // Implicit booleans, true aliases and unknown values all require raw-byte capture.
  return 'true'
}

export async function readRepoSnapshotConfig(
  cwd: string,
  signal: AbortSignal,
  platform: NodeJS.Platform = process.platform,
): Promise<{ driverDisableArgs: string[]; effectiveAutocrlf: string }> {
  let stdout: Buffer
  let fallbackDrivers: string[] | undefined
  try {
    const result = await workspaceGitBuffer(
      [
        'config',
        '--includes',
        '--show-scope',
        '-z',
        '--get-regexp',
        '^(filter\\.|diff\\.|merge\\.|core\\.autocrlf$)',
      ],
      cwd,
      signal,
      { allowedExitCodes: [0, 1], maxOutputBytes: 64 * 1024 },
    )
    stdout = result.stdout
  } catch (error) {
    if (!(error instanceof WorkspaceGitCommandError && error.kind === 'output_budget_exceeded'))
      throw error
    // Large driver values need not fit in the original name-only budget.
    const [driverDisableArgs, autocrlf] = await Promise.all([
      readRepoDriverDisableArgs(cwd, signal, platform),
      workspaceGitBuffer(
        ['config', '--includes', '--show-scope', '-z', '--get-regexp', '^core\\.autocrlf$'],
        cwd,
        signal,
        { allowedExitCodes: [0, 1], maxOutputBytes: 16 * 1024 },
      ),
    ])
    fallbackDrivers = driverDisableArgs
    stdout = autocrlf.stdout
  }
  let effectiveAutocrlf = ''
  const keys: string[] = []
  for (let start = 0; start < stdout.length;) {
    const scopeEnd = stdout.indexOf(0, start)
    const end = stdout.indexOf(0, scopeEnd + 1)
    if (scopeEnd <= start || end <= scopeEnd + 1)
      throw new Error('Repository Git driver configuration cannot be neutralized safely.')
    const record = stdout.subarray(scopeEnd + 1, end)
    const lf = record.indexOf(10)
    const key = decodeDriverKeys(lf < 0 ? record : record.subarray(0, lf))
    if (key === 'core.autocrlf') {
      if (stdout.toString('utf8', start, scopeEnd) !== 'command')
        effectiveAutocrlf = normalizeAutocrlf(lf < 0 ? undefined : record.toString('utf8', lf + 1))
    } else keys.push(key)
    start = end + 1
  }
  return {
    driverDisableArgs: fallbackDrivers ?? driverDisableArgsFor(keys, platform),
    effectiveAutocrlf,
  }
}

function decodeDriverKeys(bytes: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw new Error('Repository Git driver configuration cannot be neutralized safely.')
  }
}

function driverDisableArgsFor(keys: string[], platform: NodeJS.Platform): string[] {
  const filterDrivers = new Set<string>()
  const diffDrivers = new Set<string>()
  const mergeDrivers = new Set<string>()
  for (const rawLine of keys) {
    if (!rawLine) continue
    const firstDot = rawLine.indexOf('.')
    const lastDot = rawLine.lastIndexOf('.')
    if (firstDot <= 0 || lastDot <= firstDot + 1) continue
    const prefix = rawLine.slice(0, firstDot).toLowerCase()
    const name = rawLine.slice(firstDot + 1, lastDot)
    if (!name || name.length > 128 || /[=\0\r\n]/u.test(name)) {
      throw new Error('Repository Git driver configuration cannot be neutralized safely.')
    }
    if (prefix === 'filter') filterDrivers.add(name)
    else if (prefix === 'diff') diffDrivers.add(name)
    else if (prefix === 'merge') mergeDrivers.add(name)
  }
  const overrides: string[] = []
  for (const name of filterDrivers) {
    overrides.push(
      ...['clean=', 'smudge=', 'process=', 'required=false'].flatMap((k) => [
        '-c',
        `filter.${name}.${k}`,
      ]),
    )
  }
  for (const name of diffDrivers) {
    overrides.push('-c', `diff.${name}.textconv=`, '-c', `diff.${name}.command=`)
  }
  const neutralizedMergeDriver =
    platform === 'win32' ? REPO_MERGE_DRIVER_WIN32 : REPO_MERGE_DRIVER_POSIX
  for (const name of mergeDrivers) {
    // Empty merge.*.driver crashes or fails Git's run_command(""); rebind to Git's built-in
    // merge-file without repo-controlled %P/%S/%X/%Y placeholders and reset recursive.
    // Non-Windows keeps `git-merge-file`; Windows uses `git merge-file` because Git for Windows
    // ships `git.exe` (not a standalone `git-merge-file` binary) in its prepended `GIT_EXEC_PATH`.
    overrides.push(
      '-c',
      `merge.${name}.driver=${neutralizedMergeDriver}`,
      '-c',
      `merge.${name}.recursive=text`,
    )
  }
  return overrides
}

export class WorkspaceGitTimeoutError extends Error {
  constructor(message = 'Git exceeded its workspace deadline.') {
    super(message)
    this.name = 'WorkspaceGitTimeoutError'
  }
}

export type WorkspaceGitCommandErrorKind =
  | 'nonzero_exit'
  | 'output_budget_exceeded'
  | 'exit_unconfirmed'

export class WorkspaceGitCommandError extends Error {
  readonly kind: WorkspaceGitCommandErrorKind
  readonly exitCode?: number | undefined

  constructor(kind: WorkspaceGitCommandErrorKind, message: string, exitCode?: number) {
    super(message)
    this.name = 'WorkspaceGitCommandError'
    this.kind = kind
    this.exitCode = exitCode
  }
}

/**
 * Formats a canonical native path for Git `-c` pathname options (`core.hooksPath`,
 * `core.attributesFile`). On Windows, normalizes drive-letter paths to `C:/...` (stripping any
 * `\\?\` extended prefix) so Git never sees a leading `/` or `%(prefix)/` token.
 */
export function formatGitConfigNativePath(
  canonicalPath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== 'win32') return canonicalPath
  const stripped = /^\\\\\?\\[A-Za-z]:\\/u.test(canonicalPath)
    ? canonicalPath.slice(4)
    : canonicalPath
  if (/^[A-Za-z]:[/\\]/u.test(stripped)) {
    return stripped.replace(/\\/gu, '/')
  }
  return stripped
}

/**
 * Returns the hardened `-c key=value` Git configuration arguments applied to every Pact Git
 * subprocess. Because `buildMinimalGitEnv()` sets `GIT_CONFIG_NOSYSTEM=1` and isolates
 * `GIT_CONFIG_GLOBAL`, Windows invocations explicitly restore `core.longpaths=true` so Git does
 * not fail with Win32 `MAX_PATH` (`Filename too long`) on deep monorepo paths, and point both
 * `core.hooksPath` and `core.attributesFile` to Pact's verified zero-byte regular file outside the
 * repository (works identically across Git for Windows 2.25–2.50+ with zero warnings and prevents
 * hook-name appends from ever targeting any repository or drive-root path).
 */
export function buildHardenedGitConfigArgs(
  platform: NodeJS.Platform = process.platform,
  windowsNullFilePath?: string,
): string[] {
  let effectiveNullPath: string
  if (platform === 'win32') {
    if (!windowsNullFilePath || !WINDOWS_ABSOLUTE_NULL_FILE_PATTERN.test(windowsNullFilePath)) {
      throw new Error(
        'Windows Git isolation requires a verified absolute native path to an empty regular file.',
      )
    }
    effectiveNullPath = windowsNullFilePath
  } else {
    effectiveNullPath = GIT_NULL_PATH_POSIX
  }
  const entries = [
    `core.hooksPath=${effectiveNullPath}`,
    `core.attributesFile=${effectiveNullPath}`,
    'commit.gpgsign=false',
    'tag.gpgsign=false',
    'core.quotepath=false',
    'core.autocrlf=false',
    'core.fsmonitor=false',
    'core.sshCommand=false',
    ...(platform === 'win32' ? ['core.longpaths=true'] : []),
    'safe.bareRepository=explicit',
    'maintenance.auto=false',
    'gc.auto=0',
    'submodule.recurse=false',
    'diff.external=',
    'add.ignoreErrors=false',
  ]
  return entries.flatMap((kv) => ['-c', kv])
}

async function verifyIsolatedGitNullFile(entry: VerifiedGitNullFile): Promise<boolean> {
  try {
    const [dirInfo, fileInfo, canonicalFile] = await Promise.all([
      lstat(entry.dir, { bigint: true }),
      lstat(entry.file, { bigint: true }),
      realpath(entry.file),
    ])
    return (
      matchesOwnedDir(dirInfo, entry) &&
      matchesOwnedFile(fileInfo, entry) &&
      fileInfo.size === 0n &&
      canonicalFile === entry.file
    )
  } catch {
    return false
  }
}

async function createIsolatedGitNullFile(baseTmp: string): Promise<VerifiedGitNullFile> {
  const dir = await realpath(await mkdtemp(join(baseTmp, 'pact-git-null-')))
  const file = join(dir, 'empty')
  let createdByUs = false
  try {
    const handle = await open(
      file,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
      0o600,
    )
    createdByUs = true
    try {
      // Leave at 0 bytes: reading it as `core.attributesFile` yields empty attributes, and
      // looking up `<file>/<hook-name>` under `core.hooksPath` always fails because it is a file.
    } finally {
      await handle.close()
    }
    await chmod(file, 0o400).catch(() => undefined)
    const [dirInfo, fileInfo, canonicalFile] = await Promise.all([
      lstat(dir, { bigint: true }),
      lstat(file, { bigint: true }),
      realpath(file),
    ])
    if (
      dirInfo.isSymbolicLink() ||
      !dirInfo.isDirectory() ||
      fileInfo.isSymbolicLink() ||
      !fileInfo.isFile() ||
      fileInfo.size !== 0n ||
      canonicalFile !== file
    ) {
      throw new Error('Failed to verify Pact isolated Git null file identity.')
    }
    return {
      dir,
      file,
      dirDev: dirInfo.dev,
      dirIno: dirInfo.ino,
      fileDev: fileInfo.dev,
      fileIno: fileInfo.ino,
      activeUsers: 0,
      retired: false,
      cleaned: false,
    }
  } catch (error) {
    if (createdByUs) {
      await chmod(file, 0o600).catch(() => undefined)
      await unlink(file).catch(() => undefined)
    }
    await rmdir(dir).catch(() => undefined)
    throw error
  }
}

function assertOutsideExcludedRoots(candidate: string, excludedRoots: ReadonlySet<string>): void {
  for (const excluded of excludedRoots) {
    if (isPathInsideRoot(candidate, excluded)) {
      throw new Error('Pact isolated Git null file resolved inside a repository working tree.')
    }
  }
}

/**
 * Acquires a refcounted lease on Pact's process-scoped zero-byte regular file outside
 * `excludedRoots`, verifying non-symlink regular-file identity (`dev`, `ino`, `size === 0`,
 * `realpath`) before returning. Cold-start checks the temp base directory against `excludedRoots`
 * BEFORE creating anything on disk, and retired files wait until all active leases release before
 * performing non-recursive, identity-verified cleanup.
 */
export async function acquireIsolatedGitNullFileLease(
  excludedRoots: ReadonlySet<string>,
  signal: AbortSignal,
  platform: NodeJS.Platform = process.platform,
): Promise<IsolatedGitNullFileLease> {
  signal.throwIfAborted()
  let entry = cachedIsolatedGitNullFile
  if (entry && !(await verifyIsolatedGitNullFile(entry))) {
    await retireIsolatedGitNullFile(entry)
    entry = null
  }
  signal.throwIfAborted()
  if (!entry) {
    const baseTmp = await realpath(tmpdir())
    assertOutsideExcludedRoots(baseTmp, excludedRoots)
    signal.throwIfAborted()
    let pending = inFlightIsolatedGitNullFile
    if (!pending) {
      pending = createIsolatedGitNullFile(baseTmp)
        .then((created) => {
          cachedIsolatedGitNullFile = created
          registerNullFileExitCleanup()
          return created
        })
        .finally(() => {
          inFlightIsolatedGitNullFile = null
        })
      inFlightIsolatedGitNullFile = pending
    }
    entry = await pending
    signal.throwIfAborted()
    if (!(await verifyIsolatedGitNullFile(entry))) {
      await retireIsolatedGitNullFile(entry)
      throw new Error('Failed to verify Pact isolated Git null file identity.')
    }
  }
  assertOutsideExcludedRoots(entry.dir, excludedRoots)
  assertOutsideExcludedRoots(entry.file, excludedRoots)
  const leased = entry
  leased.activeUsers += 1
  let released = false
  return {
    path: formatGitConfigNativePath(leased.file, platform),
    release: () => {
      if (released) return
      released = true
      leased.activeUsers = Math.max(0, leased.activeUsers - 1)
      if (leased.retired && leased.activeUsers === 0) {
        retiredIsolatedGitNullFiles.delete(leased)
        void cleanupIsolatedGitNullFile(leased)
      }
    },
  }
}

/** Hardened, bounded Git subprocess returning raw bytes (safe for binary blobs and `-z` output). */
export function workspaceGitBuffer(
  args: string[],
  cwd: string,
  signal: AbortSignal,
  options: WorkspaceGitBufferOptions = {},
): Promise<WorkspaceGitBufferResult> {
  return runWorkspaceGit(args, cwd, signal, options)
}

/** A fixed read-only command. Retain at most one incomplete UTF-8 path between stdout chunks. */
export async function streamWorkspaceGitFiles(
  cwd: string,
  signal: AbortSignal,
  timeoutMs: number,
  onPath: (path: string) => boolean,
): Promise<{ code: number; stopped: boolean }> {
  const maxPathBytes = 4096 * 4
  let pending: Buffer | undefined
  let stopped = false
  const consume = (chunk: Buffer): boolean => {
    let start = 0
    while (start < chunk.length) {
      const nul = chunk.indexOf(0, start)
      const part = chunk.subarray(start, nul < 0 ? chunk.length : nul)
      if ((pending?.length ?? 0) + part.length > maxPathBytes) {
        throw new WorkspaceGitCommandError(
          'output_budget_exceeded',
          'Git file path exceeds the workspace path budget.',
        )
      }
      const record = pending ? Buffer.concat([pending, part]) : part
      if (nul < 0) {
        pending = Buffer.from(record)
        break
      }
      pending = undefined
      if (record.length && !onPath(record.toString('utf8'))) {
        stopped = true
        return false
      }
      start = nul + 1
    }
    return true
  }
  const result = await runWorkspaceGit(
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    cwd,
    signal,
    { priority: 'interactive', timeoutMs, allowedExitCodes: [0, 128] },
    consume,
  )
  if (pending) throw new Error('Incomplete Git ls-files record.')
  return { code: stopped ? 0 : result.code, stopped }
}

async function runWorkspaceGit(
  args: string[],
  cwd: string,
  signal: AbortSignal,
  options: WorkspaceGitBufferOptions,
  consumeChunk?: (bytes: Buffer) => boolean,
): Promise<WorkspaceGitBufferResult> {
  const controller = new AbortController()
  const aborted = (): void => controller.abort(signal.reason)
  if (signal.aborted) aborted()
  else signal.addEventListener('abort', aborted, { once: true })
  const timeoutMs = Math.min(
    WORKSPACE_OPERATION_TIMEOUT_MS,
    Math.max(1_000, options.timeoutMs ?? WORKSPACE_OPERATION_TIMEOUT_MS),
  )
  const deadline = setTimeout(() => controller.abort(new WorkspaceGitTimeoutError()), timeoutMs)
  let releaseSlot: (() => void) | undefined
  let nullFileLease: IsolatedGitNullFileLease | undefined
  let spawned = false
  let physicalExitNotified = false
  const notifyPhysicalExit = (): void => {
    if (physicalExitNotified) return
    physicalExitNotified = true
    try {
      options.onPhysicalExit?.()
    } catch {
      /* Cleanup callbacks must never break Git command settlement. */
    }
  }
  try {
    const operationSignal = controller.signal
    operationSignal.throwIfAborted()
    const trustRoot = options.trustRoot ?? cwd
    const extraExcludeRoots =
      options.trustRoot && options.trustRoot !== cwd
        ? [cwd, ...(options.excludeRoots ?? [])]
        : options.excludeRoots
    const excludedRoots = await collectExcludedGitRoots(
      trustRoot,
      operationSignal,
      extraExcludeRoots,
    )
    operationSignal.throwIfAborted()
    const executable = await resolveTrustedGitExecutableWithExcludedRoots(
      excludedRoots,
      operationSignal,
    )
    operationSignal.throwIfAborted()
    releaseSlot = await gitChildSemaphore.acquire(
      operationSignal,
      options.priority ?? 'interactive',
    )
    operationSignal.throwIfAborted()
    nullFileLease =
      process.platform === 'win32'
        ? await acquireIsolatedGitNullFileLease(excludedRoots, operationSignal, 'win32')
        : undefined
    operationSignal.throwIfAborted()

    const env = buildMinimalGitEnv(cwd, options.env)
    // Private fixed read-only invocation. No caller can opt arbitrary Git commands into system config.
    if (args === systemScalarQuery) delete env['GIT_CONFIG_NOSYSTEM']
    const outputFile = options.outputFile
    const maxOutputBytes =
      options.maxOutputBytes ?? (outputFile ? WORKSPACE_FILE_BYTES : DEFAULT_OUTPUT_BYTES)
    const hasStdin = options.stdin !== undefined
    const gitArgs = [
      '--no-pager',
      '--no-replace-objects',
      ...buildHardenedGitConfigArgs(process.platform, nullFileLease?.path),
      ...args,
    ]
    const child = hasStdin
      ? spawn(executable, gitArgs, {
          cwd,
          env,
          shell: false,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        })
      : spawn(executable, gitArgs, {
          cwd,
          env,
          shell: false,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        })
    spawned = true
    let childStarted = false
    let consumerStopped = false
    let stdoutBytes = 0
    let stderrBytes = 0
    const output: Buffer[] = []
    const errors: Buffer[] = []
    let terminating = false
    let rejectExit: ((error: Error) => void) | undefined
    let forceExit: ReturnType<typeof setTimeout> | undefined
    let exitConfirmation: ReturnType<typeof setTimeout> | undefined
    let pipeDrainTimer: ReturnType<typeof setTimeout> | undefined

    const releasePhysicalSlot = (): void => {
      const fn = releaseSlot
      releaseSlot = undefined
      fn?.()
      const lease = nullFileLease
      nullFileLease = undefined
      lease?.release()
      notifyPhysicalExit()
    }

    const destroyPipes = (): void => {
      for (const stream of [child.stdout, child.stderr]) {
        if (!stream) continue
        try {
          stream.destroy()
        } catch {
          /* ignore */
        }
      }
    }

    const terminate = (): void => {
      if (terminating) return
      terminating = true
      if (child.exitCode !== null || child.signalCode !== null) {
        destroyPipes()
        return
      }
      // If OS never assigned a PID or started the child (e.g. UV_EMFILE/UV_ENFILE pre-spawn
      // failure), there is no running process to signal; wait for its scheduled `error` event.
      if (!childStarted && child.pid === undefined) {
        destroyPipes()
        return
      }
      try {
        child.kill()
      } catch {
        /* ignore */
      }
      forceExit = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          /* ignore */
        }
        exitConfirmation = setTimeout(() => {
          // Physical process exit not confirmed: quarantine its slot until `exit` eventually fires.
          destroyPipes()
          rejectExit?.(
            new WorkspaceGitCommandError(
              'exit_unconfirmed',
              'Git exit could not be confirmed after forced termination.',
            ),
          )
        }, EXIT_CONFIRM_MS)
        exitConfirmation.unref?.()
      }, EXIT_GRACE_MS)
      forceExit.unref?.()
    }

    // Attach spawn/error/exit listeners IMMEDIATELY after `spawn()` before touching stdio streams.
    // Under UV_EMFILE/UV_ENFILE, Node/Electron returns a ChildProcess with null stdout/stderr and
    // schedules `error` on process.nextTick; registering listeners first avoids unhandled 'error'
    // crashes and guarantees physical slots and isolated leases release once pre-spawn settles.
    child.once('spawn', () => {
      childStarted = true
    })
    const exit = new Promise<number>((resolve, reject) => {
      rejectExit = reject
      child.once('error', (err) => {
        // Release immediately ONLY when OS never started the child; post-spawn errors (e.g. kill
        // signal failure) must keep holding the physical slot until `exit` confirms process death.
        if (!childStarted) {
          if (forceExit) clearTimeout(forceExit)
          if (exitConfirmation) clearTimeout(exitConfirmation)
          releasePhysicalSlot()
        } else {
          terminate()
        }
        reject(err)
      })
      child.once('exit', (code) => {
        if (forceExit) clearTimeout(forceExit)
        if (exitConfirmation) clearTimeout(exitConfirmation)
        releasePhysicalSlot()
        pipeDrainTimer = setTimeout(() => {
          destroyPipes()
        }, PIPE_DRAIN_GRACE_MS)
        resolve(code ?? 255)
      })
    })

    operationSignal.addEventListener('abort', terminate, { once: true })
    try {
      const childStdout = child.stdout
      const childStderr = child.stderr
      const childStdin = child.stdin
      if (!childStdout || !childStderr || (hasStdin && !childStdin)) {
        if (child.pid !== undefined) terminate()
        const missingStreamCode = await exit
        throw new WorkspaceGitCommandError(
          'nonzero_exit',
          `Git process exited (${missingStreamCode}) without required stdio streams.`,
          missingStreamCode,
        )
      }
      if (hasStdin && childStdin) {
        childStdin.on('error', () => undefined)
        childStdin.end(options.stdin)
      }
      childStderr.on('data', (bytes: Buffer) => {
        const remaining = STDERR_BYTES - stderrBytes
        if (remaining > 0) errors.push(bytes.subarray(0, remaining))
        stderrBytes += bytes.length
      })
      const boundedOutput = new Transform({
        transform(bytes: Buffer, _encoding, callback) {
          if (consumeChunk) {
            try {
              if (!consumerStopped && !consumeChunk(bytes)) {
                consumerStopped = true
                // An exited child may still have buffered records. Drain without destroying its pipe.
                if (child.exitCode === null && child.signalCode === null) terminate()
              }
            } catch (error) {
              terminate()
              callback(error instanceof Error ? error : new Error('Git stream consumer failed.'))
              return
            }
            callback()
            return
          }
          stdoutBytes += bytes.length
          if (stdoutBytes > maxOutputBytes) {
            terminate()
            callback(
              new WorkspaceGitCommandError(
                'output_budget_exceeded',
                'Git output exceeded the workspace operation budget.',
              ),
            )
            return
          }
          if (outputFile) callback(null, bytes)
          else {
            output.push(bytes)
            callback()
          }
        },
      })
      const consume = options.consumeStdout
      const drain = outputFile
        ? pipeline(
            childStdout,
            boundedOutput,
            createWriteStream(outputFile, { flags: 'wx', mode: 0o600 }),
            { signal: operationSignal },
          )
        : consume
          ? pipeline(childStdout, (chunks) => consume(chunks, operationSignal), {
              signal: operationSignal,
            })
          : pipeline(childStdout, boundedOutput, { signal: operationSignal })

      const [code] = await Promise.all([exit, drain])
      operationSignal.throwIfAborted()
      const stderr = Buffer.concat(errors).toString('utf8').trim()
      const allowed = options.allowedExitCodes
      const codeOk = allowed
        ? allowed.includes(code)
        : options.allowNonZero
          ? code < 128
          : code === 0
      if (!codeOk && !consumerStopped) {
        throw new WorkspaceGitCommandError(
          'nonzero_exit',
          stderr || `Git command exited with code ${code}.`,
          code,
        )
      }
      return { code, stdout: Buffer.concat(output), stderr, resolvedExecutable: executable }
    } catch (error) {
      terminate()
      await exit.catch(() => undefined)
      throw error
    } finally {
      operationSignal.removeEventListener('abort', terminate)
      if (child.exitCode !== null || child.signalCode !== null || !childStarted) {
        if (forceExit) clearTimeout(forceExit)
        if (exitConfirmation) clearTimeout(exitConfirmation)
      }
      if (pipeDrainTimer) clearTimeout(pipeDrainTimer)
      child.stderr?.removeAllListeners('data')
      if (child.stderr && !child.stderr.destroyed) child.stderr.destroy()
    }
  } finally {
    // Only release here if setup threw before `spawn()` returned a physical child process.
    if (!spawned) {
      if (nullFileLease) {
        const lease = nullFileLease
        nullFileLease = undefined
        lease.release()
      }
      if (releaseSlot) {
        const fn = releaseSlot
        releaseSlot = undefined
        fn()
      }
      notifyPhysicalExit()
    }
    clearTimeout(deadline)
    signal.removeEventListener('abort', aborted)
  }
}

/** Text convenience wrapper used by project catalog and Git metadata queries (allows exit code 0/1). */
export async function workspaceGit(
  args: string[],
  cwd: string,
  signal: AbortSignal,
  outputFile?: string,
): Promise<{ code: number; output: string }> {
  const result = await workspaceGitBuffer(args, cwd, signal, {
    ...(outputFile !== undefined ? { outputFile } : {}),
    allowNonZero: true,
  })
  return { code: result.code, output: result.stdout.toString('utf8') }
}

export function isPathInsideRoot(candidate: string, root: string): boolean {
  const normCandidate = process.platform === 'win32' ? candidate.toLowerCase() : candidate
  const normRoot = process.platform === 'win32' ? root.toLowerCase() : root
  const rel = relative(normRoot, normCandidate)
  return (
    rel === '' ||
    (rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\') && !isAbsolute(rel))
  )
}

async function readPlausibleGitMarker(
  markerPath: string,
): Promise<{ kind: 'dir' } | { kind: 'file'; gitDirPath: string } | null> {
  try {
    const info = await lstat(markerPath)
    if (info.isSymbolicLink()) return null
    if (info.isDirectory()) {
      await access(join(markerPath, 'HEAD'))
      return { kind: 'dir' }
    }
    if (info.isFile() && info.size > 0 && info.size <= 16_384) {
      const content = await readFile(markerPath, 'utf8')
      const match = /^\s*gitdir:\s*(.+?)\s*$/mu.exec(content)
      if (!match?.[1]) return null
      const rawGitDir = match[1]
      const resolvedGitDir = isAbsolute(rawGitDir)
        ? rawGitDir
        : resolvePath(dirname(markerPath), rawGitDir)
      return { kind: 'file', gitDirPath: resolvedGitDir }
    }
    return null
  } catch {
    return null
  }
}

async function resolveLinkedMainRepoRoot(gitDirPath: string): Promise<string | null> {
  try {
    const canonicalGitDir = await realpath(gitDirPath)
    const commonDirRaw = (await readFile(join(canonicalGitDir, 'commondir'), 'utf8')).trim()
    if (!commonDirRaw) return null
    const resolvedCommonDir = await realpath(
      isAbsolute(commonDirRaw) ? commonDirRaw : resolvePath(canonicalGitDir, commonDirRaw),
    )
    return basename(resolvedCommonDir) === '.git' ? dirname(resolvedCommonDir) : resolvedCommonDir
  } catch {
    return null
  }
}

async function findEnclosingGitMarkerRoots(
  canonicalStart: string,
  signal: AbortSignal,
): Promise<string[]> {
  const roots: string[] = []
  const canonicalHome = await realpath(homedir()).catch(() => resolvePath(homedir()))
  let current = canonicalStart
  for (let depth = 0; depth < 128; depth += 1) {
    signal.throwIfAborted()
    if (depth > 0 && current === canonicalHome) {
      break
    }
    // oxlint-disable-next-line no-await-in-loop -- Bounded upward marker scan before spawning Git.
    const marker = await readPlausibleGitMarker(join(current, '.git'))
    if (marker) {
      roots.push(current)
      if (marker.kind === 'file') {
        // oxlint-disable-next-line no-await-in-loop -- Resolve linked worktree's main repo root.
        const linkedMainRoot = await resolveLinkedMainRepoRoot(marker.gitDirPath)
        if (linkedMainRoot) roots.push(linkedMainRoot)
      }
    }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return roots
}

async function collectExcludedGitRoots(
  cwd: string,
  signal: AbortSignal,
  extraExcludeRoots?: readonly string[],
): Promise<Set<string>> {
  const canonicalCwd = cwd ? await realpath(cwd).catch(() => resolvePath(cwd)) : null
  const excludedRoots = new Set<string>()
  if (canonicalCwd) {
    excludedRoots.add(canonicalCwd)
    for (const root of await findEnclosingGitMarkerRoots(canonicalCwd, signal)) {
      excludedRoots.add(root)
    }
  }
  if (extraExcludeRoots) {
    for (const extra of extraExcludeRoots) {
      if (!extra) continue
      // oxlint-disable-next-line no-await-in-loop -- Tiny explicit exclusion list (<= 5 roots).
      const canonicalExtra = await realpath(extra).catch(() => resolvePath(extra))
      excludedRoots.add(canonicalExtra)
      // oxlint-disable-next-line no-await-in-loop -- Check enclosing markers for extra roots too.
      for (const root of await findEnclosingGitMarkerRoots(canonicalExtra, signal)) {
        excludedRoots.add(root)
      }
    }
  }
  return excludedRoots
}

async function resolveTrustedGitExecutableWithExcludedRoots(
  excludedRoots: ReadonlySet<string>,
  signal: AbortSignal,
  explicitCandidates?: readonly string[],
): Promise<string> {
  let candidates: readonly string[]
  if (explicitCandidates) {
    candidates = explicitCandidates
  } else {
    const paths = (process.env['PATH'] ?? process.env['Path'] ?? '').split(delimiter).slice(0, 128)
    const pathCandidates = paths
      .filter(isAbsolute)
      .map((path) => join(path, process.platform === 'win32' ? 'git.exe' : 'git'))
    candidates =
      process.platform === 'win32'
        ? pathCandidates
        : ['/opt/homebrew/bin/git', '/usr/local/bin/git', ...pathCandidates, '/usr/bin/git']
  }
  for (const candidate of candidates) {
    signal.throwIfAborted()
    try {
      // Executable discovery is bounded; it never executes a Project-provided script.
      // oxlint-disable-next-line no-await-in-loop
      await access(candidate)
      // oxlint-disable-next-line no-await-in-loop
      const resolved = await realpath(candidate)
      let insideExcluded = false
      for (const excluded of excludedRoots) {
        if (isPathInsideRoot(resolved, excluded)) {
          insideExcluded = true
          break
        }
      }
      if (insideExcluded) continue
      // oxlint-disable-next-line no-await-in-loop
      const info = await stat(resolved)
      if (!info.isFile() || (process.platform !== 'win32' && (info.mode & 0o111) === 0)) continue
      return resolved
    } catch {
      signal.throwIfAborted()
    }
  }
  throw new Error('Git is required for protected file changes. Install Git and try again.')
}

/**
 * Resolves the first trusted Git executable from `explicitCandidates` (or the default platform
 * candidate list), rejecting any executable located inside `cwd`, any enclosing repository or
 * linked main repository, or any explicitly excluded root.
 */
export async function resolveTrustedGitExecutable(
  cwd: string,
  signal: AbortSignal,
  explicitCandidates?: readonly string[],
  extraExcludeRoots?: readonly string[],
): Promise<string> {
  const excludedRoots = await collectExcludedGitRoots(cwd, signal, extraExcludeRoots)
  return await resolveTrustedGitExecutableWithExcludedRoots(
    excludedRoots,
    signal,
    explicitCandidates,
  )
}
