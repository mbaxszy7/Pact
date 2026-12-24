import type { BigIntStats } from 'node:fs'

import { createHash } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve } from 'node:path'

import { isPathInsideRoot, WorkspaceGitCommandError, workspaceGitBuffer } from './workspace-git'

export const METADATA_OUTPUT_BYTES = 4 * 1024 * 1024
export const RAW_TREE_BASELINE_MAX_REPOS = 8
export const RAW_TREE_BASELINE_MAX_ENTRIES = 20_000
export const RAW_TREE_BASELINE_TTL_MS = 15 * 60_000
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
  readonly expiresAt: number
}

const rawTreeBaselineByRepo = new Map<string, RawTreeBaseline>()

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

export function setRawTreeBaseline(scopeRoot: string, baseline: RawTreeBaseline): void {
  if (baseline.regularByPath.size > RAW_TREE_BASELINE_MAX_ENTRIES) return
  const key = resolve(scopeRoot)
  if (rawTreeBaselineByRepo.has(key)) rawTreeBaselineByRepo.delete(key)
  else {
    while (rawTreeBaselineByRepo.size >= RAW_TREE_BASELINE_MAX_REPOS) {
      const oldestKey = rawTreeBaselineByRepo.keys().next().value
      if (oldestKey === undefined) break
      rawTreeBaselineByRepo.delete(oldestKey)
    }
  }
  rawTreeBaselineByRepo.set(key, baseline)
}

export function clearRawTreeBaseline(cwd?: string): void {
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

export async function resolveVerifiedRawTreeBaseline(input: {
  scopeRoot: string
  topLevel: string
  headCommitOid: string | null
  headSubtreeOid: string | null
  protectedDbKey: string
  gitObjectsDir?: string
  signal: AbortSignal
}): Promise<RawTreeBaseline | null> {
  const candidate = getRawTreeBaseline(input.scopeRoot, performance.now())
  if (
    !candidate ||
    candidate.headCommitOid !== input.headCommitOid ||
    candidate.headSubtreeOid !== input.headSubtreeOid ||
    candidate.protectedDbKey !== input.protectedDbKey
  ) {
    return null
  }
  const present = await verifyGitTreeObjectExists(
    input.topLevel,
    candidate.treeOid,
    input.gitObjectsDir ? { GIT_OBJECT_DIRECTORY: input.gitObjectsDir } : {},
    input.signal,
  )
  if (present) return candidate
  clearRawTreeBaseline(input.scopeRoot)
  return null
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

export function diffWorktreeAgainstRawBaseline(input: {
  baseline: RawTreeBaseline
  regularEntries: ReadonlyArray<{
    readonly path: string
    readonly mode: '100644' | '100755'
    readonly bytes: number
    readonly dev: bigint
    readonly ino: bigint
    readonly mtimeNs: bigint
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
    const sig = `${entry.dev}:${entry.ino}:${entry.bytes}:${entry.mtimeNs}`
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
        sig: `${entry.dev}:${entry.ino}:${entry.bytes}:${entry.mtimeNs}`,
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
  return {
    treeOid: input.treeOid,
    headCommitOid: input.headCommitOid,
    headSubtreeOid: input.headSubtreeOid,
    protectedDbKey: input.protectedDbKey,
    regularByPath,
    symlinksByPath,
    gitlinksByPath: new Map(input.liveGitlinksByPath),
    headGitlinksByPath: new Map(input.headGitlinksByPath),
    headExecutableOidsByPath: new Map(input.headExecutableOidsByPath),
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
      pre.mtimeNs !== entry.mtimeNs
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
      post.mtimeNs !== entry.mtimeNs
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
