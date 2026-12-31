import type { ChildProcessWithoutNullStreams } from 'node:child_process'

import { createHash } from 'node:crypto'
import { realpathSync, statSync } from 'node:fs'

import { AgentExecutionError } from '../agent-execution-error'
import {
  CODEX_FEATURE_PROBE_BYTES,
  CODEX_FEATURE_PROBE_CACHE_MAX_ENTRIES,
  CODEX_FEATURE_PROBE_CACHE_TTL_MS,
  CODEX_FEATURE_PROBE_EXIT_MS,
  CODEX_FEATURE_PROBE_RETRY_DELAY_MS,
  CODEX_FEATURE_PROBE_TIMEOUT_MS,
  codexCapabilityError,
  codexCapabilityTimeoutError,
  type CodexFeatureInventory,
  parseCodexFeatures,
} from './types'

interface CachedCodexFeatureProbe {
  readonly inventory: CodexFeatureInventory
  readonly expiresAt: number
}

interface ProbeWaiter {
  readonly resolve: (args: CodexFeatureInventory) => void
  readonly reject: (error: unknown) => void
  readonly cleanup: () => void
}

const codexFeatureProbeCache = new Map<string, CachedCodexFeatureProbe>()
export const codexFeatureProbeOwners = new Map<string, CodexFeatureProbeOwner>()

export function resetCodexFeatureProbeCacheForTests(): void {
  codexFeatureProbeCache.clear()
  codexFeatureProbeOwners.clear()
}

export function codexFeatureProbeCacheKey(
  executablePath: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): string | undefined {
  try {
    let resolved = executablePath
    try {
      resolved = realpathSync(executablePath)
    } catch {
      /* Fall back to executablePath when symlink resolution is unavailable. */
    }
    const info = statSync(resolved, { bigint: true })
    if (!info.isFile()) return undefined
    const canonicalEnv = Object.entries(env)
      .filter((entry): entry is [string, string] => entry[1] !== undefined)
      .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    // Never retain raw env values; bind the cache key to executable stat identity, cwd, and canonical env digest.
    return createHash('sha256')
      .update(
        JSON.stringify({
          executablePath,
          resolved,
          dev: info.dev.toString(),
          ino: info.ino.toString(),
          size: info.size.toString(),
          mtimeNs: info.mtimeNs.toString(),
          cwd,
          env: canonicalEnv,
        }),
      )
      .digest('hex')
  } catch {
    return undefined
  }
}

export function readCachedCodexFeatureProbe(key: string): CodexFeatureInventory | undefined {
  const entry = codexFeatureProbeCache.get(key)
  if (!entry) return undefined
  if (entry.expiresAt <= Date.now()) {
    codexFeatureProbeCache.delete(key)
    return undefined
  }
  codexFeatureProbeCache.delete(key)
  codexFeatureProbeCache.set(key, entry)
  return entry.inventory
}

function writeCachedCodexFeatureProbe(key: string, args: CodexFeatureInventory): void {
  const now = Date.now()
  for (const [existingKey, existing] of codexFeatureProbeCache) {
    if (existing.expiresAt <= now) codexFeatureProbeCache.delete(existingKey)
  }
  codexFeatureProbeCache.delete(key)
  while (codexFeatureProbeCache.size >= CODEX_FEATURE_PROBE_CACHE_MAX_ENTRIES) {
    const oldest = codexFeatureProbeCache.keys().next().value
    if (oldest === undefined) break
    codexFeatureProbeCache.delete(oldest)
  }
  codexFeatureProbeCache.set(key, {
    inventory: args,
    expiresAt: now + CODEX_FEATURE_PROBE_CACHE_TTL_MS,
  })
}

function spawnCodexFeatureProbeAttempt(
  launch: (args: string[]) => ChildProcessWithoutNullStreams,
): {
  readonly task: Promise<CodexFeatureInventory>
  readonly stop: () => void
  readonly isUnconfirmedExit: () => boolean
  readonly processClosed: Promise<void>
} {
  let child: ChildProcessWithoutNullStreams
  try {
    child = launch(['features', 'list'])
    if (!child?.stdout || !child?.stderr || !child?.stdin) {
      throw new Error('Missing capability probe process streams.')
    }
  } catch {
    return {
      task: Promise.reject(
        codexCapabilityError('Codex native interruption capabilities could not be verified.'),
      ),
      stop: () => undefined,
      isUnconfirmedExit: () => false,
      processClosed: Promise.resolve(),
    }
  }
  let stop!: () => void
  let unconfirmedExit = false
  let markProcessClosed!: () => void
  const processClosed = new Promise<void>((resolve) => {
    markProcessClosed = resolve
  })
  const task = new Promise<CodexFeatureInventory>((resolve, reject) => {
    const decoder = new TextDecoder('utf-8', { fatal: true })
    let stdout = '',
      bytes = 0,
      failure: AgentExecutionError | undefined,
      finished = false
    let exitDeadline: ReturnType<typeof setTimeout> | undefined
    const fail = (error: AgentExecutionError): void => {
      if (failure || finished) return
      failure = error
      stdout = ''
      clearTimeout(deadline)
      try {
        // Only this zero-input capability process is terminated, never an executor.
        child.kill('SIGKILL')
      } catch {
        /* The close event remains the only process-release witness. */
      }
      exitDeadline = setTimeout(() => {
        finished = true
        unconfirmedExit = true
        child.stdout.off('data', captureOutput)
        child.stderr.off('data', captureError)
        child.stdout.destroy()
        child.stderr.destroy()
        child.stdin.destroy()
        reject(codexCapabilityError('The Codex capability probe did not confirm process exit.'))
        // Retain this owner until its actual close; do not admit another probe for the same key.
      }, CODEX_FEATURE_PROBE_EXIT_MS)
    }
    stop = () => fail(codexCapabilityError('Codex capability discovery was cancelled.'))
    const capture = (chunk: Buffer, output: boolean): void => {
      if (failure || finished) return
      bytes += chunk.length
      if (bytes > CODEX_FEATURE_PROBE_BYTES) {
        fail(codexCapabilityError('Codex capability discovery exceeded its output limit.'))
        return
      }
      if (output) {
        try {
          stdout += decoder.decode(chunk, { stream: true })
        } catch {
          fail(codexCapabilityError('Codex returned an invalid capability inventory.'))
        }
      }
    }
    const captureOutput = (chunk: Buffer): void => capture(chunk, true)
    const captureError = (chunk: Buffer): void => capture(chunk, false)
    const processError = (): void =>
      fail(codexCapabilityError('Codex native interruption capabilities could not be verified.'))
    const inputError = (): void => {
      child.stdin.destroy()
    }
    const closed = (code: number | null, signal: NodeJS.Signals | null): void => {
      clearTimeout(deadline)
      clearTimeout(exitDeadline)
      child.stdout.off('data', captureOutput)
      child.stderr.off('data', captureError)
      child.off('error', processError)
      child.stdin.off('error', inputError)
      markProcessClosed()
      if (finished) return
      finished = true
      if (failure) reject(failure)
      else if (code !== 0 || signal)
        reject(
          codexCapabilityError('Codex native interruption capabilities could not be verified.'),
        )
      else {
        try {
          resolve(parseCodexFeatures(stdout + decoder.decode()))
        } catch {
          reject(
            codexCapabilityError(
              'Codex returned an unsupported native interruption capability inventory.',
            ),
          )
        }
      }
      stdout = ''
    }
    child.stdout.on('data', captureOutput)
    child.stderr.on('data', captureError)
    child.once('error', processError)
    child.stdin.once('error', inputError)
    child.once('close', closed)
    const deadline = setTimeout(
      () => fail(codexCapabilityTimeoutError('Codex capability discovery exceeded its deadline.')),
      CODEX_FEATURE_PROBE_TIMEOUT_MS,
    )
    child.stdin.end()
  })
  return {
    task,
    stop: () => stop(),
    isUnconfirmedExit: () => unconfirmedExit,
    processClosed,
  }
}

export function awaitAbortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) {
    return Promise.reject(
      new AgentExecutionError('user_stopped', 'Codex capability discovery was cancelled.', false),
    )
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const cleanup = (): void => {
      signal.removeEventListener('abort', onAbort)
    }
    const onAbort = (): void => {
      if (settled) return
      settled = true
      cleanup()
      reject(
        new AgentExecutionError('user_stopped', 'Codex capability discovery was cancelled.', false),
      )
    }
    signal.addEventListener('abort', onAbort, { once: true })
    void promise.then(
      (value) => {
        if (settled) return undefined
        settled = true
        cleanup()
        resolve(value)
        return undefined
      },
      (error) => {
        if (settled) return undefined
        settled = true
        cleanup()
        reject(error)
        return undefined
      },
    )
  })
}

/**
 * Single physical owner for one Codex capability probe identity:
 * - Coordinates bounded 1x retry on confirmed-exit transient timeout,
 * - Shares one in-flight probe across concurrent adapters without leaking across keys,
 * - Retains the key in `codexFeatureProbeOwners` until physical `close` is confirmed while
 *   resolving `closingOutcome` boundedly (`confirmed` vs `unconfirmed`) for any concurrent waiters.
 */
export class CodexFeatureProbeOwner {
  state: 'running' | 'closing' | 'settled' = 'running'
  unconfirmedExit = false
  private readonly waiters = new Set<ProbeWaiter>()
  private readonly physicalReleasedDeferred = Promise.withResolvers<void>()
  readonly physicalReleased = this.physicalReleasedDeferred.promise
  private readonly closingOutcomeDeferred = Promise.withResolvers<'confirmed' | 'unconfirmed'>()
  readonly closingOutcome = this.closingOutcomeDeferred.promise
  private activeAttempt: ReturnType<typeof spawnCodexFeatureProbeAttempt> | undefined
  private cancelRetryTimer: (() => void) | undefined
  private lastCancelError: AgentExecutionError | undefined

  constructor(
    private readonly launch: (args: string[]) => ChildProcessWithoutNullStreams,
    readonly key?: string,
  ) {}

  start(): void {
    void this.run()
  }

  subscribe(
    signal?: AbortSignal,
    onSettled?: (detachedEarly: boolean) => void,
  ): {
    readonly task: Promise<CodexFeatureInventory>
    readonly stop: () => void
  } {
    let settled = false
    let resolveWaiter!: (args: CodexFeatureInventory) => void
    let rejectWaiter!: (error: unknown) => void
    const task = new Promise<CodexFeatureInventory>((resolve, reject) => {
      resolveWaiter = resolve
      rejectWaiter = reject
    })
    const onAbort = (): void => {
      detach(
        new AgentExecutionError('user_stopped', 'Codex capability discovery was cancelled.', false),
      )
    }
    const settle = (
      outcome:
        | { readonly ok: true; readonly args: CodexFeatureInventory }
        | { readonly ok: false; readonly error: unknown },
      detachedEarly: boolean,
    ): void => {
      if (settled) return
      settled = true
      waiter.cleanup()
      onSettled?.(detachedEarly)
      if (outcome.ok) resolveWaiter(outcome.args)
      else rejectWaiter(outcome.error)
    }
    const waiter: ProbeWaiter = {
      resolve: (args) => settle({ ok: true, args }, false),
      reject: (error) => settle({ ok: false, error }, false),
      cleanup: () => {
        signal?.removeEventListener('abort', onAbort)
        this.waiters.delete(waiter)
      },
    }
    const detach = (cancelError: AgentExecutionError): void => {
      if (settled) return
      if (this.waiters.size > 1) {
        settle({ ok: false, error: cancelError }, true)
        return
      }
      // Last waiter: stop the underlying probe and keep waiting for confirmed physical exit
      // (or unconfirmed-exit timeout) so `dispose()` and the process-wide key barrier stay exact.
      if (this.state === 'running') {
        this.state = 'closing'
        this.lastCancelError = cancelError
        this.cancelRetryTimer?.()
        this.cancelRetryTimer = undefined
        this.activeAttempt?.stop()
      }
    }
    this.waiters.add(waiter)
    if (signal) {
      if (signal.aborted) {
        onAbort()
      } else {
        signal.addEventListener('abort', onAbort, { once: true })
      }
    }
    return {
      task,
      stop: () => detach(codexCapabilityError('Codex capability discovery was cancelled.')),
    }
  }

  private releasePhysicalOwner(): void {
    this.state = 'settled'
    this.unconfirmedExit = false
    if (this.key && codexFeatureProbeOwners.get(this.key) === this) {
      codexFeatureProbeOwners.delete(this.key)
    }
    this.closingOutcomeDeferred.resolve('confirmed')
    this.physicalReleasedDeferred.resolve()
  }

  private commitSuccess(args: CodexFeatureInventory): void {
    if (this.key && codexFeatureProbeOwners.get(this.key) === this) {
      writeCachedCodexFeatureProbe(this.key, args)
    }
    this.releasePhysicalOwner()
    this.resolveAllWaiters(args)
  }

  private resolveAllWaiters(args: CodexFeatureInventory): void {
    for (const waiter of Array.from(this.waiters)) waiter.resolve(args)
  }

  private rejectAllWaiters(error: unknown): void {
    for (const waiter of Array.from(this.waiters)) waiter.reject(error)
  }

  private async run(): Promise<void> {
    let lastError: unknown
    try {
      if (this.state !== 'running') {
        throw codexCapabilityError('Codex capability discovery was cancelled.')
      }
      const firstAttempt = spawnCodexFeatureProbeAttempt(this.launch)
      this.activeAttempt = firstAttempt
      try {
        const args = await firstAttempt.task
        if (this.state === 'running') {
          this.commitSuccess(args)
          return
        }
        throw codexCapabilityError('Codex capability discovery was cancelled.')
      } catch (error) {
        const canRetry =
          this.state === 'running' &&
          !firstAttempt.isUnconfirmedExit() &&
          error instanceof AgentExecutionError &&
          error.kind === 'transient_transport' &&
          error.retryable
        if (!canRetry) throw error
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            this.cancelRetryTimer = undefined
            resolve()
          }, CODEX_FEATURE_PROBE_RETRY_DELAY_MS)
          this.cancelRetryTimer = () => {
            clearTimeout(timer)
            reject(codexCapabilityError('Codex capability discovery was cancelled.'))
          }
        })
        if (this.state !== 'running') {
          throw codexCapabilityError('Codex capability discovery was cancelled.')
        }
        const secondAttempt = spawnCodexFeatureProbeAttempt(this.launch)
        this.activeAttempt = secondAttempt
        const args = await secondAttempt.task
        if (this.state === 'running') {
          this.commitSuccess(args)
          return
        }
        throw codexCapabilityError('Codex capability discovery was cancelled.')
      }
    } catch (error) {
      lastError = error
    }
    const attempt = this.activeAttempt
    if (attempt?.isUnconfirmedExit()) {
      this.state = 'closing'
      this.unconfirmedExit = true
      this.closingOutcomeDeferred.resolve('unconfirmed')
      void attempt.processClosed.finally(() => this.releasePhysicalOwner())
      this.rejectAllWaiters(lastError)
      return
    }
    this.releasePhysicalOwner()
    this.rejectAllWaiters(this.lastCancelError ?? lastError)
  }
}
