import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'

export const CLAUDE_WAKE_LEASE_MS = 30_000
const MAX_TRACKED_WORK_ITEMS = 64
const MAX_TRACKED_WORK_BYTES = 64 * 1024
const MAX_ID_LENGTH = 1024
const MAX_RUN_ID_LENGTH = 256

export interface ClaudeTaskEntry {
  readonly taskId: string
  readonly runId?: string | undefined
}

export interface ClaudeNativeWorkHandoffState {
  readonly backgroundStartedAt?: string | undefined
  readonly tasks: readonly ClaudeTaskEntry[]
  readonly ambientTasks: readonly string[]
  readonly suppressedTaskIds: readonly string[]
  readonly observedRunIds: readonly string[]
  readonly hasBackgroundLevel: boolean
}

export interface ClaudeNativeWorkObservation {
  readonly tasksBecameEmpty: boolean
  readonly wakeNotification: 'eligible' | 'suppressed' | undefined
  readonly nonAmbientTaskStarted: boolean
  readonly reportableBackgroundObserved: boolean
}

function isAmbientTask(value: object): boolean {
  return Reflect.get(value, 'ambient') === true || Reflect.get(value, 'skip_transcript') === true
}

export function readBoundedRunId(value: unknown): {
  readonly value?: string | undefined
  readonly invalid: boolean
} {
  if (!value || typeof value !== 'object') return { invalid: false }
  const raw: unknown = Reflect.get(value, 'run_id') ?? Reflect.get(value, 'runId')
  if (raw === undefined) return { invalid: false }
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_RUN_ID_LENGTH) {
    return { invalid: true }
  }
  return { value: raw, invalid: false }
}

/**
 * Track the turn's background tasks and hooks together under a monotonic wake lease.
 * If the active set or its identifiers exceed their bounds, report `unconfirmed`.
 */
export class ClaudeNativeWork {
  private readonly hooks = new Set<string>()
  private readonly tasks = new Map<string, ClaudeTaskEntry>()
  private readonly ambientTasks = new Set<string>()
  private readonly foregroundTasks = new Set<string>()
  private readonly suppressedTaskIds = new Set<string>()
  private readonly observedRunIds = new Set<string>()
  private hasBackgroundLevel = false
  private unconfirmed = false
  private wakePendingCount = 0
  private wakeLeaseDeadlineMs: number | undefined
  private batchStartedAt: string | undefined

  constructor(
    private readonly now: () => number = () => performance.now(),
    private readonly wallNow: () => string = () => new Date().toISOString(),
  ) {}

  get backgroundStartedAt(): string | undefined {
    return this.batchStartedAt
  }

  get active(): boolean {
    return this.hooks.size > 0 || this.tasks.size > 0
  }

  get pending(): boolean {
    return this.unconfirmed || this.active || this.ambientTasks.size > 0
  }

  get isUnconfirmed(): boolean {
    return this.unconfirmed
  }

  get activeTaskCount(): number {
    return this.tasks.size
  }

  get hooksRunning(): boolean {
    return this.hooks.size > 0
  }

  get hasWakeCandidate(): boolean {
    return this.wakePendingCount > 0
  }

  get wakeLeaseActive(): boolean {
    return this.wakeLeaseDeadlineMs !== undefined && this.now() < this.wakeLeaseDeadlineMs
  }

  activeTaskInstances(): readonly ClaudeTaskEntry[] {
    return [...this.tasks.values()]
  }

  hasTask(taskId: string): boolean {
    return this.tasks.has(taskId)
  }

  hasObservedRunId(runId: string): boolean {
    return this.observedRunIds.has(runId)
  }

  exportHandoffState(): ClaudeNativeWorkHandoffState {
    return {
      backgroundStartedAt: this.batchStartedAt,
      tasks: [...this.tasks.values()],
      ambientTasks: [...this.ambientTasks],
      suppressedTaskIds: [...this.suppressedTaskIds],
      observedRunIds: [...this.observedRunIds],
      hasBackgroundLevel: this.hasBackgroundLevel,
    }
  }

  importHandoffState(state: ClaudeNativeWorkHandoffState): void {
    this.batchStartedAt = state.backgroundStartedAt
    this.hasBackgroundLevel = state.hasBackgroundLevel
    for (const entry of state.tasks) {
      this.tasks.set(entry.taskId, entry)
    }
    for (const id of state.ambientTasks) {
      this.ambientTasks.add(id)
    }
    for (const id of state.suppressedTaskIds) {
      this.suppressedTaskIds.add(id)
    }
    for (const id of state.observedRunIds) {
      this.rememberRunId(id)
    }
  }

  private rememberRunId(runId: string | undefined): void {
    if (runId && this.observedRunIds.size < MAX_TRACKED_WORK_ITEMS) {
      this.observedRunIds.add(runId)
    }
  }

  private addWakeCandidate(): void {
    if (this.wakePendingCount < MAX_TRACKED_WORK_ITEMS) {
      this.wakePendingCount += 1
    }
  }

  armWakeLease(durationMs = CLAUDE_WAKE_LEASE_MS): number {
    // A notification can be the first evidence of a task whose start was never observed.
    if (this.hasWakeCandidate) this.batchStartedAt ??= this.wallNow()
    const deadline = this.now() + durationMs
    this.wakeLeaseDeadlineMs = deadline
    return deadline
  }

  clearWakeCandidate(): void {
    this.wakePendingCount = 0
    this.wakeLeaseDeadlineMs = undefined
  }

  clearBatchStartedAtIfIdle(): void {
    if (!this.tasks.size && !this.hasWakeCandidate && !this.wakeLeaseActive && !this.unconfirmed)
      this.batchStartedAt = undefined
  }

  consumeWake(): void {
    this.wakePendingCount = Math.max(0, this.wakePendingCount - 1)
    if (this.wakePendingCount === 0) {
      this.wakeLeaseDeadlineMs = undefined
    }
  }

  resetForNextTurn(): void {
    this.batchStartedAt = undefined
    this.hooks.clear()
    this.tasks.clear()
    this.ambientTasks.clear()
    this.foregroundTasks.clear()
    this.suppressedTaskIds.clear()
    this.observedRunIds.clear()
    this.hasBackgroundLevel = false
    this.unconfirmed = false
    this.wakePendingCount = 0
    this.wakeLeaseDeadlineMs = undefined
  }

  private budgetUsage(): { count: number; bytes: number } {
    let bytes = 0
    for (const id of this.hooks) bytes += Buffer.byteLength(id)
    for (const entry of this.tasks.values()) {
      bytes += Buffer.byteLength(entry.taskId) + (entry.runId ? Buffer.byteLength(entry.runId) : 0)
    }
    for (const id of this.ambientTasks) bytes += Buffer.byteLength(id)
    for (const id of this.foregroundTasks) bytes += Buffer.byteLength(id)
    const count =
      this.hooks.size + this.tasks.size + this.ambientTasks.size + this.foregroundTasks.size
    return { count, bytes }
  }

  private canAdmit(alreadyPresent: boolean, value: string, extraBytes = 0): boolean {
    if (!value || value.length > MAX_ID_LENGTH) return false
    const usage = this.budgetUsage()
    const nextCount = alreadyPresent ? usage.count : usage.count + 1
    const nextBytes = usage.bytes + (alreadyPresent ? 0 : Buffer.byteLength(value) + extraBytes)
    return nextCount <= MAX_TRACKED_WORK_ITEMS && nextBytes <= MAX_TRACKED_WORK_BYTES
  }

  observe(message: SDKMessage, stopPending = false): ClaudeNativeWorkObservation {
    const empty: ClaudeNativeWorkObservation = {
      tasksBecameEmpty: false,
      wakeNotification: undefined,
      nonAmbientTaskStarted: false,
      reportableBackgroundObserved: false,
    }
    if (message.type !== 'system') return empty

    const hadNonAmbientTasks = this.tasks.size > 0
    let reclassifiedAsAmbient = false
    let nonAmbientTaskStarted = false
    let reportableBackgroundObserved = false
    let wakeNotification: 'eligible' | 'suppressed' | undefined

    if (message.subtype === 'hook_started') {
      if (!this.canAdmit(this.hooks.has(message.hook_id), message.hook_id)) {
        this.unconfirmed = true
      } else {
        this.hooks.add(message.hook_id)
      }
    } else if (message.subtype === 'hook_response') {
      this.hooks.delete(message.hook_id)
    } else if (message.subtype === 'background_tasks_changed') {
      this.hasBackgroundLevel = true
      if (message.tasks.length > MAX_TRACKED_WORK_ITEMS) {
        this.unconfirmed = true
        return empty
      }
      const nextTasks = new Map<string, ClaudeTaskEntry>()
      const nextAmbient = new Set<string>()
      let count = this.hooks.size
      let bytes = 0
      for (const id of this.hooks) bytes += Buffer.byteLength(id)
      for (const task of message.tasks) {
        const parsedRun = readBoundedRunId(task)
        if (!task.task_id || task.task_id.length > MAX_ID_LENGTH || parsedRun.invalid) {
          this.unconfirmed = true
          return empty
        }
        if (isAmbientTask(task)) {
          if (nextTasks.has(task.task_id)) {
            this.unconfirmed = true
            return empty
          }
          if (!nextAmbient.has(task.task_id)) {
            count += 1
            bytes += Buffer.byteLength(task.task_id)
            nextAmbient.add(task.task_id)
          }
        } else {
          if (nextAmbient.has(task.task_id)) {
            this.unconfirmed = true
            return empty
          }
          if (!nextTasks.has(task.task_id)) {
            count += 1
            bytes +=
              Buffer.byteLength(task.task_id) +
              (parsedRun.value ? Buffer.byteLength(parsedRun.value) : 0)
            nextTasks.set(task.task_id, { taskId: task.task_id, runId: parsedRun.value })
            this.rememberRunId(parsedRun.value)
          }
        }
        if (count > MAX_TRACKED_WORK_ITEMS || bytes > MAX_TRACKED_WORK_BYTES) {
          this.unconfirmed = true
          return empty
        }
      }
      for (const [taskId, entry] of nextTasks) {
        const prev = this.tasks.get(taskId)
        if (!prev || prev.runId !== entry.runId) nonAmbientTaskStarted = true
        this.foregroundTasks.delete(taskId)
        this.suppressedTaskIds.delete(taskId)
      }
      for (const id of nextAmbient) this.foregroundTasks.delete(id)
      for (const previousId of this.tasks.keys()) {
        if (nextAmbient.has(previousId)) reclassifiedAsAmbient = true
        else if (!nextTasks.has(previousId) && !this.suppressedTaskIds.delete(previousId))
          this.addWakeCandidate()
      }
      this.tasks.clear()
      this.ambientTasks.clear()
      for (const [id, entry] of nextTasks) this.tasks.set(id, entry)
      for (const id of nextAmbient) this.ambientTasks.add(id)
      if (this.tasks.size > 0) reportableBackgroundObserved = true
      if (this.tasks.size === 0) this.suppressedTaskIds.clear()
    } else if (message.subtype === 'task_notification') {
      const taskId =
        typeof message.task_id === 'string' &&
        message.task_id.length > 0 &&
        message.task_id.length <= MAX_ID_LENGTH
          ? message.task_id
          : ''
      const parsedRun = readBoundedRunId(message)
      if (parsedRun.invalid) {
        this.unconfirmed = true
        return empty
      }
      this.rememberRunId(parsedRun.value)
      if (taskId) {
        this.foregroundTasks.delete(taskId)
        if (!this.hasBackgroundLevel) {
          this.tasks.delete(taskId)
          this.ambientTasks.delete(taskId)
        }
      }
      if (isAmbientTask(message) || message.status === 'stopped') {
        wakeNotification = 'suppressed'
        if (
          taskId &&
          this.tasks.has(taskId) &&
          this.suppressedTaskIds.size < MAX_TRACKED_WORK_ITEMS
        ) {
          this.suppressedTaskIds.add(taskId)
        }
      } else {
        wakeNotification = 'eligible'
        this.addWakeCandidate()
        reportableBackgroundObserved = true
      }
    } else if (message.subtype === 'task_started') {
      const parsedRun = readBoundedRunId(message)
      if (!message.task_id || message.task_id.length > MAX_ID_LENGTH || parsedRun.invalid) {
        this.unconfirmed = true
        return empty
      }
      const ambient = isAmbientTask(message)
      if (Reflect.get(message, 'is_backgrounded') === false && !ambient) {
        if (!this.tasks.has(message.task_id) && !this.ambientTasks.has(message.task_id)) {
          if (!this.canAdmit(this.foregroundTasks.has(message.task_id), message.task_id)) {
            this.unconfirmed = true
          } else {
            this.foregroundTasks.add(message.task_id)
          }
        }
        return empty
      }
      this.foregroundTasks.delete(message.task_id)
      if (ambient) {
        if (!this.hasBackgroundLevel) {
          if (
            this.tasks.has(message.task_id) ||
            !this.canAdmit(this.ambientTasks.has(message.task_id), message.task_id)
          ) {
            this.unconfirmed = true
          } else {
            this.ambientTasks.add(message.task_id)
          }
        }
      } else {
        this.rememberRunId(parsedRun.value)
        if (!this.hasBackgroundLevel) {
          reportableBackgroundObserved = true
          nonAmbientTaskStarted = true
          const extra = parsedRun.value ? Buffer.byteLength(parsedRun.value) : 0
          if (
            this.ambientTasks.has(message.task_id) ||
            !this.canAdmit(this.tasks.has(message.task_id), message.task_id, extra)
          ) {
            this.unconfirmed = true
          } else {
            this.tasks.set(message.task_id, { taskId: message.task_id, runId: parsedRun.value })
          }
        } else if (this.tasks.has(message.task_id)) {
          reportableBackgroundObserved = true
        }
      }
    } else if (message.subtype === 'task_updated') {
      const status = message.patch.status ?? ''
      const isTerminal = ['completed', 'failed', 'killed'].includes(status)
      const promoted = Reflect.get(message.patch, 'is_backgrounded') === true
      const parsedRun = readBoundedRunId(message)
      const patchRun =
        parsedRun.value === undefined && !parsedRun.invalid
          ? readBoundedRunId(message.patch)
          : parsedRun
      if (patchRun.invalid) {
        this.unconfirmed = true
        return empty
      }
      if (isAmbientTask(message) || isAmbientTask(message.patch)) {
        // A late update for a previous run must not hide a resumed task.
        const currentRun = this.tasks.get(message.task_id)?.runId
        if (currentRun && patchRun.value && currentRun !== patchRun.value) return empty
        reclassifiedAsAmbient = this.tasks.delete(message.task_id)
        const tracked = this.foregroundTasks.delete(message.task_id) || reclassifiedAsAmbient
        if (isTerminal && !this.hasBackgroundLevel) this.ambientTasks.delete(message.task_id)
        else if (tracked) this.ambientTasks.add(message.task_id)
      } else if (this.foregroundTasks.has(message.task_id)) {
        if (isTerminal || promoted) this.foregroundTasks.delete(message.task_id)
        if (promoted) {
          reportableBackgroundObserved = true
          if (!isTerminal) {
            nonAmbientTaskStarted = true
            if (!this.hasBackgroundLevel) {
              const extra = patchRun.value ? Buffer.byteLength(patchRun.value) : 0
              if (!this.canAdmit(this.tasks.has(message.task_id), message.task_id, extra)) {
                this.unconfirmed = true
              } else {
                this.tasks.set(message.task_id, { taskId: message.task_id, runId: patchRun.value })
              }
            }
          } else if (status !== 'killed') {
            this.addWakeCandidate()
          }
        }
      } else if (isTerminal && !this.hasBackgroundLevel) {
        const wasNonAmbient = this.tasks.delete(message.task_id)
        this.ambientTasks.delete(message.task_id)
        if (wasNonAmbient && status !== 'killed') {
          this.addWakeCandidate()
        }
      }
    }

    // An empty task set may still be awaiting a wake or a Stop receipt.
    if (nonAmbientTaskStarted) this.batchStartedAt ??= this.wallNow()
    if (reclassifiedAsAmbient && !stopPending) this.clearBatchStartedAtIfIdle()
    return {
      tasksBecameEmpty: hadNonAmbientTasks && this.tasks.size === 0,
      wakeNotification,
      nonAmbientTaskStarted,
      reportableBackgroundObserved,
    }
  }
}
