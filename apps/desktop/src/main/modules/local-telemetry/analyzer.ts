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
const MAX_AUTO_CONTINUATIONS = 2

const ANALYSIS_PROMPT_FILENAME = 'analysis-prompt.md'
const ANALYSIS_SETTINGS_FILENAME = 'analysis-settings.json'
const UNSAFE_WINDOWS_CMD_METACHARS = /[&|<>^%!"\r\n\0]/u
const WINDOWS_DRIVE_ABSOLUTE_PATH = /^[A-Za-z]:\\(?:[^\\/:*?"<>|]+\\)*[^\\/:*?"<>|]*$/u
const SAFE_CONVERSATION_ID = /^[A-Za-z0-9._:-]{1,128}$/u

const SAFE_READ_ONLY_ARG_RE = `(?:[^\\s;&|\`$<>\\r\\n"']+|"[^"\`$<>\\r\\n]*"|'[^'\\r\\n]*')`

const CONTINUATION_PROMPT =
  'ROUTER_OFF\n请基于当前会话已收集的现场快照、日志与源码证据继续完成剩余核查，直接输出完整的 6 章节简体中文 Markdown 诊断报告（无需重复读取已确认的文件）。'

const NON_RETRYABLE_ERROR_RE =
  /not recognized as a known model|invalid model selection|authentication required|not logged in|denied headless action|permission_denied|unauthorized|quota|rate[\s_-]*limit|billing|unknown flag|unknown option/iu

/**
 * Session-only read-only settings passed via `agy --settings <file>` (never mutates user settings).
 * - Explicitly locks `agentMode: ""` (default mode, not `auto` / `accept-edits`), `toolPermission: "request-review"`,
 *   `allowNonWorkspaceAccess: false`, and `enableTerminalSandbox: true`.
 * - Uses highest-precedence `permissions.deny` (`Deny > Ask > Allow`) to physically block `write_file(*)`,
 *   `mcp(*)`, `read_url(*)`, `execute_url(*)`, dangerous write/exec smuggling flags, `git -c` overrides,
 *   and mutating commands even on machines where global Antigravity settings use Turbo / always-proceed.
 */
export const READ_ONLY_AGY_SETTINGS_JSON = `${JSON.stringify(
  {
    agentMode: '',
    toolPermission: 'request-review',
    allowNonWorkspaceAccess: false,
    enableTerminalSandbox: true,
    permissions: {
      allow: [
        `command(regex:^(ls|dir|rg|grep|head|tail|wc|cat|Get-ChildItem|Get-Content|Select-String)(?:\\s+${SAFE_READ_ONLY_ARG_RE})*$)`,
        `command(regex:^git\\s+(grep|log|status|show|ls-files|rev-parse|diff)(?:\\s+${SAFE_READ_ONLY_ARG_RE})*$)`,
      ],
      deny: [
        'write_file(*)',
        'mcp(*)',
        'read_url(*)',
        'execute_url(*)',
        'command(regex:.*(?:^|\\s)(?:--output(?:=|\\s|$)|--open-files-in-pager(?:=|\\s|$)|-O(?:\\S*|\\s|$)|--pre(?:=|\\s|$)|--pre-glob(?:=|\\s|$)|--to-command(?:=|\\s|$)|--exec(?:=|\\s|$)|--ext-diff(?:=|\\s|$)|--textconv(?:=|\\s|$)).*)',
        'command(regex:^git(?:\\s+-[^\\s]+)*\\s+-C(?:\\S*|\\s|$).*)',
        'command(regex:^git\\s+.*(?:^|\\s)(?:-c(?:\\S*|\\s|$)|--config-env(?:=|\\s|$)|--git-dir(?:=|\\s|$)|--work-tree(?:=|\\s|$)|--exec-path(?:=|\\s|$)).*)',
        'command(regex:^git(?:\\s+[^\\s]+)*\\s+(commit|push|pull|fetch|checkout|switch|reset|clean|restore|stash|merge|rebase|cherry-pick|am|apply|tag|branch|worktree|rm|mv|add|init|clone|config|gc|prune)(?:\\s|$).*)',
        'command(regex:^(rm|del|erase|rmdir|rd|mv|move|cp|copy|xcopy|robocopy|ren|mkdir|md|touch|chmod|chown|icacls|attrib|Set-Content|Add-Content|Out-File|Clear-Content|Remove-Item|Move-Item|Copy-Item|New-Item|Rename-Item|Invoke-Expression|iex|Invoke-WebRequest|iwr|Invoke-RestMethod|irm|Start-Process|curl|wget|node|python|python3|pwsh|powershell|cmd|bash|sh|zsh)(?:\\s|$).*)',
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
  readonly canCommitBytes?:
    | ((snapshotId: string, additionalBytes: number) => Promise<boolean>)
    | undefined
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
  readonly maxWallTimeMs?: number | undefined
  readonly maxContinuations?: number | undefined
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
      readonly conversationId?: string | undefined
      readonly partialReportText?: string | undefined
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
  readonly partialText?: string
  readonly textDelta?: string
  readonly conversationId?: string
  readonly errorText?: string
  readonly isExternalError?: boolean
  readonly isTimeout?: boolean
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

  const isExplicitFailureStatus = status !== undefined && status !== 'SUCCESS'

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
      ...(isTimeout ? { isTimeout: true } : {}),
      ...(directText ? { partialText: directText } : {}),
    }
  }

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

  // Handle `agy --output-format stream-json` NDJSON event envelopes.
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
        hasProgress: Boolean(extracted.reportText || extracted.partialText || extracted.errorText),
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
    hasProgress: Boolean(fallback.reportText || fallback.partialText || fallback.errorText),
  }
}

interface StreamAccumulator {
  conversationId: string | undefined
  lastReportText: string | undefined
  bestPartialText: string | undefined
  terminalErrorText: string | undefined
  terminalErrorIsExternal: boolean
  terminalTimeout: boolean
  streamedChunks: string[]
  streamedBytes: number
  streamOverflowed: boolean
  parsedJsonLines: number
  malformedLine: boolean
  initSeen: boolean
}

function createStreamAccumulator(): StreamAccumulator {
  return {
    conversationId: undefined,
    lastReportText: undefined,
    bestPartialText: undefined,
    terminalErrorText: undefined,
    terminalErrorIsExternal: false,
    terminalTimeout: false,
    streamedChunks: [],
    streamedBytes: 0,
    streamOverflowed: false,
    parsedJsonLines: 0,
    malformedLine: false,
    initSeen: false,
  }
}

function updateBestPartialText(acc: StreamAccumulator, candidate: string | undefined): void {
  if (!candidate) return
  const trimmed = candidate.trim()
  if (!trimmed || Buffer.byteLength(trimmed, 'utf8') > MAX_REPORT_BYTES) return
  if (!acc.bestPartialText || trimmed.length >= acc.bestPartialText.length) {
    acc.bestPartialText = trimmed
  }
}

function selectBestPartialText(
  lastReportText: string | undefined,
  bestPartialText: string | undefined,
  streamedChunks: readonly string[],
): string | undefined {
  let winner = ''
  for (const raw of [lastReportText, bestPartialText, streamedChunks.join('')]) {
    const trimmed = raw?.trim() ?? ''
    if (trimmed.length > winner.length) {
      winner = trimmed
    }
  }
  return winner.length > 0 ? winner : undefined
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
      acc.streamedChunks.push(extracted.textDelta)
      acc.streamedBytes += deltaBytes
    }
  }
  updateBestPartialText(acc, extracted.partialText)
  if (extracted.errorText) {
    updateBestPartialText(acc, acc.lastReportText)
    acc.terminalErrorText = extracted.errorText
    acc.terminalErrorIsExternal = Boolean(extracted.isExternalError)
    acc.terminalTimeout = Boolean(extracted.isTimeout)
    acc.lastReportText = undefined
  } else if (extracted.reportText) {
    if (Buffer.byteLength(extracted.reportText, 'utf8') > MAX_REPORT_BYTES) {
      acc.streamOverflowed = true
    } else {
      acc.lastReportText = extracted.reportText
      acc.terminalErrorText = undefined
      acc.terminalErrorIsExternal = false
      acc.terminalTimeout = false
    }
  }
  return (
    progressedByInitialMetadata(acc, extracted) ||
    Boolean(
      extracted.hasProgress ||
      extracted.textDelta ||
      extracted.reportText ||
      extracted.partialText ||
      extracted.errorText,
    )
  )
}

function progressedByInitialMetadata(
  acc: StreamAccumulator,
  extracted: ExtractedEnvelopeFields,
): boolean {
  if (!acc.initSeen && (extracted.isStreamEvent || extracted.conversationId)) {
    acc.initSeen = true
    return true
  }
  return false
}

function finalizeStreamAccumulator(acc: StreamAccumulator): ParsedAgyAnalysisResult {
  const partialReportText = selectBestPartialText(
    acc.lastReportText,
    acc.bestPartialText,
    acc.streamedChunks,
  )
  if (acc.malformedLine) {
    return {
      ok: false,
      error: 'Antigravity CLI emitted malformed or non-JSON output.',
      isExternalError: false,
      ...(acc.conversationId ? { conversationId: acc.conversationId } : {}),
      ...(partialReportText ? { partialReportText } : {}),
    }
  }
  if (acc.terminalErrorText) {
    return {
      ok: false,
      error: acc.terminalErrorText,
      isExternalError: acc.terminalErrorIsExternal,
      ...(acc.terminalTimeout ? { isTimeout: true } : {}),
      ...(acc.conversationId ? { conversationId: acc.conversationId } : {}),
      ...(partialReportText ? { partialReportText } : {}),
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
      ...(partialReportText ? { partialReportText } : {}),
    }
  }
  return {
    ok: false,
    error: 'Antigravity CLI finished without returning report content.',
    isExternalError: false,
  }
}

/**
 * Parses `agy --output-format json` and `agy --output-format stream-json` stdout strictly:
 * - Rejects non-JSON plain text, arrays, primitives, unknown objects, and non-SUCCESS statuses.
 * - Preserves `conversationId` and any streamed partial text on error/timeout branches.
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

  // 1. Try single complete JSON document first.
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (!isPlainObject(parsed)) {
      return {
        ok: false,
        error: 'Antigravity CLI returned an unsupported JSON structure.',
        isExternalError: false,
      }
    }
    const extracted = extractFieldsFromObject(parsed)
    if (extracted.errorText) {
      const partial =
        extracted.partialText &&
        Buffer.byteLength(extracted.partialText.trim(), 'utf8') <= MAX_REPORT_BYTES
          ? extracted.partialText.trim()
          : undefined
      return {
        ok: false,
        error: extracted.errorText,
        isExternalError: Boolean(extracted.isExternalError),
        ...(extracted.isTimeout ? { isTimeout: true } : {}),
        ...(extracted.conversationId ? { conversationId: extracted.conversationId } : {}),
        ...(partial ? { partialReportText: partial } : {}),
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
      isExternalError: false,
      ...(extracted.conversationId ? { conversationId: extracted.conversationId } : {}),
    }
  } catch {
    // Fall through to strict NDJSON stream parsing.
  }

  // 2. Strict NDJSON parsing (every non-empty line must be a valid JSON object).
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

    const settingsPath = resolveSnapshotFilePath(
      input.snapshotDir,
      ANALYSIS_SETTINGS_FILENAME,
      platform,
    )
    const cmdTokens = [
      `"${validatedExecutable}"`,
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      ...(input.conversationId ? ['--conversation', input.conversationId] : []),
      '--model',
      input.model,
      ...(input.effort ? ['--effort', input.effort] : []),
      '--add-dir',
      `"${input.snapshotDir}"`,
      '--add-dir',
      `"${input.logsDir}"`,
      '--settings',
      `"${settingsPath}"`,
      '--sandbox',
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

export function buildAnalyzerSpawnEnv(
  overrideEnv: NodeJS.ProcessEnv | undefined,
  repoDir: string,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...(overrideEnv ?? process.env) }
  delete env.ELECTRON_RUN_AS_NODE

  // Strip inherited Git config entries so caller environment cannot poison indexed safe.directory.
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase()
    if (
      upper === 'GIT_CONFIG_COUNT' ||
      upper === 'GIT_CONFIG_PARAMETERS' ||
      /^GIT_CONFIG_(?:KEY|VALUE)_\d+$/u.test(upper)
    ) {
      delete env[key]
    }
  }

  // Enforce non-interactive read-only Git execution (no index optional lock writes / lazy fetches).
  env.GIT_OPTIONAL_LOCKS = '0'
  env.GIT_TERMINAL_PROMPT = '0'
  env.GIT_NO_LAZY_FETCH = '1'
  env.GIT_LFS_SKIP_SMUDGE = '1'
  env.GIT_PAGER = 'cat'
  env.PAGER = 'cat'

  // Scope Git safe.directory strictly to the verified repoDir so Windows cross-owner checkouts
  // (e.g. BUILTIN\Administrators) do not fail `git grep` or `git status` with dubious ownership.
  const candidates = [repoDir]
  if (platform === 'win32') {
    const slashNormalized = repoDir.replaceAll('\\', '/')
    if (!candidates.includes(slashNormalized)) candidates.push(slashNormalized)
  }
  for (const [index, safeDir] of candidates.entries()) {
    env[`GIT_CONFIG_KEY_${index}`] = 'safe.directory'
    env[`GIT_CONFIG_VALUE_${index}`] = safeDir
  }
  env.GIT_CONFIG_COUNT = String(candidates.length)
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

function buildPartialAnalysisMarkdownDocument(input: {
  readonly snapshotId: string
  readonly capturedAt: string
  readonly repoDir: string
  readonly model: string
  readonly durationMs: number
  readonly failureKind: LocalTelemetryAnalysisErrorCode
  readonly conversationId?: string | undefined
  readonly partialReportText?: string | undefined
}): string {
  const lines = [
    `# Pact Local Telemetry Partial Analysis (${input.snapshotId})`,
    '',
    `- **Status**: \`${input.failureKind}\` (incomplete — did not finish as \`analysis.md\`)`,
    `- **Captured At (UTC)**: ${input.capturedAt}`,
    `- **Model**: \`${input.model}\``,
    `- **Duration**: ${(input.durationMs / 1000).toFixed(1)}s`,
    ...(input.conversationId
      ? [
          `- **Antigravity Conversation ID**: \`${input.conversationId}\``,
          `- **Continue in CLI**: \`cd "${input.repoDir}" && agy -r ${input.conversationId}\``,
        ]
      : []),
    ...(input.partialReportText
      ? ['', '---', '', '## Partial Output Before Interruption', '', input.partialReportText.trim()]
      : []),
    '',
  ]
  return lines.join('\n')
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
  maxWallTimer: ReturnType<typeof setTimeout> | undefined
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
  readonly partialReportText?: string | undefined
  readonly conversationId?: string | undefined
  readonly errorDetail?: string | undefined
  readonly isExternalError?: boolean | undefined
  readonly nonRetryable?: boolean | undefined
}

/**
 * Queued background runner that invokes local `agy` CLI in physically enforced read-only mode
 * (`--sandbox` + `--settings` with `agentMode: ""`, `toolPermission: "request-review"`, and
 * highest-precedence `permissions.deny`) using `stream-json` stdin/stdout.
 *
 * Completion & liveness guarantees:
 * - No fixed short `--print-timeout`: active turns streaming `step_update` / `text_delta` keep
 *   resetting the inactivity watchdog so long deep analyses finish naturally.
 * - Bounded automatic `--conversation <id>` continuation (up to 2 rounds) finishes reports if a
 *   turn ends or stalls mid-investigation after establishing `conversationId`.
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

  activeSnapshotId(): string | undefined {
    return this.active?.snapshotId
  }

  activeCount(): number {
    return this.active ? 1 : 0
  }

  queuedCount(): number {
    return this.queue.length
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
    const maxWallTimeMs = this.options.maxWallTimeMs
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
      if (task.maxWallTimer) {
        clearTimeout(task.maxWallTimer)
        task.maxWallTimer = undefined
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
      maxWallTimer: undefined,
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

    // Activity-heartbeat watchdog resets only on recognized valid JSON progress lines; optional maxWallTimeMs overrides only if configured.
    task.resetInactivityTimer()
    if (maxWallTimeMs !== undefined) {
      task.maxWallTimer = setTimeout(() => {
        task.maxWallTimer = undefined
        task.requestAbort(true)
      }, maxWallTimeMs)
      task.maxWallTimer.unref()
    }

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
    if (this.options.canCommitBytes) {
      const ok = await this.options.canCommitBytes(snapshotId, additionalBytes).catch(() => false)
      return ok ? () => undefined : null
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
      return { kind: 'spawn_failed', errorDetail: spawnResolution.error, nonRetryable: true }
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
        nonRetryable: true,
      }
    }

    task.child = child

    // Deliver prompt directly over stdin using `stream-json` so Turn 1 never wastes a read_file call.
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
    const effectiveConversationId =
      (parsed.ok ? parsed.conversationId : parsed.conversationId) ?? task.conversationId
    if (effectiveConversationId) task.conversationId = effectiveConversationId
    const recoverablePartialText = parsed.ok
      ? parsed.reportText.trim() || undefined
      : parsed.partialReportText

    if (this.disposed || this.shuttingDown) {
      return { kind: 'aborted', conversationId: effectiveConversationId }
    }

    if (task.timedOut) {
      return {
        kind: 'timeout',
        conversationId: effectiveConversationId,
        partialReportText: recoverablePartialText,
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
        nonRetryable: true,
      }
    }

    if (exitResult.code !== 0) {
      if (!parsed.ok && parsed.isTimeout) {
        return {
          kind: 'timeout',
          conversationId: effectiveConversationId,
          partialReportText: recoverablePartialText,
          errorDetail: parsed.error,
          isExternalError: Boolean(parsed.isExternalError),
        }
      }
      const parsedError = !parsed.ok ? parsed.error : undefined
      const stderrTrimmed = stderrText.trim()
      const stdoutTrimmed = rawStdoutPreview.trim()
      const combinedDetail = `${parsedError ?? ''}\n${stderrTrimmed}`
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
        partialReportText: recoverablePartialText,
        errorDetail: detail,
        isExternalError,
        nonRetryable: NON_RETRYABLE_ERROR_RE.test(combinedDetail),
      }
    }

    if (lineOverflowed || acc.streamOverflowed) {
      return {
        kind: 'output_too_large',
        conversationId: effectiveConversationId,
        partialReportText: recoverablePartialText,
        isExternalError: false,
        nonRetryable: true,
      }
    }

    if (!parsed.ok) {
      if (parsed.isTimeout) {
        return {
          kind: 'timeout',
          conversationId: effectiveConversationId,
          partialReportText: recoverablePartialText,
          errorDetail: parsed.error,
          isExternalError: Boolean(parsed.isExternalError),
        }
      }
      const stderrTrimmed = stderrText.trim()
      const combinedDetail = `${parsed.error}\n${stderrTrimmed}`
      const useStderrPermanent =
        !parsed.isExternalError &&
        stderrTrimmed.length > 0 &&
        NON_RETRYABLE_ERROR_RE.test(stderrTrimmed)
      return {
        kind: 'invalid_output',
        conversationId: effectiveConversationId,
        partialReportText: recoverablePartialText,
        errorDetail: useStderrPermanent ? stderrTrimmed : parsed.error,
        isExternalError: useStderrPermanent ? true : Boolean(parsed.isExternalError),
        nonRetryable: NON_RETRYABLE_ERROR_RE.test(combinedDetail),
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

    let writePromptOk = false
    const writePrepPromise = Promise.all([
      writeFile(promptFile, promptText, { encoding: 'utf8', mode: 0o600 }),
      writeFile(settingsFile, READ_ONLY_AGY_SETTINGS_JSON, { encoding: 'utf8', mode: 0o600 }),
    ]).then(
      () => true,
      () => false,
    )
    try {
      const writePromptRace = await this.racePreSpawn(task, writePrepPromise)
      if (writePromptRace.aborted) {
        await writePrepPromise
        await Promise.all([
          rm(promptFile, { force: true }).catch(() => undefined),
          rm(settingsFile, { force: true }).catch(() => undefined),
        ])
        if (task.timedOut) this.emitTerminalFailure(task, 'timeout')
        return
      }
      writePromptOk = writePromptRace.value
    } finally {
      prepRelease()
    }
    if (!writePromptOk) {
      await Promise.all([
        rm(promptFile, { force: true }).catch(() => undefined),
        rm(settingsFile, { force: true }).catch(() => undefined),
      ])
      this.emitTerminalFailure(task, 'write_failed')
      return
    }

    const env = buildAnalyzerSpawnEnv(baseEnv, repoDir, platform)
    const maxContinuations = this.options.maxContinuations ?? MAX_AUTO_CONTINUATIONS
    let finalOutcome: AttemptRunOutcome | undefined
    let bestPartialReportText: string | undefined

    try {
      for (let attempt = 0; attempt <= maxContinuations; attempt += 1) {
        const isContinuation = attempt > 0
        if (isContinuation) {
          // Reset per-attempt abort flag when auto-continuing after a stall/interruption while app is still alive.
          if (this.disposed || this.shuttingDown || !task.conversationId) break
          task.aborted = false
          task.timedOut = false
        }
        // oxlint-disable-next-line eslint/no-await-in-loop -- Bounded serial continuation on the same conversationId.
        const outcome = await this.runSingleAttempt({
          input,
          task,
          executable,
          repoDir,
          promptPayload: isContinuation ? CONTINUATION_PROMPT : promptText,
          conversationId: isContinuation ? task.conversationId : undefined,
          platform,
          env,
          killGraceMs,
          initiateProcessTreeTermination,
        })
        finalOutcome = outcome
        if (outcome.partialReportText) {
          const trimmedPartial = outcome.partialReportText.trim()
          if (
            trimmedPartial.length > 0 &&
            (!bestPartialReportText || trimmedPartial.length > bestPartialReportText.length)
          ) {
            bestPartialReportText = trimmedPartial
          }
        }
        if (outcome.kind === 'ok') break
        if (this.disposed || this.shuttingDown) return
        if (outcome.nonRetryable || !task.conversationId) break
        if (outcome.kind === 'aborted') break
        if (this.options.maxWallTimeMs !== undefined) {
          const elapsed = Date.now() - task.startedAt
          if (elapsed >= this.options.maxWallTimeMs - 10_000) break
        }
      }
    } finally {
      // Disarm execution watchdogs before report commit so completed outputs are never aborted during disk I/O.
      task.clearAllTimers()
      await rm(settingsFile, { force: true }).catch(() => undefined)
    }

    if (this.disposed || this.shuttingDown || !finalOutcome) return

    if (finalOutcome.kind !== 'ok') {
      const finalCid = finalOutcome.conversationId ?? task.conversationId
      if (finalOutcome.kind !== 'aborted' && (bestPartialReportText || finalCid)) {
        const partialMd = buildPartialAnalysisMarkdownDocument({
          snapshotId: input.snapshotId,
          capturedAt: input.capturedAt,
          repoDir,
          model: input.analysis.model,
          durationMs: Math.max(0, Date.now() - task.startedAt),
          failureKind: finalOutcome.kind,
          conversationId: finalCid,
          partialReportText: bestPartialReportText,
        })
        const partialBytes = Buffer.byteLength(partialMd, 'utf8')
        const partialRelease = await this.reserveAnalysisOutputBytes(input.snapshotId, partialBytes)
        if (partialRelease) {
          const partialFile = join(input.snapshotDir, 'analysis-partial.md')
          const tempPartialFile = join(input.snapshotDir, '.analysis-partial.md.tmp')
          try {
            if (!this.disposed && !this.shuttingDown) {
              await writeFile(tempPartialFile, partialMd, { encoding: 'utf8', mode: 0o600 })
              if (this.disposed || this.shuttingDown) {
                await rm(tempPartialFile, { force: true }).catch(() => undefined)
              } else {
                await rename(tempPartialFile, partialFile)
              }
            }
          } catch {
            await rm(tempPartialFile, { force: true }).catch(() => undefined)
          } finally {
            partialRelease()
          }
        }
      }
      if (this.disposed || this.shuttingDown) return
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
      await rm(promptFile, { force: true }).catch(() => undefined)
      return
    }
    if (!reportRelease) {
      await rm(promptFile, { force: true }).catch(() => undefined)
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
