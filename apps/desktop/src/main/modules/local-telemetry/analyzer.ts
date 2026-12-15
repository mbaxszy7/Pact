import type { Readable, Writable } from 'node:stream'

import { spawn, type SpawnOptions } from 'node:child_process'
import { lstatSync, realpathSync } from 'node:fs'
import { rename, rm, writeFile } from 'node:fs/promises'
import { join, win32 as win32Path } from 'node:path'
import { StringDecoder } from 'node:string_decoder'

import {
  LOCAL_TELEMETRY_MAX_QUEUED_ANALYSES,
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

const MAX_REPORT_BYTES = 512 * 1024
const MAX_NDJSON_LINE_BYTES = 512 * 1024
const MAX_STDERR_BYTES = 64 * 1024
const TIMEOUT_GRACE_MS = 15_000
const KILL_GRACE_MS = 3_000
const RELEASE_POLL_MS = 50

const ANALYSIS_SETTINGS_FILENAME = 'analysis-settings.json'
const UNSAFE_WINDOWS_CMD_METACHARS = /[&|<>^%!"\r\n\0]/u
const WINDOWS_DRIVE_ABSOLUTE_PATH = /^[A-Za-z]:\\(?:[^\\/:*?"<>|]+\\)*[^\\/:*?"<>|]*$/u
const SAFE_CONVERSATION_ID = /^[A-Za-z0-9._:-]{1,128}$/u

const CONTINUATION_PROMPT =
  'ROUTER_OFF\n请仅使用内置 read_file 工具（严禁执行任何终端命令），基于当前会话已收集的现场快照、recent-logs.jsonl、session-state.json 与源码证据继续完成剩余核查，直接输出完整的 6 章节简体中文 Markdown 诊断报告（无需重复读取已确认的文件）。'

/**
 * Session-only physical read-only settings passed via `agy --settings <file>` (never mutates user settings).
 * - Relies on `agy`'s workspace boundary (`cwd` + `--add-dir <snapshotDir>` + `--add-dir <logsDir>`)
 *   so built-in `read_file` works directly inside approved directories while leaving `permissions.allow` empty.
 * - Explicitly locks `agentMode: ""`, `toolPermission: "request-review"`, and physically denies all
 *   mutating, terminal/command, MCP, and network namespaces at highest `permissions.deny` precedence.
 */
export const READ_ONLY_AGY_SETTINGS_JSON = `${JSON.stringify(
  {
    agentMode: '',
    toolPermission: 'request-review',
    permissions: {
      deny: [
        'write_file(*)',
        'command(*)',
        'unsandboxed(*)',
        'mcp(*)',
        'read_url(*)',
        'execute_url(*)',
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

export interface AnalyzerChildProcess {
  readonly pid?: number | undefined
  readonly stdin?: Writable | null | undefined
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
  readonly reserveCommitBytes?:
    | ((snapshotId: string, additionalBytes: number) => Promise<(() => void) | null>)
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
  | {
      readonly ok: false
      readonly error: string
      readonly isTimeout?: boolean | undefined
      readonly isExternalError?: boolean | undefined
      readonly softDenied?: boolean | undefined
      readonly conversationId?: string | undefined
    }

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

function asRawString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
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

interface ExtractedEnvelopeFields {
  readonly reportText?: string
  readonly textDelta?: string
  readonly conversationId?: string
  readonly errorText?: string
  readonly isExternalError?: boolean
  readonly isTimeout?: boolean
  readonly softDenied?: boolean
  readonly isStreamEvent?: boolean
  readonly hasProgress?: boolean
}

function extractResultPayloadFields(record: object): ExtractedEnvelopeFields {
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
  const deniedSummary = extractDeniedActionsSummary(record)
  const directText =
    readObjectString(record, 'response') ??
    readObjectString(record, 'result') ??
    readObjectString(record, 'text') ??
    readObjectString(record, 'content') ??
    readObjectString(record, 'output')
  const message: unknown = Reflect.get(record, 'message')
  const nestedMessageText = isPlainObject(message)
    ? (readObjectString(message, 'content') ?? readObjectString(message, 'text'))
    : undefined
  const resolvedReportText = directText ?? nestedMessageText

  const isExplicitFailureStatus = status !== undefined && status !== 'SUCCESS'

  // Soft-denied headless actions (`denied_actions`) must only pass when status is explicitly SUCCESS.
  const allowReportText = deniedSummary ? status === 'SUCCESS' : !isExplicitFailureStatus
  if (allowReportText && !isTimeout && !errorText && resolvedReportText) {
    return { reportText: resolvedReportText, ...(conversationId ? { conversationId } : {}) }
  }

  if (isExplicitFailureStatus || isTimeout || Boolean(errorText) || Boolean(deniedSummary)) {
    const resolvedError =
      errorText ??
      (deniedSummary
        ? `Antigravity CLI denied headless action(s): ${deniedSummary}.`
        : isTimeout
          ? 'Antigravity CLI reached print timeout.'
          : `Antigravity CLI ended with status ${status ?? 'ERROR'}.`)
    return {
      ...(conversationId ? { conversationId } : {}),
      errorText: resolvedError,
      isExternalError: Boolean(errorText || deniedSummary),
      ...(deniedSummary && !errorText && !isExplicitFailureStatus && !isTimeout
        ? { softDenied: true }
        : {}),
      ...(isTimeout ? { isTimeout: true } : {}),
    }
  }

  return conversationId ? { conversationId } : {}
}

function extractFieldsFromObject(record: object): ExtractedEnvelopeFields {
  const eventKind = readObjectString(record, 'event')
  const topConversationId = sanitizeConversationId(
    readObjectString(record, 'conversationId') ??
      readObjectString(record, 'conversation_id') ??
      readObjectString(record, 'sessionId') ??
      readObjectString(record, 'session_id'),
  )

  if (eventKind === 'init') {
    return {
      isStreamEvent: true,
      hasProgress: false,
      ...(topConversationId ? { conversationId: topConversationId } : {}),
    }
  }

  if (eventKind === 'step_update') {
    const stepUpdate: unknown = Reflect.get(record, 'step_update')
    if (isPlainObject(stepUpdate)) {
      const nestedCid =
        sanitizeConversationId(
          readObjectString(stepUpdate, 'conversation_id') ??
            readObjectString(stepUpdate, 'conversationId'),
        ) ?? topConversationId
      const stepType = readObjectString(stepUpdate, 'step_type')
      const delta =
        stepType === 'agent_response'
          ? asRawString(Reflect.get(stepUpdate, 'text_delta'))
          : undefined
      const hasStepActivity = Boolean(
        stepType ||
        delta ||
        Reflect.get(stepUpdate, 'step_index') !== undefined ||
        readObjectString(stepUpdate, 'tool_name') ||
        readObjectString(stepUpdate, 'status'),
      )
      return {
        isStreamEvent: true,
        hasProgress: hasStepActivity,
        ...(nestedCid ? { conversationId: nestedCid } : {}),
        ...(delta ? { textDelta: delta } : {}),
      }
    }
    return {
      isStreamEvent: true,
      hasProgress: false,
      ...(topConversationId ? { conversationId: topConversationId } : {}),
    }
  }

  if (eventKind === 'result') {
    const nestedResult: unknown = Reflect.get(record, 'result')
    if (isPlainObject(nestedResult)) {
      const extracted = extractResultPayloadFields(nestedResult)
      return {
        ...extracted,
        isStreamEvent: true,
        hasProgress: Boolean(extracted.reportText || extracted.errorText),
        ...(extracted.conversationId
          ? { conversationId: extracted.conversationId }
          : topConversationId
            ? { conversationId: topConversationId }
            : {}),
      }
    }
  }

  const fallback = extractResultPayloadFields(record)
  return {
    ...fallback,
    hasProgress: Boolean(fallback.reportText || fallback.errorText),
  }
}

interface StreamAccumulator {
  conversationId: string | undefined
  lastReportText: string | undefined
  terminalErrorText: string | undefined
  terminalErrorIsExternal: boolean
  terminalSoftDenied: boolean
  terminalTimeout: boolean
  streamedBytes: number
  streamOverflowed: boolean
  parsedJsonLines: number
  malformedLine: boolean
  initSeen: boolean
  hadStreamProgress: boolean
}

function createStreamAccumulator(): StreamAccumulator {
  return {
    conversationId: undefined,
    lastReportText: undefined,
    terminalErrorText: undefined,
    terminalErrorIsExternal: false,
    terminalSoftDenied: false,
    terminalTimeout: false,
    streamedBytes: 0,
    streamOverflowed: false,
    parsedJsonLines: 0,
    malformedLine: false,
    initSeen: false,
    hadStreamProgress: false,
  }
}

function feedStreamLine(acc: StreamAccumulator, rawLine: string): boolean {
  const line = rawLine.trim()
  if (!line) return false
  if (!line.startsWith('{') || !line.endsWith('}')) {
    acc.malformedLine = true
    return false
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    acc.malformedLine = true
    return false
  }
  if (!isPlainObject(parsed)) {
    acc.malformedLine = true
    return false
  }
  acc.parsedJsonLines += 1
  const extracted = extractFieldsFromObject(parsed)
  if (extracted.conversationId) acc.conversationId = extracted.conversationId
  if (extracted.textDelta) {
    const deltaBytes = Buffer.byteLength(extracted.textDelta, 'utf8')
    if (acc.streamedBytes + deltaBytes > MAX_REPORT_BYTES) {
      acc.streamOverflowed = true
    } else {
      acc.streamedBytes += deltaBytes
    }
  }
  if (extracted.errorText) {
    acc.terminalErrorText = extracted.errorText
    acc.terminalErrorIsExternal = Boolean(extracted.isExternalError)
    acc.terminalSoftDenied = Boolean(extracted.softDenied)
    acc.terminalTimeout = Boolean(extracted.isTimeout)
    acc.lastReportText = undefined
  } else if (extracted.reportText) {
    if (Buffer.byteLength(extracted.reportText, 'utf8') > MAX_REPORT_BYTES) {
      acc.streamOverflowed = true
    } else {
      acc.lastReportText = extracted.reportText
      acc.terminalErrorText = undefined
      acc.terminalErrorIsExternal = false
      acc.terminalSoftDenied = false
      acc.terminalTimeout = false
    }
  }
  if (
    extracted.isStreamEvent &&
    (extracted.hasProgress || Boolean(extracted.textDelta)) &&
    !extracted.errorText
  ) {
    acc.hadStreamProgress = true
  }
  const initialMetadata =
    !acc.initSeen && (Boolean(extracted.isStreamEvent) || Boolean(extracted.conversationId))
  if (initialMetadata) acc.initSeen = true
  return (
    initialMetadata ||
    Boolean(
      extracted.hasProgress || extracted.textDelta || extracted.reportText || extracted.errorText,
    )
  )
}

function finalizeStreamAccumulator(acc: StreamAccumulator): ParsedAgyAnalysisResult {
  if (acc.malformedLine) {
    return {
      ok: false,
      error: 'Antigravity CLI emitted malformed or non-JSON output.',
      isExternalError: false,
      ...(acc.conversationId ? { conversationId: acc.conversationId } : {}),
    }
  }
  if (acc.terminalErrorText) {
    return {
      ok: false,
      error: acc.terminalErrorText,
      isExternalError: acc.terminalErrorIsExternal,
      ...(acc.terminalSoftDenied ? { softDenied: true } : {}),
      ...(acc.terminalTimeout ? { isTimeout: true } : {}),
      ...(acc.conversationId ? { conversationId: acc.conversationId } : {}),
    }
  }
  if (acc.lastReportText) {
    return {
      ok: true,
      reportText: acc.lastReportText,
      ...(acc.conversationId ? { conversationId: acc.conversationId } : {}),
    }
  }
  if (acc.parsedJsonLines > 0) {
    return {
      ok: false,
      error: 'Antigravity CLI stream ended without a completed report payload.',
      isExternalError: false,
      ...(acc.conversationId ? { conversationId: acc.conversationId } : {}),
    }
  }
  return {
    ok: false,
    error: 'Antigravity CLI finished without returning report content.',
    isExternalError: false,
  }
}

/**
 * Strictly parses `agy --output-format stream-json` NDJSON (and single-line JSON) stdout,
 * rejecting non-JSON text or non-object roots while preserving `conversationId` on errors.
 */
export function parseAgyAnalysisOutput(rawStdout: string): ParsedAgyAnalysisResult {
  const trimmed = rawStdout.trim()
  if (!trimmed) {
    return {
      ok: false,
      error: 'Antigravity CLI finished without returning report content.',
      isExternalError: false,
    }
  }
  const acc = createStreamAccumulator()
  for (const line of trimmed.split(/\r?\n/u)) {
    feedStreamLine(acc, line)
    if (acc.malformedLine) break
  }
  return finalizeStreamAccumulator(acc)
}

export function buildAgyAnalysisArgs(
  input: {
    readonly model: string
    readonly effort: ResolvedLocalTelemetryAnalysisConfig['effort']
    readonly timeoutSec?: number | undefined
    readonly snapshotDir: string
    readonly logsDir: string
    readonly conversationId?: string | undefined
  },
  platform: NodeJS.Platform = process.platform,
): string[] {
  const settingsPath = resolveSnapshotFilePath(
    input.snapshotDir,
    ANALYSIS_SETTINGS_FILENAME,
    platform,
  )
  return [
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    ...(input.conversationId ? ['--conversation', input.conversationId] : []),
    '--model',
    input.model,
    ...(input.effort ? ['--effort', input.effort] : []),
    '--add-dir',
    input.snapshotDir,
    '--add-dir',
    input.logsDir,
    '--settings',
    settingsPath,
    '--sandbox',
    '--disable-slash-commands',
  ]
}

/**
 * Resolves the cross-platform `shell: false` spawn specification for the EXACT validated `agy`
 * executable returned by Pact RuntimePreparation (never silently switching to an unverified sibling).
 * Prompts are passed via `stdin` stream-json rather than command-line text, eliminating Windows
 * `cmd.exe` length and metacharacter risks.
 */
export function resolveAgySpawnSpec(
  validatedExecutable: string,
  input: {
    readonly model: string
    readonly effort: ResolvedLocalTelemetryAnalysisConfig['effort']
    readonly timeoutSec?: number | undefined
    readonly snapshotDir: string
    readonly logsDir: string
    readonly conversationId?: string | undefined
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
  if (input.conversationId && !SAFE_CONVERSATION_ID.test(input.conversationId)) {
    return { ok: false, error: 'Antigravity conversation ID contains unsafe characters.' }
  }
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

    const cmdTokens = [validatedExecutable, ...args].map((token) =>
      /^[A-Za-z0-9._-]+$/u.test(token) ? token : `"${token}"`,
    )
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

export function buildAnalyzerSpawnEnv(overrideEnv?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...(overrideEnv ?? process.env) }
  delete env.ELECTRON_RUN_AS_NODE
  return env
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

interface ActiveAnalysisTask {
  readonly snapshotId: string
  readonly snapshotDir: string
  readonly startedAt: number
  readonly startedAtIso: string
  readonly model: string
  readonly capturedAt: string
  readonly category: LocalTelemetryPromptInput['category']
  child: AnalyzerChildProcess | undefined
  childClosed: boolean
  terminationStarted: boolean
  sigkillSent: boolean
  aborted: boolean
  timedOut: boolean
  uiTerminalEmitted: boolean
  pendingTerminalEvent: LocalTelemetryAnalysisEvent | undefined
  conversationId: string | undefined
  inactivityTimer: ReturnType<typeof setTimeout> | undefined
  forceTimer: ReturnType<typeof setTimeout> | undefined
  readonly cleanupPromises: Promise<void>[]
  readonly abortSignalPromise: Promise<void>
  readonly resolveAbortSignal: () => void
  readonly requestAbort: (timedOut: boolean) => void
  readonly resetInactivityTimer: () => void
  readonly clearAllTimers: () => void
  completion: Promise<void>
}

interface AttemptRunOutcome {
  readonly kind:
    | 'ok'
    | 'timeout'
    | 'aborted'
    | 'spawn_failed'
    | 'cli_execution_failed'
    | 'output_too_large'
    | 'invalid_output'
  readonly reportText?: string | undefined
  readonly conversationId?: string | undefined
  readonly errorDetail?: string | undefined
  readonly isExternalError?: boolean | undefined
  readonly softDenied?: boolean | undefined
  readonly hadStreamProgress?: boolean | undefined
  readonly malformedOutput?: boolean | undefined
}

/**
 * Queued background runner that invokes local `agy` CLI in physically enforced read-only mode
 * (`--sandbox` + `--settings` with `agentMode: ""`, `toolPermission: "request-review"`, and
 * highest-precedence `permissions.deny`) using `stream-json` stdin/stdout.
 *
 * Completion & liveness guarantees:
 * - Activity-heartbeat watchdog resets on valid `stream-json` progress events so deep analyses finish cleanly.
 * - One deterministic `--conversation <id>` wrap-up attempt recovers headless soft-denies or mid-stream drops.
 * - Bounded FIFO queue (1 active + up to 8 queued) ensures consecutive snapshots are never dropped.
 */
export class LocalTelemetryAnalyzer {
  private active: ActiveAnalysisTask | undefined
  private readonly queue: LocalTelemetryAnalyzerStartInput[] = []
  private shuttingDown = false
  private disposed = false

  constructor(private readonly options: LocalTelemetryAnalyzerOptions) {}

  isBusy(): boolean {
    return this.active !== undefined
  }

  getCounts(): { readonly activeCount: number; readonly queuedCount: number } {
    return {
      activeCount: this.active ? 1 : 0,
      queuedCount: this.queue.length,
    }
  }

  protectedSnapshotIds(): ReadonlySet<string> {
    const ids = new Set<string>()
    if (this.active) ids.add(this.active.snapshotId)
    for (const queued of this.queue) ids.add(queued.snapshotId)
    return ids
  }

  start(
    input: LocalTelemetryAnalyzerStartInput,
  ):
    | { started: true; queued?: boolean }
    | { started: false; reason: 'disabled' | 'busy' | 'queue_full' | 'invalid_repo' } {
    if (this.disposed || this.shuttingDown || !input.analysis.enabled) {
      return { started: false, reason: 'disabled' }
    }
    if (!input.analysis.repoDir) {
      return { started: false, reason: 'invalid_repo' }
    }
    if (this.active) {
      if (this.queue.length >= LOCAL_TELEMETRY_MAX_QUEUED_ANALYSES) {
        return { started: false, reason: 'queue_full' }
      }
      this.queue.push(input)
      this.emitSafe({
        snapshotId: input.snapshotId,
        snapshotDir: input.snapshotDir,
        status: 'queued',
        model: input.analysis.model,
        capturedAt: input.capturedAt,
        category: input.category,
      })
      return { started: true, queued: true }
    }

    this.launchTask(input)
    return { started: true, queued: false }
  }

  /** Stops admitting new analyses, clears waiting queue, and terminates active process tree. */
  beginShutdown(): void {
    this.shuttingDown = true
    this.queue.length = 0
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

  private launchTask(input: LocalTelemetryAnalyzerStartInput): void {
    const platform = this.options.platform ?? process.platform
    const baseEnv = this.options.env ?? process.env
    const killGraceMs = this.options.killGraceMs ?? KILL_GRACE_MS
    const timeoutGraceMs = this.options.timeoutGraceMs ?? TIMEOUT_GRACE_MS
    const inactivityTimeoutMs = input.analysis.timeoutSec * 1000 + timeoutGraceMs
    const startedAt = Date.now()
    const startedAtIso = new Date(startedAt).toISOString()

    let resolveAbortSignal!: () => void
    const abortSignalPromise = new Promise<void>((resolve) => {
      resolveAbortSignal = resolve
    })

    const clearAllTimers = (): void => {
      if (task.inactivityTimer) {
        clearTimeout(task.inactivityTimer)
        task.inactivityTimer = undefined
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
      const taskkillExe = resolveTrustedWindowsSystem32Executable('taskkill.exe', baseEnv, {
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

    const resetInactivityTimer = (): void => {
      if (task.inactivityTimer) {
        clearTimeout(task.inactivityTimer)
        task.inactivityTimer = undefined
      }
      if (task.aborted || this.disposed || this.shuttingDown) return
      task.inactivityTimer = setTimeout(() => {
        task.inactivityTimer = undefined
        task.requestAbort(true)
      }, inactivityTimeoutMs)
      task.inactivityTimer.unref()
    }

    const task: ActiveAnalysisTask = {
      snapshotId: input.snapshotId,
      snapshotDir: input.snapshotDir,
      startedAt,
      startedAtIso,
      model: input.analysis.model,
      capturedAt: input.capturedAt,
      category: input.category,
      child: undefined,
      childClosed: false,
      terminationStarted: false,
      sigkillSent: false,
      aborted: false,
      timedOut: false,
      uiTerminalEmitted: false,
      pendingTerminalEvent: undefined,
      conversationId: undefined,
      inactivityTimer: undefined,
      forceTimer: undefined,
      cleanupPromises: [],
      abortSignalPromise,
      resolveAbortSignal,
      resetInactivityTimer,
      clearAllTimers,
      requestAbort: (isTimeout: boolean) => {
        if (isTimeout) task.timedOut = true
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
    task.resetInactivityTimer()

    this.emitSafe({
      snapshotId: input.snapshotId,
      snapshotDir: input.snapshotDir,
      status: 'started',
      model: input.analysis.model,
      capturedAt: input.capturedAt,
      startedAt: startedAtIso,
      category: input.category,
    })

    task.completion = this.runAnalysis(
      input,
      task,
      platform,
      baseEnv,
      killGraceMs,
      initiateProcessTreeTermination,
    )
      .catch(() => {
        if (!task.uiTerminalEmitted && !this.disposed && !this.shuttingDown) {
          this.emitTerminalFailure(
            task,
            task.timedOut ? 'timeout' : 'write_failed',
            undefined,
            task.conversationId,
          )
        }
      })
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
        const terminalEvent = task.pendingTerminalEvent
        task.pendingTerminalEvent = undefined
        if (terminalEvent && !this.disposed && !this.shuttingDown) {
          this.emitSafe(terminalEvent)
        }
        if (!this.disposed && !this.shuttingDown && !this.active && this.queue.length > 0) {
          const nextInput = this.queue.shift()
          if (nextInput) {
            this.launchTask(nextInput)
          }
        }
      })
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
      await Promise.allSettled(task.cleanupPromises.splice(0))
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
    conversationId?: string,
  ): void {
    if (task.uiTerminalEmitted || this.disposed || this.shuttingDown) return
    task.uiTerminalEmitted = true
    const cid = conversationId ?? task.conversationId
    task.pendingTerminalEvent = {
      snapshotId: task.snapshotId,
      snapshotDir: task.snapshotDir,
      status: errorCode === 'timeout' ? 'timeout' : 'failed',
      model: task.model,
      capturedAt: task.capturedAt,
      startedAt: task.startedAtIso,
      category: task.category,
      durationMs: Math.max(0, Date.now() - task.startedAt),
      errorCode,
      ...(cid ? { conversationId: cid } : {}),
      ...(dynamicErrorMessage
        ? { errorMessage: sanitizeDiagnosticFailureText(dynamicErrorMessage, 400) }
        : {}),
    }
  }

  private async reserveAnalysisOutputBytes(
    snapshotId: string,
    additionalBytes: number,
  ): Promise<(() => void) | null> {
    if (this.options.reserveCommitBytes) {
      return this.options.reserveCommitBytes(snapshotId, additionalBytes).catch(() => null)
    }
    return () => undefined
  }

  private async runSingleAttempt(params: {
    readonly input: LocalTelemetryAnalyzerStartInput
    readonly task: ActiveAnalysisTask
    readonly executable: string
    readonly repoDir: string
    readonly promptPayload: string
    readonly conversationId?: string | undefined
    readonly platform: NodeJS.Platform
    readonly env: NodeJS.ProcessEnv
    readonly killGraceMs: number
    readonly initiateProcessTreeTermination: (proc: AnalyzerChildProcess) => void
  }): Promise<AttemptRunOutcome> {
    const {
      input,
      task,
      executable,
      repoDir,
      promptPayload,
      conversationId,
      platform,
      env,
      killGraceMs,
      initiateProcessTreeTermination,
    } = params

    const spawnResolution = resolveAgySpawnSpec(
      executable,
      {
        model: input.analysis.model,
        effort: input.analysis.effort,
        timeoutSec: input.analysis.timeoutSec,
        snapshotDir: input.snapshotDir,
        logsDir: input.logsDir,
        ...(conversationId ? { conversationId } : {}),
      },
      { platform, env },
    )
    if (!spawnResolution.ok) {
      return { kind: 'spawn_failed', errorDetail: spawnResolution.error }
    }

    if (task.aborted || this.disposed || this.shuttingDown) {
      return { kind: task.timedOut ? 'timeout' : 'aborted' }
    }

    task.child = undefined
    task.childClosed = false
    task.terminationStarted = false
    task.sigkillSent = false
    task.resetInactivityTimer()

    const spawnFn: AnalyzerSpawnFn = this.options.spawnProcess ?? spawn
    let child: AnalyzerChildProcess
    try {
      child = spawnFn(spawnResolution.spec.command, spawnResolution.spec.args, {
        cwd: repoDir,
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        detached: platform !== 'win32',
        windowsHide: true,
        windowsVerbatimArguments: spawnResolution.spec.windowsVerbatimArguments,
        env,
      })
    } catch (error) {
      return {
        kind: 'spawn_failed',
        errorDetail: error instanceof Error ? error.message : undefined,
      }
    }

    task.child = child

    // Deliver prompt directly over stdin using `stream-json` so Turn 1 never writes or reads a prompt file.
    if (child.stdin) {
      child.stdin.on('error', () => undefined)
      try {
        const messageLine = `${JSON.stringify({
          event: 'user',
          message: { content: promptPayload },
        })}\n`
        child.stdin.write(messageLine, 'utf8')
        child.stdin.end()
      } catch {
        /* Handled by child close/error events. */
      }
    }

    const acc = createStreamAccumulator()
    const stdoutDecoder = new StringDecoder('utf8')
    let pendingLine = ''
    let lineOverflowed = false
    let rawStdoutPreview = ''
    let stderrBytes = 0
    const stderrChunks: Buffer[] = []

    const consumeLine = (line: string): void => {
      if (Buffer.byteLength(line, 'utf8') > MAX_NDJSON_LINE_BYTES) {
        lineOverflowed = true
        return
      }
      const isProgress = feedStreamLine(acc, line)
      if (acc.conversationId) {
        task.conversationId = acc.conversationId
      }
      if (isProgress) {
        task.resetInactivityTimer()
      }
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      const text = stdoutDecoder.write(chunk)
      if (rawStdoutPreview.length < 4_096 && text.length > 0) {
        rawStdoutPreview += text.slice(0, 4_096 - rawStdoutPreview.length)
      }
      pendingLine += text
      if (
        Buffer.byteLength(pendingLine, 'utf8') > MAX_NDJSON_LINE_BYTES &&
        !pendingLine.includes('\n')
      ) {
        lineOverflowed = true
        pendingLine = ''
        return
      }
      const parts = pendingLine.split(/\r?\n/u)
      pendingLine = parts.pop() ?? ''
      for (const part of parts) {
        consumeLine(part)
      }
    })

    child.stderr?.on('data', (chunk: Buffer) => {
      const remaining = MAX_STDERR_BYTES - stderrBytes
      if (remaining <= 0) return
      const slice = chunk.length <= remaining ? chunk : chunk.subarray(0, remaining)
      stderrChunks.push(slice)
      stderrBytes += slice.length
    })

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
      if (task.aborted) {
        initiateProcessTreeTermination(child)
      }
    })

    await this.waitForPhysicalRelease(task, child, platform, killGraceMs)

    const trailingDecoded = stdoutDecoder.end()
    if (trailingDecoded) {
      pendingLine += trailingDecoded
    }
    if (pendingLine.trim().length > 0) {
      for (const part of pendingLine.split(/\r?\n/u)) {
        if (part.trim().length > 0) consumeLine(part)
      }
    }

    const stderrText = Buffer.concat(stderrChunks).toString('utf8')
    const parsed = finalizeStreamAccumulator(acc)
    const effectiveConversationId = parsed.conversationId ?? task.conversationId
    if (effectiveConversationId) task.conversationId = effectiveConversationId

    if (this.disposed || this.shuttingDown) {
      return { kind: 'aborted', conversationId: effectiveConversationId }
    }

    if (task.timedOut) {
      return {
        kind: 'timeout',
        conversationId: effectiveConversationId,
        isExternalError: false,
      }
    }

    if (task.aborted) {
      return { kind: 'aborted', conversationId: effectiveConversationId }
    }

    if (exitResult.kind === 'error') {
      return {
        kind: 'spawn_failed',
        errorDetail: exitResult.error.message,
        isExternalError: true,
      }
    }

    if (exitResult.code !== 0) {
      if (!parsed.ok && parsed.isTimeout) {
        return {
          kind: 'timeout',
          conversationId: effectiveConversationId,
          errorDetail: parsed.error,
          isExternalError: Boolean(parsed.isExternalError),
        }
      }
      const parsedError = !parsed.ok ? parsed.error : undefined
      const stderrTrimmed = stderrText.trim()
      const stdoutTrimmed = rawStdoutPreview.trim()
      let detail: string | undefined
      let isExternalError = false
      if (!parsed.ok && parsed.isExternalError && parsedError) {
        detail = parsedError
        isExternalError = true
      } else if (stderrTrimmed) {
        detail = stderrTrimmed
        isExternalError = true
      } else if (parsedError) {
        detail = parsedError
        isExternalError = Boolean(!parsed.ok && parsed.isExternalError)
      } else if (!parsed.ok && acc.parsedJsonLines === 0 && stdoutTrimmed) {
        detail = stdoutTrimmed
        isExternalError = true
      }
      return {
        kind: 'cli_execution_failed',
        conversationId: effectiveConversationId,
        errorDetail: detail,
        isExternalError,
        softDenied: !parsed.ok && Boolean(parsed.softDenied),
        hadStreamProgress: acc.hadStreamProgress,
        malformedOutput: acc.malformedLine,
      }
    }

    if (lineOverflowed || acc.streamOverflowed) {
      return {
        kind: 'output_too_large',
        conversationId: effectiveConversationId,
        isExternalError: false,
      }
    }

    if (!parsed.ok) {
      if (parsed.isTimeout) {
        return {
          kind: 'timeout',
          conversationId: effectiveConversationId,
          errorDetail: parsed.error,
          isExternalError: Boolean(parsed.isExternalError),
        }
      }
      const stderrTrimmed = stderrText.trim()
      const useStderrDetail = !parsed.isExternalError && stderrTrimmed.length > 0
      return {
        kind: 'invalid_output',
        conversationId: effectiveConversationId,
        errorDetail: useStderrDetail ? stderrTrimmed : parsed.error,
        isExternalError: useStderrDetail || Boolean(parsed.isExternalError),
        softDenied: Boolean(parsed.softDenied),
        hadStreamProgress: acc.hadStreamProgress,
        malformedOutput: acc.malformedLine,
      }
    }

    return {
      kind: 'ok',
      reportText: parsed.reportText,
      conversationId: effectiveConversationId,
    }
  }

  private async runAnalysis(
    input: LocalTelemetryAnalyzerStartInput,
    task: ActiveAnalysisTask,
    platform: NodeJS.Platform,
    baseEnv: NodeJS.ProcessEnv,
    killGraceMs: number,
    initiateProcessTreeTermination: (proc: AnalyzerChildProcess) => void,
  ): Promise<void> {
    const rawRepoDir = input.analysis.repoDir
    const repoResult = await this.racePreSpawn(
      task,
      rawRepoDir ? resolveExistingSafeDirectoryAsync(rawRepoDir) : Promise.resolve(undefined),
    )
    if (repoResult.aborted) {
      if (task.timedOut) this.emitTerminalFailure(task, 'timeout')
      return
    }
    const repoDir = repoResult.value
    if (!repoDir) {
      this.emitTerminalFailure(task, 'repo_unavailable')
      return
    }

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
      if (resolutionRace.aborted) {
        if (task.timedOut) this.emitTerminalFailure(task, 'timeout')
        return
      }
      const resolution = resolutionRace.value
      if (!resolution.ok) {
        const code: LocalTelemetryAnalysisErrorCode =
          resolution.reason === 'disabled'
            ? 'cli_disabled'
            : resolution.reason === 'not_ready'
              ? 'cli_not_ready'
              : 'cli_unavailable'
        this.emitTerminalFailure(task, code)
        return
      }
      executable = resolution.executablePath
    }

    const settingsFile = join(input.snapshotDir, ANALYSIS_SETTINGS_FILENAME)
    const promptText = buildLocalTelemetryAnalysisPrompt({ ...input, repoDir })
    const prepBytes = Buffer.byteLength(READ_ONLY_AGY_SETTINGS_JSON, 'utf8')
    const rawReservePrep = this.reserveAnalysisOutputBytes(input.snapshotId, prepBytes).then(
      (release) => {
        if (task.aborted || this.disposed || this.shuttingDown) {
          release?.()
          return null
        }
        return release
      },
    )
    const budgetRace = await this.racePreSpawn(task, rawReservePrep)
    if (budgetRace.aborted) {
      if (task.timedOut) this.emitTerminalFailure(task, 'timeout')
      return
    }
    const prepRelease = budgetRace.value
    if (!prepRelease) {
      this.emitTerminalFailure(task, 'storage_budget_exceeded')
      return
    }

    let writeSettingsOk = false
    const writeSettingsPromise = writeFile(settingsFile, READ_ONLY_AGY_SETTINGS_JSON, {
      encoding: 'utf8',
      mode: 0o600,
    }).then(
      () => true,
      () => false,
    )
    try {
      const writeRace = await this.racePreSpawn(task, writeSettingsPromise)
      if (writeRace.aborted) {
        await writeSettingsPromise
        await rm(settingsFile, { force: true }).catch(() => undefined)
        if (task.timedOut) this.emitTerminalFailure(task, 'timeout')
        return
      }
      writeSettingsOk = writeRace.value
    } finally {
      prepRelease()
    }
    if (!writeSettingsOk) {
      await rm(settingsFile, { force: true }).catch(() => undefined)
      this.emitTerminalFailure(task, 'write_failed')
      return
    }

    const env = buildAnalyzerSpawnEnv(baseEnv)
    let finalOutcome: AttemptRunOutcome
    try {
      finalOutcome = await this.runSingleAttempt({
        input,
        task,
        executable,
        repoDir,
        promptPayload: promptText,
        platform,
        env,
        killGraceMs,
        initiateProcessTreeTermination,
      })
      const canWrapUpOnce =
        finalOutcome.kind !== 'ok' &&
        !this.disposed &&
        !this.shuttingDown &&
        !task.aborted &&
        Boolean(finalOutcome.conversationId) &&
        !finalOutcome.malformedOutput &&
        (finalOutcome.softDenied === true ||
          (finalOutcome.hadStreamProgress === true &&
            (finalOutcome.kind === 'cli_execution_failed' ||
              finalOutcome.kind === 'invalid_output')))
      if (canWrapUpOnce && finalOutcome.conversationId) {
        finalOutcome = await this.runSingleAttempt({
          input,
          task,
          executable,
          repoDir,
          promptPayload: CONTINUATION_PROMPT,
          conversationId: finalOutcome.conversationId,
          platform,
          env,
          killGraceMs,
          initiateProcessTreeTermination,
        })
      }
    } finally {
      // Disarm execution watchdogs before report commit so completed outputs are never aborted during disk I/O.
      task.clearAllTimers()
      await rm(settingsFile, { force: true }).catch(() => undefined)
    }

    if (this.disposed || this.shuttingDown) return

    if (finalOutcome.kind !== 'ok') {
      const finalCid = finalOutcome.conversationId ?? task.conversationId
      if (finalOutcome.kind === 'aborted') {
        this.emitTerminalFailure(task, 'cancelled', undefined, finalCid)
        return
      }
      this.emitTerminalFailure(
        task,
        finalOutcome.kind,
        finalOutcome.isExternalError ? finalOutcome.errorDetail : undefined,
        finalCid,
      )
      return
    }

    const durationMs = Math.max(0, Date.now() - task.startedAt)
    const analysisFile = join(input.snapshotDir, 'analysis.md')
    const markdown = buildAnalysisMarkdownDocument({
      snapshotId: input.snapshotId,
      capturedAt: input.capturedAt,
      repoDir,
      model: input.analysis.model,
      durationMs,
      conversationId: finalOutcome.conversationId,
      reportText: finalOutcome.reportText ?? '',
    })

    const reportBytes = Buffer.byteLength(markdown, 'utf8')
    const reportRelease = await this.reserveAnalysisOutputBytes(input.snapshotId, reportBytes)
    if (this.disposed || this.shuttingDown) {
      reportRelease?.()
      return
    }
    if (!reportRelease) {
      this.emitTerminalFailure(
        task,
        'storage_budget_exceeded',
        undefined,
        finalOutcome.conversationId,
      )
      return
    }

    const tempAnalysisFile = join(input.snapshotDir, '.analysis.md.tmp')
    try {
      await writeFile(tempAnalysisFile, markdown, { encoding: 'utf8', mode: 0o600 })
      if (this.disposed || this.shuttingDown) {
        await rm(tempAnalysisFile, { force: true }).catch(() => undefined)
        return
      }
      await rename(tempAnalysisFile, analysisFile)
    } catch {
      await rm(tempAnalysisFile, { force: true }).catch(() => undefined)
      if (!this.disposed && !this.shuttingDown) {
        this.emitTerminalFailure(task, 'write_failed', undefined, finalOutcome.conversationId)
      }
      return
    } finally {
      reportRelease()
    }

    if (this.disposed || this.shuttingDown) {
      await rm(analysisFile, { force: true }).catch(() => undefined)
      return
    }

    if (!task.uiTerminalEmitted) {
      task.uiTerminalEmitted = true
      task.pendingTerminalEvent = {
        snapshotId: input.snapshotId,
        snapshotDir: input.snapshotDir,
        status: 'completed',
        model: input.analysis.model,
        capturedAt: input.capturedAt,
        startedAt: task.startedAtIso,
        category: input.category,
        analysisFile,
        ...(finalOutcome.conversationId ? { conversationId: finalOutcome.conversationId } : {}),
        durationMs,
      }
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
