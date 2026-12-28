/* oxlint-disable no-await-in-loop -- Reverse tracing is sequential. Cooperative yields bound each CPU slice. */
import { createHash } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { join } from 'node:path'

import type { SessionCheckpointRecord, WorkspaceChangesRepository } from '@pact/persistence'

import {
  SESSION_LINE_ORIGINS_MAX_CHECKPOINTS,
  SESSION_LINE_ORIGINS_MAX_FILE_BYTES,
  SESSION_LINE_ORIGINS_MAX_LINES,
  SESSION_LINE_ORIGINS_MAX_RESPONSE_BYTES,
  SESSION_LINE_ORIGINS_MAX_TOTAL_BLOB_BYTES,
  SESSION_LINE_ORIGINS_TIMEOUT_MS,
  type SessionLineOriginBlock,
  type SessionLineOrigins,
  type SessionLineOriginsReadInput,
  type SessionLineOriginsReasonCode,
  WORKSPACE_CHANGE_FILES,
} from '@pact/contracts'

import {
  batchCheckObjectSizes,
  computeGitBlobOid,
  verifyCheckpointRef,
  hasSymlinkAncestor,
  isEnoentOrEnotdir,
  isProtectedLiveDbPath,
  readBlobBytes,
  readTreeEntriesForPaths,
  type ProtectedLiveDbScope,
  type VerifiedGitRoot,
} from './git-checkpoint-store'
import { isPathVisibleInGitWorktree, readBoundedLiveRegularFile } from './working-tree-diff'
import { WorkspaceGitTimeoutError } from './workspace-git'
import { validateSafeRelativePath, WorkspaceChangeError } from './workspace-restore-engine'

const MAX_EDIT_DISTANCE = 2048
const reasons: Record<SessionLineOriginsReasonCode, string> = {
  non_git: 'Line origins require a Git project.',
  file_missing: 'The selected file does not exist.',
  binary_file: 'Binary files do not support line origins.',
  too_large: 'Line origins require a file of at most 1 MiB.',
  too_many_lines: 'Line origins support at most 100,000 lines.',
  cancelled: 'Line origin tracing was cancelled.',
  timed_out: 'Line origin tracing exceeded its time limit.',
  checkpoint_unavailable: 'An earlier file version is unavailable.',
  edit_distance_exceeded: 'Line origin comparison exceeded the edit distance limit.',
  blob_budget_exceeded: 'Line origin history exceeded the 8 MiB blob limit.',
  history_truncated: 'The recorded file list was truncated.',
  unavailable: 'The selected file is unavailable for line origins.',
}

export class LineOriginError extends Error {
  constructor(
    readonly code: SessionLineOriginsReasonCode,
    message = reasons[code],
  ) {
    super(message)
  }
}

type Source = Pick<SessionLineOriginBlock, 'sourceKey' | 'origin'>
const unknownSource: Source = {
  sourceKey: 'unavailable',
  origin: { kind: 'untracked_or_unavailable' },
}
const beforeWindow: Source = {
  sourceKey: 'before_window',
  origin: { kind: 'before_retained_window' },
}

type FileKey = Pick<SessionLineOriginsReadInput, 'sessionId' | 'path'>

export function unavailableLineOrigins(
  { sessionId, path }: FileKey,
  unavailableReasonCode: SessionLineOriginsReasonCode,
  unavailableReason = reasons[unavailableReasonCode],
): SessionLineOrigins {
  return {
    sessionId,
    path,
    contentHash: null,
    lineCount: 0,
    completeness: 'unavailable',
    unavailableReason,
    unavailableReasonCode,
    inspectedSteps: 0,
    blocks: [],
  }
}

export interface SessionLineTransition {
  step: Candidates[number]['step']
  preBlobOid: string | null
  postBlobOid: string | null
  undone: boolean
}

type HistoryEntry = SessionLineTransition | { baselineBlobOid: string | null }

function splitLines(text: string): string[] {
  return text.length === 0 ? [] : text.split(/\r\n|\r|\n/u, SESSION_LINE_ORIGINS_MAX_LINES + 1)
}

function recordedSource(step: Candidates[number]['step']): Source {
  const {
    runId,
    changeSetId,
    userMessageId,
    agentId,
    roleId,
    roleSlug,
    roleDisplayName,
    promptSummary,
    promptKind,
  } = step
  if (!userMessageId) return unknownSource
  return {
    sourceKey: 'run:' + runId,
    origin: {
      kind: 'recorded_step',
      runId,
      changeSetId,
      userMessageId,
      agentId,
      roleId,
      roleSlug,
      roleDisplayName,
      promptSummary,
      promptKind,
      timestampIso: step.finalizedAt ?? step.createdAt,
    },
  }
}

function tookInsertion(row: Int32Array, i: number) {
  return i === 0 || (i < row.length && row[i - 1]! < row[i]!)
}

// Map newer line indices back to older indices. -1 denotes an insertion.
// Row d stores only its d+1 reachable diagonals (at most ~8 MiB across all rows).
async function reverseMatches(older: string[], newer: string[], tick: () => Promise<void>) {
  const matches = new Int32Array(newer.length).fill(-1)
  let start = 0
  let n = older.length
  let m = newer.length
  while (start < n && start < m && older[start] === newer[start]) {
    matches[start] = start
    start++
    if (!(start % 512)) await tick()
  }
  while (n > start && m > start && older[n - 1] === newer[m - 1]) {
    matches[--m] = --n
    if (!(m % 512)) await tick()
  }
  if (Math.abs(n - m) > MAX_EDIT_DISTANCE) return undefined
  if (n === start || m === start) return matches

  const trace: Int32Array[] = []
  let work = 0
  for (let d = 0; d <= MAX_EDIT_DISTANCE; d++) {
    const previous = trace[d - 1]
    const row = new Int32Array(d + 1)
    trace.push(row)
    for (let i = 0; i <= d; i++) {
      if (++work % 256 === 0) await tick()
      let x = !previous ? start : tookInsertion(previous, i) ? previous[i]! : previous[i - 1]! + 1
      let y = x - (2 * i - d)
      while (x < n && y < m && older[x] === newer[y]) {
        x++
        y++
        if (++work % 256 === 0) await tick()
      }
      row[i] = x
      if (x < n || y < m) continue
      for (let depth = d; depth > 0; depth--) {
        const prior = trace[depth - 1]!
        const index = (x - y + depth) / 2
        const insertion = tookInsertion(prior, index)
        const prevX = insertion ? prior[index]! : prior[index - 1]!
        const prevY = prevX - (x - y + (insertion ? 1 : -1))
        while (x > prevX && y > prevY) matches[--y] = --x
        x = prevX
        y = prevY
      }
      return matches
    }
  }
  return undefined
}

/** Newest first. Each transition's non-null OIDs must be in blobs when it is yielded. */
export async function computeSessionLineOrigins(
  input: FileKey & {
    targetText: string
    targetBlobOid?: string | undefined
    transitions: readonly HistoryEntry[] | AsyncIterable<HistoryEntry>
    isLiveTarget: boolean
    blobs: ReadonlyMap<string, string>
    signal?: AbortSignal
    deadlineAt?: number
  },
): Promise<SessionLineOrigins> {
  const { sessionId, path, targetText, signal, transitions, blobs } = input
  signal?.throwIfAborted()
  let slice = performance.now()
  const deadline = input.deadlineAt ?? slice + SESSION_LINE_ORIGINS_TIMEOUT_MS
  const check = () => {
    signal?.throwIfAborted()
    if (performance.now() >= deadline) throw new LineOriginError('timed_out')
  }
  async function tick() {
    check()
    if (performance.now() - slice < 5) return
    await new Promise<void>((resolve) => setImmediate(resolve))
    check()
    slice = performance.now()
  }
  if (Buffer.byteLength(targetText) > SESSION_LINE_ORIGINS_MAX_FILE_BYTES)
    return unavailableLineOrigins(input, 'too_large')
  if (targetText.includes('\0')) return unavailableLineOrigins(input, 'binary_file')
  let current = splitLines(targetText)
  const lineCount = current.length
  if (lineCount > SESSION_LINE_ORIGINS_MAX_LINES)
    return unavailableLineOrigins(input, 'too_many_lines')
  const result: SessionLineOrigins = {
    sessionId,
    path,
    contentHash: createHash('sha256').update(targetText).digest('hex'),
    lineCount,
    completeness: 'complete',
    unavailableReason: null,
    unavailableReasonCode: null,
    inspectedSteps: 0,
    blocks: [],
  }
  if (lineCount === 0) return result
  // Only surviving target lines need to move through each earlier version.
  const positions = new Int32Array(lineCount)
  for (let i = 0; i < lineCount; i++) positions[i] = i
  const sources: (Source | undefined)[] = []
  let unresolved = lineCount
  let currentOid: string | null | undefined = input.targetBlobOid
  let currentText = targetText
  let issue: LineOriginError | undefined

  async function rewind(oid: string | null, source: Source) {
    if (oid === currentOid) return
    const text = oid === null ? '' : blobs.get(oid)
    if (text === undefined) throw new LineOriginError('checkpoint_unavailable')
    currentOid = oid
    if (text === currentText) return
    const older = splitLines(text)
    if (older.length > SESSION_LINE_ORIGINS_MAX_LINES) throw new LineOriginError('too_many_lines')
    const matches = oid === null ? null : await reverseMatches(older, current, tick)
    if (matches === undefined) throw new LineOriginError('edit_distance_exceeded')
    for (let i = 0; i < lineCount; i++) {
      if (!(i % 512)) await tick()
      if (sources[i]) continue
      const previous = matches?.[positions[i]!] ?? -1
      if (previous >= 0) positions[i] = previous
      else {
        sources[i] = source
        unresolved--
        if (source === unknownSource)
          issue ??= new LineOriginError(
            'unavailable',
            'The recorded step has no visible source message.',
          )
      }
    }
    current = older
    currentText = text
  }

  try {
    check()
    for await (const entry of transitions) {
      check()
      if ('baselineBlobOid' in entry) {
        await rewind(entry.baselineBlobOid, {
          sourceKey: 'external:baseline',
          origin: { kind: 'external_or_unrecorded' },
        })
        break
      }
      const { step, preBlobOid, postBlobOid, undone } = entry
      result.inspectedSteps++
      const skipUndone = input.isLiveTarget && undone
      await rewind(skipUndone ? preBlobOid : postBlobOid, {
        sourceKey: 'external:' + step.changeSetId,
        origin: { kind: 'external_or_unrecorded' },
      })
      if (unresolved && !skipUndone && preBlobOid !== postBlobOid)
        await rewind(preBlobOid, recordedSource(step))
      if (
        !unresolved ||
        preBlobOid === null ||
        result.inspectedSteps === SESSION_LINE_ORIGINS_MAX_CHECKPOINTS
      )
        break
    }
  } catch (error) {
    signal?.throwIfAborted()
    if (!(error instanceof LineOriginError)) throw error
    issue = error
  }
  if (issue) {
    result.completeness = 'partial'
    result.unavailableReason = issue.message
    result.unavailableReasonCode = issue.code
  }
  const fallback = issue ? unknownSource : beforeWindow
  // Reserve room for a final unknown span and the partial-result diagnostic.
  let bytes = Buffer.byteLength(JSON.stringify(result)) + 256
  for (let i = 0; i < lineCount;) {
    const source = sources[i] ?? fallback
    const startLine = i + 1
    do {
      i++
    } while (i < lineCount && (sources[i] ?? fallback).sourceKey === source.sourceKey)
    const block = { startLine, endLine: i, ...source }
    bytes += Buffer.byteLength(JSON.stringify(block)) + 1
    if (bytes > SESSION_LINE_ORIGINS_MAX_RESPONSE_BYTES) {
      result.completeness = 'partial'
      result.unavailableReasonCode = 'history_truncated'
      result.unavailableReason = 'Line origins exceeded the response byte limit.'
      const last = result.blocks.at(-1)
      if (last?.sourceKey === unknownSource.sourceKey) last.endLine = lineCount
      else result.blocks.push({ startLine, endLine: lineCount, ...unknownSource })
      break
    }
    result.blocks.push(block)
  }
  return result
}

function decodeFile(bytes: Buffer) {
  if (bytes.includes(0)) throw new LineOriginError('binary_file')
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    throw new LineOriginError('unavailable', 'Line origins require UTF-8 text.')
  }
}

async function treeBlob(
  root: VerifiedGitRoot,
  cp: SessionCheckpointRecord,
  path: string,
  signal: AbortSignal,
) {
  if (cp.skippedPaths.includes(path))
    throw new LineOriginError('too_large', 'The checkpoint skipped this file.')
  const entry = (
    await readTreeEntriesForPaths(
      root.topLevel,
      cp.treeOid,
      [path],
      signal,
      undefined,
      'background',
    )
  ).get(path)
  if (!entry && cp.incomplete) throw new LineOriginError('checkpoint_unavailable')
  if (entry && entry.mode !== '100644' && entry.mode !== '100755')
    throw new LineOriginError('unavailable', 'Line origins require a regular file.')
  return entry?.oid ?? null
}

export async function readLineOriginTarget(
  root: VerifiedGitRoot,
  path: string,
  head: SessionCheckpointRecord | undefined,
  protectedDb: ProtectedLiveDbScope,
  signal: AbortSignal,
) {
  let bytes: Buffer
  let oid: string | undefined
  if (head) {
    const blob = await treeBlob(root, head, path, signal)
    if (!blob) throw new LineOriginError('file_missing')
    const size = (
      await batchCheckObjectSizes(root.topLevel, [blob], signal, undefined, 'background')
    ).get(blob)
    if (size === undefined) throw new LineOriginError('checkpoint_unavailable')
    if (size > SESSION_LINE_ORIGINS_MAX_FILE_BYTES) throw new LineOriginError('too_large')
    bytes = await readBlobBytes(
      root.topLevel,
      blob,
      signal,
      SESSION_LINE_ORIGINS_MAX_FILE_BYTES,
      undefined,
      'background',
    )
    oid = blob
  } else {
    const absolute = join(root.scopeRoot, path)
    if (
      isProtectedLiveDbPath(absolute, protectedDb) ||
      (await hasSymlinkAncestor(root.scopeRoot, path, new Map()))
    )
      throw new LineOriginError('unavailable')
    const info = await lstat(absolute, { bigint: true }).catch((error: unknown) => {
      if (isEnoentOrEnotdir(error)) throw new LineOriginError('file_missing')
      throw error
    })
    if (
      !info.isFile() ||
      isProtectedLiveDbPath(absolute, protectedDb, info) ||
      !(await isPathVisibleInGitWorktree(root, path, signal))
    )
      throw new LineOriginError('unavailable')
    const live = await readBoundedLiveRegularFile(
      root.scopeRoot,
      path,
      absolute,
      info,
      protectedDb,
      SESSION_LINE_ORIGINS_MAX_FILE_BYTES,
      signal,
    )
    if (live.kind === 'too_large') throw new LineOriginError('too_large')
    if (live.kind !== 'ok') throw new LineOriginError('unavailable')
    bytes = live.bytes
  }
  const text = decodeFile(bytes)
  return {
    text,
    oid,
    byteLength: bytes.byteLength,
    contentHash: createHash('sha256').update(bytes).digest('hex'),
  }
}

type Candidates = ReturnType<WorkspaceChangesRepository['listFileOriginStepCandidates']>

export function traceLineOriginHistory(
  input: FileKey,
  target: Awaited<ReturnType<typeof readLineOriginTarget>>,
  root: VerifiedGitRoot,
  candidates: Candidates,
  isLiveTarget: boolean,
  sessionBaseline: SessionCheckpointRecord | undefined,
  checkRemotePath: (path: string) => void,
  resolveRange: (
    fromCheckpointId: string,
    toCheckpointId: string,
  ) => {
    baseline: SessionCheckpointRecord
    latest: SessionCheckpointRecord | undefined
  },
  signal: AbortSignal,
  deadlineAt: number,
  cancellation: AbortSignal,
) {
  const blobs = new Map<string, string>()
  const entries = new Map<string, string | null>()
  if (target.oid) blobs.set(target.oid, target.text)
  let bytes = target.byteLength
  const lookup = async (cp: SessionCheckpointRecord, file: string) => {
    if (!target.oid && !blobs.size)
      blobs.set(computeGitBlobOid(Buffer.from(target.text), cp.treeOid.length), target.text)
    const key = cp.id + ':' + file
    const cached = entries.get(key)
    if (cached !== undefined) return cached
    const oid = await treeBlob(root, cp, file, signal)
    entries.set(key, oid)
    return oid
  }
  async function loadBlobs(...oids: (string | null)[]) {
    const needed = [...new Set(oids)].filter(
      (oid): oid is string => oid !== null && !blobs.has(oid),
    )
    const sizes = await batchCheckObjectSizes(
      root.topLevel,
      needed,
      signal,
      undefined,
      'background',
    )
    for (const oid of needed) {
      const size = sizes.get(oid)
      if (size === undefined) throw new LineOriginError('checkpoint_unavailable')
      if (size > SESSION_LINE_ORIGINS_MAX_FILE_BYTES) throw new LineOriginError('too_large')
      bytes += size
      if (bytes > SESSION_LINE_ORIGINS_MAX_TOTAL_BLOB_BYTES)
        throw new LineOriginError('blob_budget_exceeded')
      const data = await readBlobBytes(
        root.topLevel,
        oid,
        signal,
        SESSION_LINE_ORIGINS_MAX_FILE_BYTES,
        undefined,
        'background',
      )
      blobs.set(oid, decodeFile(data))
    }
  }
  async function* transitions(): AsyncGenerator<HistoryEntry> {
    let oldestSequence = Infinity
    let path = input.path
    try {
      for (const { step, files } of candidates) {
        signal.throwIfAborted()
        if (performance.now() >= deadlineAt) throw new LineOriginError('timed_out')
        const changedFile =
          files.find((file) => file.path === path) ??
          (isLiveTarget
            ? files.find((file) => file.undone && file.previousPath === path)
            : undefined)
        const previousPath = changedFile?.previousPath
        if (previousPath) checkRemotePath(previousPath)
        if (step.postCheckpointState === 'pruned' || !step.postCheckpointId) return
        // With only the post image retained, trace the external gap but not the step itself.
        const preId = step.preCheckpointState === 'pruned' ? null : step.preCheckpointId
        const { baseline, latest } = resolveRange(
          preId ?? step.postCheckpointId,
          step.postCheckpointId,
        )
        if (!latest) return
        const previous = previousPath ? validateSafeRelativePath(previousPath) : path
        const undone = isLiveTarget && !!preId && !!changedFile?.undone
        const postBlobOid = undone ? null : await lookup(latest, path)
        const preBlobOid = preId ? await lookup(baseline, previous) : postBlobOid
        if (!changedFile && preBlobOid === null && step.fileCount >= WORKSPACE_CHANGE_FILES)
          throw new LineOriginError('history_truncated')
        // A sibling-only round must not turn a later Undo into an external edit.
        if (preId && !changedFile && preBlobOid !== null && preBlobOid === postBlobOid) continue
        oldestSequence = baseline.sequence
        await loadBlobs(postBlobOid, preBlobOid)
        yield { step, preBlobOid, postBlobOid, undone }
        if (!preId) return
        path = previous
      }
      // Only natural exhaustion proves that we may cross the gap to the session baseline.
      if (
        candidates.length < SESSION_LINE_ORIGINS_MAX_CHECKPOINTS &&
        sessionBaseline &&
        sessionBaseline.sequence < oldestSequence &&
        (await verifyCheckpointRef(
          root.topLevel,
          sessionBaseline.refName,
          sessionBaseline.treeOid,
          signal,
          sessionBaseline.commitOid,
        ))
      ) {
        const baselineBlobOid = await lookup(sessionBaseline, path)
        await loadBlobs(baselineBlobOid)
        yield { baselineBlobOid }
      }
    } catch (error) {
      cancellation.throwIfAborted()
      if (
        error instanceof LineOriginError ||
        (error instanceof WorkspaceChangeError && error.code === 'PERMISSION_DENIED')
      )
        throw error
      throw new LineOriginError(
        signal.aborted || error instanceof WorkspaceGitTimeoutError
          ? 'timed_out'
          : 'checkpoint_unavailable',
      )
    }
  }
  return computeSessionLineOrigins({
    sessionId: input.sessionId,
    path: input.path,
    targetText: target.text,
    isLiveTarget,
    targetBlobOid: target.oid,
    transitions: transitions(),
    blobs,
    deadlineAt,
    signal: cancellation,
  })
}
