import { SerializeAddon } from '@xterm/addon-serialize'
import { Terminal } from '@xterm/headless'
import { createHash } from 'node:crypto'
import { parentPort } from 'node:worker_threads'

import {
  MAX_MCP_TERMINAL_TAIL_BYTES,
  MAX_TERMINAL_DELTA_RING_BYTES,
  MAX_TERMINAL_OUTPUT_CHUNK_BYTES,
  MAX_TOTAL_TERMINALS,
  type TerminalDeltaChunk,
  type TerminalInputModes,
} from '@pact/contracts/terminal'

import { clampUtf16BoundaryLeft, measureJsonBytes, splitUtf16ByBudgets } from './chunk-budget'

const MAX_SCROLLBACK_LINES = 2000
const MAX_SERIALIZED_SCROLLBACK_BYTES = 4 * 1024 * 1024
const MAX_INSTANCE_RESIDENT_BYTES = 12 * 1024 * 1024
const MAX_TOTAL_RESIDENT_BYTES = 128 * 1024 * 1024
const MAX_JSON_EVENT_PAYLOAD_BYTES = 34 * 1024
const MAX_DELTA_RING_ENTRIES = 2048
const MAX_QUERY_REPLIES_PER_WINDOW = 64
const QUERY_WINDOW_MS = 1000
const PINNED_SNAPSHOT_TTL_MS = 10_000
const REMOTE_SNAPSHOT_IDLE_TTL_MS = 30_000
const REMOTE_SNAPSHOT_MAX_LIFETIME_MS = 180_000
const REMOTE_SNAPSHOT_REUSE_WINDOW_MS = 2_000
const BYTES_PER_CELL_HEADLESS = 16
const BYTES_PER_CELL_RENDERER_ACTIVE = 16
const BYTES_PER_CELL_RENDERER_SCROLL = 8

export type TerminalWorkerRequest =
  | {
      id: number
      type: 'create'
      terminalId: string
      projectId: string
      cols: number
      rows: number
      visible: boolean
      rendererRetained: boolean
    }
  | {
      id: number
      type: 'set-visibility'
      terminalId: string
      visible: boolean
      rendererRetained: boolean
    }
  | {
      id: number
      type: 'feed'
      terminalId: string
      data: string
    }
  | {
      id: number
      type: 'resize'
      terminalId: string
      cols: number
      rows: number
    }
  | {
      id: number
      type: 'snapshot'
      terminalId: string
      fromSeq?: number | undefined
      offset?: number | undefined
      pinnedVersion?: number | undefined
    }
  | {
      id: number
      type: 'remote-view'
      terminalId: string
      fromSeq?: number | undefined
      snapshotVersion?: number | undefined
      offset?: number | undefined
      expectedCols?: number | undefined
      expectedRows?: number | undefined
    }
  | {
      id: number
      type: 'tail'
      terminalId: string
      maxBytes: number
    }
  | {
      id: number
      type: 'destroy'
      terminalId: string
    }

export type TerminalWorkerMessage =
  | {
      type: 'reply'
      id: number
      ok: true
      value: unknown
    }
  | {
      type: 'reply'
      id: number
      ok: false
      error: string
    }
  | {
      type: 'output'
      chunks: Array<{
        terminalId: string
        projectId: string
        seq: number
        previousSeq: number
        utf8Bytes: number
        data: string
        inputModes: TerminalInputModes
      }>
    }
  | {
      type: 'query-reply'
      terminalId: string
      data: string
    }

interface RingEntry extends TerminalDeltaChunk {
  utf8Bytes: number
}

interface PinnedSnapshot {
  version: number
  text: string
  totalBytes: number
  cols: number
  rows: number
  inputModes: TerminalInputModes
  expiresAt: number
}

interface RemotePinnedSnapshot extends PinnedSnapshot {
  seq: number
  createdAt: number
}

interface UncachedRemoteViewportMeta {
  version: number
  seq: number
  cols: number
  rows: number
  totalChars: number
  totalBytes: number
  sha256: string
  createdAt: number
  expiresAt: number
}

interface WorkerTerminalInstance {
  terminalId: string
  projectId: string
  terminal: Terminal
  serialize: SerializeAddon
  cols: number
  rows: number
  visible: boolean
  rendererRetained: boolean
  seq: number
  earliestCoveredSeq: number
  ringUtf8Bytes: number
  deltaRing: Array<RingEntry | undefined>
  ringHead: number
  estimatedResidentBytes: number
  queryWindowStartedAt: number
  queryRepliesInWindow: number
  pending: Promise<void>
  pinnedSnapshot?: PinnedSnapshot | undefined
  remoteSnapshot?: RemotePinnedSnapshot | undefined
  uncachedRemoteViewport?: UncachedRemoteViewportMeta | undefined
}

const instances = new Map<string, WorkerTerminalInstance>()
let nextRemoteSnapshotVersion = 1

function postWorkerMessage(message: TerminalWorkerMessage): void {
  parentPort?.postMessage(message)
}

function currentInputModes(instance: WorkerTerminalInstance): TerminalInputModes {
  return {
    bracketedPaste: instance.terminal.modes.bracketedPasteMode,
    applicationCursor: instance.terminal.modes.applicationCursorKeysMode,
  }
}

function computeInstanceResidentBytes(
  instance: WorkerTerminalInstance,
  extraQueueBytes = 0,
): number {
  const cols = Math.max(80, instance.cols)
  const normalLines = instance.terminal.buffer.normal.length
  const altActive = instance.terminal.buffer.active === instance.terminal.buffer.alternate
  const altLines = altActive ? instance.terminal.buffer.alternate.length : 0
  const headlessBytes = (normalLines + altLines) * cols * BYTES_PER_CELL_HEADLESS
  const rendererBytes = instance.rendererRetained
    ? instance.rows * cols * BYTES_PER_CELL_RENDERER_ACTIVE +
      Math.max(0, normalLines - instance.rows) * cols * BYTES_PER_CELL_RENDERER_SCROLL
    : 0
  const snapshotBytes =
    (instance.pinnedSnapshot ? instance.pinnedSnapshot.totalBytes * 2 : 0) +
    (instance.remoteSnapshot ? instance.remoteSnapshot.totalBytes * 2 : 0)
  return headlessBytes + rendererBytes + instance.ringUtf8Bytes + snapshotBytes + extraQueueBytes
}

function totalEstimatedResidentBytes(): number {
  let total = 0
  for (const instance of instances.values()) total += instance.estimatedResidentBytes
  return total
}

function dropExpiredSnapshot(instance: WorkerTerminalInstance, now = Date.now()): void {
  if (instance.pinnedSnapshot && instance.pinnedSnapshot.expiresAt < now) {
    instance.pinnedSnapshot = undefined
  }
  if (instance.remoteSnapshot && instance.remoteSnapshot.expiresAt < now) {
    instance.remoteSnapshot = undefined
  }
  if (instance.uncachedRemoteViewport && instance.uncachedRemoteViewport.expiresAt < now) {
    instance.uncachedRemoteViewport = undefined
  }
}

function evictOldestDelta(instance: WorkerTerminalInstance): void {
  const { deltaRing, ringHead } = instance
  if (ringHead >= deltaRing.length) return
  const removed = deltaRing[ringHead]!
  deltaRing[ringHead] = undefined
  instance.ringUtf8Bytes -= removed.utf8Bytes
  instance.earliestCoveredSeq = removed.seq
  instance.ringHead++
  if (instance.ringHead >= 256 && instance.ringHead * 2 >= deltaRing.length) {
    instance.deltaRing = deltaRing.slice(instance.ringHead)
    instance.ringHead = 0
  }
}

function trimDeltaRing(instance: WorkerTerminalInstance): void {
  while (
    instance.deltaRing.length > instance.ringHead &&
    (instance.ringUtf8Bytes > MAX_TERMINAL_DELTA_RING_BYTES ||
      instance.deltaRing.length - instance.ringHead > MAX_DELTA_RING_ENTRIES)
  ) {
    evictOldestDelta(instance)
  }
}

function reduceInstanceFootprint(
  target: WorkerTerminalInstance,
  extraQueueBytes = 0,
): { withinBudget: boolean } {
  trimDeltaRing(target)
  target.estimatedResidentBytes = computeInstanceResidentBytes(target, extraQueueBytes)
  if (target.estimatedResidentBytes <= MAX_INSTANCE_RESIDENT_BYTES) {
    return { withinBudget: true }
  }

  // Evict disposable remote snapshots before trimming any local scrollback or delta ring.
  if (target.remoteSnapshot) {
    target.remoteSnapshot = undefined
    target.estimatedResidentBytes = computeInstanceResidentBytes(target, extraQueueBytes)
    if (target.estimatedResidentBytes <= MAX_INSTANCE_RESIDENT_BYTES) {
      return { withinBudget: true }
    }
  }

  // First drop retained scrollback lines while keeping current visible viewport intact.
  let currentScrollback = target.terminal.options.scrollback ?? MAX_SCROLLBACK_LINES
  while (target.estimatedResidentBytes > MAX_INSTANCE_RESIDENT_BYTES && currentScrollback > 0) {
    currentScrollback = currentScrollback <= 16 ? 0 : Math.floor(currentScrollback / 2)
    target.terminal.options.scrollback = currentScrollback
    target.estimatedResidentBytes = computeInstanceResidentBytes(target, extraQueueBytes)
  }

  while (
    target.estimatedResidentBytes > MAX_INSTANCE_RESIDENT_BYTES &&
    target.deltaRing.length > target.ringHead
  ) {
    evictOldestDelta(target)
    target.estimatedResidentBytes = computeInstanceResidentBytes(target, extraQueueBytes)
  }

  return { withinBudget: target.estimatedResidentBytes <= MAX_INSTANCE_RESIDENT_BYTES }
}

function enforceGlobalMemoryBounds(activeInstance: WorkerTerminalInstance): boolean {
  const { withinBudget } = reduceInstanceFootprint(activeInstance)
  const now = Date.now()
  for (const instance of instances.values()) {
    dropExpiredSnapshot(instance, now)
    instance.estimatedResidentBytes = computeInstanceResidentBytes(instance)
  }

  return trimGlobalFootprint() && withinBudget
}

function trimGlobalFootprint(): boolean {
  while (totalEstimatedResidentBytes() > MAX_TOTAL_RESIDENT_BYTES) {
    let remoteVictim: WorkerTerminalInstance | undefined
    for (const candidate of instances.values()) {
      if (!candidate.remoteSnapshot) continue
      if (
        !remoteVictim ||
        candidate.remoteSnapshot.totalBytes > (remoteVictim.remoteSnapshot?.totalBytes ?? 0)
      ) {
        remoteVictim = candidate
      }
    }
    if (remoteVictim) {
      remoteVictim.remoteSnapshot = undefined
      remoteVictim.estimatedResidentBytes = computeInstanceResidentBytes(remoteVictim)
      continue
    }

    let victim: WorkerTerminalInstance | undefined
    for (const candidate of instances.values()) {
      const canTrim =
        candidate.deltaRing.length > candidate.ringHead ||
        (candidate.terminal.options.scrollback ?? 0) > 0
      if (!canTrim) continue
      if (!victim || candidate.estimatedResidentBytes > victim.estimatedResidentBytes) {
        victim = candidate
      }
    }
    if (!victim) return false

    const curScrollback = victim.terminal.options.scrollback ?? 0
    if (curScrollback > 0) {
      victim.terminal.options.scrollback = curScrollback <= 16 ? 0 : Math.floor(curScrollback / 2)
    } else if (victim.deltaRing.length > victim.ringHead) {
      evictOldestDelta(victim)
    }
    victim.estimatedResidentBytes = computeInstanceResidentBytes(victim)
  }

  return true
}

function emitBoundedQueryReply(instance: WorkerTerminalInstance, reply: string): void {
  const now = Date.now()
  if (now - instance.queryWindowStartedAt >= QUERY_WINDOW_MS) {
    instance.queryWindowStartedAt = now
    instance.queryRepliesInWindow = 0
  }
  if (instance.queryRepliesInWindow >= MAX_QUERY_REPLIES_PER_WINDOW) return
  instance.queryRepliesInWindow += 1
  postWorkerMessage({
    type: 'query-reply',
    terminalId: instance.terminalId,
    data: reply,
  })
}

function firstParamValue(params: Array<number | number[]>): number | undefined {
  if (params.length === 0) return undefined
  const first = params[0]
  return Array.isArray(first) ? first[0] : first
}

function registerQueryResponders(instance: WorkerTerminalInstance): void {
  const { parser } = instance.terminal
  parser.registerCsiHandler({ final: 'c' }, (params) => {
    const code = firstParamValue(params) ?? 0
    if (code === 0) {
      emitBoundedQueryReply(instance, '\u001b[?1;2c')
    }
    return true
  })
  parser.registerCsiHandler({ prefix: '>', final: 'c' }, (params) => {
    const code = firstParamValue(params) ?? 0
    if (code === 0) {
      emitBoundedQueryReply(instance, '\u001b[>0;276;0c')
    }
    return true
  })
  parser.registerCsiHandler({ final: 'n' }, (params) => {
    const code = firstParamValue(params)
    if (code === 5) {
      emitBoundedQueryReply(instance, '\u001b[0n')
      return true
    }
    if (code === 6) {
      const buf = instance.terminal.buffer.active
      const row = buf.cursorY + 1
      const col = buf.cursorX + 1
      emitBoundedQueryReply(instance, `\u001b[${row};${col}R`)
      return true
    }
    return false
  })
}

function trimSerializedScrollback(text: string): string {
  if (Buffer.byteLength(text, 'utf8') <= MAX_SERIALIZED_SCROLLBACK_BYTES) return text
  let approxChars = Math.floor(
    text.length * (MAX_SERIALIZED_SCROLLBACK_BYTES / Buffer.byteLength(text, 'utf8')),
  )
  approxChars = Math.min(text.length, Math.max(1, approxChars))
  let start = clampUtf16BoundaryLeft(text, text.length - approxChars)
  while (
    start < text.length &&
    Buffer.byteLength(text.slice(start), 'utf8') > MAX_SERIALIZED_SCROLLBACK_BYTES
  ) {
    start = clampUtf16BoundaryLeft(
      text,
      start + Math.max(256, Math.floor((text.length - start) / 16)),
    )
  }
  const newline = text.indexOf('\n', start)
  if (newline >= 0 && newline - start < 4096) {
    start = newline + 1
  }
  return text.slice(start)
}

function handleCreate(req: Extract<TerminalWorkerRequest, { type: 'create' }>): unknown {
  if (instances.has(req.terminalId)) {
    throw new Error('Terminal instance already exists in worker.')
  }
  if (instances.size >= MAX_TOTAL_TERMINALS) {
    throw new Error('Terminal worker capacity limit reached.')
  }
  const terminal = new Terminal({
    cols: req.cols,
    rows: req.rows,
    scrollback: MAX_SCROLLBACK_LINES,
    allowProposedApi: true,
    convertEol: false,
  })
  const serialize = new SerializeAddon()
  terminal.loadAddon(serialize)
  const instance: WorkerTerminalInstance = {
    terminalId: req.terminalId,
    projectId: req.projectId,
    terminal,
    serialize,
    cols: req.cols,
    rows: req.rows,
    visible: req.visible,
    rendererRetained: req.rendererRetained,
    seq: 0,
    earliestCoveredSeq: 0,
    ringUtf8Bytes: 0,
    deltaRing: [],
    ringHead: 0,
    estimatedResidentBytes: 0,
    queryWindowStartedAt: Date.now(),
    queryRepliesInWindow: 0,
    pending: Promise.resolve(),
  }
  registerQueryResponders(instance)
  instances.set(req.terminalId, instance)
  if (!enforceGlobalMemoryBounds(instance)) {
    serialize.dispose()
    terminal.dispose()
    instances.delete(req.terminalId)
    throw new Error('Terminal memory budget exceeded before opening.')
  }
  return { seq: 0, inputModes: currentInputModes(instance) }
}

function handleSetVisibility(
  req: Extract<TerminalWorkerRequest, { type: 'set-visibility' }>,
): unknown {
  const instance = instances.get(req.terminalId)
  if (!instance) return { updated: false }
  instance.visible = req.visible
  instance.rendererRetained = req.rendererRetained
  instance.estimatedResidentBytes = computeInstanceResidentBytes(instance)
  return { updated: true }
}

function handleFeed(req: Extract<TerminalWorkerRequest, { type: 'feed' }>): Promise<unknown> {
  const instance = instances.get(req.terminalId)
  if (!instance) {
    return Promise.reject(new Error('Terminal instance not found.'))
  }
  const task = instance.pending.then(
    () =>
      new Promise<unknown>((resolve) => {
        if (instances.get(req.terminalId) !== instance) {
          resolve({ seq: instance.seq, inputModes: currentInputModes(instance) })
          return
        }
        instance.terminal.write(req.data, () => {
          if (instances.get(req.terminalId) !== instance) {
            resolve({ seq: instance.seq, inputModes: currentInputModes(instance) })
            return
          }
          const emitted: Array<{
            terminalId: string
            projectId: string
            seq: number
            previousSeq: number
            utf8Bytes: number
            data: string
            inputModes: TerminalInputModes
          }> = []
          const modes = currentInputModes(instance)
          let offset = 0
          let budgetOk = true
          let otherBytes: number | undefined
          while (offset < req.data.length) {
            const previousSeq = instance.seq
            const envelopeOverheadBytes = measureJsonBytes({
              terminalId: instance.terminalId,
              projectId: instance.projectId,
              seq: previousSeq + 1,
              previousSeq,
              utf8Bytes: MAX_TERMINAL_OUTPUT_CHUNK_BYTES,
              data: '',
            })
            const { slice, nextOffset, utf8Bytes } = splitUtf16ByBudgets(
              req.data,
              offset,
              envelopeOverheadBytes,
              MAX_JSON_EVENT_PAYLOAD_BYTES,
              MAX_TERMINAL_OUTPUT_CHUNK_BYTES,
            )
            offset = nextOffset
            if (!slice.length) break
            const nextSeq = previousSeq + 1
            instance.seq = nextSeq
            instance.deltaRing.push({ seq: nextSeq, previousSeq, data: slice, utf8Bytes })
            const priorBytes = instance.ringUtf8Bytes
            instance.ringUtf8Bytes += utf8Bytes
            // xterm has consumed the entire write. Only the ring changes across
            // slices of this synchronous callback unless eviction is necessary.
            if (otherBytes === undefined) {
              budgetOk = enforceGlobalMemoryBounds(instance)
              if (offset < req.data.length)
                otherBytes = totalEstimatedResidentBytes() - instance.estimatedResidentBytes
            } else {
              trimDeltaRing(instance)
              instance.estimatedResidentBytes += instance.ringUtf8Bytes - priorBytes
              if (
                instance.estimatedResidentBytes > MAX_INSTANCE_RESIDENT_BYTES &&
                !reduceInstanceFootprint(instance).withinBudget
              )
                budgetOk = false
              if (otherBytes + instance.estimatedResidentBytes > MAX_TOTAL_RESIDENT_BYTES) {
                if (!trimGlobalFootprint()) budgetOk = false
                otherBytes = totalEstimatedResidentBytes() - instance.estimatedResidentBytes
              }
            }
            if (instance.visible) {
              emitted.push({
                terminalId: instance.terminalId,
                projectId: instance.projectId,
                seq: nextSeq,
                previousSeq,
                utf8Bytes,
                data: slice,
                inputModes: modes,
              })
            }
          }
          if (emitted.length > 0 && instance.visible) {
            postWorkerMessage({ type: 'output', chunks: emitted })
          }
          resolve({
            seq: instance.seq,
            inputModes: modes,
            ...(!budgetOk
              ? { resourceError: 'Terminal memory limit exceeded (12 MiB per terminal).' }
              : {}),
          })
        })
      }),
  )
  instance.pending = task.then(
    () => undefined,
    () => undefined,
  )
  return task
}

function handleResize(req: Extract<TerminalWorkerRequest, { type: 'resize' }>): Promise<unknown> {
  const instance = instances.get(req.terminalId)
  if (!instance) return Promise.reject(new Error('Terminal instance not found.'))
  const task = instance.pending.then(() => {
    instance.cols = req.cols
    instance.rows = req.rows
    instance.terminal.resize(req.cols, req.rows)
    instance.pinnedSnapshot = undefined
    instance.remoteSnapshot = undefined
    instance.uncachedRemoteViewport = undefined
    const budgetOk = enforceGlobalMemoryBounds(instance)
    if (!budgetOk) {
      throw new Error('Terminal resize exceeds its 12 MiB memory budget.')
    }
    return { seq: instance.seq, inputModes: currentInputModes(instance) }
  })
  instance.pending = task.then(
    () => undefined,
    () => undefined,
  )
  return task
}

function handleSnapshot(
  req: Extract<TerminalWorkerRequest, { type: 'snapshot' }>,
): Promise<unknown> {
  const instance = instances.get(req.terminalId)
  if (!instance) return Promise.reject(new Error('Terminal instance not found.'))
  const task = instance.pending.then(() => {
    const modes = currentInputModes(instance)
    if (
      req.fromSeq !== undefined &&
      req.offset === undefined &&
      req.fromSeq >= instance.earliestCoveredSeq &&
      req.fromSeq <= instance.seq
    ) {
      const chunks: TerminalDeltaChunk[] = []
      for (
        let i = instance.ringHead + (req.fromSeq - instance.earliestCoveredSeq);
        i < instance.deltaRing.length;
        i++
      ) {
        const { seq, previousSeq, data } = instance.deltaRing[i]!
        chunks.push({ seq, previousSeq, data })
      }
      const deltaPayload = {
        kind: 'delta' as const,
        fromSeq: req.fromSeq,
        toSeq: instance.seq,
        chunks,
        inputModes: modes,
      }
      if (measureJsonBytes(deltaPayload) <= MAX_JSON_EVENT_PAYLOAD_BYTES) {
        return deltaPayload
      }
    }

    const now = Date.now()
    const requestingNextPage = req.offset !== undefined && req.offset > 0
    if (requestingNextPage) {
      if (
        !instance.pinnedSnapshot ||
        instance.pinnedSnapshot.expiresAt < now ||
        (req.pinnedVersion !== undefined && instance.pinnedSnapshot.version !== req.pinnedVersion)
      ) {
        throw new Error('Terminal snapshot expired; restart recovery from offset 0.')
      }
    } else {
      const rawSerialized = trimSerializedScrollback(
        instance.serialize.serialize({
          scrollback: instance.terminal.options.scrollback ?? MAX_SCROLLBACK_LINES,
        }),
      )
      instance.pinnedSnapshot = {
        version: instance.seq,
        text: rawSerialized,
        totalBytes: Buffer.byteLength(rawSerialized, 'utf8'),
        cols: instance.cols,
        rows: instance.rows,
        inputModes: modes,
        expiresAt: now + PINNED_SNAPSHOT_TTL_MS,
      }
      void enforceGlobalMemoryBounds(instance)
    }

    const snap = instance.pinnedSnapshot
    const startOffset = clampUtf16BoundaryLeft(
      snap.text,
      Math.min(req.offset ?? 0, snap.text.length),
    )
    const snapshotEnvelopeOverheadBytes = measureJsonBytes({
      kind: 'snapshot',
      snapshotVersion: snap.version,
      cols: snap.cols,
      rows: snap.rows,
      offset: startOffset,
      totalBytes: snap.totalBytes,
      text: '',
      nextOffset: Math.max(snap.text.length, 9999),
      inputModes: snap.inputModes,
    })
    const { slice, nextOffset } = splitUtf16ByBudgets(
      snap.text,
      startOffset,
      snapshotEnvelopeOverheadBytes,
      MAX_JSON_EVENT_PAYLOAD_BYTES,
    )
    const hasMore = nextOffset < snap.text.length
    if (!hasMore) {
      instance.pinnedSnapshot = undefined
      void enforceGlobalMemoryBounds(instance)
    }
    return {
      kind: 'snapshot' as const,
      snapshotVersion: snap.version,
      cols: snap.cols,
      rows: snap.rows,
      offset: startOffset,
      totalBytes: snap.totalBytes,
      text: slice,
      nextOffset: hasMore ? nextOffset : null,
      inputModes: snap.inputModes,
    }
  })
  instance.pending = task.then(
    () => undefined,
    () => undefined,
  )
  return task
}

function buildRemoteSnapshotPage(params: {
  readonly snapshotVersion: number
  readonly seq: number
  readonly cols: number
  readonly rows: number
  readonly text: string
  readonly totalBytes: number
  readonly inputModes: TerminalInputModes
  readonly requestedOffset: number
}) {
  const startOffset = clampUtf16BoundaryLeft(
    params.text,
    Math.min(params.requestedOffset, params.text.length),
  )
  const snapshotEnvelopeOverheadBytes = measureJsonBytes({
    kind: 'snapshot',
    snapshotVersion: params.snapshotVersion,
    seq: params.seq,
    cols: params.cols,
    rows: params.rows,
    offset: startOffset,
    totalBytes: params.totalBytes,
    text: '',
    nextOffset: Math.max(params.text.length, 9999),
    inputModes: params.inputModes,
  })
  const { slice, nextOffset } = splitUtf16ByBudgets(
    params.text,
    startOffset,
    snapshotEnvelopeOverheadBytes,
    MAX_JSON_EVENT_PAYLOAD_BYTES,
  )
  const hasMore = nextOffset < params.text.length
  return {
    kind: 'snapshot' as const,
    snapshotVersion: params.snapshotVersion,
    seq: params.seq,
    cols: params.cols,
    rows: params.rows,
    offset: startOffset,
    totalBytes: params.totalBytes,
    text: slice,
    nextOffset: hasMore ? nextOffset : null,
    inputModes: params.inputModes,
  }
}

function handleRemoteView(
  req: Extract<TerminalWorkerRequest, { type: 'remote-view' }>,
): Promise<unknown> {
  const instance = instances.get(req.terminalId)
  if (!instance) return Promise.reject(new Error('Terminal instance not found.'))
  const task = instance.pending.then(() => {
    const now = Date.now()
    for (const entry of instances.values()) {
      dropExpiredSnapshot(entry, now)
      entry.estimatedResidentBytes = computeInstanceResidentBytes(entry)
    }

    const modes = currentInputModes(instance)
    const requestingNextPage = req.offset !== undefined && req.offset > 0
    const geometryMatches =
      (req.expectedCols === undefined || req.expectedCols === instance.cols) &&
      (req.expectedRows === undefined || req.expectedRows === instance.rows)

    if (!requestingNextPage && req.fromSeq !== undefined && geometryMatches) {
      if (req.fromSeq === instance.seq) {
        return {
          kind: 'unchanged' as const,
          seq: instance.seq,
          cols: instance.cols,
          rows: instance.rows,
          inputModes: modes,
        }
      }
      if (req.fromSeq >= instance.earliestCoveredSeq && req.fromSeq < instance.seq) {
        const chunks: Array<{ seq: number; previousSeq: number; data: string }> = []
        let expectedPrev = req.fromSeq
        let runningBytes = measureJsonBytes({
          kind: 'delta',
          fromSeq: req.fromSeq,
          toSeq: instance.seq,
          hasMore: false,
          chunks: [],
          cols: instance.cols,
          rows: instance.rows,
          inputModes: modes,
        })
        for (
          let i = instance.ringHead + (req.fromSeq - instance.earliestCoveredSeq);
          i < instance.deltaRing.length;
          i++
        ) {
          const entry = instance.deltaRing[i]!
          if (entry.previousSeq > expectedPrev) break
          if (chunks.length >= 256) break
          const candidate = {
            seq: entry.seq,
            previousSeq: entry.previousSeq,
            data: entry.data,
          }
          const candidateBytes = measureJsonBytes(candidate) + (chunks.length > 0 ? 1 : 0)
          if (runningBytes + candidateBytes > MAX_JSON_EVENT_PAYLOAD_BYTES) {
            break
          }
          chunks.push(candidate)
          runningBytes += candidateBytes
          expectedPrev = entry.seq
        }
        if (chunks.length > 0) {
          const last = chunks[chunks.length - 1]!
          return {
            kind: 'delta' as const,
            fromSeq: req.fromSeq,
            toSeq: last.seq,
            hasMore: last.seq < instance.seq,
            chunks,
            cols: instance.cols,
            rows: instance.rows,
            inputModes: modes,
          }
        }
      }
    }

    let requestedOffset = req.offset ?? 0
    const uncachedMeta = instance.uncachedRemoteViewport
    if (
      requestingNextPage &&
      geometryMatches &&
      uncachedMeta !== undefined &&
      uncachedMeta.expiresAt >= now &&
      req.snapshotVersion === uncachedMeta.version &&
      uncachedMeta.seq === instance.seq &&
      uncachedMeta.cols === instance.cols &&
      uncachedMeta.rows === instance.rows
    ) {
      const viewportText = trimSerializedScrollback(instance.serialize.serialize({ scrollback: 0 }))
      if (
        viewportText.length === uncachedMeta.totalChars &&
        createHash('sha256').update(viewportText).digest('hex') === uncachedMeta.sha256
      ) {
        uncachedMeta.expiresAt = Math.min(
          uncachedMeta.createdAt + REMOTE_SNAPSHOT_MAX_LIFETIME_MS,
          now + REMOTE_SNAPSHOT_IDLE_TTL_MS,
        )
        const page = buildRemoteSnapshotPage({
          snapshotVersion: uncachedMeta.version,
          seq: uncachedMeta.seq,
          cols: uncachedMeta.cols,
          rows: uncachedMeta.rows,
          text: viewportText,
          totalBytes: uncachedMeta.totalBytes,
          inputModes: modes,
          requestedOffset,
        })
        return page
      }
      instance.uncachedRemoteViewport = undefined
    }

    let snap = instance.remoteSnapshot
    const canContinueExisting =
      requestingNextPage &&
      geometryMatches &&
      snap !== undefined &&
      snap.expiresAt >= now &&
      (req.snapshotVersion === undefined || snap.version === req.snapshotVersion) &&
      snap.cols === instance.cols &&
      snap.rows === instance.rows

    if (canContinueExisting && snap) {
      snap.expiresAt = Math.min(
        snap.createdAt + REMOTE_SNAPSHOT_MAX_LIFETIME_MS,
        now + REMOTE_SNAPSHOT_IDLE_TTL_MS,
      )
    } else {
      requestedOffset = 0
      const canReuseFresh =
        snap !== undefined &&
        snap.expiresAt >= now &&
        snap.cols === instance.cols &&
        snap.rows === instance.rows &&
        (snap.seq === instance.seq || now - snap.createdAt <= REMOTE_SNAPSHOT_REUSE_WINDOW_MS)
      if (canReuseFresh && snap) {
        snap.expiresAt = Math.min(
          snap.createdAt + REMOTE_SNAPSHOT_MAX_LIFETIME_MS,
          now + REMOTE_SNAPSHOT_IDLE_TTL_MS,
        )
      } else {
        instance.remoteSnapshot = undefined
        instance.estimatedResidentBytes = computeInstanceResidentBytes(instance)
        const configuredScrollback = instance.terminal.options.scrollback ?? MAX_SCROLLBACK_LINES
        const scrollbackLevels = [configuredScrollback, 256, 64, 0].filter(
          (level, idx, arr) => level <= configuredScrollback && arr.indexOf(level) === idx,
        )
        let chosen: { text: string; totalBytes: number } | undefined
        let evictedOthers = false
        let viewportFallbackText = ''
        for (const scrollback of scrollbackLevels) {
          const serialized = trimSerializedScrollback(instance.serialize.serialize({ scrollback }))
          if (scrollback === 0) viewportFallbackText = serialized
          const totalBytes = Buffer.byteLength(serialized, 'utf8')
          const nextRemoteBytes = totalBytes * 2
          const baseInstanceBytes = computeInstanceResidentBytes(instance)
          let baseTotalBytes = totalEstimatedResidentBytes()
          if (baseTotalBytes + nextRemoteBytes > MAX_TOTAL_RESIDENT_BYTES && !evictedOthers) {
            evictedOthers = true
            for (const other of instances.values()) {
              if (other !== instance && other.remoteSnapshot) {
                other.remoteSnapshot = undefined
                other.estimatedResidentBytes = computeInstanceResidentBytes(other)
              }
            }
            baseTotalBytes = totalEstimatedResidentBytes()
          }
          if (
            baseInstanceBytes + nextRemoteBytes <= MAX_INSTANCE_RESIDENT_BYTES &&
            baseTotalBytes + nextRemoteBytes <= MAX_TOTAL_RESIDENT_BYTES
          ) {
            chosen = { text: serialized, totalBytes }
            break
          }
        }
        if (!chosen) {
          const totalBytes = Buffer.byteLength(viewportFallbackText, 'utf8')
          const sha256 = createHash('sha256').update(viewportFallbackText).digest('hex')
          const existingUncached = instance.uncachedRemoteViewport
          let meta: UncachedRemoteViewportMeta
          if (
            existingUncached !== undefined &&
            existingUncached.expiresAt >= now &&
            existingUncached.seq === instance.seq &&
            existingUncached.cols === instance.cols &&
            existingUncached.rows === instance.rows &&
            existingUncached.totalChars === viewportFallbackText.length &&
            existingUncached.totalBytes === totalBytes &&
            existingUncached.sha256 === sha256
          ) {
            existingUncached.expiresAt = Math.min(
              existingUncached.createdAt + REMOTE_SNAPSHOT_MAX_LIFETIME_MS,
              now + REMOTE_SNAPSHOT_IDLE_TTL_MS,
            )
            meta = existingUncached
          } else {
            meta = {
              version: nextRemoteSnapshotVersion++,
              seq: instance.seq,
              cols: instance.cols,
              rows: instance.rows,
              totalChars: viewportFallbackText.length,
              totalBytes,
              sha256,
              createdAt: now,
              expiresAt: now + REMOTE_SNAPSHOT_IDLE_TTL_MS,
            }
            instance.uncachedRemoteViewport = meta
          }
          return buildRemoteSnapshotPage({
            snapshotVersion: meta.version,
            seq: meta.seq,
            cols: meta.cols,
            rows: meta.rows,
            text: viewportFallbackText,
            totalBytes: meta.totalBytes,
            inputModes: modes,
            requestedOffset: 0,
          })
        }
        instance.uncachedRemoteViewport = undefined
        snap = {
          version: nextRemoteSnapshotVersion++,
          seq: instance.seq,
          text: chosen.text,
          totalBytes: chosen.totalBytes,
          cols: instance.cols,
          rows: instance.rows,
          inputModes: modes,
          createdAt: now,
          expiresAt: now + REMOTE_SNAPSHOT_IDLE_TTL_MS,
        }
        instance.remoteSnapshot = snap
        instance.estimatedResidentBytes = computeInstanceResidentBytes(instance)
      }
    }

    return buildRemoteSnapshotPage({
      snapshotVersion: snap.version,
      seq: snap.seq,
      cols: snap.cols,
      rows: snap.rows,
      text: snap.text,
      totalBytes: snap.totalBytes,
      inputModes: snap.inputModes,
      requestedOffset,
    })
  })
  instance.pending = task.then(
    () => undefined,
    () => undefined,
  )
  return task
}

const MAX_TAIL_BYTES_HARD_CAP = MAX_MCP_TERMINAL_TAIL_BYTES
const MIN_TAIL_BYTES = 256

function stripAnsiAndControl(line: string): string {
  // Defense-in-depth stripping for any residual escape sequences or C0 controls (preserve \t).
  let cleaned = ''
  let i = 0
  while (i < line.length) {
    const code = line.charCodeAt(i)
    if (code === 0x1b) {
      const next = line.charCodeAt(i + 1)
      if (next === 0x5b) {
        // CSI: ESC [ ... [@-~]
        i += 2
        while (i < line.length) {
          const c = line.charCodeAt(i)
          i += 1
          if (c >= 0x40 && c <= 0x7e) break
        }
        continue
      }
      if (next === 0x5d || next === 0x50 || next === 0x5e || next === 0x5f) {
        // OSC / DCS / PM / APC: terminated by BEL or ST (ESC \)
        i += 2
        while (i < line.length) {
          const c = line.charCodeAt(i)
          if (c === 0x07) {
            i += 1
            break
          }
          if (c === 0x1b && line.charCodeAt(i + 1) === 0x5c) {
            i += 2
            break
          }
          i += 1
        }
        continue
      }
      i += Math.min(2, line.length - i)
      continue
    }
    if ((code < 0x20 && code !== 0x09) || code === 0x7f) {
      i += 1
      continue
    }
    cleaned += line[i]
    i += 1
  }
  return cleaned
}

function sliceTailUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  // Binary search shortest start index whose UTF-8 tail fits within maxBytes.
  let lo = 0
  let hi = text.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (Buffer.byteLength(text.slice(mid), 'utf8') <= maxBytes) {
      hi = mid
    } else {
      lo = mid + 1
    }
  }
  let start = lo
  // Avoid starting on a low surrogate half.
  if (
    start > 0 &&
    start < text.length &&
    text.charCodeAt(start) >= 0xdc00 &&
    text.charCodeAt(start) <= 0xdfff
  ) {
    start += 1
  }
  return text.slice(start)
}

function handleTail(req: Extract<TerminalWorkerRequest, { type: 'tail' }>): Promise<unknown> {
  const instance = instances.get(req.terminalId)
  if (!instance) return Promise.reject(new Error('Terminal instance not found.'))
  const task = instance.pending.then(() => {
    const budget = Math.min(
      MAX_TAIL_BYTES_HARD_CAP,
      Math.max(MIN_TAIL_BYTES, Math.trunc(req.maxBytes)),
    )
    const buffer = instance.terminal.buffer.active
    let bottom = buffer.length - 1
    // Skip trailing blank screen rows below the active cursor/prompt.
    while (bottom >= 0) {
      const line = buffer.getLine(bottom)
      const text = line ? stripAnsiAndControl(line.translateToString(true)) : ''
      if (text.length > 0) break
      bottom -= 1
    }
    if (bottom < 0) {
      return { text: '', truncated: false }
    }

    const collected: string[] = []
    let usedBytes = 0
    let truncated = false
    let row = bottom
    while (row >= 0) {
      // Reconstruct logical line across xterm soft-wrapped rows so long paths/lines stay intact.
      let startRow = row
      while (startRow > 0 && buffer.getLine(startRow)?.isWrapped) {
        startRow -= 1
      }
      let logicalText = ''
      for (let r = startRow; r <= row; r += 1) {
        const segmentLine = buffer.getLine(r)
        if (!segmentLine) continue
        if (r === row) {
          logicalText += segmentLine.translateToString(true)
        } else {
          // Match xterm's getWrappedLineTrimmedLength: exclude the trailing layout padding cell
          // left when a double-width (CJK/emoji) character wraps onto the next physical row.
          let endCol = segmentLine.length
          const nextLine = buffer.getLine(r + 1)
          if (endCol > 0 && nextLine?.getCell(0)?.getWidth() === 2) {
            const lastCell = segmentLine.getCell(endCol - 1)
            if (lastCell && lastCell.getWidth() === 1 && lastCell.getChars() === '') {
              endCol -= 1
            }
          }
          logicalText += segmentLine.translateToString(false, 0, endCol)
        }
      }
      const text = stripAnsiAndControl(logicalText)
      const lineBytes = Buffer.byteLength(text, 'utf8')
      const separatorBytes = collected.length > 0 ? 1 : 0
      if (usedBytes + separatorBytes + lineBytes > budget) {
        const remainingBudget = budget - usedBytes - separatorBytes
        if (collected.length === 0) {
          collected.push(sliceTailUtf8(text, budget))
        } else if (remainingBudget >= 64) {
          collected.push(sliceTailUtf8(text, remainingBudget))
        }
        truncated = true
        row = startRow - 1
        break
      }
      collected.push(text)
      usedBytes += separatorBytes + lineBytes
      row = startRow - 1
    }
    if (!truncated && row >= 0) {
      for (let check = row; check >= 0; check -= 1) {
        const line = buffer.getLine(check)
        if (line && stripAnsiAndControl(line.translateToString(true)).length > 0) {
          truncated = true
          break
        }
      }
    }
    collected.reverse()
    return { text: collected.join('\n'), truncated }
  })
  instance.pending = task.then(
    () => undefined,
    () => undefined,
  )
  return task
}

function handleDestroy(req: Extract<TerminalWorkerRequest, { type: 'destroy' }>): unknown {
  const instance = instances.get(req.terminalId)
  if (instance) {
    instances.delete(req.terminalId)
    instance.pinnedSnapshot = undefined
    instance.remoteSnapshot = undefined
    instance.uncachedRemoteViewport = undefined
    instance.deltaRing = []
    instance.ringHead = 0
    instance.ringUtf8Bytes = 0
    instance.serialize.dispose()
    instance.terminal.dispose()
  }
  return { destroyed: true, remaining: instances.size }
}

parentPort?.on('message', (message: TerminalWorkerRequest) => {
  void (async () => {
    try {
      let value: unknown
      switch (message.type) {
        case 'create':
          value = handleCreate(message)
          break
        case 'set-visibility':
          value = handleSetVisibility(message)
          break
        case 'feed':
          value = await handleFeed(message)
          break
        case 'resize':
          value = await handleResize(message)
          break
        case 'snapshot':
          value = await handleSnapshot(message)
          break
        case 'remote-view':
          value = await handleRemoteView(message)
          break
        case 'tail':
          value = await handleTail(message)
          break
        case 'destroy':
          value = handleDestroy(message)
          break
      }
      postWorkerMessage({ type: 'reply', id: message.id, ok: true, value })
    } catch (error) {
      postWorkerMessage({
        type: 'reply',
        id: message.id,
        ok: false,
        error: error instanceof Error ? error.message : 'Terminal worker operation failed.',
      })
    }
  })()
})
