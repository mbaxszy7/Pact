import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { access, opendir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'

import type { RuntimeAgentId, RuntimeAgentReadiness } from '@pact/contracts'

import { RUNTIME_MINIMUM_VERSIONS } from '@pact/contracts'

import { OwnedProcessGroup } from '../owned-process-group'
import {
  AgyProbeError,
  isAgyProbeSettled,
  isUnsafeWindowsCmdPath,
  reconcileSettledAgyProbeArtifact,
  removeDirConfirmed,
  resolveTrustedWindowsCmdExe,
  runAgyAcpProbe,
  type AgyAcpSessionContext,
  type UnconfirmedAgyProbeArtifact,
} from './agy-acp-probe'

const LOOKUP_PROBE_TIMEOUT_MS = 4_000
const VERSION_PROBE_TIMEOUT_MS = 6_000
const AUTH_PROBE_TIMEOUT_MS = 8_000
const RETRY_PROBE_TIMEOUT_MS = 6_000
const VERSION_RETRY_MIN_REMAINING_MS = 18_500
const AUTH_RETRY_MIN_REMAINING_MS = 10_500
const AGY_ACP_INIT_TIMEOUT_MS = 4_000
const AGY_ACP_SESSION_TIMEOUT_MS = 22_000
const AGY_ACP_EXTENDED_SESSION_TIMEOUT_MS = 32_000
const AGY_ACP_MAX_FRAME_BYTES = 256 * 1024
const AGY_ACP_MAX_TOTAL_BYTES = 2 * 1024 * 1024
export const READINESS_RPC_BUDGET_MS = 27_500
const AGY_ACP_CLEANUP_RESERVE_MS = 4_500
export const CLI_PROBE_CLEANUP_RESERVE_MS = 4_000
const READINESS_REPLY_MARGIN_MS = 500
export const MAX_CAPTURE_BYTES = 64 * 1024
const INSTALLATION_DISCOVERY_MS = 1_000
const INSTALLATION_DISCOVERY_ENTRIES = 128
const INSTALLATION_DISCOVERY_BYTES = 64 * 1024
const MAX_ACTIVE_AGY_PROBES = 2
export const MAX_UNCONFIRMED_AGY_PROBE_DIRS = 16
const MAX_ACTIVE_CLI_PROBES_PER_AGENT = 4

export type ReadinessDiagnosticReason =
  | 'version_timeout'
  | 'auth_timeout'
  | 'not_signed_in'
  | 'startup_failed'
  | 'unsupported_version'
  | 'missing'
  | 'cannot_verify'
  | 'close_unconfirmed'
  | 'timeout_absorbed'

export interface ExecutableFingerprint {
  readonly executablePath: string
  readonly size: number
  readonly mtimeMs: number
  readonly ctimeMs: number
  readonly ino: number
  readonly contentSha256?: string | undefined
}

export type ExecutableDiscoverySource = 'selected' | 'windows_desktop' | 'discovered'

export interface AgentProbeExecution {
  readonly raw: RuntimeAgentReadiness
  readonly reason?: ReadinessDiagnosticReason
  readonly durationMs: number
  readonly exitCode?: number | null
  readonly discoverySource?: ExecutableDiscoverySource
  readonly preFingerprint?: ExecutableFingerprint
}

export class PreSpawnBudgetExhaustedError extends Error {
  constructor(message = 'Runtime preparation deadline reached.') {
    super(message)
    this.name = 'PreSpawnBudgetExhaustedError'
  }
}

export class PreSpawnUnverifiableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PreSpawnUnverifiableError'
  }
}

export type PriorityLookupResult =
  | { readonly kind: 'found'; readonly executablePath: string }
  | { readonly kind: 'absent' }
  | { readonly kind: 'unverifiable'; readonly reason: string }

export interface AgySessionHookDispatch {
  readonly useExtendedTimeout: boolean
  readonly onNotification: (method: string, params: unknown) => void
  readonly runHooks: (
    context: AgyAcpSessionContext,
    cliVersion: string | undefined,
  ) => Promise<void>
}

type FixedCliProbeCommand = 'version' | 'claude_auth' | 'codex_auth'
type FixedLookupCommand =
  | 'where_claude'
  | 'where_codex'
  | 'where_agy'
  | 'zsh_claude'
  | 'zsh_codex'
  | 'zsh_agy'

interface ProbeCommandResult {
  exitCode: number | null
  output: string
  timedOut: boolean
  failedToStart: boolean
  closeUnconfirmed?: boolean
  preSpawnBudgetExhausted?: boolean
}

export function runtimeAgentDisplayName(agentId: RuntimeAgentId): string {
  if (agentId === 'claude') return 'Claude Code'
  if (agentId === 'codex') return 'Codex'
  return 'Antigravity'
}

function fixedCliProbeArgs(command: FixedCliProbeCommand): {
  readonly argv: readonly string[]
  readonly windowsCmdSuffix: string
} {
  if (command === 'version') return { argv: ['--version'], windowsCmdSuffix: '--version' }
  if (command === 'claude_auth')
    return { argv: ['auth', 'status'], windowsCmdSuffix: 'auth status' }
  return { argv: ['login', 'status'], windowsCmdSuffix: 'login status' }
}

function fixedLookupArgs(command: FixedLookupCommand): {
  readonly executable: string
  readonly argv: readonly string[]
} {
  if (command === 'where_claude') return { executable: 'where.exe', argv: ['claude'] }
  if (command === 'where_codex') return { executable: 'where.exe', argv: ['codex'] }
  if (command === 'where_agy') return { executable: 'where.exe', argv: ['agy'] }
  if (command === 'zsh_claude')
    return { executable: '/bin/zsh', argv: ['-lc', 'command -v claude'] }
  if (command === 'zsh_codex') return { executable: '/bin/zsh', argv: ['-lc', 'command -v codex'] }
  return { executable: '/bin/zsh', argv: ['-lc', 'command -v agy'] }
}

export interface RuntimeCliProbeEngineHost {
  readonly options: { discoverShellPath?: boolean; env?: NodeJS.ProcessEnv }
  readonly environmentAbort: AbortController
  readonly agyProbes: Set<OwnedProcessGroup>
  readonly unconfirmedAgyProbes: Map<OwnedProcessGroup, UnconfirmedAgyProbeArtifact>
  readonly pendingArtifactCleanupsByProvider: Map<RuntimeAgentId, Set<Promise<unknown>>>
  readonly unconfirmedAgyProbeDirs: Set<string>
  readonly activeAgyDirCleanups: Map<string, Promise<boolean>>
  readonly cliProbes: Map<RuntimeAgentId, Set<OwnedProcessGroup>>
  readonly unconfirmedCliProbes: Map<RuntimeAgentId, Set<OwnedProcessGroup>>
  readonly inFlightFsOps: Set<Promise<void>>
  isDisposed(): boolean
  getDisposeFlushDeadlineAt(): number | undefined
  setLastAcpAgentInfoVersion(version: string | undefined): void
  effectiveEnv(): NodeJS.ProcessEnv
  pruneSettledCliProbes(provider: RuntimeAgentId): void
  unconfirmedProviderProbes(provider: RuntimeAgentId): readonly OwnedProcessGroup[]
  hasUnconfirmedCleanup(agentId: RuntimeAgentId): boolean
  fingerprintExecutable(
    executablePath: string,
    signal?: AbortSignal,
    deadlineAt?: number,
  ): Promise<ExecutableFingerprint | undefined>
  findExecutable(
    agentId: RuntimeAgentId,
    selectedPath: string | undefined,
    signal?: AbortSignal,
    deadlineAt?: number,
  ): Promise<string | undefined>
  runTrackedFsOp<T>(fn: () => Promise<T>, signal?: AbortSignal, deadlineAt?: number): Promise<T>
}

export const MAX_IN_FLIGHT_FS_OPS = 64

export async function waitWithAbortAndDeadline<T = unknown>(
  target: Promise<T>,
  signal?: AbortSignal,
  deadlineAt?: number,
): Promise<T> {
  signal?.throwIfAborted()
  const waiters: Array<Promise<never>> = []
  let onAbort: (() => void) | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  if (signal) {
    waiters.push(
      new Promise<never>((_, reject) => {
        onAbort = () => reject(signal.reason)
        signal.addEventListener('abort', onAbort, { once: true })
        if (signal.aborted) onAbort()
      }),
    )
  }
  if (deadlineAt !== undefined) {
    const remainingMs = deadlineAt - Date.now()
    if (remainingMs <= 0) {
      if (onAbort && signal) signal.removeEventListener('abort', onAbort)
      throw new PreSpawnBudgetExhaustedError()
    }
    waiters.push(
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new PreSpawnBudgetExhaustedError()), remainingMs)
        timer.unref?.()
      }),
    )
  }
  try {
    return await Promise.race([target, ...waiters])
  } finally {
    if (onAbort && signal) signal.removeEventListener('abort', onAbort)
    clearTimeout(timer)
  }
}

export async function awaitAllWithinDeadline(
  promises: readonly Promise<unknown>[],
  flushDeadlineAt?: number,
): Promise<boolean> {
  if (promises.length === 0) return true
  const allSettled = Promise.allSettled(promises).then(() => true)
  if (flushDeadlineAt === undefined) {
    return await allSettled
  }
  const remainingMs = flushDeadlineAt - Date.now()
  if (remainingMs <= 0) return false
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      allSettled,
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), remainingMs)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

const SHELL_EXECUTION_MS = 2_000
const SHELL_TOTAL_MS = 3_000
const MAX_PATH_ENTRIES = 128

export class MacOsShellPathGate {
  private task: Promise<void> | undefined
  private inFlight = false
  private refreshSeq = 0
  private inheritedPath: string | undefined
  private activeOwner: OwnedProcessGroup | undefined
  private unconfirmedCloseError: Error | undefined
  private canReconcileUnconfirmedOwner = false

  constructor(
    private readonly options: {
      readonly readInheritedPath: () => string
      readonly environmentSignal: AbortSignal
      readonly isDisposed: () => boolean
      readonly onRefreshStarted: () => void
    },
  ) {}

  private reconcileActiveOwner(): void {
    const owner = this.activeOwner
    if (!owner || !this.canReconcileUnconfirmedOwner) return
    if (owner.released || owner.settledAfterCloseTimeout()) {
      this.activeOwner = undefined
      this.canReconcileUnconfirmedOwner = false
      if (this.unconfirmedCloseError) {
        this.unconfirmedCloseError = undefined
        if (!this.inFlight) this.task = undefined
      }
    }
  }

  unconfirmedOwnerError(): Error | undefined {
    this.reconcileActiveOwner()
    if (this.unconfirmedCloseError) return this.unconfirmedCloseError
    if (this.activeOwner) return new Error('The shell process was not released.')
    return undefined
  }

  async waitForSettlement(): Promise<void> {
    if (this.task) await this.task.catch(() => undefined)
  }

  isSettled(): boolean {
    this.reconcileActiveOwner()
    return Boolean(this.task && !this.inFlight && !this.unconfirmedCloseError && !this.activeOwner)
  }

  async prepare(
    signal?: AbortSignal,
    deadlineAt?: number,
    options?: { readonly refreshShellPath?: boolean },
  ): Promise<void> {
    signal?.throwIfAborted()
    if (this.options.isDisposed()) throw new Error('Runtime preparation is shutting down.')
    if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
      throw new PreSpawnBudgetExhaustedError()
    }
    this.reconcileActiveOwner()
    if (this.unconfirmedCloseError) {
      throw this.unconfirmedCloseError
    }
    if (options?.refreshShellPath) {
      const requestedSeq = this.refreshSeq
      while (this.inFlight && this.task) {
        const currentTask = this.task
        // oxlint-disable-next-line no-await-in-loop -- Serialize concurrent shell PATH refreshes without overlapping OwnedProcessGroup instances.
        await (!signal && deadlineAt === undefined
          ? currentTask
          : waitWithAbortAndDeadline(currentTask, signal, deadlineAt))
        signal?.throwIfAborted()
        if (this.options.isDisposed()) throw new Error('Runtime preparation is shutting down.')
        this.reconcileActiveOwner()
        if (this.unconfirmedCloseError) throw this.unconfirmedCloseError
        // Coalesce onto a refresh started after our call began, then await activeTask below.
        if (this.refreshSeq > requestedSeq) break
      }
      if (this.refreshSeq === requestedSeq) {
        this.refreshSeq += 1
        this.options.onRefreshStarted()
        this.startResolution()
      }
    } else if (!this.task) {
      this.startResolution()
    }
    const activeTask = this.task
    if (activeTask) {
      if (!signal && deadlineAt === undefined) await activeTask
      else await waitWithAbortAndDeadline(activeTask, signal, deadlineAt)
    }
    signal?.throwIfAborted()
    if (this.options.isDisposed()) throw new Error('Runtime preparation is shutting down.')
    if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
      throw new PreSpawnBudgetExhaustedError()
    }
  }

  private startResolution(): void {
    this.inFlight = true
    const run = this.resolveOnce()
      .catch((error: unknown) => {
        const retainedOwner = this.activeOwner
        if (retainedOwner) {
          this.unconfirmedCloseError =
            error instanceof Error ? error : new Error('The shell process was not released.')
          const isUnconfirmedClose =
            typeof error === 'object' &&
            error !== null &&
            Reflect.get(error, 'code') === 'unconfirmed_process'
          this.canReconcileUnconfirmedOwner = isUnconfirmedClose || !retainedOwner.released
          if (this.canReconcileUnconfirmedOwner) {
            void retainedOwner.whenReleased().then(() => {
              if (this.activeOwner === retainedOwner) this.reconcileActiveOwner()
              return undefined
            })
          }
        }
        throw error
      })
      .finally(() => {
        this.inFlight = false
      })
    // Prevent unhandled rejections if a caller detaches via AbortSignal before settle.
    void run.catch(() => undefined)
    this.task = run
  }

  private async resolveOnce(): Promise<void> {
    const inheritedPath = (this.inheritedPath ??= this.options.readInheritedPath())
    const deadline = Date.now() + SHELL_TOTAL_MS
    const executionDeadline = deadline - (SHELL_TOTAL_MS - SHELL_EXECUTION_MS)
    const marker = `\0PACT_PATH_${randomUUID()}\0`
    const output: Buffer[] = []
    let capturedBytes = 0
    let finished = false
    let localOwner: OwnedProcessGroup | undefined
    let resolveResult!: (value: string | undefined) => void
    const result = new Promise<string | undefined>((resolve) => {
      resolveResult = resolve
    })
    const settle = (value?: string): void => {
      if (finished) return
      finished = true
      resolveResult(value)
    }
    const stop = (): void => settle()
    const current = (): boolean =>
      !finished && !this.options.isDisposed() && Date.now() < executionDeadline
    const timer = setTimeout(stop, SHELL_EXECUTION_MS)
    const signal = this.options.environmentSignal
    signal.addEventListener('abort', stop, { once: true })
    if (signal.aborted) stop()
    // Startup output is untrusted and may contain secrets. Count both streams, retain only bounded
    // stdout in memory for the framed PATH, and never send either stream to diagnostics.
    const capture = (chunk: Buffer, stdout: boolean): void => {
      if (!current()) return stop()
      capturedBytes += chunk.length
      if (capturedBytes > MAX_CAPTURE_BYTES) return stop()
      if (stdout) output.push(chunk)
    }
    void (async () => {
      const home = await realpath(homedir())
      if (!current()) return stop()
      const environment: NodeJS.ProcessEnv = { ...process.env }
      if (inheritedPath) environment.PATH = inheritedPath
      else delete environment.PATH
      delete environment.ZDOTDIR
      delete environment.PWD
      delete environment.OLDPWD
      const owner = new OwnedProcessGroup({ ephemeral: true })
      localOwner = owner
      this.activeOwner = owner
      const child = owner.spawn(
        '/bin/zsh',
        [
          '-lic',
          // Keep the shell alive until its process-group identity has been observed. EOF makes
          // read return 1, so terminate explicitly with zero after clearing exit/history hooks.
          `unset HISTFILE; unsetopt RCS; builtin printf '\\0${marker.slice(1, -1)}\\0%s\\0' "$PATH"; builtin read -r _pact_path_ack; exit 0`,
        ],
        { cwd: home, env: environment },
      )
      child.stdout.on('data', (chunk: Buffer) => capture(chunk, true))
      child.stderr.on('data', (chunk: Buffer) => capture(chunk, false))
      child.once('error', stop)
      child.once('close', (code) => {
        if (!current() || code !== 0) return stop()
        const text = Buffer.concat(output).toString('utf8')
        const start = text.indexOf(marker)
        const end = text.indexOf('\0', start + marker.length)
        if (start < 0 || end < 0 || text.indexOf(marker, start + marker.length) >= 0) return stop()
        settle(text.slice(start + marker.length, end))
      })
      await owner.observe()
      if (!current()) return stop()
      child.stdin.end()
    })().catch(stop)

    let shellPath: string | undefined
    try {
      shellPath = await result
    } finally {
      finished = true
      clearTimeout(timer)
      signal.removeEventListener('abort', stop)
      // Cleanup failure rejects the shared gate and retains this owner. No retry or partial PATH
      // can turn an unconfirmed shell exit into a successful runtime preparation.
      if (localOwner) {
        await localOwner.close(Math.min(deadline, Date.now() + SHELL_TOTAL_MS - SHELL_EXECUTION_MS))
        if (this.activeOwner === localOwner) {
          this.activeOwner = undefined
        }
      }
    }
    if (shellPath === undefined || this.options.isDisposed() || Date.now() >= deadline) return
    const paths = [inheritedPath ? inheritedPath.split(delimiter) : [], shellPath.split(delimiter)]
    if (
      paths.some(
        (entries) =>
          entries.length > MAX_PATH_ENTRIES || entries.some((entry) => !isAbsolute(entry)),
      )
    )
      return
    const merged = [...new Set(paths.flat())]
    const effectivePath = merged.join(delimiter)
    if (merged.length > MAX_PATH_ENTRIES || Buffer.byteLength(effectivePath) > MAX_CAPTURE_BYTES)
      return
    // Probes, model catalogs, recovery and native Agent children all inherit this same snapshot.
    process.env.PATH = effectivePath
  }
}

export class RuntimeCliProbeEngine {
  constructor(private readonly host: RuntimeCliProbeEngineHost) {}

  async probeAgent(
    agentId: RuntimeAgentId,
    selectedPath: string | undefined,
    signal?: AbortSignal,
    deadlineAt?: number,
    trackCleanupTask?: (task: Promise<void>) => void,
    agySessionDispatch?: AgySessionHookDispatch,
  ): Promise<AgentProbeExecution> {
    const startedAt = Date.now()
    const effectiveDeadlineAt = deadlineAt ?? startedAt + READINESS_RPC_BUDGET_MS
    const checkedAt = new Date(startedAt).toISOString()
    let executablePath: string | undefined
    let discoverySource: ExecutableDiscoverySource | undefined
    let preFingerprint: ExecutableFingerprint | undefined
    const finish = (
      raw: RuntimeAgentReadiness,
      reason?: ReadinessDiagnosticReason,
      exitCode?: number | null,
    ): AgentProbeExecution => ({
      raw,
      ...(reason ? { reason } : {}),
      durationMs: Math.max(0, Date.now() - startedAt),
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(discoverySource ? { discoverySource } : {}),
      ...(preFingerprint ? { preFingerprint } : {}),
    })
    try {
      signal?.throwIfAborted()
      if (this.host.unconfirmedProviderProbes(agentId).length > 0) {
        return finish(
          {
            agentId,
            state: 'cannot_verify',
            ...(selectedPath ? { executablePath: selectedPath } : {}),
            detailCode: 'runtime.cli.detail.cleanup_unconfirmed',
            checkedAt,
          },
          'close_unconfirmed',
        )
      }
      executablePath = await this.host.findExecutable(agentId, selectedPath, signal, deadlineAt)
      signal?.throwIfAborted()
      discoverySource =
        executablePath && selectedPath && executablePath === selectedPath
          ? 'selected'
          : 'discovered'
      if (!executablePath) {
        return finish(
          {
            agentId,
            state: 'missing',
            detailCode: selectedPath
              ? 'runtime.cli.detail.missing_selected'
              : 'runtime.cli.detail.missing_auto',
            checkedAt,
          },
          'missing',
        )
      }
      preFingerprint = await this.host.fingerprintExecutable(
        executablePath,
        signal,
        effectiveDeadlineAt,
      )
      signal?.throwIfAborted()

      // --version is both the version source and the bounded "can this executable start?" probe. It
      // deliberately avoids a model request, network quota, or workspace access.
      let version = await this.runCliProbeCommand(
        agentId,
        executablePath,
        'version',
        signal,
        deadlineAt,
        VERSION_PROBE_TIMEOUT_MS,
      )
      signal?.throwIfAborted()
      if (
        agentId !== 'agy' &&
        version.timedOut &&
        !version.closeUnconfirmed &&
        !signal?.aborted &&
        !this.host.isDisposed() &&
        effectiveDeadlineAt - Date.now() >= VERSION_RETRY_MIN_REMAINING_MS
      ) {
        version = await this.runCliProbeCommand(
          agentId,
          executablePath,
          'version',
          signal,
          deadlineAt,
          RETRY_PROBE_TIMEOUT_MS,
        )
        signal?.throwIfAborted()
      }
      if (version.closeUnconfirmed) {
        return finish(
          {
            agentId,
            state: 'cannot_verify',
            executablePath,
            detailCode: 'runtime.cli.detail.cleanup_unconfirmed',
            checkedAt,
          },
          'close_unconfirmed',
        )
      }
      if (version.preSpawnBudgetExhausted) {
        return finish(
          {
            agentId,
            state: 'cannot_verify',
            executablePath,
            detailCode: 'runtime.cli.detail.budget_exhausted',
            checkedAt,
          },
          'cannot_verify',
        )
      }
      if (version.timedOut) {
        return finish(
          {
            agentId,
            state: 'cannot_verify',
            executablePath,
            detailCode: 'runtime.cli.detail.version_timeout',
            checkedAt,
          },
          'version_timeout',
        )
      }
      if (version.failedToStart || version.exitCode !== 0) {
        return finish(
          {
            agentId,
            state: 'startup_failed',
            executablePath,
            detailCode: 'runtime.cli.detail.startup_failed',
            checkedAt,
          },
          'startup_failed',
          version.exitCode,
        )
      }

      const versionText = this.parseVersionLine(version.output)
      const minimumVersion = RUNTIME_MINIMUM_VERSIONS[agentId]
      const agentName = runtimeAgentDisplayName(agentId)
      const compatibility = this.versionCompatibility(versionText, minimumVersion)
      if (compatibility !== 'supported') {
        return finish(
          {
            agentId,
            state: compatibility === 'outdated' ? 'unsupported_version' : 'cannot_verify',
            executablePath,
            ...(versionText ? { version: versionText } : {}),
            detailCode:
              compatibility === 'outdated'
                ? 'runtime.cli.detail.unsupported_version'
                : 'runtime.cli.detail.version_unreadable',
            detailParams: { agent: agentName, minimumVersion },
            checkedAt,
          },
          compatibility === 'outdated' ? 'unsupported_version' : 'cannot_verify',
        )
      }

      if (agentId === 'agy') {
        const agyOutcome = await this.probeAgyAuthentication(
          executablePath,
          versionText,
          checkedAt,
          signal,
          deadlineAt,
          trackCleanupTask,
          agySessionDispatch,
        )
        return finish(agyOutcome.raw, agyOutcome.reason)
      }

      // Each CLI owns its authentication truth. Exit 0 means the CLI accepted an effective login or
      // API configuration; Pact does not inspect credential files itself.
      const authCommand: FixedCliProbeCommand = agentId === 'claude' ? 'claude_auth' : 'codex_auth'
      let auth = await this.runCliProbeCommand(
        agentId,
        executablePath,
        authCommand,
        signal,
        deadlineAt,
        AUTH_PROBE_TIMEOUT_MS,
      )
      signal?.throwIfAborted()
      if (
        auth.timedOut &&
        !auth.closeUnconfirmed &&
        !signal?.aborted &&
        !this.host.isDisposed() &&
        effectiveDeadlineAt - Date.now() >= AUTH_RETRY_MIN_REMAINING_MS
      ) {
        auth = await this.runCliProbeCommand(
          agentId,
          executablePath,
          authCommand,
          signal,
          deadlineAt,
          RETRY_PROBE_TIMEOUT_MS,
        )
        signal?.throwIfAborted()
      }
      if (auth.closeUnconfirmed) {
        return finish(
          {
            agentId,
            state: 'cannot_verify',
            executablePath,
            ...(versionText ? { version: versionText } : {}),
            detailCode: 'runtime.cli.detail.cleanup_unconfirmed',
            checkedAt,
          },
          'close_unconfirmed',
        )
      }
      if (auth.exitCode === 0 && !auth.timedOut && !auth.failedToStart) {
        return finish({
          agentId,
          state: 'ready',
          executablePath,
          ...(versionText ? { version: versionText } : {}),
          checkedAt,
        })
      }

      if (auth.exitCode === 1 && !auth.timedOut && !auth.failedToStart) {
        return finish(
          {
            agentId,
            state: 'authentication_required',
            executablePath,
            ...(versionText ? { version: versionText } : {}),
            detailCode:
              agentId === 'claude'
                ? 'runtime.cli.detail.auth_required_claude'
                : 'runtime.cli.detail.auth_required_codex',
            checkedAt,
          },
          'not_signed_in',
          auth.exitCode,
        )
      }

      if (auth.preSpawnBudgetExhausted) {
        return finish(
          {
            agentId,
            state: 'cannot_verify',
            executablePath,
            ...(versionText ? { version: versionText } : {}),
            detailCode: 'runtime.cli.detail.budget_exhausted',
            checkedAt,
          },
          'cannot_verify',
        )
      }
      if (auth.timedOut) {
        return finish(
          {
            agentId,
            state: 'cannot_verify',
            executablePath,
            ...(versionText ? { version: versionText } : {}),
            detailCode: 'runtime.cli.detail.auth_timeout',
            checkedAt,
          },
          'auth_timeout',
        )
      }

      return finish(
        {
          agentId,
          state: auth.failedToStart ? 'startup_failed' : 'cannot_verify',
          executablePath,
          ...(versionText ? { version: versionText } : {}),
          detailCode: auth.failedToStart
            ? 'runtime.cli.detail.auth_startup_failed'
            : 'runtime.cli.detail.auth_unrecognized',
          checkedAt,
        },
        auth.failedToStart ? 'startup_failed' : 'cannot_verify',
        auth.exitCode,
      )
    } catch (error) {
      signal?.throwIfAborted()
      if (this.host.isDisposed()) {
        throw new Error('Runtime preparation is shutting down.', { cause: error })
      }
      return finish(
        {
          agentId,
          state: 'cannot_verify',
          ...(executablePath ? { executablePath } : {}),
          detailCode: 'runtime.cli.detail.verification_failed',
          detailParams: { agent: runtimeAgentDisplayName(agentId) },
          checkedAt,
        },
        this.host.hasUnconfirmedCleanup(agentId) ? 'close_unconfirmed' : 'cannot_verify',
      )
    }
  }

  private recordUnconfirmedAgyProbeDir(dirPath: string): void {
    this.host.unconfirmedAgyProbeDirs.add(dirPath)
  }

  private ensureAgyDirCleanup(
    probeRoot: string,
    cleanupFn: () => Promise<boolean>,
    trackCleanupTask?: (task: Promise<void>) => void,
  ): Promise<boolean> {
    const existing = this.host.activeAgyDirCleanups.get(probeRoot)
    if (existing) {
      trackCleanupTask?.(existing.then(() => undefined))
      return existing
    }
    const agyCleanups = this.host.pendingArtifactCleanupsByProvider.get('agy')!
    let trackedTask!: Promise<boolean>
    trackedTask = Promise.resolve()
      .then(cleanupFn)
      .catch(() => false)
      .then((removed) => {
        if (removed) {
          this.host.unconfirmedAgyProbeDirs.delete(probeRoot)
        } else {
          this.recordUnconfirmedAgyProbeDir(probeRoot)
        }
        return removed
      })
      .finally(() => {
        if (this.host.activeAgyDirCleanups.get(probeRoot) === trackedTask) {
          this.host.activeAgyDirCleanups.delete(probeRoot)
        }
        agyCleanups.delete(trackedTask)
      })
    this.host.activeAgyDirCleanups.set(probeRoot, trackedTask)
    agyCleanups.add(trackedTask)
    trackCleanupTask?.(trackedTask.then(() => undefined))
    return trackedTask
  }

  async reconcileUnconfirmedAgyProbeDirs(deadlineAt?: number): Promise<boolean> {
    const pending = [...this.host.unconfirmedAgyProbeDirs]
    if (pending.length === 0) return false
    const tasks = pending.map((dirPath) =>
      this.ensureAgyDirCleanup(dirPath, () => removeDirConfirmed(dirPath)),
    )
    const settled = await awaitAllWithinDeadline(tasks, deadlineAt)
    if (!settled) return true
    return this.host.unconfirmedAgyProbeDirs.size >= MAX_UNCONFIRMED_AGY_PROBE_DIRS
  }

  async reconcileUnconfirmedAgyProbes(deadlineAt?: number): Promise<boolean> {
    const settledEntries: Array<[OwnedProcessGroup, UnconfirmedAgyProbeArtifact]> = []
    for (const entry of this.host.unconfirmedAgyProbes.entries()) {
      if (isAgyProbeSettled(entry[0])) settledEntries.push(entry)
    }
    const tasks = settledEntries.map(([probe, artifact]) => {
      // Register the single-flight cleanup task in `pendingArtifactCleanupsByProvider` BEFORE
      // detaching the settled process record so `dispose()` always observes continuous ownership.
      const task = this.ensureAgyDirCleanup(artifact.probeRoot, () =>
        reconcileSettledAgyProbeArtifact(artifact),
      )
      this.host.unconfirmedAgyProbes.delete(probe)
      this.host.agyProbes.delete(probe)
      return task
    })
    const settled = await awaitAllWithinDeadline(tasks, deadlineAt)
    if (!settled) return true
    return this.host.unconfirmedAgyProbes.size > 0
  }

  private ownAgyProbe(
    signal: AbortSignal,
    onCloseInput: () => void | Promise<void>,
  ): OwnedProcessGroup {
    signal.throwIfAborted()
    for (const candidate of this.host.agyProbes) {
      if (isAgyProbeSettled(candidate) && !this.host.unconfirmedAgyProbes.has(candidate)) {
        this.host.agyProbes.delete(candidate)
      }
    }
    if (this.host.isDisposed() || this.host.agyProbes.size >= MAX_ACTIVE_AGY_PROBES) {
      throw new AgyProbeError('close_unconfirmed', 'Antigravity probe capacity is unavailable.')
    }
    const probe = new OwnedProcessGroup({ signal, onCloseInput, ephemeral: true })
    this.host.agyProbes.add(probe)
    return probe
  }

  private async probeAgyAuthentication(
    executablePath: string,
    cliVersion: string | undefined,
    checkedAt: string,
    signal?: AbortSignal,
    deadlineAt?: number,
    trackCleanupTask?: (task: Promise<void>) => void,
    agySessionDispatch?: AgySessionHookDispatch,
  ): Promise<{ readonly raw: RuntimeAgentReadiness; readonly reason?: ReadinessDiagnosticReason }> {
    const effectiveDeadlineAt = deadlineAt ?? Date.now() + READINESS_RPC_BUDGET_MS
    const [probesUnconfirmed, dirsBlocked] = await Promise.all([
      this.reconcileUnconfirmedAgyProbes(effectiveDeadlineAt),
      this.reconcileUnconfirmedAgyProbeDirs(effectiveDeadlineAt),
    ])
    if (
      probesUnconfirmed ||
      dirsBlocked ||
      (this.host.pendingArtifactCleanupsByProvider.get('agy')?.size ?? 0) >=
        MAX_UNCONFIRMED_AGY_PROBE_DIRS
    ) {
      return {
        raw: {
          agentId: 'agy',
          state: 'cannot_verify',
          executablePath,
          ...(cliVersion ? { version: cliVersion } : {}),
          detailCode: 'runtime.cli.detail.cleanup_unconfirmed',
          checkedAt,
        },
        reason: 'close_unconfirmed',
      }
    }
    const businessDeadlineAt = effectiveDeadlineAt - AGY_ACP_CLEANUP_RESERVE_MS
    const closeDeadlineAt = Math.floor(
      Math.max(Date.now() + 1, effectiveDeadlineAt - READINESS_REPLY_MARGIN_MS),
    )
    if (businessDeadlineAt <= Date.now()) {
      return {
        raw: {
          agentId: 'agy',
          state: 'cannot_verify',
          executablePath,
          ...(cliVersion ? { version: cliVersion } : {}),
          detailCode: 'runtime.cli.detail.budget_exhausted',
          checkedAt,
        },
        reason: 'cannot_verify',
      }
    }

    const combinedAbort = new AbortController()
    const onAbort = (): void => combinedAbort.abort(signal?.reason)
    this.host.environmentAbort.signal.addEventListener('abort', onAbort, { once: true })
    signal?.addEventListener('abort', onAbort, { once: true })
    if (this.host.environmentAbort.signal.aborted || signal?.aborted) {
      combinedAbort.abort(signal?.reason ?? this.host.environmentAbort.signal.reason)
    }

    let discoveredAgentInfoVersion: string | undefined
    try {
      await runAgyAcpProbe<void>({
        executablePath,
        ...(this.host.options.env ? { env: this.host.options.env } : {}),
        signal: combinedAbort.signal,
        initializeTimeoutMs: Math.min(
          AGY_ACP_INIT_TIMEOUT_MS,
          Math.max(0, businessDeadlineAt - Date.now()),
        ),
        timeoutMs: agySessionDispatch?.useExtendedTimeout
          ? Math.min(
              AGY_ACP_EXTENDED_SESSION_TIMEOUT_MS,
              Math.max(0, businessDeadlineAt - Date.now()),
            )
          : AGY_ACP_SESSION_TIMEOUT_MS,
        businessDeadlineAt,
        closeDeadlineAt,
        getShutdownDeadlineAt: () => this.host.getDisposeFlushDeadlineAt(),
        maxFrameBytes: AGY_ACP_MAX_FRAME_BYTES,
        maxTotalBytes: AGY_ACP_MAX_TOTAL_BYTES,
        ownProbe: (probeSignal, onCloseInput) => this.ownAgyProbe(probeSignal, onCloseInput),
        onAgentInfoVersion: (agentInfoVersion) => {
          // Record ACP server version separately; RuntimeAgentReadiness.version always reflects CLI --version.
          discoveredAgentInfoVersion = agentInfoVersion
          this.host.setLastAcpAgentInfoVersion(agentInfoVersion)
        },
        onNotification: (method, params) => agySessionDispatch?.onNotification(method, params),
        inspectSession: async (context) => {
          if (agySessionDispatch) {
            await agySessionDispatch.runHooks(context, cliVersion)
          }
        },
        onCloseError: (_error, probe, artifact) => {
          if (!isAgyProbeSettled(probe)) {
            this.host.unconfirmedAgyProbes.set(probe, artifact)
          }
        },
        onProbeSettled: (probe) => {
          if (isAgyProbeSettled(probe)) {
            this.host.unconfirmedAgyProbes.delete(probe)
            this.host.agyProbes.delete(probe)
          }
        },
        reconcileArtifact: async (artifact, options) => {
          const task = this.ensureAgyDirCleanup(
            artifact.probeRoot,
            () => reconcileSettledAgyProbeArtifact(artifact),
            trackCleanupTask,
          )
          if (options?.awaitFullCompletion) {
            return await task
          }
          const remainingForArtifact = effectiveDeadlineAt - Date.now() - 100
          if (remainingForArtifact <= 0) return false
          let timer: ReturnType<typeof setTimeout> | undefined
          try {
            return await Promise.race([
              task,
              new Promise<boolean>((resolve) => {
                timer = setTimeout(() => resolve(false), remainingForArtifact)
              }),
            ])
          } finally {
            clearTimeout(timer)
          }
        },
        trackSetupCleanup: (cleanup) => {
          const agyCleanups = this.host.pendingArtifactCleanupsByProvider.get('agy')!
          const tracked = cleanup
            .catch(() => undefined)
            .finally(() => {
              agyCleanups.delete(tracked)
            })
          agyCleanups.add(tracked)
          trackCleanupTask?.(tracked)
        },
      })
      signal?.throwIfAborted()
      return {
        raw: {
          agentId: 'agy',
          state: 'ready',
          executablePath,
          ...(cliVersion ? { version: cliVersion } : {}),
          ...(discoveredAgentInfoVersion ? { agentInfoVersion: discoveredAgentInfoVersion } : {}),
          checkedAt,
        },
      }
    } catch (error) {
      signal?.throwIfAborted()
      if (this.host.isDisposed()) {
        throw new Error('Runtime preparation is shutting down.', { cause: error })
      }
      const versionFields = {
        ...(cliVersion ? { version: cliVersion } : {}),
        ...(discoveredAgentInfoVersion ? { agentInfoVersion: discoveredAgentInfoVersion } : {}),
      }
      if (error instanceof AgyProbeError) {
        if (error.kind === 'unauthenticated') {
          return {
            raw: {
              agentId: 'agy',
              state: 'authentication_required',
              executablePath,
              ...versionFields,
              detailCode: 'runtime.cli.detail.auth_required_agy',
              checkedAt,
            },
            reason: 'not_signed_in',
          }
        }
        if (error.kind === 'start_failed') {
          return {
            raw: {
              agentId: 'agy',
              state: 'startup_failed',
              executablePath,
              ...versionFields,
              detailCode: 'runtime.cli.detail.auth_startup_failed',
              checkedAt,
            },
            reason: 'startup_failed',
          }
        }
        if (error.kind === 'timeout') {
          if (error.phase === 'pre_spawn') {
            return {
              raw: {
                agentId: 'agy',
                state: 'cannot_verify',
                executablePath,
                ...versionFields,
                detailCode: 'runtime.cli.detail.budget_exhausted',
                checkedAt,
              },
              reason: 'cannot_verify',
            }
          }
          return {
            raw: {
              agentId: 'agy',
              state: 'cannot_verify',
              executablePath,
              ...versionFields,
              detailCode: 'runtime.cli.detail.auth_timeout',
              checkedAt,
            },
            reason: 'auth_timeout',
          }
        }
        if (error.kind === 'close_unconfirmed') {
          return {
            raw: {
              agentId: 'agy',
              state: 'cannot_verify',
              executablePath,
              ...versionFields,
              detailCode: 'runtime.cli.detail.cleanup_unconfirmed',
              checkedAt,
            },
            reason: 'close_unconfirmed',
          }
        }
      }
      return {
        raw: {
          agentId: 'agy',
          state: 'cannot_verify',
          executablePath,
          ...versionFields,
          detailCode: 'runtime.cli.detail.auth_unrecognized',
          checkedAt,
        },
        reason: 'cannot_verify',
      }
    } finally {
      this.host.environmentAbort.signal.removeEventListener('abort', onAbort)
      signal?.removeEventListener('abort', onAbort)
    }
  }

  async findExecutable(
    agentId: RuntimeAgentId,
    selectedPath: string | undefined,
    signal?: AbortSignal,
    deadlineAt?: number,
  ): Promise<string | undefined> {
    // An explicit user choice wins while it remains executable; automatic discovery is only the
    // recovery path when no saved choice exists or the saved file disappeared.
    if (selectedPath && (await this.isExecutable(selectedPath, signal, deadlineAt)))
      return selectedPath
    signal?.throwIfAborted()
    if (agentId === 'claude') {
      const desktop = await this.checkWindowsDesktopClaudePrioritized(signal, deadlineAt)
      if (desktop.kind === 'found') return desktop.executablePath
      if (desktop.kind === 'unverifiable') throw new PreSpawnUnverifiableError(desktop.reason)
    }
    const pathResult = await this.findOnInheritedPathPrioritized(agentId, { signal, deadlineAt })
    if (pathResult.kind === 'found') return pathResult.executablePath
    if (pathResult.kind === 'unverifiable')
      throw new PreSpawnBudgetExhaustedError(pathResult.reason)
    return await this.findWithPlatformLookup(agentId, signal, deadlineAt)
  }

  async checkWindowsDesktopClaudePrioritized(
    signal?: AbortSignal,
    deadlineAt?: number,
  ): Promise<PriorityLookupResult> {
    if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
      return { kind: 'unverifiable', reason: 'Runtime preparation deadline reached.' }
    }
    try {
      const found = await this.findWindowsDesktopClaude(signal, deadlineAt)
      return found ? { kind: 'found', executablePath: found } : { kind: 'absent' }
    } catch (error) {
      if (signal?.aborted) throw error
      if (error instanceof PreSpawnBudgetExhaustedError) {
        return { kind: 'unverifiable', reason: 'Runtime preparation deadline reached.' }
      }
      const code =
        typeof error === 'object' && error !== null && 'code' in error
          ? String(Reflect.get(error, 'code'))
          : undefined
      let reason = 'Native installation discovery failed.'
      if (error instanceof Error && error.message === 'Native installation discovery timed out.') {
        reason = error.message
      } else if (
        error instanceof Error &&
        error.message === 'Native installation discovery exceeds its capacity.'
      ) {
        reason = error.message
      } else if (code === 'EACCES' || code === 'EPERM') {
        reason = 'Native installation discovery was denied access.'
      }
      return { kind: 'unverifiable', reason }
    }
  }

  // The inherited PATH is the cheapest lookup and preserves the environment used to launch Pact.
  // Evaluates PATH directories in priority order in bounded chunks (respecting signal & deadline),
  // returning as soon as a higher-priority executable matches without blocking on slower later
  // entries, and stopping upon reaching `stopAtPath` so cold lookup and cache verification share
  // identical full-PATH precedence without an arbitrary prefix blind spot.
  async findOnInheritedPathPrioritized(
    agentId: RuntimeAgentId,
    options?: {
      readonly stopAtPath?: string | undefined
      readonly signal?: AbortSignal | undefined
      readonly deadlineAt?: number | undefined
    },
  ): Promise<PriorityLookupResult> {
    const names = this.candidateExecutableNames(agentId)
    const directories = (this.host.effectiveEnv().PATH ?? '').split(delimiter).filter(Boolean)
    const stopAtPath = options?.stopAtPath
    const signal = options?.signal
    const deadlineAt = options?.deadlineAt
    const CHUNK_SIZE = 16
    let dirIndex = 0
    let nameIndex = 0
    let hitStopBoundary = false
    while (dirIndex < directories.length && !hitStopBoundary) {
      signal?.throwIfAborted()
      if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
        return { kind: 'unverifiable', reason: 'Runtime preparation deadline reached.' }
      }
      while (this.host.inFlightFsOps.size >= MAX_IN_FLIGHT_FS_OPS) {
        try {
          // oxlint-disable-next-line no-await-in-loop -- Bound total concurrent FS ops across stalled mounts.
          await waitWithAbortAndDeadline(Promise.race(this.host.inFlightFsOps), signal, deadlineAt)
        } catch (error) {
          if (error instanceof PreSpawnBudgetExhaustedError) {
            return { kind: 'unverifiable', reason: 'Runtime preparation deadline reached.' }
          }
          throw error
        }
      }
      const availableSlots = Math.min(
        CHUNK_SIZE * names.length,
        MAX_IN_FLIGHT_FS_OPS - this.host.inFlightFsOps.size,
      )
      if (availableSlots <= 0) continue
      const candidates: string[] = []
      while (
        candidates.length < availableSlots &&
        dirIndex < directories.length &&
        !hitStopBoundary
      ) {
        const candidate = join(directories[dirIndex]!, names[nameIndex]!)
        candidates.push(candidate)
        if (stopAtPath && candidate === stopAtPath) {
          hitStopBoundary = true
          break
        }
        nameIndex += 1
        if (nameIndex >= names.length) {
          nameIndex = 0
          dirIndex += 1
        }
      }
      const checks = candidates.map((candidate) => this.startTrackedIsExecutable(candidate))
      for (let i = 0; i < candidates.length; i += 1) {
        try {
          // oxlint-disable-next-line no-await-in-loop -- Resolve strictly in PATH priority order without waiting on slower lower-priority entries.
          const isMatch = await waitWithAbortAndDeadline(checks[i]!, signal, deadlineAt)
          if (isMatch) return { kind: 'found', executablePath: candidates[i]! }
        } catch (error) {
          if (error instanceof PreSpawnBudgetExhaustedError) {
            return { kind: 'unverifiable', reason: 'Runtime preparation deadline reached.' }
          }
          throw error
        }
      }
    }
    return { kind: 'absent' }
  }

  /** Desktop updates its native CLI separately from PATH installations. Never replace an explicit choice. */
  async findWindowsDesktopClaude(
    signal?: AbortSignal,
    deadlineAt?: number,
  ): Promise<string | undefined> {
    const localAppData = this.host.effectiveEnv().LOCALAPPDATA
    if (process.platform !== 'win32' || !localAppData || !isAbsolute(localAppData)) return undefined
    const discoveryDeadline = Math.min(
      Date.now() + INSTALLATION_DISCOVERY_MS,
      deadlineAt ?? Number.POSITIVE_INFINITY,
    )
    let entries = 0,
      bytes = 0
    const check = (): void => {
      signal?.throwIfAborted()
      if (Date.now() >= discoveryDeadline) {
        if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
          throw new PreSpawnBudgetExhaustedError()
        }
        throw new Error('Native installation discovery timed out.')
      }
    }
    const directories = async (path: string, pattern: RegExp): Promise<string[]> => {
      check()
      let directory
      let abandoned = false
      try {
        directory = await this.host.runTrackedFsOp(
          () =>
            opendir(path, { bufferSize: 16 }).then((dir) => {
              if (abandoned) {
                void dir.close().catch(() => undefined)
              }
              return dir
            }),
          signal,
          discoveryDeadline,
        )
      } catch (error) {
        abandoned = true
        check()
        if (
          typeof error === 'object' &&
          error !== null &&
          'code' in error &&
          error.code === 'ENOENT'
        )
          return []
        throw error
      }
      const names: string[] = []
      try {
        while (true) {
          check()
          // oxlint-disable-next-line no-await-in-loop -- Bounded per-entry tracked read inside caller discovery deadline.
          const entry = await this.host.runTrackedFsOp(
            () => directory.read(),
            signal,
            discoveryDeadline,
          )
          if (entry === null) break
          check()
          bytes += Buffer.byteLength(entry.name)
          if (++entries > INSTALLATION_DISCOVERY_ENTRIES || bytes > INSTALLATION_DISCOVERY_BYTES)
            throw new Error('Native installation discovery exceeds its capacity.')
          if (entry.isDirectory() && pattern.test(entry.name)) names.push(entry.name)
        }
      } finally {
        if (signal?.aborted || Date.now() >= discoveryDeadline) {
          const closeOp = directory.close().then(
            () => undefined,
            () => undefined,
          )
          this.host.inFlightFsOps.add(closeOp)
          void closeOp.finally(() => {
            this.host.inFlightFsOps.delete(closeOp)
          })
        } else {
          await this.host
            .runTrackedFsOp(() => directory.close(), undefined, discoveryDeadline)
            .catch(() => undefined)
        }
      }
      check()
      return names
    }
    const root = join(localAppData, 'Claude-Data')
    const installations: Array<{ path: string; version: number[] }> = []
    for (const profile of await directories(root, /^claude_[a-z0-9]+$/u)) {
      const runtimeRoot = join(root, profile, 'claude-code')
      // oxlint-disable-next-line no-await-in-loop -- One bounded directory handle at a time.
      for (const version of await directories(runtimeRoot, /^\d{1,5}\.\d{1,5}\.\d{1,5}$/u))
        installations.push({
          path: join(runtimeRoot, version),
          version: version.split('.').map(Number),
        })
    }
    installations.sort((left, right) => {
      for (let component = 0; component < 3; component++) {
        const difference = right.version[component]! - left.version[component]!
        if (difference) return difference
      }
      return left.path.localeCompare(right.path)
    })
    for (const installation of installations) {
      // oxlint-disable-next-line no-await-in-loop -- Newest completed installation wins within the same discovery budget.
      const builds = await directories(installation.path, /^[a-f0-9]{12,64}$/u)
      for (const build of builds.toSorted()) {
        const executable = join(installation.path, build, 'claude.exe')
        // oxlint-disable-next-line no-await-in-loop -- Do not speculate on executable startup or authentication during lookup.
        if (await this.isExecutable(executable, signal, discoveryDeadline)) {
          check()
          return executable
        }
      }
    }
    check()
    return undefined
  }

  // GUI applications can have a different PATH from the user's terminal. Use the platform's
  // normal command lookup as a fallback without sourcing arbitrary project scripts.
  private async findWithPlatformLookup(
    agentId: RuntimeAgentId,
    signal?: AbortSignal,
    deadlineAt?: number,
  ): Promise<string | undefined> {
    if (process.platform === 'win32') {
      const lookupCommand: FixedLookupCommand =
        agentId === 'claude' ? 'where_claude' : agentId === 'codex' ? 'where_codex' : 'where_agy'
      const result = await this.runLookupCommand(agentId, lookupCommand, signal, deadlineAt)
      if (result.closeUnconfirmed) {
        throw new Error('Platform executable lookup cleanup could not be confirmed.')
      }
      if (result.preSpawnBudgetExhausted || result.timedOut || result.failedToStart) {
        throw new Error('Platform executable lookup could not be completed within budget.')
      }
      const candidates = result.output
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter((candidate) => /\.(?:exe|cmd)$/iu.test(candidate))
      for (const candidate of candidates) {
        // oxlint-disable-next-line no-await-in-loop -- Preserve where.exe precedence and caller deadline.
        if (await this.isExecutable(candidate, signal, deadlineAt)) return candidate
      }
      return undefined
    }
    if (process.platform === 'darwin') {
      if (this.host.options.discoverShellPath) return undefined
      const lookupCommand: FixedLookupCommand =
        agentId === 'claude' ? 'zsh_claude' : agentId === 'codex' ? 'zsh_codex' : 'zsh_agy'
      const result = await this.runLookupCommand(agentId, lookupCommand, signal, deadlineAt)
      if (result.closeUnconfirmed) {
        throw new Error('Platform executable lookup cleanup could not be confirmed.')
      }
      if (result.preSpawnBudgetExhausted || result.timedOut || result.failedToStart) {
        throw new Error('Platform executable lookup could not be completed within budget.')
      }
      const candidate = result.output.split(/\r?\n/u).find(Boolean)?.trim()
      return candidate && (await this.isExecutable(candidate, signal, deadlineAt))
        ? candidate
        : undefined
    }
    return undefined
  }

  private candidateExecutableNames(agentId: RuntimeAgentId): string[] {
    return process.platform === 'win32' ? [`${agentId}.exe`, `${agentId}.cmd`] : [agentId]
  }

  private static async isExecutableFile(filePath: string): Promise<boolean> {
    try {
      const info = await stat(filePath)
      if (!info.isFile()) return false
      await access(filePath, process.platform === 'win32' ? constants.F_OK : constants.X_OK)
      return true
    } catch {
      return false
    }
  }

  private startTrackedIsExecutable(filePath: string): Promise<boolean> {
    if (!isAbsolute(filePath)) return Promise.resolve(false)
    const op = RuntimeCliProbeEngine.isExecutableFile(filePath)
    const slotToken: Promise<void> = op.then(
      () => undefined,
      () => undefined,
    )
    this.host.inFlightFsOps.add(slotToken)
    void slotToken.finally(() => {
      this.host.inFlightFsOps.delete(slotToken)
    })
    return op
  }

  async isExecutable(
    filePath: string,
    signal?: AbortSignal,
    deadlineAt?: number,
  ): Promise<boolean> {
    if (!isAbsolute(filePath)) return false
    try {
      return await this.host.runTrackedFsOp(
        () => RuntimeCliProbeEngine.isExecutableFile(filePath),
        signal,
        deadlineAt,
      )
    } catch (error) {
      if (signal?.aborted || error instanceof PreSpawnBudgetExhaustedError) throw error
      return false
    }
  }

  private parseVersionLine(output: string): string | undefined {
    const firstLine = output.split(/\r?\n/u).find(Boolean)?.trim()
    return firstLine ? firstLine.slice(0, 160) : undefined
  }

  private versionCompatibility(
    version: string | undefined,
    minimumVersion: string,
  ): 'supported' | 'outdated' | 'unknown' {
    // Match a complete version token from any CLI's first output line, never a partial or
    // malformed number. Build metadata does not affect ordering; prereleases precede a release.
    const match = version?.match(
      /(?:^|\s)(\d{1,5})\.(\d{1,5})\.(\d{1,5})(-[\da-z]+(?:[.-][\da-z]+)*)?(?:\+[\da-z]+(?:[.-][\da-z]+)*)?(?=$|\s|\()/iu,
    )
    if (!match) return 'unknown'
    const minimum = minimumVersion.split('.').map(Number)
    for (let index = 0; index < 3; index++) {
      const difference = Number(match[index + 1]) - minimum[index]!
      if (difference !== 0) return difference > 0 ? 'supported' : 'outdated'
    }
    return match[4] ? 'outdated' : 'supported'
  }

  private runCliProbeCommand(
    agentId: RuntimeAgentId,
    executablePath: string,
    command: FixedCliProbeCommand,
    signal?: AbortSignal,
    deadlineAt?: number,
    timeoutCapMs: number = VERSION_PROBE_TIMEOUT_MS,
  ): Promise<ProbeCommandResult> {
    const spec = fixedCliProbeArgs(command)
    const isWindowsCommand = process.platform === 'win32' && /\.cmd$/iu.test(executablePath)
    if (isWindowsCommand && isUnsafeWindowsCmdPath(executablePath)) {
      return Promise.resolve({
        exitCode: null,
        output: '',
        timedOut: false,
        failedToStart: true,
      })
    }
    const targetExecutable = isWindowsCommand
      ? resolveTrustedWindowsCmdExe(this.host.effectiveEnv())
      : executablePath
    if (isWindowsCommand && !targetExecutable) {
      return Promise.resolve({
        exitCode: null,
        output: '',
        timedOut: false,
        failedToStart: true,
      })
    }
    return this.spawnBoundedProbe(
      agentId,
      targetExecutable ?? executablePath,
      isWindowsCommand
        ? ['/d', '/s', '/c', `""${executablePath}" ${spec.windowsCmdSuffix}"`]
        : spec.argv,
      isWindowsCommand,
      timeoutCapMs,
      signal,
      deadlineAt,
    )
  }

  private runLookupCommand(
    agentId: RuntimeAgentId,
    command: FixedLookupCommand,
    signal?: AbortSignal,
    deadlineAt?: number,
  ): Promise<ProbeCommandResult> {
    const spec = fixedLookupArgs(command)
    return this.spawnBoundedProbe(
      agentId,
      spec.executable,
      spec.argv,
      false,
      LOOKUP_PROBE_TIMEOUT_MS,
      signal,
      deadlineAt,
    )
  }

  // Run only fixed CLI probes inside OwnedProcessGroup so timed-out/cancelled children never
  // unref and leak past caller concurrency permits while still alive.
  private async spawnBoundedProbe(
    agentId: RuntimeAgentId,
    targetExecutable: string,
    args: readonly string[],
    windowsVerbatimArguments: boolean,
    timeoutCapMs: number,
    signal?: AbortSignal,
    deadlineAt?: number,
  ): Promise<ProbeCommandResult> {
    if (signal?.aborted || this.host.isDisposed() || this.host.environmentAbort.signal.aborted) {
      return {
        exitCode: null,
        output: '',
        timedOut: false,
        failedToStart: false,
        preSpawnBudgetExhausted: true,
      }
    }
    const execBudgetMs =
      deadlineAt === undefined
        ? timeoutCapMs
        : Math.min(
            timeoutCapMs,
            Math.max(0, deadlineAt - Date.now() - CLI_PROBE_CLEANUP_RESERVE_MS),
          )
    if (execBudgetMs <= 0) {
      return {
        exitCode: null,
        output: '',
        timedOut: false,
        failedToStart: false,
        preSpawnBudgetExhausted: true,
      }
    }
    this.host.pruneSettledCliProbes(agentId)
    const activeSet = this.host.cliProbes.get(agentId)!
    const unconfirmedSet = this.host.unconfirmedCliProbes.get(agentId)!
    if (activeSet.size >= MAX_ACTIVE_CLI_PROBES_PER_AGENT || unconfirmedSet.size > 0) {
      return {
        exitCode: null,
        output: '',
        timedOut: false,
        failedToStart: true,
        closeUnconfirmed: true,
      }
    }

    let exitCode: number | null = null
    let output = ''
    let outputBytes = 0
    let failedToStart = false
    let timedOut = false
    let closeUnconfirmed = false
    const probeAbort = new AbortController()
    const probe = new OwnedProcessGroup({ signal: probeAbort.signal, ephemeral: true })
    activeSet.add(probe)

    const onExternalAbort = (): void => {
      timedOut = true
      probeAbort.abort(signal?.reason ?? this.host.environmentAbort.signal.reason)
    }
    signal?.addEventListener('abort', onExternalAbort, { once: true })
    this.host.environmentAbort.signal.addEventListener('abort', onExternalAbort, { once: true })

    try {
      if (signal?.aborted || this.host.isDisposed() || this.host.environmentAbort.signal.aborted) {
        timedOut = true
        probeAbort.abort()
      } else {
        let child: ReturnType<OwnedProcessGroup['spawn']> | undefined
        try {
          child = probe.spawn(targetExecutable, [...args], {
            ...(this.host.options.env ? { env: this.host.options.env } : {}),
            windowsHide: true,
            windowsVerbatimArguments,
          })
        } catch {
          failedToStart = true
        }
        if (child) {
          const spawnedChild = child
          if (!spawnedChild.stdin.destroyed) spawnedChild.stdin.end()

          exitCode = await new Promise<number | null>((resolve) => {
            let settled = false
            const capture = (chunk: Buffer, isStdout: boolean): void => {
              const length = Math.min(chunk.length, MAX_CAPTURE_BYTES - outputBytes)
              if (length > 0) {
                if (isStdout) output += chunk.subarray(0, length).toString('utf8')
                outputBytes += length
              }
            }
            const onStdout = (chunk: Buffer): void => capture(chunk, true)
            const onStderr = (chunk: Buffer): void => capture(chunk, false)
            const finish = (code: number | null): void => {
              if (settled) return
              settled = true
              clearTimeout(timeout)
              probeAbort.signal.removeEventListener('abort', onProbeAborted)
              spawnedChild.stdout.off('data', onStdout)
              spawnedChild.stderr.off('data', onStderr)
              resolve(code)
            }
            const onProbeAborted = (): void => {
              timedOut = true
              finish(null)
            }
            const timeout = setTimeout(() => {
              timedOut = true
              probeAbort.abort()
              finish(null)
            }, execBudgetMs)
            spawnedChild.stdout.on('data', onStdout)
            spawnedChild.stderr.on('data', onStderr)
            spawnedChild.once('error', () => {
              failedToStart = true
              finish(null)
            })
            spawnedChild.once('close', (code) => finish(code))
            probeAbort.signal.addEventListener('abort', onProbeAborted, { once: true })
            if (probeAbort.signal.aborted) onProbeAborted()
          })
        }
      }
    } finally {
      signal?.removeEventListener('abort', onExternalAbort)
      this.host.environmentAbort.signal.removeEventListener('abort', onExternalAbort)
      const closeDeadlineAt =
        deadlineAt === undefined
          ? undefined
          : Math.floor(Math.max(Date.now() + 1, deadlineAt - READINESS_REPLY_MARGIN_MS))
      await probe.close(closeDeadlineAt).catch(() => {
        closeUnconfirmed = true
      })
      if (closeUnconfirmed || !isAgyProbeSettled(probe)) {
        closeUnconfirmed = true
        unconfirmedSet.add(probe)
      } else {
        activeSet.delete(probe)
      }
    }

    return {
      exitCode,
      output,
      timedOut,
      failedToStart,
      ...(closeUnconfirmed ? { closeUnconfirmed: true } : {}),
    }
  }
}
