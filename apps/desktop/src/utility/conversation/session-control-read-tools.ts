import type { RunSessionControlPort } from '@pact/agent-runtime'
import type { ConversationRepository, SessionRepository } from '@pact/persistence'

import {
  DIAGNOSTIC_LOG_READ_TIMEOUT_MS,
  MAX_MCP_TERMINAL_TAIL_BYTES,
  MAX_TERMINALS_PER_PROJECT,
  SESSION_CONTROL_LOGS_MAX_BYTES,
  SESSION_CONTROL_LOGS_MAX_ROWS,
  SESSION_CONTROL_RUN_FAILURES_MAX_ITEMS,
  SESSION_CONTROL_UNTRUSTED_TERMINAL_NOTICE,
  listSessionsToolInputSchema,
  listTerminalsToolInputSchema,
  readPactLogsToolInputSchema,
  readSessionToolInputSchema,
  readTerminalToolInputSchema,
  type ListSessionsToolResult,
  type ListTerminalsToolResult,
  type ReadPactLogsToolResult,
  type ReadSessionToolResult,
  type ReadTerminalToolResult,
  type SessionControlTerminalSummary,
  type SessionControlToolError,
} from '@pact/contracts'

import type { ConversationTerminalCoordinator } from './conversation-types'
import type { DiagnosticLogReaderFn } from './diagnostic-log-client'

import { sliceTerminalTailUtf8, stripTerminalAnsiAndControl } from './conversation-types'

const TERMINAL_MCP_READ_TIMEOUT_MS = 6_000

export interface SessionControlReadToolsContext {
  readonly sessionId: string
  readonly sameSessionThroughSequence?: number | undefined
  readonly runSignal?: AbortSignal | undefined
}

export interface SessionControlReadToolsDeps {
  readonly sessions: SessionRepository
  readonly conversations: ConversationRepository
  readonly terminals?: ConversationTerminalCoordinator | undefined
  readonly readDiagnosticLogs?: DiagnosticLogReaderFn | undefined
  readonly activeControllers: Set<AbortController>
}

function makeToolError(
  code: SessionControlToolError['code'],
  message: string,
): SessionControlToolError {
  return { ok: false, code, message: message.slice(0, 512) }
}

function normalizeNullableBoundedText(
  value: string | null | undefined,
  maxLength: number,
): string | null {
  if (!value) return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed.slice(0, maxLength) : null
}

/**
 * Builds the read-only Pact session, diagnostic log, and project terminal inspection handlers
 * bound to a single authorized root turn.
 */
export function createSessionControlReadHandlers(
  deps: SessionControlReadToolsDeps,
  context: SessionControlReadToolsContext,
  assertActive: () => SessionControlToolError | undefined,
): Pick<
  RunSessionControlPort,
  'listSessions' | 'readSession' | 'readPactLogs' | 'listTerminals' | 'readTerminal'
> {
  return {
    listSessions: async (
      rawInput: unknown,
    ): Promise<ListSessionsToolResult | SessionControlToolError> => {
      const denied = assertActive()
      if (denied) return denied
      const parsed = listSessionsToolInputSchema.safeParse(rawInput ?? {})
      if (!parsed.success) {
        return makeToolError(
          'invalid_arguments',
          parsed.error.issues[0]?.message ?? 'Invalid list_sessions arguments.',
        )
      }
      try {
        return deps.sessions.listForSessionControl(parsed.data)
      } catch {
        return makeToolError('internal_error', 'Failed to list Pact sessions.')
      }
    },

    readSession: async (
      rawInput: unknown,
    ): Promise<ReadSessionToolResult | SessionControlToolError> => {
      const denied = assertActive()
      if (denied) return denied
      const parsed = readSessionToolInputSchema.safeParse(rawInput ?? {})
      if (!parsed.success) {
        return makeToolError(
          'invalid_arguments',
          parsed.error.issues[0]?.message ?? 'Invalid read_session arguments.',
        )
      }
      try {
        const same = parsed.data.sessionId === context.sessionId
        if (same && !Number.isSafeInteger(context.sameSessionThroughSequence)) {
          return makeToolError(
            'unauthorized_caller',
            'This Turn has no current-session history grant.',
          )
        }
        const result = deps.sessions.readForSessionControl(
          parsed.data,
          same ? context.sameSessionThroughSequence : undefined,
        )
        if (!result) {
          return makeToolError('not_found', 'Session not found.')
        }
        return result
      } catch {
        return makeToolError('internal_error', 'Failed to read session excerpt.')
      }
    },

    readPactLogs: async (
      rawInput: unknown,
      signal?: AbortSignal,
    ): Promise<ReadPactLogsToolResult | SessionControlToolError> => {
      const denied = assertActive()
      if (denied) return denied
      const parsed = readPactLogsToolInputSchema.safeParse(rawInput ?? {})
      if (!parsed.success) {
        return makeToolError(
          'invalid_arguments',
          parsed.error.issues[0]?.message ?? 'Invalid read_pact_logs arguments.',
        )
      }

      const input = parsed.data
      const includeRunFailures = input.includeRunFailures !== false
      const warnings: string[] = []
      let runFailures: ReadPactLogsToolResult['runFailures'] = []
      let failuresTruncated = false

      const MAX_RUN_FAILURES_BYTES = 12 * 1024
      const ENVELOPE_RESERVE_BYTES = 1024
      let failuresBytes = 2

      if (includeRunFailures) {
        try {
          const failureResult = deps.conversations.listSanitizedRunFailures(
            {
              ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
              ...(input.runId !== undefined ? { runId: input.runId } : {}),
              ...(input.agentId !== undefined ? { agentId: input.agentId } : {}),
              ...(input.since !== undefined ? { since: input.since } : {}),
            },
            SESSION_CONTROL_RUN_FAILURES_MAX_ITEMS,
          )
          failuresTruncated = failureResult.truncated
          const boundedFailures: ReadPactLogsToolResult['runFailures'] = []
          for (const failure of failureResult.failures) {
            const itemBytes =
              Buffer.byteLength(JSON.stringify(failure), 'utf8') +
              (boundedFailures.length > 0 ? 1 : 0)
            if (failuresBytes + itemBytes > MAX_RUN_FAILURES_BYTES) {
              failuresTruncated = true
              break
            }
            boundedFailures.push(failure)
            failuresBytes += itemBytes
          }
          runFailures = boundedFailures
        } catch {
          warnings.push('Sanitized run failure summaries could not be queried.')
        }
      }

      let logDirectoryAvailable = false
      let entries: ReadPactLogsToolResult['entries'] = []
      let entriesTruncated = false

      if (deps.readDiagnosticLogs) {
        const localController = new AbortController()
        deps.activeControllers.add(localController)
        const signals = [
          localController.signal,
          ...(context.runSignal ? [context.runSignal] : []),
          ...(signal ? [signal] : []),
        ]
        const mergedSignal =
          signals.length === 1 ? localController.signal : AbortSignal.any(signals)
        try {
          const entriesByteBudget = Math.max(
            1024,
            SESSION_CONTROL_LOGS_MAX_BYTES - ENVELOPE_RESERVE_BYTES - failuresBytes,
          )
          const logResult = await deps.readDiagnosticLogs(
            {
              ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
              ...(input.runId !== undefined ? { runId: input.runId } : {}),
              ...(input.agentId !== undefined ? { agentId: input.agentId } : {}),
              ...(input.level !== undefined ? { level: input.level } : {}),
              ...(input.operation !== undefined ? { operation: input.operation } : {}),
              ...(input.since !== undefined ? { since: input.since } : {}),
              limit: input.limit ?? SESSION_CONTROL_LOGS_MAX_ROWS,
              maxBytes: entriesByteBudget,
              deadlineAt: Date.now() + DIAGNOSTIC_LOG_READ_TIMEOUT_MS,
            },
            mergedSignal,
          )
          if (logResult.ok) {
            logDirectoryAvailable = true
            entries = logResult.entries
            entriesTruncated = logResult.truncated
            if (logResult.warnings) {
              for (const warning of logResult.warnings) {
                if (warnings.length < 8) warnings.push(warning)
              }
            }
          } else {
            logDirectoryAvailable = logResult.code !== 'UNAVAILABLE'
            warnings.push(logResult.message.slice(0, 240))
          }
        } catch {
          warnings.push('Diagnostic log reader failed unexpectedly.')
        } finally {
          deps.activeControllers.delete(localController)
        }
      } else {
        warnings.push('Diagnostic log reader is not connected in this runtime.')
      }

      const postReadDenied = assertActive()
      if (postReadDenied) return postReadDenied

      const boundedEntries = [...entries]
      const boundedFailures = [...runFailures]
      const boundedWarnings = warnings.slice(0, 8)
      let truncated = entriesTruncated || failuresTruncated

      const buildResult = (): ReadPactLogsToolResult => ({
        ok: true,
        order: 'newest_first',
        logDirectoryAvailable,
        entries: boundedEntries,
        runFailures: boundedFailures,
        truncated,
        ...(boundedWarnings.length > 0 ? { warnings: boundedWarnings } : {}),
      })

      let finalResult = buildResult()
      while (
        Buffer.byteLength(JSON.stringify(finalResult), 'utf8') > SESSION_CONTROL_LOGS_MAX_BYTES
      ) {
        truncated = true
        if (boundedEntries.length > 0) {
          boundedEntries.pop()
        } else if (boundedFailures.length > 0) {
          boundedFailures.pop()
        } else if (boundedWarnings.length > 0) {
          boundedWarnings.pop()
        } else {
          break
        }
        finalResult = buildResult()
      }

      return finalResult
    },

    listTerminals: async (
      rawInput: unknown,
      signal?: AbortSignal,
    ): Promise<ListTerminalsToolResult | SessionControlToolError> => {
      const denied = assertActive()
      if (denied) return denied
      if (signal?.aborted || context.runSignal?.aborted) {
        return makeToolError('unavailable', 'Terminal listing was cancelled.')
      }
      const parsed = listTerminalsToolInputSchema.safeParse(rawInput ?? {})
      if (!parsed.success) {
        return makeToolError(
          'invalid_arguments',
          parsed.error.issues[0]?.message ?? 'Invalid list_terminals arguments.',
        )
      }
      const callerSession = deps.sessions.find(context.sessionId)
      if (!callerSession || callerSession.status === 'archived') {
        return makeToolError('not_found', 'Current session does not exist or is archived.')
      }
      const terminalCoordinator = deps.terminals
      if (!terminalCoordinator?.listProjectTerminalSummaries) {
        return makeToolError('unavailable', 'Terminal inspection is unavailable in this runtime.')
      }
      try {
        const projectSummaries = terminalCoordinator
          .listProjectTerminalSummaries(callerSession.projectId)
          .filter((entry) => entry.projectId === callerSession.projectId)
          .slice(0, MAX_TERMINALS_PER_PROJECT)
        const terminals: SessionControlTerminalSummary[] = projectSummaries.map((entry) => ({
          terminalId: entry.id,
          index: entry.index,
          title: entry.title,
          cwd: entry.cwd,
          worktreeBranch: normalizeNullableBoundedText(entry.worktreeBranch, 255),
          state: entry.state,
          hasActiveChild: entry.hasActiveChild,
          foregroundCommand: normalizeNullableBoundedText(entry.foregroundCommand, 128),
          exitCode: entry.exitCode ?? null,
          exitSignal: normalizeNullableBoundedText(entry.exitSignal, 32),
          cols: entry.cols,
          rows: entry.rows,
        }))
        return {
          ok: true,
          projectId: callerSession.projectId,
          terminals,
          total: terminals.length,
        }
      } catch {
        return makeToolError('internal_error', 'Failed to list project terminals.')
      }
    },

    readTerminal: async (
      rawInput: unknown,
      signal?: AbortSignal,
    ): Promise<ReadTerminalToolResult | SessionControlToolError> => {
      const denied = assertActive()
      if (denied) return denied
      const parsed = readTerminalToolInputSchema.safeParse(rawInput ?? {})
      if (!parsed.success) {
        return makeToolError(
          'invalid_arguments',
          parsed.error.issues[0]?.message ?? 'Invalid read_terminal arguments.',
        )
      }
      const callerSession = deps.sessions.find(context.sessionId)
      if (!callerSession || callerSession.status === 'archived') {
        return makeToolError('not_found', 'Current session does not exist or is archived.')
      }
      const terminalCoordinator = deps.terminals
      if (
        !terminalCoordinator?.findTerminalSummary ||
        !terminalCoordinator.readPlainTailForContext
      ) {
        return makeToolError('unavailable', 'Terminal inspection is unavailable in this runtime.')
      }
      const preSummary = terminalCoordinator.findTerminalSummary(parsed.data.terminalId)
      if (!preSummary || preSummary.projectId !== callerSession.projectId) {
        return makeToolError('not_found', 'Terminal not found in this project.')
      }

      const clampedMaxBytes = Math.min(
        MAX_MCP_TERMINAL_TAIL_BYTES,
        Math.max(256, parsed.data.maxBytes ?? MAX_MCP_TERMINAL_TAIL_BYTES),
      )
      const localController = new AbortController()
      deps.activeControllers.add(localController)
      const timeout = setTimeout(() => localController.abort(), TERMINAL_MCP_READ_TIMEOUT_MS)
      const signals = [
        localController.signal,
        ...(context.runSignal ? [context.runSignal] : []),
        ...(signal ? [signal] : []),
      ]
      const mergedSignal = signals.length === 1 ? localController.signal : AbortSignal.any(signals)

      let tailResult:
        | Awaited<
            ReturnType<NonNullable<ConversationTerminalCoordinator['readPlainTailForContext']>>
          >
        | undefined
      try {
        if (mergedSignal.aborted) {
          return assertActive() ?? makeToolError('unavailable', 'Terminal read was cancelled.')
        }
        const readPromise = terminalCoordinator.readPlainTailForContext(
          parsed.data.terminalId,
          clampedMaxBytes,
        )
        // Suppress unhandled rejection if abort wins the race.
        void readPromise.catch(() => undefined)
        let onAbort: (() => void) | undefined
        const abortPromise = new Promise<undefined>((resolve) => {
          onAbort = () => resolve(undefined)
          mergedSignal.addEventListener('abort', onAbort, { once: true })
        })
        try {
          tailResult = await Promise.race([readPromise, abortPromise])
        } finally {
          if (onAbort) mergedSignal.removeEventListener('abort', onAbort)
        }
      } catch {
        return makeToolError('internal_error', 'Failed to read terminal output.')
      } finally {
        clearTimeout(timeout)
        deps.activeControllers.delete(localController)
      }

      const postDenied = assertActive()
      if (postDenied) return postDenied
      if (mergedSignal.aborted || !tailResult) {
        return makeToolError('unavailable', 'Terminal read timed out or was cancelled.')
      }
      const postCallerSession = deps.sessions.find(context.sessionId)
      if (
        !postCallerSession ||
        postCallerSession.status === 'archived' ||
        postCallerSession.projectId !== callerSession.projectId
      ) {
        return makeToolError('not_found', 'Current session does not exist or is archived.')
      }
      const postSummary = terminalCoordinator.findTerminalSummary(parsed.data.terminalId)
      if (!postSummary || postSummary.projectId !== callerSession.projectId) {
        return makeToolError('not_found', 'Terminal not found in this project.')
      }
      if (!tailResult.ok) {
        return makeToolError(
          tailResult.error.code === 'INTERNAL' ? 'internal_error' : 'unavailable',
          tailResult.error.message,
        )
      }

      const cleaned = stripTerminalAnsiAndControl(tailResult.value.text)
      const sliced = sliceTerminalTailUtf8(cleaned, clampedMaxBytes)
      const bytes = Buffer.byteLength(sliced.text, 'utf8')
      return {
        ok: true,
        untrustedTerminalOutput: true,
        untrustedDataNotice: SESSION_CONTROL_UNTRUSTED_TERMINAL_NOTICE,
        terminalId: postSummary.id,
        projectId: postSummary.projectId,
        title: postSummary.title,
        cwd: postSummary.cwd,
        worktreeBranch: normalizeNullableBoundedText(postSummary.worktreeBranch, 255),
        state: postSummary.state,
        hasActiveChild: postSummary.hasActiveChild,
        foregroundCommand: normalizeNullableBoundedText(postSummary.foregroundCommand, 128),
        exitCode: tailResult.value.exitCode ?? postSummary.exitCode ?? null,
        truncated: tailResult.value.truncated || sliced.clamped,
        bytes,
        text: sliced.text,
      }
    },
  }
}
