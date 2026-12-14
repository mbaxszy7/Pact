import type { Readable } from 'node:stream'

import { spawn, type SpawnOptions } from 'node:child_process'
import { lstatSync, realpathSync } from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import { join, win32 as win32Path } from 'node:path'

import {
  localTelemetryAnalysisEventSchema,
  sanitizeDiagnosticFailureText,
  type LocalTelemetryAnalysisErrorCode,
  type LocalTelemetryAnalysisEvent,
} from '@pact/contracts'

import {
  resolveExistingSafeDirectoryAsync,
  type ResolvedLocalTelemetryAnalysisConfig,
} from './config'
import { buildLocalTelemetryAnalysisPrompt, type LocalTelemetryPromptInput } from './prompt'

const MAX_STDOUT_BYTES = 512 * 1024
const MAX_STDERR_BYTES = 64 * 1024
const TIMEOUT_GRACE_MS = 15_000
const KILL_GRACE_MS = 3_000
const RELEASE_POLL_MS = 50

const ANALYSIS_PROMPT_FILENAME = 'analysis-prompt.md'
const ANALYSIS_SETTINGS_FILENAME = 'analysis-settings.json'
const UNSAFE_WINDOWS_CMD_METACHARS = /[&|<>^%!"\r\n\0]/u
const WINDOWS_DRIVE_ABSOLUTE_PATH = /^[A-Za-z]:\\(?:[^\\/:*?"<>|]+\\)*[^\\/:*?"<>|]*$/u
const SAFE_CONVERSATION_ID = /^[A-Za-z0-9._:-]{1,128}$/u

const SAFE_READ_ONLY_ARG_RE = `(?:[^\\s;&|\`$<>\\r\\n"']+|"[^"\`$<>\\r\\n]*"|'[^'\\r\\n]*')`

/**
 * Session-only read-only command allowlist passed via `agy --settings <file>` (never mutates user settings).
 * Uses Go RE2-compatible regexes that strictly forbid unquoted shell chaining, pipes, subshells,
 * redirections, and write/mutation commands while allowing quoted regex alternations (e.g. `git grep "a|b"`).
 */
export const READ_ONLY_AGY_SETTINGS_JSON = `${JSON.stringify(
  {
    permissions: {
      allow: [
        `command(regex:^(ls|dir|rg|grep|head|tail|wc|cat)(?:\\s+${SAFE_READ_ONLY_ARG_RE})*$)`,
        `command(regex:^git\\s+(grep|log|status|show|ls-files)(?:\\s+${SAFE_READ_ONLY_ARG_RE})*$)`,
      ],
    },
  },
  null,
  2,
)}\n`

function resolveSnapshotFilePath(
  snapshotDir: string,
  filename: string,
  platform: NodeJS.Platform,
): string {
  return platform === 'win32' ? win32Path.join(snapshotDir, filename) : join(snapshotDir, filename)
}

function buildFixedCliPrompt(snapshotDir: string, platform: NodeJS.Platform): string {
  const promptPath = resolveSnapshotFilePath(snapshotDir, ANALYSIS_PROMPT_FILENAME, platform)
  return `Read ${promptPath} with read_file and follow all instructions strictly in read-only mode. Never modify files. For any code or directory search, run only single read-only commands (git grep, git log, ls, grep, head, tail) without shell pipes, redirections, or command chaining. Batch read_file calls in parallel and aim to finish within 4-6 tool turns.`
}

export interface AnalyzerChildProcess {
  readonly pid?: number | undefined
  readonly stdout: Readable | null
  readonly stderr: Readable | null
  readonly killed: boolean
  kill(signal?: NodeJS.Signals | number): boolean
  once(event: 'error', listener: (error: Error) => void): unknown
  once(
    event: 'close',
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown
}

export type AnalyzerSpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => AnalyzerChildProcess

export type AgyExecutableResolution =
  | { readonly ok: true; readonly executablePath: string }
  | {
      readonly ok: false
      readonly reason: 'disabled' | 'not_ready' | 'unavailable'
      readonly detail: string
    }

export interface LocalTelemetryAnalyzerOptions {
  readonly resolveAgyExecutable?: (() => Promise<AgyExecutableResolution>) | undefined
  readonly canCommitBytes?:
    | ((snapshotId: string, additionalBytes: number) => Promise<boolean>)
    | undefined
  readonly onEvent: (event: LocalTelemetryAnalysisEvent) => void
  readonly onSettled?: ((snapshotId: string) => void) | undefined
  readonly spawnProcess?: AnalyzerSpawnFn | undefined
  readonly spawnCleanupProcess?: AnalyzerSpawnFn | undefined
  readonly platform?: NodeJS.Platform | undefined
  readonly env?: NodeJS.ProcessEnv | undefined
  readonly killGraceMs?: number | undefined
  readonly timeoutGraceMs?: number | undefined
  readonly isProcessGroupAlive?: ((pid: number) => boolean) | undefined
  readonly signalProcessGroup?:
    | ((pid: number, signal: 'SIGTERM' | 'SIGKILL') => boolean)
    | undefined
}

export interface LocalTelemetryAnalyzerStartInput extends LocalTelemetryPromptInput {
  readonly analysis: ResolvedLocalTelemetryAnalysisConfig
}

export type ParsedAgyAnalysisResult =
  | { readonly ok: true; readonly reportText: string; readonly conversationId?: string | undefined }
  | { readonly ok: false; readonly error: string; readonly isTimeout?: boolean | undefined }

export interface AgySpawnSpec {
  readonly command: string
  readonly args: readonly string[]
  readonly windowsVerbatimArguments: boolean
}

export interface MinimalFsStat {
  isFile(): boolean
  isDirectory(): boolean
  isSymbolicLink(): boolean
}

export type MinimalLstatFn = (path: string) => MinimalFsStat
export type MinimalRealpathFn = (path: string) => string

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function isPlainObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readObjectString(target: object, key: string): string | undefined {
  return asNonEmptyString(Reflect.get(target, key))
}

function sanitizeConversationId(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  return SAFE_CONVERSATION_ID.test(raw) ? raw : undefined
}

function readEnvCaseInsensitive(env: NodeJS.ProcessEnv, targetKey: string): string | undefined {
  const lowerTarget = targetKey.toLowerCase()
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === lowerTarget && typeof value === 'string' && value.trim().length > 0) {
      return value.trim()
    }
  }
  return undefined
}

function resolveTrustedWindowsSystem32Executable(
  exeName: 'cmd.exe' | 'taskkill.exe',
  env: NodeJS.ProcessEnv,
  options?: {
    readonly platform?: NodeJS.Platform
    readonly lstat?: MinimalLstatFn
    readonly realpath?: MinimalRealpathFn
  },
): string | undefined {
  const systemRoot =
    readEnvCaseInsensitive(env, 'SystemRoot') ?? readEnvCaseInsensitive(env, 'windir')
  if (!systemRoot) return undefined
  const normalizedRoot = win32Path.normalize(systemRoot).replace(/\\+$/u, '')
  if (!WINDOWS_DRIVE_ABSOLUTE_PATH.test(normalizedRoot)) return undefined
  const trustedExe = win32Path.join(normalizedRoot, 'System32', exeName)
  if (UNSAFE_WINDOWS_CMD_METACHARS.test(trustedExe)) return undefined

  const platform = options?.platform ?? process.platform
  const verifyOnDisk =
    platform === 'win32' && (options?.lstat !== undefined || process.platform === 'win32')
  if (verifyOnDisk) {
    const statFn = options?.lstat ?? lstatSync
    const realpathFn = options?.realpath ?? realpathSync
    const system32Dir = win32Path.dirname(trustedExe)
    const systemRootDir = win32Path.dirname(system32Dir)
    try {
      const rootStat = statFn(systemRootDir)
      if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return undefined
      const sys32Stat = statFn(system32Dir)
      if (!sys32Stat.isDirectory() || sys32Stat.isSymbolicLink()) return undefined
      const exeStat = statFn(trustedExe)
      if (!exeStat.isFile() || exeStat.isSymbolicLink()) return undefined
      if (realpathFn(trustedExe).toLowerCase() !== trustedExe.toLowerCase()) return undefined
    } catch {
      return undefined
    }
  }
  return trustedExe
}

function extractDeniedActionsSummary(record: object): string | undefined {
  const denied: unknown =
    Reflect.get(record, 'denied_actions') ?? Reflect.get(record, 'deniedActions')
  if (!Array.isArray(denied) || denied.length === 0) return undefined
  const names: string[] = []
  for (const item of denied) {
    if (!isPlainObject(item)) continue
    const label =
      readObjectString(item, 'display_name') ??
      readObjectString(item, 'displayName') ??
      readObjectString(item, 'action')
    if (label && !names.includes(label)) names.push(label)
  }
  return names.length > 0 ? names.slice(0, 4).join(', ') : undefined
}

function extractFieldsFromObject(record: object): {
  readonly reportText?: string
  readonly conversationId?: string
  readonly errorText?: string
  readonly isTimeout?: boolean
} {
  const conversationId = sanitizeConversationId(
    readObjectString(record, 'conversationId') ??
      readObjectString(record, 'conversation_id') ??
      readObjectString(record, 'sessionId') ??
      readObjectString(record, 'session_id'),
  )
  const status = readObjectString(record, 'status')?.toUpperCase()
  const finishedReason =
    readObjectString(record, 'finished_reason') ?? readObjectString(record, 'finishedReason')
  const isTimeout = finishedReason === 'print_timeout'
  const errorText = readObjectString(record, 'error')
  if (
    status === 'ERROR' ||
    isTimeout ||
    (errorText && !readObjectString(record, 'response') && !readObjectString(record, 'result'))
  ) {
    return {
      ...(conversationId ? { conversationId } : {}),
      errorText: errorText ?? 'Antigravity CLI reported an error status.',
      ...(isTimeout ? { isTimeout: true } : {}),
    }
  }

  const directText =
    readObjectString(record, 'result') ??
    readObjectString(record, 'response') ??
    readObjectString(record, 'text') ??
    readObjectString(record, 'content') ??
    readObjectString(record, 'output')

  if (directText) {
    return { reportText: directText, ...(conversationId ? { conversationId } : {}) }
  }

  const message: unknown = Reflect.get(record, 'message')
  if (isPlainObject(message)) {
    const nested = readObjectString(message, 'content') ?? readObjectString(message, 'text')
    if (nested) {
      return { reportText: nested, ...(conversationId ? { conversationId } : {}) }
    }
  }

  const deniedSummary = extractDeniedActionsSummary(record)
  if (deniedSummary) {
    return {
      ...(conversationId ? { conversationId } : {}),
      errorText: `Antigravity CLI denied headless action(s): ${deniedSummary}.`,
    }
  }

  return conversationId ? { conversationId } : {}
}

/**
 * Parses `agy --output-format json` stdout strictly:
 * - Any complete JSON document must be a plain object with a recognizable report field (arrays,
 *   primitives, error statuses, and unknown objects are explicitly rejected).
 * - Multi-line `{...}` streams (NDJSON) require every line to be a valid JSON object, and terminal
 *   error records strictly supersede any earlier response text.
 * - Non-JSON plain Markdown text is accepted only when stdout is neither valid JSON nor `{`-prefixed.
 */
export function parseAgyAnalysisOutput(rawStdout: string): ParsedAgyAnalysisResult {
  const trimmed = rawStdout.trim()
  if (!trimmed) {
    return { ok: false, error: 'Antigravity CLI finished without returning report content.' }
  }

  // 1. Check whether stdout is a complete JSON value (reject arrays / primitives / unknown objects).
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (!isPlainObject(parsed)) {
      return { ok: false, error: 'Antigravity CLI returned an unsupported JSON structure.' }
    }
    const extracted = extractFieldsFromObject(parsed)
    if (extracted.errorText) {
      return {
        ok: false,
        error: extracted.errorText,
        ...(extracted.isTimeout ? { isTimeout: true } : {}),
      }
    }
    if (extracted.reportText) {
      return {
        ok: true,
        reportText: extracted.reportText,
        ...(extracted.conversationId ? { conversationId: extracted.conversationId } : {}),
      }
    }
    return {
      ok: false,
      error: 'Antigravity CLI JSON output did not contain a recognizable report field.',
    }
  } catch {
    // Not a single JSON document; fall through to NDJSON or plain Markdown.
  }

  // 2. Strict NDJSON handling when stdout begins with `{`.
  if (trimmed.startsWith('{')) {
    const rawLines = trimmed
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => line.length > 0)

    let lastConversationId: string | undefined
    let lastReportText: string | undefined
    let terminalErrorText: string | undefined
    let terminalTimeout = false
    let parsedJsonLines = 0

    for (const line of rawLines) {
      if (!line.startsWith('{') || !line.endsWith('}')) {
        return { ok: false, error: 'Antigravity CLI emitted malformed or truncated JSON output.' }
      }
      try {
        const parsed: unknown = JSON.parse(line)
        if (!isPlainObject(parsed)) {
          return { ok: false, error: 'Antigravity CLI returned an unsupported JSON structure.' }
        }
        parsedJsonLines += 1
        const extracted = extractFieldsFromObject(parsed)
        if (extracted.conversationId) lastConversationId = extracted.conversationId
        if (extracted.errorText) {
          terminalErrorText = extracted.errorText
          terminalTimeout = Boolean(extracted.isTimeout)
          lastReportText = undefined
        } else if (extracted.reportText) {
          lastReportText = extracted.reportText
          terminalErrorText = undefined
          terminalTimeout = false
        }
      } catch {
        return { ok: false, error: 'Antigravity CLI emitted malformed or truncated JSON output.' }
      }
    }

    if (terminalErrorText) {
      return {
        ok: false,
        error: terminalErrorText,
        ...(terminalTimeout ? { isTimeout: true } : {}),
      }
    }
    if (lastReportText) {
      return {
        ok: true,
        reportText: lastReportText,
        ...(lastConversationId ? { conversationId: lastConversationId } : {}),
      }
    }
    if (parsedJsonLines > 0) {
      return { ok: false, error: 'Antigravity CLI stream ended without a report payload.' }
    }
    return { ok: false, error: 'Antigravity CLI emitted malformed or truncated JSON output.' }
  }

  return { ok: true, reportText: trimmed }
}

export function buildAgyAnalysisArgs(
  input: {
    readonly model: string
    readonly effort: ResolvedLocalTelemetryAnalysisConfig['effort']
    readonly timeoutSec: number
    readonly snapshotDir: string
    readonly logsDir: string
  },
  platform: NodeJS.Platform = process.platform,
): string[] {
  const settingsPath = resolveSnapshotFilePath(
    input.snapshotDir,
    ANALYSIS_SETTINGS_FILENAME,
    platform,
  )
  return [
    '-p',
    buildFixedCliPrompt(input.snapshotDir, platform),
    '--model',
    input.model,
    ...(input.effort ? ['--effort', input.effort] : []),
    '--add-dir',
    input.snapshotDir,
    '--add-dir',
    input.logsDir,
    '--settings',
    settingsPath,
    '--output-format',
    'json',
    '--print-timeout',
    `${input.timeoutSec}s`,
    '--disable-slash-commands',
  ]
}

/**
 * Resolves the cross-platform `shell: false` spawn specification for the EXACT validated `agy`
 * executable returned by Pact RuntimePreparation (never silently switching to an unverified sibling).
 * On Windows, runs native `.exe` directly and wraps verified `.cmd`/`.bat` launchers through
 * verified `%SystemRoot%\System32\cmd.exe` with strict metachar validation.
 */
export function resolveAgySpawnSpec(
  validatedExecutable: string,
  input: {
    readonly model: string
    readonly effort: ResolvedLocalTelemetryAnalysisConfig['effort']
    readonly timeoutSec: number
    readonly snapshotDir: string
    readonly logsDir: string
  },
  options?: {
    readonly platform?: NodeJS.Platform
    readonly env?: NodeJS.ProcessEnv
    readonly lstat?: MinimalLstatFn
    readonly realpath?: MinimalRealpathFn
  },
): { ok: true; spec: AgySpawnSpec } | { ok: false; error: string } {
  const platform = options?.platform ?? process.platform
  const env = options?.env ?? process.env
  const args = buildAgyAnalysisArgs(input, platform)

  if (platform !== 'win32') {
    return {
      ok: true,
      spec: { command: validatedExecutable, args, windowsVerbatimArguments: false },
    }
  }

  if (/\.(?:cmd|bat)$/iu.test(validatedExecutable)) {
    const unsafeValues = [validatedExecutable, input.snapshotDir, input.logsDir, input.model]
    if (unsafeValues.some((value) => UNSAFE_WINDOWS_CMD_METACHARS.test(value))) {
      return {
        ok: false,
        error:
          'Antigravity executable or snapshot path contains unsafe Windows command characters.',
      }
    }

    const trustedCmdExe = resolveTrustedWindowsSystem32Executable('cmd.exe', env, {
      platform,
      ...(options?.lstat ? { lstat: options.lstat } : {}),
      ...(options?.realpath ? { realpath: options.realpath } : {}),
    })
    if (!trustedCmdExe) {
      return {
        ok: false,
        error: 'Trusted Windows command interpreter could not be confirmed.',
      }
    }

    const cliPrompt = buildFixedCliPrompt(input.snapshotDir, platform)
    const settingsPath = resolveSnapshotFilePath(
      input.snapshotDir,
      ANALYSIS_SETTINGS_FILENAME,
      platform,
    )
    const cmdTokens = [
      `"${validatedExecutable}"`,
      '-p',
      `"${cliPrompt}"`,
      '--model',
      input.model,
      ...(input.effort ? ['--effort', input.effort] : []),
      '--add-dir',
      `"${input.snapshotDir}"`,
      '--add-dir',
      `"${input.logsDir}"`,
      '--settings',
      `"${settingsPath}"`,
      '--output-format',
      'json',
      '--print-timeout',
      `${input.timeoutSec}s`,
      '--disable-slash-commands',
    ]
    return {
      ok: true,
      spec: {
        command: trustedCmdExe,
        args: ['/d', '/s', '/c', `"${cmdTokens.join(' ')}"`],
        windowsVerbatimArguments: true,
      },
    }
  }

  return {
    ok: true,
    spec: { command: validatedExecutable, args, windowsVerbatimArguments: false },
  }
}

function defaultIsPosixProcessGroupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0)
    return true
  } catch (error) {
    const code = error && typeof error === 'object' ? Reflect.get(error, 'code') : undefined
    return code === 'EPERM'
  }
}

function defaultSignalPosixProcessGroup(pid: number, signal: 'SIGTERM' | 'SIGKILL'): boolean {
  try {
    process.kill(-pid, signal)
    return true
  } catch {
    return false
  }
}

function buildAnalysisMarkdownDocument(input: {
  readonly snapshotId: string
  readonly capturedAt: string
  readonly repoDir: string
  readonly model: string
  readonly durationMs: number
  readonly conversationId?: string | undefined
  readonly reportText: string
}): string {
  const headerLines = [
    `# Pact Local Telemetry Analysis (${input.snapshotId})`,
    '',
    `- **Captured At (UTC)**: ${input.capturedAt}`,
    `- **Model**: \`${input.model}\``,
    `- **Duration**: ${(input.durationMs / 1000).toFixed(1)}s`,
    ...(input.conversationId
      ? [
          `- **Antigravity Conversation ID**: \`${input.conversationId}\``,
          `- **Continue in CLI**: \`cd "${input.repoDir}" && agy -r ${input.conversationId}\``,
        ]
      : []),
    '',
    '---',
    '',
    input.reportText.trim(),
    '',
  ]
  return headerLines.join('\n')
}

function cleanSpawnEnv(overrideEnv?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...(overrideEnv ?? process.env) }
  delete env.ELECTRON_RUN_AS_NODE
  return env
}

function errorCodeForAgyResolutionReason(
  reason: 'disabled' | 'not_ready' | 'unavailable',
): LocalTelemetryAnalysisErrorCode {
  if (reason === 'disabled') return 'cli_disabled'
  if (reason === 'not_ready') return 'cli_not_ready'
  return 'cli_unavailable'
}

interface ActiveAnalysisTask {
  readonly snapshotId: string
  readonly snapshotDir: string
  readonly startedAt: number
  child: AnalyzerChildProcess | undefined
  childClosed: boolean
  terminationStarted: boolean
  sigkillSent: boolean
  aborted: boolean
  timedOut: boolean
  uiTerminalEmitted: boolean
  hardTimer: ReturnType<typeof setTimeout> | undefined
  forceTimer: ReturnType<typeof setTimeout> | undefined
  readonly cleanupPromises: Promise<void>[]
  readonly abortSignalPromise: Promise<void>
  readonly resolveAbortSignal: () => void
  readonly requestAbort: (timedOut: boolean) => void
  readonly clearAllTimers: () => void
  completion: Promise<void>
}

/**
 * Single-flight background runner that invokes local `agy` CLI in strictly read-only `--mode plan`
 * against the local Pact repository, snapshot directory, and live diagnostics log directory.
 *
 * Unified task ownership invariants:
 * - Hard deadline begins at admission (`start()`), covering pre-spawn readiness & file I/O too.
 * - Logical timeout notifies the UI immediately, while the physical single-flight slot and snapshot
 *   protection stay held until the process tree physically releases (no premature slot reuse).
 * - All termination timers (`hardTimer`, `forceTimer`) belong to the task owner and are cleared on
 *   confirmed release so stale timers never outlive a released process generation.
 * - Windows `taskkill.exe` handles both async `error` and `close` events with direct fallback.
 */
export class LocalTelemetryAnalyzer {
  private active: ActiveAnalysisTask | undefined
  private shuttingDown = false
  private disposed = false

  constructor(private readonly options: LocalTelemetryAnalyzerOptions) {}

  isBusy(): boolean {
    return this.active !== undefined
  }

  activeSnapshotId(): string | undefined {
    return this.active?.snapshotId
  }

  start(
    input: LocalTelemetryAnalyzerStartInput,
  ): { started: true } | { started: false; reason: 'disabled' | 'busy' | 'invalid_repo' } {
    if (this.disposed || this.shuttingDown || !input.analysis.enabled) {
      return { started: false, reason: 'disabled' }
    }
    if (!input.analysis.repoDir) {
      return { started: false, reason: 'invalid_repo' }
    }
    if (this.active) {
      return { started: false, reason: 'busy' }
    }

    const platform = this.options.platform ?? process.platform
    const env = cleanSpawnEnv(this.options.env)
    const killGraceMs = this.options.killGraceMs ?? KILL_GRACE_MS
    const timeoutGraceMs = this.options.timeoutGraceMs ?? TIMEOUT_GRACE_MS
    const startedAt = Date.now()
    const hardTimeoutMs = input.analysis.timeoutSec * 1000 + timeoutGraceMs

    let resolveAbortSignal!: () => void
    const abortSignalPromise = new Promise<void>((resolve) => {
      resolveAbortSignal = resolve
    })

    const clearAllTimers = (): void => {
      if (task.hardTimer) {
        clearTimeout(task.hardTimer)
        task.hardTimer = undefined
      }
      if (task.forceTimer) {
        clearTimeout(task.forceTimer)
        task.forceTimer = undefined
      }
    }

    const runWindowsTaskkill = (proc: AnalyzerChildProcess): Promise<void> => {
      const pid = proc.pid
      if (typeof pid !== 'number' || pid <= 0) {
        this.directKill(proc, 'SIGKILL')
        return Promise.resolve()
      }
      const taskkillExe = resolveTrustedWindowsSystem32Executable('taskkill.exe', env, {
        platform,
      })
      if (!taskkillExe) {
        this.directKill(proc, 'SIGKILL')
        return Promise.resolve()
      }
      const cleanupSpawn = this.options.spawnCleanupProcess ?? spawn
      return new Promise<void>((resolveCleanup) => {
        let settled = false
        const settle = (fallbackKill: boolean): void => {
          if (settled) return
          settled = true
          if (fallbackKill && !task.childClosed) {
            this.directKill(proc, 'SIGKILL')
          }
          resolveCleanup()
        }
        try {
          const killer = cleanupSpawn(taskkillExe, ['/PID', String(pid), '/T', '/F'], {
            stdio: 'ignore',
            shell: false,
            windowsHide: true,
          })
          killer.once('error', () => settle(true))
          killer.once('close', (code) => settle(code !== 0))
        } catch {
          settle(true)
        }
      })
    }

    const signalPosixTree = (proc: AnalyzerChildProcess, signal: 'SIGTERM' | 'SIGKILL'): void => {
      const pid = proc.pid
      if (typeof pid === 'number' && pid > 0) {
        const signalGroup = this.options.signalProcessGroup ?? defaultSignalPosixProcessGroup
        if (signalGroup(pid, signal)) {
          if (signal === 'SIGKILL') {
            proc.stdout?.destroy()
            proc.stderr?.destroy()
          }
          return
        }
      }
      this.directKill(proc, signal)
    }

    const initiateProcessTreeTermination = (proc: AnalyzerChildProcess): void => {
      if (task.terminationStarted || task.childClosed) return
      task.terminationStarted = true
      if (platform === 'win32') {
        const killPromise = runWindowsTaskkill(proc)
        task.cleanupPromises.push(killPromise)
        if (!task.forceTimer) {
          task.forceTimer = setTimeout(() => {
            task.forceTimer = undefined
            task.sigkillSent = true
            if (!task.childClosed) {
              this.directKill(proc, 'SIGKILL')
            }
          }, killGraceMs)
          task.forceTimer.unref()
        }
        return
      }

      signalPosixTree(proc, 'SIGTERM')
      if (!task.forceTimer) {
        task.forceTimer = setTimeout(() => {
          task.forceTimer = undefined
          task.sigkillSent = true
          signalPosixTree(proc, 'SIGKILL')
        }, killGraceMs)
        task.forceTimer.unref()
      }
    }

    const task: ActiveAnalysisTask = {
      snapshotId: input.snapshotId,
      snapshotDir: input.snapshotDir,
      startedAt,
      child: undefined,
      childClosed: false,
      terminationStarted: false,
      sigkillSent: false,
      aborted: false,
      timedOut: false,
      uiTerminalEmitted: false,
      hardTimer: undefined,
      forceTimer: undefined,
      cleanupPromises: [],
      abortSignalPromise,
      resolveAbortSignal,
      clearAllTimers,
      requestAbort: (isTimeout: boolean) => {
        if (isTimeout) task.timedOut = true
        if (isTimeout && !task.uiTerminalEmitted && !this.disposed && !this.shuttingDown) {
          task.uiTerminalEmitted = true
          this.emitSafe({
            snapshotId: task.snapshotId,
            snapshotDir: task.snapshotDir,
            status: 'timeout',
            durationMs: Math.max(0, Date.now() - task.startedAt),
            errorCode: 'timeout',
          })
        }
        if (task.aborted) return
        task.aborted = true
        task.resolveAbortSignal()
        const proc = task.child
        if (proc && !task.childClosed) {
          initiateProcessTreeTermination(proc)
        }
      },
      completion: Promise.resolve(),
    }

    this.active = task

    // Admission-time unified deadline covers pre-spawn checks, file I/O, and CLI execution.
    task.hardTimer = setTimeout(() => {
      task.hardTimer = undefined
      task.requestAbort(true)
    }, hardTimeoutMs)
    task.hardTimer.unref()

    this.emitSafe({
      snapshotId: input.snapshotId,
      snapshotDir: input.snapshotDir,
      status: 'started',
    })

    task.completion = this.runAnalysis(
      input,
      task,
      platform,
      env,
      killGraceMs,
      initiateProcessTreeTermination,
    )
      .catch(() => undefined)
      .finally(() => {
        task.clearAllTimers()
        if (this.active === task) {
          this.active = undefined
        }
        try {
          this.options.onSettled?.(input.snapshotId)
        } catch {
          /* Best-effort post-analysis cleanup hook. */
        }
      })

    return { started: true }
  }

  /** Stops admitting new analyses and requests physical process-tree termination. */
  beginShutdown(): void {
    this.shuttingDown = true
    this.active?.requestAbort(false)
  }

  /** Waits up to `timeoutMs` for the active analysis task to physically settle on quit. */
  async waitForShutdown(timeoutMs: number): Promise<void> {
    this.beginShutdown()
    const pending = this.active?.completion
    if (!pending) return
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        pending,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, Math.max(0, timeoutMs))
          timer.unref()
        }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  dispose(): void {
    this.disposed = true
    this.beginShutdown()
  }

  private directKill(proc: AnalyzerChildProcess, signal: 'SIGTERM' | 'SIGKILL'): void {
    try {
      proc.kill(signal)
    } catch {
      /* Process already exited. */
    }
    if (signal === 'SIGKILL') {
      proc.stdout?.destroy()
      proc.stderr?.destroy()
    }
  }

  private async racePreSpawn<T>(
    task: ActiveAnalysisTask,
    work: Promise<T>,
  ): Promise<{ readonly aborted: true } | { readonly aborted: false; readonly value: T }> {
    if (task.aborted || this.disposed || this.shuttingDown) {
      return { aborted: true }
    }
    const outcome = await Promise.race([
      work.then((value) => ({ aborted: false as const, value })),
      task.abortSignalPromise.then(() => ({ aborted: true as const })),
    ])
    if (outcome.aborted || task.aborted || this.disposed || this.shuttingDown) {
      return { aborted: true }
    }
    return outcome
  }

  private async waitForPhysicalRelease(
    task: ActiveAnalysisTask,
    proc: AnalyzerChildProcess,
    platform: NodeJS.Platform,
    killGraceMs: number,
  ): Promise<void> {
    if (task.cleanupPromises.length > 0) {
      await Promise.allSettled(task.cleanupPromises)
    }

    const shouldProbePosixGroup =
      platform !== 'win32' &&
      typeof proc.pid === 'number' &&
      proc.pid > 0 &&
      (this.options.isProcessGroupAlive !== undefined || this.options.spawnProcess === undefined)

    if (!shouldProbePosixGroup || typeof proc.pid !== 'number') {
      if (task.forceTimer) {
        clearTimeout(task.forceTimer)
        task.forceTimer = undefined
      }
      return
    }

    const pid = proc.pid
    const isAlive = this.options.isProcessGroupAlive ?? defaultIsPosixProcessGroupAlive
    if (!isAlive(pid)) {
      if (task.forceTimer) {
        clearTimeout(task.forceTimer)
        task.forceTimer = undefined
      }
      return
    }

    // Descendant(s) in the process group outlived the direct child: ensure SIGKILL fires once and
    // keep the physical slot occupied until ESRCH is confirmed (no premature reuse).
    const signalGroup = this.options.signalProcessGroup ?? defaultSignalPosixProcessGroup
    if (!task.terminationStarted) {
      task.terminationStarted = true
      signalGroup(pid, 'SIGTERM')
    }
    if (!task.sigkillSent && !task.forceTimer) {
      task.forceTimer = setTimeout(() => {
        task.forceTimer = undefined
        task.sigkillSent = true
        signalGroup(pid, 'SIGKILL')
      }, killGraceMs)
      task.forceTimer.unref()
    }

    while (isAlive(pid)) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Bounded polling until physical process-group ESRCH.
      await new Promise<void>((resolve) => {
        const pollTimer = setTimeout(resolve, RELEASE_POLL_MS)
        pollTimer.unref()
      })
    }

    if (task.forceTimer) {
      clearTimeout(task.forceTimer)
      task.forceTimer = undefined
    }
  }

  private emitTerminalFailure(
    task: ActiveAnalysisTask,
    errorCode: LocalTelemetryAnalysisErrorCode,
    dynamicErrorMessage?: string,
  ): void {
    if (task.uiTerminalEmitted || this.disposed || this.shuttingDown) return
    task.uiTerminalEmitted = true
    this.emitSafe({
      snapshotId: task.snapshotId,
      snapshotDir: task.snapshotDir,
      status: 'failed',
      durationMs: Math.max(0, Date.now() - task.startedAt),
      errorCode,
      ...(dynamicErrorMessage
        ? { errorMessage: sanitizeDiagnosticFailureText(dynamicErrorMessage, 400) }
        : {}),
    })
  }

  private async runAnalysis(
    input: LocalTelemetryAnalyzerStartInput,
    task: ActiveAnalysisTask,
    platform: NodeJS.Platform,
    env: NodeJS.ProcessEnv,
    killGraceMs: number,
    initiateProcessTreeTermination: (proc: AnalyzerChildProcess) => void,
  ): Promise<void> {
    const rawRepoDir = input.analysis.repoDir
    const repoResult = await this.racePreSpawn(
      task,
      rawRepoDir ? resolveExistingSafeDirectoryAsync(rawRepoDir) : Promise.resolve(undefined),
    )
    if (repoResult.aborted) return
    const repoDir = repoResult.value
    if (!repoDir) {
      this.emitTerminalFailure(task, 'repo_unavailable')
      return
    }

    // Resolve and enforce Pact CLI enablement + disk-verified readiness before spawning.
    let executable = 'agy'
    if (this.options.resolveAgyExecutable) {
      const resolutionRace = await this.racePreSpawn(
        task,
        this.options.resolveAgyExecutable().catch((): AgyExecutableResolution => ({
          ok: false,
          reason: 'unavailable',
          detail: 'Antigravity CLI readiness service is unavailable.',
        })),
      )
      if (resolutionRace.aborted) return
      const resolution = resolutionRace.value
      if (!resolution.ok) {
        this.emitTerminalFailure(task, errorCodeForAgyResolutionReason(resolution.reason))
        return
      }
      executable = resolution.executablePath
    }

    const promptFile = join(input.snapshotDir, ANALYSIS_PROMPT_FILENAME)
    const settingsFile = join(input.snapshotDir, ANALYSIS_SETTINGS_FILENAME)
    const promptText = buildLocalTelemetryAnalysisPrompt({ ...input, repoDir })
    const prepBytes =
      Buffer.byteLength(promptText, 'utf8') + Buffer.byteLength(READ_ONLY_AGY_SETTINGS_JSON, 'utf8')
    if (this.options.canCommitBytes) {
      const budgetRace = await this.racePreSpawn(
        task,
        this.options.canCommitBytes(input.snapshotId, prepBytes).catch(() => false),
      )
      if (budgetRace.aborted) return
      if (!budgetRace.value) {
        this.emitTerminalFailure(task, 'storage_budget_exceeded')
        return
      }
    }

    const writePrepPromise = Promise.all([
      writeFile(promptFile, promptText, { encoding: 'utf8', mode: 0o600 }),
      writeFile(settingsFile, READ_ONLY_AGY_SETTINGS_JSON, { encoding: 'utf8', mode: 0o600 }),
    ]).then(
      () => true,
      () => false,
    )
    const writePromptRace = await this.racePreSpawn(task, writePrepPromise)
    if (writePromptRace.aborted) {
      // Wait for the in-flight write to settle before cleaning up so rm never races writeFile.
      await writePrepPromise
      await Promise.all([
        rm(promptFile, { force: true }).catch(() => undefined),
        rm(settingsFile, { force: true }).catch(() => undefined),
      ])
      return
    }
    if (!writePromptRace.value) {
      await rm(settingsFile, { force: true }).catch(() => undefined)
      this.emitTerminalFailure(task, 'write_failed')
      return
    }

    const spawnResolution = resolveAgySpawnSpec(
      executable,
      {
        model: input.analysis.model,
        effort: input.analysis.effort,
        timeoutSec: input.analysis.timeoutSec,
        snapshotDir: input.snapshotDir,
        logsDir: input.logsDir,
      },
      { platform, env },
    )
    if (!spawnResolution.ok) {
      await Promise.all([
        rm(promptFile, { force: true }).catch(() => undefined),
        rm(settingsFile, { force: true }).catch(() => undefined),
      ])
      this.emitTerminalFailure(task, 'spawn_failed')
      return
    }

    if (task.aborted || this.disposed || this.shuttingDown) {
      await Promise.all([
        rm(promptFile, { force: true }).catch(() => undefined),
        rm(settingsFile, { force: true }).catch(() => undefined),
      ])
      return
    }

    const spawnFn: AnalyzerSpawnFn = this.options.spawnProcess ?? spawn
    let child: AnalyzerChildProcess
    try {
      child = spawnFn(spawnResolution.spec.command, spawnResolution.spec.args, {
        cwd: repoDir,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        detached: platform !== 'win32',
        windowsHide: true,
        windowsVerbatimArguments: spawnResolution.spec.windowsVerbatimArguments,
        env,
      })
    } catch (error) {
      await Promise.all([
        rm(promptFile, { force: true }).catch(() => undefined),
        rm(settingsFile, { force: true }).catch(() => undefined),
      ])
      this.emitTerminalFailure(
        task,
        'spawn_failed',
        error instanceof Error ? error.message : undefined,
      )
      return
    }

    task.child = child

    let stdoutBytes = 0
    let stdoutOverflowed = false
    let stderrBytes = 0
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []

    child.stdout?.on('data', (chunk: Buffer) => {
      const remaining = MAX_STDOUT_BYTES - stdoutBytes
      if (chunk.length > remaining) {
        stdoutOverflowed = true
        if (remaining > 0) {
          stdoutChunks.push(chunk.subarray(0, remaining))
          stdoutBytes += remaining
        }
        return
      }
      stdoutChunks.push(chunk)
      stdoutBytes += chunk.length
    })

    child.stderr?.on('data', (chunk: Buffer) => {
      const remaining = MAX_STDERR_BYTES - stderrBytes
      if (remaining <= 0) return
      const slice = chunk.length <= remaining ? chunk : chunk.subarray(0, remaining)
      stderrChunks.push(slice)
      stderrBytes += slice.length
    })

    // Physical child exit/error listener: never resolves early while child is still alive.
    const exitResult = await new Promise<
      | { kind: 'exit'; code: number | null; signal: NodeJS.Signals | null }
      | { kind: 'error'; error: Error }
    >((resolveExit) => {
      let settled = false
      const finish = (
        result:
          | { kind: 'exit'; code: number | null; signal: NodeJS.Signals | null }
          | { kind: 'error'; error: Error },
      ): void => {
        if (settled) return
        settled = true
        task.childClosed = true
        resolveExit(result)
      }
      child.once('error', (error) => finish({ kind: 'error', error }))
      child.once('close', (code, signal) => finish({ kind: 'exit', code, signal }))
      // If abort raced right before listeners attached, terminate the spawned tree immediately.
      if (task.aborted) {
        initiateProcessTreeTermination(child)
      }
    })

    // Confirm physical release (including Windows taskkill settlement & POSIX process-group ESRCH)
    // before clearing forceTimer, removing temporary settings, releasing `this.active`, or invoking `onSettled`.
    await this.waitForPhysicalRelease(task, child, platform, killGraceMs)
    await rm(settingsFile, { force: true }).catch(() => undefined)

    if (this.disposed || this.shuttingDown) return

    const durationMs = Math.max(0, Date.now() - task.startedAt)
    const stdoutText = Buffer.concat(stdoutChunks).toString('utf8')
    const stderrText = Buffer.concat(stderrChunks).toString('utf8')

    if (task.timedOut) {
      if (!task.uiTerminalEmitted) {
        task.uiTerminalEmitted = true
        this.emitSafe({
          snapshotId: input.snapshotId,
          snapshotDir: input.snapshotDir,
          status: 'timeout',
          durationMs,
          errorCode: 'timeout',
        })
      }
      return
    }

    if (task.aborted) {
      this.emitTerminalFailure(task, 'cancelled')
      return
    }

    if (exitResult.kind === 'error') {
      this.emitTerminalFailure(task, 'spawn_failed', exitResult.error.message)
      return
    }

    if (exitResult.code !== 0) {
      const parsedError = parseAgyAnalysisOutput(stdoutText)
      if (!parsedError.ok && parsedError.isTimeout) {
        if (!task.uiTerminalEmitted) {
          task.uiTerminalEmitted = true
          this.emitSafe({
            snapshotId: input.snapshotId,
            snapshotDir: input.snapshotDir,
            status: 'timeout',
            durationMs,
            errorCode: 'timeout',
          })
        }
        return
      }
      const detail =
        (!parsedError.ok && stdoutText.trim().startsWith('{') ? parsedError.error : undefined) ||
        stderrText.trim() ||
        stdoutText.trim() ||
        `agy exited with code ${exitResult.code ?? 'null'}`
      this.emitTerminalFailure(task, 'spawn_failed', detail)
      return
    }

    if (stdoutOverflowed) {
      this.emitTerminalFailure(task, 'output_too_large')
      return
    }

    const parsed = parseAgyAnalysisOutput(stdoutText)
    if (!parsed.ok) {
      if (parsed.isTimeout) {
        if (!task.uiTerminalEmitted) {
          task.uiTerminalEmitted = true
          this.emitSafe({
            snapshotId: input.snapshotId,
            snapshotDir: input.snapshotDir,
            status: 'timeout',
            durationMs,
            errorCode: 'timeout',
          })
        }
        return
      }
      this.emitTerminalFailure(task, 'invalid_output', parsed.error)
      return
    }

    const analysisFile = join(input.snapshotDir, 'analysis.md')
    const markdown = buildAnalysisMarkdownDocument({
      snapshotId: input.snapshotId,
      capturedAt: input.capturedAt,
      repoDir,
      model: input.analysis.model,
      durationMs,
      conversationId: parsed.conversationId,
      reportText: parsed.reportText,
    })

    const reportBytes = Buffer.byteLength(markdown, 'utf8')
    if (this.options.canCommitBytes) {
      const fits = await this.options
        .canCommitBytes(input.snapshotId, reportBytes)
        .catch(() => false)
      if (task.aborted || task.timedOut || this.disposed || this.shuttingDown) {
        await rm(promptFile, { force: true }).catch(() => undefined)
        return
      }
      if (!fits) {
        // Preserve confirmed base snapshot; remove temporary prompt and report budget failure.
        await rm(promptFile, { force: true }).catch(() => undefined)
        this.emitTerminalFailure(task, 'storage_budget_exceeded')
        return
      }
    }

    if (task.aborted || task.timedOut || this.disposed || this.shuttingDown) {
      await rm(promptFile, { force: true }).catch(() => undefined)
      return
    }

    try {
      await writeFile(analysisFile, markdown, { encoding: 'utf8', mode: 0o600 })
    } catch {
      this.emitTerminalFailure(task, 'write_failed')
      return
    }

    if (task.aborted || task.timedOut || this.disposed || this.shuttingDown) {
      await rm(analysisFile, { force: true }).catch(() => undefined)
      return
    }

    if (!task.uiTerminalEmitted) {
      task.uiTerminalEmitted = true
      this.emitSafe({
        snapshotId: input.snapshotId,
        snapshotDir: input.snapshotDir,
        status: 'completed',
        analysisFile,
        ...(parsed.conversationId ? { conversationId: parsed.conversationId } : {}),
        durationMs,
      })
    }
  }

  private emitSafe(event: LocalTelemetryAnalysisEvent): void {
    if (this.disposed) return
    const validated = localTelemetryAnalysisEventSchema.safeParse(event)
    if (!validated.success) return
    try {
      this.options.onEvent(validated.data)
    } catch {
      /* Never crash main process on event callback failure. */
    }
  }
}
