import { spawn } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import { access, lstat, readFile, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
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
}

export interface WorkspaceGitBufferResult {
  code: number
  stdout: Buffer
  stderr: string
}

/**
 * Inspects effective repo/worktree/included config read-only and returns `-c` overrides that
 * neutralize any repo-defined `filter.*`, `diff.*`, or `merge.*` drivers so Git never runs repo-configured code.
 */
export async function readRepoDriverDisableArgs(
  cwd: string,
  signal: AbortSignal,
): Promise<string[]> {
  const result = await workspaceGitBuffer(
    ['config', '--includes', '--name-only', '-z', '--get-regexp', '^(filter|diff|merge)\\.'],
    cwd,
    signal,
    { maxOutputBytes: 64 * 1024, allowedExitCodes: [0, 1] },
  )
  if (result.code !== 0 || result.stdout.length === 0) return []
  let decodedOutput: string
  try {
    decodedOutput = new TextDecoder('utf-8', { fatal: true }).decode(result.stdout)
  } catch {
    throw new Error('Repository Git driver configuration cannot be neutralized safely.')
  }
  const filterDrivers = new Set<string>()
  const diffDrivers = new Set<string>()
  const mergeDrivers = new Set<string>()
  for (const rawLine of decodedOutput.split('\0')) {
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
  for (const name of mergeDrivers) {
    // Empty merge.*.driver crashes or fails Git's run_command(""); rebind to built-in
    // git-merge-file without repo-controlled %P/%S/%X/%Y placeholders and reset recursive.
    overrides.push(
      '-c',
      `merge.${name}.driver=git-merge-file --marker-size=%L %A %O %B`,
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

/** Hardened, bounded Git subprocess returning raw bytes (safe for binary blobs and `-z` output). */
export async function workspaceGitBuffer(
  args: string[],
  cwd: string,
  signal: AbortSignal,
  options: WorkspaceGitBufferOptions = {},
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
  let spawned = false
  try {
    const operationSignal = controller.signal
    operationSignal.throwIfAborted()
    const executable = await findGit(
      options.trustRoot ?? cwd,
      operationSignal,
      options.excludeRoots,
    )
    operationSignal.throwIfAborted()
    releaseSlot = await gitChildSemaphore.acquire(
      operationSignal,
      options.priority ?? 'interactive',
    )
    operationSignal.throwIfAborted()

    const env = buildMinimalGitEnv(cwd, options.env)
    const outputFile = options.outputFile
    const maxOutputBytes =
      options.maxOutputBytes ?? (outputFile ? WORKSPACE_FILE_BYTES : DEFAULT_OUTPUT_BYTES)
    const hasStdin = options.stdin !== undefined
    const gitArgs = [
      '--no-pager',
      '--no-replace-objects',
      ...[
        'core.hooksPath=/dev/null',
        'core.attributesFile=/dev/null',
        'commit.gpgsign=false',
        'tag.gpgsign=false',
        'core.quotepath=false',
        'core.autocrlf=false',
        'core.fsmonitor=false',
        'core.sshCommand=false',
        'safe.bareRepository=explicit',
        'maintenance.auto=false',
        'gc.auto=0',
        'submodule.recurse=false',
        'diff.external=',
        'add.ignoreErrors=false',
      ].flatMap((kv) => ['-c', kv]),
      ...args,
    ]
    const child = hasStdin
      ? spawn(executable, gitArgs, { cwd, env, shell: false, stdio: ['pipe', 'pipe', 'pipe'] })
      : spawn(executable, gitArgs, { cwd, env, shell: false, stdio: ['ignore', 'pipe', 'pipe'] })
    spawned = true
    let childStarted = false
    child.once('spawn', () => {
      childStarted = true
    })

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
    }

    const destroyPipes = (): void => {
      for (const stream of [child.stdout, child.stderr]) {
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
      child.kill()
      forceExit = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          /* ignore */
        }
        exitConfirmation = setTimeout(() => {
          // Physical process exit not confirmed: quarantine its slot until `exit` eventually fires.
          destroyPipes()
          rejectExit?.(new Error('Git exit could not be confirmed after forced termination.'))
        }, EXIT_CONFIRM_MS)
        exitConfirmation.unref?.()
      }, EXIT_GRACE_MS)
      forceExit.unref?.()
    }

    operationSignal.addEventListener('abort', terminate, { once: true })
    if (hasStdin && child.stdin) {
      child.stdin.on('error', () => undefined)
      child.stdin.end(options.stdin)
    }
    child.stderr.on('data', (bytes: Buffer) => {
      const remaining = STDERR_BYTES - stderrBytes
      if (remaining > 0) errors.push(bytes.subarray(0, remaining))
      stderrBytes += bytes.length
    })
    const boundedOutput = new Transform({
      transform(bytes: Buffer, _encoding, callback) {
        stdoutBytes += bytes.length
        if (stdoutBytes > maxOutputBytes) {
          terminate()
          callback(new Error('Git output exceeded the workspace operation budget.'))
          return
        }
        if (outputFile) callback(null, bytes)
        else {
          output.push(bytes)
          callback()
        }
      },
    })

    const exit = new Promise<number>((resolve, reject) => {
      rejectExit = reject
      child.once('error', (err) => {
        // Release immediately ONLY when OS never started the child; post-spawn errors (e.g. kill
        // signal failure) must keep holding the physical slot until `exit` confirms process death.
        if (!childStarted) {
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
    const drain = outputFile
      ? pipeline(
          child.stdout,
          boundedOutput,
          createWriteStream(outputFile, { flags: 'wx', mode: 0o600 }),
          { signal: operationSignal },
        )
      : pipeline(child.stdout, boundedOutput, { signal: operationSignal })

    try {
      const [code] = await Promise.all([exit, drain])
      operationSignal.throwIfAborted()
      const stderr = Buffer.concat(errors).toString('utf8').trim()
      const allowed = options.allowedExitCodes
      const codeOk = allowed
        ? allowed.includes(code)
        : options.allowNonZero
          ? code < 128
          : code === 0
      if (!codeOk) {
        throw new Error(stderr || `Git command exited with code ${code}.`)
      }
      return { code, stdout: Buffer.concat(output), stderr }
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
      child.stderr.removeAllListeners('data')
      if (!child.stderr.destroyed) child.stderr.destroy()
    }
  } finally {
    // Only release here if setup threw before `spawn()` returned a physical child process.
    if (!spawned && releaseSlot) {
      const fn = releaseSlot
      releaseSlot = undefined
      fn()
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
      // oxlint-disable-next-line no-await-in-loop -- Tiny explicit exclusion list (<= 4 roots).
      const canonicalExtra = await realpath(extra).catch(() => resolvePath(extra))
      excludedRoots.add(canonicalExtra)
    }
  }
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

async function findGit(
  cwd: string,
  signal: AbortSignal,
  extraExcludeRoots?: readonly string[],
): Promise<string> {
  return resolveTrustedGitExecutable(cwd, signal, undefined, extraExcludeRoots)
}
