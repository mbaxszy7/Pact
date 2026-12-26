import type { RunFailureKind } from '@pact/contracts'

import { isRequestedStop, readRunStopAbortReason } from '@pact/agent-runtime'

export class AgentExecutionError extends Error {
  constructor(
    readonly kind: RunFailureKind,
    message: string,
    readonly retryable: boolean,
    readonly reconciliationCause?: RunFailureKind,
  ) {
    super(message)
    this.name = 'AgentExecutionError'
  }
}

/** The live workflow admission fence withheld the root input before native I/O. */
export class NativeInputWithheldError extends AgentExecutionError {
  constructor(message = 'Collaboration paused before this message was sent. Resume when ready.') {
    super('user_stopped', message, false)
    this.name = 'NativeInputWithheldError'
  }
}

/** The binding was resumed, but its next-task permissions were not confirmed; no model input was sent. */
export class PermissionModeRejectedError extends AgentExecutionError {
  constructor(message: string) {
    super('runtime_incompatible', message, false)
  }
}

/** Native resume was explicitly refused by an existing writer; no User Turn was submitted. */
export class NativeThreadOccupiedError extends AgentExecutionError {
  readonly remoteActive: boolean

  constructor(options?: { readonly remoteActive?: boolean | undefined }) {
    super(
      'native_session_occupied',
      options?.remoteActive
        ? 'Another Codex window is actively running this thread. Your message was not sent. Fork to continue in Pact without affecting the other window.'
        : 'Another Codex client holds the writer lock on this thread. Your message was not sent. Fork to continue in Pact without affecting the other client.',
      false,
    )
    this.remoteActive = options?.remoteActive === true
  }
}

/** Native resume refused an archived binding before any User Turn was submitted. */
export class NativeThreadArchivedError extends AgentExecutionError {
  constructor(message: string) {
    super('context_resume_failed', message, false)
  }
}

/** Also recognizes the bounded, durable resume rejection saved by older and current builds. */
export function isCodexArchivedSessionRejection(error: unknown, nativeSessionId: string): boolean {
  const matchesArchivedMessage = (message: string): boolean =>
    ['session', 'thread'].some((subject) => {
      const statement = `${subject} ${nativeSessionId} is archived`
      // Native errors can append recovery instructions after this exact statement.
      return (
        message === statement || message === `${statement}.` || message.startsWith(`${statement}. `)
      )
    })

  let payload = error
  if (typeof payload === 'string') {
    const prefix = 'Codex thread/resume rejected: '
    if (!payload.startsWith(prefix) || payload.length > 1024) return false
    const rest = payload.slice(prefix.length)
    try {
      payload = JSON.parse(rest)
    } catch {
      return matchesArchivedMessage(rest)
    }
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false
  const message = Reflect.get(payload, 'message')
  if (typeof message !== 'string') return false
  return matchesArchivedMessage(message)
}

/** This attempt created no native actor and dispatched no startup/model request. */
export class NativeCapacityError extends AgentExecutionError {
  constructor(message: string) {
    super('runtime_incompatible', message, false)
  }
}

/** Claude live-session admission/handoff could not acquire the executor before any Turn input was sent. */
export class ClaudeHandoffUnavailableError extends AgentExecutionError {
  constructor(message: string) {
    super('transient_transport', message, false)
    this.name = 'ClaudeHandoffUnavailableError'
  }
}

export function classifyAgentError(error: unknown): AgentExecutionError {
  if (error instanceof AgentExecutionError) return error
  const message = error instanceof Error ? error.message : 'The agent process failed.'
  const normalized = message.toLowerCase()
  if (
    /context(?:\s|-)?(?:window|length|limit)|too many tokens|(?:prompt|input) is too long/u.test(
      normalized,
    )
  ) {
    return new AgentExecutionError('context_limit', message, false)
  }
  if (/unauthor|auth|login|credential/u.test(normalized)) {
    return new AgentExecutionError('authentication_required', message, false)
  }
  if (/quota|rate.?limit|usage.?limit|credits?/u.test(normalized)) {
    return new AgentExecutionError('quota_or_rate_limit', message, false)
  }
  if (/permission|approval/u.test(normalized)) {
    return new AgentExecutionError('permission_blocked', message, false)
  }
  if (/connect|network|socket|stream|timeout|temporar|overload/u.test(normalized)) {
    return new AgentExecutionError('transient_transport', message, true)
  }
  return new AgentExecutionError('agent_process_crash', message, true)
}

/** Shared predicate identifying cancellation errors caused by a user or Lead Stop. */
export function isRequestedStopCancellationError(
  error: unknown,
  signal: AbortSignal,
  stopRequested?: boolean,
): boolean {
  if (!signal.aborted) return false
  if (
    stopRequested !== undefined ? !stopRequested : !isRequestedStop(readRunStopAbortReason(signal))
  ) {
    return false
  }
  if (
    error instanceof PermissionModeRejectedError ||
    error instanceof NativeCapacityError ||
    error instanceof NativeThreadOccupiedError ||
    error instanceof NativeThreadArchivedError ||
    error instanceof NativeInputWithheldError
  ) {
    return false
  }
  if (error === signal.reason) return true
  if (error instanceof AgentExecutionError) {
    if (error.kind === 'user_stopped' || error.kind === 'lead_cancelled') return true
    if (
      error.kind === 'agent_process_crash' &&
      (error.message === 'Codex was interrupted.' ||
        error.message === 'Claude Code was interrupted.' ||
        error.message === 'Antigravity was interrupted.')
    ) {
      return true
    }
    if (Reflect.get(error, 'cancelled') === true) return true
  }
  return error instanceof Error && error.name === 'AbortError'
}
