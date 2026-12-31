import type { BigIntStats } from 'node:fs'

import { createHash } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve } from 'node:path'

import { gitOidSchema, WORKSPACE_FILE_BYTES } from '@pact/contracts'

import {
  type GitOperationPriority,
  isPathInsideRoot,
  WorkspaceGitCommandError,
  workspaceGitBuffer,
} from './workspace-git'

export const METADATA_OUTPUT_BYTES = 4 * 1024 * 1024
export const HASH_CONCURRENCY = 4
export const RAW_TREE_BASELINE_MAX_REPOS = 8
export const RAW_TREE_BASELINE_MAX_ENTRIES = 100_000
export const RAW_TREE_BASELINE_MAX_TOTAL_ENTRIES = 160_000
export const RAW_TREE_BASELINE_MAX_BYTES = 48 * 1024 * 1024
export const RAW_TREE_BASELINE_TTL_MS = 15 * 60_000
export const RAW_BLOB_CACHE_MAX_REPOS = 8
export const RAW_BLOB_CACHE_MAX_ENTRIES = 100_000
export const RAW_BLOB_CACHE_MAX_TOTAL_ENTRIES = 160_000
export const RAW_BLOB_CACHE_MAX_BYTES = 48 * 1024 * 1024
export const RAW_BLOB_CACHE_TTL_MS = 15 * 60_000
const RAW_BLOB_CACHE_SWEEP_COOLDOWN_MS = 10_000
const STREAM_HASH_CHUNK_BYTES = 64 * 1024

export interface CachedRawRegularEntry {
  readonly sig: string
  readonly diskMode: '100644' | '100755'
  readonly treeMode: '100644' | '100755'
  readonly oid: string
}

export interface RawTreeBaseline {
  readonly treeOid: string
  readonly headCommitOid: string | null
  readonly headSubtreeOid: string | null
  readonly protectedDbKey: string
  readonly regularByPath: ReadonlyMap<string, CachedRawRegularEntry>
  readonly symlinksByPath: ReadonlyMap<string, string>
  readonly gitlinksByPath: ReadonlyMap<string, string>
  readonly headGitlinksByPath: ReadonlyMap<string, string>
  readonly headExecutableOidsByPath: ReadonlyMap<string, string>
  readonly entryCount: number
  readonly estimatedBytes: number
  readonly expiresAt: number
}

export interface RawBlobCacheEntry {
  readonly sig: string
  readonly oid: string
  readonly expiresAt: number
  readonly bytes: number
}

interface RepoRawBlobCacheBucket {
  readonly entries: Map<string, RawBlobCacheEntry>
  estimatedBytes: number
  earliestExpiresAt: number
  nextSweepAllowedAt: number
}

const rawTreeBaselineByRepo = new Map<string, RawTreeBaseline>()
const rawBlobCacheByRepo = new Map<string, RepoRawBlobCacheBucket>()
let rawTreeBaselineEpoch = 0

export function estimateRawTreeBaselineBytes(input: {
  readonly regularByPath: ReadonlyMap<string, CachedRawRegularEntry>
  readonly symlinksByPath: ReadonlyMap<string, string>
  readonly gitlinksByPath: ReadonlyMap<string, string>
  readonly headGitlinksByPath: ReadonlyMap<string, string>
  readonly headExecutableOidsByPath: ReadonlyMap<string, string>
}): number {
  let bytes = 512
  for (const [path, entry] of input.regularByPath) {
    bytes += (path.length + entry.sig.length + entry.oid.length) * 2 + 96
  }
  for (const [path, target] of input.symlinksByPath) {
    bytes += (path.length + target.length) * 2 + 64
  }
  for (const [path, oid] of input.gitlinksByPath) {
    bytes += (path.length + oid.length) * 2 + 64
  }
  for (const [path, oid] of input.headGitlinksByPath) {
    bytes += (path.length + oid.length) * 2 + 64
  }
  for (const [path, oid] of input.headExecutableOidsByPath) {
    bytes += (path.length + oid.length) * 2 + 64
  }
  return bytes
}

function estimateRawBlobCacheEntryBytes(relPath: string, sig: string, oid: string): number {
  return (relPath.length + sig.length + oid.length) * 2 + 64
}

export function getRawTreeBaselineEpoch(): number {
  return rawTreeBaselineEpoch
}

export function getRawTreeBaseline(scopeRoot: string, nowMs: number): RawTreeBaseline | undefined {
  const key = resolve(scopeRoot)
  const existing = rawTreeBaselineByRepo.get(key)
  if (!existing) return undefined
  if (nowMs >= existing.expiresAt) {
    rawTreeBaselineByRepo.delete(key)
    return undefined
  }
  rawTreeBaselineByRepo.delete(key)
  rawTreeBaselineByRepo.set(key, existing)
  return existing
}

export function setRawTreeBaseline(
  scopeRoot: string,
  baseline: RawTreeBaseline,
  nowMs = performance.now(),
): void {
  const key = resolve(scopeRoot)
  for (const [cachedKey, cached] of rawTreeBaselineByRepo) {
    if (nowMs >= cached.expiresAt) rawTreeBaselineByRepo.delete(cachedKey)
  }
  const { entryCount, estimatedBytes } = baseline
  if (
    nowMs >= baseline.expiresAt ||
    baseline.regularByPath.size > RAW_TREE_BASELINE_MAX_ENTRIES ||
    entryCount > RAW_TREE_BASELINE_MAX_TOTAL_ENTRIES ||
    estimatedBytes > RAW_TREE_BASELINE_MAX_BYTES
  ) {
    rawTreeBaselineByRepo.delete(key)
    return
  }
  rawTreeBaselineByRepo.delete(key)
  let totalEntries = 0
  let totalBytes = 0
  for (const cached of rawTreeBaselineByRepo.values()) {
    totalEntries += cached.entryCount
    totalBytes += cached.estimatedBytes
  }
  while (
    rawTreeBaselineByRepo.size > 0 &&
    (rawTreeBaselineByRepo.size >= RAW_TREE_BASELINE_MAX_REPOS ||
      totalEntries + entryCount > RAW_TREE_BASELINE_MAX_TOTAL_ENTRIES ||
      totalBytes + estimatedBytes > RAW_TREE_BASELINE_MAX_BYTES)
  ) {
    const oldestKey = rawTreeBaselineByRepo.keys().next().value
    if (oldestKey === undefined) break
    const oldest = rawTreeBaselineByRepo.get(oldestKey)
    rawTreeBaselineByRepo.delete(oldestKey)
    if (oldest) {
      totalEntries -= oldest.entryCount
      totalBytes -= oldest.estimatedBytes
    }
  }
  rawTreeBaselineByRepo.set(key, baseline)
}

export function clearRawTreeBaseline(cwd?: string): void {
  rawTreeBaselineEpoch += 1
  if (cwd === undefined) {
    rawTreeBaselineByRepo.clear()
    return
  }
  const resolved = resolve(cwd)
  for (const cachedRoot of rawTreeBaselineByRepo.keys()) {
    if (
      cachedRoot === resolved ||
      isPathInsideRoot(cachedRoot, resolved) ||
      isPathInsideRoot(resolved, cachedRoot)
    ) {
      rawTreeBaselineByRepo.delete(cachedRoot)
    }
  }
}

function sweepExpiredRawBlobBucket(bucket: RepoRawBlobCacheBucket, nowMs: number): void {
  if (bucket.earliestExpiresAt > nowMs || nowMs < bucket.nextSweepAllowedAt) return
  let nextEarliest = Number.POSITIVE_INFINITY
  for (const [path, entry] of bucket.entries) {
    if (entry.expiresAt <= nowMs) {
      bucket.entries.delete(path)
      bucket.estimatedBytes -= entry.bytes
    } else if (entry.expiresAt < nextEarliest) {
      nextEarliest = entry.expiresAt
    }
  }
  if (bucket.entries.size === 0) {
    bucket.estimatedBytes = 0
    bucket.earliestExpiresAt = Number.POSITIVE_INFINITY
    bucket.nextSweepAllowedAt = 0
  } else {
    bucket.estimatedBytes = Math.max(0, bucket.estimatedBytes)
    bucket.earliestExpiresAt = nextEarliest
    bucket.nextSweepAllowedAt = nowMs + RAW_BLOB_CACHE_SWEEP_COOLDOWN_MS
  }
}

function sumRawBlobCachePool(): { totalEntries: number; totalBytes: number } {
  let totalEntries = 0
  let totalBytes = 0
  for (const bucket of rawBlobCacheByRepo.values()) {
    totalEntries += bucket.entries.size
    totalBytes += bucket.estimatedBytes
  }
  return { totalEntries, totalBytes }
}

function evictOtherRawBlobReposForBudget(
  activeKey: string,
  extraEntries: number,
  extraBytes: number,
  nowMs: number,
): boolean {
  let { totalEntries, totalBytes } = sumRawBlobCachePool()
  if (
    totalEntries + extraEntries <= RAW_BLOB_CACHE_MAX_TOTAL_ENTRIES &&
    totalBytes + extraBytes <= RAW_BLOB_CACHE_MAX_BYTES
  ) {
    return true
  }
  const activeBucket = rawBlobCacheByRepo.get(activeKey)
  if (activeBucket && activeBucket.earliestExpiresAt <= nowMs) {
    sweepExpiredRawBlobBucket(activeBucket, nowMs)
    ;({ totalEntries, totalBytes } = sumRawBlobCachePool())
    if (
      totalEntries + extraEntries <= RAW_BLOB_CACHE_MAX_TOTAL_ENTRIES &&
      totalBytes + extraBytes <= RAW_BLOB_CACHE_MAX_BYTES
    ) {
      return true
    }
  }
  for (const [repoKey, bucket] of rawBlobCacheByRepo) {
    if (repoKey === activeKey) continue
    if (bucket.earliestExpiresAt <= nowMs) {
      sweepExpiredRawBlobBucket(bucket, nowMs)
      if (bucket.entries.size === 0) rawBlobCacheByRepo.delete(repoKey)
    }
  }
  ;({ totalEntries, totalBytes } = sumRawBlobCachePool())
  for (const [repoKey, bucket] of rawBlobCacheByRepo) {
    if (
      totalEntries + extraEntries <= RAW_BLOB_CACHE_MAX_TOTAL_ENTRIES &&
      totalBytes + extraBytes <= RAW_BLOB_CACHE_MAX_BYTES
    ) {
      return true
    }
    if (repoKey === activeKey) continue
    rawBlobCacheByRepo.delete(repoKey)
    totalEntries -= bucket.entries.size
    totalBytes -= bucket.estimatedBytes
  }
  return (
    totalEntries + extraEntries <= RAW_BLOB_CACHE_MAX_TOTAL_ENTRIES &&
    totalBytes + extraBytes <= RAW_BLOB_CACHE_MAX_BYTES
  )
}

export function getOrCreateRepoRawBlobCacheKey(cwd: string, mutate: boolean): string | null {
  const key = resolve(cwd)
  const existing = rawBlobCacheByRepo.get(key)
  if (existing) {
    if (mutate) {
      rawBlobCacheByRepo.delete(key)
      rawBlobCacheByRepo.set(key, existing)
    }
    return key
  }
  if (!mutate) return null
  while (rawBlobCacheByRepo.size >= RAW_BLOB_CACHE_MAX_REPOS) {
    const oldestKey = rawBlobCacheByRepo.keys().next().value
    if (oldestKey === undefined) break
    rawBlobCacheByRepo.delete(oldestKey)
  }
  rawBlobCacheByRepo.set(key, {
    entries: new Map(),
    estimatedBytes: 0,
    earliestExpiresAt: Number.POSITIVE_INFINITY,
    nextSweepAllowedAt: 0,
  })
  return key
}

export function getRawBlobCacheEntry(
  cacheKey: string | null,
  relPath: string,
): RawBlobCacheEntry | undefined {
  if (cacheKey === null) return undefined
  return rawBlobCacheByRepo.get(resolve(cacheKey))?.entries.get(relPath)
}

export function deleteRawBlobCacheEntry(cacheKey: string | null, relPath: string): void {
  if (cacheKey === null) return
  const key = resolve(cacheKey)
  const bucket = rawBlobCacheByRepo.get(key)
  if (!bucket) return
  const existing = bucket.entries.get(relPath)
  if (!existing) return
  bucket.entries.delete(relPath)
  bucket.estimatedBytes = Math.max(0, bucket.estimatedBytes - existing.bytes)
  if (bucket.entries.size === 0) {
    bucket.estimatedBytes = 0
    bucket.earliestExpiresAt = Number.POSITIVE_INFINITY
    bucket.nextSweepAllowedAt = 0
  }
}

export function setRawBlobCacheEntry(
  cacheKey: string | null,
  relPath: string,
  input: { readonly sig: string; readonly oid: string; readonly expiresAt: number },
  nowMs = performance.now(),
): boolean {
  if (cacheKey === null || input.expiresAt <= nowMs) return false
  const key = resolve(cacheKey)
  let bucket = rawBlobCacheByRepo.get(key)
  if (!bucket) {
    const createdKey = getOrCreateRepoRawBlobCacheKey(key, true)
    bucket = createdKey ? rawBlobCacheByRepo.get(createdKey) : undefined
    if (!bucket) return false
  }
  const bytes = estimateRawBlobCacheEntryBytes(relPath, input.sig, input.oid)
  let existing = bucket.entries.get(relPath)
  if (existing && existing.expiresAt <= nowMs) {
    deleteRawBlobCacheEntry(key, relPath)
    existing = undefined
  }
  if (existing) {
    const deltaBytes = bytes - existing.bytes
    if (deltaBytes > 0) {
      if (bucket.estimatedBytes + deltaBytes > RAW_BLOB_CACHE_MAX_BYTES) {
        sweepExpiredRawBlobBucket(bucket, nowMs)
      }
      const currentExisting = bucket.entries.get(relPath)
      const effectiveDeltaBytes = currentExisting ? bytes - currentExisting.bytes : bytes
      const effectiveDeltaEntries = currentExisting ? 0 : 1
      if (
        bucket.entries.size + effectiveDeltaEntries > RAW_BLOB_CACHE_MAX_ENTRIES ||
        bucket.estimatedBytes + effectiveDeltaBytes > RAW_BLOB_CACHE_MAX_BYTES ||
        !evictOtherRawBlobReposForBudget(key, effectiveDeltaEntries, effectiveDeltaBytes, nowMs)
      ) {
        if (currentExisting) deleteRawBlobCacheEntry(key, relPath)
        return false
      }
      bucket.entries.set(relPath, { ...input, bytes })
      bucket.estimatedBytes = Math.max(0, bucket.estimatedBytes + effectiveDeltaBytes)
    } else {
      bucket.entries.set(relPath, { ...input, bytes })
      bucket.estimatedBytes = Math.max(0, bucket.estimatedBytes + deltaBytes)
    }
    if (input.expiresAt < bucket.earliestExpiresAt) bucket.earliestExpiresAt = input.expiresAt
    return true
  }

  // Pin existing live entries once per-repo capacity is full so sequential `git ls-files` scans
  // retain a stable working prefix instead of cyclic FIFO eviction thrashing.
  if (
    bucket.entries.size >= RAW_BLOB_CACHE_MAX_ENTRIES ||
    bucket.estimatedBytes + bytes > RAW_BLOB_CACHE_MAX_BYTES
  ) {
    sweepExpiredRawBlobBucket(bucket, nowMs)
    if (
      bucket.entries.size >= RAW_BLOB_CACHE_MAX_ENTRIES ||
      bucket.estimatedBytes + bytes > RAW_BLOB_CACHE_MAX_BYTES
    ) {
      return false
    }
  }
  if (!evictOtherRawBlobReposForBudget(key, 1, bytes, nowMs)) {
    return false
  }
  bucket.entries.set(relPath, { ...input, bytes })
  bucket.estimatedBytes += bytes
  if (input.expiresAt < bucket.earliestExpiresAt) bucket.earliestExpiresAt = input.expiresAt
  return true
}

export function clearRawBlobCacheEntries(cwd?: string): void {
  if (cwd === undefined) {
    rawBlobCacheByRepo.clear()
    return
  }
  const resolved = resolve(cwd)
  for (const cachedRoot of rawBlobCacheByRepo.keys()) {
    if (
      cachedRoot === resolved ||
      isPathInsideRoot(cachedRoot, resolved) ||
      isPathInsideRoot(resolved, cachedRoot)
    ) {
      rawBlobCacheByRepo.delete(cachedRoot)
    }
  }
}

export function inspectRawSnapshotCacheStats(cwd?: string): {
  readonly baselineRepos: number
  readonly baselineTotalEntries: number
  readonly baselineTotalBytes: number
  readonly blobRepos: number
  readonly blobTotalEntries: number
  readonly blobTotalBytes: number
  readonly scopeBaselineEntries: number
  readonly scopeBlobEntries: number
} {
  let baselineTotalEntries = 0
  let baselineTotalBytes = 0
  for (const baseline of rawTreeBaselineByRepo.values()) {
    baselineTotalEntries += baseline.entryCount
    baselineTotalBytes += baseline.estimatedBytes
  }
  const { totalEntries: blobTotalEntries, totalBytes: blobTotalBytes } = sumRawBlobCachePool()
  const key = cwd ? resolve(cwd) : undefined
  return {
    baselineRepos: rawTreeBaselineByRepo.size,
    baselineTotalEntries,
    baselineTotalBytes,
    blobRepos: rawBlobCacheByRepo.size,
    blobTotalEntries,
    blobTotalBytes,
    scopeBaselineEntries: key ? (rawTreeBaselineByRepo.get(key)?.regularByPath.size ?? 0) : 0,
    scopeBlobEntries: key ? (rawBlobCacheByRepo.get(key)?.entries.size ?? 0) : 0,
  }
}

export async function verifyGitTreeObjectExists(
  topLevel: string,
  treeOid: string,
  objectEnv: Record<string, string>,
  signal: AbortSignal,
): Promise<boolean> {
  const res = await workspaceGitBuffer(['cat-file', '-t', treeOid], topLevel, signal, {
    env: objectEnv,
    allowedExitCodes: [0, 1, 128],
    maxOutputBytes: 256,
  })
  return res.code === 0 && res.stdout.toString('utf8').trim() === 'tree'
}

export function matchingRawTreeBaseline(
  scopeRoot: string,
  headCommitOid: string | null,
  headSubtreeOid: string | null,
  protectedDbKey: string,
): RawTreeBaseline | null {
  const candidate = getRawTreeBaseline(scopeRoot, performance.now())
  return candidate &&
    candidate.headCommitOid === headCommitOid &&
    candidate.headSubtreeOid === headSubtreeOid &&
    candidate.protectedDbKey === protectedDbKey
    ? candidate
    : null
}

export function collectOccupiedAncestorAndExactPaths(
  regularEntries: ReadonlyArray<{ readonly path: string }>,
  symlinkEntries: ReadonlyArray<{ readonly path: string }>,
): Set<string> {
  const occupied = new Set<string>()
  const addWithAncestors = (relPath: string): void => {
    occupied.add(relPath)
    let slash = relPath.lastIndexOf('/')
    while (slash > 0) {
      const parent = relPath.slice(0, slash)
      if (occupied.has(parent)) break
      occupied.add(parent)
      slash = parent.lastIndexOf('/')
    }
  }
  for (const entry of regularEntries) addWithAncestors(entry.path)
  for (const entry of symlinkEntries) addWithAncestors(entry.path)
  return occupied
}

export function collectFinalGitlinksForBaseline(input: {
  validBaseline: RawTreeBaseline | null
  liveGitlinkOidsByPath: ReadonlyMap<string, string>
  headGitlinksByPath: ReadonlyMap<string, string>
  effectiveRemovePathsSet: ReadonlySet<string>
  regularEntries: ReadonlyArray<{ readonly path: string }>
  symlinkEntries: ReadonlyArray<{ readonly path: string }>
  gitlinkEntries: ReadonlyArray<{ readonly path: string; readonly commitOid: string }>
}): Map<string, string> {
  const occupiedPaths = collectOccupiedAncestorAndExactPaths(
    input.regularEntries,
    input.symlinkEntries,
  )
  const finalGitlinks = new Map<string, string>()
  if (input.validBaseline !== null) {
    for (const [path, oid] of input.liveGitlinkOidsByPath) {
      if (!occupiedPaths.has(path)) finalGitlinks.set(path, oid)
    }
    return finalGitlinks
  }
  for (const [path, oid] of input.headGitlinksByPath) {
    if (!input.effectiveRemovePathsSet.has(path) && !occupiedPaths.has(path)) {
      finalGitlinks.set(path, oid)
    }
  }
  for (const entry of input.gitlinkEntries) {
    if (!occupiedPaths.has(entry.path)) finalGitlinks.set(entry.path, entry.commitOid)
  }
  return finalGitlinks
}

export function extractHeadTreeSpecialMaps(
  headEntriesByPath: ReadonlyMap<string, { mode: string; type: string; oid: string }> | null,
): {
  headGitlinksByPath: Map<string, string>
  headExecutableOidsByPath: Map<string, string>
} {
  const headGitlinksByPath = new Map<string, string>()
  const headExecutableOidsByPath = new Map<string, string>()
  if (!headEntriesByPath) return { headGitlinksByPath, headExecutableOidsByPath }
  for (const [path, entry] of headEntriesByPath) {
    if (entry.mode === '160000' && entry.type === 'commit') {
      headGitlinksByPath.set(path, entry.oid)
    } else if (entry.mode === '100755' && entry.type === 'blob') {
      headExecutableOidsByPath.set(path, entry.oid)
    }
  }
  return { headGitlinksByPath, headExecutableOidsByPath }
}

export function rawFileSignature(entry: {
  dev: bigint
  ino: bigint
  bytes: number
  mtimeNs: bigint
  ctimeNs: bigint
}): string {
  return `${entry.dev}:${entry.ino}:${entry.bytes}:${entry.mtimeNs}:${entry.ctimeNs}`
}

export function diffWorktreeAgainstRawBaseline(input: {
  baseline: RawTreeBaseline
  regularEntries: ReadonlyArray<{
    readonly path: string
    readonly mode: '100644' | '100755'
    readonly bytes: number
    readonly dev: bigint
    readonly ino: bigint
    readonly mtimeNs: bigint
    readonly ctimeNs: bigint
  }>
  symlinkEntries: ReadonlyArray<{ readonly path: string; readonly target: string }>
  liveGitlinkDirs: ReadonlySet<string>
  removePathsSet: ReadonlySet<string>
}): {
  dirtyRegularIndices: number[]
  dirtySymlinks: Array<{ path: string; target: string }>
  baselineRemovePathsSet: Set<string>
} {
  const liveRegularPaths = new Set<string>()
  const dirtyRegularIndices: number[] = []
  for (let i = 0; i < input.regularEntries.length; i += 1) {
    const entry = input.regularEntries[i]!
    liveRegularPaths.add(entry.path)
    const sig = rawFileSignature(entry)
    const prev = input.baseline.regularByPath.get(entry.path)
    if (!prev || prev.sig !== sig || prev.diskMode !== entry.mode) {
      dirtyRegularIndices.push(i)
    }
  }
  const liveSymlinkPaths = new Set<string>()
  const dirtySymlinks: Array<{ path: string; target: string }> = []
  for (const entry of input.symlinkEntries) {
    liveSymlinkPaths.add(entry.path)
    if (input.baseline.symlinksByPath.get(entry.path) !== entry.target) {
      dirtySymlinks.push(entry)
    }
  }
  const baselineRemovePathsSet = new Set<string>()
  for (const removedPath of input.removePathsSet) {
    if (
      input.baseline.regularByPath.has(removedPath) ||
      input.baseline.symlinksByPath.has(removedPath) ||
      input.baseline.gitlinksByPath.has(removedPath)
    ) {
      baselineRemovePathsSet.add(removedPath)
    }
  }
  for (const basePath of input.baseline.regularByPath.keys()) {
    if (!liveRegularPaths.has(basePath)) baselineRemovePathsSet.add(basePath)
  }
  for (const basePath of input.baseline.symlinksByPath.keys()) {
    if (!liveSymlinkPaths.has(basePath)) baselineRemovePathsSet.add(basePath)
  }
  for (const basePath of input.baseline.gitlinksByPath.keys()) {
    if (!input.liveGitlinkDirs.has(basePath)) baselineRemovePathsSet.add(basePath)
  }
  return { dirtyRegularIndices, dirtySymlinks, baselineRemovePathsSet }
}

export function persistRawTreeBaseline(input: {
  scopeRoot: string
  treeOid: string
  headCommitOid: string | null
  headSubtreeOid: string | null
  protectedDbKey: string
  previousBaseline: RawTreeBaseline | null
  regularEntries: ReadonlyArray<{
    readonly path: string
    readonly mode: '100644' | '100755'
    readonly bytes: number
    readonly dev: bigint
    readonly ino: bigint
    readonly mtimeNs: bigint
    readonly ctimeNs: bigint
  }>
  resolvedRegularByIndex: ReadonlyMap<number, { oid: string; treeMode: '100644' | '100755' }>
  symlinkEntries: ReadonlyArray<{ readonly path: string; readonly target: string }>
  liveGitlinksByPath: ReadonlyMap<string, string>
  headGitlinksByPath: ReadonlyMap<string, string>
  headExecutableOidsByPath: ReadonlyMap<string, string>
  ttlMs: number
}): void {
  const baseline = buildRawTreeBaselineSnapshot({
    ...input,
    expiresAt: performance.now() + input.ttlMs,
  })
  if (baseline) setRawTreeBaseline(input.scopeRoot, baseline)
  else clearRawTreeBaseline(input.scopeRoot)
}

export async function inspectBaselineDiskDirs(input: {
  baseline: RawTreeBaseline
  diskDirs: readonly string[]
  occupiedPaths: ReadonlySet<string>
  scopeRoot: string
  topLevel: string
  signal: AbortSignal
  resolveSubmoduleHead: (dirPath: string) => Promise<string | null>
}): Promise<{
  removedPaths: string[]
  liveGitlinkDirs: Set<string>
  liveGitlinkOidsByPath: Map<string, string>
  changedGitlinks: Array<{ path: string; commitOid: string }>
}> {
  const removedPaths: string[] = []
  const liveGitlinkDirs = new Set<string>()
  const liveGitlinkOidsByPath = new Map<string, string>()
  const changedGitlinks: Array<{ path: string; commitOid: string }> = []
  for (const path of input.diskDirs) {
    if (input.baseline.regularByPath.has(path) || input.baseline.symlinksByPath.has(path)) {
      removedPaths.push(path)
    }
    if (input.baseline.headGitlinksByPath.has(path)) {
      if (input.occupiedPaths.has(path)) {
        if (input.baseline.gitlinksByPath.has(path)) removedPaths.push(path)
        continue
      }
      liveGitlinkDirs.add(path)
      // oxlint-disable-next-line no-await-in-loop -- Submodule gitlink changes are rare.
      const subHead = await input.resolveSubmoduleHead(join(input.scopeRoot, path))
      const effectiveOid = subHead ?? input.baseline.headGitlinksByPath.get(path)!
      liveGitlinkOidsByPath.set(path, effectiveOid)
      if (effectiveOid !== input.baseline.gitlinksByPath.get(path)) {
        changedGitlinks.push({ path, commitOid: effectiveOid })
      }
    }
  }
  return { removedPaths, liveGitlinkDirs, liveGitlinkOidsByPath, changedGitlinks }
}

export function buildRawTreeBaselineSnapshot(input: {
  treeOid: string
  headCommitOid: string | null
  headSubtreeOid: string | null
  protectedDbKey: string
  previousBaseline: RawTreeBaseline | null
  regularEntries: ReadonlyArray<{
    readonly path: string
    readonly mode: '100644' | '100755'
    readonly bytes: number
    readonly dev: bigint
    readonly ino: bigint
    readonly mtimeNs: bigint
    readonly ctimeNs?: bigint
  }>
  resolvedRegularByIndex: ReadonlyMap<number, { oid: string; treeMode: '100644' | '100755' }>
  symlinkEntries: ReadonlyArray<{ readonly path: string; readonly target: string }>
  liveGitlinksByPath: ReadonlyMap<string, string>
  headGitlinksByPath: ReadonlyMap<string, string>
  headExecutableOidsByPath: ReadonlyMap<string, string>
  expiresAt: number
}): RawTreeBaseline | null {
  if (input.regularEntries.length > RAW_TREE_BASELINE_MAX_ENTRIES) return null
  const regularByPath = new Map<string, CachedRawRegularEntry>()
  for (let i = 0; i < input.regularEntries.length; i += 1) {
    const entry = input.regularEntries[i]!
    const resolved = input.resolvedRegularByIndex.get(i)
    if (resolved) {
      regularByPath.set(entry.path, {
        // A partial metadata record can seed the tree, but can never match a live file.
        sig:
          entry.ctimeNs === undefined ? '' : rawFileSignature({ ...entry, ctimeNs: entry.ctimeNs }),
        diskMode: entry.mode,
        treeMode: resolved.treeMode,
        oid: resolved.oid,
      })
      continue
    }
    const prev = input.previousBaseline?.regularByPath.get(entry.path)
    if (!prev) return null
    regularByPath.set(entry.path, prev)
  }
  const symlinksByPath = new Map<string, string>()
  for (const entry of input.symlinkEntries) {
    symlinksByPath.set(entry.path, entry.target)
  }
  const gitlinksByPath = new Map(input.liveGitlinksByPath)
  const headGitlinksByPath = new Map(input.headGitlinksByPath)
  const headExecutableOidsByPath = new Map(input.headExecutableOidsByPath)
  const entryCount = regularByPath.size + symlinksByPath.size + gitlinksByPath.size
  if (entryCount > RAW_TREE_BASELINE_MAX_TOTAL_ENTRIES) return null
  const estimatedBytes = estimateRawTreeBaselineBytes({
    regularByPath,
    symlinksByPath,
    gitlinksByPath,
    headGitlinksByPath,
    headExecutableOidsByPath,
  })
  if (estimatedBytes > RAW_TREE_BASELINE_MAX_BYTES) return null
  return {
    treeOid: input.treeOid,
    headCommitOid: input.headCommitOid,
    headSubtreeOid: input.headSubtreeOid,
    protectedDbKey: input.protectedDbKey,
    regularByPath,
    symlinksByPath,
    gitlinksByPath,
    headGitlinksByPath,
    headExecutableOidsByPath,
    entryCount,
    estimatedBytes,
    expiresAt: input.expiresAt,
  }
}

export interface ProtectedLiveDbScope {
  paths: Set<string>
  pathsLower: Set<string>
  fileIds: Set<string>
  dbDir: string | null
  dbDirLower: string | null
  canonicalDbDir: string | null
  canonicalDbDirLower: string | null
  dbBaseName: string | null
  dbBaseNameLower: string | null
}

export function emptyProtectedLiveDbScope(): ProtectedLiveDbScope {
  return {
    paths: new Set(),
    pathsLower: new Set(),
    fileIds: new Set(),
    dbDir: null,
    dbDirLower: null,
    canonicalDbDir: null,
    canonicalDbDirLower: null,
    dbBaseName: null,
    dbBaseNameLower: null,
  }
}

/**
 * Resolves Pact's active persistence paths (main DB, `.pact-writer.sqlite`, sidecars, migration
 * backups, init staging files) AND their `(dev, ino)` file identities so hardlinks or colocated
 * DB files inside a Project can NEVER enter checkpoints or be touched by restores.
 */
export async function resolveProtectedLiveDbPaths(
  liveDatabaseFile: string | undefined,
): Promise<ProtectedLiveDbScope> {
  const scope = emptyProtectedLiveDbScope()
  if (!liveDatabaseFile) return scope
  const resolvedDb = resolve(liveDatabaseFile)
  const dbDir = dirname(resolvedDb)
  const dbBaseName = basename(resolvedDb)
  scope.dbDir = dbDir
  scope.dbDirLower = dbDir.toLowerCase()
  scope.dbBaseName = dbBaseName
  scope.dbBaseNameLower = dbBaseName.toLowerCase()
  scope.canonicalDbDir = await realpath(dbDir).catch(() => null)
  scope.canonicalDbDirLower = scope.canonicalDbDir ? scope.canonicalDbDir.toLowerCase() : null

  const candidates = new Set<string>()
  for (const base of [resolvedDb, join(dbDir, '.pact-writer.sqlite')]) {
    for (const suffix of ['', '-wal', '-shm', '-journal'])
      candidates.add(resolve(`${base}${suffix}`))
  }
  for (const entry of await readdir(dbDir).catch(() => [] as string[])) {
    if (
      entry.startsWith(`${dbBaseName}.before-migrate-`) ||
      entry.startsWith('.pact-initialize-') ||
      entry.startsWith('.pact-writer.sqlite')
    ) {
      candidates.add(join(dbDir, entry))
    }
  }
  for (const raw of candidates) {
    scope.paths.add(raw)
    scope.pathsLower.add(raw.toLowerCase())
    if (scope.canonicalDbDir) {
      const relName = relative(dbDir, raw)
      if (relName && !relName.startsWith('..')) {
        const canonicalCandidate = join(scope.canonicalDbDir, relName)
        scope.paths.add(canonicalCandidate)
        scope.pathsLower.add(canonicalCandidate.toLowerCase())
      }
    }
    try {
      // oxlint-disable-next-line no-await-in-loop -- Small fixed persistence file set.
      const info = await lstat(raw, { bigint: true })
      scope.fileIds.add(`${info.dev}:${info.ino}`)
      // oxlint-disable-next-line no-await-in-loop
      const real = await realpath(raw)
      scope.paths.add(real)
      scope.pathsLower.add(real.toLowerCase())
    } catch {
      /* File/sidecar may not exist yet; path patterns still guard it. */
    }
  }
  return scope
}

export function isProtectedLiveDbPath(
  candidatePath: string,
  scope: ProtectedLiveDbScope,
  stats?: Pick<BigIntStats, 'dev' | 'ino'>,
): boolean {
  if (scope.paths.size === 0 && !scope.dbDir) return false
  if (stats && scope.fileIds.has(`${stats.dev}:${stats.ino}`)) return true
  const resolved = resolve(candidatePath)
  if (scope.paths.has(resolved)) return true
  const dir = dirname(resolved)
  if (dir === scope.dbDir || (scope.canonicalDbDir !== null && dir === scope.canonicalDbDir)) {
    const name = basename(resolved)
    if (
      name.startsWith('.pact-writer.sqlite') ||
      name.startsWith('.pact-initialize-') ||
      (scope.dbBaseName !== null && name.startsWith(`${scope.dbBaseName}.before-migrate-`))
    ) {
      return true
    }
  }
  if (process.platform === 'darwin' || process.platform === 'win32') {
    const resolvedLower = resolved.toLowerCase()
    if (scope.pathsLower.has(resolvedLower)) return true
    const dirLower = dirname(resolvedLower)
    if (
      (scope.dbDirLower !== null && dirLower === scope.dbDirLower) ||
      (scope.canonicalDbDirLower !== null && dirLower === scope.canonicalDbDirLower)
    ) {
      const nameLower = basename(resolvedLower)
      if (
        nameLower.startsWith('.pact-writer.sqlite') ||
        nameLower.startsWith('.pact-initialize-') ||
        (scope.dbBaseNameLower !== null &&
          nameLower.startsWith(`${scope.dbBaseNameLower}.before-migrate-`))
      ) {
        return true
      }
    }
  }
  return false
}

export function parseNullDelimitedStrings(buffer: Buffer): string[] {
  if (buffer.length === 0) return []
  return buffer
    .toString('utf8')
    .split('\0')
    .filter((entry) => entry.length > 0)
}

export function parseLsTreeEntriesZ(
  stdout: Buffer,
): Map<string, { mode: string; type: string; oid: string }> {
  const entries = new Map<string, { mode: string; type: string; oid: string }>()
  for (const token of parseNullDelimitedStrings(stdout)) {
    const tab = token.indexOf('\t')
    if (tab <= 0) continue
    const meta = token.slice(0, tab).split(' ')
    const path = token.slice(tab + 1)
    if (!path || meta.length < 3 || !meta[0] || !meta[1] || !meta[2]) continue
    entries.set(path, { mode: meta[0], type: meta[1], oid: meta[2] })
  }
  return entries
}

export async function hasTrackedProtectedDbInHead(
  topLevel: string,
  scopeRoot: string,
  headSubtreeOid: string,
  protectedDb: ProtectedLiveDbScope,
  signal: AbortSignal,
): Promise<boolean> {
  const caseInsensitive = process.platform === 'darwin' || process.platform === 'win32'
  const treeCache = new Map<string, Map<string, { mode: string; type: string; oid: string }>>()
  const readTreeEntries = async (
    treeOid: string,
  ): Promise<Map<string, { mode: string; type: string; oid: string }> | 'budget_exceeded'> => {
    const cached = treeCache.get(treeOid)
    if (cached) return cached
    try {
      const res = await workspaceGitBuffer(['ls-tree', '-z', treeOid], topLevel, signal, {
        maxOutputBytes: METADATA_OUTPUT_BYTES,
      })
      const parsed = parseLsTreeEntriesZ(res.stdout)
      treeCache.set(treeOid, parsed)
      return parsed
    } catch (error) {
      if (error instanceof WorkspaceGitCommandError && error.kind === 'output_budget_exceeded') {
        return 'budget_exceeded'
      }
      throw error
    }
  }

  const targetDirs = new Set<string>()
  for (const dirCandidate of [protectedDb.dbDir, protectedDb.canonicalDbDir]) {
    if (dirCandidate && isPathInsideRoot(dirCandidate, scopeRoot)) {
      targetDirs.add(resolve(dirCandidate))
    }
  }
  for (const fileCandidate of protectedDb.paths) {
    if (isPathInsideRoot(fileCandidate, scopeRoot)) {
      const parent = dirname(resolve(fileCandidate))
      if (isPathInsideRoot(parent, scopeRoot)) targetDirs.add(parent)
    }
  }
  if (targetDirs.size === 0) return false

  for (const targetDir of targetDirs) {
    const relDir = relative(scopeRoot, targetDir)
    const segments = relDir
      ? (process.platform === 'win32' ? relDir.replaceAll('\\', '/') : relDir)
          .split('/')
          .filter(Boolean)
      : []
    let currentTrees: Array<{ oid: string; pathParts: string[] }> = [
      { oid: headSubtreeOid, pathParts: [] },
    ]
    for (const seg of segments) {
      const nextTrees: Array<{ oid: string; pathParts: string[] }> = []
      const segNorm = caseInsensitive ? seg.toLowerCase() : seg
      for (const node of currentTrees) {
        // oxlint-disable-next-line no-await-in-loop -- Bounded walk along dbDir depth with per-tree cache.
        const entries = await readTreeEntries(node.oid)
        if (entries === 'budget_exceeded') return true
        for (const [name, entry] of entries) {
          const nameNorm = caseInsensitive ? name.toLowerCase() : name
          if (nameNorm !== segNorm) continue
          // A blob/symlink occupying a directory segment fails closed into full raw scan.
          if (entry.type !== 'tree') return true
          nextTrees.push({ oid: entry.oid, pathParts: [...node.pathParts, name] })
        }
      }
      currentTrees = nextTrees
      if (currentTrees.length === 0) break
    }
    for (const leafTree of currentTrees) {
      // oxlint-disable-next-line no-await-in-loop -- Inspect direct children of matching DB directory only.
      const entries = await readTreeEntries(leafTree.oid)
      if (entries === 'budget_exceeded') return true
      for (const name of entries.keys()) {
        const absCandidate = join(scopeRoot, ...leafTree.pathParts, name)
        if (isProtectedLiveDbPath(absCandidate, protectedDb)) {
          return true
        }
      }
    }
  }
  return false
}

export async function verifyScopeNotRedirected(
  scopeRoot: string,
  scopeBeforeHash: BigIntStats | null,
): Promise<boolean> {
  if (scopeBeforeHash === null) return false
  const [scopeRealAfter, scopeStatAfter] = await Promise.all([
    realpath(scopeRoot).catch(() => null),
    lstat(scopeRoot, { bigint: true }).catch(() => null),
  ])
  return (
    scopeRealAfter !== scopeRoot ||
    !scopeStatAfter ||
    !scopeStatAfter.isDirectory() ||
    scopeStatAfter.dev !== scopeBeforeHash.dev ||
    scopeStatAfter.ino !== scopeBeforeHash.ino
  )
}

export async function computeStreamingRawFileBlobOid(
  absPath: string,
  entry: {
    readonly bytes: number
    readonly dev: bigint
    readonly ino: bigint
    readonly mtimeNs: bigint
    readonly ctimeNs: bigint
  },
  protectedDb: ProtectedLiveDbScope,
  algo: 'sha1' | 'sha256',
  signal: AbortSignal,
): Promise<string | null> {
  signal.throwIfAborted()
  const noFollowFlag = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0
  const nonBlockFlag = typeof fsConstants.O_NONBLOCK === 'number' ? fsConstants.O_NONBLOCK : 0
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(absPath, fsConstants.O_RDONLY | noFollowFlag | nonBlockFlag)
    const pre = await handle.stat({ bigint: true })
    if (
      !pre.isFile() ||
      isProtectedLiveDbPath(absPath, protectedDb, pre) ||
      pre.dev !== entry.dev ||
      pre.ino !== entry.ino ||
      Number(pre.size) !== entry.bytes ||
      pre.mtimeNs !== entry.mtimeNs ||
      pre.ctimeNs !== entry.ctimeNs
    ) {
      return null
    }
    const hash = createHash(algo)
    hash.update(`blob ${entry.bytes}\0`)
    const chunk = Buffer.allocUnsafe(Math.min(STREAM_HASH_CHUNK_BYTES, Math.max(1, entry.bytes)))
    let totalRead = 0
    for (;;) {
      signal.throwIfAborted()
      // oxlint-disable-next-line no-await-in-loop -- Bounded 64 KiB streaming read avoids full-file heap allocation.
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null)
      if (bytesRead === 0) break
      totalRead += bytesRead
      if (totalRead > entry.bytes) return null
      hash.update(bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead))
    }
    if (totalRead !== entry.bytes) return null
    const post = await handle.stat({ bigint: true })
    if (
      post.dev !== entry.dev ||
      post.ino !== entry.ino ||
      Number(post.size) !== entry.bytes ||
      post.mtimeNs !== entry.mtimeNs ||
      post.ctimeNs !== entry.ctimeNs
    ) {
      return null
    }
    return hash.digest('hex')
  } catch (error) {
    if (
      error &&
      typeof error === 'object' &&
      'code' in error &&
      (error.code === 'ELOOP' ||
        error.code === 'ENOENT' ||
        error.code === 'ENOTDIR' ||
        error.code === 'EISDIR' ||
        error.code === 'ENXIO')
    ) {
      return null
    }
    throw error
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

export interface RawDiffTreeEntry {
  beforeMode: string
  afterMode: string
  beforeOid: string
  afterOid: string
  statusCode: 'A' | 'M' | 'D' | 'R' | 'C' | 'T'
  path: string
  previousPath: string | null
}

export async function hasSymlinkAncestor(
  cwd: string,
  relPath: string,
  cache: Map<string, boolean>,
): Promise<boolean> {
  const slash = relPath.lastIndexOf('/')
  if (slash <= 0) return false
  const dirRel = relPath.slice(0, slash)
  const cached = cache.get(dirRel)
  if (cached !== undefined) return cached
  let prefix = ''
  let current = cwd
  for (const seg of dirRel.split('/')) {
    prefix = prefix ? `${prefix}/${seg}` : seg
    current = join(current, seg)
    let bad = cache.get(prefix)
    if (bad === undefined) {
      // oxlint-disable-next-line no-await-in-loop -- Cached per unique directory prefix.
      bad = await lstat(current).then(
        (info) => info.isSymbolicLink(),
        () => false,
      )
      cache.set(prefix, bad)
    }
    if (bad) {
      cache.set(dirRel, true)
      return true
    }
  }
  cache.set(dirRel, false)
  return false
}

export async function verifyLiveBlobOids(
  cwd: string,
  oids: readonly string[],
  objectEnv: Record<string, string>,
  signal: AbortSignal,
): Promise<Set<string>> {
  const unique = [...new Set(oids)]
  const present = new Set<string>()
  const envOpt = Object.keys(objectEnv).length > 0 ? { env: objectEnv } : {}
  const CHUNK_SIZE = 2048
  for (let offset = 0; offset < unique.length; offset += CHUNK_SIZE) {
    const chunk = unique.slice(offset, offset + CHUNK_SIZE)
    // oxlint-disable-next-line no-await-in-loop -- Bounded batches verify cached OIDs against live Git store.
    const checked = await workspaceGitBuffer(
      ['cat-file', '--batch-check=%(objecttype)'],
      cwd,
      signal,
      {
        ...envOpt,
        stdin: `${chunk.join('\n')}\n`,
        maxOutputBytes: METADATA_OUTPUT_BYTES,
      },
    )
    const lines = checked.stdout.toString('utf8').split(/\r?\n/u)
    for (let j = 0; j < chunk.length; j += 1) {
      if (lines[j]?.trim() === 'blob') present.add(chunk[j]!)
    }
  }
  return present
}

export async function hashRegularWorktreeFiles(
  topLevel: string,
  entries: ReadonlyArray<{ path: string }>,
  objectEnv: Record<string, string>,
  durableArgs: readonly string[],
  signal: AbortSignal,
  repoPrefix = '',
): Promise<string[]> {
  const results: string[] = Array.from({ length: entries.length })
  const batchIndices: number[] = []
  const individualIndices: number[] = []
  const prefixedPaths = entries.map((entry) => `${repoPrefix}${entry.path}`)
  for (let i = 0; i < prefixedPaths.length; i += 1) {
    const path = prefixedPaths[i]!
    if (path.includes('\n') || path.includes('\r') || path.startsWith('"')) {
      individualIndices.push(i)
    } else {
      batchIndices.push(i)
    }
  }
  const envOpt = Object.keys(objectEnv).length > 0 ? { env: objectEnv } : {}
  const CHUNK_SIZE = 256
  const chunks: number[][] = []
  for (let offset = 0; offset < batchIndices.length; offset += CHUNK_SIZE) {
    chunks.push(batchIndices.slice(offset, offset + CHUNK_SIZE))
  }
  await runBoundedPool(chunks, HASH_CONCURRENCY, signal, async (chunk) => {
    const stdin = `${chunk.map((idx) => prefixedPaths[idx]!).join('\n')}\n`
    const hashed = await workspaceGitBuffer(
      [...durableArgs, 'hash-object', '-w', '--no-filters', '--stdin-paths'],
      topLevel,
      signal,
      { ...envOpt, stdin, maxOutputBytes: METADATA_OUTPUT_BYTES },
    )
    const oids = hashed.stdout
      .toString('utf8')
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter(Boolean)
    if (oids.length !== chunk.length) {
      throw new Error('Git hash-object returned an unexpected number of object identifiers.')
    }
    for (let j = 0; j < chunk.length; j += 1) {
      results[chunk[j]!] = gitOidSchema.parse(oids[j]!)
    }
  })
  for (const idx of individualIndices) {
    // oxlint-disable-next-line no-await-in-loop -- Exotic filenames containing newlines/quotes are rare.
    const hashed = await workspaceGitBuffer(
      [...durableArgs, 'hash-object', '-w', '--no-filters', '--', prefixedPaths[idx]!],
      topLevel,
      signal,
      { ...envOpt, maxOutputBytes: 4096 },
    )
    results[idx] = gitOidSchema.parse(hashed.stdout.toString('utf8').trim())
  }
  return results
}

export async function runBoundedPool<T>(
  items: readonly T[],
  concurrency: number,
  signal: AbortSignal,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return
  let nextIndex = 0
  let firstError: unknown
  const runner = async (): Promise<void> => {
    for (;;) {
      if (firstError !== undefined || signal.aborted) return
      const currentIndex = nextIndex
      if (currentIndex >= items.length) return
      nextIndex += 1
      try {
        // oxlint-disable-next-line no-await-in-loop -- Fixed worker pool sequentially pulls from shared cursor.
        await worker(items[currentIndex]!)
      } catch (error) {
        if (firstError === undefined) firstError = error
        return
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => runner()))
  if (firstError !== undefined) throw firstError
  signal.throwIfAborted()
}

export async function inspectSnapshotIndex(
  scopeRoot: string,
  topLevel: string,
  driverArgs: string[],
  signal: AbortSignal,
): Promise<{ requiresFullRawScan: boolean; paths?: string[] }> {
  const options = { maxOutputBytes: METADATA_OUTPUT_BYTES, trustRoot: topLevel }
  const listing = ['--cached', '--others', '--exclude-standard', '-z']
  const run = (args: string[], maxOutputBytes = options.maxOutputBytes) =>
    workspaceGitBuffer([...driverArgs, 'ls-files', ...args], scopeRoot, signal, {
      ...options,
      maxOutputBytes,
    })
  let stdout: Buffer
  try {
    stdout = (await run(['-v', ...listing])).stdout
  } catch (error) {
    if (!(error instanceof WorkspaceGitCommandError && error.kind === 'output_budget_exceeded'))
      throw error
    const [attrs, flags] = await Promise.all([
      run([...listing, '--', '.gitattributes', '**/.gitattributes'], 64 * 1024),
      run(['-v', '-z']),
    ])
    return {
      requiresFullRawScan:
        attrs.stdout.length > 0 ||
        parseNullDelimitedStrings(flags.stdout).some((record) => /^[SMa-z]/u.test(record)),
    }
  }
  const paths = parseNullDelimitedStrings(stdout)
  let requiresFullRawScan = false
  for (let i = 0; i < paths.length; i++) {
    const record = paths[i]!
    if (record.length < 3 || record[1] !== ' ') throw new Error('Invalid Git index listing.')
    const path = record.slice(2)
    paths[i] = path
    if (/^[SMa-z]/u.test(record) || path === '.gitattributes' || path.endsWith('/.gitattributes'))
      requiresFullRawScan = true
  }
  return { requiresFullRawScan, paths }
}

export function stripRepoPrefix(rawPath: string, repoPrefix: string): string | null {
  if (!repoPrefix) return rawPath
  if (!rawPath.startsWith(repoPrefix)) return null
  const stripped = rawPath.slice(repoPrefix.length)
  return stripped.length > 0 ? stripped : null
}

export function parseStatusZEntries(
  buffer: Buffer,
  repoPrefix = '',
): { livePaths: Set<string>; removedOnly: Set<string> } {
  const tokens = buffer.toString('utf8').split('\0')
  const livePaths = new Set<string>()
  const removedOnly = new Set<string>()
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (!token || token.length < 4) continue
    const x = token[0]!
    const y = token[1]!
    const path = stripRepoPrefix(token.slice(3), repoPrefix)
    if (path) {
      // `D ` (staged delete / `git rm --cached`) or ` D` (deleted from disk): remove from temp index
      // unless another entry explicitly marks it live (e.g., untracked non-ignored `??`).
      if ((x === 'D' && y !== '?') || (x === ' ' && y === 'D')) {
        removedOnly.add(path)
      } else {
        livePaths.add(path)
      }
    }
    if (x === 'R' || x === 'C') {
      index += 1
      const original = tokens[index] ? stripRepoPrefix(tokens[index]!, repoPrefix) : null
      if (original) removedOnly.add(original)
    }
  }
  for (const p of livePaths) removedOnly.delete(p)
  return { livePaths, removedOnly }
}

export function parseCombinedDiffTreeRawAndNumstatZ(buffer: Buffer) {
  if (buffer.length && buffer.at(-1) !== 0) throw new Error('Truncated Git tree diff.')
  const tokens = buffer.toString('utf8').split('\0')
  const rawEntries: RawDiffTreeEntry[] = []
  let index = 0
  // Only inspect a header at a record boundary. Both rename paths may themselves start with ':'.
  while (tokens[index]?.startsWith(':')) {
    const header = tokens[index++]!
    const [beforeMode, afterMode, beforeOid, afterOid, rawStatus] = header.slice(1).split(' ')
    const statusCode = rawStatus?.[0]
    const renamed = statusCode === 'R' || statusCode === 'C'
    const previousPath = renamed ? tokens[index++] : null
    const path = tokens[index++]
    if (
      !beforeMode ||
      !afterMode ||
      !beforeOid ||
      !afterOid ||
      !path ||
      (renamed && !previousPath) ||
      (!renamed &&
        statusCode !== 'A' &&
        statusCode !== 'M' &&
        statusCode !== 'D' &&
        statusCode !== 'T')
    )
      throw new Error('Malformed Git tree diff.')
    rawEntries.push({
      beforeMode,
      afterMode,
      beforeOid,
      afterOid,
      statusCode,
      path,
      previousPath: previousPath ?? null,
    })
  }
  return { rawEntries, numstats: parseNumstatTokens(tokens, index) }
}

export function parseDiffTreeRawZ(buffer: Buffer): RawDiffTreeEntry[] {
  return parseCombinedDiffTreeRawAndNumstatZ(buffer).rawEntries
}

function parseNumstatCount(raw: string): number | null {
  if (raw === '-') return null
  const parsed = Number.parseInt(raw, 10)
  return Number.isSafeInteger(parsed) ? parsed : null
}

export function parseDiffTreeNumstatZ(
  buffer: Buffer,
): Map<string, { additions: number | null; deletions: number | null }> {
  return parseNumstatTokens(buffer.toString('utf8').split('\0'), 0)
}

function parseNumstatTokens(tokens: string[], start: number) {
  const result = new Map<string, { additions: number | null; deletions: number | null }>()
  for (let index = start; index < tokens.length;) {
    const token = tokens[index++]
    if (!token) continue
    const tab1 = token.indexOf('\t')
    const tab2 = tab1 >= 0 ? token.indexOf('\t', tab1 + 1) : -1
    if (tab1 < 0 || tab2 < 0) continue
    const stats = {
      additions: parseNumstatCount(token.slice(0, tab1)),
      deletions: parseNumstatCount(token.slice(tab1 + 1, tab2)),
    }
    const inlinePath = token.slice(tab2 + 1)
    if (inlinePath.length > 0) result.set(inlinePath, stats)
    else {
      const newPath = tokens[index + 1] ?? ''
      index += 2
      if (newPath) result.set(newPath, stats)
    }
  }
  return result
}

export async function batchCheckObjectSizes(
  cwd: string,
  oids: string[],
  signal: AbortSignal,
  objectEnv?: Record<string, string>,
  priority: GitOperationPriority = 'interactive',
): Promise<Map<string, number>> {
  const sizes = new Map<string, number>()
  if (oids.length === 0) return sizes
  const stdin = `${oids.join('\n')}\n`
  const result = await workspaceGitBuffer(
    ['cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'],
    cwd,
    signal,
    {
      ...(objectEnv ? { env: objectEnv } : {}),
      stdin,
      priority,
      maxOutputBytes: METADATA_OUTPUT_BYTES,
    },
  )
  for (const line of result.stdout.toString('utf8').split(/\r?\n/u)) {
    if (!line) continue
    const [oid, type, rawSize] = line.split(' ')
    if (!oid || type !== 'blob' || !rawSize) continue
    const size = Number.parseInt(rawSize, 10)
    if (Number.isSafeInteger(size) && size >= 0) sizes.set(oid, size)
  }
  return sizes
}

export function isMissingGitObjectError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /not a tree object|not a valid object|bad object|invalid object|missing blob|could not read|unable to read /iu.test(
    message,
  )
}

export function isEnoentOrEnotdir(error: unknown): boolean {
  return Boolean(
    error &&
    typeof error === 'object' &&
    'code' in error &&
    (error.code === 'ENOENT' || error.code === 'ENOTDIR'),
  )
}

export function gitModeToPosix(gitMode: string): number {
  return gitMode === '100755' ? 0o755 : gitMode === '100644' ? 0o644 : 0
}

export function isBinaryContent(bytes: Buffer): boolean {
  if (bytes.includes(0)) return true
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    return false
  } catch {
    return true
  }
}

export interface BlobDigest {
  sha256: string
  isBinary: boolean
  bytes: number
}

const MAX_DIGEST_ENTRIES = 8192
const MAX_DIGEST_BYTES = 2 * 1024 * 1024
const DIGEST_TTL_MS = 30 * 60_000
const BATCH_BLOB_BYTES = 3.5 * 1024 * 1024
const blobDigestCache = new Map<string, BlobDigest & { expiresAt: number; cost: number }>()
let digestCacheBytes = 0

export function clearBlobDigestCache(): void {
  blobDigestCache.clear()
  digestCacheBytes = 0
}

function forgetDigest(key: string): void {
  const cached = blobDigestCache.get(key)
  if (!cached) return
  digestCacheBytes -= cached.cost
  blobDigestCache.delete(key)
}

function rememberDigest(oid: string, digest: BlobDigest): void {
  const key = `${oid.length}:${oid}`
  forgetDigest(key)
  const cost = 144 + key.length + digest.sha256.length
  while (blobDigestCache.size >= MAX_DIGEST_ENTRIES || digestCacheBytes + cost > MAX_DIGEST_BYTES) {
    forgetDigest(blobDigestCache.keys().next().value!)
  }
  blobDigestCache.set(key, { ...digest, cost, expiresAt: performance.now() + DIGEST_TTL_MS })
  digestCacheBytes += cost
}

function describeBlob(bytes: Buffer): BlobDigest {
  return {
    sha256: createHash('sha256').update(bytes).digest('hex'),
    isBinary: isBinaryContent(bytes),
    bytes: bytes.length,
  }
}

export async function readBlobDigests(
  cwd: string,
  objectSizes: ReadonlyMap<string, number>,
  signal: AbortSignal,
  deps: {
    readLargeBlob: (oid: string) => Promise<Buffer>
    createMissingObjectError: () => Error
  },
  objectEnv?: Record<string, string>,
): Promise<Map<string, BlobDigest>> {
  const digests = new Map<string, BlobDigest>()
  const batches: string[][] = []
  let batch: string[] = []
  let batchBytes = 0
  const now = performance.now()
  for (const [oid, size] of objectSizes) {
    if (size > WORKSPACE_FILE_BYTES) continue
    const key = `${oid.length}:${oid}`
    const hit = blobDigestCache.get(key)
    if (hit && hit.expiresAt > now && hit.bytes === size) {
      blobDigestCache.delete(key)
      blobDigestCache.set(key, hit)
      digests.set(oid, hit)
      continue
    }
    if (hit) forgetDigest(key)
    if (size > BATCH_BLOB_BYTES) {
      batches.push([oid])
      continue
    }
    // 96 bytes covers even the SHA-256 header, decimal length and both line feeds.
    if (batchBytes + size + 96 > METADATA_OUTPUT_BYTES) {
      batches.push(batch)
      batch = []
      batchBytes = 0
    }
    batch.push(oid)
    batchBytes += size + 96
  }
  if (batch.length) batches.push(batch)

  await runBoundedPool(batches, 2, signal, async (oids) => {
    const first = oids[0]!
    if (objectSizes.get(first)! > BATCH_BLOB_BYTES) {
      const bytes = await deps.readLargeBlob(first)
      if (bytes.length !== objectSizes.get(first)) throw new Error('Unexpected Git blob size.')
      digests.set(first, describeBlob(bytes))
    } else {
      const { stdout } = await workspaceGitBuffer(['cat-file', '--batch'], cwd, signal, {
        ...(objectEnv ? { env: objectEnv } : {}),
        stdin: `${oids.join('\n')}\n`,
        maxOutputBytes: METADATA_OUTPUT_BYTES,
        priority: 'background',
      })
      let offset = 0
      for (const oid of oids) {
        const size = objectSizes.get(oid)!
        const header = Buffer.from(`${oid} blob ${size}\n`, 'ascii')
        const start = offset + header.length
        const end = start + size
        if (!stdout.subarray(offset, start).equals(header) || stdout[end] !== 0x0a) {
          if (
            stdout.subarray(offset, offset + oid.length + 9).equals(Buffer.from(`${oid} missing\n`))
          ) {
            throw deps.createMissingObjectError()
          }
          throw new Error('Invalid Git cat-file batch record.')
        }
        digests.set(oid, describeBlob(stdout.subarray(start, end)))
        offset = end + 1
      }
      if (offset !== stdout.length) throw new Error('Unexpected Git cat-file batch trailer.')
    }
    // Publish only complete, validated batches. Never retain a slice of the payload.
    for (const oid of oids) rememberDigest(oid, digests.get(oid)!)
  })
  return digests
}
