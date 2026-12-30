import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'

export const CLAUDE_WAKE_LEASE_MS = 30_000
const MAX_TRACKED_WORK_ITEMS = 64
const MAX_TRACKED_WORK_BYTES = 64 * 1024
const MAX_OBSERVED_RUN_IDS = 256
const MAX_OBSERVED_RUN_ID_BYTES = 32 * 1024
const MAX_ID_LENGTH = 1024
const MAX_RUN_ID_LENGTH = 256

export interface ClaudeTaskEntry {
  readonly taskId: string
  readonly runId?: string | undefined
}

export interface ClaudeNativeWorkHandoffState {
  readonly backgroundStartedAt?: string | undefined
  readonly hooks: readonly string[]
  readonly promotions: readonly ClaudeTaskEntry[]
  readonly observedReportableTask: boolean
  readonly tasks: readonly ClaudeTaskEntry[]
  readonly ambientTasks: readonly string[]
  readonly suppressedTaskIds: readonly string[]
  readonly pendingWakeRunIds: readonly string[]
  readonly disappearedTasks: readonly ClaudeTaskEntry[]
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
  observedReportableTask = false
  private inheritedWakeCount = 0
  private readonly promotions = new Map<string, string>()
  private readonly hooks = new Set<string>()
  private readonly tasks = new Map<string, ClaudeTaskEntry>()
  private readonly ambientTasks = new Set<string>()
  private readonly foregroundTasks = new Map<string, string | undefined>()
  private readonly suppressedTaskIds = new Set<string>()
  private readonly observedRunIds = new Set<string>()
  private hasBackgroundLevel = false
  private unconfirmed = false
  private observedRunIdBytes = 0
  // An empty string preserves the FIFO position of a notification without a run ID.
  private readonly pendingWakeRunIds: string[] = []
  private readonly disappearedTasks = new Map<string, string | undefined>()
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
    return this.pendingWakeRunIds.length > 0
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
    if (!this.observedRunIds.has(runId)) return false
    this.rememberRunId(runId)
    return true
  }

  exportHandoffState(): ClaudeNativeWorkHandoffState {
    return {
      backgroundStartedAt: this.batchStartedAt,
      hooks: [...this.hooks],
      promotions: [...this.promotions].map(([taskId, runId]) => ({ taskId, runId })),
      observedReportableTask: this.observedReportableTask,
      tasks: [...this.tasks.values()],
      ambientTasks: [...this.ambientTasks],
      suppressedTaskIds: [...this.suppressedTaskIds],
      pendingWakeRunIds: [...this.pendingWakeRunIds],
      disappearedTasks: [...this.disappearedTasks].map(([taskId, runId]) => ({ taskId, runId })),
      observedRunIds: [...this.observedRunIds],
      hasBackgroundLevel: this.hasBackgroundLevel,
    }
  }

  importHandoffState(state: ClaudeNativeWorkHandoffState): void {
    this.resetForNextTurn()
    if (
      state.tasks.length +
        state.ambientTasks.length +
        state.hooks.length +
        state.promotions.length >
        MAX_TRACKED_WORK_ITEMS ||
      state.suppressedTaskIds.length > MAX_TRACKED_WORK_ITEMS ||
      state.disappearedTasks.length > MAX_TRACKED_WORK_ITEMS ||
      state.pendingWakeRunIds.length > MAX_TRACKED_WORK_ITEMS ||
      state.observedRunIds.length > MAX_OBSERVED_RUN_IDS
    ) {
      this.unconfirmed = true
      return
    }
    this.observedReportableTask = state.observedReportableTask
    for (const id of state.hooks) {
      if (!this.canAdmit(false, id)) {
        this.unconfirmed = true
        return
      }
      this.hooks.add(id)
    }
    for (const { taskId, runId } of state.promotions) {
      if (
        !runId ||
        readBoundedRunId({ runId }).invalid ||
        !this.canAdmit(false, taskId, Buffer.byteLength(runId))
      ) {
        this.unconfirmed = true
        return
      }
      this.promotions.set(taskId, runId)
      this.rememberRunId(runId)
    }
    this.batchStartedAt = state.backgroundStartedAt
    this.hasBackgroundLevel = state.hasBackgroundLevel
    for (const entry of state.tasks) {
      if (
        readBoundedRunId(entry).invalid ||
        !this.canAdmit(false, entry.taskId, Buffer.byteLength(entry.runId ?? ''))
      ) {
        this.unconfirmed = true
        return
      }
      this.tasks.set(entry.taskId, entry)
    }
    for (const id of state.ambientTasks) {
      if (!this.canAdmit(false, id)) {
        this.unconfirmed = true
        return
      }
      this.ambientTasks.add(id)
    }
    for (const id of state.suppressedTaskIds) {
      if (this.tasks.has(id)) this.suppressedTaskIds.add(id)
    }
    for (const entry of state.disappearedTasks) {
      if (!entry.taskId || entry.taskId.length > MAX_ID_LENGTH || readBoundedRunId(entry).invalid) {
        this.unconfirmed = true
        return
      }
      this.disappearedTasks.set(entry.taskId, entry.runId)
    }
    for (const id of state.pendingWakeRunIds) this.addWakeCandidate(id)
    this.inheritedWakeCount = this.pendingWakeRunIds.length
    for (const task of this.tasks.values()) this.rememberRunId(task.runId)
    // Replaying in insertion order restores recency after pinning the live identities.
    for (const id of state.observedRunIds) this.rememberRunId(id)
  }

  private rememberRunId(runId: string | undefined): void {
    if (!runId) return
    if (runId.length > MAX_RUN_ID_LENGTH) {
      this.unconfirmed = true
      return
    }
    if (!this.observedRunIds.delete(runId)) this.observedRunIdBytes += Buffer.byteLength(runId)
    this.observedRunIds.add(runId)
    if (
      this.observedRunIds.size <= MAX_OBSERVED_RUN_IDS &&
      this.observedRunIdBytes <= MAX_OBSERVED_RUN_ID_BYTES
    )
      return

    const pinned = new Set([...this.pendingWakeRunIds, ...this.promotions.values()])
    for (const task of this.tasks.values()) if (task.runId) pinned.add(task.runId)
    for (const id of this.observedRunIds) {
      if (pinned.has(id)) continue
      this.observedRunIds.delete(id)
      this.observedRunIdBytes -= Buffer.byteLength(id)
      if (
        this.observedRunIds.size <= MAX_OBSERVED_RUN_IDS &&
        this.observedRunIdBytes <= MAX_OBSERVED_RUN_ID_BYTES
      )
        return
    }
    // Never keep an over-budget history or claim a complete observation after losing a pin.
    this.unconfirmed = true
    this.observedRunIds.delete(runId)
    this.observedRunIdBytes -= Buffer.byteLength(runId)
  }

  private addWakeCandidate(runId?: string): void {
    if (runId && this.pendingWakeRunIds.includes(runId)) {
      this.rememberRunId(runId)
      return
    }
    if (
      this.pendingWakeRunIds.length >= MAX_TRACKED_WORK_ITEMS ||
      (runId && runId.length > MAX_RUN_ID_LENGTH)
    ) {
      this.rememberRunId(runId)
      this.unconfirmed = true
      return
    }
    this.pendingWakeRunIds.push(runId ?? '')
    this.rememberRunId(runId)
  }

  armWakeLease(durationMs = CLAUDE_WAKE_LEASE_MS): number {
    // A notification can be the first evidence of a task whose start was never observed.
    if (this.hasWakeCandidate) this.batchStartedAt ??= this.wallNow()
    const deadline = this.now() + durationMs
    this.wakeLeaseDeadlineMs = deadline
    return deadline
  }

  clearForegroundWakeCandidates(): void {
    if (!this.inheritedWakeCount) this.clearWakeCandidate()
    else this.pendingWakeRunIds.length = this.inheritedWakeCount
  }

  clearWakeCandidate(): void {
    this.inheritedWakeCount = 0
    this.pendingWakeRunIds.length = 0
    this.disappearedTasks.clear()
    this.wakeLeaseDeadlineMs = undefined
  }

  clearBatchStartedAtIfIdle(): void {
    if (!this.tasks.size && !this.hasWakeCandidate && !this.wakeLeaseActive && !this.unconfirmed)
      this.batchStartedAt = undefined
  }

  consumeAbsorbedWake(originRunId: string): void {
    this.consumeWake(originRunId)
  }

  consumeWake(originRunId?: string): void {
    // Only an unidentified result may consume the oldest notification.
    const remove = originRunId ? this.pendingWakeRunIds.indexOf(originRunId) : 0
    if (remove < 0) return
    if (remove < this.inheritedWakeCount) this.inheritedWakeCount--
    this.pendingWakeRunIds.splice(remove, 1)
    if (!this.hasWakeCandidate) this.wakeLeaseDeadlineMs = undefined
  }

  resetForNextTurn(): void {
    this.batchStartedAt = undefined
    this.observedReportableTask = false
    this.promotions.clear()
    this.hooks.clear()
    this.tasks.clear()
    this.ambientTasks.clear()
    this.foregroundTasks.clear()
    this.suppressedTaskIds.clear()
    this.observedRunIds.clear()
    this.hasBackgroundLevel = false
    this.unconfirmed = false
    this.observedRunIdBytes = 0
    this.clearWakeCandidate()
  }

  private budgetUsage(): { count: number; bytes: number } {
    let bytes = 0
    for (const id of this.hooks) bytes += Buffer.byteLength(id)
    for (const entry of this.tasks.values()) {
      bytes += Buffer.byteLength(entry.taskId) + (entry.runId ? Buffer.byteLength(entry.runId) : 0)
    }
    for (const id of this.ambientTasks) bytes += Buffer.byteLength(id)
    for (const [id, runId] of this.foregroundTasks)
      bytes += Buffer.byteLength(id) + Buffer.byteLength(runId ?? '')
    for (const [id, runId] of this.promotions)
      bytes += Buffer.byteLength(id) + Buffer.byteLength(runId)
    const count =
      this.promotions.size +
      this.hooks.size +
      this.tasks.size +
      this.ambientTasks.size +
      this.foregroundTasks.size
    return { count, bytes }
  }

  private canAdmit(alreadyPresent: boolean, value: string, extraBytes = 0): boolean {
    if (!value || value.length > MAX_ID_LENGTH) return false
    const usage = this.budgetUsage()
    const nextCount = alreadyPresent ? usage.count : usage.count + 1
    const nextBytes = usage.bytes + (alreadyPresent ? 0 : Buffer.byteLength(value)) + extraBytes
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
            const runId =
              parsedRun.value ??
              this.tasks.get(task.task_id)?.runId ??
              this.promotions.get(task.task_id) ??
              this.foregroundTasks.get(task.task_id)
            count += 1
            bytes += Buffer.byteLength(task.task_id) + Buffer.byteLength(runId ?? '')
            nextTasks.set(task.task_id, { taskId: task.task_id, runId })
          }
        }
        if (count > MAX_TRACKED_WORK_ITEMS || bytes > MAX_TRACKED_WORK_BYTES) {
          this.unconfirmed = true
          return empty
        }
      }
      for (const [id, runId] of this.foregroundTasks) {
        if (nextTasks.has(id) || nextAmbient.has(id)) continue
        count++
        bytes += Buffer.byteLength(id) + Buffer.byteLength(runId ?? '')
      }
      if (count > MAX_TRACKED_WORK_ITEMS || bytes > MAX_TRACKED_WORK_BYTES) {
        this.unconfirmed = true
        return empty
      }
      // A promotion supplies identity only until this authoritative level.
      this.promotions.clear()
      for (const [taskId, entry] of nextTasks) {
        const prev = this.tasks.get(taskId)
        if (!prev || prev.runId !== entry.runId) {
          nonAmbientTaskStarted = true
          this.suppressedTaskIds.delete(taskId)
          this.disappearedTasks.delete(taskId)
        }
        this.foregroundTasks.delete(taskId)
      }
      for (const id of nextAmbient) this.foregroundTasks.delete(id)
      for (const [id, entry] of this.tasks) {
        if (nextTasks.has(id)) continue
        const notified = this.suppressedTaskIds.delete(id)
        if (nextAmbient.has(id)) reclassifiedAsAmbient = true
        else if (!notified) {
          // The matching task_notification may arrive after this level snapshot.
          if (this.disappearedTasks.size >= MAX_TRACKED_WORK_ITEMS)
            this.disappearedTasks.delete(this.disappearedTasks.keys().next().value!)
          this.disappearedTasks.set(id, entry.runId)
          this.addWakeCandidate(entry.runId)
        }
      }
      this.tasks.clear()
      this.ambientTasks.clear()
      for (const [id, entry] of nextTasks) this.tasks.set(id, entry)
      for (const entry of nextTasks.values()) this.rememberRunId(entry.runId)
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
      const tracked = this.tasks.get(taskId)
      const prior = this.disappearedTasks.get(taskId)
      const disappeared =
        this.disappearedTasks.has(taskId) &&
        (!prior || !parsedRun.value || prior === parsedRun.value)
      const runId = parsedRun.value ?? tracked?.runId ?? this.promotions.get(taskId) ?? prior
      const current = !tracked?.runId || !runId || tracked.runId === runId
      const notified = current && this.suppressedTaskIds.has(taskId)
      if (disappeared) this.disappearedTasks.delete(taskId)
      if (taskId && current) {
        this.foregroundTasks.delete(taskId)
        this.promotions.delete(taskId)
        if (!this.hasBackgroundLevel) {
          this.tasks.delete(taskId)
          this.ambientTasks.delete(taskId)
        } else if (tracked) {
          // A notification seen first accounts for the eventual level disappearance.
          this.suppressedTaskIds.add(taskId)
        }
      }
      if (isAmbientTask(message) || message.status === 'stopped') {
        wakeNotification = 'suppressed'
      } else {
        wakeNotification = 'eligible'
        if (disappeared || notified) {
          // Level snapshots may omit the run ID supplied by a later notification.
          if (disappeared && !prior && runId) {
            const anonymous = this.pendingWakeRunIds.indexOf('')
            if (anonymous >= 0) this.pendingWakeRunIds[anonymous] = runId
          }
          this.rememberRunId(runId)
        } else {
          this.addWakeCandidate(runId)
        }
        reportableBackgroundObserved = true
      }
    } else if (message.subtype === 'task_started') {
      const parsedRun = readBoundedRunId(message)
      if (!message.task_id || message.task_id.length > MAX_ID_LENGTH || parsedRun.invalid) {
        this.unconfirmed = true
        return empty
      }
      this.promotions.delete(message.task_id)
      this.disappearedTasks.delete(message.task_id)
      const ambient = isAmbientTask(message)
      if (Reflect.get(message, 'is_backgrounded') === false && !ambient) {
        if (!this.tasks.has(message.task_id) && !this.ambientTasks.has(message.task_id)) {
          const previous = this.foregroundTasks.get(message.task_id)
          const extra = Buffer.byteLength(parsedRun.value ?? '') - Buffer.byteLength(previous ?? '')
          if (!this.canAdmit(this.foregroundTasks.has(message.task_id), message.task_id, extra)) {
            this.unconfirmed = true
          } else {
            this.foregroundTasks.set(message.task_id, parsedRun.value)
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
        if (!this.hasBackgroundLevel) {
          reportableBackgroundObserved = true
          nonAmbientTaskStarted = true
          const previous = this.tasks.get(message.task_id)?.runId
          const extra = Buffer.byteLength(parsedRun.value ?? '') - Buffer.byteLength(previous ?? '')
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
        this.rememberRunId(parsedRun.value)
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
        const tracked =
          this.promotions.delete(message.task_id) ||
          this.foregroundTasks.delete(message.task_id) ||
          reclassifiedAsAmbient
        if (isTerminal && !this.hasBackgroundLevel) this.ambientTasks.delete(message.task_id)
        else if (tracked) this.ambientTasks.add(message.task_id)
      } else if (this.foregroundTasks.has(message.task_id)) {
        const effectiveRunId = patchRun.value ?? this.foregroundTasks.get(message.task_id)
        if (isTerminal || promoted) this.foregroundTasks.delete(message.task_id)
        else if (patchRun.value) {
          const extra =
            Buffer.byteLength(patchRun.value) -
            Buffer.byteLength(this.foregroundTasks.get(message.task_id) ?? '')
          if (!this.canAdmit(true, message.task_id, extra)) this.unconfirmed = true
          else this.foregroundTasks.set(message.task_id, patchRun.value)
        }
        if (promoted) {
          reportableBackgroundObserved = true
          if (!isTerminal) {
            nonAmbientTaskStarted = true
            if (this.hasBackgroundLevel) {
              if (effectiveRunId) {
                if (!this.canAdmit(false, message.task_id, Buffer.byteLength(effectiveRunId)))
                  this.unconfirmed = true
                else this.promotions.set(message.task_id, effectiveRunId)
              }
            } else {
              const extra = Buffer.byteLength(effectiveRunId ?? '')
              if (!this.canAdmit(this.tasks.has(message.task_id), message.task_id, extra)) {
                this.unconfirmed = true
              } else {
                this.tasks.set(message.task_id, { taskId: message.task_id, runId: effectiveRunId })
              }
            }
          }
          if (isTerminal && status !== 'killed') this.addWakeCandidate(effectiveRunId)
          else this.rememberRunId(effectiveRunId)
        }
      } else {
        const task = this.tasks.get(message.task_id)
        if (task && patchRun.value) {
          if (task.runId && task.runId !== patchRun.value) {
            this.rememberRunId(patchRun.value)
            return empty
          }
          if (!task.runId) {
            if (!this.canAdmit(true, task.taskId, Buffer.byteLength(patchRun.value))) {
              this.unconfirmed = true
              return empty
            }
            this.tasks.set(task.taskId, { taskId: task.taskId, runId: patchRun.value })
          }
          this.rememberRunId(patchRun.value)
        }
        if (isTerminal && !this.hasBackgroundLevel) {
          this.tasks.delete(message.task_id)
          this.ambientTasks.delete(message.task_id)
          if (task && status !== 'killed') this.addWakeCandidate(patchRun.value ?? task.runId)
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
