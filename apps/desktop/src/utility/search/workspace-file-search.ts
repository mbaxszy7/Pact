import { readdir } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

import {
  WORKSPACE_SEARCH_MAX_FILE_RESULTS,
  WORKSPACE_SEARCH_MAX_SNIPPET_CHARS,
  WORKSPACE_SEARCH_MAX_TITLE_CHARS,
  type WorkspaceSearchHit,
} from '@pact/contracts'
import { tokenizeSearchQuery } from '@pact/persistence'

import { canonicalizePathSync } from '../session-workspace/session-workspace-root'
import { workspaceGitBuffer } from '../workspace-changes/workspace-git'

export const WORKSPACE_FILE_CACHE_MAX_ROOTS = 4
export const WORKSPACE_FILE_CACHE_MAX_BYTES = 8 * 1024 * 1024
export const WORKSPACE_FILE_CACHE_TTL_MS = 15_000
export const WORKSPACE_FILE_LIST_MAX_PATHS = 20_000
export const WORKSPACE_FILE_LIST_MAX_BYTES = 2 * 1024 * 1024
export const WORKSPACE_FILE_LIST_TIMEOUT_MS = 1_500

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

interface CachedRootListing {
  readonly paths: readonly string[]
  readonly bytes: number
  readonly truncated: boolean
  readonly expiresAt: number
  lastAccessedAt: number
}

export interface WorkspaceFileListingResult {
  readonly paths: readonly string[]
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

function normalizeRelativePath(raw: string): string {
  return raw.replaceAll('\\', '/').replace(/^\.\//u, '')
}

function parseNullDelimitedGitPaths(stdout: Buffer): WorkspaceFileListingResult {
  const text = stdout.toString('utf8')
  const rawEntries = text.split('\0')
  const paths: string[] = []
  let bytes = 0
  let truncated = false
  for (const raw of rawEntries) {
    if (!raw) continue
    const normalized = normalizeRelativePath(raw)
    if (!normalized || normalized.startsWith('../') || normalized.includes('\0')) continue
    const entryBytes = Buffer.byteLength(normalized, 'utf8')
    if (
      paths.length >= WORKSPACE_FILE_LIST_MAX_PATHS ||
      bytes + entryBytes > WORKSPACE_FILE_LIST_MAX_BYTES
    ) {
      truncated = true
      break
    }
    paths.push(normalized)
    bytes += entryBytes
  }
  return { paths, bytes, truncated }
}

/**
 * Bounded, non-symlink BFS fallback for non-Git directories (`<= 20,000` paths, `<= 2 MiB`,
 * deadline enforced via `AbortSignal`). Never follows symbolic links.
 */
export async function enumerateNonGitFiles(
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

/**
 * Enumerates workspace files using the hardened `workspaceGitBuffer` runner (`shell: false`) for
 * Git repositories, falling back cleanly to bounded non-symlink BFS for plain directories.
 */
async function defaultEnumerateWorkspaceRoot(
  root: string,
  signal: AbortSignal,
): Promise<WorkspaceFileListingResult> {
  try {
    const result = await workspaceGitBuffer(
      ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
      root,
      signal,
      {
        maxOutputBytes: WORKSPACE_FILE_LIST_MAX_BYTES,
        timeoutMs: WORKSPACE_FILE_LIST_TIMEOUT_MS,
        allowNonZero: true,
        priority: 'interactive',
      },
    )
    if (result.code === 0) {
      return parseNullDelimitedGitPaths(result.stdout)
    }
  } catch (error) {
    if (signal.aborted) throw error
    // Non-Git directory, missing git binary, or oversized repo output: fall back cleanly to bounded BFS.
  }
  return enumerateNonGitFiles(root, signal)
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
    id: `file:${filePath}`,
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

/**
 * Bounded, worktree-aware in-memory workspace file path index with single-flight enumeration,
 * LRU + byte-budget eviction, 15s TTL, and explicit invalidation hooks.
 */
export class WorkspaceFileSearch {
  private readonly cache = new Map<string, CachedRootListing>()
  private readonly inFlight = new Map<string, Promise<CachedRootListing>>()
  private readonly disposeController = new AbortController()
  private totalCachedBytes = 0
  private disposed = false

  private readonly now: () => number
  private readonly ttlMs: number
  private readonly maxRoots: number
  private readonly maxTotalBytes: number
  private readonly enumerateRoot: (
    root: string,
    signal: AbortSignal,
  ) => Promise<WorkspaceFileListingResult>

  constructor(options: WorkspaceFileSearchOptions = {}) {
    this.now = options.now ?? (() => Date.now())
    this.ttlMs = options.ttlMs ?? WORKSPACE_FILE_CACHE_TTL_MS
    this.maxRoots = Math.max(1, options.maxRoots ?? WORKSPACE_FILE_CACHE_MAX_ROOTS)
    this.maxTotalBytes = Math.max(4096, options.maxTotalBytes ?? WORKSPACE_FILE_CACHE_MAX_BYTES)
    this.enumerateRoot = options.enumerateRoot ?? defaultEnumerateWorkspaceRoot
  }

  /** Invalidates a specific canonical or raw workspace root. */
  invalidateRoot(root: string): void {
    const canonical = canonicalizePathSync(root)
    this.deleteFromCache(canonical)
    this.deleteFromCache(root)
  }

  /** Clears all cached workspace file listings. */
  invalidateAll(): void {
    this.cache.clear()
    this.totalCachedBytes = 0
  }

  /** Cancels in-flight enumerations and releases all cached entries. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.disposeController.abort(new Error('WorkspaceFileSearch disposed.'))
    this.inFlight.clear()
    this.invalidateAll()
  }

  async searchFiles(input: {
    projectId: string
    effectiveCwd: string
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
    const canonicalRoot = canonicalizePathSync(input.effectiveCwd)
    const listing = await this.getOrLoadListing(canonicalRoot, input.signal)
    if (input.signal.aborted) {
      return { hits: [], truncated: true }
    }

    const lowerTokens = tokens.map((t) => t.toLowerCase())
    const lowerQuery = lowerTokens.join(' ')
    const matched: Array<{ path: string; rank: number }> = []

    for (const filePath of listing.paths) {
      const rank = rankFilePath(filePath, lowerQuery, lowerTokens)
      if (rank !== null) {
        matched.push({ path: filePath, rank })
      }
    }

    matched.sort((a, b) => {
      if (a.rank !== b.rank) return a.rank - b.rank
      if (a.path.length !== b.path.length) return a.path.length - b.path.length
      return a.path.localeCompare(b.path)
    })

    const truncatedByLimit = matched.length > limit
    const top = truncatedByLimit ? matched.slice(0, limit) : matched
    return {
      hits: top.map((item) => buildFileHit(input.projectId, item.path, lowerTokens)),
      truncated: listing.truncated || truncatedByLimit,
    }
  }

  private async getOrLoadListing(
    canonicalRoot: string,
    callerSignal: AbortSignal,
  ): Promise<CachedRootListing> {
    const currentNow = this.now()
    const cached = this.cache.get(canonicalRoot)
    if (cached && cached.expiresAt > currentNow) {
      cached.lastAccessedAt = currentNow
      return cached
    }
    if (cached) {
      this.deleteFromCache(canonicalRoot)
    }

    let pending = this.inFlight.get(canonicalRoot)
    if (!pending) {
      pending = this.loadListingSingleFlight(canonicalRoot)
      this.inFlight.set(canonicalRoot, pending)
      void pending
        .catch(() => undefined)
        .finally(() => {
          if (this.inFlight.get(canonicalRoot) === pending) {
            this.inFlight.delete(canonicalRoot)
          }
        })
    }
    return raceWithSignal(pending, callerSignal)
  }

  private async loadListingSingleFlight(canonicalRoot: string): Promise<CachedRootListing> {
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
      const result = await this.enumerateRoot(canonicalRoot, loadController.signal)
      const now = this.now()
      const entry: CachedRootListing = {
        paths: result.paths,
        bytes: result.bytes,
        truncated: result.truncated,
        expiresAt: now + this.ttlMs,
        lastAccessedAt: now,
      }
      if (!this.disposed && entry.bytes <= this.maxTotalBytes) {
        this.insertIntoCache(canonicalRoot, entry)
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
