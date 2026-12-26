import { basename, isAbsolute, relative, resolve, sep } from 'node:path'

import type {
  SessionAssistantBatchedHeadRow,
  SessionAssistantCitationSnapshot,
  SessionAssistantMessageHeader,
  SessionAssistantStreamingHeader,
} from '@pact/persistence'

import {
  hasWindowsReservedDeviceSegment,
  isRemoteSensitivePath,
  isUncOrDevicePath,
  normalizeLocalMediaPath,
} from '@pact/contracts'
import {
  SESSION_CITATION_BATCH_HEAD_BYTES,
  SESSION_CITATION_SINGLE_READ_MAX_BYTES,
} from '@pact/persistence'

const MAX_CACHED_SESSIONS = 16
const MAX_CITATIONS_PER_SESSION = 512
const MAX_QUERY_CACHE_PER_SESSION = 256
const QUERY_CACHE_TTL_MS = 5 * 60 * 1000
const MAX_CACHED_MESSAGES = 512
const MAX_MESSAGE_CACHE_BYTES = 4 * 1024 * 1024
const MAX_BYTES_PER_CACHED_MESSAGE = 64 * 1024
const MESSAGE_CACHE_TTL_MS = 10 * 60 * 1000
const MAX_PATHS_PER_MESSAGE = 128
const MAX_SHARED_SCAN_DURATION_MS = 30_000
const HOT_CACHE_MESSAGES_PER_SCOPE = 64
const HOT_CACHE_BYTES_PER_SCOPE = 512 * 1024
const PAGE_LIMIT = 16
const JS_SCAN_WINDOW_CHARS = 64 * 1024
const JS_SCAN_OVERLAP_CHARS = 4 * 1024
const MAX_CANDIDATE_RAW_LENGTH = 4096 + 64

const PACT_INTERNAL_SQLITE_FILE_RE =
  /^(?:pact\.sqlite(?:-wal|-shm)?|\.pact-writer\.sqlite(?:-wal|-shm)?)$/iu

const TRAILING_LOCATION_RE = /(?:#L\d+(?:-L?\d+)?|:\d+(?::\d+)?(?:-\d+(?::\d+)?)?)$/iu
const FORBIDDEN_ENCODED_MD_PATH_RE = /%(?:2f|5c|00|2e)/iu
const TRAILING_PROSE_PUNCT_CHARS = new Set(['.', ',', ';', ':', "'", '"', ')', ']', '}', '>'])
const WINDOWS_DRIVE_RE = /^([A-Za-z]:)(?:[\\/]|$)/u

const ANGLE_URL_RE = /<((?:file|sandbox):\/\/[^<>\s]{1,4096})>/giu
const INLINE_CODE_RE = /`([^`\r\n]{3,4096})`/gu
const BARE_URL_RE = /\b(?:file:\/\/\/|file:\/\/localhost\/|sandbox:\/\/?\/?)[^\s<>"'`)\]]+/giu
const BARE_WIN_PATH_RE = /(?:^|[\s([{"'=<])([A-Za-z]:[\\/][^\s<>"'`)\]]+)/gu
// Disallow `/` inside the first segment so matching is strictly linear (zero backtracking).
const BARE_POSIX_PATH_RE = /(?:^|[\s([{"'=<])(\/[^\s<>"'`)\]/]+\/[^\s<>"'`)\]]+)/gu

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolveYield) => {
    setImmediate(resolveYield)
  })
}

function isSameOrInsidePath(rootPath: string, candidatePath: string): boolean {
  const lhs = process.platform === 'win32' ? rootPath.toLowerCase() : rootPath
  const rhs = process.platform === 'win32' ? candidatePath.toLowerCase() : candidatePath
  const rel = relative(lhs, rhs)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

/**
 * Single-source-of-truth blocklist for Pact's own internal SQLite databases, backups, and storage
 * roots so neither local nor remote external previews can ever inspect Pact's internal state.
 */
export function isBlockedInternalPactPath(
  candidatePath: string,
  internalBlockedRoots: readonly string[],
): boolean {
  const resolvedCandidate = resolve(candidatePath)
  const leaf = basename(resolvedCandidate)
  if (PACT_INTERNAL_SQLITE_FILE_RE.test(leaf)) return true
  for (const blockedRoot of internalBlockedRoots) {
    if (!blockedRoot) continue
    if (isSameOrInsidePath(resolve(blockedRoot), resolvedCandidate)) return true
  }
  return false
}

export interface PreviewRootOptions {
  readonly internalBlockedRoots?: readonly string[] | undefined
  readonly getInternalBlockedRoots?: (() => readonly string[]) | undefined
  readonly isManagedWorktreePath?: ((path: string) => boolean) | undefined
}

/** Recheck the resolved target before returning bytes or a stream grant. An ancestor Project
 * never grants access to managed checkouts, even through a relative path or a junction. */
export class PreviewRoots {
  constructor(private readonly options: PreviewRootOptions = {}) {}

  get blocked(): string[] {
    const roots = [
      ...(this.options.internalBlockedRoots ?? []),
      ...(this.options.getInternalBlockedRoots?.() ?? []),
    ]
      .filter(Boolean)
      .map((root) => resolve(root))
      .toSorted((a, b) => a.length - b.length)
    const parents: string[] = []
    for (const root of roots) {
      if (!parents.some((parent) => isSameOrInsidePath(parent, root))) parents.push(root)
    }
    return parents
  }

  isBlockedExternal(path: string): boolean {
    return (
      isBlockedInternalPactPath(path, this.blocked) ||
      Boolean(this.options.isManagedWorktreePath?.(path))
    )
  }

  denies(
    path: string,
    external: boolean,
    workspace: { effectiveCwd: string; worktreeId: string | null },
    worktrees: () => readonly { id: string; canonicalPath: string }[],
  ): boolean {
    if (!this.isBlockedExternal(path)) return false
    if (external) return true
    if (workspace.worktreeId && isSameOrInsidePath(workspace.effectiveCwd, path)) return false
    return !worktrees().some((wt) => wt.id && isSameOrInsidePath(wt.canonicalPath, path))
  }
}

function stripTrailingProsePunct(raw: string): string {
  let end = raw.length
  while (end > 0 && TRAILING_PROSE_PUNCT_CHARS.has(raw[end - 1]!)) {
    end -= 1
  }
  return end === raw.length ? raw : raw.slice(0, end)
}

function stripOptionalLocationSuffix(raw: string): string {
  const withoutLocation = raw.replace(TRAILING_LOCATION_RE, '')
  return withoutLocation || raw
}

/**
 * Converts a local path, `file:///` URL, or `sandbox:/` URL into a canonical comparison key
 * for Host-authoritative session-cited external path verification.
 * Returns `undefined` for relative paths, UNC/device paths, Windows reserved names, or sensitive paths.
 */
export function canonicalizeCitedExternalPathKey(
  rawPath: string,
  options?: { readonly literalPath?: boolean | undefined },
): string | undefined {
  const trimmed = rawPath.trim()
  if (!trimmed || trimmed.length > 4096) return undefined
  const isScheme = /^(?:file|sandbox):/iu.test(trimmed)
  const literalPath = options?.literalPath ?? !isScheme
  const normalized = normalizeLocalMediaPath(trimmed, {
    literalPath,
    allowFileUrl: true,
    allowSandboxUrl: true,
    enforceWindowsReservedNames: process.platform === 'win32' || WINDOWS_DRIVE_RE.test(trimmed),
  })
  if (!normalized) return undefined
  if (isUncOrDevicePath(normalized) || hasWindowsReservedDeviceSegment(normalized)) {
    return undefined
  }
  const hasWinDrive = WINDOWS_DRIVE_RE.test(normalized)
  const isPosixAbs = normalized.startsWith('/') && !normalized.startsWith('//')
  if (!hasWinDrive && !isPosixAbs && !isAbsolute(normalized)) {
    return undefined
  }
  if (isRemoteSensitivePath(normalized)) {
    return undefined
  }
  let slash = normalized.replaceAll('\\', '/').replace(/\/+/gu, '/')
  if (slash.length > 1 && !/^[A-Za-z]:\/$/u.test(slash)) {
    slash = slash.replace(/\/+$/u, '')
  }
  const body = /^[A-Za-z]:\//u.test(slash) ? slash.slice(3) : slash.slice(1)
  const segments = body.split('/')
  if (segments.length === 0 || segments.some((s) => s === '' || s === '.' || s === '..')) {
    return undefined
  }
  if (process.platform === 'win32') {
    return slash.toLowerCase()
  }
  if (/^[A-Za-z]:\//u.test(slash)) {
    return `${slash[0]!.toLowerCase()}${slash.slice(1)}`
  }
  return slash
}

type CitationCandidateVisitor = (key: string) => boolean
type InterruptCheck = () => 'aborted' | 'timed_out' | undefined
type TextVisitStatus = 'matched' | 'not_matched' | 'aborted' | 'timed_out'

function visitCandidate(
  rawCandidate: string,
  visit: CitationCandidateVisitor,
  literalHint?: boolean,
): boolean {
  if (rawCandidate.length > MAX_CANDIDATE_RAW_LENGTH) return false
  const cleaned = rawCandidate.trim()
  if (!cleaned || cleaned.length > 4096) return false
  const key = canonicalizeCitedExternalPathKey(cleaned, { literalPath: literalHint })
  if (key && visit(key)) return true
  const stripped = stripOptionalLocationSuffix(cleaned)
  if (stripped !== cleaned) {
    const strippedKey = canonicalizeCitedExternalPathKey(stripped, { literalPath: literalHint })
    if (strippedKey && visit(strippedKey)) return true
  }
  return false
}

function visitMarkdownDestination(dest: string, visit: CitationCandidateVisitor): boolean {
  if (visitCandidate(dest, visit)) return true
  const trimmed = dest.trim()
  if (
    trimmed.includes('%') &&
    !/^(?:file|sandbox):/iu.test(trimmed) &&
    !FORBIDDEN_ENCODED_MD_PATH_RE.test(trimmed)
  ) {
    try {
      const decoded = decodeURIComponent(trimmed)
      if (decoded !== trimmed && !/[\0\r\n]/u.test(decoded)) {
        return visitCandidate(decoded, visit, true)
      }
    } catch {
      // Ignore malformed percent-encoding in non-URL Markdown destinations.
    }
  }
  return false
}

/**
 * Strictly linear O(N) Markdown link destination scanner:
 * - Angle-bracket `<...>` search is strictly bounded to 4096 chars and breaks on `<`/`\r`/`\n`.
 * - Whitespace runs inside `(...)` are skipped in one forward jump (zero repeated `slice`/`trimStart`).
 * - Low-frequency interruption check ensures tight deadline compliance even on dense link text.
 */
function visitMarkdownLinkDestinations(
  text: string,
  visit: CitationCandidateVisitor,
  checkInterrupted?: InterruptCheck,
): TextVisitStatus {
  let index = 0
  let steps = 0
  while (index < text.length) {
    if (checkInterrupted && (++steps & 63) === 0) {
      const interrupted = checkInterrupted()
      if (interrupted) return interrupted
    }
    const marker = text.indexOf('](', index)
    if (marker < 0) break
    let cursor = marker + 2
    while (cursor < text.length && (text[cursor] === ' ' || text[cursor] === '\t')) cursor += 1
    if (cursor >= text.length) break

    if (text[cursor] === '<') {
      const angleLimit = Math.min(text.length, cursor + 1 + 4096)
      let closeAngle = -1
      for (let j = cursor + 1; j < angleLimit; j += 1) {
        const ch = text[j]!
        if (ch === '>') {
          closeAngle = j
          break
        }
        if (ch === '\r' || ch === '\n' || ch === '<') {
          break
        }
      }
      if (closeAngle > cursor + 1) {
        const dest = text.slice(cursor + 1, closeAngle)
        if (visitMarkdownDestination(dest, visit)) return 'matched'
        index = closeAngle + 1
        continue
      }
      index = cursor + 1
      continue
    }

    let depth = 0
    const start = cursor
    const maxScan = Math.min(text.length, start + 4096)
    let destEnd = -1
    while (cursor < maxScan) {
      const ch = text[cursor]!
      if (ch === '\r' || ch === '\n') break
      if (ch === '(') {
        depth += 1
        cursor += 1
      } else if (ch === ')') {
        if (depth === 0) {
          destEnd = cursor
          break
        }
        depth -= 1
        cursor += 1
      } else if ((ch === ' ' || ch === '\t') && depth === 0) {
        let wsEnd = cursor + 1
        while (wsEnd < maxScan && (text[wsEnd] === ' ' || text[wsEnd] === '\t')) {
          wsEnd += 1
        }
        const nextCh = wsEnd < text.length ? text[wsEnd] : undefined
        if (nextCh === '"' || nextCh === "'") {
          destEnd = cursor
          cursor = wsEnd
          break
        }
        cursor = wsEnd
      } else {
        cursor += 1
      }
    }
    if (destEnd > start) {
      const dest = text.slice(start, destEnd).trim()
      if (visitMarkdownDestination(dest, visit)) return 'matched'
    }
    index = Math.max(cursor + 1, marker + 2)
  }
  return 'not_matched'
}

function visitCitedExternalPathsInText(
  text: string,
  visit: CitationCandidateVisitor,
  checkInterrupted?: InterruptCheck,
): TextVisitStatus {
  if (!text) return 'not_matched'
  const mdStatus = visitMarkdownLinkDestinations(text, visit, checkInterrupted)
  if (mdStatus !== 'not_matched') return mdStatus

  let checks = 0
  const tick = (): 'aborted' | 'timed_out' | undefined => {
    if (!checkInterrupted || (++checks & 63) !== 0) return undefined
    return checkInterrupted()
  }

  for (const match of text.matchAll(ANGLE_URL_RE)) {
    const interrupted = tick()
    if (interrupted) return interrupted
    const candidate = match[1]
    if (candidate && visitCandidate(candidate, visit, false)) return 'matched'
  }
  for (const match of text.matchAll(INLINE_CODE_RE)) {
    const interrupted = tick()
    if (interrupted) return interrupted
    const raw = match[1]?.trim()
    if (raw && /^(?:file:|sandbox:|\/|[A-Za-z]:[\\/])/iu.test(raw)) {
      if (visitCandidate(raw, visit)) return 'matched'
    }
  }
  for (const match of text.matchAll(BARE_URL_RE)) {
    const interrupted = tick()
    if (interrupted) return interrupted
    const raw = match[0]
    if (raw.length <= MAX_CANDIDATE_RAW_LENGTH) {
      if (visitCandidate(stripTrailingProsePunct(raw), visit, false)) return 'matched'
    }
  }
  for (const match of text.matchAll(BARE_WIN_PATH_RE)) {
    const interrupted = tick()
    if (interrupted) return interrupted
    const raw = match[1]
    if (raw && raw.length <= MAX_CANDIDATE_RAW_LENGTH) {
      if (visitCandidate(stripTrailingProsePunct(raw), visit, true)) return 'matched'
    }
  }
  for (const match of text.matchAll(BARE_POSIX_PATH_RE)) {
    const interrupted = tick()
    if (interrupted) return interrupted
    const raw = match[1]
    if (raw && !raw.startsWith('//') && raw.length <= MAX_CANDIDATE_RAW_LENGTH) {
      if (visitCandidate(stripTrailingProsePunct(raw), visit, true)) return 'matched'
    }
  }
  return 'not_matched'
}

/**
 * Extracts all structurally valid, non-sensitive absolute external paths cited inside a Host
 * assistant message into `sink` (capped at `maxEntries`).
 */
export function extractCitedExternalPathsFromText(
  text: string,
  sink: Set<string>,
  maxEntries = MAX_CITATIONS_PER_SESSION,
  checkInterrupted?: InterruptCheck,
): { readonly overflowed: boolean; readonly interrupted?: 'aborted' | 'timed_out' | undefined } {
  let overflowed = false
  const status = visitCitedExternalPathsInText(
    text,
    (key) => {
      if (sink.has(key)) return false
      if (sink.size >= maxEntries) {
        overflowed = true
        return true
      }
      sink.add(key)
      return false
    },
    checkInterrupted,
  )
  if (status === 'aborted' || status === 'timed_out') {
    return { overflowed, interrupted: status }
  }
  return { overflowed }
}

interface CachedMessageCitations {
  readonly revision: number
  readonly paths: readonly string[]
  readonly truncated: boolean
  readonly bytes: number
  readonly expiresAt: number
}

interface ScopeCursorState {
  readonly scopeId: string
  readonly exhausted: boolean
  readonly pathCapHit: boolean
  readonly startBeforeSequence: number | undefined
  readonly nextBeforeSequence: number | undefined
  readonly deferredLargeHeaders: readonly SessionAssistantMessageHeader[]
}

interface CachedQueryOutcome {
  readonly result: 'cited' | 'not_cited'
  readonly expiresAt: number
}

interface CachedSessionCitations {
  readonly signature: string
  readonly paths: Set<string>
  readonly queryCache: Map<string, CachedQueryOutcome>
  readonly complete: boolean
  readonly scopes: readonly ScopeCursorState[]
}

interface SharedWaiter {
  readonly deadlineAt: number | undefined
}

interface SharedInFlightTask<T> {
  readonly promise: Promise<T>
  readonly controller: AbortController
  readonly waiters: Set<SharedWaiter>
  readonly startedAt: number
}

type CitationCacheBucket = 'session' | 'stable'

type HotBuildOutcome =
  | { readonly ok: true; readonly entry: CachedSessionCitations }
  | { readonly ok: false; readonly reason: 'not_cited' | 'timed_out' | 'aborted' }

export type CitedExternalPathCheckResult = 'cited' | 'not_cited' | 'timed_out' | 'aborted'

export interface SessionCitationStore {
  resolveScopes(sessionId: string): readonly string[]
  readSignature(sessionId: string): string
  readSnapshot?(sessionId: string): SessionAssistantCitationSnapshot
  readHeaderPage(
    scopeSessionId: string,
    beforeSequence: number | undefined,
    limit: number,
  ): readonly SessionAssistantMessageHeader[]
  readBatchedHeads(
    messageIds: readonly string[],
  ): ReadonlyMap<string, SessionAssistantBatchedHeadRow>
  readFullMessage(messageId: string): string | undefined
  readGiantHeadAndTail?(messageId: string): { readonly head: string; readonly tail: string }
  readGiantSlice?(
    messageId: string,
    byteOffset: number,
    requestBytes: number,
  ): { readonly text: string; readonly fetchedBytes: number; readonly hitEof: boolean }
}

export interface CitedExternalPathCheckOptions {
  readonly literalPath?: boolean | undefined
  readonly signal?: AbortSignal | undefined
  readonly deadlineAt?: number | undefined
}

function estimatePathsBytes(paths: readonly string[]): number {
  let bytes = 0
  for (const path of paths) bytes += path.length * 2
  return bytes
}

function computeDynamicDeadline(waiters: ReadonlySet<SharedWaiter>, startedAt: number): number {
  const hardCap = startedAt + MAX_SHARED_SCAN_DURATION_MS
  let maxDeadline = 0
  for (const waiter of waiters) {
    if (waiter.deadlineAt === undefined) return hardCap
    if (waiter.deadlineAt > maxDeadline) maxDeadline = waiter.deadlineAt
  }
  return maxDeadline > 0 ? Math.min(maxDeadline, hardCap) : hardCap
}

function awaitSharedTask<T>(
  shared: SharedInFlightTask<T>,
  options: CitedExternalPathCheckOptions | undefined,
  onAbortResult: T,
  onTimeoutResult: T,
  onLastWaiterLeft: () => void,
): Promise<T> {
  const waiter: SharedWaiter = { deadlineAt: options?.deadlineAt }
  shared.waiters.add(waiter)

  const callerSignal = options?.signal
  const callerDeadlineAt = options?.deadlineAt
  return new Promise<T>((resolveResult) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (outcome: T): void => {
      if (settled) return
      settled = true
      if (timer) {
        clearTimeout(timer)
        timer = undefined
      }
      callerSignal?.removeEventListener('abort', onCallerAbort)
      shared.waiters.delete(waiter)
      if (shared.waiters.size === 0) {
        onLastWaiterLeft()
        shared.controller.abort()
      }
      resolveResult(outcome)
    }
    const onCallerAbort = (): void => finish(onAbortResult)
    if (callerSignal?.aborted) {
      finish(onAbortResult)
      return
    }
    callerSignal?.addEventListener('abort', onCallerAbort, { once: true })
    if (callerDeadlineAt !== undefined) {
      const remaining = callerDeadlineAt - Date.now()
      if (remaining <= 0) {
        finish(onTimeoutResult)
        return
      }
      timer = setTimeout(() => finish(onTimeoutResult), remaining)
      timer.unref?.()
    }
    void shared.promise.then(
      (res) => finish(res),
      () => finish(onAbortResult),
    )
  })
}

/**
 * Bounded multi-layer citation index for Host-authoritative external path preview:
 * - Strictly O(1) metadata-only snapshot validation (`sessions` PK + `LIMIT 1`/`LIMIT 4` index
 *   seeks, zero `count(*)`) so streaming updates never rescan stable history.
 * - Byte-bounded + TTL per-message `(messageId, contentRevision)` LRU (`<= 512` msgs, `<= 4 MiB`,
 *   `<= 64 KiB/msg`, 10 min TTL).
 * - Header pages fetch O(1) `octet_length(content)` so batch SQL queries ONLY read confirmed-small
 *   (`<= 32 KiB`) rows, while large (`32 KiB–32 MiB`) messages read linearly once (`1x OP_Column`),
 *   and extreme (`> 32 MiB`) messages read bounded leading + trailing 2 MiB windows in ONE query.
 * - Unified per-signature bounded query LRU (`<= 256` positive & negative results, 5 min TTL).
 * - Single-flight hot-cache builds, streaming large-message scans, and deep-history scans with
 *   decoupled per-caller deadlines and synchronous eviction on abort.
 */
export class SessionCitedExternalPathIndex {
  private readonly sessionCache = new Map<string, CachedSessionCitations>()
  private readonly stableHistoryCache = new Map<string, CachedSessionCitations>()
  private readonly messageCache = new Map<string, CachedMessageCitations>()
  private messageCacheBytes = 0
  private readonly inFlightHotBuilds = new Map<string, SharedInFlightTask<HotBuildOutcome>>()
  private readonly inFlightScans = new Map<
    string,
    SharedInFlightTask<CitedExternalPathCheckResult>
  >()
  private readonly inFlightLargeMsgScans = new Map<
    string,
    SharedInFlightTask<CitedExternalPathCheckResult>
  >()

  constructor(private readonly store: SessionCitationStore) {}

  async isCitedExternalPath(
    sessionId: string,
    rawPath: string,
    options?: CitedExternalPathCheckOptions,
  ): Promise<CitedExternalPathCheckResult> {
    if (options?.signal?.aborted) return 'aborted'
    if (options?.deadlineAt !== undefined && Date.now() >= options.deadlineAt) return 'timed_out'
    const key = canonicalizeCitedExternalPathKey(rawPath, { literalPath: options?.literalPath })
    if (!key) return 'not_cited'

    const snapshot = this.store.readSnapshot
      ? this.store.readSnapshot(sessionId)
      : {
          signature: this.store.readSignature(sessionId),
          stableSignature: undefined,
          streamingRows: [] as readonly SessionAssistantStreamingHeader[],
          stableBeforeSequenceByScope: {} as Readonly<Record<string, number | undefined>>,
        }
    if (!snapshot.signature) return 'not_cited'

    const checkCallerInterrupted: InterruptCheck = () => {
      if (options?.signal?.aborted) return 'aborted'
      if (options?.deadlineAt !== undefined && Date.now() >= options.deadlineAt) return 'timed_out'
      return undefined
    }

    // Streaming fast-path: separate active streaming rows from provably unchanged historical rows
    // (`sequence < minStreamingSeq`) so streaming token revisions NEVER rescan 1000+ history messages.
    if (snapshot.stableSignature && snapshot.streamingRows.length > 0) {
      const streamingOutcome = await this.scanStreamingRowsForKey(
        snapshot.streamingRows,
        key,
        options,
        checkCallerInterrupted,
      )
      if (streamingOutcome !== 'not_cited') return streamingOutcome

      return this.queryCacheBucket(
        'stable',
        sessionId,
        snapshot.stableSignature,
        snapshot.stableBeforeSequenceByScope,
        key,
        options,
      )
    }

    return this.queryCacheBucket('session', sessionId, snapshot.signature, undefined, key, options)
  }

  private async scanStreamingRowsForKey(
    streamingRows: readonly SessionAssistantStreamingHeader[],
    key: string,
    options: CitedExternalPathCheckOptions | undefined,
    checkInterrupted: InterruptCheck,
  ): Promise<CitedExternalPathCheckResult> {
    const now = Date.now()
    const smallUncachedIds: string[] = []
    const largeUncached: SessionAssistantStreamingHeader[] = []

    for (const row of streamingRows) {
      const interrupted = checkInterrupted()
      if (interrupted) return interrupted
      const cached = this.getCachedMessage(row.id, row.contentRevision, now)
      if (cached && !cached.truncated) {
        if (cached.paths.includes(key)) return 'cited'
      } else if (row.byteLength <= SESSION_CITATION_BATCH_HEAD_BYTES) {
        smallUncachedIds.push(row.id)
      } else {
        largeUncached.push(row)
      }
    }

    if (smallUncachedIds.length > 0) {
      const heads = this.store.readBatchedHeads(smallUncachedIds)
      for (const row of streamingRows) {
        if (row.byteLength > SESSION_CITATION_BATCH_HEAD_BYTES) continue
        const head = heads.get(row.id)
        if (!head) {
          // Row grew >32 KiB concurrently between snapshot and batch query -> scan as large message.
          largeUncached.push(row)
          continue
        }
        const outcome = this.matchSmallMessage(row, head.text, key, checkInterrupted)
        if (outcome !== 'not_cited') return outcome
      }
    }

    for (const row of largeUncached) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Bounded 1..4 streaming rows with single-flight dedup & cooperative yields.
      const outcome = await this.runDeduplicatedLargeMessageScan(row, key, options)
      if (outcome !== 'not_cited') return outcome
    }
    return 'not_cited'
  }

  private async runDeduplicatedLargeMessageScan(
    header: Pick<SessionAssistantMessageHeader, 'id' | 'contentRevision' | 'byteLength'>,
    key: string,
    options?: CitedExternalPathCheckOptions,
  ): Promise<CitedExternalPathCheckResult> {
    const flightKey = `${header.id}\0${header.contentRevision}\0${key}`
    let shared = this.inFlightLargeMsgScans.get(flightKey)
    if (!shared || shared.controller.signal.aborted) {
      const controller = new AbortController()
      const waiters = new Set<SharedWaiter>()
      const startedAt = Date.now()
      const checkSharedInterrupted: InterruptCheck = () => {
        if (controller.signal.aborted) return 'aborted'
        if (Date.now() >= computeDynamicDeadline(waiters, startedAt)) return 'timed_out'
        return undefined
      }
      const promise = this.scanLargeMessageForKey(header, key, checkSharedInterrupted).finally(
        () => {
          if (this.inFlightLargeMsgScans.get(flightKey)?.promise === promise) {
            this.inFlightLargeMsgScans.delete(flightKey)
          }
        },
      )
      shared = { promise, controller, waiters, startedAt }
      this.inFlightLargeMsgScans.set(flightKey, shared)
    }
    const ownedShared = shared
    return awaitSharedTask(ownedShared, options, 'aborted', 'timed_out', () => {
      if (this.inFlightLargeMsgScans.get(flightKey) === ownedShared) {
        this.inFlightLargeMsgScans.delete(flightKey)
      }
    })
  }

  private async queryCacheBucket(
    bucket: CitationCacheBucket,
    sessionId: string,
    signature: string,
    startBeforeByScope: Readonly<Record<string, number | undefined>> | undefined,
    key: string,
    options?: CitedExternalPathCheckOptions,
  ): Promise<CitedExternalPathCheckResult> {
    const targetMap = bucket === 'stable' ? this.stableHistoryCache : this.sessionCache
    let entry = targetMap.get(sessionId)
    if (entry && entry.signature === signature) {
      targetMap.delete(sessionId)
      targetMap.set(sessionId, entry)
    } else {
      const built = await this.runDeduplicatedHotBuild(
        bucket,
        sessionId,
        signature,
        startBeforeByScope,
        options,
      )
      if (!built.ok) return built.reason
      entry = built.entry
    }

    if (entry.paths.has(key)) return 'cited'
    if (entry.complete) return 'not_cited'

    const now = Date.now()
    const cachedQuery = entry.queryCache.get(key)
    if (cachedQuery !== undefined) {
      if (cachedQuery.expiresAt > now) {
        entry.queryCache.delete(key)
        entry.queryCache.set(key, cachedQuery)
        return cachedQuery.result
      }
      entry.queryCache.delete(key)
    }

    if (options?.signal?.aborted) return 'aborted'
    if (options?.deadlineAt !== undefined && Date.now() >= options.deadlineAt) return 'timed_out'

    return this.runDeduplicatedFallback(bucket, sessionId, signature, entry, key, options)
  }

  private async runDeduplicatedHotBuild(
    bucket: CitationCacheBucket,
    sessionId: string,
    signature: string,
    startBeforeByScope: Readonly<Record<string, number | undefined>> | undefined,
    options?: CitedExternalPathCheckOptions,
  ): Promise<HotBuildOutcome> {
    const buildKey = `${bucket}\0${sessionId}\0${signature}`
    let shared = this.inFlightHotBuilds.get(buildKey)
    if (!shared || shared.controller.signal.aborted) {
      const controller = new AbortController()
      const waiters = new Set<SharedWaiter>()
      const startedAt = Date.now()
      const checkSharedInterrupted: InterruptCheck = () => {
        if (controller.signal.aborted) return 'aborted'
        if (Date.now() >= computeDynamicDeadline(waiters, startedAt)) return 'timed_out'
        return undefined
      }
      const promise = this.buildHotCache(
        bucket,
        sessionId,
        signature,
        startBeforeByScope,
        checkSharedInterrupted,
      ).finally(() => {
        if (this.inFlightHotBuilds.get(buildKey)?.promise === promise) {
          this.inFlightHotBuilds.delete(buildKey)
        }
      })
      shared = { promise, controller, waiters, startedAt }
      this.inFlightHotBuilds.set(buildKey, shared)
    }
    const ownedShared = shared
    return awaitSharedTask(
      ownedShared,
      options,
      { ok: false, reason: 'aborted' },
      { ok: false, reason: 'timed_out' },
      () => {
        if (this.inFlightHotBuilds.get(buildKey) === ownedShared) {
          this.inFlightHotBuilds.delete(buildKey)
        }
      },
    )
  }

  private async runDeduplicatedFallback(
    bucket: CitationCacheBucket,
    sessionId: string,
    signature: string,
    entry: CachedSessionCitations,
    key: string,
    options?: CitedExternalPathCheckOptions,
  ): Promise<CitedExternalPathCheckResult> {
    const flightKey = `${bucket}\0${sessionId}\0${signature}\0${key}`
    let shared = this.inFlightScans.get(flightKey)
    if (!shared || shared.controller.signal.aborted) {
      const controller = new AbortController()
      const waiters = new Set<SharedWaiter>()
      const startedAt = Date.now()
      const checkSharedInterrupted: InterruptCheck = () => {
        if (controller.signal.aborted) return 'aborted'
        if (Date.now() >= computeDynamicDeadline(waiters, startedAt)) return 'timed_out'
        return undefined
      }
      const promise = this.scanFallbackScopes(
        bucket,
        sessionId,
        signature,
        entry,
        key,
        checkSharedInterrupted,
      ).finally(() => {
        if (this.inFlightScans.get(flightKey)?.promise === promise) {
          this.inFlightScans.delete(flightKey)
        }
      })
      shared = { promise, controller, waiters, startedAt }
      this.inFlightScans.set(flightKey, shared)
    }
    const ownedShared = shared
    return awaitSharedTask(ownedShared, options, 'aborted', 'timed_out', () => {
      if (this.inFlightScans.get(flightKey) === ownedShared) {
        this.inFlightScans.delete(flightKey)
      }
    })
  }

  private resolveLiveCacheEntry(
    bucket: CitationCacheBucket,
    sessionId: string,
    signature: string,
    fallbackEntry: CachedSessionCitations,
  ): CachedSessionCitations {
    const map = bucket === 'stable' ? this.stableHistoryCache : this.sessionCache
    const live = map.get(sessionId)
    return live && live.signature === signature ? live : fallbackEntry
  }

  private async scanFallbackScopes(
    bucket: CitationCacheBucket,
    sessionId: string,
    signature: string,
    entry: CachedSessionCitations,
    key: string,
    checkInterrupted: InterruptCheck,
  ): Promise<CitedExternalPathCheckResult> {
    for (const scope of entry.scopes) {
      const interrupted = checkInterrupted()
      if (interrupted) return interrupted
      if (scope.exhausted && !scope.pathCapHit && scope.deferredLargeHeaders.length === 0) {
        continue
      }

      // 1. Scan any large (>32 KiB) rows skipped during hot-cache build (1x linear read each).
      // When `scope.pathCapHit` is true, step 2 re-walks from `scope.startBeforeSequence` and will
      // visit these headers naturally — skip here to avoid double-reading large rows.
      if (!scope.pathCapHit) {
        for (const largeHeader of scope.deferredLargeHeaders) {
          const largeInterrupted = checkInterrupted()
          if (largeInterrupted) return largeInterrupted
          const cached = this.getCachedMessage(
            largeHeader.id,
            largeHeader.contentRevision,
            Date.now(),
          )
          if (cached && !cached.truncated) {
            if (cached.paths.includes(key)) {
              this.rememberQueryResult(
                this.resolveLiveCacheEntry(bucket, sessionId, signature, entry),
                key,
                'cited',
              )
              return 'cited'
            }
            continue
          }
          // oxlint-disable-next-line eslint/no-await-in-loop -- Bounded deferred large-message scan with cooperative yields.
          const largeOutcome = await this.scanLargeMessageForKey(largeHeader, key, checkInterrupted)
          if (largeOutcome === 'cited') {
            this.rememberQueryResult(
              this.resolveLiveCacheEntry(bucket, sessionId, signature, entry),
              key,
              'cited',
            )
            return 'cited'
          }
          if (largeOutcome === 'aborted' || largeOutcome === 'timed_out') {
            return largeOutcome
          }
        }
      }

      if (scope.exhausted && !scope.pathCapHit) continue

      let beforeSequence = scope.pathCapHit ? scope.startBeforeSequence : scope.nextBeforeSequence
      while (true) {
        const pageInterrupted = checkInterrupted()
        if (pageInterrupted) return pageInterrupted

        const headers = this.store.readHeaderPage(scope.scopeId, beforeSequence, PAGE_LIMIT)
        if (headers.length === 0) break

        const now = Date.now()
        const smallUncachedIds: string[] = []
        const largeHeaders: SessionAssistantMessageHeader[] = []
        for (const header of headers) {
          const cachedMsg = this.getCachedMessage(header.id, header.contentRevision, now)
          if (cachedMsg && !cachedMsg.truncated) {
            if (cachedMsg.paths.includes(key)) {
              this.rememberQueryResult(
                this.resolveLiveCacheEntry(bucket, sessionId, signature, entry),
                key,
                'cited',
              )
              return 'cited'
            }
          } else if (header.byteLength <= SESSION_CITATION_BATCH_HEAD_BYTES) {
            smallUncachedIds.push(header.id)
          } else {
            largeHeaders.push(header)
          }
        }

        if (smallUncachedIds.length > 0) {
          const heads = this.store.readBatchedHeads(smallUncachedIds)
          for (const header of headers) {
            if (header.byteLength > SESSION_CITATION_BATCH_HEAD_BYTES) continue
            const head = heads.get(header.id)
            if (!head) {
              if (smallUncachedIds.includes(header.id)) {
                largeHeaders.push(header)
              }
              continue
            }
            const smallOutcome = this.matchSmallMessage(header, head.text, key, checkInterrupted)
            if (smallOutcome === 'cited') {
              this.rememberQueryResult(
                this.resolveLiveCacheEntry(bucket, sessionId, signature, entry),
                key,
                'cited',
              )
              return 'cited'
            }
            if (smallOutcome === 'aborted' || smallOutcome === 'timed_out') {
              return smallOutcome
            }
          }
        }

        for (const largeHeader of largeHeaders) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- Bounded sequential large-message scan with cooperative yields.
          const msgOutcome = await this.scanLargeMessageForKey(largeHeader, key, checkInterrupted)
          if (msgOutcome === 'cited') {
            this.rememberQueryResult(
              this.resolveLiveCacheEntry(bucket, sessionId, signature, entry),
              key,
              'cited',
            )
            return 'cited'
          }
          if (msgOutcome === 'aborted' || msgOutcome === 'timed_out') {
            return msgOutcome
          }
        }

        beforeSequence = headers.at(-1)!.sequence
        if (headers.length < PAGE_LIMIT) break
        // Yield between pages so deep history scans never stall Utility Agent streaming.
        // oxlint-disable-next-line eslint/no-await-in-loop -- Cooperative yield between sequential pages.
        await yieldToEventLoop()
      }
    }

    this.rememberQueryResult(
      this.resolveLiveCacheEntry(bucket, sessionId, signature, entry),
      key,
      'not_cited',
    )
    return 'not_cited'
  }

  private matchSmallMessage(
    header: Pick<SessionAssistantMessageHeader, 'id' | 'contentRevision'>,
    text: string,
    key: string,
    checkInterrupted: InterruptCheck,
  ): CitedExternalPathCheckResult {
    const extracted = this.extractAndCacheMessage(header, text, checkInterrupted)
    if (!extracted.ok) return extracted.reason
    if (extracted.paths.includes(key)) return 'cited'
    if (!extracted.truncated) return 'not_cited'
    // Message exceeded cached path/byte budget -> direct linear key match on the complete text.
    const direct = visitCitedExternalPathsInText(
      text,
      (candidate) => candidate === key,
      checkInterrupted,
    )
    if (direct === 'matched') return 'cited'
    if (direct === 'aborted' || direct === 'timed_out') return direct
    return 'not_cited'
  }

  private async scanLargeMessageForKey(
    header: Pick<SessionAssistantMessageHeader, 'id' | 'contentRevision' | 'byteLength'>,
    key: string,
    checkInterrupted: InterruptCheck,
  ): Promise<CitedExternalPathCheckResult> {
    if (header.byteLength <= SESSION_CITATION_SINGLE_READ_MAX_BYTES) {
      // Single linear SQLite read (`1x OP_Column`, zero `CAST AS BLOB` / `substr` amplification),
      // scanned in 64 KiB JS windows with cooperative event-loop yields.
      const fullText = this.store.readFullMessage(header.id) ?? ''
      const extracted = new Set<string>()
      let extractedBytes = 0
      let truncated = false
      let foundKey = false
      const step = JS_SCAN_WINDOW_CHARS - JS_SCAN_OVERLAP_CHARS
      for (let pos = 0; pos < fullText.length; pos += step) {
        const interrupted = checkInterrupted()
        if (interrupted) return interrupted
        const windowText = fullText.slice(pos, pos + JS_SCAN_WINDOW_CHARS)
        const status = visitCitedExternalPathsInText(
          windowText,
          (candidate) => {
            if (candidate === key) foundKey = true
            if (!truncated && !extracted.has(candidate)) {
              const candidateBytes = candidate.length * 2
              if (
                extracted.size < MAX_PATHS_PER_MESSAGE &&
                extractedBytes + candidateBytes <= MAX_BYTES_PER_CACHED_MESSAGE
              ) {
                extracted.add(candidate)
                extractedBytes += candidateBytes
              } else {
                truncated = true
              }
            }
            return foundKey && truncated
          },
          checkInterrupted,
        )
        if (status === 'aborted' || status === 'timed_out') return status
        if (foundKey && truncated) return 'cited'
        if (pos + JS_SCAN_WINDOW_CHARS >= fullText.length) break
        // oxlint-disable-next-line eslint/no-await-in-loop -- Cooperative yield between 64 KiB scan windows.
        await yieldToEventLoop()
      }
      this.putMessageCache(header.id, header.contentRevision, [...extracted], truncated)
      return foundKey ? 'cited' : 'not_cited'
    }

    // Truly giant (>32 MiB) message: read bounded leading + trailing 2 MiB windows in ONE single
    // SQLite query (1x `OP_Column`, zero repeated `substr` amplification) and scan in 64 KiB JS
    // windows with cooperative yields.
    const segments: string[] = []
    if (this.store.readGiantHeadAndTail) {
      const { head, tail } = this.store.readGiantHeadAndTail(header.id)
      if (head.length > 0) segments.push(head)
      if (tail.length > 0 && tail !== head) segments.push(tail)
    } else if (this.store.readGiantSlice) {
      const headSlice = this.store.readGiantSlice(header.id, 1, 2 * 1024 * 1024)
      if (headSlice.text.length > 0) segments.push(headSlice.text)
    }
    const step = JS_SCAN_WINDOW_CHARS - JS_SCAN_OVERLAP_CHARS
    for (const segment of segments) {
      for (let pos = 0; pos < segment.length; pos += step) {
        const interrupted = checkInterrupted()
        if (interrupted) return interrupted
        const windowText = segment.slice(pos, pos + JS_SCAN_WINDOW_CHARS)
        const status = visitCitedExternalPathsInText(
          windowText,
          (candidate) => candidate === key,
          checkInterrupted,
        )
        if (status === 'matched') return 'cited'
        if (status === 'aborted' || status === 'timed_out') return status
        if (pos + JS_SCAN_WINDOW_CHARS >= segment.length) break
        // oxlint-disable-next-line eslint/no-await-in-loop -- Cooperative yield between 64 KiB scan windows.
        await yieldToEventLoop()
      }
    }
    return 'not_cited'
  }

  private async buildHotCache(
    bucket: CitationCacheBucket,
    sessionId: string,
    signature: string,
    startBeforeByScope: Readonly<Record<string, number | undefined>> | undefined,
    checkInterrupted: InterruptCheck,
  ): Promise<HotBuildOutcome> {
    const scopeIds = this.store.resolveScopes(sessionId)
    if (scopeIds.length === 0) return { ok: false, reason: 'not_cited' }

    const paths = new Set<string>()
    const scopes: ScopeCursorState[] = []
    let allExhausted = true
    let anyIncomplete = false
    const perScopePathLimit = Math.max(
      1,
      Math.floor(MAX_CITATIONS_PER_SESSION / Math.max(1, scopeIds.length)),
    )

    for (let idx = 0; idx < scopeIds.length; idx += 1) {
      const scopeId = scopeIds[idx]!
      const startBeforeSequence = startBeforeByScope?.[scopeId]
      const scopeBudgetCap =
        idx === scopeIds.length - 1 ? MAX_CITATIONS_PER_SESSION : paths.size + perScopePathLimit
      let scopePathCapped = false
      let scopeExhausted = false
      let beforeSequence = startBeforeSequence
      let messagesRead = 0
      let bytesRead = 0
      const deferredLargeHeaders: SessionAssistantMessageHeader[] = []

      while (messagesRead < HOT_CACHE_MESSAGES_PER_SCOPE && bytesRead < HOT_CACHE_BYTES_PER_SCOPE) {
        const interrupted = checkInterrupted()
        if (interrupted) return { ok: false, reason: interrupted }

        const pageLimit = Math.min(PAGE_LIMIT, HOT_CACHE_MESSAGES_PER_SCOPE - messagesRead)
        const headers = this.store.readHeaderPage(scopeId, beforeSequence, pageLimit)
        if (headers.length === 0) {
          scopeExhausted = true
          break
        }

        const now = Date.now()
        const smallUncachedIds: string[] = []
        for (const header of headers) {
          const cached = this.getCachedMessage(header.id, header.contentRevision, now)
          if (cached && !cached.truncated) continue
          if (header.byteLength <= SESSION_CITATION_BATCH_HEAD_BYTES) {
            smallUncachedIds.push(header.id)
          }
        }
        const heads =
          smallUncachedIds.length > 0 ? this.store.readBatchedHeads(smallUncachedIds) : new Map()

        let stoppedMidPage = false
        for (let headerIdx = 0; headerIdx < headers.length; headerIdx += 1) {
          const header = headers[headerIdx]!
          const cached = this.getCachedMessage(header.id, header.contentRevision, now)
          let msgPaths: readonly string[]
          let msgTruncated = false

          if (cached && !cached.truncated) {
            msgPaths = cached.paths
          } else if (header.byteLength > SESSION_CITATION_BATCH_HEAD_BYTES) {
            // Defer large (>32 KiB) rows without reading their column body during hot-cache build.
            deferredLargeHeaders.push(header)
            anyIncomplete = true
            messagesRead += 1
            beforeSequence = header.sequence
            continue
          } else {
            const head = heads.get(header.id)
            if (!head) {
              // Row grew past 32 KiB concurrently -> defer to large-message fallback.
              deferredLargeHeaders.push(header)
              anyIncomplete = true
              messagesRead += 1
              beforeSequence = header.sequence
              continue
            }
            bytesRead += head.byteLength
            const extracted = this.extractAndCacheMessage(header, head.text, checkInterrupted)
            if (!extracted.ok) return { ok: false, reason: extracted.reason }
            msgPaths = extracted.paths
            msgTruncated = extracted.truncated
          }

          for (const p of msgPaths) {
            if (paths.has(p)) continue
            if (paths.size >= scopeBudgetCap) {
              scopePathCapped = true
              anyIncomplete = true
              break
            }
            paths.add(p)
          }

          messagesRead += 1
          if (msgTruncated) {
            scopePathCapped = true
            anyIncomplete = true
          }
          beforeSequence = header.sequence

          if (scopePathCapped) {
            stoppedMidPage = true
            break
          }
          if (bytesRead >= HOT_CACHE_BYTES_PER_SCOPE) {
            const isLastOnShortPage = headerIdx === headers.length - 1 && headers.length < pageLimit
            if (!isLastOnShortPage) {
              stoppedMidPage = true
              break
            }
          }
        }

        if (stoppedMidPage) break
        if (headers.length < pageLimit) {
          scopeExhausted = true
          break
        }
        // oxlint-disable-next-line eslint/no-await-in-loop -- Cooperative yield between hot-cache pages.
        await yieldToEventLoop()
      }

      const finalScopeExhausted =
        scopeExhausted && !scopePathCapped && deferredLargeHeaders.length === 0
      if (!finalScopeExhausted) allExhausted = false
      scopes.push({
        scopeId,
        exhausted: scopeExhausted && !scopePathCapped,
        pathCapHit: scopePathCapped,
        startBeforeSequence,
        nextBeforeSequence: scopePathCapped ? startBeforeSequence : beforeSequence,
        deferredLargeHeaders,
      })
    }

    const targetMap = bucket === 'stable' ? this.stableHistoryCache : this.sessionCache
    const existing = targetMap.get(sessionId)
    if (existing && existing.signature === signature) {
      targetMap.delete(sessionId)
      targetMap.set(sessionId, existing)
      return { ok: true, entry: existing }
    }

    const built: CachedSessionCitations = {
      signature,
      paths,
      queryCache: new Map(),
      complete: allExhausted && !anyIncomplete,
      scopes,
    }
    if (targetMap.has(sessionId)) {
      targetMap.delete(sessionId)
    } else {
      while (targetMap.size >= MAX_CACHED_SESSIONS) {
        const oldestKey = targetMap.keys().next().value
        if (!oldestKey) break
        targetMap.delete(oldestKey)
      }
    }
    targetMap.set(sessionId, built)
    return { ok: true, entry: built }
  }

  private getCachedMessage(
    messageId: string,
    expectedRevision: number,
    now: number,
  ): CachedMessageCitations | undefined {
    const cached = this.messageCache.get(messageId)
    if (!cached) return undefined
    if (cached.expiresAt <= now) {
      this.messageCache.delete(messageId)
      this.messageCacheBytes = Math.max(0, this.messageCacheBytes - cached.bytes)
      return undefined
    }
    if (cached.revision !== expectedRevision) return undefined
    this.messageCache.delete(messageId)
    this.messageCache.set(messageId, cached)
    return cached
  }

  private extractAndCacheMessage(
    header: Pick<SessionAssistantMessageHeader, 'id' | 'contentRevision'>,
    text: string,
    checkInterrupted: InterruptCheck,
  ):
    | { readonly ok: true; readonly paths: readonly string[]; readonly truncated: boolean }
    | { readonly ok: false; readonly reason: 'aborted' | 'timed_out' } {
    const sink = new Set<string>()
    let retainedBytes = 0
    let truncated = false
    const status = visitCitedExternalPathsInText(
      text,
      (candidate) => {
        if (sink.has(candidate)) return false
        const candidateBytes = candidate.length * 2
        if (
          sink.size < MAX_PATHS_PER_MESSAGE &&
          retainedBytes + candidateBytes <= MAX_BYTES_PER_CACHED_MESSAGE
        ) {
          sink.add(candidate)
          retainedBytes += candidateBytes
          return false
        }
        truncated = true
        return true
      },
      checkInterrupted,
    )
    if (status === 'aborted' || status === 'timed_out') {
      return { ok: false, reason: status }
    }
    const paths = [...sink]
    this.putMessageCache(header.id, header.contentRevision, paths, truncated)
    return { ok: true, paths, truncated }
  }

  private putMessageCache(
    messageId: string,
    revision: number,
    paths: readonly string[],
    truncated: boolean,
  ): void {
    const now = Date.now()
    const bytes = estimatePathsBytes(paths)
    if (bytes > MAX_BYTES_PER_CACHED_MESSAGE) return

    const existing = this.messageCache.get(messageId)
    if (existing) {
      this.messageCache.delete(messageId)
      this.messageCacheBytes = Math.max(0, this.messageCacheBytes - existing.bytes)
    }

    // Evict expired or oldest LRU entries to strictly enforce BOTH entry count AND 4 MiB byte cap.
    for (const [k, v] of this.messageCache) {
      if (v.expiresAt <= now) {
        this.messageCache.delete(k)
        this.messageCacheBytes = Math.max(0, this.messageCacheBytes - v.bytes)
      }
    }
    while (
      this.messageCache.size > 0 &&
      (this.messageCache.size >= MAX_CACHED_MESSAGES ||
        this.messageCacheBytes + bytes > MAX_MESSAGE_CACHE_BYTES)
    ) {
      const oldestKey = this.messageCache.keys().next().value
      if (!oldestKey) break
      const oldest = this.messageCache.get(oldestKey)
      this.messageCache.delete(oldestKey)
      if (oldest) {
        this.messageCacheBytes = Math.max(0, this.messageCacheBytes - oldest.bytes)
      }
    }

    if (this.messageCacheBytes + bytes > MAX_MESSAGE_CACHE_BYTES) return
    this.messageCache.set(messageId, {
      revision,
      paths,
      truncated,
      bytes,
      expiresAt: now + MESSAGE_CACHE_TTL_MS,
    })
    this.messageCacheBytes += bytes
  }

  private rememberQueryResult(
    entry: CachedSessionCitations,
    key: string,
    result: 'cited' | 'not_cited',
  ): void {
    if (result === 'cited' && entry.paths.size < MAX_CITATIONS_PER_SESSION) {
      entry.paths.add(key)
      entry.queryCache.delete(key)
      return
    }
    if (result === 'not_cited' && entry.paths.has(key)) return
    const expiresAt = Date.now() + QUERY_CACHE_TTL_MS
    if (entry.queryCache.has(key)) {
      entry.queryCache.delete(key)
    } else {
      while (entry.queryCache.size >= MAX_QUERY_CACHE_PER_SESSION) {
        const oldest = entry.queryCache.keys().next().value
        if (!oldest) break
        entry.queryCache.delete(oldest)
      }
    }
    entry.queryCache.set(key, { result, expiresAt })
  }

  getCacheStatsForTests(): {
    readonly messageEntries: number
    readonly messageBytes: number
    readonly sessionEntries: number
    readonly stableEntries: number
  } {
    return {
      messageEntries: this.messageCache.size,
      messageBytes: this.messageCacheBytes,
      sessionEntries: this.sessionCache.size,
      stableEntries: this.stableHistoryCache.size,
    }
  }

  clear(): void {
    for (const shared of this.inFlightHotBuilds.values()) {
      shared.controller.abort()
    }
    this.inFlightHotBuilds.clear()
    for (const shared of this.inFlightScans.values()) {
      shared.controller.abort()
    }
    this.inFlightScans.clear()
    for (const shared of this.inFlightLargeMsgScans.values()) {
      shared.controller.abort()
    }
    this.inFlightLargeMsgScans.clear()
    this.sessionCache.clear()
    this.stableHistoryCache.clear()
    this.messageCache.clear()
    this.messageCacheBytes = 0
  }
}
