import {
  MessageChannelMain,
  utilityProcess,
  type MessagePortMain,
  type UtilityProcess,
} from 'electron'
import { dirname, join, resolve } from 'node:path'

import type { LogicalIpcTrafficCollector } from '@pact/shared/logical-ipc-traffic'

import {
  AGY_STORAGE_MAX_WORKING_BYTES,
  AGY_STORAGE_MAX_OPERATION_DEADLINE_MS,
  AGY_STORAGE_IDENTITY_IDLE_TTL_MS,
  agyStorageReleaseRequestSchema,
  agyStorageReleaseResponseSchema,
  agyStorageRetireRequestSchema,
  agyStorageWorkerClosedEventSchema,
  type AgyStorageWorkerKey,
  agyStorageCancelRequestSchema,
  agyStorageClosedEventSchema,
  agyStorageInitMessageSchema,
  agyStorageOpenRequestSchema,
  agyStorageOpenResponseSchema,
  type AgyStorageAction,
  type AgyStorageJobKey,
  type AgyStorageOpenErrorCode,
  type AgyStorageOpenRequest,
} from '@pact/contracts'

const MAX_AGY_STORAGE_WORKERS = 8
const KILL_GRACE_MS = 2_000
const MAX_RETIRED_GENERATIONS = 64

const SAFE_STORAGE_CHILD_ENV_KEYS = [
  'ANTIGRAVITY_GEMINI_DIR',
  'PACT_AGY_APP_DATA_DIR',
  'HOME',
  'USERPROFILE',
  'TMPDIR',
  'TEMP',
  'TMP',
  'SystemRoot',
  'WINDIR',
  'SystemDrive',
  'LOCALAPPDATA',
  'APPDATA',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
] as const

export interface AgyStorageSourceProcess {
  postMessage(message: unknown, transfer?: MessagePortMain[]): void
}

export interface AgyStorageOperationsOptions {
  readonly isPackaged?: boolean
  readonly maxWorkers?: number
  readonly maxTotalWorkingBytes?: number
  readonly nativeMode?: 'packaged' | 'development'
  readonly nativeDir?: string
  readonly createChannel?: () => { port1: MessagePortMain; port2: MessagePortMain }
}

// One entry per PID, including idle and stopping workers. Only the lease fields rotate.
interface ActiveAgyStorageJob {
  readonly workerKey: AgyStorageWorkerKey | undefined
  idle: boolean
  id: string
  jobKey: AgyStorageJobKey
  readonly action: AgyStorageAction
  admittedDeadlineAt: number
  readonly source: AgyStorageSourceProcess
  isSourceCurrent: () => boolean
  readonly child: UtilityProcess
  readonly workingBytes: number
  port1: MessagePortMain
  port2: MessagePortMain
  spawned: boolean
  electronExited: boolean
  finalized: boolean
  exitCode: number | null
  port1Transferred: boolean
  port2Transferred: boolean
  openOkSent: boolean
  openErrorSent: boolean
  stopping: boolean
  timedOut: boolean
  cancelled: boolean
  faultType: string | undefined
  deadline: ReturnType<typeof setTimeout> | undefined
  forceTimer: ReturnType<typeof setTimeout> | undefined
  readonly physical: Promise<void>
  readonly resolvePhysical: () => void
}

function formatJobKeyId(jobKey: AgyStorageJobKey): string {
  return `${jobKey.generation}:${jobKey.requestId}`
}

function detectNativeMode(
  childScriptPath: string,
  options?: Pick<AgyStorageOperationsOptions, 'isPackaged' | 'nativeMode'>,
): 'packaged' | 'development' {
  const authoritativePackaged =
    options?.isPackaged === true ||
    childScriptPath.includes('.asar') ||
    (typeof __dirname === 'string' && __dirname.includes('.asar'))
  if (authoritativePackaged) return 'packaged'
  if (options?.nativeMode) return options.nativeMode
  const envMode = process.env['PACT_AGY_NATIVE_MODE']?.trim()
  if (envMode === 'packaged' || envMode === 'development') return envMode
  return 'development'
}

function resolveNativeDir(
  mode: 'packaged' | 'development',
  childScriptPath: string,
  override?: string,
): string {
  if (override && override.trim().length > 0) return resolve(override)
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: unknown }).resourcesPath
  if (mode === 'packaged') {
    if (typeof resourcesPath === 'string' && resourcesPath.length > 0) {
      return resolve(join(resourcesPath, 'native'))
    }
    return resolve(dirname(childScriptPath), '../../native')
  }
  const envDir = process.env['PACT_AGY_NATIVE_DIR']?.trim()
  if (envDir && envDir.length > 0) return resolve(envDir)
  return resolve(dirname(childScriptPath), '../../native')
}

function buildSanitizedChildEnv(
  nativeMode: 'packaged' | 'development',
  nativeDir: string,
): Record<string, string> {
  // Always populate fixed non-sensitive entries so Electron never treats env as empty
  // (Electron 44.3.0 inherits the full parent process environment when env is `{}`).
  const env: Record<string, string> = {
    PACT_AGY_STORAGE_CHILD: '1',
    PACT_AGY_NATIVE_MODE: nativeMode,
    PACT_AGY_NATIVE_DIR: nativeDir,
  }
  for (const key of SAFE_STORAGE_CHILD_ENV_KEYS) {
    const value = process.env[key]
    if (value) env[key] = value
  }
  return env
}

function closePortQuietly(port: MessagePortMain): void {
  try {
    port.close()
  } catch {
    /* Closing an already-closed or transferred port is best-effort. */
  }
}

/**
 * Main-process supervisor for isolated Antigravity storage child processes.
 *
 * Main owns ONLY child startup (`utilityProcess.fork`), per-job `MessageChannelMain` plumbing,
 * bounded `deadlineAt` enforcement, cancellation, Utility generation isolation, and confirmed
 * OS PID exit (`agy-storage.closed.event`). Business payloads travel strictly over the dedicated
 * Utility <-> Child `MessagePort` pair and are NEVER relayed or inspected by Main.
 */
export class AgyStorageOperations {
  private readonly jobs = new Map<string, ActiveAgyStorageJob>()
  private readonly sourceGenerations = new Map<AgyStorageSourceProcess, string>()
  private readonly retiredGenerations = new Set<string>()
  private readonly maxWorkers: number
  private readonly maxTotalWorkingBytes: number
  private readonly nativeMode: 'packaged' | 'development'
  private readonly nativeDir: string
  private readonly createChannel: () => { port1: MessagePortMain; port2: MessagePortMain }
  private traffic: LogicalIpcTrafficCollector | undefined
  private disposed = false

  constructor(
    private readonly childScriptPath: string,
    options?: AgyStorageOperationsOptions,
  ) {
    this.maxWorkers = Math.max(
      1,
      Math.min(MAX_AGY_STORAGE_WORKERS, options?.maxWorkers ?? MAX_AGY_STORAGE_WORKERS),
    )
    const hardByteCap = this.maxWorkers * AGY_STORAGE_MAX_WORKING_BYTES
    this.maxTotalWorkingBytes = Math.min(
      hardByteCap,
      Math.max(AGY_STORAGE_MAX_WORKING_BYTES, options?.maxTotalWorkingBytes ?? hardByteCap),
    )
    this.nativeMode = detectNativeMode(childScriptPath, options)
    this.nativeDir = resolveNativeDir(this.nativeMode, childScriptPath, options?.nativeDir)
    this.createChannel = options?.createChannel ?? (() => new MessageChannelMain())
  }

  configureTraffic(traffic: LogicalIpcTrafficCollector | undefined): void {
    this.traffic = traffic
  }

  get activeCount(): number {
    return this.jobs.size
  }

  activeWorkingBytes(): number {
    let total = 0
    for (const job of this.jobs.values()) total += job.workingBytes
    return total
  }

  /**
   * Consumes Utility <-> Main `agy-storage.*` control packets. Returns `true` when the message
   * belongs to the `agy-storage.*` namespace (whether accepted or rejected).
   */
  receive(
    source: AgyStorageSourceProcess,
    message: unknown,
    isSourceCurrent: () => boolean,
  ): boolean {
    if (
      typeof message !== 'object' ||
      message === null ||
      !('type' in message) ||
      typeof message.type !== 'string' ||
      !message.type.startsWith('agy-storage.')
    ) {
      return false
    }

    if (message.type === 'agy-storage.open.request') {
      const parsed = agyStorageOpenRequestSchema.safeParse(message)
      if (!parsed.success) {
        this.traffic?.invalidate('unvalidated_message')
        return true
      }
      this.traffic?.record('utility-main.control', 'control', parsed.data)
      if (!isSourceCurrent()) return true
      this.handleOpenRequest(source, parsed.data, isSourceCurrent)
      return true
    }

    if (message.type === 'agy-storage.release.request') {
      const parsed = agyStorageReleaseRequestSchema.safeParse(message)
      if (!parsed.success) {
        this.traffic?.invalidate('unvalidated_message')
        return true
      }
      this.traffic?.record('utility-main.control', 'control', parsed.data)
      const { workerKey, jobKey } = parsed.data
      const worker = this.jobs.get(formatJobKeyId(jobKey))
      const ok = Boolean(
        worker &&
        worker.source === source &&
        isSourceCurrent() &&
        worker.workerKey?.workerId === workerKey.workerId &&
        workerKey.generation === jobKey.generation &&
        worker.openOkSent &&
        !worker.idle &&
        !worker.stopping &&
        !this.disposed &&
        Date.now() < worker.admittedDeadlineAt,
      )
      if (ok && worker) {
        clearTimeout(worker.deadline)
        worker.idle = true
        worker.deadline = setTimeout(() => {
          if (worker.idle && worker.jobKey.requestId === jobKey.requestId)
            this.stopJob(worker, false, false)
        }, AGY_STORAGE_IDENTITY_IDLE_TTL_MS)
        worker.deadline.unref()
      }
      const response = agyStorageReleaseResponseSchema.parse({
        type: 'agy-storage.release.response',
        workerKey,
        jobKey,
        ok,
      })
      try {
        source.postMessage(response)
        this.traffic?.record('main-utility.control', 'control', response)
      } catch {
        this.traffic?.invalidate('transport_error')
        if (ok && worker) this.stopJob(worker, false, true)
      }
      return true
    }
    if (message.type === 'agy-storage.retire.request') {
      const parsed = agyStorageRetireRequestSchema.safeParse(message)
      if (!parsed.success) {
        this.traffic?.invalidate('unvalidated_message')
        return true
      }
      this.traffic?.record('utility-main.control', 'control', parsed.data)
      const { workerKey, reason } = parsed.data
      const worker = this.identityWorker(source, workerKey.generation)
      if (worker?.workerKey?.workerId === workerKey.workerId) {
        this.stopJob(worker, reason === 'timeout', reason !== 'timeout')
      }
      return true
    }

    if (message.type === 'agy-storage.cancel.request') {
      const parsed = agyStorageCancelRequestSchema.safeParse(message)
      if (!parsed.success) {
        this.traffic?.invalidate('unvalidated_message')
        return true
      }
      this.traffic?.record('utility-main.control', 'control', parsed.data)
      const job = this.jobs.get(formatJobKeyId(parsed.data.jobKey))
      if (!job || job.source !== source || job.idle) return true
      this.stopJob(job, parsed.data.reason === 'timeout', parsed.data.reason !== 'timeout')
      return true
    }

    this.traffic?.invalidate('unvalidated_message')
    return true
  }

  /**
   * Terminates all storage children started by a departing or replaced Utility generation while
   * preserving their slot accounting until confirmed OS PID exit.
   */
  cancelSource(source: AgyStorageSourceProcess): void {
    const generation = this.sourceGenerations.get(source)
    if (generation) {
      this.sourceGenerations.delete(source)
      this.retireGeneration(generation)
    }
    for (const job of this.jobs.values()) {
      if (job.source === source) {
        this.stopJob(job, false, true)
      }
    }
  }

  async settlement(deadlinePerformanceNow?: number): Promise<boolean> {
    if (this.jobs.size === 0) return true
    const allExited = Promise.all([...this.jobs.values()].map((job) => job.physical)).then(
      () => true,
    )
    if (deadlinePerformanceNow === undefined) return allExited
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        allExited,
        new Promise<boolean>((resolveTimer) => {
          timer = setTimeout(
            () => resolveTimer(false),
            Math.max(0, deadlinePerformanceNow - performance.now()),
          )
        }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  reopen(): void {
    this.disposed = false
  }

  async dispose(): Promise<void> {
    this.disposed = true
    const current = [...this.jobs.values()]
    for (const job of current) {
      this.stopJob(job, false, true)
    }
    await Promise.all(current.map((job) => job.physical))
  }

  private retireGeneration(generation: string): void {
    if (this.retiredGenerations.has(generation)) return
    if (this.retiredGenerations.size >= MAX_RETIRED_GENERATIONS) {
      const oldest = this.retiredGenerations.values().next().value
      if (oldest !== undefined) this.retiredGenerations.delete(oldest)
    }
    this.retiredGenerations.add(generation)
  }

  private identityWorker(
    source: AgyStorageSourceProcess,
    generation: string,
  ): ActiveAgyStorageJob | undefined {
    for (const worker of this.jobs.values()) {
      if (
        worker.source === source &&
        worker.jobKey.generation === generation &&
        worker.action === 'read-agy-trajectory-identity'
      )
        return worker
    }
    return undefined
  }

  private handleOpenRequest(
    source: AgyStorageSourceProcess,
    request: AgyStorageOpenRequest,
    isSourceCurrent: () => boolean,
  ): void {
    const { jobKey, action, deadlineAt } = request
    if (this.disposed) {
      this.sendOpenError(source, jobKey, 'DISPOSED', 'Antigravity storage manager is closing.')
      return
    }

    if (this.retiredGenerations.has(jobKey.generation)) {
      this.sendOpenError(
        source,
        jobKey,
        'GENERATION_MISMATCH',
        'Storage request belongs to a retired Utility generation.',
      )
      return
    }
    const existingGeneration = this.sourceGenerations.get(source)
    if (existingGeneration && existingGeneration !== jobKey.generation) {
      this.sendOpenError(
        source,
        jobKey,
        'GENERATION_MISMATCH',
        'Storage request generation disagrees with the active Utility generation.',
      )
      return
    }
    for (const [otherSource, otherGen] of this.sourceGenerations) {
      if (otherSource !== source && otherGen === jobKey.generation) {
        this.sendOpenError(
          source,
          jobKey,
          'GENERATION_MISMATCH',
          'Storage request generation belongs to another Utility process.',
        )
        return
      }
    }
    this.sourceGenerations.set(source, jobKey.generation)

    const jobId = formatJobKeyId(jobKey)
    if (this.jobs.has(jobId)) {
      this.sendOpenError(source, jobKey, 'INVALID_REQUEST', 'Duplicate storage job key.')
      return
    }

    const now = Date.now()
    if (deadlineAt <= now) {
      this.sendOpenError(
        source,
        jobKey,
        'TIMEOUT',
        'Antigravity storage request deadline already expired.',
      )
      return
    }
    const remainingMs = Math.min(AGY_STORAGE_MAX_OPERATION_DEADLINE_MS, deadlineAt - now)
    const admittedDeadlineAt = now + remainingMs

    const existing =
      action === 'read-agy-trajectory-identity'
        ? this.identityWorker(source, jobKey.generation)
        : undefined
    if (
      existing &&
      (!request.workerKey ||
        existing.workerKey?.workerId !== request.workerKey.workerId ||
        !existing.idle ||
        existing.stopping)
    ) {
      this.sendOpenError(
        source,
        jobKey,
        'CAPACITY_EXCEEDED',
        'Antigravity identity worker is unavailable.',
      )
      return
    }
    // A warm open racing idle expiry must never resurrect a retired key and staging directory.
    if (!existing && request.reuseOnly) {
      this.sendOpenError(
        source,
        jobKey,
        'GENERATION_MISMATCH',
        'Antigravity identity worker already exited.',
      )
      return
    }
    // Always charge the full 128 MiB per active storage child regardless of peer-declared bytes.
    const chargedWorkingBytes = AGY_STORAGE_MAX_WORKING_BYTES
    if (
      !existing &&
      (this.jobs.size >= this.maxWorkers ||
        this.activeWorkingBytes() + chargedWorkingBytes > this.maxTotalWorkingBytes)
    ) {
      this.sendOpenError(
        source,
        jobKey,
        'CAPACITY_EXCEEDED',
        'Antigravity isolated storage worker capacity is full.',
      )
      return
    }

    let port1: MessagePortMain
    let port2: MessagePortMain
    try {
      const channel = this.createChannel()
      port1 = channel.port1
      port2 = channel.port2
    } catch {
      this.sendOpenError(
        source,
        jobKey,
        'SPAWN_FAILED',
        'Antigravity isolated storage channel could not be created.',
      )
      return
    }

    if (existing) {
      clearTimeout(existing.deadline)
      this.jobs.delete(existing.id)
      existing.id = jobId
      existing.jobKey = jobKey
      existing.admittedDeadlineAt = admittedDeadlineAt
      existing.isSourceCurrent = isSourceCurrent
      existing.idle = false
      existing.port1 = port1
      existing.port2 = port2
      existing.port1Transferred = false
      existing.port2Transferred = false
      existing.openOkSent = false
      this.jobs.set(jobId, existing)
      this.armDeadline(existing)
      this.transferLease(existing)
      return
    }
    let child: UtilityProcess
    try {
      child = utilityProcess.fork(this.childScriptPath, [], {
        env: buildSanitizedChildEnv(this.nativeMode, this.nativeDir),
        stdio: 'pipe',
        serviceName: 'Pact Antigravity Storage',
      })
    } catch {
      closePortQuietly(port1)
      closePortQuietly(port2)
      this.sendOpenError(
        source,
        jobKey,
        'SPAWN_FAILED',
        'Antigravity isolated storage child process could not start.',
      )
      return
    }

    const physical = Promise.withResolvers<void>()
    const job: ActiveAgyStorageJob = {
      id: jobId,
      workerKey: request.workerKey,
      idle: false,
      jobKey,
      action,
      admittedDeadlineAt,
      source,
      isSourceCurrent,
      child,
      workingBytes: chargedWorkingBytes,
      port1,
      port2,
      spawned: false,
      electronExited: false,
      finalized: false,
      exitCode: null,
      port1Transferred: false,
      port2Transferred: false,
      openOkSent: false,
      openErrorSent: false,
      stopping: false,
      timedOut: false,
      cancelled: false,
      faultType: undefined,
      deadline: undefined,
      forceTimer: undefined,
      physical: physical.promise,
      resolvePhysical: physical.resolve,
    }
    this.jobs.set(jobId, job)

    // Register error listener immediately after fork so V8 fatal errors in the child never
    // trigger an uncaught EventEmitter exception in Main.
    child.on('error', (type: unknown) => {
      if (typeof type === 'string' && type.length > 0) {
        job.faultType = type.slice(0, 64)
      }
      if (!job.electronExited && !job.finalized) {
        this.stopJob(job, false, false)
      }
    })

    this.armDeadline(job)

    child.once('exit', (code: number) => {
      job.electronExited = true
      job.exitCode = typeof code === 'number' && Number.isSafeInteger(code) ? code : null
      this.finalizeJob(job)
    })

    child.once('spawn', () => {
      job.spawned = true
      child.stdout?.resume()
      child.stderr?.resume()
      if (job.finalized || job.stopping || !job.isSourceCurrent()) {
        if (!job.port1Transferred) closePortQuietly(job.port1)
        if (!job.port2Transferred) closePortQuietly(job.port2)
        try {
          child.kill()
        } catch {
          /* Owned child kill is best-effort; retain slot until child exit settles. */
        }
        return
      }
      this.transferLease(job)
    })
  }

  private armDeadline(job: ActiveAgyStorageJob): void {
    const id = job.id
    job.deadline = setTimeout(
      () => {
        if (job.id !== id || job.idle) return
        job.deadline = undefined
        this.stopJob(job, true, false)
      },
      Math.max(0, job.admittedDeadlineAt - Date.now()),
    )
  }

  private transferLease(job: ActiveAgyStorageJob): void {
    const { child, jobKey, port1, port2, source } = job
    if (Date.now() >= job.admittedDeadlineAt) {
      this.stopJob(job, true, false)
      return
    }
    const initMsg = agyStorageInitMessageSchema.parse({
      ...(job.workerKey ? { workerKey: job.workerKey, reusable: true } : {}),
      type: 'init',
      jobKey,
      action: job.action,
      deadlineAt: job.admittedDeadlineAt,
    })
    try {
      child.postMessage(initMsg, [port2])
      job.port2Transferred = true
    } catch {
      closePortQuietly(port1)
      closePortQuietly(port2)
      this.traffic?.invalidate('transport_error')
      this.stopJob(job, false, true)
      return
    }
    const openOk = agyStorageOpenResponseSchema.parse({
      type: 'agy-storage.open.response',
      ok: true,
      jobKey,
    })
    try {
      source.postMessage(openOk, [port1])
      job.port1Transferred = true
      job.openOkSent = true
      this.traffic?.record('main-utility.control', 'control', openOk)
    } catch {
      closePortQuietly(port1)
      this.traffic?.invalidate('transport_error')
      this.stopJob(job, false, true)
    }
  }

  private finalizeJob(job: ActiveAgyStorageJob): void {
    if (job.finalized) return
    job.finalized = true
    if (job.deadline !== undefined) {
      clearTimeout(job.deadline)
      job.deadline = undefined
    }
    if (job.forceTimer !== undefined) {
      clearTimeout(job.forceTimer)
      job.forceTimer = undefined
    }
    this.jobs.delete(job.id)
    if (!job.port1Transferred) closePortQuietly(job.port1)
    if (!job.port2Transferred) closePortQuietly(job.port2)

    if (job.workerKey) {
      if (job.isSourceCurrent()) {
        if (!job.openOkSent && !job.openErrorSent) this.sendStartupOpenError(job)
        const closed = agyStorageWorkerClosedEventSchema.parse({
          type: 'agy-storage.worker.closed.event',
          workerKey: job.workerKey,
          ...(!job.idle ? { jobKey: job.jobKey } : {}),
          exitCode: job.exitCode,
          signal: null,
          timedOut: job.timedOut,
          cancelled: job.cancelled,
        })
        try {
          job.source.postMessage(closed)
          this.traffic?.record('main-utility.control', 'control', closed)
        } catch {
          this.traffic?.invalidate('transport_error')
        }
      }
    } else if (job.openOkSent) {
      if (job.isSourceCurrent()) {
        const closedEvent = agyStorageClosedEventSchema.parse({
          type: 'agy-storage.closed.event',
          jobKey: job.jobKey,
          exitCode: job.exitCode,
          signal: null,
          timedOut: job.timedOut,
          cancelled: job.cancelled,
        })
        try {
          job.source.postMessage(closedEvent)
          this.traffic?.record('main-utility.control', 'control', closedEvent)
        } catch {
          this.traffic?.invalidate('transport_error')
          /* Departed Utility cannot receive closed events. */
        }
      }
    } else if (!job.openErrorSent && job.isSourceCurrent()) {
      this.sendStartupOpenError(job)
    }

    job.resolvePhysical()
  }

  private sendStartupOpenError(job: ActiveAgyStorageJob): void {
    if (job.openOkSent || job.openErrorSent) return
    job.openErrorSent = true
    const errorCode: AgyStorageOpenErrorCode = job.timedOut
      ? 'TIMEOUT'
      : job.cancelled
        ? 'CANCELLED'
        : 'SPAWN_FAILED'
    const errorMessage = job.timedOut
      ? 'Antigravity storage child timed out before startup.'
      : job.cancelled
        ? 'Antigravity storage child was cancelled before startup.'
        : 'Antigravity storage child exited before completing startup.'
    this.sendOpenError(job.source, job.jobKey, errorCode, errorMessage, job.workerKey)
  }

  private sendOpenError(
    source: AgyStorageSourceProcess,
    jobKey: AgyStorageJobKey,
    code: AgyStorageOpenErrorCode,
    message: string,
    workerKey?: AgyStorageWorkerKey,
  ): void {
    const packet = agyStorageOpenResponseSchema.parse({
      type: 'agy-storage.open.response',
      ok: false,
      ...(workerKey ? { workerKey } : {}),
      jobKey,
      code,
      message,
    })
    try {
      source.postMessage(packet)
      this.traffic?.record('main-utility.control', 'control', packet)
    } catch {
      this.traffic?.invalidate('transport_error')
      /* Departed Utility cannot receive open error responses. */
    }
  }

  private stopJob(job: ActiveAgyStorageJob, timedOut: boolean, cancelled: boolean): void {
    if (timedOut) job.timedOut = true
    if (cancelled) job.cancelled = true
    if (job.finalized || !this.jobs.has(job.id)) return
    if (!job.spawned && !job.openOkSent && !job.openErrorSent) {
      // Reply logically immediately while retaining physical job tracking until child exit settles.
      if (!job.port1Transferred) closePortQuietly(job.port1)
      if (!job.port2Transferred) closePortQuietly(job.port2)
      if (job.isSourceCurrent()) {
        this.sendStartupOpenError(job)
      }
    }
    if (job.stopping) return
    job.stopping = true
    if (job.deadline !== undefined) {
      clearTimeout(job.deadline)
      job.deadline = undefined
    }
    try {
      job.child.kill()
    } catch {
      /* Keep slot ownership until child.once('exit') settles; retry owned kill on grace timer. */
    }
    if (job.finalized || job.electronExited || !this.jobs.has(job.id)) return
    job.forceTimer = setTimeout(() => {
      job.forceTimer = undefined
      if (job.finalized || job.electronExited) return
      try {
        job.child.kill()
      } catch {
        /* Never signal raw numeric PIDs or finalize before child.once('exit'). */
      }
    }, KILL_GRACE_MS)
  }
}
