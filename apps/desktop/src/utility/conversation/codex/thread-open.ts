import {
  isCodexArchivedSessionRejection,
  NativeThreadArchivedError,
  NativeThreadOccupiedError,
} from '../agent-execution-error'
import { CodexAppServerConnection } from '../codex-app-server-connection'
import {
  classifyCodexStartupRejection,
  CODEX_THREAD_RPC_TIMEOUT_MS,
  extractCodexRpcErrorMessage,
  isCodexClosingThreadError,
  isCodexMissingThreadRpcError,
  isCodexOccupiedThreadError,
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
 * Retry as soon as Codex reports `thread/closed` for this thread. The timeout
 * lets older servers that omit the notification fall back to timed retries.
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

/**
 * Unsubscribes `threadId` on `connection` and waits for positive unload proof
 * (`result.status === 'notLoaded'`, matching `thread/closed`, confirmed `thread/read` `notLoaded`,
 * or physical connection release) within `timeoutMs`. Never treats an unconfirmed unsubscribe as
 * released.
 */
export async function unsubscribeAndConfirmCodexThreadUnload(
  connection: CodexAppServerConnection,
  threadId: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  if (connection.isPhysicallyReleased) return true
  if (!connection.isOpen || signal?.aborted) return false
  const deadlineAt = Date.now() + timeoutMs
  let observedClosed = false
  let resolveClosed: (() => void) | undefined
  const closedPromise = new Promise<void>((resolve) => {
    resolveClosed = resolve
  })
  const unsubscribeBg = connection.subscribeBackground((message) => {
    if (extractClosedThreadId(message) === threadId) {
      observedClosed = true
      resolveClosed?.()
      return true
    }
    return false
  })
  try {
    const rpcBudget = Math.max(100, deadlineAt - Date.now())
    const response = await connection.request(
      'thread/unsubscribe',
      { threadId },
      { timeoutMs: rpcBudget, ...(signal ? { signal } : {}) },
    )
    if (Reflect.get(response, 'error')) {
      return connection.isPhysicallyReleased
    }
    const result = Reflect.get(response, 'result')
    const resultStatus =
      result && typeof result === 'object' ? Reflect.get(result, 'status') : undefined
    if (resultStatus === 'notLoaded' || observedClosed || connection.isPhysicallyReleased) {
      return true
    }
    const waitClosedFor = async (maxMs: number): Promise<void> => {
      const budget = Math.min(maxMs, deadlineAt - Date.now())
      if (budget <= 20 || observedClosed || connection.isPhysicallyReleased || signal?.aborted) {
        return
      }
      await new Promise<void>((resolve) => {
        let done = false
        const finish = (): void => {
          if (done) return
          done = true
          clearTimeout(timer)
          signal?.removeEventListener('abort', finish)
          resolve()
        }
        const timer = setTimeout(finish, budget)
        timer.unref?.()
        signal?.addEventListener('abort', finish, { once: true })
        void closedPromise.then(finish)
      })
    }

    await waitClosedFor(400)
    if (observedClosed || connection.isPhysicallyReleased) return true
    const probeBudget = deadlineAt - Date.now()
    if (probeBudget >= 100 && !signal?.aborted && connection.isOpen) {
      try {
        const readResp = await connection.request(
          'thread/read',
          { threadId, includeTurns: false },
          { timeoutMs: Math.min(probeBudget, 400), ...(signal ? { signal } : {}) },
        )
        if (!Reflect.get(readResp, 'error')) {
          const readResult = Reflect.get(readResp, 'result')
          const readThread =
            readResult && typeof readResult === 'object'
              ? Reflect.get(readResult, 'thread')
              : undefined
          const statusObj =
            readThread && typeof readThread === 'object'
              ? Reflect.get(readThread, 'status')
              : undefined
          const statusType =
            statusObj && typeof statusObj === 'object' ? Reflect.get(statusObj, 'type') : undefined
          if (statusType === 'notLoaded' || observedClosed || connection.isPhysicallyReleased) {
            return true
          }
        }
      } catch {
        /* Probe timeout/error is inconclusive; preserve observedClosed and continue waiting. */
      }
    }
    if (observedClosed || connection.isPhysicallyReleased) return true
    // Use the remaining deadline budget to catch delayed `thread/closed` notifications.
    await waitClosedFor(deadlineAt - Date.now())
    return observedClosed || connection.isPhysicallyReleased
  } catch {
    return observedClosed || connection.isPhysicallyReleased
  } finally {
    unsubscribeBg()
  }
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

export type OccupiedAutoForkOutcome =
  | {
      readonly status: 'forked'
      readonly response: object
      readonly forkedThreadId: string
      readonly newBindingGeneration: number
    }
  | { readonly status: 'remote_active' }
  | { readonly status: 'unavailable' }

export interface OpenCodexThreadResult {
  readonly message: object
  readonly autoForkedThreadId?: string | undefined
  readonly newBindingGeneration?: number | undefined
}

export interface OpenCodexThreadParams {
  readonly connection: CodexAppServerConnection
  readonly nativeSessionId: string | undefined
  readonly signal: AbortSignal
  readonly sendStartupAttempt: (classifyRejection: (rpcError: unknown) => Error) => Promise<object>
  readonly onUnarchiveLateReply: () => void
  readonly onExplicitRejection: () => void
  readonly onUnarchiveDispatched?: ((physicalCompletion: Promise<unknown>) => void) | undefined
  readonly waitForLocalWriterRelease?:
    | ((threadId: string, signal: AbortSignal) => Promise<boolean>)
    | undefined
  readonly tryAutoForkOccupied?:
    | ((threadId: string, signal: AbortSignal) => Promise<OccupiedAutoForkOutcome>)
    | undefined
}

/**
 * Open a Codex thread while preserving evidence from earlier resume attempts.
 * - `is closing`: awaits `thread/closed` (bounded backoff, max 3 retries) then retries resume.
 * - `is archived`: records `evidence.archived = true`, issues a single `thread/unarchive`
 *   (tolerating concurrent unarchive races), and retries resume once.
 * - `already has an active writer`:
 *   - Tier 1 (max 1): waits for local Pact writer release / idle holder unsubscribe and retries resume.
 *   - Tier 2 (max 1): read-only probe + silent lossless `thread/fork` when external client is idle.
 *   - Tier 3: surfaces `NativeThreadOccupiedError({ remoteActive: true })` when external is active.
 */
export async function openCodexThread(
  params: OpenCodexThreadParams,
): Promise<OpenCodexThreadResult> {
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
  let attemptedLocalRelease = false
  let attemptedAutoFork = false

  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- Bounded recovery retries (<=3 closing, <=1 unarchive, <=1 local release, <=1 auto-fork) before turn/start.
    const message = await params.sendStartupAttempt(classifyRejection)
    const rpcError = Reflect.get(message, 'error')
    if (!rpcError) return { message }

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

    if (
      nativeSessionId &&
      !signal.aborted &&
      isCodexOccupiedThreadError(rpcError, nativeSessionId)
    ) {
      if (!attemptedLocalRelease && params.waitForLocalWriterRelease) {
        attemptedLocalRelease = true
        // oxlint-disable-next-line no-await-in-loop -- Single bounded wait for local Pact release before external probing.
        const releasedLocally = await params.waitForLocalWriterRelease(nativeSessionId, signal)
        if (releasedLocally && !signal.aborted) {
          continue
        }
      }
      if (!attemptedAutoFork && params.tryAutoForkOccupied && !signal.aborted) {
        attemptedAutoFork = true
        // oxlint-disable-next-line no-await-in-loop -- Single bounded read-only probe + idle auto-fork before turn/start.
        const outcome = await params.tryAutoForkOccupied(nativeSessionId, signal)
        if (outcome.status === 'forked') {
          return {
            message: outcome.response,
            autoForkedThreadId: outcome.forkedThreadId,
            newBindingGeneration: outcome.newBindingGeneration,
          }
        }
        if (outcome.status === 'remote_active') {
          params.onExplicitRejection()
          throw new NativeThreadOccupiedError({ remoteActive: true })
        }
      }
    }

    params.onExplicitRejection()
    throw classifyRejection(rpcError)
  }
}
