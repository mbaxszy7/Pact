import { randomUUID } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { Worker } from 'node:worker_threads'

import type { ProjectCatalogRepository } from '@pact/persistence'

import {
  MAX_PROJECT_SCRIPT_TAIL_BYTES,
  MAX_TERMINAL_COLS,
  MAX_TERMINAL_OUTPUT_CHUNK_BYTES,
  MAX_TERMINAL_ROWS,
  MAX_TERMINAL_SUBSCRIPTIONS_PER_TERMINAL,
  MAX_TERMINALS_PER_PROJECT,
  MAX_TOTAL_TERMINAL_SUBSCRIPTIONS,
  MAX_TOTAL_TERMINALS,
  MIN_TERMINAL_COLS,
  MIN_TERMINAL_ROWS,
  TERMINAL_FLOW_HIGH_WATERMARK_BYTES,
  TERMINAL_FLOW_LOW_WATERMARK_BYTES,
  TERMINAL_STARTUP_DEADLINE_MS,
  terminalAckOutputInputSchema,
  terminalPortAttachMessageSchema,
  terminalPortAttachResponseSchema,
  terminalPortDetachMessageSchema,
  terminalPortRevokedEventSchema,
  type RpcResult,
  type TerminalCloseInput,
  type TerminalCloseResult,
  type TerminalCreateInput,
  type TerminalInputModes,
  type TerminalListInput,
  type TerminalListResult,
  type TerminalOutputEvent,
  type TerminalPortAttachResponse,
  type TerminalPortRevokedEvent,
  type TerminalQuitSummaryRow,
  type TerminalResizeInput,
  type TerminalSnapshotInput,
  type TerminalSnapshotResult,
  type TerminalStateEvent,
  type TerminalSummary,
  type TerminalTailReadInput,
  type TerminalTailReadResult,
  type TerminalVisibilityInput,
  type TerminalWriteInput,
} from '@pact/contracts'

import type { TerminalWorkerMessage, TerminalWorkerRequest } from './terminal-worker'

import { recordDiagnostic } from '../../diagnostics/utility-log'
import {
  observeWorkerTraffic,
  type LogicalIpcTrafficCollector,
} from '../../shared/logical-ipc-traffic'
import {
  resolveTerminalHelperExecutable,
  resolveUserShell,
  TerminalHelperClient,
} from './terminal-helper-client'

const DEFAULT_COLS = 80
const DEFAULT_ROWS = 24
const WORKER_REQUEST_TIMEOUT_MS = 4_000
const CREATE_DEDUPE_TTL_MS = 30_000
const MAX_RECENT_CREATES = 32
const MAX_IN_FLIGHT_FEEDS_PER_TERMINAL = 2
const MAX_INPUT_STREAMS_PER_TERMINAL = 32
const DEFAULT_DIRECT_SUBSCRIPTION_STALL_MS = 10_000

export interface TerminalDirectPortLike {
  postMessage(message: unknown): void
  on(event: 'message', listener: (event: { data: unknown }) => void): unknown
  on(event: 'close', listener: () => void): unknown
  removeListener(event: 'message', listener: (event: { data: unknown }) => void): unknown
  removeListener(event: 'close', listener: () => void): unknown
  start(): void
  close(): void
}

interface DirectTerminalSubscription {
  subscriptionId: string
  terminalId: string
  port: TerminalDirectPortLike
  sentTotalBytes: number
  ackedTotalBytes: number
  lastAckedSeq: number
  backpressurePaused: boolean
  stallTimer?: ReturnType<typeof setTimeout> | undefined
  onMessage: (event: { data: unknown }) => void
  onClose: () => void
  closed: boolean
}

interface QueuedOutputSlice {
  data: string
  utf8Bytes: number
  outputSeq?: number | undefined
}

interface ManagedTerminalEntry {
  summary: TerminalSummary
  helper: TerminalHelperClient
  startupPromise?: Promise<void> | undefined
  startupAbort?: AbortController | undefined
  closingPromise?: Promise<boolean> | undefined
  visible: boolean
  legacyVisible: boolean
  legacyBackpressurePaused: boolean
  explicitRetained: boolean
  rendererRetained: boolean
  rendererBackpressurePaused: boolean
  lastWorkerVisible?: boolean | undefined
  lastWorkerRetained?: boolean | undefined
  directSubscriptions: Map<string, DirectTerminalSubscription>
  pendingOutputQueue: QueuedOutputSlice[]
  queuedOutputBytes: number
  inFlightFeedCount: number
  inFlightFeedBytes: number
  inFlightFeeds: Array<{ maxSeq: number; settled: boolean }>
  enqueuedOutputSeq: number
  ackedOutputSeq: number
  outputFeedGapDetected: boolean
  pendingTailWaiters: Array<{ targetSeq: number; resolve: () => void }>
  outputBufferDegraded: boolean
  interactiveTouched: boolean
  cwdPotentiallyChanged: boolean
  scriptDispatchInFlight: boolean
  scriptDispatchCooldownUntilMs: number
  inputStreams: Map<string, number>
  workerCreated: boolean
  workerFaulted: boolean
  memoryExceeded: boolean
  suppressOutputPump?: boolean | undefined
}

export interface TerminalTargetResolution {
  readonly cwd: string
  readonly worktreeId: string | null
  readonly worktreeBranch: string | null
}

export interface TerminalManagerOptions {
  projectCatalog: ProjectCatalogRepository
  helperExecutablePath?: string | undefined
  traffic?: LogicalIpcTrafficCollector | undefined
  directSubscriptionStallMs?: number | undefined
  onOutputEvent: (event: TerminalOutputEvent) => void
  onStateEvent: (event: TerminalStateEvent) => void
  onPortControlMessage?: (message: TerminalPortAttachResponse | TerminalPortRevokedEvent) => void
  isQuitSealed: () => boolean
  resolveTerminalTarget?: (
    projectId: string,
    sessionId: string | undefined,
    target: 'session_workspace' | 'main_directory' | undefined,
  ) => TerminalTargetResolution
  onMissingWorktree?: (worktreeId: string) => void
  isSessionOrWorktreeBusy?: (sessionId: string | undefined, worktreeId: string | null) => boolean
}

export interface TerminalDisposeSummary {
  unconfirmedCount: number
}

export type ReusableScriptTerminalCandidate = TerminalSummary & {
  readonly interactiveTouched?: boolean | undefined
  readonly cwdPotentiallyChanged?: boolean | undefined
  readonly scriptDispatchBusy?: boolean | undefined
}

/**
 * Pure terminal selection policy for Project Quick Scripts:
 * reuses ONLY a provably clean, idle (`state === 'running' && !hasActiveChild`) terminal whose
 * canonical `cwd` matches `targetCwd` and has no interactive edits, directory change, or in-flight
 * script dispatch (preferring `activeTerminalId`, else lowest `index`). Busy, dirty, exited,
 * closing, or different-CWD (e.g. main vs worktree) terminals are never hijacked.
 */
export function selectReusableScriptTerminal<T extends ReusableScriptTerminalCandidate>(
  terminals: readonly T[],
  targetCwd: string,
  activeTerminalId: string | null,
): T | undefined {
  const eligible = terminals
    .filter(
      (terminal) =>
        terminal.state === 'running' &&
        !terminal.hasActiveChild &&
        !terminal.interactiveTouched &&
        !terminal.cwdPotentiallyChanged &&
        !terminal.scriptDispatchBusy &&
        terminal.cwd === targetCwd,
    )
    .toSorted((a, b) => a.index - b.index)
  if (eligible.length === 0) return undefined
  if (activeTerminalId) {
    const active = eligible.find((terminal) => terminal.id === activeTerminalId)
    if (active) return active
  }
  return eligible[0]
}

const SCRIPT_DISPATCH_COOLDOWN_MS = 1_000
const SCRIPT_CWD_CHANGE_RE = /\b(cd|chdir|pushd|popd|set-location|sl|read|read-host)\b/iu

export interface RunScriptCommandInput {
  readonly projectId: string
  readonly sessionId?: string | undefined
  readonly target?: 'session_workspace' | 'main_directory' | undefined
  readonly title: string
  readonly cols?: number | undefined
  readonly rows?: number | undefined
  /** Invoked synchronously right before PTY write to verify script version & retrieve command. */
  readonly resolveCommand: () => RpcResult<string>
}

export interface RunScriptCommandResult {
  readonly terminal: TerminalSummary
  readonly reusedTerminal: boolean
  readonly executedCommand: string
}

function closeAllTerminalDirectPorts(list?: readonly TerminalDirectPortLike[]): void {
  if (!list) return
  for (const port of list) {
    try {
      port.close()
    } catch {
      // Ignore already-closed port.
    }
  }
}

function isBlockingState(summary: TerminalSummary): boolean {
  if (
    summary.state === 'starting' ||
    summary.state === 'running' ||
    summary.state === 'closing' ||
    summary.state === 'unconfirmed'
  ) {
    return true
  }
  return summary.state === 'exited' && summary.hasActiveChild
}

function toQuitSummaryRow(summary: TerminalSummary): TerminalQuitSummaryRow {
  return {
    terminalId: summary.id,
    projectId: summary.projectId,
    title: summary.title,
    ...(summary.defaultTitleIndex ? { defaultTitleIndex: summary.defaultTitleIndex } : {}),
    state: summary.state,
    hasActiveChild: summary.hasActiveChild,
    foregroundCommand: summary.foregroundCommand ?? null,
  }
}

function chunkUtf16ByUtf8Limit(text: string, maxUtf8Bytes: number): QueuedOutputSlice[] {
  if (!text) return []
  const totalBytes = Buffer.byteLength(text, 'utf8')
  if (totalBytes <= maxUtf8Bytes) {
    return [{ data: text, utf8Bytes: totalBytes }]
  }
  const result: QueuedOutputSlice[] = []
  let start = 0
  while (start < text.length) {
    let end = Math.min(text.length, start + Math.max(1, maxUtf8Bytes))
    if (end < text.length) {
      const prev = text.charCodeAt(end - 1)
      const curr = text.charCodeAt(end)
      if (prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff && end > start + 1) {
        end -= 1
      }
    }
    let slice = text.slice(start, end)
    let bytes = Buffer.byteLength(slice, 'utf8')
    while (bytes > maxUtf8Bytes && end > start + 1) {
      end = Math.max(start + 1, start + Math.floor(((end - start) * maxUtf8Bytes) / bytes))
      const prev = text.charCodeAt(end - 1)
      const curr = text.charCodeAt(end)
      if (prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff && end > start + 1) {
        end -= 1
      }
      slice = text.slice(start, end)
      bytes = Buffer.byteLength(slice, 'utf8')
    }
    result.push({ data: slice, utf8Bytes: bytes })
    start = end
  }
  return result
}

/**
 * Utility-process owner for integrated project PTY terminals and their single shared
 * `@xterm/headless` worker thread.
 */
export class TerminalManager {
  private readonly terminals = new Map<string, ManagedTerminalEntry>()
  private readonly directSubscriptionToTerminal = new Map<string, string>()
  private readonly activeByProject = new Map<string, string>()
  private readonly projectArchiveLockCounts = new Map<string, number>()
  private readonly worktreeArchiveLockCounts = new Map<string, number>()
  private readonly recentCreates = new Map<
    string,
    { projectId: string; promise: Promise<RpcResult<TerminalSummary>>; expiresAt: number }
  >()
  private worker: Worker | undefined
  private workerClosingPromise: Promise<void> | undefined
  private workerRecoveryPromise: Promise<void> | undefined
  private workerRequestSeq = 0
  private readonly pendingWorkerRequests = new Map<
    number,
    {
      resolve: (value: unknown) => void
      reject: (reason: Error) => void
      timer: ReturnType<typeof setTimeout>
    }
  >()
  private disposed = false

  constructor(private readonly options: TerminalManagerOptions) {}

  list(input: TerminalListInput): RpcResult<TerminalListResult> {
    if (this.disposed) {
      return {
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Pact is shutting down.' },
      }
    }
    const projectTerminals = [...this.terminals.values()]
      .filter((entry) => entry.summary.projectId === input.projectId)
      .toSorted((a, b) => a.summary.index - b.summary.index)
      .map((entry) => entry.summary)

    const recordedActive = this.activeByProject.get(input.projectId)
    const activeTerminalId =
      recordedActive && projectTerminals.some((item) => item.id === recordedActive)
        ? recordedActive
        : (projectTerminals[0]?.id ?? null)

    return {
      ok: true,
      value: {
        projectId: input.projectId,
        terminals: projectTerminals,
        activeTerminalId,
      },
    }
  }

  create(input: TerminalCreateInput): Promise<RpcResult<TerminalSummary>> {
    this.pruneRecentCreates()
    const dedupeKey = `${input.projectId}:${input.requestId}`
    const existingRequest = this.recentCreates.get(dedupeKey)
    if (existingRequest) {
      return existingRequest.promise
    }

    const work = this.createInternal(input)
    if (this.recentCreates.size >= MAX_RECENT_CREATES) {
      const oldestKey = this.recentCreates.keys().next().value
      if (oldestKey !== undefined) this.recentCreates.delete(oldestKey)
    }
    this.recentCreates.set(dedupeKey, {
      projectId: input.projectId,
      promise: work,
      expiresAt: Date.now() + CREATE_DEDUPE_TTL_MS,
    })
    return work
  }

  private createInternal(
    input: TerminalCreateInput,
    internalOptions?: { readonly reserveForScript?: boolean | undefined },
  ): Promise<RpcResult<TerminalSummary>> {
    if (this.disposed || this.options.isQuitSealed()) {
      return Promise.resolve({
        ok: false,
        error: {
          code: 'CONFLICT',
          message: 'Pact is preparing to exit. Cancel Exit before opening Terminal.',
        },
      })
    }
    if (this.isProjectArchiveLocked(input.projectId)) {
      return Promise.resolve({
        ok: false,
        error: {
          code: 'WORKSPACE_BUSY',
          message: 'This Project is being archived. Wait until archiving settles.',
        },
      })
    }

    const project = this.options.projectCatalog.find(input.projectId)
    if (!project || project.archivedAt) {
      return Promise.resolve({
        ok: false,
        error: {
          code: 'CONTEXT_UNAVAILABLE',
          message: 'Select an active Project before opening Terminal.',
        },
      })
    }

    if (this.terminals.size >= MAX_TOTAL_TERMINALS) {
      return Promise.resolve({
        ok: false,
        error: {
          code: 'AGENT_CAPACITY',
          message: `You can keep up to ${MAX_TOTAL_TERMINALS} terminals open across Pact.`,
        },
      })
    }
    const existingForProject = [...this.terminals.values()].filter(
      (entry) => entry.summary.projectId === input.projectId,
    )
    if (existingForProject.length >= MAX_TERMINALS_PER_PROJECT) {
      return Promise.resolve({
        ok: false,
        error: {
          code: 'VALIDATION',
          message: `You can keep up to ${MAX_TERMINALS_PER_PROJECT} terminals open per Project.`,
        },
      })
    }

    const targetResolution: TerminalTargetResolution = this.options.resolveTerminalTarget
      ? this.options.resolveTerminalTarget(input.projectId, input.sessionId, input.target)
      : { cwd: project.directoryPath, worktreeId: null, worktreeBranch: null }
    if (!targetResolution.cwd) {
      return Promise.resolve({
        ok: false,
        error: {
          code: 'CONTEXT_UNAVAILABLE',
          message: 'Target Session workspace is unavailable for this Project.',
        },
      })
    }
    if (targetResolution.worktreeId && this.isWorktreeArchiveLocked(targetResolution.worktreeId)) {
      return Promise.resolve({
        ok: false,
        error: {
          code: 'WORKSPACE_BUSY',
          message: 'This worktree is being archived or removed. Wait until archiving settles.',
        },
      })
    }
    if (this.options.isSessionOrWorktreeBusy?.(input.sessionId, targetResolution.worktreeId)) {
      return Promise.resolve({
        ok: false,
        error: {
          code: 'WORKSPACE_BUSY',
          message: 'This Session’s workspace is being updated. Try again in a moment.',
        },
      })
    }

    const usedIndices = new Set(existingForProject.map((item) => item.summary.index))
    let index = 1
    while (usedIndices.has(index) && index <= MAX_TOTAL_TERMINALS) index += 1

    const terminalId = randomUUID()
    const cols = clampInt(input.cols ?? DEFAULT_COLS, MIN_TERMINAL_COLS, MAX_TERMINAL_COLS)
    const rows = clampInt(input.rows ?? DEFAULT_ROWS, MIN_TERMINAL_ROWS, MAX_TERMINAL_ROWS)
    const defaultTitle = input.title?.trim() || `Terminal ${index}`

    const summary: TerminalSummary = {
      id: terminalId,
      projectId: input.projectId,
      index,
      title: defaultTitle,
      ...(input.title?.trim() ? {} : { defaultTitleIndex: index }),
      shell: process.platform === 'win32' ? 'powershell.exe' : 'zsh',
      cwd: targetResolution.cwd,
      ...(targetResolution.worktreeId ? { worktreeId: targetResolution.worktreeId } : {}),
      ...(targetResolution.worktreeBranch
        ? { worktreeBranch: targetResolution.worktreeBranch }
        : {}),
      state: 'starting',
      hasActiveChild: false,
      childCount: 0,
      foregroundCommand: null,
      exitCode: null,
      exitSignal: null,
      cols,
      rows,
      seq: 0,
      inputEpoch: 1,
      inputModes: { bracketedPaste: false, applicationCursor: false },
    }

    const helper = new TerminalHelperClient({
      onReady: (info) => {
        const entry = this.terminals.get(terminalId)
        if (!entry || entry.closingPromise || entry.summary.state === 'closing') return
        entry.summary = {
          ...entry.summary,
          shell: basename(info.shell) || entry.summary.shell,
          state: 'running',
        }
        this.emitStateUpsert(entry.summary)
      },
      onOutput: (chunk) => {
        const entry = this.terminals.get(terminalId)
        if (!entry || entry.memoryExceeded || entry.suppressOutputPump) return
        for (const piece of chunkUtf16ByUtf8Limit(chunk, MAX_TERMINAL_OUTPUT_CHUNK_BYTES)) {
          entry.enqueuedOutputSeq += 1
          entry.pendingOutputQueue.push({ ...piece, outputSeq: entry.enqueuedOutputSeq })
          entry.queuedOutputBytes += piece.utf8Bytes
        }
        this.updateHelperBackpressure(entry)
        this.pumpWorkerFeed(entry)
      },
      onActivity: (activity) => {
        const entry = this.terminals.get(terminalId)
        if (!entry) return
        const wasActive = entry.summary.hasActiveChild
        entry.summary = {
          ...entry.summary,
          hasActiveChild: activity.hasActiveChild,
          childCount: activity.childCount,
          foregroundCommand: activity.foregroundCommand,
        }
        if (wasActive && !activity.hasActiveChild) {
          entry.scriptDispatchCooldownUntilMs = 0
        }
        this.emitStateUpsert(entry.summary)
      },
      onShellExited: (shellExit) => {
        const entry = this.terminals.get(terminalId)
        if (!entry || entry.summary.state === 'closing') return
        entry.summary = {
          ...entry.summary,
          state: 'exited',
          exitCode: shellExit.exitCode,
          exitSignal: shellExit.signal,
        }
        this.emitStateUpsert(entry.summary)
        entry.helper.requestActivityPing()
      },
      onExit: (exit) => {
        const entry = this.terminals.get(terminalId)
        if (!entry) return
        if (entry.closingPromise || entry.summary.state === 'closing') {
          return
        }
        if (exit.cleanupConfirmed) {
          entry.summary = {
            ...entry.summary,
            state: 'exited',
            hasActiveChild: false,
            childCount: 0,
            foregroundCommand: null,
            ...(exit.exitCode !== null ? { exitCode: exit.exitCode } : {}),
            ...(exit.signal !== null ? { exitSignal: exit.signal } : {}),
          }
          this.emitStateUpsert(entry.summary)
          recordDiagnostic({
            operation: 'process',
            phase: 'closed',
            ...(exit.exitCode !== null ? { exitCode: exit.exitCode } : {}),
          })
        } else {
          const detail = exit.diagnostic ? ` (${exit.diagnostic})` : ''
          entry.summary = {
            ...entry.summary,
            state: 'unconfirmed',
            errorMessage: `Terminal process cleanup could not be confirmed.${detail}`.slice(0, 300),
            ...(exit.exitCode !== null ? { exitCode: exit.exitCode } : {}),
            ...(exit.signal !== null ? { exitSignal: exit.signal } : {}),
          }
          this.emitStateUpsert(entry.summary)
        }
      },
      onError: (message) => {
        const entry = this.terminals.get(terminalId)
        if (!entry) return
        entry.summary = {
          ...entry.summary,
          state: entry.summary.state === 'closing' ? 'unconfirmed' : 'error',
          errorMessage: message.slice(0, 500),
        }
        this.emitStateUpsert(entry.summary)
      },
    })

    const startupAbort = new AbortController()
    const entry: ManagedTerminalEntry = {
      summary,
      helper,
      startupAbort,
      visible: false,
      legacyVisible: false,
      legacyBackpressurePaused: false,
      explicitRetained: true,
      rendererRetained: true,
      rendererBackpressurePaused: false,
      directSubscriptions: new Map(),
      pendingOutputQueue: [],
      queuedOutputBytes: 0,
      inFlightFeedCount: 0,
      inFlightFeedBytes: 0,
      inFlightFeeds: [],
      enqueuedOutputSeq: 0,
      ackedOutputSeq: 0,
      outputFeedGapDetected: false,
      pendingTailWaiters: [],
      outputBufferDegraded: false,
      interactiveTouched: false,
      cwdPotentiallyChanged: false,
      scriptDispatchInFlight: Boolean(internalOptions?.reserveForScript),
      scriptDispatchCooldownUntilMs: 0,
      inputStreams: new Map(),
      workerCreated: false,
      workerFaulted: false,
      memoryExceeded: false,
    }

    // Reserve instance & capacity synchronously BEFORE any await.
    this.terminals.set(terminalId, entry)
    this.activeByProject.set(input.projectId, terminalId)
    this.emitStateUpsert(entry.summary)

    let creationOutcomeError: AppErrorPayload | undefined
    const startupWork = (async () => {
      const deadlineAt = Date.now() + TERMINAL_STARTUP_DEADLINE_MS
      const checkStillAdmitted = (): void => {
        if (
          startupAbort.signal.aborted ||
          entry.closingPromise ||
          entry.summary.state === 'closing'
        ) {
          throw new Error('Terminal creation was cancelled.')
        }
        if (this.disposed || this.options.isQuitSealed()) {
          throw new Error('Pact is shutting down.')
        }
        if (this.isProjectArchiveLocked(input.projectId)) {
          throw new Error('This Project is being archived.')
        }
        if (
          targetResolution.worktreeId &&
          this.isWorktreeArchiveLocked(targetResolution.worktreeId)
        ) {
          throw new Error('This worktree is being archived or removed.')
        }
        const liveProject = this.options.projectCatalog.find(input.projectId)
        if (!liveProject || liveProject.archivedAt) {
          throw new Error('This Project is no longer active.')
        }
        if (Date.now() >= deadlineAt) {
          throw new Error('Terminal startup exceeded its 5 second deadline.')
        }
      }

      let canonicalDir: string
      try {
        canonicalDir = await realpath(targetResolution.cwd)
        const dirStat = await stat(canonicalDir)
        if (!dirStat.isDirectory() || canonicalDir !== targetResolution.cwd) {
          throw new Error(
            targetResolution.worktreeId
              ? 'Worktree directory is invalid or changed.'
              : 'Project directory is invalid or changed.',
          )
        }
      } catch (dirError) {
        if (
          targetResolution.worktreeId &&
          dirError &&
          typeof dirError === 'object' &&
          'code' in dirError &&
          dirError.code === 'ENOENT'
        ) {
          this.options.onMissingWorktree?.(targetResolution.worktreeId)
          throw new Error(
            'Worktree directory is missing on disk. Recreate the worktree or open a terminal in the main directory.',
            { cause: dirError },
          )
        }
        throw dirError
      }
      checkStillAdmitted()

      const [helperExecutable, shellSpec] = await Promise.all([
        resolveTerminalHelperExecutable(this.options.helperExecutablePath),
        resolveUserShell(),
      ])
      checkStillAdmitted()

      entry.summary = {
        ...entry.summary,
        shell: basename(shellSpec.executable) || entry.summary.shell,
        cwd: canonicalDir,
      }

      const workerCols = entry.summary.cols
      const workerRows = entry.summary.rows
      const workerVisible = entry.visible
      const workerRetained = entry.rendererRetained
      await this.requestWorker('create', {
        type: 'create',
        terminalId,
        projectId: input.projectId,
        cols: workerCols,
        rows: workerRows,
        visible: workerVisible,
        rendererRetained: workerRetained,
      })
      entry.workerCreated = true
      entry.lastWorkerVisible = workerVisible
      entry.lastWorkerRetained = workerRetained
      checkStillAdmitted()
      this.syncWorkerVisibilityIfNeeded(entry)

      if (entry.summary.cols !== workerCols || entry.summary.rows !== workerRows) {
        await this.requestWorker('resize', {
          type: 'resize',
          terminalId,
          cols: entry.summary.cols,
          rows: entry.summary.rows,
        })
        checkStillAdmitted()
      }

      const helperCols = entry.summary.cols
      const helperRows = entry.summary.rows
      await helper.start({
        helperExecutable,
        shellExecutable: shellSpec.executable,
        login: shellSpec.login,
        cwd: canonicalDir,
        cols: helperCols,
        rows: helperRows,
      })
      if (entry.summary.cols !== helperCols || entry.summary.rows !== helperRows) {
        entry.helper.resize(entry.summary.cols, entry.summary.rows)
      }
      recordDiagnostic({ operation: 'process', phase: 'started' })
    })().catch((error: unknown) => {
      creationOutcomeError = {
        code: this.isProjectArchiveLocked(input.projectId)
          ? 'WORKSPACE_BUSY'
          : 'RUNTIME_UNAVAILABLE',
        message: error instanceof Error ? error.message : 'Failed to start terminal session.',
      }
      throw error
    })

    entry.startupPromise = startupWork.catch(() => undefined)

    return startupWork.then(
      () => ({ ok: true, value: entry.summary }),
      async () => {
        // Only release reservation on self-failure when close/shutdown didn't already claim it.
        if (!entry.closingPromise && entry.summary.state !== 'closing') {
          await helper.shutdown({ force: true, deadlineMs: 500 }).catch(() => undefined)
          if (this.terminals.get(terminalId) === entry) {
            this.removeEntryFromRegistry(entry, 'closed')
            await this.requestWorker('destroy', { type: 'destroy', terminalId }).catch(
              () => undefined,
            )
            await this.terminateWorkerIfIdle()
          }
        }
        return {
          ok: false,
          error: creationOutcomeError ?? {
            code: 'RUNTIME_UNAVAILABLE',
            message: 'Failed to start terminal session.',
          },
        }
      },
    )
  }

  consumeParentPortMessage(data: unknown, ports?: readonly TerminalDirectPortLike[]): boolean {
    if (typeof data !== 'object' || data === null || !('type' in data)) return false
    const type = Reflect.get(data, 'type')
    if (type !== 'terminal.port.attach' && type !== 'terminal.port.detach') return false

    if (type === 'terminal.port.attach') {
      const parsed = terminalPortAttachMessageSchema.safeParse(data)
      if (!parsed.success) {
        closeAllTerminalDirectPorts(ports)
        return true
      }
      if (!ports || ports.length !== 1 || !ports[0]) {
        closeAllTerminalDirectPorts(ports)
        this.emitPortControlMessage(
          terminalPortAttachResponseSchema.parse({
            type: 'terminal.port.attach.response',
            requestId: parsed.data.requestId,
            ok: false,
            code: 'RUNTIME_UNAVAILABLE',
            message: 'Terminal data port was not transferred.',
          }),
        )
        return true
      }
      const outcome = this.attachSubscriptionPortInternal(
        { subscriptionId: parsed.data.subscriptionId, terminalId: parsed.data.terminalId },
        ports[0],
      )
      this.emitPortControlMessage(
        terminalPortAttachResponseSchema.parse({
          type: 'terminal.port.attach.response',
          requestId: parsed.data.requestId,
          ok: outcome.ok,
          ...(outcome.ok ? {} : { code: outcome.code, message: outcome.message }),
        }),
      )
      return true
    }

    closeAllTerminalDirectPorts(ports)
    const parsed = terminalPortDetachMessageSchema.safeParse(data)
    if (parsed.success) {
      this.detachSubscriptionPort(parsed.data)
    }
    return true
  }

  attachSubscriptionPort(
    input: { subscriptionId: string; terminalId: string },
    port: TerminalDirectPortLike,
  ): boolean {
    return this.attachSubscriptionPortInternal(input, port).ok
  }

  private attachSubscriptionPortInternal(
    input: { subscriptionId: string; terminalId: string },
    port: TerminalDirectPortLike,
  ):
    | { ok: true }
    | { ok: false; code: 'CONFLICT' | 'AGENT_CAPACITY' | 'RUNTIME_UNAVAILABLE'; message: string } {
    const closePort = (): void => {
      try {
        port.close()
      } catch {
        // Ignore already-closed port.
      }
    }
    if (this.disposed) {
      closePort()
      return { ok: false, code: 'RUNTIME_UNAVAILABLE', message: 'Pact is shutting down.' }
    }
    const entry = this.terminals.get(input.terminalId)
    if (!entry || entry.closingPromise || entry.summary.state === 'closing') {
      closePort()
      return { ok: false, code: 'CONFLICT', message: 'Terminal session is unavailable or closing.' }
    }

    const replacingExisting = this.directSubscriptionToTerminal.has(input.subscriptionId)
    if (
      !replacingExisting &&
      (entry.directSubscriptions.size >= MAX_TERMINAL_SUBSCRIPTIONS_PER_TERMINAL ||
        this.directSubscriptionToTerminal.size >= MAX_TOTAL_TERMINAL_SUBSCRIPTIONS)
    ) {
      closePort()
      return {
        ok: false,
        code: 'AGENT_CAPACITY',
        message: 'Too many active terminal subscriptions.',
      }
    }
    if (replacingExisting) {
      this.detachSubscriptionPort({ subscriptionId: input.subscriptionId, rendererRetained: true })
    }

    const onMessage = (event: { data: unknown }): void => {
      const parsed = terminalAckOutputInputSchema.safeParse(event.data)
      if (
        !parsed.success ||
        parsed.data.subscriptionId !== input.subscriptionId ||
        parsed.data.terminalId !== input.terminalId
      ) {
        this.detachSubscriptionPort({
          subscriptionId: input.subscriptionId,
          terminalId: input.terminalId,
          rendererRetained: true,
        })
        return
      }
      const liveEntry = this.terminals.get(input.terminalId)
      const liveSub = liveEntry?.directSubscriptions.get(input.subscriptionId)
      if (!liveEntry || !liveSub || liveSub.closed) return
      const nextAckedTotal = liveSub.ackedTotalBytes + parsed.data.ackedBytes
      if (
        parsed.data.ackedSeq < liveSub.lastAckedSeq ||
        parsed.data.ackedSeq > liveEntry.summary.seq ||
        nextAckedTotal > liveSub.sentTotalBytes
      ) {
        this.detachSubscriptionPort({
          subscriptionId: input.subscriptionId,
          terminalId: input.terminalId,
          rendererRetained: true,
        })
        return
      }
      liveSub.ackedTotalBytes = nextAckedTotal
      liveSub.lastAckedSeq = parsed.data.ackedSeq
      const unackedBytes = liveSub.sentTotalBytes - liveSub.ackedTotalBytes
      if (liveSub.backpressurePaused) {
        if (unackedBytes <= TERMINAL_FLOW_LOW_WATERMARK_BYTES) {
          liveSub.backpressurePaused = false
          this.clearSubscriptionStallTimer(liveSub)
          this.syncEntryVisibilityAndPressure(liveEntry)
        } else {
          // Valid positive ACK progress extends the stall deadline while still draining.
          this.armSubscriptionStallTimer(liveEntry, liveSub)
        }
      }
    }

    const onClose = (): void => {
      this.detachSubscriptionPort({
        subscriptionId: input.subscriptionId,
        terminalId: input.terminalId,
        rendererRetained: true,
      })
    }

    const sub: DirectTerminalSubscription = {
      subscriptionId: input.subscriptionId,
      terminalId: input.terminalId,
      port,
      sentTotalBytes: 0,
      ackedTotalBytes: 0,
      lastAckedSeq: 0,
      backpressurePaused: false,
      onMessage,
      onClose,
      closed: false,
    }
    port.on('message', onMessage)
    port.on('close', onClose)
    try {
      port.start()
    } catch {
      port.removeListener('message', onMessage)
      port.removeListener('close', onClose)
      closePort()
      return { ok: false, code: 'RUNTIME_UNAVAILABLE', message: 'Failed to start terminal port.' }
    }

    entry.directSubscriptions.set(input.subscriptionId, sub)
    this.directSubscriptionToTerminal.set(input.subscriptionId, input.terminalId)
    entry.explicitRetained = true
    this.syncEntryVisibilityAndPressure(entry)
    return { ok: true }
  }

  detachSubscriptionPort(input: {
    subscriptionId: string
    terminalId?: string | undefined
    rendererRetained?: boolean | undefined
  }): void {
    const mappedTerminalId = this.directSubscriptionToTerminal.get(input.subscriptionId)
    if (!mappedTerminalId) {
      // Order-independent retention settlement: if peer port close raced ahead of Main's
      // detach(rendererRetained: false), still apply the retention release when no active views remain.
      if (input.terminalId && input.rendererRetained === false) {
        const entry = this.terminals.get(input.terminalId)
        if (entry && entry.directSubscriptions.size === 0 && !entry.legacyVisible) {
          entry.explicitRetained = false
          this.syncEntryVisibilityAndPressure(entry)
        }
      }
      return
    }
    if (input.terminalId && input.terminalId !== mappedTerminalId) return

    this.directSubscriptionToTerminal.delete(input.subscriptionId)
    const entry = this.terminals.get(mappedTerminalId)
    const sub = entry?.directSubscriptions.get(input.subscriptionId)
    if (entry && sub) {
      entry.directSubscriptions.delete(input.subscriptionId)
      this.closeDirectSubscription(sub)
      if (
        input.rendererRetained !== undefined &&
        entry.directSubscriptions.size === 0 &&
        !entry.legacyVisible
      ) {
        entry.explicitRetained = input.rendererRetained
      }
      this.syncEntryVisibilityAndPressure(entry)
    }
  }

  async setVisibility(input: TerminalVisibilityInput): Promise<RpcResult<{ updated: true }>> {
    const entry = this.terminals.get(input.terminalId)
    if (!entry) {
      return { ok: true, value: { updated: true } }
    }
    entry.legacyVisible = input.visible
    if (input.rendererRetained !== undefined) {
      entry.explicitRetained = input.rendererRetained
    }
    if (!input.visible) {
      entry.legacyBackpressurePaused = false
    } else if (input.backpressurePaused !== undefined) {
      entry.legacyBackpressurePaused = input.backpressurePaused
    }
    this.recomputeEntryVisibilityAndPressure(entry)
    if (entry.workerCreated) {
      entry.lastWorkerVisible = entry.visible
      entry.lastWorkerRetained = entry.rendererRetained
      await this.requestWorker('set-visibility', {
        type: 'set-visibility',
        terminalId: input.terminalId,
        visible: entry.visible,
        rendererRetained: entry.rendererRetained,
      }).catch(() => undefined)
    }
    return { ok: true, value: { updated: true } }
  }

  async releaseProjectRendererViews(projectId: string): Promise<void> {
    const projectEntries = [...this.terminals.values()].filter(
      (entry) => entry.summary.projectId === projectId,
    )
    await Promise.all(
      projectEntries.map(async (entry) => {
        this.closeEntryDirectSubscriptions(entry)
        entry.legacyVisible = false
        entry.legacyBackpressurePaused = false
        entry.explicitRetained = false
        this.recomputeEntryVisibilityAndPressure(entry)
        if (entry.workerCreated) {
          entry.lastWorkerVisible = entry.visible
          entry.lastWorkerRetained = entry.rendererRetained
          await this.requestWorker('set-visibility', {
            type: 'set-visibility',
            terminalId: entry.summary.id,
            visible: false,
            rendererRetained: false,
          }).catch(() => undefined)
        }
      }),
    )
  }

  write(input: TerminalWriteInput): RpcResult<{ written: true; acceptedSeq: number }> {
    const entry = this.terminals.get(input.terminalId)
    if (!entry) {
      return {
        ok: false,
        error: { code: 'CONFLICT', message: 'Terminal session was not found.' },
      }
    }
    if (this.disposed || this.options.isQuitSealed()) {
      return {
        ok: false,
        error: { code: 'CONFLICT', message: 'Pact is exiting; terminal input is closed.' },
      }
    }
    if (entry.summary.state !== 'running') {
      return {
        ok: false,
        error: { code: 'CONFLICT', message: 'Terminal session is not accepting input.' },
      }
    }
    if (entry.workerFaulted || entry.memoryExceeded) {
      return {
        ok: false,
        error: { code: 'CONFLICT', message: 'Terminal session is unavailable after an error.' },
      }
    }
    if (entry.scriptDispatchInFlight) {
      return {
        ok: false,
        error: { code: 'CONFLICT', message: 'Terminal is busy starting a quick script.' },
      }
    }
    if (input.expectedEpoch !== entry.summary.inputEpoch) {
      return {
        ok: false,
        error: {
          code: 'CONFLICT',
          message: 'Terminal state changed; resync before typing.',
        },
      }
    }
    const expectedSeq = entry.inputStreams.get(input.streamId) ?? 0
    if (input.chunkSeq !== expectedSeq) {
      return {
        ok: false,
        error: {
          code: 'CONFLICT',
          message: 'Out-of-order terminal input chunk rejected to preserve order.',
        },
      }
    }
    const written = entry.helper.writeInput(input.data)
    if (!written) {
      return {
        ok: false,
        error: {
          code: 'RUNTIME_UNAVAILABLE',
          message: 'Terminal process pipe is unavailable; input was not written.',
        },
      }
    }
    if (
      !entry.inputStreams.has(input.streamId) &&
      entry.inputStreams.size >= MAX_INPUT_STREAMS_PER_TERMINAL
    ) {
      const oldest = entry.inputStreams.keys().next().value
      if (oldest !== undefined) entry.inputStreams.delete(oldest)
    }
    entry.inputStreams.set(input.streamId, input.chunkSeq + 1)
    entry.interactiveTouched = true
    this.activeByProject.set(entry.summary.projectId, entry.summary.id)
    return { ok: true, value: { written: true, acceptedSeq: input.chunkSeq } }
  }

  async resize(input: TerminalResizeInput): Promise<RpcResult<{ resized: true }>> {
    const entry = this.terminals.get(input.terminalId)
    if (!entry) {
      return {
        ok: false,
        error: { code: 'CONFLICT', message: 'Terminal session was not found.' },
      }
    }
    const cols = clampInt(input.cols, MIN_TERMINAL_COLS, MAX_TERMINAL_COLS)
    const rows = clampInt(input.rows, MIN_TERMINAL_ROWS, MAX_TERMINAL_ROWS)
    entry.summary = { ...entry.summary, cols, rows }
    entry.helper.resize(cols, rows)
    if (!entry.workerCreated) {
      return { ok: true, value: { resized: true } }
    }
    try {
      await this.requestWorker('resize', {
        type: 'resize',
        terminalId: input.terminalId,
        cols,
        rows,
      })
      return { ok: true, value: { resized: true } }
    } catch {
      return {
        ok: false,
        error: { code: 'INTERNAL', message: 'Failed to resize terminal buffer.' },
      }
    }
  }

  async close(input: TerminalCloseInput): Promise<RpcResult<TerminalCloseResult>> {
    const entry = this.terminals.get(input.terminalId)
    if (!entry) {
      return { ok: true, value: { terminalId: input.terminalId, closed: true } }
    }

    const needsConfirm =
      entry.summary.state === 'starting' ||
      entry.summary.state === 'unconfirmed' ||
      ((entry.summary.state === 'running' || entry.summary.state === 'exited') &&
        entry.summary.hasActiveChild)
    if (!input.force && needsConfirm) {
      return {
        ok: true,
        value: {
          terminalId: input.terminalId,
          closed: false,
          confirmationRequired: true,
          hasActiveChild: entry.summary.hasActiveChild,
          foregroundCommand: entry.summary.foregroundCommand ?? null,
        },
      }
    }

    const confirmed = await this.shutdownEntry(entry, {
      force: Boolean(input.force),
      graceMs: input.force ? 0 : 2_000,
      deadlineMs: 3_800,
      reason: 'closed',
    })
    if (!confirmed) {
      return {
        ok: false,
        error: {
          code: 'UNCERTAIN',
          message:
            entry.summary.errorMessage ?? 'Terminal subprocess cleanup could not be confirmed yet.',
        },
      }
    }
    return { ok: true, value: { terminalId: input.terminalId, closed: true } }
  }

  async readSnapshot(input: TerminalSnapshotInput): Promise<RpcResult<TerminalSnapshotResult>> {
    const entry = this.terminals.get(input.terminalId)
    if (!entry) {
      return {
        ok: false,
        error: { code: 'CONTEXT_UNAVAILABLE', message: 'Terminal session was not found.' },
      }
    }
    try {
      const rawReply = await this.requestWorker('snapshot', {
        type: 'snapshot',
        terminalId: input.terminalId,
        ...(input.fromSeq !== undefined ? { fromSeq: input.fromSeq } : {}),
        ...(input.offset !== undefined ? { offset: input.offset } : {}),
        ...(input.pinnedVersion !== undefined ? { pinnedVersion: input.pinnedVersion } : {}),
      })
      const result = parseWorkerSnapshotReply(rawReply, entry.summary)
      if (!result) {
        return {
          ok: false,
          error: { code: 'INTERNAL', message: 'Invalid terminal worker snapshot response.' },
        }
      }
      entry.summary = result.terminal
      return { ok: true, value: result }
    } catch (error) {
      return {
        ok: false,
        error: {
          code: 'INTERNAL',
          message: error instanceof Error ? error.message : 'Could not read terminal scrollback.',
        },
      }
    }
  }

  /**
   * Authoritative, single-owner script execution path for Project Quick Scripts.
   * Enforces identical workspace admission checks (archive locks, busy worktrees, explicit
   * session_workspace validation, canonical CWD verification) across BOTH clean-idle terminal
   * reuse and reserved new-terminal spawning, re-validating `resolveCommand()` synchronously
   * immediately before writing to the PTY.
   */
  async runScriptCommand(input: RunScriptCommandInput): Promise<RpcResult<RunScriptCommandResult>> {
    const checkWorkspaceAdmission = (): RpcResult<TerminalTargetResolution> => {
      if (this.disposed || this.options.isQuitSealed()) {
        return {
          ok: false,
          error: {
            code: 'CONFLICT',
            message: 'Pact is preparing to exit. Cancel Exit before running scripts.',
          },
        }
      }
      if (this.isProjectArchiveLocked(input.projectId)) {
        return {
          ok: false,
          error: {
            code: 'WORKSPACE_BUSY',
            message: 'This Project is being archived. Wait until archiving settles.',
          },
        }
      }
      const project = this.options.projectCatalog.find(input.projectId)
      if (!project || project.archivedAt) {
        return {
          ok: false,
          error: {
            code: 'CONTEXT_UNAVAILABLE',
            message: 'Select an active Project before running a script.',
          },
        }
      }
      const targetResolution: TerminalTargetResolution = this.options.resolveTerminalTarget
        ? this.options.resolveTerminalTarget(input.projectId, input.sessionId, input.target)
        : { cwd: project.directoryPath, worktreeId: null, worktreeBranch: null }
      if (!targetResolution.cwd) {
        return {
          ok: false,
          error: {
            code: 'CONTEXT_UNAVAILABLE',
            message: 'Target Session workspace is unavailable for this Project.',
          },
        }
      }
      if (
        targetResolution.worktreeId &&
        this.isWorktreeArchiveLocked(targetResolution.worktreeId)
      ) {
        return {
          ok: false,
          error: {
            code: 'WORKSPACE_BUSY',
            message: 'This worktree is being archived or removed. Wait until archiving settles.',
          },
        }
      }
      if (this.options.isSessionOrWorktreeBusy?.(input.sessionId, targetResolution.worktreeId)) {
        return {
          ok: false,
          error: {
            code: 'WORKSPACE_BUSY',
            message: 'This Session’s workspace is being updated. Try again in a moment.',
          },
        }
      }
      return { ok: true, value: targetResolution }
    }

    const initialAdmission = checkWorkspaceAdmission()
    if (!initialAdmission.ok) return initialAdmission

    let canonicalTargetCwd: string
    try {
      canonicalTargetCwd = await realpath(initialAdmission.value.cwd)
      const dirStat = await stat(canonicalTargetCwd)
      if (!dirStat.isDirectory() || canonicalTargetCwd !== initialAdmission.value.cwd) {
        return {
          ok: false,
          error: {
            code: 'CONTEXT_UNAVAILABLE',
            message: 'Target workspace directory is invalid or changed.',
          },
        }
      }
    } catch (dirError) {
      if (
        initialAdmission.value.worktreeId &&
        dirError &&
        typeof dirError === 'object' &&
        'code' in dirError &&
        dirError.code === 'ENOENT'
      ) {
        this.options.onMissingWorktree?.(initialAdmission.value.worktreeId)
      }
      return {
        ok: false,
        error: {
          code: 'CONTEXT_UNAVAILABLE',
          message: 'Target workspace directory is unavailable on disk.',
        },
      }
    }

    const afterPathAdmission = checkWorkspaceAdmission()
    if (!afterPathAdmission.ok) return afterPathAdmission
    if (
      afterPathAdmission.value.cwd !== initialAdmission.value.cwd ||
      afterPathAdmission.value.worktreeId !== initialAdmission.value.worktreeId
    ) {
      return {
        ok: false,
        error: {
          code: 'CONFLICT',
          message: 'Target workspace changed while preparing to run the script.',
        },
      }
    }

    // Attempt clean, provably idle same-CWD terminal reuse synchronously (zero await before write).
    const now = Date.now()
    const candidates: ReusableScriptTerminalCandidate[] = []
    for (const entry of this.terminals.values()) {
      if (entry.summary.projectId !== input.projectId) continue
      candidates.push({
        ...entry.summary,
        interactiveTouched: entry.interactiveTouched,
        cwdPotentiallyChanged: entry.cwdPotentiallyChanged,
        scriptDispatchBusy:
          entry.scriptDispatchInFlight ||
          now < entry.scriptDispatchCooldownUntilMs ||
          Boolean(entry.closingPromise) ||
          entry.workerFaulted ||
          entry.memoryExceeded,
      })
    }
    const recordedActive = this.activeByProject.get(input.projectId) ?? null
    const reusable = selectReusableScriptTerminal(candidates, canonicalTargetCwd, recordedActive)
    if (reusable) {
      const entry = this.terminals.get(reusable.id)
      if (
        entry &&
        !entry.closingPromise &&
        entry.summary.state === 'running' &&
        !entry.summary.hasActiveChild &&
        !entry.interactiveTouched &&
        !entry.cwdPotentiallyChanged &&
        !entry.scriptDispatchInFlight &&
        now >= entry.scriptDispatchCooldownUntilMs &&
        !entry.workerFaulted &&
        !entry.memoryExceeded
      ) {
        const resolvedCmd = input.resolveCommand()
        if (!resolvedCmd.ok) return resolvedCmd
        const trimmed = resolvedCmd.value.trim()
        if (!trimmed || /[\0\r\n]/u.test(trimmed)) {
          return {
            ok: false,
            error: {
              code: 'VALIDATION',
              message: 'Script command must be a single line without null or newline characters.',
            },
          }
        }
        entry.scriptDispatchInFlight = true
        entry.scriptDispatchCooldownUntilMs = now + SCRIPT_DISPATCH_COOLDOWN_MS
        const written = entry.helper.writeInput(`${trimmed}\r`)
        entry.scriptDispatchInFlight = false
        if (written) {
          if (SCRIPT_CWD_CHANGE_RE.test(trimmed)) entry.cwdPotentiallyChanged = true
          this.activeByProject.set(entry.summary.projectId, entry.summary.id)
          return {
            ok: true,
            value: {
              terminal: entry.summary,
              reusedTerminal: true,
              executedCommand: trimmed,
            },
          }
        }
        entry.scriptDispatchCooldownUntilMs = 0
      }
    }

    // Spawn an exclusively reserved terminal bound to the verified target CWD.
    const created = await this.createInternal(
      {
        projectId: input.projectId,
        requestId: randomUUID(),
        title: input.title,
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        ...(input.target ? { target: input.target } : {}),
        ...(input.cols !== undefined ? { cols: input.cols } : {}),
        ...(input.rows !== undefined ? { rows: input.rows } : {}),
      },
      { reserveForScript: true },
    )
    if (!created.ok) return created

    const entry = this.terminals.get(created.value.id)
    if (!entry) {
      return {
        ok: false,
        error: { code: 'CONFLICT', message: 'Terminal closed before script could start.' },
      }
    }
    let committedWrite = false
    try {
      const postCreateAdmission = checkWorkspaceAdmission()
      if (!postCreateAdmission.ok) return postCreateAdmission
      if (
        postCreateAdmission.value.cwd !== initialAdmission.value.cwd ||
        postCreateAdmission.value.worktreeId !== initialAdmission.value.worktreeId ||
        entry.summary.cwd !== canonicalTargetCwd
      ) {
        return {
          ok: false,
          error: {
            code: 'CONFLICT',
            message: 'Target workspace changed while the terminal was starting.',
          },
        }
      }
      if (
        entry.closingPromise ||
        entry.summary.state !== 'running' ||
        entry.summary.hasActiveChild ||
        entry.workerFaulted ||
        entry.memoryExceeded
      ) {
        return {
          ok: false,
          error: { code: 'CONFLICT', message: 'Terminal session is not ready to accept input.' },
        }
      }
      const resolvedCmd = input.resolveCommand()
      if (!resolvedCmd.ok) return resolvedCmd
      const trimmed = resolvedCmd.value.trim()
      if (!trimmed || /[\0\r\n]/u.test(trimmed)) {
        return {
          ok: false,
          error: {
            code: 'VALIDATION',
            message: 'Script command must be a single line without null or newline characters.',
          },
        }
      }
      entry.scriptDispatchCooldownUntilMs = Date.now() + SCRIPT_DISPATCH_COOLDOWN_MS
      const written = entry.helper.writeInput(`${trimmed}\r`)
      if (!written) {
        entry.scriptDispatchCooldownUntilMs = 0
        return {
          ok: false,
          error: {
            code: 'RUNTIME_UNAVAILABLE',
            message: 'Terminal process pipe is unavailable; command was not written.',
          },
        }
      }
      committedWrite = true
      if (SCRIPT_CWD_CHANGE_RE.test(trimmed)) entry.cwdPotentiallyChanged = true
      this.activeByProject.set(entry.summary.projectId, entry.summary.id)
      return {
        ok: true,
        value: {
          terminal: entry.summary,
          reusedTerminal: false,
          executedCommand: trimmed,
        },
      }
    } finally {
      entry.scriptDispatchInFlight = false
      if (!committedWrite && this.terminals.get(entry.summary.id) === entry) {
        // Release exclusively spawned empty terminal if pre-write admission or version check failed.
        void this.shutdownEntry(entry, {
          force: true,
          graceMs: 0,
          deadlineMs: 1_000,
          reason: 'closed',
        }).catch(() => undefined)
      }
    }
  }

  private resolveTailWaiters(entry: ManagedTerminalEntry, forceAll = false): void {
    if (entry.pendingTailWaiters.length === 0) return
    const remaining: Array<{ targetSeq: number; resolve: () => void }> = []
    for (const waiter of entry.pendingTailWaiters) {
      if (forceAll || entry.ackedOutputSeq >= waiter.targetSeq) {
        waiter.resolve()
      } else {
        remaining.push(waiter)
      }
    }
    entry.pendingTailWaiters = remaining
  }

  private waitForOutputAck(entry: ManagedTerminalEntry, targetSeq: number): Promise<boolean> {
    if (entry.ackedOutputSeq >= targetSeq) return Promise.resolve(true)
    return new Promise((resolve) => {
      let settled = false
      const finish = (ok: boolean): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        entry.pendingTailWaiters = entry.pendingTailWaiters.filter((item) => item !== waiter)
        resolve(ok)
      }
      const waiter = {
        targetSeq,
        resolve: () => finish(entry.ackedOutputSeq >= targetSeq),
      }
      const timer = setTimeout(() => finish(false), WORKER_REQUEST_TIMEOUT_MS)
      entry.pendingTailWaiters.push(waiter)
    })
  }

  async readPlainTail(input: TerminalTailReadInput): Promise<RpcResult<TerminalTailReadResult>> {
    const entry = this.terminals.get(input.terminalId)
    if (!entry) {
      return {
        ok: false,
        error: { code: 'CONTEXT_UNAVAILABLE', message: 'Terminal session was not found.' },
      }
    }
    if (entry.workerFaulted || entry.memoryExceeded) {
      return {
        ok: false,
        error: { code: 'CONTEXT_UNAVAILABLE', message: 'Terminal output buffer is unavailable.' },
      }
    }
    if (!entry.workerCreated) {
      if (entry.enqueuedOutputSeq > 0 || entry.outputBufferDegraded) {
        return {
          ok: false,
          error: {
            code: 'CONTEXT_UNAVAILABLE',
            message: 'Terminal output buffer is recovering or unavailable.',
          },
        }
      }
      return {
        ok: true,
        value: {
          terminalId: input.terminalId,
          text: '',
          truncated: false,
          exitCode: entry.summary.exitCode ?? null,
        },
      }
    }

    const startEpoch = entry.summary.inputEpoch
    const targetSeq = entry.enqueuedOutputSeq
    if (entry.ackedOutputSeq < targetSeq) {
      const acked = await this.waitForOutputAck(entry, targetSeq)
      if (!acked) {
        return {
          ok: false,
          error: {
            code: 'CONTEXT_UNAVAILABLE',
            message: 'Timed out waiting for terminal output buffer to catch up.',
          },
        }
      }
    }
    if (
      this.disposed ||
      this.terminals.get(input.terminalId) !== entry ||
      entry.summary.inputEpoch !== startEpoch ||
      !entry.workerCreated ||
      entry.workerFaulted ||
      entry.memoryExceeded
    ) {
      return {
        ok: false,
        error: {
          code: 'CONTEXT_UNAVAILABLE',
          message: 'Terminal output buffer changed or became unavailable.',
        },
      }
    }
    const maxBytes = Math.min(
      MAX_PROJECT_SCRIPT_TAIL_BYTES,
      Math.max(256, Math.trunc(input.maxBytes ?? MAX_PROJECT_SCRIPT_TAIL_BYTES)),
    )
    try {
      const rawReply = await this.requestWorker('tail', {
        type: 'tail',
        terminalId: input.terminalId,
        maxBytes,
      })
      if (
        this.disposed ||
        this.terminals.get(input.terminalId) !== entry ||
        entry.summary.inputEpoch !== startEpoch ||
        !entry.workerCreated ||
        entry.workerFaulted ||
        entry.memoryExceeded
      ) {
        return {
          ok: false,
          error: {
            code: 'CONTEXT_UNAVAILABLE',
            message: 'Terminal output buffer changed while reading tail output.',
          },
        }
      }
      const replyText: unknown =
        rawReply && typeof rawReply === 'object' ? Reflect.get(rawReply, 'text') : undefined
      const replyTruncated: unknown =
        rawReply && typeof rawReply === 'object' ? Reflect.get(rawReply, 'truncated') : undefined
      if (typeof replyText !== 'string' || typeof replyTruncated !== 'boolean') {
        return {
          ok: false,
          error: { code: 'INTERNAL', message: 'Invalid terminal worker tail response.' },
        }
      }
      const tailDegraded =
        entry.outputBufferDegraded ||
        entry.outputFeedGapDetected ||
        entry.ackedOutputSeq < targetSeq
      return {
        ok: true,
        value: {
          terminalId: input.terminalId,
          text: replyText,
          truncated: replyTruncated || tailDegraded,
          exitCode: entry.summary.exitCode ?? null,
        },
      }
    } catch (error) {
      return {
        ok: false,
        error: {
          code: 'INTERNAL',
          message: error instanceof Error ? error.message : 'Could not read terminal tail output.',
        },
      }
    }
  }

  listBlockingProjectSummaries(projectId: string): TerminalQuitSummaryRow[] {
    return [...this.terminals.values()]
      .filter((entry) => entry.summary.projectId === projectId && isBlockingState(entry.summary))
      .slice(0, MAX_TOTAL_TERMINALS)
      .map((entry) => toQuitSummaryRow(entry.summary))
  }

  listBlockingWorktreeSummaries(worktreeId: string): TerminalQuitSummaryRow[] {
    return [...this.terminals.values()]
      .filter((entry) => entry.summary.worktreeId === worktreeId)
      .slice(0, MAX_TOTAL_TERMINALS)
      .map((entry) => toQuitSummaryRow(entry.summary))
  }

  hasActiveTerminalsForWorktree(worktreeId: string): boolean {
    return [...this.terminals.values()].some((entry) => entry.summary.worktreeId === worktreeId)
  }

  acquireWorktreeArchiveLock(worktreeId: string): () => void {
    const current = this.worktreeArchiveLockCounts.get(worktreeId) ?? 0
    this.worktreeArchiveLockCounts.set(worktreeId, current + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const nowCount = this.worktreeArchiveLockCounts.get(worktreeId) ?? 0
      if (nowCount <= 1) this.worktreeArchiveLockCounts.delete(worktreeId)
      else this.worktreeArchiveLockCounts.set(worktreeId, nowCount - 1)
    }
  }

  async closeWorktreeTerminals(worktreeId: string): Promise<{ closedAll: boolean }> {
    const targets = [...this.terminals.values()].filter(
      (entry) => entry.summary.worktreeId === worktreeId,
    )
    if (targets.length === 0) return { closedAll: true }
    const results = await Promise.all(
      targets.map((entry) =>
        this.shutdownEntry(entry, {
          force: true,
          graceMs: 0,
          deadlineMs: 3_800,
          reason: 'closed',
        }).catch(() => false),
      ),
    )
    return {
      closedAll: results.every(Boolean) && !this.hasActiveTerminalsForWorktree(worktreeId),
    }
  }

  private isWorktreeArchiveLocked(worktreeId: string): boolean {
    return (this.worktreeArchiveLockCounts.get(worktreeId) ?? 0) > 0
  }

  acquireProjectArchiveLock(projectId: string): () => void {
    const current = this.projectArchiveLockCounts.get(projectId) ?? 0
    this.projectArchiveLockCounts.set(projectId, current + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const nowCount = this.projectArchiveLockCounts.get(projectId) ?? 0
      if (nowCount <= 1) this.projectArchiveLockCounts.delete(projectId)
      else this.projectArchiveLockCounts.set(projectId, nowCount - 1)
    }
  }

  async releaseIdleProjectTerminals(projectId: string): Promise<void> {
    const idleExited = [...this.terminals.values()].filter(
      (entry) =>
        entry.summary.projectId === projectId &&
        entry.summary.state === 'exited' &&
        !entry.summary.hasActiveChild,
    )
    await Promise.all(
      idleExited.map((entry) =>
        this.shutdownEntry(entry, {
          force: true,
          deadlineMs: 500,
          reason: 'exited_cleaned',
        }).catch(() => undefined),
      ),
    )
  }

  async dispose(flushDeadlineAt?: number): Promise<TerminalDisposeSummary> {
    if (this.disposed) {
      return { unconfirmedCount: 0 }
    }
    this.disposed = true
    const deadlineAt = flushDeadlineAt ?? Date.now() + 4_000
    const entries = [...this.terminals.values()]
    // Enter drain state and close all direct renderer data ports immediately before awaiting PTY teardown
    // so paused backpressure can never block helper.stdout from delivering FRAME_EXIT.
    for (const entry of entries) {
      entry.suppressOutputPump = true
      entry.legacyVisible = false
      entry.legacyBackpressurePaused = false
      this.closeEntryDirectSubscriptions(entry)
      this.recomputeEntryVisibilityAndPressure(entry)
    }

    const outcomes = await Promise.all(
      entries.map(async (entry) => {
        const remainingMs = Math.max(400, deadlineAt - Date.now())
        const graceMs = Math.min(2_000, Math.max(0, remainingMs - 800))
        const confirmed = await this.shutdownEntry(entry, {
          force: false,
          graceMs,
          deadlineMs: remainingMs,
          reason: 'exited_cleaned',
        })
        return { entry, confirmed }
      }),
    )

    const unconfirmedCount = outcomes.filter((item) => !item.confirmed).length
    for (const entry of Array.from(this.terminals.values())) {
      this.closeEntryDirectSubscriptions(entry)
    }

    await this.terminateWorkerNow()
    return { unconfirmedCount }
  }

  private emitPortControlMessage(
    message: TerminalPortAttachResponse | TerminalPortRevokedEvent,
  ): void {
    try {
      this.options.onPortControlMessage?.(message)
    } catch {
      // Ignore late control emissions during teardown.
    }
  }

  private clearSubscriptionStallTimer(sub: DirectTerminalSubscription): void {
    if (sub.stallTimer !== undefined) {
      clearTimeout(sub.stallTimer)
      sub.stallTimer = undefined
    }
  }

  private armSubscriptionStallTimer(
    entry: ManagedTerminalEntry,
    sub: DirectTerminalSubscription,
  ): void {
    this.clearSubscriptionStallTimer(sub)
    const stallMs = this.options.directSubscriptionStallMs ?? DEFAULT_DIRECT_SUBSCRIPTION_STALL_MS
    sub.stallTimer = setTimeout(() => {
      sub.stallTimer = undefined
      if (this.disposed || sub.closed) return
      const liveEntry = this.terminals.get(entry.summary.id)
      const liveSub = liveEntry?.directSubscriptions.get(sub.subscriptionId)
      if (!liveEntry || liveSub !== sub || !liveSub.backpressurePaused) return
      this.detachSubscriptionPort({
        subscriptionId: sub.subscriptionId,
        terminalId: sub.terminalId,
        rendererRetained: true,
      })
      this.emitPortControlMessage(
        terminalPortRevokedEventSchema.parse({
          type: 'terminal.port.revoked.event',
          subscriptionId: sub.subscriptionId,
          terminalId: sub.terminalId,
          reason: 'stalled',
        }),
      )
    }, stallMs)
  }

  private closeDirectSubscription(sub: DirectTerminalSubscription): void {
    if (sub.closed) return
    sub.closed = true
    this.clearSubscriptionStallTimer(sub)
    try {
      sub.port.removeListener('message', sub.onMessage)
      sub.port.removeListener('close', sub.onClose)
    } catch {
      // Best-effort listener cleanup.
    }
    try {
      sub.port.close()
    } catch {
      // Ignore already-closed port.
    }
  }

  private closeEntryDirectSubscriptions(entry: ManagedTerminalEntry): string[] {
    const closedIds: string[] = []
    for (const [subId, sub] of Array.from(entry.directSubscriptions)) {
      entry.directSubscriptions.delete(subId)
      this.directSubscriptionToTerminal.delete(subId)
      this.closeDirectSubscription(sub)
      closedIds.push(subId)
    }
    return closedIds
  }

  private recomputeEntryVisibilityAndPressure(entry: ManagedTerminalEntry): void {
    const nextVisible = entry.legacyVisible || entry.directSubscriptions.size > 0
    let anyDirectPaused = false
    for (const sub of entry.directSubscriptions.values()) {
      if (sub.backpressurePaused) {
        anyDirectPaused = true
        break
      }
    }
    entry.visible = nextVisible
    entry.rendererRetained =
      entry.directSubscriptions.size > 0 || entry.legacyVisible || entry.explicitRetained
    entry.rendererBackpressurePaused =
      (entry.legacyVisible && entry.legacyBackpressurePaused) || anyDirectPaused
    this.updateHelperBackpressure(entry)
  }

  private syncWorkerVisibilityIfNeeded(entry: ManagedTerminalEntry): void {
    if (!entry.workerCreated || this.disposed) return
    if (
      entry.lastWorkerVisible === entry.visible &&
      entry.lastWorkerRetained === entry.rendererRetained
    ) {
      return
    }
    const visible = entry.visible
    const rendererRetained = entry.rendererRetained
    entry.lastWorkerVisible = visible
    entry.lastWorkerRetained = rendererRetained
    void this.requestWorker('set-visibility', {
      type: 'set-visibility',
      terminalId: entry.summary.id,
      visible,
      rendererRetained,
    }).catch(() => undefined)
  }

  private syncEntryVisibilityAndPressure(entry: ManagedTerminalEntry): void {
    this.recomputeEntryVisibilityAndPressure(entry)
    this.syncWorkerVisibilityIfNeeded(entry)
  }

  private isProjectArchiveLocked(projectId: string): boolean {
    return (this.projectArchiveLockCounts.get(projectId) ?? 0) > 0
  }

  private pruneRecentCreates(): void {
    const now = Date.now()
    for (const [key, item] of this.recentCreates) {
      if (item.expiresAt <= now) this.recentCreates.delete(key)
    }
  }

  private removeEntryFromRegistry(
    entry: ManagedTerminalEntry,
    reason: 'closed' | 'exited_cleaned',
  ): void {
    this.resolveTailWaiters(entry, true)
    this.closeEntryDirectSubscriptions(entry)
    this.terminals.delete(entry.summary.id)
    if (this.activeByProject.get(entry.summary.projectId) === entry.summary.id) {
      const next = [...this.terminals.values()].find(
        (item) => item.summary.projectId === entry.summary.projectId,
      )
      if (next) this.activeByProject.set(entry.summary.projectId, next.summary.id)
      else this.activeByProject.delete(entry.summary.projectId)
    }
    this.options.onStateEvent({
      kind: 'removed',
      terminalId: entry.summary.id,
      projectId: entry.summary.projectId,
      reason,
    })
  }

  private async shutdownEntry(
    entry: ManagedTerminalEntry,
    options: {
      force?: boolean
      graceMs?: number
      deadlineMs?: number
      reason?: 'closed' | 'exited_cleaned'
    },
  ): Promise<boolean> {
    if (entry.closingPromise) return entry.closingPromise
    const promise = (async () => {
      entry.summary = {
        ...entry.summary,
        state: 'closing',
      }
      this.emitStateUpsert(entry.summary)
      entry.startupAbort?.abort()
      if (entry.startupPromise) {
        await Promise.race([
          entry.startupPromise,
          new Promise<void>((resolveWait) => setTimeout(resolveWait, 300)),
        ])
      }
      const exit = await entry.helper.shutdown({
        ...(options.force !== undefined ? { force: options.force } : {}),
        ...(options.graceMs !== undefined ? { graceMs: options.graceMs } : {}),
        ...(options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
      })
      if (!exit.cleanupConfirmed) {
        const detail = exit.diagnostic ? ` (${exit.diagnostic})` : ''
        entry.summary = {
          ...entry.summary,
          state: 'unconfirmed',
          errorMessage: `Terminal process cleanup could not be confirmed yet.${detail}`.slice(
            0,
            300,
          ),
        }
        this.emitStateUpsert(entry.summary)
        return false
      }
      this.removeEntryFromRegistry(entry, options.reason ?? 'closed')
      await this.requestWorker('destroy', {
        type: 'destroy',
        terminalId: entry.summary.id,
      }).catch(() => undefined)
      await this.terminateWorkerIfIdle()
      return true
    })().finally(() => {
      entry.closingPromise = undefined
    })
    entry.closingPromise = promise
    return promise
  }

  private updateHelperBackpressure(entry: ManagedTerminalEntry): void {
    if (this.disposed || entry.suppressOutputPump) {
      entry.helper.resumeOutput()
      return
    }
    if (entry.memoryExceeded || entry.workerFaulted) {
      entry.helper.pauseOutput()
      return
    }
    const pendingWorkerBytes = entry.queuedOutputBytes + entry.inFlightFeedBytes
    const rendererPressurePaused = entry.visible && entry.rendererBackpressurePaused
    if (pendingWorkerBytes >= TERMINAL_FLOW_HIGH_WATERMARK_BYTES || rendererPressurePaused) {
      entry.helper.pauseOutput()
      return
    }
    if (pendingWorkerBytes <= TERMINAL_FLOW_LOW_WATERMARK_BYTES && !rendererPressurePaused) {
      entry.helper.resumeOutput()
    }
  }

  private pumpWorkerFeed(entry: ManagedTerminalEntry): void {
    while (
      entry.pendingOutputQueue.length > 0 &&
      entry.inFlightFeedCount < MAX_IN_FLIGHT_FEEDS_PER_TERMINAL &&
      !entry.workerFaulted &&
      !entry.memoryExceeded &&
      !this.disposed
    ) {
      let batchText = ''
      let batchBytes = 0
      let batchMaxSeq = 0
      while (entry.pendingOutputQueue.length > 0) {
        const next = entry.pendingOutputQueue[0]!
        if (batchBytes > 0 && batchBytes + next.utf8Bytes > MAX_TERMINAL_OUTPUT_CHUNK_BYTES) {
          break
        }
        entry.pendingOutputQueue.shift()
        entry.queuedOutputBytes = Math.max(0, entry.queuedOutputBytes - next.utf8Bytes)
        batchText += next.data
        batchBytes += next.utf8Bytes
        if (next.outputSeq !== undefined && next.outputSeq > batchMaxSeq) {
          batchMaxSeq = next.outputSeq
        }
        if (batchBytes >= MAX_TERMINAL_OUTPUT_CHUNK_BYTES) break
      }
      if (!batchText) break

      entry.inFlightFeedCount += 1
      entry.inFlightFeedBytes += batchBytes
      const feedTracker = { maxSeq: batchMaxSeq, settled: false }
      entry.inFlightFeeds.push(feedTracker)
      this.updateHelperBackpressure(entry)

      void this.requestWorker('feed', {
        type: 'feed',
        terminalId: entry.summary.id,
        data: batchText,
      })
        .then((reply) => {
          const parsed = parseWorkerFeedReply(reply)
          if (parsed) {
            feedTracker.settled = true
            // Advance ackedOutputSeq strictly contiguously so a failed earlier feed cannot be skipped.
            while (entry.inFlightFeeds.length > 0 && entry.inFlightFeeds[0]!.settled) {
              const done = entry.inFlightFeeds.shift()!
              if (done.maxSeq > entry.ackedOutputSeq) {
                entry.ackedOutputSeq = done.maxSeq
              }
            }
            entry.summary = {
              ...entry.summary,
              seq: Math.max(entry.summary.seq, parsed.seq),
              inputModes: parsed.inputModes,
            }
            if (parsed.resourceError) {
              entry.memoryExceeded = true
              entry.outputBufferDegraded = true
              entry.summary = {
                ...entry.summary,
                state: 'error',
                errorMessage: parsed.resourceError,
              }
              this.emitStateUpsert(entry.summary)
            }
            this.resolveTailWaiters(entry)
          } else {
            entry.outputFeedGapDetected = true
            entry.inFlightFeeds = entry.inFlightFeeds.filter((item) => item !== feedTracker)
            this.resolveTailWaiters(entry, true)
          }
          return undefined
        })
        .catch(() => {
          entry.outputFeedGapDetected = true
          entry.inFlightFeeds = entry.inFlightFeeds.filter((item) => item !== feedTracker)
          this.resolveTailWaiters(entry, true)
          // Worker exit recovery is coordinated in handleUnexpectedWorkerExit.
        })
        .finally(() => {
          entry.inFlightFeedCount = Math.max(0, entry.inFlightFeedCount - 1)
          entry.inFlightFeedBytes = Math.max(0, entry.inFlightFeedBytes - batchBytes)
          this.updateHelperBackpressure(entry)
          this.pumpWorkerFeed(entry)
        })
    }
  }

  private emitStateUpsert(summary: TerminalSummary): void {
    this.options.onStateEvent({ kind: 'upsert', terminal: summary })
  }

  private async ensureWorker(): Promise<Worker> {
    if (this.workerClosingPromise) {
      await this.workerClosingPromise
    }
    if (this.worker) return this.worker
    const worker = new Worker(join(__dirname, 'terminal-worker.js'))
    observeWorkerTraffic(
      worker,
      this.options.traffic,
      'utility-terminal.request',
      'terminal-utility.reply',
    )
    worker.on('message', (message: TerminalWorkerMessage) => {
      if (message.type === 'output') {
        for (const chunk of message.chunks) {
          const entry = this.terminals.get(chunk.terminalId)
          if (!entry) continue
          entry.summary = {
            ...entry.summary,
            seq: Math.max(entry.summary.seq, chunk.seq),
            inputModes: chunk.inputModes,
          }
          if (!entry.visible) continue
          const outputEvent: TerminalOutputEvent = {
            terminalId: chunk.terminalId,
            projectId: chunk.projectId,
            seq: chunk.seq,
            previousSeq: chunk.previousSeq,
            utf8Bytes: chunk.utf8Bytes,
            data: chunk.data,
          }
          if (entry.directSubscriptions.size > 0) {
            for (const sub of Array.from(entry.directSubscriptions.values())) {
              if (sub.closed) continue
              sub.sentTotalBytes += outputEvent.utf8Bytes
              const unackedBytes = sub.sentTotalBytes - sub.ackedTotalBytes
              if (!sub.backpressurePaused && unackedBytes >= TERMINAL_FLOW_HIGH_WATERMARK_BYTES) {
                sub.backpressurePaused = true
                this.armSubscriptionStallTimer(entry, sub)
                this.recomputeEntryVisibilityAndPressure(entry)
              }
              try {
                sub.port.postMessage(outputEvent)
              } catch {
                this.detachSubscriptionPort({
                  subscriptionId: sub.subscriptionId,
                  terminalId: entry.summary.id,
                  rendererRetained: true,
                })
                this.emitPortControlMessage(
                  terminalPortRevokedEventSchema.parse({
                    type: 'terminal.port.revoked.event',
                    subscriptionId: sub.subscriptionId,
                    terminalId: entry.summary.id,
                    reason: 'closed',
                  }),
                )
              }
            }
          }
          if (entry.legacyVisible) {
            this.options.onOutputEvent(outputEvent)
          }
        }
        return
      }
      if (message.type === 'query-reply') {
        const entry = this.terminals.get(message.terminalId)
        entry?.helper.writeInput(message.data)
        return
      }
      if (message.type === 'reply') {
        const pending = this.pendingWorkerRequests.get(message.id)
        if (!pending) return
        this.pendingWorkerRequests.delete(message.id)
        clearTimeout(pending.timer)
        if (message.ok) pending.resolve(message.value)
        else pending.reject(new Error(message.error))
      }
    })
    let workerExited = false
    worker.on('error', () => {
      // Prevent uncaught worker error propagation; single-settlement recovery runs on exit.
    })
    worker.once('exit', () => {
      if (workerExited) return
      workerExited = true
      const wasCurrent = this.worker === worker
      if (wasCurrent) this.worker = undefined
      for (const [id, pending] of this.pendingWorkerRequests) {
        this.pendingWorkerRequests.delete(id)
        clearTimeout(pending.timer)
        pending.reject(new Error('Terminal worker exited unexpectedly.'))
      }
      if (wasCurrent && !this.disposed && this.terminals.size > 0 && !this.workerClosingPromise) {
        this.handleUnexpectedWorkerExit()
      }
    })
    this.worker = worker
    return worker
  }

  private handleUnexpectedWorkerExit(): void {
    const affected = [...this.terminals.values()]
    for (const entry of affected) {
      entry.workerFaulted = true
      entry.workerCreated = false
      entry.outputBufferDegraded = true
      entry.inFlightFeeds.length = 0
      this.resolveTailWaiters(entry, true)
      entry.helper.pauseOutput()
      const closedSubIds = this.closeEntryDirectSubscriptions(entry)
      for (const subscriptionId of closedSubIds) {
        this.emitPortControlMessage(
          terminalPortRevokedEventSchema.parse({
            type: 'terminal.port.revoked.event',
            subscriptionId,
            terminalId: entry.summary.id,
            reason: 'worker_fault',
          }),
        )
      }
      entry.legacyBackpressurePaused = false
      this.recomputeEntryVisibilityAndPressure(entry)
      entry.summary = {
        ...entry.summary,
        inputEpoch: entry.summary.inputEpoch + 1,
        seq: 0,
      }
      this.emitStateUpsert(entry.summary)
    }

    if (this.workerRecoveryPromise) return
    this.workerRecoveryPromise = (async () => {
      await Promise.all(
        affected.map(async (entry) => {
          if (this.disposed || entry.summary.state === 'closing') return
          try {
            const recoveryCols = entry.summary.cols
            const recoveryRows = entry.summary.rows
            const recoveryVisible = entry.visible
            const recoveryRetained = entry.rendererRetained
            await this.requestWorker('create', {
              type: 'create',
              terminalId: entry.summary.id,
              projectId: entry.summary.projectId,
              cols: recoveryCols,
              rows: recoveryRows,
              visible: recoveryVisible,
              rendererRetained: recoveryRetained,
            })
            if (entry.summary.cols !== recoveryCols || entry.summary.rows !== recoveryRows) {
              await this.requestWorker('resize', {
                type: 'resize',
                terminalId: entry.summary.id,
                cols: entry.summary.cols,
                rows: entry.summary.rows,
              })
            }
            entry.workerCreated = true
            entry.lastWorkerVisible = recoveryVisible
            entry.lastWorkerRetained = recoveryRetained
            entry.workerFaulted = false
            this.syncEntryVisibilityAndPressure(entry)
            this.pumpWorkerFeed(entry)
          } catch {
            entry.summary = {
              ...entry.summary,
              state: 'error',
              errorMessage: 'Terminal buffer worker crashed; reopen or close this tab.',
            }
          }
          this.emitStateUpsert(entry.summary)
        }),
      )
    })().finally(() => {
      this.workerRecoveryPromise = undefined
    })
  }

  private async terminateWorkerIfIdle(): Promise<void> {
    if (this.terminals.size === 0 && this.worker) {
      await this.terminateWorkerNow()
    }
  }

  private async terminateWorkerNow(): Promise<void> {
    if (this.workerClosingPromise) {
      await this.workerClosingPromise
      return
    }
    const target = this.worker
    if (!target) return
    this.workerClosingPromise = (async () => {
      this.worker = undefined
      for (const [, pending] of this.pendingWorkerRequests) {
        clearTimeout(pending.timer)
        pending.reject(new Error('Terminal worker shutting down.'))
      }
      this.pendingWorkerRequests.clear()
      await target.terminate().catch(() => undefined)
    })().finally(() => {
      this.workerClosingPromise = undefined
    })
    await this.workerClosingPromise
  }

  private async requestWorker(
    _op: string,
    payload:
      | Omit<Extract<TerminalWorkerRequest, { type: 'create' }>, 'id'>
      | Omit<Extract<TerminalWorkerRequest, { type: 'set-visibility' }>, 'id'>
      | Omit<Extract<TerminalWorkerRequest, { type: 'feed' }>, 'id'>
      | Omit<Extract<TerminalWorkerRequest, { type: 'resize' }>, 'id'>
      | Omit<Extract<TerminalWorkerRequest, { type: 'snapshot' }>, 'id'>
      | Omit<Extract<TerminalWorkerRequest, { type: 'tail' }>, 'id'>
      | Omit<Extract<TerminalWorkerRequest, { type: 'destroy' }>, 'id'>,
  ): Promise<unknown> {
    const worker = await this.ensureWorker()
    const id = ++this.workerRequestSeq
    const packet: TerminalWorkerRequest = { ...payload, id }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingWorkerRequests.delete(id)
        reject(new Error('Terminal worker timed out.'))
      }, WORKER_REQUEST_TIMEOUT_MS)
      this.pendingWorkerRequests.set(id, { resolve, reject, timer })
      try {
        worker.postMessage(packet)
      } catch (error) {
        clearTimeout(timer)
        this.pendingWorkerRequests.delete(id)
        reject(
          error instanceof Error ? error : new Error('Failed to post message to terminal worker.'),
        )
      }
    })
  }
}

interface AppErrorPayload {
  code: 'RUNTIME_UNAVAILABLE' | 'WORKSPACE_BUSY'
  message: string
}

function parseInputModes(raw: unknown): TerminalInputModes | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const bracketedPaste = Reflect.get(raw, 'bracketedPaste')
  const applicationCursor = Reflect.get(raw, 'applicationCursor')
  if (typeof bracketedPaste !== 'boolean' || typeof applicationCursor !== 'boolean') {
    return undefined
  }
  return { bracketedPaste, applicationCursor }
}

function parseWorkerFeedReply(
  raw: unknown,
): { seq: number; inputModes: TerminalInputModes; resourceError?: string | undefined } | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const seq = Reflect.get(raw, 'seq')
  const inputModes = parseInputModes(Reflect.get(raw, 'inputModes'))
  const resourceError = Reflect.get(raw, 'resourceError')
  if (typeof seq !== 'number' || !inputModes) return undefined
  return {
    seq,
    inputModes,
    ...(typeof resourceError === 'string' ? { resourceError } : {}),
  }
}

function parseWorkerSnapshotReply(
  raw: unknown,
  currentSummary: TerminalSummary,
): TerminalSnapshotResult | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const kind = Reflect.get(raw, 'kind')
  const inputModes = parseInputModes(Reflect.get(raw, 'inputModes'))
  if (!inputModes) return undefined
  const terminal: TerminalSummary = { ...currentSummary, inputModes }

  if (kind === 'delta') {
    const fromSeq = Reflect.get(raw, 'fromSeq')
    const toSeq = Reflect.get(raw, 'toSeq')
    const rawChunks = Reflect.get(raw, 'chunks')
    if (typeof fromSeq !== 'number' || typeof toSeq !== 'number' || !Array.isArray(rawChunks)) {
      return undefined
    }
    const chunks = rawChunks.flatMap((item) => {
      if (!item || typeof item !== 'object') return []
      const seq = Reflect.get(item, 'seq')
      const previousSeq = Reflect.get(item, 'previousSeq')
      const data = Reflect.get(item, 'data')
      return typeof seq === 'number' && typeof previousSeq === 'number' && typeof data === 'string'
        ? [{ seq, previousSeq, data }]
        : []
    })
    return { kind: 'delta', terminal, fromSeq, toSeq, chunks }
  }

  if (kind === 'snapshot') {
    const snapshotVersion = Reflect.get(raw, 'snapshotVersion')
    const cols = Reflect.get(raw, 'cols')
    const rows = Reflect.get(raw, 'rows')
    const offset = Reflect.get(raw, 'offset')
    const totalBytes = Reflect.get(raw, 'totalBytes')
    const text = Reflect.get(raw, 'text')
    const nextOffset = Reflect.get(raw, 'nextOffset')
    if (
      typeof snapshotVersion !== 'number' ||
      typeof cols !== 'number' ||
      typeof rows !== 'number' ||
      typeof offset !== 'number' ||
      typeof totalBytes !== 'number' ||
      typeof text !== 'string' ||
      (nextOffset !== null && typeof nextOffset !== 'number')
    ) {
      return undefined
    }
    return {
      kind: 'snapshot',
      terminal,
      snapshotVersion,
      cols,
      rows,
      offset,
      totalBytes,
      text,
      nextOffset,
      inputModes,
    }
  }

  return undefined
}

function clampInt(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.floor(value)))
}
