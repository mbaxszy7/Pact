import { posix, win32 } from 'node:path'

import { LOCAL_TELEMETRY_MAX_REPORT_BYTES } from '@pact/contracts'

import type { ResolvedLocalTelemetryAnalysisConfig } from './config'

export function buildCodexAnalysisArgs(
  input: {
    readonly model: string
    readonly effort: ResolvedLocalTelemetryAnalysisConfig['effort']
    readonly screenshotFiles: readonly string[]
    readonly snapshotDir: string
  },
  platform: NodeJS.Platform,
): string[] {
  const screenshotPath = (file: string) =>
    platform === 'win32' ? win32.join(input.snapshotDir, file) : posix.join(input.snapshotDir, file)
  // The child cwd is the verified repo. Codex --add-dir would grant write access.
  return [
    'exec',
    '--json',
    '--ephemeral',
    '--sandbox',
    'read-only',
    '--ignore-user-config',
    '--ignore-rules',
    '--disable',
    'hooks',
    '--disable',
    'apps',
    '--disable',
    'plugins',
    '--disable',
    'multi_agent',
    '--disable',
    'multi_agent_v2',
    '-c',
    'agents.enabled=false',
    '-c',
    'shell_environment_policy.inherit=core',
    '-c',
    'allow_login_shell=false',
    '-c',
    'approval_policy=never',
    '-c',
    'web_search=disabled',
    '-c',
    'project_doc_max_bytes=0',
    '--model',
    input.model,
    ...(input.effort ? ['-c', `model_reasoning_effort=${input.effort}`] : []),
    ...input.screenshotFiles.flatMap((file) => ['--image', screenshotPath(file)]),
    '-',
  ]
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

// Only the last assistant message of a completed single turn can be a report.
// Never forward a thread ID from an ephemeral run or retain tool output.
export class CodexAnalysisStream {
  private state: 'initial' | 'running' | 'completed' | 'invalid' | 'failed' = 'initial'
  private report = ''
  private error = ''
  private threadSeen = false
  readonly conversationId = undefined

  constructor(private readonly stopUnexpectedTool: () => void) {}

  feed(line: string): boolean {
    if (!line.trim() || this.state === 'invalid' || this.state === 'failed') return false
    let event: unknown
    try {
      event = JSON.parse(line)
    } catch {
      this.state = 'invalid'
      return false
    }
    if (!record(event) || typeof event.type !== 'string' || this.state === 'completed') {
      this.state = 'invalid'
      return false
    }
    // Startup configuration warnings are item events, not terminal errors or progress.
    if (event.type === 'item.completed' && record(event.item) && event.item.type === 'error')
      return false
    if (event.type === 'error' || event.type === 'turn.failed') {
      this.state = 'failed'
      const message = record(event.error) ? event.error.message : event.message
      if (typeof message === 'string') this.error = message.slice(0, 512)
      return false
    }
    if (event.type === 'thread.started' && this.state === 'initial' && !this.threadSeen) {
      this.threadSeen = true
      return true
    }
    if (event.type === 'turn.started' && this.state === 'initial') {
      this.state = 'running'
      return true
    }
    if (this.state === 'running') {
      if (event.type === 'turn.completed') {
        this.state = 'completed'
        return false
      }
      const item = event.item
      if (
        (event.type === 'item.started' ||
          event.type === 'item.updated' ||
          event.type === 'item.completed') &&
        record(item) &&
        typeof item.type === 'string'
      ) {
        // Fail closed if a managed CLI still exposes tools excluded by this analysis.
        if (
          item.type === 'mcp_tool_call' ||
          item.type === 'web_search' ||
          item.type === 'collab_tool_call' ||
          item.type === 'file_change'
        ) {
          this.state = 'failed'
          this.stopUnexpectedTool()
          return false
        }
        // Codex closes a running plan after emitting the final answer.
        if (item.type === 'todo_list' && event.type === 'item.completed') return true
        // A later tool step makes a preceding draft ineligible as a final answer.
        this.report = ''
        if (event.type === 'item.completed' && item.type === 'agent_message') {
          this.report =
            typeof item.text === 'string' &&
            (item.phase === undefined || item.phase === 'final_answer')
              ? item.text.trim()
              : ''
        }
        return true
      }
    }
    this.state = 'invalid'
    return false
  }

  finish(code: number | null, stderr: string) {
    if (code !== 0 || this.state === 'failed') {
      const errorDetail = this.error || stderr.trim()
      return {
        kind: 'cli_execution_failed' as const,
        errorDetail,
        isExternalError: Boolean(errorDetail),
      }
    }
    if (this.state !== 'completed' || !this.report) return { kind: 'invalid_output' as const }
    if (Buffer.byteLength(this.report, 'utf8') > LOCAL_TELEMETRY_MAX_REPORT_BYTES) {
      return { kind: 'output_too_large' as const }
    }
    return { kind: 'ok' as const, reportText: this.report }
  }
}
