import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

import {
  WORKSPACE_FILE_MENTION_MAX_RESULTS,
  WORKSPACE_SEARCH_MAX_FILE_RESULTS,
  WORKSPACE_SEARCH_MAX_SNIPPET_CHARS,
  WORKSPACE_SEARCH_MAX_TITLE_CHARS,
  type WorkspaceFileMentionStatus,
  type WorkspaceFileSearchHit,
  type WorkspaceFileSearchResult as WorkspaceFileMentionSearchResult,
  type WorkspaceSearchHit,
} from '@pact/contracts'
import { tokenizeSearchQuery } from '@pact/persistence'

import { canonicalizePathSync } from '../session-workspace/session-workspace-root'
import { gitCheckout } from '../session-workspace/workspace-identity'
import { validateRemoteScopedRelativePath } from '../workspace-changes/git-checkpoint-store'
import {
  readRepoDriverDisableArgs,
  streamWorkspaceGitFiles,
  workspaceGitBuffer,
} from '../workspace-changes/workspace-git'

const WORKSPACE_FILE_CACHE_MAX_ROOTS = 4
const WORKSPACE_FILE_CACHE_MAX_BYTES = 8 * 1024 * 1024
const WORKSPACE_FILE_CACHE_TTL_MS = 15_000
const WORKSPACE_FILE_LIST_MAX_PATHS = 20_000
const WORKSPACE_FILE_LIST_MAX_BYTES = 2 * 1024 * 1024
const WORKSPACE_FILE_LIST_TIMEOUT_MS = 1_500

const NON_GIT_SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'out',
  '.next',
  '.turbo',
  'build',
  'coverage',
  '.cache',
])

const WORKSPACE_GIT_STATUS_MAX_BYTES = 256 * 1024

type ProjectKind = 'git' | 'directory'

function isCanonicalRoot(root: string): boolean {
  try {
    return realpathSync(root) === root
  } catch {
    return false
  }
}

function listingKey(root: string, kind?: ProjectKind): string {
  return kind ? `${kind}\0${root}` : root
}

interface CachedRootListing {
  readonly isGit: boolean
  readonly repoPrefix: string | undefined
  readonly paths: readonly string[]
  readonly changedStatus: ReadonlyMap<string, WorkspaceFileMentionStatus>
  readonly bytes: number
  readonly truncated: boolean
  readonly expiresAt: number
  lastAccessedAt: number
}

export interface WorkspaceFileListingResult {
  readonly isGit?: boolean
  readonly repoPrefix?: string
  readonly paths: readonly string[]
  readonly changedStatus?: ReadonlyMap<string, WorkspaceFileMentionStatus> | undefined
  readonly bytes: number
  readonly truncated: boolean
}

export interface WorkspaceFileSearchResult {
  readonly hits: WorkspaceSearchHit[]
  readonly truncated: boolean
}

export interface WorkspaceFileSearchOptions {
  readonly now?: (() => number) | undefined
  readonly ttlMs?: number | undefined
  readonly maxRoots?: number | undefined
  readonly maxTotalBytes?: number | undefined
  readonly enumerateRoot?:
    | ((root: string, signal: AbortSignal) => Promise<WorkspaceFileListingResult>)
    | undefined
}

function isVisibleForRemote(path: string, repoPrefix: string | undefined): boolean {
  // An unverified Git prefix is different from a verified repository root ('').
  return repoPrefix !== undefined && validateRemoteScopedRelativePath(path, repoPrefix).ok
}

function normalizeRelativePath(raw: string): string {
  return raw.replaceAll('\\', '/').replace(/^\.\//u, '')
}

function gitFilePath(raw: string): string | undefined {
  const path = normalizeRelativePath(raw)
  if (!path || path.length > 4096 || path.startsWith('/') || /(?:^|\/)\.\.(?:\/|$)/u.test(path))
    return undefined
  return path
}

/**
 * Bounded, non-symlink BFS fallback for non-Git directories (`<= 20,000` paths, `<= 2 MiB`,
 * deadline enforced via `AbortSignal`). Never follows symbolic links.
 */
async function enumerateNonGitFiles(
  root: string,
  signal: AbortSignal,
): Promise<WorkspaceFileListingResult> {
  const paths: string[] = []
  let bytes = 0
  let truncated = false
  const queue: string[] = ['']

  while (queue.length > 0) {
    signal.throwIfAborted()
    const relDir = queue.shift()!
    const absDir = relDir ? join(root, relDir) : root
    let entries
    try {
      // oxlint-disable-next-line no-await-in-loop -- Bounded breadth-first directory walk with explicit queue and abort checks.
      entries = await readdir(absDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      signal.throwIfAborted()
      if (entry.isSymbolicLink()) continue
      const name = entry.name
      if (!name || name.includes('\0')) continue
      if (entry.isDirectory()) {
        if (NON_GIT_SKIP_DIRS.has(name)) continue
        const childRel = relDir ? `${relDir}/${name}` : name
        if (queue.length < WORKSPACE_FILE_LIST_MAX_PATHS) {
          queue.push(childRel)
        } else {
          truncated = true
        }
        continue
      }
      if (!entry.isFile()) continue
      const relPath = relDir ? `${relDir}/${name}` : name
      const entryBytes = Buffer.byteLength(relPath, 'utf8')
      if (
        paths.length >= WORKSPACE_FILE_LIST_MAX_PATHS ||
        bytes + entryBytes > WORKSPACE_FILE_LIST_MAX_BYTES
      ) {
        truncated = true
        return { paths, bytes, truncated }
      }
      paths.push(relPath)
      bytes += entryBytes
    }
  }
  return { paths, bytes, truncated }
}

function mapPorcelainStatus(xy: string): WorkspaceFileMentionStatus {
  const x = xy[0] ?? ' '
  const y = xy[1] ?? ' '
  if (xy === '??' || x === 'A' || y === 'A') return 'A'
  if (x === 'R' || y === 'R') return 'R'
  if (x === 'D' || y === 'D') return 'D'
  return 'M'
}

export function parseGitPorcelainStatusZ(
  stdout: Buffer,
  repoPrefix = '',
): {
  statusByPath: Map<string, WorkspaceFileMentionStatus>
  bytes: number
} {
  const text = stdout.toString('utf8')
  const rawEntries = text.split('\0')
  const statusByPath = new Map<string, WorkspaceFileMentionStatus>()
  let bytes = 0
  for (let index = 0; index < rawEntries.length; index += 1) {
    const entry = rawEntries[index]
    if (!entry || entry.length < 4 || entry[2] !== ' ') continue
    const xy = entry.slice(0, 2)
    let rawPath = entry.slice(3)
    // In `git status --porcelain=v1 -z`, rename/copy entries emit a second NUL-delimited old path.
    if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') {
      index += 1
    }
    if (repoPrefix) {
      if (!rawPath.startsWith(repoPrefix)) continue
      rawPath = rawPath.slice(repoPrefix.length)
    }
    const normalized = normalizeRelativePath(rawPath)
    if (!normalized || normalized.startsWith('../') || normalized.includes('\0')) continue
    if (statusByPath.size >= WORKSPACE_FILE_LIST_MAX_PATHS) break
    const status = mapPorcelainStatus(xy)
    if (!statusByPath.has(normalized)) {
      bytes += Buffer.byteLength(normalized, 'utf8') + 2
    }
    statusByPath.set(normalized, status)
  }
  return { statusByPath, bytes }
}

async function defaultEnumerateWorkspaceRoot(
  root: string,
  signal: AbortSignal,
  projectKind?: ProjectKind,
): Promise<WorkspaceFileListingResult> {
  // Plain directories do not require an installed Git. A registered Git root always fails closed.
  if (projectKind === 'directory' || (!projectKind && !gitCheckout(root))) {
    return enumerateNonGitFiles(root, signal)
  }
  const paths: string[] = []
  let bytes = 0
  let truncated = false
  const options = {
    timeoutMs: WORKSPACE_FILE_LIST_TIMEOUT_MS,
    allowedExitCodes: [0, 128],
    priority: 'interactive',
  } as const
  // A failed driver probe suppresses status badges without discarding the safe Git listing.
  const [files, status, prefix] = await Promise.allSettled([
    streamWorkspaceGitFiles(root, signal, WORKSPACE_FILE_LIST_TIMEOUT_MS, (raw) => {
      const path = gitFilePath(raw)
      if (!path) {
        truncated = true
        return true
      }
      const cost = Buffer.byteLength(path)
      if (bytes + cost > WORKSPACE_FILE_LIST_MAX_BYTES) return false
      paths.push(path)
      bytes += cost
      return paths.length < WORKSPACE_FILE_LIST_MAX_PATHS && bytes < WORKSPACE_FILE_LIST_MAX_BYTES
    }),
    readRepoDriverDisableArgs(root, signal).then((overrides) => {
      if (!isCanonicalRoot(root)) throw new Error('Workspace root changed before Git status.')
      return workspaceGitBuffer(
        [...overrides, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--', '.'],
        root,
        signal,
        { ...options, maxOutputBytes: WORKSPACE_GIT_STATUS_MAX_BYTES },
      )
    }),
    workspaceGitBuffer(['rev-parse', '--show-prefix'], root, signal, {
      ...options,
      maxOutputBytes: 4096,
    }),
  ])
  signal.throwIfAborted()
  if (files.status === 'rejected') throw files.reason
  if (files.value.code !== 0) throw new Error('Git could not enumerate this workspace.')
  truncated ||= files.value.stopped
  if (prefix.status !== 'fulfilled' || prefix.value.code !== 0) {
    return { isGit: true, paths, bytes, truncated }
  }
  const rawPrefix = prefix.value.stdout.toString('utf8').replace(/\r?\n$/u, '')
  const repoPrefix = rawPrefix && !rawPrefix.endsWith('/') ? `${rawPrefix}/` : rawPrefix
  if (status.status === 'fulfilled' && status.value.code === 0) {
    const changes = parseGitPorcelainStatusZ(status.value.stdout, repoPrefix)
    bytes += changes.bytes
    // Status keys also occupy the per-root budget. Preserve the status ranking on empty queries.
    while (
      paths.length &&
      (bytes > WORKSPACE_FILE_LIST_MAX_BYTES ||
        paths.length + changes.statusByPath.size > WORKSPACE_FILE_LIST_MAX_PATHS)
    ) {
      bytes -= Buffer.byteLength(paths.pop()!)
      truncated = true
    }
    return { isGit: true, repoPrefix, paths, bytes, truncated, changedStatus: changes.statusByPath }
  }
  return { isGit: true, repoPrefix, paths, bytes, truncated }
}

function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new Error('Workspace file search aborted.'))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(signal.reason ?? new Error('Workspace file search aborted.'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    void promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
        return undefined
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
        return undefined
      },
    )
  })
}

interface FileMatch {
  path: string
  rank: number
  changed: boolean
}
function compareFileMatches(a: FileMatch, b: FileMatch): number {
  return (
    a.rank - b.rank ||
    Number(b.changed) - Number(a.changed) ||
    a.path.length - b.path.length ||
    a.path.localeCompare(b.path)
  )
}

function rankFilePath(
  path: string,
  lowerQuery: string,
  lowerTokens: readonly string[],
): number | null {
  const lowerPath = path.toLowerCase()
  for (const token of lowerTokens) {
    if (!lowerPath.includes(token)) return null
  }
  const base = basename(path).toLowerCase()
  if (base === lowerQuery) return 0
  if (base.startsWith(lowerQuery)) return 1
  if (lowerTokens.every((token) => base.includes(token))) return 2
  return 3
}

function sliceBoundedText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  let end = maxChars
  const code = text.charCodeAt(end - 1)
  if (code >= 0xd800 && code <= 0xdbff) end -= 1
  return text.slice(0, end)
}

function buildFileHit(
  projectId: string,
  filePath: string,
  lowerTokens: readonly string[],
): WorkspaceSearchHit {
  const base = basename(filePath)
  const dir = dirname(filePath)
  const subtitle =
    dir && dir !== '.' ? sliceBoundedText(dir, WORKSPACE_SEARCH_MAX_TITLE_CHARS) : undefined
  const snippet =
    filePath.length <= WORKSPACE_SEARCH_MAX_SNIPPET_CHARS
      ? filePath
      : `…${filePath.slice(filePath.length - (WORKSPACE_SEARCH_MAX_SNIPPET_CHARS - 1))}`
  const lowerSnippet = snippet.toLowerCase()
  let matchStart: number | undefined
  let matchLength: number | undefined
  for (const token of lowerTokens) {
    const idx = lowerSnippet.indexOf(token)
    if (idx !== -1 && (matchStart === undefined || idx < matchStart)) {
      matchStart = idx
      matchLength = Math.min(token.length, snippet.length - idx)
    }
  }
  return {
    id:
      filePath.length <= 240
        ? `file:${filePath}`
        : `file-sha:${createHash('sha256').update(filePath).digest('hex')}`,
    kind: 'file',
    projectId,
    filePath,
    title: sliceBoundedText(base, WORKSPACE_SEARCH_MAX_TITLE_CHARS),
    ...(subtitle ? { subtitle } : {}),
    snippet,
    ...(matchStart !== undefined && matchLength !== undefined && matchLength > 0
      ? { matchStart, matchLength }
      : {}),
  }
}

function buildMentionFileHit(
  filePath: string,
  lowerTokens: readonly string[],
  gitStatus?: WorkspaceFileMentionStatus,
): WorkspaceFileSearchHit {
  const name = sliceBoundedText(basename(filePath), WORKSPACE_SEARCH_MAX_TITLE_CHARS)
  const dir = dirname(filePath)
  const parentDir =
    dir && dir !== '.' ? sliceBoundedText(dir, WORKSPACE_SEARCH_MAX_TITLE_CHARS) : ''
  const lowerName = name.toLowerCase()
  let matchStart: number | undefined
  let matchLength: number | undefined
  for (const token of lowerTokens) {
    const idx = lowerName.indexOf(token)
    if (idx !== -1 && (matchStart === undefined || idx < matchStart)) {
      matchStart = idx
      matchLength = Math.min(token.length, name.length - idx)
    }
  }
  return {
    path: filePath,
    name,
    parentDir,
    ...(gitStatus ? { gitStatus } : {}),
    ...(matchStart !== undefined && matchLength !== undefined && matchLength > 0
      ? { matchStart, matchLength }
      : {}),
  }
}

/**
 * Bounded, worktree-aware in-memory workspace file path index with single-flight enumeration,
 * LRU + byte-budget eviction, 15s TTL, and explicit invalidation hooks.
 */
export class WorkspaceFileSearch {
  private readonly cache = new Map<string, CachedRootListing>()
  private readonly inFlight = new Map<string, Promise<CachedRootListing>>()
  private readonly disposeController = new AbortController()
  private cacheGeneration = 0
  private totalCachedBytes = 0
  private disposed = false

  private readonly now: () => number
  private readonly ttlMs: number
  private readonly maxRoots: number
  private readonly maxTotalBytes: number
  private readonly enumerateRoot: (
    root: string,
    signal: AbortSignal,
    projectKind?: ProjectKind,
  ) => Promise<WorkspaceFileListingResult>

  constructor(options: WorkspaceFileSearchOptions = {}) {
    this.now = options.now ?? (() => Date.now())
    this.ttlMs = Math.min(WORKSPACE_FILE_CACHE_TTL_MS, options.ttlMs ?? WORKSPACE_FILE_CACHE_TTL_MS)
    this.maxRoots = Math.min(
      WORKSPACE_FILE_CACHE_MAX_ROOTS,
      Math.max(1, options.maxRoots ?? WORKSPACE_FILE_CACHE_MAX_ROOTS),
    )
    this.maxTotalBytes = Math.min(
      WORKSPACE_FILE_CACHE_MAX_BYTES,
      Math.max(4096, options.maxTotalBytes ?? WORKSPACE_FILE_CACHE_MAX_BYTES),
    )
    this.enumerateRoot = options.enumerateRoot ?? defaultEnumerateWorkspaceRoot
  }

  /** Invalidates a specific canonical or raw workspace root. */
  invalidateRoot(root: string): void {
    const canonical = canonicalizePathSync(root)
    this.cacheGeneration++
    for (const dir of new Set([canonical, root])) {
      for (const kind of [undefined, 'directory', 'git'] as const) {
        const key = listingKey(dir, kind)
        this.inFlight.delete(key)
        this.deleteFromCache(key)
      }
    }
  }

  /** Clears all cached workspace file listings. */
  invalidateAll(): void {
    this.cacheGeneration++
    this.inFlight.clear()
    this.cache.clear()
    this.totalCachedBytes = 0
  }

  /** Cancels in-flight enumerations and releases all cached entries. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.disposeController.abort(new Error('WorkspaceFileSearch disposed.'))
    this.invalidateAll()
  }

  async searchFiles(input: {
    projectId: string
    remoteRestricted?: boolean
    effectiveCwd: string
    projectKind?: ProjectKind
    query: string
    limit?: number | undefined
    signal: AbortSignal
  }): Promise<WorkspaceFileSearchResult> {
    if (this.disposed || input.signal.aborted) {
      return { hits: [], truncated: true }
    }
    const tokens = tokenizeSearchQuery(input.query)
    if (tokens.length === 0) {
      return { hits: [], truncated: false }
    }
    const limit = Math.min(
      WORKSPACE_FILE_LIST_MAX_PATHS,
      Math.max(
        1,
        Math.min(
          WORKSPACE_SEARCH_MAX_FILE_RESULTS,
          input.limit ?? WORKSPACE_SEARCH_MAX_FILE_RESULTS,
        ),
      ),
    )
    const canonicalRoot = input.effectiveCwd
    if (!isCanonicalRoot(canonicalRoot)) return { hits: [], truncated: true }
    const listing = await this.getOrLoadListing(canonicalRoot, input.signal, input.projectKind)
    if (
      input.signal.aborted ||
      !isCanonicalRoot(canonicalRoot) ||
      (input.remoteRestricted && listing.repoPrefix === undefined)
    ) {
      return { hits: [], truncated: true }
    }

    const lowerTokens = tokens.map((t) => t.toLowerCase())
    const { paths, truncated } = await this.rankMatches(
      canonicalRoot,
      listing,
      lowerTokens,
      limit,
      false,
      input.signal,
      input.remoteRestricted,
    )
    return {
      hits: paths.map((path) => buildFileHit(input.projectId, path, lowerTokens)),
      truncated,
    }
  }

  /**
   * Files-only Filename-First search for Composer `@` mentions, sharing the same bounded
   * per-root listing cache (`effectiveCwd`, 15s TTL, 4 roots / 8 MiB).
   * Empty query prioritizes uncommitted changed files (`M`/`A`/`R`), then workspace paths.
   */
  async searchFilesForMention(input: {
    effectiveCwd: string
    remoteRestricted?: boolean
    projectKind?: ProjectKind
    query: string
    limit?: number | undefined
    signal: AbortSignal
  }): Promise<WorkspaceFileMentionSearchResult> {
    const trimmedQuery = input.query.trim()
    if (this.disposed || input.signal.aborted) {
      return { query: trimmedQuery, hits: [], truncated: true }
    }
    const limit = Math.max(1, Math.min(WORKSPACE_FILE_MENTION_MAX_RESULTS, input.limit ?? 12))
    const canonicalRoot = input.effectiveCwd
    if (!isCanonicalRoot(canonicalRoot)) return { query: trimmedQuery, hits: [], truncated: true }
    const listing = await this.getOrLoadListing(canonicalRoot, input.signal, input.projectKind)
    if (
      input.signal.aborted ||
      !isCanonicalRoot(canonicalRoot) ||
      (input.remoteRestricted && listing.repoPrefix === undefined)
    ) {
      return { query: trimmedQuery, hits: [], truncated: true }
    }

    const tokens = tokenizeSearchQuery(trimmedQuery)
    if (tokens.length === 0) {
      // Keep one extra visible result to determine truncation without mutating the shared listing.
      const selected = new Set<string>()
      const changedPaths = [...listing.changedStatus.entries()]
        .filter(([, status]) => status !== 'D')
        .map(([path]) => path)
        .toSorted((left, right) => left.localeCompare(right))
      for (const source of [changedPaths, listing.paths]) {
        for (const path of source) {
          if (selected.size > limit) break
          if (listing.changedStatus.get(path) === 'D') continue
          if (input.remoteRestricted && !isVisibleForRemote(path, listing.repoPrefix)) continue
          selected.add(path)
        }
      }
      return {
        query: '',
        hits: [...selected]
          .slice(0, limit)
          .map((path) => buildMentionFileHit(path, [], listing.changedStatus.get(path))),
        truncated: listing.truncated || selected.size > limit,
      }
    }

    const lowerTokens = tokens.map((token) => token.toLowerCase())
    const { paths, truncated } = await this.rankMatches(
      canonicalRoot,
      listing,
      lowerTokens,
      limit,
      true,
      input.signal,
      input.remoteRestricted,
    )
    return {
      query: trimmedQuery,
      hits: paths.map((path) =>
        buildMentionFileHit(path, lowerTokens, listing.changedStatus.get(path)),
      ),
      truncated,
    }
  }

  private async rankMatches(
    root: string,
    listing: CachedRootListing,
    tokens: string[],
    limit: number,
    mention: boolean,
    signal: AbortSignal,
    remoteRestricted = false,
  ): Promise<{ paths: string[]; truncated: boolean }> {
    const query = tokens.join(' ')
    const capacity = Math.min(200, Math.max(limit * 2, 64))
    const top: FileMatch[] = []
    const seen = new Set<string>()
    const consider = (path: string): void => {
      if (seen.has(path) || (mention && listing.changedStatus.get(path) === 'D')) return
      const rank = rankFilePath(path, query, tokens)
      if (rank === null) return
      if (remoteRestricted && !isVisibleForRemote(path, listing.repoPrefix)) return
      const item = { path, rank, changed: mention && listing.changedStatus.has(path) }
      if (top.length === capacity && compareFileMatches(item, top[capacity - 1]!) >= 0) return
      let lo = 0
      let hi = top.length
      while (lo < hi) {
        const mid = (lo + hi) >>> 1
        if (compareFileMatches(top[mid]!, item) <= 0) lo = mid + 1
        else hi = mid
      }
      if (top.length === capacity) seen.delete(top.pop()!.path)
      top.splice(lo, 0, item)
      seen.add(path)
    }
    for (const path of listing.paths) consider(path)
    if (listing.isGit && listing.truncated && query) {
      if (!isCanonicalRoot(root)) return { paths: [], truncated: true }
      const scanSignal = AbortSignal.any([signal, this.disposeController.signal])
      try {
        await streamWorkspaceGitFiles(root, scanSignal, WORKSPACE_FILE_LIST_TIMEOUT_MS, (raw) => {
          const path = gitFilePath(raw)
          if (path) consider(path)
          return !scanSignal.aborted
        })
      } catch {
        // Partial results are still useful. This listing already carries the truncated flag.
      }
      if (!isCanonicalRoot(root)) return { paths: [], truncated: true }
    }
    return {
      paths: this.disposed ? [] : top.slice(0, limit).map((item) => item.path),
      truncated: listing.truncated || top.length > limit,
    }
  }

  private async getOrLoadListing(
    canonicalRoot: string,
    callerSignal: AbortSignal,
    projectKind?: ProjectKind,
  ): Promise<CachedRootListing> {
    const key = listingKey(canonicalRoot, projectKind)
    const currentNow = this.now()
    const cached = this.cache.get(key)
    if (cached && cached.expiresAt > currentNow) {
      cached.lastAccessedAt = currentNow
      return cached
    }
    if (cached) {
      this.deleteFromCache(key)
    }

    let pending = this.inFlight.get(key)
    if (!pending) {
      pending = this.loadListingSingleFlight(canonicalRoot, key, projectKind)
      this.inFlight.set(key, pending)
      void pending
        .catch(() => undefined)
        .finally(() => {
          if (this.inFlight.get(key) === pending) {
            this.inFlight.delete(key)
          }
        })
    }
    return raceWithSignal(pending, callerSignal)
  }

  private async loadListingSingleFlight(
    canonicalRoot: string,
    key: string,
    projectKind?: ProjectKind,
  ): Promise<CachedRootListing> {
    const generation = this.cacheGeneration
    const loadController = new AbortController()
    const onDispose = (): void => loadController.abort(this.disposeController.signal.reason)
    if (this.disposeController.signal.aborted) {
      onDispose()
    } else {
      this.disposeController.signal.addEventListener('abort', onDispose, { once: true })
    }
    const timer = setTimeout(
      () => loadController.abort(new Error('Workspace file listing timed out.')),
      WORKSPACE_FILE_LIST_TIMEOUT_MS,
    )
    timer.unref?.()
    try {
      const result = await this.enumerateRoot(canonicalRoot, loadController.signal, projectKind)
      const now = this.now()
      const entry: CachedRootListing = {
        isGit: result.isGit ?? false,
        repoPrefix: result.repoPrefix ?? (result.isGit ? undefined : ''),
        paths: result.paths,
        changedStatus: result.changedStatus ?? new Map(),
        bytes: result.bytes + Buffer.byteLength(result.repoPrefix ?? ''),
        truncated: result.truncated,
        expiresAt: now + this.ttlMs,
        lastAccessedAt: now,
      }
      if (
        !this.disposed &&
        this.cacheGeneration === generation &&
        isCanonicalRoot(canonicalRoot) &&
        entry.bytes <= Math.min(WORKSPACE_FILE_LIST_MAX_BYTES, this.maxTotalBytes) &&
        entry.paths.length <= WORKSPACE_FILE_LIST_MAX_PATHS
      ) {
        this.insertIntoCache(key, entry)
      }
      return entry
    } finally {
      clearTimeout(timer)
      this.disposeController.signal.removeEventListener('abort', onDispose)
    }
  }

  private deleteFromCache(key: string): void {
    const existing = this.cache.get(key)
    if (!existing) return
    this.cache.delete(key)
    this.totalCachedBytes = Math.max(0, this.totalCachedBytes - existing.bytes)
  }

  private insertIntoCache(key: string, entry: CachedRootListing): void {
    this.deleteFromCache(key)
    const currentNow = this.now()
    for (const [candidateKey, candidate] of this.cache.entries()) {
      if (candidate.expiresAt <= currentNow) {
        this.deleteFromCache(candidateKey)
      }
    }
    while (
      this.cache.size >= this.maxRoots ||
      (this.totalCachedBytes + entry.bytes > this.maxTotalBytes && this.cache.size > 0)
    ) {
      let oldestKey: string | undefined
      let oldestTime = Number.POSITIVE_INFINITY
      for (const [candidateKey, candidate] of this.cache.entries()) {
        if (candidate.lastAccessedAt < oldestTime) {
          oldestTime = candidate.lastAccessedAt
          oldestKey = candidateKey
        }
      }
      if (!oldestKey) break
      this.deleteFromCache(oldestKey)
    }
    this.cache.set(key, entry)
    this.totalCachedBytes += entry.bytes
  }
}
