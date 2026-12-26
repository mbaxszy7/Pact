import type { spawn } from 'node:child_process'

import {
  getSessionInfo,
  getSessionMessages,
  query,
  type startup,
} from '@anthropic-ai/claude-agent-sdk'

import type {
  AgentCollaborationSourceReader,
  AgentRunInput,
  AgentSteerInput,
  AgentSteerResult,
} from '@pact/agent-runtime'
import type { NativeProbeResult } from '@pact/contracts'
import type { DiagnosticEvent } from '@pact/contracts/diagnostics'

import type { NativeCheckOperation } from '../native-check-operation'
import type { NativeForkFiles } from '../native-fork-files'
import type { NativeMemoryReservation } from '../native-working-memory'
import type { ClaudeLiveSession } from './live-session'
import type { ClaudeTaskEntry } from './wake-lease'

import { recordDiagnostic } from '../../../diagnostics/utility-log'

export {
  CLAUDE_WAKE_LEASE_MS,
  ClaudeNativeWork,
  readBoundedRunId,
  type ClaudeNativeWorkObservation,
  type ClaudeTaskEntry,
} from './wake-lease'

export type ClaudeEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export type ClaudePostTerminalPhase =
  | 'foreground'
  | 'background_active'
  | 'awaiting_wake'
  | 'wake_running'
  | 'draining'
  | 'settled'

export const CLAUDE_TITLE_TIMEOUT_MS = 2_000
export const MAX_NATIVE_CLAUDE_QUERIES = 8
export const PERMISSION_MODE_TIMEOUT_MS = 15_000
export const NATIVE_INTERRUPT_TIMEOUT_MS = 2_000
export const FAST_MODE_CHECK_TIMEOUT_MS = 10_000
export const RUN_STARTUP_TIMEOUT_MS = 30_000
// The native consumption list has 64 UUID slots, including the initial input.
export const MAX_STEERING_INPUTS = 63

export interface ClaudeAgentDependencies {
  query: typeof query
  getSessionInfo: typeof getSessionInfo
  startup?: typeof startup
  getSessionMessages?: typeof getSessionMessages
  spawn?: typeof spawn
}

export const defaultClaudeAgentDependencies: ClaudeAgentDependencies = {
  query,
  getSessionInfo,
  getSessionMessages,
}

export interface ClaudeSteeringInput {
  request: AgentSteerInput
  signal: AbortSignal
  result: PromiseWithResolvers<AgentSteerResult>
  started: boolean
  yielded: boolean
  consumed: boolean
  finished: boolean
  cancelled: boolean
  reservation?: NativeMemoryReservation | undefined
  releaseReservation?: (() => void) | undefined
}

export type PlanCaptureFailureCode = NonNullable<DiagnosticEvent['planCapture']>['code']
export type PlanCaptureFailure = NonNullable<DiagnosticEvent['planCapture']> & {
  operationId?: string
}
export type PlanSubmissionRejection = {
  reason:
    | PlanCaptureFailureCode
    | 'submission_hook_unverified'
    | 'plan_pending'
    | 'plan_unavailable'
    | 'plan_missing'
    | 'retained_basis_mismatch'
  latestCapture?: Pick<PlanCaptureFailure, 'code' | 'tool' | 'phase'>
}

export interface ClaudeBackgroundRunOwner {
  observation: AbortController
  executorId: string
  isWakeRunning: () => boolean
  isPostTerminalDraining: () => boolean
  isDetached: () => boolean
  sourceGrant?: { runId: string; grant: string; active: boolean } | undefined
  sourceReader?: AgentCollaborationSourceReader | undefined
  steer?: (input: AgentSteerInput, signal: AbortSignal) => Promise<AgentSteerResult>
  work?: () => 'working' | 'stoppable' | undefined
  projectedWork?: () => 'working' | 'stoppable' | undefined
  backgroundStartedAt?: () => string | undefined
  stopWork?: (signal: AbortSignal) => Promise<void>
}

export type ClaudeRecordableEvidence =
  | Omit<Extract<NativeProbeResult, { kind: 'ended' }>, 'identity'>
  | Omit<Extract<NativeProbeResult, { kind: 'running' | 'waiting_user' }>, 'identity'>
  | Omit<Extract<NativeProbeResult, { kind: 'no_evidence' }>, 'identity'>
  | Omit<Extract<NativeProbeResult, { kind: 'missing' }>, 'identity'>

export interface ClaudeAdapterRuntime {
  readonly id: 'claude'
  readonly executablePath: string
  readonly dependencies: ClaudeAgentDependencies
  readonly evidenceCacheWork: NativeMemoryReservation
  readonly nativeEvidence: Map<string, NativeProbeResult>
  readonly activeControllers: Set<AbortController>
  readonly activeSessions: Set<ReturnType<typeof query>>
  readonly liveSessions: Map<string, ClaudeLiveSession>
  readonly backgroundDrains: Set<Promise<void>>
  readonly coldExits: Set<Promise<void>>
  readonly backgroundRuns: Map<string, ClaudeBackgroundRunOwner>
  readonly nativeForkFiles: NativeForkFiles
  readonly nativeCheck: NativeCheckOperation
  readonly forkInitializing: Set<string>
  latestExecutorId: string
  disposed: boolean
  hookOnFailureSupported: boolean | undefined
  skillCatalogChanged: (() => void) | undefined
  hasActiveBackgroundWork(runId?: string): boolean
  hasLiveBackgroundWork(runId?: string): boolean
  hasActiveResources(): boolean
  admitEvidenceCache(): void
  evictOldestIdleLiveSession(): Promise<boolean>
  recordEvidence(
    input: AgentRunInput,
    nativeSessionId: string,
    fact: ClaudeRecordableEvidence,
    options?: { readonly includeTurnId?: boolean | undefined; readonly executorId?: string },
  ): void
}

export function recordClaudeWakeDiagnostic(params: {
  readonly sessionId: string
  readonly runId: string
  readonly executorId: string
  readonly durationMs: number
  readonly stage: NonNullable<DiagnosticEvent['claudeWake']>['stage']
  readonly phase: ClaudePostTerminalPhase
  readonly trigger?: NonNullable<DiagnosticEvent['claudeWake']>['trigger'] | undefined
  readonly inputOpen: boolean
  readonly stdinWritableEnded?: boolean | undefined
  readonly activeTaskCount: number
  readonly wakeRound: number
}): void {
  try {
    recordDiagnostic({
      operation: 'send',
      phase:
        params.stage === 'wake_timeout'
          ? 'timeout'
          : params.stage === 'wake_stop'
            ? 'interrupted'
            : 'ready',
      level: 'debug',
      scope: 'run',
      sessionId: params.sessionId,
      runId: params.runId,
      executorId: params.executorId,
      agentId: 'claude',
      durationMs: Math.max(0, params.durationMs),
      claudeWake: {
        stage: params.stage,
        phase: params.phase,
        ...(params.trigger ? { trigger: params.trigger } : {}),
        inputOpen: params.inputOpen,
        ...(typeof params.stdinWritableEnded === 'boolean'
          ? { stdinWritableEnded: params.stdinWritableEnded }
          : {}),
        activeTaskCount: params.activeTaskCount,
        wakeRound: params.wakeRound,
      },
    })
  } catch {
    // Optional diagnostics must never interrupt native stream handling.
  }
}

export function isExactClaudeMissingSessionError(
  error: unknown,
  expectedSessionId: string,
): boolean {
  if (!(error instanceof Error)) return false
  const match =
    /^No conversation found with session ID:\s*["']?([^\s"']+)["']?(?:\s|[.,;:]|$)/iu.exec(
      error.message.trim(),
    )
  return match !== null && match[1] === expectedSessionId
}

/**
 * Issue all captured stop and interrupt requests before waiting for any
 * acknowledgement so one slow task cannot block the others from receiving Stop.
 */
export async function issueClaudeBackgroundStopRequests(options: {
  readonly shouldInterrupt: boolean
  readonly stoppingWake: boolean
  readonly tasks: readonly ClaudeTaskEntry[]
  readonly hasTask: (taskId: string) => boolean
  readonly interrupt: () => Promise<unknown>
  readonly stopTask: (taskId: string) => Promise<unknown>
  readonly onWakeInterruptConfirmed: () => void
  readonly isWakeInterruptConfirmed: () => boolean
  readonly awaitWithDeadline: (promise: Promise<unknown>) => Promise<unknown>
}): Promise<{ readonly firstError: unknown; readonly interruptFailed: boolean }> {
  let firstError: unknown
  let interruptFailed = false
  const issued: Array<{ readonly kind: 'interrupt' | 'task'; readonly promise: Promise<unknown> }> =
    []
  const issueTarget = (kind: 'interrupt' | 'task', invoke: () => Promise<unknown>): void => {
    try {
      const promise = Promise.resolve(invoke())
      void promise.catch(() => undefined)
      issued.push({ kind, promise })
    } catch (error) {
      firstError ??= error
      if (kind === 'interrupt') interruptFailed = true
    }
  }
  if (options.shouldInterrupt) issueTarget('interrupt', options.interrupt)
  for (const task of options.tasks) {
    if (!options.hasTask(task.taskId)) continue
    issueTarget('task', () => options.stopTask(task.taskId))
  }
  const ackPromises = issued.map(async (target) => {
    try {
      await target.promise
      if (target.kind === 'interrupt' && options.stoppingWake) {
        options.onWakeInterruptConfirmed()
      }
    } catch (error) {
      firstError ??= error
      if (target.kind === 'interrupt') interruptFailed = true
    }
  })
  if (ackPromises.length > 0) {
    try {
      await options.awaitWithDeadline(Promise.all(ackPromises))
    } catch (error) {
      firstError ??= error
      if (options.shouldInterrupt && !options.isWakeInterruptConfirmed()) {
        interruptFailed = true
      }
    }
  }
  return { firstError, interruptFailed }
}

export function isClaudeInterruptedReaderClosed(state: {
  readonly readingNative: boolean
  readonly terminalOutcome: 'completed' | 'failed' | 'interrupted' | undefined
  readonly interruptRequested: boolean
  readonly interruptConfirmed: boolean
  readonly wakeInterruptRequested: boolean
  readonly wakeInterruptConfirmed: boolean
  readonly postTerminalPhase: ClaudePostTerminalPhase
  readonly actorExited: boolean
  readonly actorExitSignal: NodeJS.Signals | null
  readonly actorExitCode: number | null
  readonly rootObservationUnknown: boolean
  readonly wakeToolOverflow: boolean
  readonly unfinishedSteering: boolean
  readonly nativeWorkPending: boolean
  readonly outstandingToolCount: number
  readonly permissionWaiting: boolean
}): boolean {
  const validForegroundInterrupt =
    state.terminalOutcome === 'interrupted' && state.interruptRequested && state.interruptConfirmed
  const validWakeInterrupt =
    state.terminalOutcome === 'completed' &&
    state.wakeInterruptRequested &&
    state.wakeInterruptConfirmed &&
    state.postTerminalPhase === 'draining'
  return (
    state.readingNative &&
    (validForegroundInterrupt || validWakeInterrupt) &&
    (!state.actorExited ||
      (state.actorExitSignal === null &&
        (state.actorExitCode === 0 || state.actorExitCode === 1))) &&
    !state.rootObservationUnknown &&
    !state.wakeToolOverflow &&
    !state.unfinishedSteering &&
    !state.nativeWorkPending &&
    state.outstandingToolCount === 0 &&
    !state.permissionWaiting
  )
}

export async function interruptClaudeQueryWithSteeringSweep(options: {
  readonly activeSession: ReturnType<typeof import('@anthropic-ai/claude-agent-sdk').query>
  readonly hasUnfinishedSteering: () => boolean
  readonly steeredInputs: Iterable<ClaudeSteeringInput>
  readonly onInterruptConfirmed: () => void
  readonly onUnknown: () => void
}): Promise<void> {
  const interrupt = Reflect.get(options.activeSession, 'interrupt') as (args: {
    cancelQueued: true
  }) => Promise<{ still_queued?: unknown; cancelled?: unknown } | undefined>
  const receipt = options.hasUnfinishedSteering()
    ? await interrupt.call(options.activeSession, { cancelQueued: true })
    : await options.activeSession.interrupt()
  options.onInterruptConfirmed()
  const cancelled = receipt?.cancelled
  const queued = receipt?.still_queued
  const cancel = Reflect.get(options.activeSession, 'cancelAsyncMessage')
  for (const entry of options.steeredInputs) {
    if (!entry.yielded || entry.finished) continue
    let recalled = Array.isArray(cancelled) && cancelled.includes(entry.request.inputId)
    if (
      !recalled &&
      Array.isArray(queued) &&
      queued.includes(entry.request.inputId) &&
      typeof cancel === 'function'
    ) {
      // oxlint-disable-next-line no-await-in-loop -- Exact queued UUIDs share one native writer and one interrupt deadline.
      recalled = (await cancel.call(options.activeSession, entry.request.inputId)) === true
    }
    if (recalled) {
      entry.cancelled = true
      entry.finished = true
      if (!entry.consumed) entry.request.recordDispatch('rejected')
    }
  }
  if (options.hasUnfinishedSteering() && !Array.isArray(cancelled) && !Array.isArray(queued)) {
    options.onUnknown()
  }
}

export function waitForClaudeActorExit(options: {
  readonly actorObserved: boolean
  readonly isActorExited: () => boolean
  readonly remainingMs: number
  readonly waiters: Set<() => void>
  readonly setTimeout: (label: string, callback: () => void, ms: number) => () => void
}): Promise<boolean> {
  if (!options.actorObserved || options.isActorExited()) return Promise.resolve(true)
  if (options.remainingMs <= 0) return Promise.resolve(false)
  return new Promise<boolean>((resolve) => {
    let clearTimer: (() => void) | undefined
    const done = (): void => {
      clearTimer?.()
      clearTimer = undefined
      options.waiters.delete(done)
      resolve(options.isActorExited())
    }
    clearTimer = options.setTimeout('actor_exit_wait', done, options.remainingMs)
    options.waiters.add(done)
    if (options.isActorExited()) done()
  })
}

export function isClaudeWorkConfirmedOnExit(state: {
  readonly terminalKnown: boolean
  readonly permissionRefused: boolean
  readonly nativeNotStarted: boolean
  readonly terminalPlanProjectionFailed: boolean
  readonly workflowProjectionFailed: boolean
  readonly rootObservationUnknown: boolean
  readonly wakeToolOverflow: boolean
  readonly wakeUnfinished: boolean
  readonly hasSession: boolean
  readonly readerEof: boolean
  readonly actorObserved: boolean
  readonly actorExited: boolean
  readonly interruptedReaderClosed: boolean
  readonly actorExitSignal: NodeJS.Signals | null
  readonly actorExitCode: number | null
  readonly unfinishedSteering: boolean
  readonly nativeWorkPending: boolean
  readonly outstandingToolCount: number
  readonly permissionWaiting: boolean
}): boolean {
  const validInterruptedExit =
    state.actorObserved &&
    state.actorExited &&
    state.interruptedReaderClosed &&
    state.actorExitSignal === null &&
    (state.actorExitCode === 0 || state.actorExitCode === 1)
  return (
    (state.terminalKnown || state.permissionRefused || state.nativeNotStarted) &&
    !state.terminalPlanProjectionFailed &&
    !state.workflowProjectionFailed &&
    !state.rootObservationUnknown &&
    !state.wakeToolOverflow &&
    !state.wakeUnfinished &&
    (!state.hasSession || state.readerEof || validInterruptedExit) &&
    !state.unfinishedSteering &&
    !state.nativeWorkPending &&
    state.outstandingToolCount === 0 &&
    !state.permissionWaiting
  )
}
