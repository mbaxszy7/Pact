import type {
  IpcTraffic,
  IpcTrafficCategory,
  IpcTrafficIssue,
  IpcTrafficOwnerSnapshot,
  IpcTrafficMeasurement,
} from '@pact/contracts/ipc-traffic'

import {
  IPC_TRAFFIC_UNIT,
  IPC_TRAFFIC_OWNER_CATEGORIES,
  IPC_TRAFFIC_ISSUES,
  IPC_TRAFFIC_COVERAGE,
  IPC_UUID_PATTERN,
} from '@pact/contracts/channels'

import { measureLogicalPayloadBytes, type LogicalPayloadProfile } from './logical-payload-bytes.js'

const LIMITS = { maxBytes: 128 * 1024 * 1024, maxNodes: 262_144, maxDepth: 64 }
const MAX_MESSAGES = 1_000_000
function exact(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).every((key) => keys.includes(key))
  )
}

function count(n: unknown, max = Number.MAX_SAFE_INTEGER): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && n <= max
}

function isOwner(value: unknown): value is IpcTrafficOwnerSnapshot['owner'] {
  return typeof value === 'string' && Object.hasOwn(IPC_TRAFFIC_OWNER_CATEGORIES, value)
}

function isIssue(value: unknown): value is IpcTrafficIssue {
  return typeof value === 'string' && (IPC_TRAFFIC_ISSUES as readonly string[]).includes(value)
}

export function isIpcTrafficMeasurement(value: unknown): value is IpcTrafficMeasurement {
  return (
    exact(value, ['complete', 'jsonBytes', 'binaryBytes', 'totalBytes', 'reason']) &&
    count(value.jsonBytes, LIMITS.maxBytes) &&
    count(value.binaryBytes, LIMITS.maxBytes) &&
    count(value.totalBytes, LIMITS.maxBytes) &&
    value.totalBytes === value.jsonBytes + value.binaryBytes &&
    (value.complete === true
      ? value.reason === undefined
      : value.complete === false && isIssue(value.reason))
  )
}

/** The E2E alias is generated internally by a credential-free, owned fixture. It never enables
 * packaged observation; Main independently requires a nonpackaged app and canonical data root. */
export function hasLogicalIpcFixtureNonce(
  environment: Readonly<Record<string, string | undefined>>,
): boolean {
  return (
    environment.NODE_ENV === 'test' && /^[a-f\d]{64}$/u.test(environment.PACT_E2E_IPC_NONCE ?? '')
  )
}
const emptyCounts = () => ({
  messages: 0,
  incompleteMessages: 0,
  jsonBytes: 0,
  binaryBytes: 0,
  totalBytes: 0,
})

/** Existing transport owns this optional counter for one process/context lifetime. No timers,
 * callbacks, DTOs or unbounded keys are retained. <=11 fixed owners x two lanes, <=19 issues,
 * <=1,000,000 observations and <=64 transport epochs. Byte totals are safe integers. Limits
 * bound observation only; incomplete measurements leave business delivery and budgets unchanged.
 */
export class LogicalIpcTrafficCollector {
  private readonly counters: IpcTrafficOwnerSnapshot['counters']
  private readonly issues = new Set<IpcTrafficIssue>()
  private transportEpoch = 1
  private messages = 0
  private totalBytes = 0
  private disposed = false
  private startedTransports = 0
  private settledTransports = 0
  private activeTransports = 0
  private highWaterTransports = 0
  readonly owner: IpcTrafficOwnerSnapshot['owner']
  private readonly epoch: string | null

  constructor(owner: IpcTrafficOwnerSnapshot['owner'], epoch: string | null) {
    this.owner = owner
    this.epoch = epoch
    this.counters = IPC_TRAFFIC_OWNER_CATEGORIES[owner].map((category) => ({
      category,
      business: emptyCounts(),
      control: emptyCounts(),
    }))
    if (
      epoch === null ||
      !/^[a-f\d]{8}-[a-f\d]{4}-[1-8][a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/iu.test(epoch)
    )
      this.issues.add('invalid_epoch')
  }

  invalidate(issue: IpcTrafficIssue): void {
    this.issues.add(isIssue(issue) ? issue : 'unknown_category')
  }

  advanceTransportEpoch(): void {
    if (this.disposed) this.invalidate('disposed')
    else if (this.transportEpoch >= 64) this.invalidate('epoch_limit')
    else this.transportEpoch += 1
  }

  /** Only actual exit/fulfilled Node Worker.terminate may call this receipt. */
  beginTransport(): () => void {
    if (this.startedTransports >= MAX_MESSAGES || this.activeTransports >= 64) {
      this.invalidate('counter_overflow')
      return () => undefined
    }
    this.startedTransports += 1
    this.activeTransports += 1
    this.highWaterTransports = Math.max(this.highWaterTransports, this.activeTransports)
    let settled = false
    return () => {
      if (settled) return
      settled = true
      this.settledTransports += 1
      this.activeTransports -= 1
    }
  }

  /** Call only after contract validation or the actual structured-clone receive seam, once per hop. */
  record(category: IpcTrafficCategory, lane: 'business' | 'control', payload: unknown): void {
    if (this.disposed || this.messages >= MAX_MESSAGES) {
      this.invalidate(this.disposed ? 'disposed' : 'counter_overflow')
      return
    }
    this.recordMeasurement(category, lane, logicalIpcMeasurement(payload))
  }

  /** Measurement contains only scalars. Transfer senders measure before detachment and commit
   * after successful postMessage; large Native JSON is measured in its existing parser Worker. */
  recordMeasurement(
    category: IpcTrafficCategory,
    lane: 'business' | 'control',
    measurement: unknown,
  ): void {
    if (this.disposed) {
      this.invalidate('disposed')
      return
    }
    // The fixed owner rows are the complete allowlist for this transport.
    const row = this.counters.find((value) => value.category === category)
    if (!row || (lane !== 'business' && lane !== 'control')) {
      this.invalidate('unknown_category')
      return
    }
    if (this.messages >= MAX_MESSAGES) {
      this.invalidate('counter_overflow')
      return
    }
    this.messages += 1
    const counts = row[lane]
    counts.messages += 1
    const measured = isIpcTrafficMeasurement(measurement) ? measurement : undefined
    if (!measured) {
      counts.incompleteMessages += 1
      this.invalidate('unvalidated_message')
      return
    }
    if (!measured.complete) {
      counts.incompleteMessages += 1
      this.invalidate(measured.reason ?? 'unvalidated_message')
      return
    }
    if (
      !Number.isSafeInteger(counts.totalBytes + measured.totalBytes) ||
      !Number.isSafeInteger(this.totalBytes + measured.totalBytes)
    ) {
      counts.incompleteMessages += 1
      this.invalidate('counter_overflow')
      return
    }
    counts.jsonBytes += measured.jsonBytes
    counts.binaryBytes += measured.binaryBytes
    counts.totalBytes += measured.totalBytes
    this.totalBytes += measured.totalBytes
  }

  snapshot(): IpcTrafficOwnerSnapshot {
    return {
      owner: this.owner,
      epoch: this.issues.has('invalid_epoch') ? null : this.epoch,
      transportEpoch: this.transportEpoch,
      startedTransports: this.startedTransports,
      settledTransports: this.settledTransports,
      activeTransports: this.activeTransports,
      highWaterTransports: this.highWaterTransports,
      complete: this.issues.size === 0,
      issues: [...this.issues],
      counters: this.counters.map((row) => ({
        category: row.category,
        business: { ...row.business },
        control: { ...row.control },
      })),
    }
  }

  dispose(): void {
    this.disposed = true
  }
}

/** Tap an existing Node Worker without replacing its business listeners or clone/transfer call.
 * One constant-sized tap is owned by that physical Worker and removed on its actual exit.
 * The caller supplies already admitted initialization bytes before transfer detaches them.
 */
export function observeWorkerTraffic(
  worker: {
    on(event: 'message', listener: (message: unknown) => void): unknown
    once(event: 'exit', listener: () => void): unknown
    off(event: 'message', listener: (message: unknown) => void): unknown
  },
  traffic: LogicalIpcTrafficCollector | undefined,
  inputCategory: IpcTrafficCategory,
  outputCategory: IpcTrafficCategory,
  lane: 'business' | 'control' = 'business',
  observeReplies = true,
): void {
  if (!traffic) return
  const settle = traffic.beginTransport()
  const receive = (message: unknown): void => traffic.record(outputCategory, lane, message)
  if (observeReplies) worker.on('message', receive)
  const original: unknown = Reflect.get(worker, 'postMessage')
  if (typeof original !== 'function') {
    traffic.invalidate('transport_error')
    return
  }
  const previous = Object.getOwnPropertyDescriptor(worker, 'postMessage')
  const post = function (this: unknown, ...args: unknown[]): unknown {
    if (this !== worker) return Reflect.apply(original, this, args)
    const measurement = logicalIpcMeasurement(args[0])
    try {
      const result: unknown = Reflect.apply(original, this, args)
      traffic.recordMeasurement(inputCategory, lane, measurement)
      return result
    } catch (error) {
      traffic.invalidate('transport_error')
      throw error
    }
  }
  Object.defineProperty(worker, 'postMessage', { value: post, configurable: true, writable: true })
  worker.once('exit', () => {
    settle()
    if (observeReplies) worker.off('message', receive)
    if (Reflect.get(worker, 'postMessage') === post) {
      if (previous) Object.defineProperty(worker, 'postMessage', previous)
      else Reflect.deleteProperty(worker, 'postMessage')
    }
  })
}

export function logicalIpcMeasurement(
  payload: unknown,
  profile: LogicalPayloadProfile = 'plain-dto',
): IpcTrafficMeasurement {
  const { visitedNodes: _visitedNodes, ...measurement } = measureLogicalPayloadBytes(
    payload,
    LIMITS,
    profile,
  )
  return measurement
}

/** Monaco 0.56's five protocol classes contain only these own data fields. Project only this
 * small outer envelope into the same plain own-data shape produced by structured clone. All
 * nested DTOs retain the strict meter profile; no getter, clone of a body or toJSON is invoked. */
export function measureMonacoWorkerMessage(payload: unknown): IpcTrafficMeasurement {
  const direct = logicalIpcMeasurement(payload, 'monaco-clone-data')
  if (
    direct.complete ||
    direct.reason !== 'unsupported_prototype' ||
    !payload ||
    typeof payload !== 'object'
  )
    return direct
  try {
    const prototype: unknown = Object.getPrototypeOf(payload)
    if (
      !prototype ||
      typeof prototype !== 'object' ||
      Object.getPrototypeOf(prototype) !== Object.prototype ||
      Object.getOwnPropertyNames(prototype).length !== 1 ||
      Object.getOwnPropertySymbols(prototype).length !== 0
    )
      return direct
    const constructor: unknown = Object.getOwnPropertyDescriptor(prototype, 'constructor')?.value
    if (typeof constructor !== 'function') return direct
    // Production minification changes class names but preserves Monaco's wire tags.
    const typeDesc = Object.getOwnPropertyDescriptor(payload, 'type')
    const vsWorkerDesc = Object.getOwnPropertyDescriptor(payload, 'vsWorker')
    if ((typeDesc && !('value' in typeDesc)) || (vsWorkerDesc && !('value' in vsWorkerDesc)))
      return { complete: false, jsonBytes: 0, binaryBytes: 0, totalBytes: 0, reason: 'accessor' }
    if (
      typeDesc?.enumerable !== true ||
      vsWorkerDesc?.enumerable !== true ||
      typeof typeDesc.value !== 'number' ||
      (typeof vsWorkerDesc.value !== 'number' && typeof vsWorkerDesc.value !== 'string')
    )
      return direct
    const profiles: Record<number, readonly string[]> = {
      0: ['vsWorker', 'req', 'channel', 'method', 'args', 'type'],
      1: ['vsWorker', 'seq', 'res', 'err', 'type'],
      2: ['vsWorker', 'req', 'channel', 'eventName', 'arg', 'type'],
      3: ['vsWorker', 'req', 'event', 'type'],
      4: ['vsWorker', 'req', 'type'],
    }
    if (!Object.hasOwn(profiles, typeDesc.value)) return direct
    const expected = profiles[typeDesc.value]
    if (!expected) return direct
    let fields = 0
    for (const key in payload) {
      if (!Object.hasOwn(payload, key)) continue
      fields += 1
      if (fields > expected.length || !expected.includes(key)) return direct
    }
    if (fields !== expected.length) return direct
    const envelope: Record<string, unknown> = {}
    for (const key of expected) {
      const descriptor = Object.getOwnPropertyDescriptor(payload, key)
      if (!descriptor || !('value' in descriptor) || !descriptor.enumerable)
        return { complete: false, jsonBytes: 0, binaryBytes: 0, totalBytes: 0, reason: 'accessor' }
      Object.defineProperty(envelope, key, { value: descriptor.value, enumerable: true })
    }
    return logicalIpcMeasurement(envelope, 'monaco-clone-data')
  } catch {
    return { complete: false, jsonBytes: 0, binaryBytes: 0, totalBytes: 0, reason: 'uninspectable' }
  }
}

/** Fixed process-lifetime groups. Creating another Worker never resets its counters/epoch. */
export class LogicalIpcWorkerTraffic {
  private readonly collectors: readonly LogicalIpcTrafficCollector[]
  constructor(owners: readonly IpcTrafficOwnerSnapshot['owner'][], epoch: string) {
    this.collectors = owners.map((owner) => new LogicalIpcTrafficCollector(owner, epoch))
  }
  collector(owner: IpcTrafficOwnerSnapshot['owner']): LogicalIpcTrafficCollector | undefined {
    return this.collectors.find((value) => value.owner === owner)
  }
  snapshots(): IpcTrafficOwnerSnapshot[] {
    return this.collectors.map((value) => value.snapshot())
  }
}

/** Partial coverage remains explicit even if every observed DTO was countable. */
export function logicalIpcTrafficSnapshot(
  main: IpcTrafficOwnerSnapshot,
  additional: readonly IpcTrafficOwnerSnapshot[] = [],
): IpcTraffic {
  const owners = [main, ...additional]
  const covered = new Set(owners.map((owner) => owner.owner))
  const uncovered: IpcTraffic['uncovered'] = []
  for (const [hop, owner] of IPC_TRAFFIC_COVERAGE)
    if (
      !covered.has(owner) ||
      (hop === 'main-utility-diagnostic-control' && !covered.has('main-diagnostic-log'))
    )
      uncovered.push(hop)
  return {
    schemaVersion: 1,
    unit: IPC_TRAFFIC_UNIT,
    complete: uncovered.length === 0 && owners.every((owner) => owner.complete),
    owners,
    uncovered,
  }
}

type Counts = IpcTrafficOwnerSnapshot['counters'][number]['business']
function isCounts(value: unknown): value is Counts {
  return (
    exact(value, ['messages', 'incompleteMessages', 'jsonBytes', 'binaryBytes', 'totalBytes']) &&
    count(value.messages, MAX_MESSAGES) &&
    count(value.incompleteMessages, value.messages) &&
    count(value.jsonBytes) &&
    count(value.binaryBytes) &&
    count(value.totalBytes) &&
    value.totalBytes === value.jsonBytes + value.binaryBytes
  )
}

// Validate cloned health snapshots before merging local owners or projecting reports.
// Keep the same lifecycle, category coverage and arithmetic invariants as ipcTrafficSchema.
export function isIpcTraffic(value: unknown): value is IpcTraffic {
  if (
    !exact(value, ['schemaVersion', 'unit', 'complete', 'owners', 'uncovered']) ||
    value.schemaVersion !== 1 ||
    value.unit !== IPC_TRAFFIC_UNIT ||
    typeof value.complete !== 'boolean' ||
    !Array.isArray(value.owners) ||
    !Array.isArray(value.uncovered) ||
    value.owners.length > IPC_TRAFFIC_COVERAGE.length ||
    value.uncovered.length > IPC_TRAFFIC_COVERAGE.length ||
    new Set(value.uncovered).size !== value.uncovered.length ||
    (value.complete &&
      (value.owners.length !== IPC_TRAFFIC_COVERAGE.length || value.uncovered.length))
  )
    return false
  for (const hop of value.uncovered)
    if (!IPC_TRAFFIC_COVERAGE.some(([name]) => name === hop)) return false
  const seen = new Set<string>()
  let total = 0
  for (const owner of value.owners) {
    if (
      !exact(owner, [
        'owner',
        'epoch',
        'transportEpoch',
        'startedTransports',
        'settledTransports',
        'activeTransports',
        'highWaterTransports',
        'complete',
        'issues',
        'counters',
      ]) ||
      !isOwner(owner.owner) ||
      seen.has(owner.owner) ||
      typeof owner.complete !== 'boolean' ||
      (value.complete && !owner.complete) ||
      (owner.epoch !== null &&
        (typeof owner.epoch !== 'string' || !IPC_UUID_PATTERN.test(owner.epoch))) ||
      !count(owner.transportEpoch, 64) ||
      !owner.transportEpoch ||
      !count(owner.startedTransports, MAX_MESSAGES) ||
      !count(owner.settledTransports, MAX_MESSAGES) ||
      !count(owner.highWaterTransports, 64) ||
      !count(owner.activeTransports, owner.highWaterTransports) ||
      owner.startedTransports - owner.settledTransports !== owner.activeTransports ||
      !Array.isArray(owner.issues) ||
      owner.issues.length > IPC_TRAFFIC_ISSUES.length ||
      new Set(owner.issues).size !== owner.issues.length ||
      (owner.complete && (owner.epoch === null || owner.issues.length > 0))
    )
      return false
    for (const issue of owner.issues) if (!isIssue(issue)) return false
    seen.add(owner.owner)
    const categories = new Set<string>(IPC_TRAFFIC_OWNER_CATEGORIES[owner.owner])
    if (!Array.isArray(owner.counters) || owner.counters.length !== categories.size) return false
    for (const row of owner.counters) {
      if (
        !exact(row, ['category', 'business', 'control']) ||
        typeof row.category !== 'string' ||
        !categories.delete(row.category) ||
        !isCounts(row.business) ||
        !isCounts(row.control) ||
        (owner.complete && (row.business.incompleteMessages || row.control.incompleteMessages))
      )
        return false
      total += row.business.totalBytes + row.control.totalBytes
    }
  }
  return Number.isSafeInteger(total)
}

/** Bounded report projection; it never removes uncovered work or accepts an owner reset as progress. */
export function projectLogicalIpcTraffic(
  raw: unknown,
  previous?: IpcTraffic,
): {
  observed: boolean
  complete: boolean
  businessBytes: number
  controlBytes: number
  issues: string[]
  snapshot?: IpcTraffic
} {
  if (!isIpcTraffic(raw))
    return {
      observed: false,
      complete: false,
      businessBytes: 0,
      controlBytes: 0,
      issues: ['missing-or-invalid-ipc-observation'],
    }
  const current = raw
  let businessBytes = 0,
    controlBytes = 0
  const issues = new Set<string>()
  for (const owner of current.owners) {
    for (const issue of owner.issues) issues.add(`${owner.owner}:${issue}`)
    const prior = previous?.owners.find((value) => value.owner === owner.owner)
    if (prior && (prior.epoch !== owner.epoch || owner.transportEpoch < prior.transportEpoch))
      issues.add(`${owner.owner}:epoch-reset`)
    if (
      prior &&
      (owner.startedTransports < prior.startedTransports ||
        owner.settledTransports < prior.settledTransports ||
        owner.highWaterTransports < prior.highWaterTransports)
    )
      issues.add(`${owner.owner}:lifecycle-reset`)
    for (const row of owner.counters) {
      const before = prior?.counters.find((value) => value.category === row.category)
      for (const lane of ['business', 'control'] as const) {
        if (
          before &&
          (row[lane].messages < before[lane].messages ||
            row[lane].totalBytes < before[lane].totalBytes ||
            row[lane].jsonBytes < before[lane].jsonBytes ||
            row[lane].binaryBytes < before[lane].binaryBytes ||
            row[lane].incompleteMessages < before[lane].incompleteMessages)
        )
          issues.add(`${owner.owner}:counter-reset`)
      }
      businessBytes += row.business.totalBytes
      controlBytes += row.control.totalBytes
    }
  }
  if (
    !Number.isSafeInteger(businessBytes) ||
    !Number.isSafeInteger(controlBytes) ||
    !Number.isSafeInteger(businessBytes + controlBytes)
  )
    issues.add('ipc-total-overflow')
  for (const owner of previous?.owners ?? [])
    if (!current.owners.some((value) => value.owner === owner.owner))
      issues.add(`${owner.owner}:missing-owner`)
  if (current.owners.length !== Object.keys(IPC_TRAFFIC_OWNER_CATEGORIES).length)
    issues.add('missing-ipc-owner')
  if (!current.complete) issues.add('partial-ipc-coverage')
  for (const hop of current.uncovered) issues.add(`uncovered:${hop}`)
  return {
    observed: true,
    complete: current.complete && issues.size === 0,
    businessBytes,
    controlBytes,
    issues: [...issues],
    snapshot: current,
  }
}
