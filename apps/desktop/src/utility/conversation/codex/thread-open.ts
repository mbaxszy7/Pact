import {
  isCodexArchivedSessionRejection,
  NativeThreadArchivedError,
} from '../agent-execution-error'
import { CodexAppServerConnection } from '../codex-app-server-connection'
import {
  classifyCodexStartupRejection,
  CODEX_THREAD_RPC_TIMEOUT_MS,
  extractCodexRpcErrorMessage,
  isCodexClosingThreadError,
  isCodexMissingThreadRpcError,
} from './types'

const CODEX_CLOSING_RESUME_BACKOFF_MS = [150, 350, 700] as const

function extractClosedThreadId(message: object): string | undefined {
  if (Reflect.get(message, 'method') !== 'thread/closed') return undefined
  const params = Reflect.get(message, 'params')
  if (!params || typeof params !== 'object') return undefined
  const direct = Reflect.get(params, 'threadId')
  if (typeof direct === 'string' && direct) return direct
  const thread = Reflect.get(params, 'thread')
  const nested = thread && typeof thread === 'object' ? Reflect.get(thread, 'id') : undefined
  return typeof nested === 'string' && nested ? nested : undefined
}

/**
 * Event-driven wait for a Codex `thread/closed` notification on `connection` (modeled on Orca
 * `CodexThreadClosings`), bounded by `timeoutMs` and `signal` so older app-servers that do not
 * emit `thread/closed` still fall back cleanly without stalling.
 */
export async function waitForCodexThreadClosed(
  connection: CodexAppServerConnection,
  threadId: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) throw signal.reason
  await new Promise<void>((resolve, reject) => {
    let settled = false
    const unsubscribe = connection.subscribeBackground((message) => {
      if (extractClosedThreadId(message) === threadId) {
        finish(resolve)
        return true
      }
      return false
    })
    const finish = (cb: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      unsubscribe()
      cb()
    }
    const onAbort = (): void => {
      finish(() => reject(signal.reason))
    }
    const timer = setTimeout(() => {
      finish(resolve)
    }, timeoutMs)
    timer.unref?.()
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function isAlreadyUnarchivedError(rpcError: unknown): boolean {
  const message = extractCodexRpcErrorMessage(rpcError) ?? ''
  return /\bno archived rollout found for thread id\b/iu.test(message)
}

function isValidUnarchiveResponse(response: object, expectedThreadId: string): boolean {
  if (Reflect.get(response, 'error')) return false
  const result = Reflect.get(response, 'result')
  if (!result || typeof result !== 'object' || Array.isArray(result)) return false
  if (!Object.hasOwn(result, 'thread')) return true
  const thread = Reflect.get(result, 'thread')
  return Boolean(
    thread &&
    typeof thread === 'object' &&
    !Array.isArray(thread) &&
    Reflect.get(thread, 'id') === expectedThreadId,
  )
}

export interface OpenCodexThreadParams {
  readonly connection: CodexAppServerConnection
  readonly nativeSessionId: string | undefined
  readonly signal: AbortSignal
  readonly sendStartupAttempt: (classifyRejection: (rpcError: unknown) => Error) => Promise<object>
  readonly onUnarchiveLateReply: () => void
  readonly onExplicitRejection: () => void
  readonly onUnarchiveDispatched?: (physicalCompletion: Promise<unknown>) => void
}

/**
 * Single 4-way Codex thread-open coordinator modeled on Orca `openCodexThread`:
 * - `is closing`: awaits `thread/closed` (bounded backoff, max 3 retries) then retries resume.
 * - `is archived`: records `evidence.archived = true`, issues a single `thread/unarchive`
 *   (tolerating concurrent unarchive races), and retries resume once.
 * - `no rollout` after `evidence.archived`: preserves original binding instead of claiming missing
 *   (across both direct replies and late replies after foreground cancellation).
 * - `already has an active writer` / missing / protocol error: classifies explicitly via `classifyCodexStartupRejection`.
 */
export async function openCodexThread(params: OpenCodexThreadParams): Promise<object> {
  const { connection, nativeSessionId, signal } = params
  const evidence = { archived: false }
  const classifyRejection = (rpcError: unknown): Error => {
    if (
      nativeSessionId &&
      evidence.archived &&
      isCodexMissingThreadRpcError(rpcError, nativeSessionId)
    ) {
      return new NativeThreadArchivedError(
        `Codex could not reopen archived thread ${nativeSessionId}; original binding preserved.`,
      )
    }
    return classifyCodexStartupRejection(rpcError, nativeSessionId)
  }
  let closingRetries = 0
  let attemptedUnarchive = false

  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- Bounded recovery retries (<=3 closing waits + <=1 unarchive) before any turn/start.
    const message = await params.sendStartupAttempt(classifyRejection)
    const rpcError = Reflect.get(message, 'error')
    if (!rpcError) return message

    if (
      nativeSessionId &&
      !signal.aborted &&
      closingRetries < CODEX_CLOSING_RESUME_BACKOFF_MS.length &&
      isCodexClosingThreadError(rpcError, nativeSessionId)
    ) {
      const waitMs = CODEX_CLOSING_RESUME_BACKOFF_MS[closingRetries]!
      closingRetries += 1
      // oxlint-disable-next-line no-await-in-loop -- Event-driven wait for thread/closed with bounded fallback.
      await waitForCodexThreadClosed(connection, nativeSessionId, waitMs, signal)
      continue
    }

    if (
      nativeSessionId &&
      !signal.aborted &&
      !attemptedUnarchive &&
      isCodexArchivedSessionRejection(rpcError, nativeSessionId)
    ) {
      attemptedUnarchive = true
      evidence.archived = true
      const unarchiveOp = connection.requestOwned(
        'thread/unarchive',
        { threadId: nativeSessionId },
        {
          timeoutMs: CODEX_THREAD_RPC_TIMEOUT_MS,
          signal,
          onLateReply: params.onUnarchiveLateReply,
        },
      )
      if (unarchiveOp.requestId !== null) {
        params.onUnarchiveDispatched?.(unarchiveOp.physicalCompletion)
      }
      let unarchived = false
      try {
        // oxlint-disable-next-line no-await-in-loop -- Single protocol-verified thread/unarchive before retrying thread/resume.
        const response = await unarchiveOp.result
        // oxlint-disable-next-line no-await-in-loop -- Wait for physical completion of the unarchive RPC.
        await unarchiveOp.physicalCompletion.catch(() => undefined)
        if (signal.aborted) throw signal.reason ?? new Error('Cancelled.')
        const unarchiveError = Reflect.get(response, 'error')
        unarchived =
          isValidUnarchiveResponse(response, nativeSessionId) ||
          (Boolean(unarchiveError) && isAlreadyUnarchivedError(unarchiveError))
      } catch (error) {
        params.onExplicitRejection()
        if (signal.aborted || unarchiveOp.requestId !== null) throw error
      }
      if (signal.aborted) {
        params.onExplicitRejection()
        throw signal.reason ?? new Error('Cancelled.')
      }
      if (unarchived) continue
    }

    params.onExplicitRejection()
    throw classifyRejection(rpcError)
  }
}
