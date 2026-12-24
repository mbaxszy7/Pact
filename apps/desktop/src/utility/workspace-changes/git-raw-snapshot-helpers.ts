import type { BigIntStats } from 'node:fs'

import { createHash } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve } from 'node:path'

import { isPathInsideRoot, WorkspaceGitCommandError, workspaceGitBuffer } from './workspace-git'

export const METADATA_OUTPUT_BYTES = 4 * 1024 * 1024
const STREAM_HASH_CHUNK_BYTES = 64 * 1024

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
