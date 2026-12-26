import { posix as posixPath, win32 as win32Path } from 'node:path'

import { LOCAL_TELEMETRY_MAX_REPORT_BYTES as MAX_REPORT_BYTES } from '@pact/contracts'

import type { AttemptRunOutcome } from './analyzer'
import type { ResolvedLocalTelemetryAnalysisConfig } from './config'

export const ANALYSIS_SETTINGS_FILENAME = 'analysis-settings.json'
export const SAFE_CONVERSATION_ID = /^[A-Za-z0-9._:-]{1,128}$/u

export const CONTINUATION_PROMPT =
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
  return platform === 'win32'
    ? win32Path.join(snapshotDir, filename)
    : posixPath.join(snapshotDir, filename)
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

export class AgyAnalysisStream {
  private readonly acc = createStreamAccumulator()
  get conversationId(): string | undefined {
    return this.acc.conversationId
  }
  feed(line: string): boolean {
    return feedStreamLine(this.acc, line)
  }
  finish(code: number | null, stderrText: string): AttemptRunOutcome {
    const acc = this.acc
    const parsed = finalizeStreamAccumulator(acc)
    const effectiveConversationId = parsed.conversationId
    if (code !== 0) {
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

    if (acc.streamOverflowed) {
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
}
