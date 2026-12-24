import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readlink, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'

import {
  WORKSPACE_CHANGE_FILES,
  WORKSPACE_FILE_BYTES,
  WORKSPACE_PREVIEW_BYTES,
  WORKSPACE_ROUND_BYTES,
  checkpointRefNameSchema,
  gitOidSchema,
  validateRemoteWorkspaceRelativePath,
  workspaceChangeFilePreviewSchema,
  workspaceFileChangeSchema,
  type WorkspaceChangeFilePreview,
  type WorkspaceFileChange,
} from '@pact/contracts'
import { compareUtf8Path, type PersistedWorkspaceFileChange } from '@pact/persistence'

import {
  clearRawTreeBaseline,
  collectFinalGitlinksForBaseline,
  collectOccupiedAncestorAndExactPaths,
  computeStreamingRawFileBlobOid,
  diffWorktreeAgainstRawBaseline,
  emptyProtectedLiveDbScope,
  extractHeadTreeSpecialMaps,
  hasTrackedProtectedDbInHead,
  inspectBaselineDiskDirs,
  isProtectedLiveDbPath,
  METADATA_OUTPUT_BYTES,
  parseLsTreeEntriesZ,
  parseNullDelimitedStrings,
  persistRawTreeBaseline,
  resolveVerifiedRawTreeBaseline,
  verifyScopeNotRedirected,
  type ProtectedLiveDbScope,
  type RawTreeBaseline,
} from './git-raw-snapshot-helpers'
import {
  isPathInsideRoot,
  readRepoDriverDisableArgs,
  WorkspaceGitCommandError,
  workspaceGitBuffer,
  type GitOperationPriority,
} from './workspace-git'

export {
  isProtectedLiveDbPath,
  resolveProtectedLiveDbPaths,
  type ProtectedLiveDbScope,
} from './git-raw-snapshot-helpers'

const STAT_CONCURRENCY = 16
const HASH_CONCURRENCY = 4
const MAX_CACHED_REPOS = 8
const MAX_RAW_BLOB_CACHE_ENTRIES = 20_000
const RAW_BLOB_CACHE_TTL_MS = 15 * 60_000
const ZERO_OID_PATTERN = /^0+$/u
const POSITIVE_INT_PATTERN = /^[1-9]\d*$/u

interface RawBlobCacheEntry {
  sig: string
  oid: string
  expiresAt: number
}

const rawBlobCacheByRepo = new Map<string, Map<string, RawBlobCacheEntry>>()

function getRepoRawBlobCache(cwd: string): Map<string, RawBlobCacheEntry> {
  const existing = rawBlobCacheByRepo.get(cwd)
  if (existing) {
    // Refresh repo LRU order.
    rawBlobCacheByRepo.delete(cwd)
    rawBlobCacheByRepo.set(cwd, existing)
    return existing
  }
  while (rawBlobCacheByRepo.size >= MAX_CACHED_REPOS) {
    const oldestKey = rawBlobCacheByRepo.keys().next().value
    if (oldestKey === undefined) break
    rawBlobCacheByRepo.delete(oldestKey)
  }
  const created = new Map<string, RawBlobCacheEntry>()
  rawBlobCacheByRepo.set(cwd, created)
  return created
}

function setRepoRawBlobCacheEntry(
  cache: Map<string, RawBlobCacheEntry>,
  relPath: string,
  entry: RawBlobCacheEntry,
): void {
  if (cache.has(relPath)) cache.delete(relPath)
  else if (cache.size >= MAX_RAW_BLOB_CACHE_ENTRIES) {
    const oldestPath = cache.keys().next().value
    if (oldestPath !== undefined) cache.delete(oldestPath)
  }
  cache.set(relPath, entry)
}

/** Clears bounded in-process stat→rawBlobOid and raw-tree baseline caches (all repos or entries overlapping `cwd`). */
export function clearRawBlobCache(cwd?: string): void {
  clearRawTreeBaseline(cwd)
  if (cwd === undefined) rawBlobCacheByRepo.clear()
  else {
    for (const cachedRoot of rawBlobCacheByRepo.keys()) {
      if (isPathInsideRoot(cachedRoot, cwd) || isPathInsideRoot(cwd, cachedRoot)) {
        rawBlobCacheByRepo.delete(cachedRoot)
      }
    }
  }
}
const DURABLE_GIT_WRITE_ARGS = [
  '-c',
  'core.fsync=objects,reference',
  '-c',
  'core.fsyncMethod=fsync',
  ...(process.platform === 'darwin' || process.platform === 'win32'
    ? ['-c', 'core.fsyncMethod=batch']
    : []),
] as const
const CHECKPOINT_AUTHOR_ENV = {
  GIT_AUTHOR_NAME: 'Pact Checkpoint',
  GIT_AUTHOR_EMAIL: 'checkpoint@pact.local',
  GIT_COMMITTER_NAME: 'Pact Checkpoint',
  GIT_COMMITTER_EMAIL: 'checkpoint@pact.local',
} as const

export function computeGitBlobOid(bytes: Buffer, oidLength = 40): string {
  const algo = oidLength === 64 ? 'sha256' : 'sha1'
  return createHash(algo).update(`blob ${bytes.length}\0`).update(bytes).digest('hex')
}

function isBinaryContent(bytes: Buffer): boolean {
  if (bytes.includes(0)) return true
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    return false
  } catch {
    return true
  }
}

export interface VerifiedGitRoot {
  /** Canonical directory of the user-selected Project or Session checkout (equals `topLevel` at repo root or a subdirectory inside it). */
  scopeRoot: string
  /** Canonical Git worktree top-level directory (`git rev-parse --show-toplevel`). */
  topLevel: string
  /** Normalized POSIX prefix from `topLevel` to `scopeRoot` with trailing `/` (e.g. `apps/web/`), or `''` at repo root. */
  repoPrefix: string
  gitDir: string
  gitCommonDir: string
  gitObjectsDir: string
  /** Physical device of `scopeRoot`. */
  rootDevice: string
  /** Physical inode of `scopeRoot`. */
  rootInode: string
}

export interface CapturedTreeSnapshot {
  treeOid: string
  headCommitOid: string | null
  /** Git tree OID of `scopeRoot` in `HEAD` (`null` if unborn or subdirectory absent in `HEAD`). */
  headSubtreeOid?: string | null
  skippedPaths: string[]
  skippedPathStats?: Record<string, string>
  incomplete: boolean
  objectEnv?: Record<string, string>
  cleanup: () => Promise<void>
}

export type SnapshotMetadata = Pick<
  CapturedTreeSnapshot,
  'treeOid' | 'headCommitOid' | 'skippedPaths' | 'incomplete'
>

export interface TreeDiffResult {
  files: PersistedWorkspaceFileChange[]
  truncated: boolean
}

export interface SessionCheckpointGitRef {
  refName: string
  sequence: number
  commitOid: string
}

export class GitObjectMissingError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'GitObjectMissingError'
  }
}

export class GitRoundBudgetError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'GitRoundBudgetError'
  }
}

export function checkpointRefNameFor(sessionId: string, sequence: number): string {
  return checkpointRefNameSchema.parse(`refs/pact/checkpoints/${sessionId}/${sequence}`)
}

function computeRepoPrefix(canonicalTopLevel: string, canonicalScopeRoot: string): string {
  if (!isPathInsideRoot(canonicalScopeRoot, canonicalTopLevel)) {
    throw new Error('Project directory resolved outside its Git worktree root.')
  }
  const rel = relative(canonicalTopLevel, canonicalScopeRoot)
  if (!rel) return ''
  const segments = rel.split(process.platform === 'win32' ? /[/\\]/u : '/')
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..' || segment.toLowerCase() === '.git') {
      throw new Error('Project directory is not a valid Git worktree subdirectory.')
    }
  }
  return `${segments.join('/')}/`
}

/**
 * Validates a Project-relative path for remote-restricted operations against BOTH the projected
 * Project-relative path AND the full repository-relative path (`repoPrefix + relPath`) so sensitive
 * ancestor directory segments inside `repoPrefix` are never dropped by subdirectory projection.
 */
export function validateRemoteScopedRelativePath(
  relPath: string,
  repoPrefix: string,
): { ok: true } | { ok: false; reason: string } {
  const localCheck = validateRemoteWorkspaceRelativePath(relPath)
  if (!localCheck.ok) return localCheck
  if (!repoPrefix) return { ok: true }
  return validateRemoteWorkspaceRelativePath(`${repoPrefix}${relPath}`)
}

/**
 * Verifies `cwd` is inside a Git worktree and captures `scopeRoot`'s `(dev, ino)` identity
 * alongside the enclosing `topLevel` and `repoPrefix`.
 * By default (`allowSubdirectory: false`), fails closed unless `cwd` is the Git worktree top-level;
 * callers that have been explicitly updated for Subtree-Scoped Git pass `{ allowSubdirectory: true }`.
 */
export async function verifyGitWorktreeRoot(
  cwd: string,
  signal: AbortSignal,
  options?: { allowSubdirectory?: boolean; requireCanonicalMatch?: boolean },
): Promise<VerifiedGitRoot> {
  if (options?.requireCanonicalMatch) {
    const canonicalBeforeGit = await realpath(cwd)
    if (canonicalBeforeGit !== cwd) {
      throw new Error('Project directory was redirected away from its persisted canonical path.')
    }
  }
  const result = await workspaceGitBuffer(
    [
      'rev-parse',
      '--is-inside-work-tree',
      '--show-toplevel',
      '--absolute-git-dir',
      '--git-common-dir',
    ],
    cwd,
    signal,
    { allowedExitCodes: [0, 128], maxOutputBytes: 64 * 1024 },
  )
  if (result.code !== 0) {
    throw new Error(result.stderr || 'This Project directory is not a Git repository.')
  }
  const lines = result.stdout
    .toString('utf8')
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean)
  if (lines.length !== 4 || lines[0] !== 'true') {
    throw new Error('This Project directory is not inside a Git working tree.')
  }
  const rawCommonDir = isAbsolute(lines[3]!) ? lines[3]! : resolve(cwd, lines[3]!)
  const [canonicalCwd, canonicalTopLevel, canonicalCommonDir] = await Promise.all([
    realpath(cwd),
    realpath(lines[1]!),
    realpath(rawCommonDir),
  ])
  const repoPrefix = computeRepoPrefix(canonicalTopLevel, canonicalCwd)
  if (!options?.allowSubdirectory && repoPrefix !== '') {
    throw new Error(
      'This Git operation requires opening the Git repository root directory rather than a subdirectory.',
    )
  }
  const rootStats = await stat(canonicalCwd, { bigint: true })
  if (!rootStats.isDirectory()) {
    throw new Error('Project root is not a directory.')
  }
  return {
    scopeRoot: canonicalCwd,
    topLevel: canonicalTopLevel,
    repoPrefix,
    gitDir: lines[2]!,
    gitCommonDir: canonicalCommonDir,
    gitObjectsDir: join(canonicalCommonDir, 'objects'),
    rootDevice: rootStats.dev.toString(),
    rootInode: rootStats.ino.toString(),
  }
}

async function revParseQuiet(
  cwd: string,
  spec: string,
  signal: AbortSignal,
  trustRoot?: string,
): Promise<string | null> {
  const res = await workspaceGitBuffer(['rev-parse', '--verify', '--quiet', spec], cwd, signal, {
    allowedExitCodes: [0, 1],
    maxOutputBytes: 4096,
    ...(trustRoot ? { trustRoot } : {}),
  })
  return res.code === 0 ? res.stdout.toString('utf8').trim() : null
}

/**
 * Resolves the Git tree OID corresponding to `repoPrefix` inside `headCommitOid`.
 * Returns `null` when `headCommitOid` is `null` or when a subdirectory does not yet exist as a tree
 * in `headCommitOid` (for example, a brand-new untracked subdirectory inside an existing repo).
 * Throws `GitObjectMissingError` if `headCommitOid` itself cannot be read from the object store.
 */
export async function resolveHeadSubtreeOid(
  topLevel: string,
  headCommitOid: string | null,
  repoPrefix: string,
  signal: AbortSignal,
): Promise<string | null> {
  if (headCommitOid === null) return null
  const validHead = gitOidSchema.parse(headCommitOid)
  if (!repoPrefix) {
    const raw = await revParseQuiet(topLevel, `${validHead}^{tree}`, signal)
    if (!raw) {
      throw new GitObjectMissingError('The Git tree object for HEAD is no longer available.')
    }
    return gitOidSchema.parse(raw)
  }
  const repoPrefixNoSlash = repoPrefix.endsWith('/') ? repoPrefix.slice(0, -1) : repoPrefix
  let res: Awaited<ReturnType<typeof workspaceGitBuffer>>
  try {
    res = await workspaceGitBuffer(
      ['--literal-pathspecs', 'ls-tree', '-d', '-z', validHead, '--', repoPrefixNoSlash],
      topLevel,
      signal,
      { maxOutputBytes: 64 * 1024 },
    )
  } catch (error) {
    if (isMissingGitObjectError(error)) {
      throw new GitObjectMissingError('The Git tree object for HEAD is no longer available.')
    }
    throw error
  }
  for (const token of parseNullDelimitedStrings(res.stdout)) {
    const tab = token.indexOf('\t')
    if (tab <= 0) continue
    const [mode, type, oid] = token.slice(0, tab).split(' ')
    const relPath = token.slice(tab + 1)
    if (mode === '040000' && type === 'tree' && oid && relPath === repoPrefixNoSlash) {
      return gitOidSchema.parse(oid)
    }
  }
  return null
}

/**
 * Captures the working tree rooted at `scopeRoot` (tracked + untracked, honoring `.gitignore`) into
 * a self-contained Git tree OID WITHOUT modifying `.git/index`, `HEAD`, branches, stash, or reflog,
 * WITHOUT invoking repo-local `filter.*`/`diff.*` external commands, and preserving exact raw bytes.
 * When `scopeRoot` is a subdirectory inside a larger repository (`repoPrefix !== ''`), all disk and
 * status queries stay scoped to `scopeRoot` while Git object/index operations run from `topLevel`.
 */
export async function captureTreeSnapshot(
  scopeRoot: string,
  storageRoot: string,
  signal: AbortSignal,
  options: {
    topLevel?: string
    repoPrefix?: string
    gitDir?: string
    gitCommonDir?: string
    gitObjectsDir?: string
    protectedLiveDbScope?: ProtectedLiveDbScope
    ephemeralPreview?: boolean
    maxRoundBytes?: number
  } = {},
): Promise<CapturedTreeSnapshot> {
  const topLevel = options.topLevel ?? scopeRoot
  const repoPrefix = options.repoPrefix ?? ''
  const protectedDb = options.protectedLiveDbScope ?? emptyProtectedLiveDbScope()
  const maxRoundBytes = options.maxRoundBytes ?? WORKSPACE_ROUND_BYTES
  const driverDisableArgs = await readRepoDriverDisableArgs(topLevel, signal)
  const hasProtectedDbInsideWorktree = [...protectedDb.paths].some((dbPath) =>
    isPathInsideRoot(dbPath, scopeRoot),
  )

  let headCommitOid: string | null = null
  let headSubtreeOid: string | null = null
  let headEntriesByPath: Map<string, { mode: string; type: string; oid: string }> | null = null
  let liveCandidatePaths: string[] = []
  let usedFullRawScan = false
  let validBaseline: RawTreeBaseline | null = null
  const protectedDbKey =
    protectedDb.dbDir && protectedDb.dbBaseName
      ? join(protectedDb.dbDir, protectedDb.dbBaseName)
      : ''
  const removePathsSet = new Set<string>()

  // Bounded 2-attempt loop handles concurrent HEAD movement on the clean fast-path safely.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    removePathsSet.clear()
    headEntriesByPath = null
    validBaseline = null
    // oxlint-disable-next-line no-await-in-loop -- Bounded 2-attempt HEAD-consistency retry.
    const rawHead = await revParseQuiet(topLevel, 'HEAD^{commit}', signal)
    headCommitOid = rawHead ? gitOidSchema.parse(rawHead) : null
    headSubtreeOid =
      headCommitOid !== null
        ? // oxlint-disable-next-line no-await-in-loop -- Resolve HEAD subtree corresponding to scopeRoot.
          await resolveHeadSubtreeOid(topLevel, headCommitOid, repoPrefix, signal)
        : null

    // Only force full raw scan for protected live DB paths when HEAD actually tracks one of them;
    // untracked/gitignored DB files inside the worktree are filtered on the status fast-path.
    const hasTrackedProtectedDb =
      hasProtectedDbInsideWorktree && headSubtreeOid !== null
        ? // oxlint-disable-next-line no-await-in-loop -- Bounded per-attempt HEAD check for tracked DB files.
          await hasTrackedProtectedDbInHead(
            topLevel,
            scopeRoot,
            headSubtreeOid,
            protectedDb,
            signal,
          )
        : false

    // On Windows (where global core.autocrlf=true is default), always use raw-byte snapshots
    // backed by the bounded stat→rawBlobOid cache so HEAD LF vs worktree CRLF never drift.
    let requiresFullRawScan =
      hasTrackedProtectedDb || process.platform === 'win32' || headSubtreeOid === null
    if (headSubtreeOid !== null && !requiresFullRawScan) {
      const infoAttrDirs = [
        ...(options.gitDir ? [options.gitDir] : []),
        ...(options.gitCommonDir && options.gitCommonDir !== options.gitDir
          ? [options.gitCommonDir]
          : []),
      ]
      for (const dir of infoAttrDirs) {
        // oxlint-disable-next-line no-await-in-loop -- At most 2 paths (gitDir + gitCommonDir).
        const infoAttr = await stat(join(dir, 'info', 'attributes')).catch(() => null)
        if (infoAttr && infoAttr.size > 0) {
          requiresFullRawScan = true
          break
        }
      }
    }
    const ancestorAttrRepoPaths: string[] = []
    if (headSubtreeOid !== null && !requiresFullRawScan && repoPrefix !== '') {
      // Ancestor `.gitattributes` files above `scopeRoot` (on disk OR still in the index after disk
      // deletion per gitattributes(5)) also apply to files in `scopeRoot`.
      let ancestorDir = topLevel
      let ancestorRel = ''
      const prefixSegments = repoPrefix.slice(0, -1).split('/')
      for (const segment of prefixSegments) {
        ancestorAttrRepoPaths.push(ancestorRel ? `${ancestorRel}/.gitattributes` : '.gitattributes')
        // oxlint-disable-next-line no-await-in-loop -- Bounded by repoPrefix directory depth.
        const ancestorAttr = await stat(join(ancestorDir, '.gitattributes')).catch(() => null)
        if (ancestorAttr && ancestorAttr.size > 0) {
          requiresFullRawScan = true
          break
        }
        ancestorDir = join(ancestorDir, segment)
        ancestorRel = ancestorRel ? `${ancestorRel}/${segment}` : segment
      }
    }
    if (headSubtreeOid !== null && !requiresFullRawScan) {
      const [attrCheck, ancestorIndexAttrCheck, lsFlagsCheck, effectiveAutocrlf] =
        // oxlint-disable-next-line no-await-in-loop -- Bounded per-attempt raw-mode preflight.
        await Promise.all([
          workspaceGitBuffer(
            [
              ...driverDisableArgs,
              'ls-files',
              '--cached',
              '--others',
              '--exclude-standard',
              '-z',
              '--',
              '.gitattributes',
              '**/.gitattributes',
            ],
            scopeRoot,
            signal,
            { maxOutputBytes: 64 * 1024, trustRoot: topLevel },
          ),
          ancestorAttrRepoPaths.length > 0
            ? workspaceGitBuffer(
                [
                  '--literal-pathspecs',
                  ...driverDisableArgs,
                  'ls-files',
                  '--cached',
                  '-z',
                  '--',
                  ...ancestorAttrRepoPaths,
                ],
                topLevel,
                signal,
                { maxOutputBytes: 64 * 1024 },
              )
            : Promise.resolve({ code: 0, stdout: Buffer.alloc(0), stderr: '' }),
          workspaceGitBuffer([...driverDisableArgs, 'ls-files', '-v', '-z'], scopeRoot, signal, {
            maxOutputBytes: METADATA_OUTPUT_BYTES,
            trustRoot: topLevel,
          }),
          workspaceGitBuffer(
            ['config', '--includes', '--show-scope', '-z', '--get-all', 'core.autocrlf'],
            topLevel,
            signal,
            {
              allowedExitCodes: [0, 1],
              maxOutputBytes: 16 * 1024,
            },
          ),
        ])
      const autocrlfVal =
        effectiveAutocrlf.code === 0 ? readEffectiveScopedConfigValue(effectiveAutocrlf.stdout) : ''
      if (
        attrCheck.stdout.length > 0 ||
        ancestorIndexAttrCheck.stdout.length > 0 ||
        hasHiddenIndexFlags(lsFlagsCheck.stdout) ||
        autocrlfVal === 'true' ||
        autocrlfVal === 'input'
      ) {
        requiresFullRawScan = true
      }
    }
    usedFullRawScan = headSubtreeOid === null || requiresFullRawScan

    if (headSubtreeOid !== null && !requiresFullRawScan) {
      // oxlint-disable-next-line no-await-in-loop
      const status = await workspaceGitBuffer(
        [
          ...(process.platform !== 'win32' ? ['-c', 'core.fileMode=true'] : []),
          ...driverDisableArgs,
          'status',
          '--porcelain=v1',
          '-z',
          '--untracked-files=all',
          '--no-renames',
          '--',
          '.',
        ],
        scopeRoot,
        signal,
        { maxOutputBytes: METADATA_OUTPUT_BYTES, trustRoot: topLevel },
      )
      // oxlint-disable-next-line no-await-in-loop
      if ((await revParseQuiet(topLevel, 'HEAD^{commit}', signal)) !== headCommitOid) {
        if (attempt === 0) continue
        throw new Error('Git HEAD moved concurrently while capturing a workspace snapshot.')
      }
      if (status.stdout.length === 0) {
        return {
          treeOid: headSubtreeOid,
          headCommitOid,
          headSubtreeOid,
          skippedPaths: [],
          skippedPathStats: {},
          incomplete: false,
          cleanup: async () => undefined,
        }
      }
      const parsed = parseStatusZEntries(status.stdout, repoPrefix)
      for (const removed of parsed.removedOnly) removePathsSet.add(removed)
      const filteredLivePaths = hasProtectedDbInsideWorktree
        ? [...parsed.livePaths].filter(
            (relPath) => !isProtectedLiveDbPath(join(scopeRoot, relPath), protectedDb),
          )
        : [...parsed.livePaths]
      if (removePathsSet.size === 0 && filteredLivePaths.length === 0) {
        return {
          treeOid: headSubtreeOid,
          headCommitOid,
          headSubtreeOid,
          skippedPaths: [],
          skippedPathStats: {},
          incomplete: false,
          cleanup: async () => undefined,
        }
      }
      liveCandidatePaths = filteredLivePaths
      break
    }

    // oxlint-disable-next-line no-await-in-loop
    const listed = await workspaceGitBuffer(
      [...driverDisableArgs, 'ls-files', '--cached', '--others', '--exclude-standard', '-z'],
      scopeRoot,
      signal,
      { maxOutputBytes: METADATA_OUTPUT_BYTES, trustRoot: topLevel },
    )
    // oxlint-disable-next-line no-await-in-loop
    if ((await revParseQuiet(topLevel, 'HEAD^{commit}', signal)) !== headCommitOid) {
      if (attempt === 0) continue
      throw new Error('Git HEAD moved concurrently while capturing a workspace snapshot.')
    }
    const liveSet = new Set(parseNullDelimitedStrings(listed.stdout))
    // oxlint-disable-next-line no-await-in-loop -- Single cat-file -t check avoids full ls-tree + temp-index rebuild.
    validBaseline = await resolveVerifiedRawTreeBaseline({
      scopeRoot,
      topLevel,
      headCommitOid,
      headSubtreeOid,
      protectedDbKey,
      ...(options.gitObjectsDir ? { gitObjectsDir: options.gitObjectsDir } : {}),
      signal,
    })
    if (validBaseline === null && headSubtreeOid !== null) {
      try {
        // Read full HEAD tree entries (mode, type, oid, path) so clean raw scans can verify
        // byte-for-byte identity against HEAD with zero temp-index / `hash-object -w` / fsync writes.
        // oxlint-disable-next-line no-await-in-loop
        const headTree = await workspaceGitBuffer(
          ['ls-tree', '-r', '-z', headSubtreeOid],
          topLevel,
          signal,
          { maxOutputBytes: METADATA_OUTPUT_BYTES },
        )
        const parsedHead = parseLsTreeEntriesZ(headTree.stdout)
        headEntriesByPath = parsedHead
        for (const headPath of parsedHead.keys()) {
          if (!liveSet.has(headPath)) removePathsSet.add(headPath)
        }
      } catch (error) {
        if (
          !(error instanceof WorkspaceGitCommandError && error.kind === 'output_budget_exceeded')
        ) {
          throw error
        }
        // Giant repositories (>40k files) fall back gracefully to name-only listing + hash-object.
        headEntriesByPath = null
        // oxlint-disable-next-line no-await-in-loop
        const headFiles = await workspaceGitBuffer(
          ['ls-tree', '-r', '--name-only', '-z', headSubtreeOid],
          topLevel,
          signal,
          { maxOutputBytes: METADATA_OUTPUT_BYTES },
        )
        for (const headPath of parseNullDelimitedStrings(headFiles.stdout)) {
          if (!liveSet.has(headPath)) removePathsSet.add(headPath)
        }
      }
    }
    liveCandidatePaths = [...liveSet]
    break
  }

  // Inspect all live candidate paths with bounded concurrency (16) and cached ancestor symlink checks.
  const skippedPaths: string[] = []
  const skippedPathStats: Record<string, string> = {}
  const regularEntries: Array<{
    path: string
    mode: '100644' | '100755'
    bytes: number
    dev: bigint
    ino: bigint
    mtimeNs: bigint
  }> = []
  const symlinkEntries: Array<{ path: string; target: string }> = []
  const gitlinkEntries: Array<{ path: string; commitOid: string }> = []
  const diskDirsToCheckInHead: string[] = []
  const ancestorCache = new Map<string, boolean>()
  let cumulativeBytes = 0
  let driftedDuringHash = false

  await runBoundedPool(liveCandidatePaths, STAT_CONCURRENCY, signal, async (relPath) => {
    const absPath = join(scopeRoot, relPath)
    if (isProtectedLiveDbPath(absPath, protectedDb)) {
      removePathsSet.add(relPath)
      return
    }
    if (await hasSymlinkAncestor(scopeRoot, relPath, ancestorCache)) {
      // Tracked directory was swapped to a symlink: never follow it into external files.
      removePathsSet.add(relPath)
      return
    }
    try {
      const info = await lstat(absPath, { bigint: true })
      if (isProtectedLiveDbPath(absPath, protectedDb, info)) {
        removePathsSet.add(relPath)
        return
      }
      if (info.isSymbolicLink()) {
        const target = await readlink(absPath)
        symlinkEntries.push({ path: relPath, target })
        return
      }
      if (info.isDirectory()) {
        if (headSubtreeOid !== null || validBaseline !== null) diskDirsToCheckInHead.push(relPath)
        return
      }
      if (!info.isFile()) {
        removePathsSet.add(relPath)
        return
      }
      if (info.size > BigInt(WORKSPACE_FILE_BYTES)) {
        skippedPaths.push(relPath)
        skippedPathStats[relPath] = `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}`
        removePathsSet.add(relPath)
        return
      }
      const sizeBytes = Number(info.size)
      // On the incremental git-status fast path, candidate paths are only dirty/untracked files;
      // on full raw scans (`.gitattributes` / `core.autocrlf`), do NOT sum the entire repo's
      // baseline size into the per-round 1 GiB delta budget (`diffTrees` enforces per-round delta).
      if (!usedFullRawScan) {
        cumulativeBytes += sizeBytes
        if (cumulativeBytes > maxRoundBytes) {
          throw new GitRoundBudgetError(
            'This round exceeds the 1 GiB Pact workspace snapshot budget.',
          )
        }
      }
      const mode: '100644' | '100755' =
        process.platform !== 'win32' && (Number(info.mode) & 0o111) !== 0 ? '100755' : '100644'
      regularEntries.push({
        path: relPath,
        mode,
        bytes: sizeBytes,
        dev: info.dev,
        ino: info.ino,
        mtimeNs: info.mtimeNs,
      })
    } catch (error) {
      if (error instanceof GitRoundBudgetError) throw error
      if (isEnoentOrEnotdir(error)) {
        removePathsSet.add(relPath)
        return
      }
      throw error
    }
  })
  signal.throwIfAborted()

  // Handle HEAD-committed file → disk directory swaps AND submodule (160000) commit changes.
  let liveGitlinkDirs = new Set<string>()
  let liveGitlinkOidsByPath = new Map<string, string>()
  if (diskDirsToCheckInHead.length > 0) {
    const occupiedPaths = collectOccupiedAncestorAndExactPaths(regularEntries, symlinkEntries)
    if (validBaseline !== null) {
      const inspected = await inspectBaselineDiskDirs({
        baseline: validBaseline,
        diskDirs: diskDirsToCheckInHead,
        occupiedPaths,
        scopeRoot,
        topLevel,
        signal,
        resolveSubmoduleHead: async (dirPath) => {
          const sub = await revParseQuiet(dirPath, 'HEAD^{commit}', signal, topLevel).catch(
            () => null,
          )
          return sub ? gitOidSchema.parse(sub) : null
        },
      })
      for (const removed of inspected.removedPaths) removePathsSet.add(removed)
      liveGitlinkDirs = inspected.liveGitlinkDirs
      liveGitlinkOidsByPath = inspected.liveGitlinkOidsByPath
      for (const entry of inspected.changedGitlinks) gitlinkEntries.push(entry)
    } else if (headSubtreeOid !== null) {
      if (headEntriesByPath !== null) {
        for (const path of diskDirsToCheckInHead) {
          const headEntry = headEntriesByPath.get(path)
          if (!headEntry) continue
          if (headEntry.type === 'blob') {
            removePathsSet.add(path)
          } else if (headEntry.mode === '160000' && headEntry.type === 'commit') {
            if (occupiedPaths.has(path)) {
              removePathsSet.add(path)
              continue
            }
            // oxlint-disable-next-line no-await-in-loop -- Submodule gitlink changes are rare.
            const subHead = await revParseQuiet(
              join(scopeRoot, path),
              'HEAD^{commit}',
              signal,
              topLevel,
            ).catch(() => null)
            if (subHead && subHead !== headEntry.oid) {
              gitlinkEntries.push({ path, commitOid: gitOidSchema.parse(subHead) })
            }
          }
        }
      } else {
        const CHUNK = 128
        for (let offset = 0; offset < diskDirsToCheckInHead.length; offset += CHUNK) {
          const chunk = diskDirsToCheckInHead.slice(offset, offset + CHUNK)
          // oxlint-disable-next-line no-await-in-loop -- Bounded chunks checking rare D/F swaps & gitlinks.
          const res = await workspaceGitBuffer(
            ['--literal-pathspecs', 'ls-tree', '-z', headSubtreeOid, '--', ...chunk],
            topLevel,
            signal,
            { maxOutputBytes: METADATA_OUTPUT_BYTES },
          )
          for (const token of parseNullDelimitedStrings(res.stdout)) {
            const tab = token.indexOf('\t')
            if (tab <= 0) continue
            const meta = token.slice(0, tab).split(' ')
            const path = token.slice(tab + 1)
            if (!path) continue
            if (meta[1] === 'blob') {
              removePathsSet.add(path)
            } else if (meta[0] === '160000' && meta[1] === 'commit') {
              if (occupiedPaths.has(path)) {
                removePathsSet.add(path)
                continue
              }
              // oxlint-disable-next-line no-await-in-loop -- Submodule gitlink changes are rare.
              const subHead = await revParseQuiet(
                join(scopeRoot, path),
                'HEAD^{commit}',
                signal,
                topLevel,
              ).catch(() => null)
              if (subHead && subHead !== meta[2]) {
                gitlinkEntries.push({ path, commitOid: gitOidSchema.parse(subHead) })
              }
            }
          }
        }
      }
    }
  }

  // When full raw scan has either a verified prior raw-tree baseline or the HEAD tree map,
  // compare raw disk state in-process without rewriting Git objects or temp indexes for unchanged files.
  const { headGitlinksByPath, headExecutableOidsByPath } =
    validBaseline !== null
      ? {
          headGitlinksByPath: validBaseline.headGitlinksByPath,
          headExecutableOidsByPath: validBaseline.headExecutableOidsByPath,
        }
      : extractHeadTreeSpecialMaps(headEntriesByPath)
  const resolveTreeMode = (
    path: string,
    diskMode: '100644' | '100755',
    oid: string,
  ): '100644' | '100755' =>
    process.platform === 'win32' && headExecutableOidsByPath.get(path) === oid ? '100755' : diskMode

  let seedTreeOid: string | null = headSubtreeOid
  let effectiveRemovePathsSet: Set<string> = removePathsSet
  let headDiffRegularWriteIndices: number[] | null = null
  let headDiffPreResolvedRecords: string[] | null = null
  let headDiffDirtySymlinks: Array<{ path: string; target: string }> | null = null
  const resolvedRegularByIndex = new Map<number, { oid: string; treeMode: '100644' | '100755' }>()

  if (validBaseline !== null) {
    const baselineDiff = diffWorktreeAgainstRawBaseline({
      baseline: validBaseline,
      regularEntries,
      symlinkEntries,
      liveGitlinkDirs,
      removePathsSet,
    })
    if (
      !driftedDuringHash &&
      skippedPaths.length === 0 &&
      baselineDiff.baselineRemovePathsSet.size === 0 &&
      baselineDiff.dirtyRegularIndices.length === 0 &&
      baselineDiff.dirtySymlinks.length === 0 &&
      gitlinkEntries.length === 0
    ) {
      return {
        treeOid: validBaseline.treeOid,
        headCommitOid,
        headSubtreeOid,
        skippedPaths: [],
        skippedPathStats: {},
        incomplete: false,
        cleanup: async () => undefined,
      }
    }
    seedTreeOid = validBaseline.treeOid
    effectiveRemovePathsSet = baselineDiff.baselineRemovePathsSet
    headDiffRegularWriteIndices = baselineDiff.dirtyRegularIndices
    headDiffPreResolvedRecords = []
    headDiffDirtySymlinks = baselineDiff.dirtySymlinks
  } else if (headSubtreeOid !== null && headEntriesByPath !== null) {
    const oidLength = headSubtreeOid.length === 64 ? 64 : 40
    const hashAlgo = oidLength === 64 ? 'sha256' : 'sha1'
    const repoCache = getRepoRawBlobCache(scopeRoot)
    const nowMs = performance.now()
    const preResolvedRecords: string[] = []
    const dirtyWriteIndices: number[] = []
    const oidsToVerify: Array<{ idx: number; path: string; oid: string; isModeOnly: boolean }> = []
    const streamMissIndices: number[] = []
    let unchangedRegularCount = 0

    for (let i = 0; i < regularEntries.length; i += 1) {
      const entry = regularEntries[i]!
      const headEntry = headEntriesByPath.get(entry.path)
      const sig = `${entry.dev}:${entry.ino}:${entry.bytes}:${entry.mtimeNs}`
      const cached = repoCache.get(entry.path)
      if (cached && cached.sig === sig && cached.expiresAt > nowMs) {
        if (headEntry?.type === 'blob' && cached.oid === headEntry.oid) {
          const modeMatches =
            process.platform === 'win32'
              ? headEntry.mode === '100644' || headEntry.mode === '100755'
              : entry.mode === headEntry.mode
          if (modeMatches) {
            unchangedRegularCount += 1
            resolvedRegularByIndex.set(i, {
              oid: cached.oid,
              treeMode: headEntry.mode === '100755' ? '100755' : '100644',
            })
          } else {
            oidsToVerify.push({ idx: i, path: entry.path, oid: cached.oid, isModeOnly: true })
          }
        } else {
          oidsToVerify.push({ idx: i, path: entry.path, oid: cached.oid, isModeOnly: false })
        }
      } else {
        if (cached) repoCache.delete(entry.path)
        if (headEntry?.type !== 'blob') {
          dirtyWriteIndices.push(i)
        } else {
          streamMissIndices.push(i)
        }
      }
    }

    const streamHashSlice = async (indices: number[]): Promise<number> => {
      const scopeBeforeHash = repoPrefix !== '' ? await lstat(scopeRoot, { bigint: true }) : null
      const streamedOids: Array<string | null> = Array.from({ length: indices.length })
      await runBoundedPool(
        indices.map((origIdx, pos) => ({
          origIdx,
          pos,
          entry: regularEntries[origIdx]!,
        })),
        STAT_CONCURRENCY,
        signal,
        async ({ pos, entry }) => {
          streamedOids[pos] = await computeStreamingRawFileBlobOid(
            join(scopeRoot, entry.path),
            entry,
            protectedDb,
            hashAlgo,
            signal,
          )
        },
      )
      const scopeRedirectedDuringHash = await verifyScopeNotRedirected(scopeRoot, scopeBeforeHash)
      let mismatchCount = 0
      for (let pos = 0; pos < indices.length; pos += 1) {
        const origIdx = indices[pos]!
        const entry = regularEntries[origIdx]!
        const rawOid = scopeRedirectedDuringHash ? null : streamedOids[pos]!
        if (!rawOid) {
          driftedDuringHash = true
          skippedPaths.push(entry.path)
          continue
        }
        const headEntry = headEntriesByPath.get(entry.path)
        if (headEntry?.type === 'blob' && rawOid === headEntry.oid) {
          if (!options.ephemeralPreview) {
            setRepoRawBlobCacheEntry(repoCache, entry.path, {
              sig: `${entry.dev}:${entry.ino}:${entry.bytes}:${entry.mtimeNs}`,
              oid: rawOid,
              expiresAt: performance.now() + RAW_BLOB_CACHE_TTL_MS,
            })
          }
          const modeMatches =
            process.platform === 'win32'
              ? headEntry.mode === '100644' || headEntry.mode === '100755'
              : entry.mode === headEntry.mode
          if (modeMatches) {
            unchangedRegularCount += 1
            resolvedRegularByIndex.set(origIdx, {
              oid: rawOid,
              treeMode: headEntry.mode === '100755' ? '100755' : '100644',
            })
          } else {
            oidsToVerify.push({ idx: origIdx, path: entry.path, oid: rawOid, isModeOnly: true })
          }
        } else {
          mismatchCount += 1
          // Dirty/new file: never cache an unpersisted OID; hash-object -w will persist and cache it.
          dirtyWriteIndices.push(origIdx)
        }
      }
      return mismatchCount
    }

    if (streamMissIndices.length > 32) {
      // Probe a small slice first: if raw disk bytes diverge systematically from HEAD (e.g.
      // Windows core.autocrlf=true CRLF worktree vs LF HEAD), bail out of JS pre-hashing so
      // `hash-object -w --no-filters` hashes the worktree once instead of twice.
      const PROBE_SIZE = 16
      const probeMismatches = await streamHashSlice(streamMissIndices.slice(0, PROBE_SIZE))
      if (probeMismatches >= 8) {
        for (let k = PROBE_SIZE; k < streamMissIndices.length; k += 1) {
          dirtyWriteIndices.push(streamMissIndices[k]!)
        }
      } else {
        await streamHashSlice(streamMissIndices.slice(PROBE_SIZE))
      }
    } else if (streamMissIndices.length > 0) {
      await streamHashSlice(streamMissIndices)
    }

    if (oidsToVerify.length > 0) {
      const presentOids = await verifyLiveBlobOids(
        topLevel,
        oidsToVerify.map((item) => item.oid),
        options.gitObjectsDir ? { GIT_OBJECT_DIRECTORY: options.gitObjectsDir } : {},
        signal,
      )
      for (const item of oidsToVerify) {
        const entry = regularEntries[item.idx]!
        if (presentOids.has(item.oid)) {
          const treeMode = resolveTreeMode(entry.path, entry.mode, item.oid)
          resolvedRegularByIndex.set(item.idx, { oid: item.oid, treeMode })
          preResolvedRecords.push(`${treeMode} ${item.oid}\t${entry.path}`)
        } else {
          repoCache.delete(item.path)
          dirtyWriteIndices.push(item.idx)
        }
      }
    }

    const dirtySymlinks: Array<{ path: string; target: string }> = []
    let unchangedSymlinkCount = 0
    for (const entry of symlinkEntries) {
      const headEntry = headEntriesByPath.get(entry.path)
      const targetOid = computeGitBlobOid(Buffer.from(entry.target, 'utf8'), oidLength)
      if (
        headEntry?.mode === '120000' &&
        headEntry.type === 'blob' &&
        headEntry.oid === targetOid
      ) {
        unchangedSymlinkCount += 1
      } else {
        dirtySymlinks.push(entry)
      }
    }

    const changedGitlinkPaths = new Set(gitlinkEntries.map((entry) => entry.path))
    let unchangedGitlinkCount = 0
    for (const [path, headEntry] of headEntriesByPath) {
      if (
        headEntry.mode === '160000' &&
        headEntry.type === 'commit' &&
        !removePathsSet.has(path) &&
        !changedGitlinkPaths.has(path)
      ) {
        unchangedGitlinkCount += 1
      }
    }

    if (
      !driftedDuringHash &&
      skippedPaths.length === 0 &&
      removePathsSet.size === 0 &&
      dirtyWriteIndices.length === 0 &&
      preResolvedRecords.length === 0 &&
      dirtySymlinks.length === 0 &&
      gitlinkEntries.length === 0 &&
      unchangedRegularCount + unchangedSymlinkCount + unchangedGitlinkCount ===
        headEntriesByPath.size
    ) {
      if (usedFullRawScan && !options.ephemeralPreview) {
        persistRawTreeBaseline({
          scopeRoot,
          treeOid: headSubtreeOid,
          headCommitOid,
          headSubtreeOid,
          protectedDbKey,
          previousBaseline: null,
          regularEntries,
          resolvedRegularByIndex,
          symlinkEntries,
          liveGitlinksByPath: headGitlinksByPath,
          headGitlinksByPath,
          headExecutableOidsByPath,
          ttlMs: RAW_BLOB_CACHE_TTL_MS,
        })
      }
      return {
        treeOid: headSubtreeOid,
        headCommitOid,
        headSubtreeOid,
        skippedPaths: [],
        skippedPathStats: {},
        incomplete: false,
        cleanup: async () => undefined,
      }
    }

    headDiffRegularWriteIndices = dirtyWriteIndices
    headDiffPreResolvedRecords = preResolvedRecords
    headDiffDirtySymlinks = dirtySymlinks
  }

  const indexDir = join(storageRoot, 'git-index')
  await mkdir(indexDir, { recursive: true, mode: 0o700 })
  const tempIndexPath = join(indexDir, `${randomUUID()}.index`)

  let tempObjectsDir: string | undefined
  const objectEnv: Record<string, string> = {}
  if (options.ephemeralPreview && options.gitObjectsDir) {
    tempObjectsDir = join(storageRoot, 'git-objects', randomUUID())
    await mkdir(tempObjectsDir, { recursive: true, mode: 0o700 })
    objectEnv['GIT_OBJECT_DIRECTORY'] = tempObjectsDir
    objectEnv['GIT_ALTERNATE_OBJECT_DIRECTORIES'] = options.gitObjectsDir
  }

  const indexEnv: Record<string, string> = { ...objectEnv, GIT_INDEX_FILE: tempIndexPath }
  const cleanup = async (): Promise<void> => {
    if (tempObjectsDir) {
      await rm(tempObjectsDir, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  const splitIndexOffArgs = ['-c', 'core.splitIndex=false']
  try {
    if (seedTreeOid !== null) {
      await workspaceGitBuffer([...splitIndexOffArgs, 'read-tree', seedTreeOid], topLevel, signal, {
        env: indexEnv,
        maxOutputBytes: 64 * 1024,
      })
    }

    const removePaths = [...effectiveRemovePathsSet]
    if (removePaths.length > 0) {
      await workspaceGitBuffer(
        [...splitIndexOffArgs, 'update-index', '--force-remove', '-z', '--stdin'],
        topLevel,
        signal,
        {
          env: indexEnv,
          stdin: Buffer.from(`${removePaths.join('\0')}\0`, 'utf8'),
          maxOutputBytes: 64 * 1024,
        },
      )
    }

    // Hash regular files with `--no-filters` so exact raw disk bytes are captured without
    // executing repo-local clean/process filters or `.gitattributes` CRLF/encoding mutations.
    // Reuse verified in-process stat→rawBlobOid entries so full raw scans only hash changed files.
    const indexInfoRecords: string[] = headDiffPreResolvedRecords
      ? [...headDiffPreResolvedRecords]
      : []
    const durableArgs = options.ephemeralPreview ? [] : [...DURABLE_GIT_WRITE_ARGS]
    if (headDiffRegularWriteIndices !== null) {
      if (headDiffRegularWriteIndices.length > 0) {
        const repoCache = getRepoRawBlobCache(scopeRoot)
        const missEntries = headDiffRegularWriteIndices.map((idx) => regularEntries[idx]!)
        const scopeBeforeHash = repoPrefix !== '' ? await lstat(scopeRoot, { bigint: true }) : null
        const hashedOids = await hashRegularWorktreeFiles(
          topLevel,
          missEntries,
          objectEnv,
          durableArgs,
          signal,
          repoPrefix,
        )
        const scopeRedirectedDuringHash = await verifyScopeNotRedirected(scopeRoot, scopeBeforeHash)
        const resolvedDirtyOids: Array<string | undefined> = Array.from({
          length: headDiffRegularWriteIndices.length,
        })
        const driftedDirty = new Set<number>()
        await runBoundedPool(
          headDiffRegularWriteIndices.map((origIdx, missPos) => ({
            entry: regularEntries[origIdx]!,
            missPos,
            oid: hashedOids[missPos]!,
          })),
          STAT_CONCURRENCY,
          signal,
          async ({ entry, missPos, oid }) => {
            if (scopeRedirectedDuringHash) {
              driftedDirty.add(missPos)
              return
            }
            const absPath = join(scopeRoot, entry.path)
            const post = await lstat(absPath, { bigint: true }).catch(() => null)
            if (
              !post ||
              !post.isFile() ||
              isProtectedLiveDbPath(absPath, protectedDb, post) ||
              post.dev !== entry.dev ||
              post.ino !== entry.ino ||
              Number(post.size) !== entry.bytes ||
              post.mtimeNs !== entry.mtimeNs
            ) {
              driftedDirty.add(missPos)
              return
            }
            resolvedDirtyOids[missPos] = oid
            if (!options.ephemeralPreview) {
              setRepoRawBlobCacheEntry(repoCache, entry.path, {
                sig: `${entry.dev}:${entry.ino}:${entry.bytes}:${entry.mtimeNs}`,
                oid,
                expiresAt: performance.now() + RAW_BLOB_CACHE_TTL_MS,
              })
            }
          },
        )
        for (let missPos = 0; missPos < headDiffRegularWriteIndices.length; missPos += 1) {
          const origIdx = headDiffRegularWriteIndices[missPos]!
          const entry = regularEntries[origIdx]!
          const oid = resolvedDirtyOids[missPos]
          if (driftedDirty.has(missPos) || !oid) {
            driftedDuringHash = true
            skippedPaths.push(entry.path)
            continue
          }
          const treeMode = resolveTreeMode(entry.path, entry.mode, oid)
          resolvedRegularByIndex.set(origIdx, { oid, treeMode })
          indexInfoRecords.push(`${treeMode} ${oid}\t${entry.path}`)
        }
      }
    } else if (regularEntries.length > 0) {
      const repoCache = getRepoRawBlobCache(scopeRoot)
      const nowMs = performance.now()
      const resolvedOids: Array<string | undefined> = Array.from({ length: regularEntries.length })
      const candidateCacheHits: Array<{ idx: number; path: string; oid: string }> = []
      const missIndices: number[] = []
      for (let i = 0; i < regularEntries.length; i += 1) {
        const entry = regularEntries[i]!
        const sig = `${entry.dev}:${entry.ino}:${entry.bytes}:${entry.mtimeNs}`
        const cached = repoCache.get(entry.path)
        if (cached && cached.sig === sig && cached.expiresAt > nowMs) {
          candidateCacheHits.push({ idx: i, path: entry.path, oid: cached.oid })
        } else {
          if (cached) repoCache.delete(entry.path)
          missIndices.push(i)
        }
      }
      if (candidateCacheHits.length > 0) {
        const presentOids = await verifyLiveBlobOids(
          topLevel,
          candidateCacheHits.map((h) => h.oid),
          objectEnv,
          signal,
        )
        for (const hit of candidateCacheHits) {
          if (presentOids.has(hit.oid)) {
            resolvedOids[hit.idx] = hit.oid
          } else {
            repoCache.delete(hit.path)
            missIndices.push(hit.idx)
          }
        }
      }
      const drifted = new Set<number>()
      if (missIndices.length > 0) {
        const missEntries = missIndices.map((idx) => regularEntries[idx]!)
        const scopeBeforeHash = repoPrefix !== '' ? await lstat(scopeRoot, { bigint: true }) : null
        const hashedOids = await hashRegularWorktreeFiles(
          topLevel,
          missEntries,
          objectEnv,
          durableArgs,
          signal,
          repoPrefix,
        )
        const scopeRedirectedDuringHash = await verifyScopeNotRedirected(scopeRoot, scopeBeforeHash)
        // Lightweight post-hash lstat verification: catch file swaps/edits during hashing without
        // duplicating large files through Node buffers.
        await runBoundedPool(
          missIndices.map((origIdx, missPos) => ({
            entry: regularEntries[origIdx]!,
            origIdx,
            oid: hashedOids[missPos]!,
          })),
          STAT_CONCURRENCY,
          signal,
          async ({ entry, origIdx, oid }) => {
            if (scopeRedirectedDuringHash) {
              drifted.add(origIdx)
              return
            }
            const absPath = join(scopeRoot, entry.path)
            const post = await lstat(absPath, { bigint: true }).catch(() => null)
            if (
              !post ||
              !post.isFile() ||
              isProtectedLiveDbPath(absPath, protectedDb, post) ||
              post.dev !== entry.dev ||
              post.ino !== entry.ino ||
              Number(post.size) !== entry.bytes ||
              post.mtimeNs !== entry.mtimeNs
            ) {
              drifted.add(origIdx)
              return
            }
            resolvedOids[origIdx] = oid
            if (!options.ephemeralPreview) {
              setRepoRawBlobCacheEntry(repoCache, entry.path, {
                sig: `${entry.dev}:${entry.ino}:${entry.bytes}:${entry.mtimeNs}`,
                oid,
                expiresAt: performance.now() + RAW_BLOB_CACHE_TTL_MS,
              })
            }
          },
        )
      }
      for (let i = 0; i < regularEntries.length; i += 1) {
        const entry = regularEntries[i]!
        const oid = resolvedOids[i]
        if (drifted.has(i) || !oid) {
          driftedDuringHash = true
          skippedPaths.push(entry.path)
          continue
        }
        const treeMode = resolveTreeMode(entry.path, entry.mode, oid)
        resolvedRegularByIndex.set(i, { oid, treeMode })
        indexInfoRecords.push(`${treeMode} ${oid}\t${entry.path}`)
      }
    }

    const symlinksToWrite = headDiffDirtySymlinks ?? symlinkEntries
    for (const entry of symlinksToWrite) {
      // oxlint-disable-next-line no-await-in-loop -- Symlinks are rare and tiny.
      const hashed = await workspaceGitBuffer(
        [...durableArgs, 'hash-object', '-w', '--stdin'],
        topLevel,
        signal,
        {
          env: objectEnv,
          stdin: Buffer.from(entry.target, 'utf8'),
          maxOutputBytes: 4096,
        },
      )
      indexInfoRecords.push(
        `120000 ${gitOidSchema.parse(hashed.stdout.toString('utf8').trim())}\t${entry.path}`,
      )
    }

    for (const entry of gitlinkEntries) {
      indexInfoRecords.push(`160000 ${entry.commitOid}\t${entry.path}`)
    }

    if (indexInfoRecords.length > 0) {
      await workspaceGitBuffer(
        [...splitIndexOffArgs, 'update-index', '-z', '--index-info'],
        topLevel,
        signal,
        {
          env: indexEnv,
          stdin: Buffer.from(`${indexInfoRecords.join('\0')}\0`, 'utf8'),
          maxOutputBytes: 64 * 1024,
        },
      )
    }

    const treeResult = await workspaceGitBuffer(
      [...splitIndexOffArgs, ...durableArgs, 'write-tree'],
      topLevel,
      signal,
      {
        env: indexEnv,
        maxOutputBytes: 4096,
      },
    )
    const treeOid = gitOidSchema.parse(treeResult.stdout.toString('utf8').trim())
    if (
      usedFullRawScan &&
      !options.ephemeralPreview &&
      !driftedDuringHash &&
      skippedPaths.length === 0 &&
      (validBaseline !== null || headEntriesByPath !== null || headSubtreeOid === null)
    ) {
      persistRawTreeBaseline({
        scopeRoot,
        treeOid,
        headCommitOid,
        headSubtreeOid,
        protectedDbKey,
        previousBaseline: validBaseline,
        regularEntries,
        resolvedRegularByIndex,
        symlinkEntries,
        liveGitlinksByPath: collectFinalGitlinksForBaseline({
          validBaseline,
          liveGitlinkOidsByPath,
          headGitlinksByPath,
          effectiveRemovePathsSet,
          regularEntries,
          symlinkEntries,
          gitlinkEntries,
        }),
        headGitlinksByPath,
        headExecutableOidsByPath,
        ttlMs: RAW_BLOB_CACHE_TTL_MS,
      })
    }
    return {
      treeOid,
      headCommitOid,
      headSubtreeOid,
      skippedPaths,
      skippedPathStats,
      incomplete: driftedDuringHash || skippedPaths.length > WORKSPACE_CHANGE_FILES,
      ...(tempObjectsDir ? { objectEnv } : {}),
      cleanup,
    }
  } catch (error) {
    await cleanup()
    throw error
  } finally {
    await rm(tempIndexPath, { force: true }).catch(() => undefined)
    await rm(`${tempIndexPath}.lock`, { force: true }).catch(() => undefined)
  }
}

/** Creates a new checkpoint commit and atomically creates a direct ref (refusing overwrite/symref). */
export async function writeCheckpointRef(
  cwd: string,
  input: {
    refName: string
    treeOid: string
    headCommitOid: string | null
    message: string
  },
  signal: AbortSignal,
): Promise<{ commitOid: string }> {
  const refName = checkpointRefNameSchema.parse(input.refName)
  const treeOid = gitOidSchema.parse(input.treeOid)
  const commitArgs = [...DURABLE_GIT_WRITE_ARGS, 'commit-tree', treeOid]
  if (input.headCommitOid !== null) {
    commitArgs.push('-p', gitOidSchema.parse(input.headCommitOid))
  }
  const commitResult = await workspaceGitBuffer(commitArgs, cwd, signal, {
    env: { ...CHECKPOINT_AUTHOR_ENV },
    stdin: `${input.message}\n`,
    maxOutputBytes: 4096,
  })
  const commitOid = gitOidSchema.parse(commitResult.stdout.toString('utf8').trim())
  const zeroOid = '0'.repeat(commitOid.length)
  // `--no-deref` + zero oldOid guarantees atomic create-only and refuses symrefs or existing refs.
  // `core.logAllRefUpdates=false` isolates hidden refs from repos configured with `always`.
  await workspaceGitBuffer(
    [
      ...DURABLE_GIT_WRITE_ARGS,
      '-c',
      'core.logAllRefUpdates=false',
      'update-ref',
      '--no-deref',
      refName,
      commitOid,
      zeroOid,
    ],
    cwd,
    signal,
    {
      maxOutputBytes: 4096,
    },
  )
  return { commitOid }
}

/** Lists existing hidden checkpoint refs for a single Session (used for sequence self-heal & orphan GC). */
export async function listCheckpointRefsForSession(
  cwd: string,
  sessionId: string,
  signal: AbortSignal,
  options: { priority?: GitOperationPriority } = {},
): Promise<SessionCheckpointGitRef[]> {
  const prefix = `refs/pact/checkpoints/${sessionId}/`
  const result = await workspaceGitBuffer(
    ['for-each-ref', '--format=%(refname) %(objectname)', prefix],
    cwd,
    signal,
    { maxOutputBytes: 256 * 1024, ...(options.priority ? { priority: options.priority } : {}) },
  )
  const refs: SessionCheckpointGitRef[] = []
  for (const raw of result.stdout.toString('utf8').split(/\r?\n/u)) {
    const [refName, commitOid] = raw.trim().split(' ')
    if (!refName?.startsWith(prefix) || !commitOid) continue
    const rawSeq = refName.slice(prefix.length)
    if (!POSITIVE_INT_PATTERN.test(rawSeq) || !checkpointRefNameSchema.safeParse(refName).success) {
      continue
    }
    const sequence = Number.parseInt(rawSeq, 10)
    if (
      Number.isSafeInteger(sequence) &&
      sequence > 0 &&
      gitOidSchema.safeParse(commitOid).success
    ) {
      refs.push({ refName, sequence, commitOid })
    }
  }
  return refs
}

/** Verifies the ref is a direct ref (not symref) whose commit and tree match recorded OIDs. */
export async function verifyCheckpointRef(
  cwd: string,
  refName: string,
  expectedTreeOid: string,
  signal: AbortSignal,
  expectedCommitOid?: string,
): Promise<boolean> {
  const validRef = checkpointRefNameSchema.parse(refName)
  const validTree = gitOidSchema.parse(expectedTreeOid)
  const res = await workspaceGitBuffer(
    ['for-each-ref', '--format=%(refname)%00%(symref)%00%(objectname)%00%(tree)', validRef],
    cwd,
    signal,
    { maxOutputBytes: 4096 },
  )
  const line = res.stdout.toString('utf8').split(/\r?\n/u).find(Boolean)
  if (!line) return false
  const [name, symref, commitOid, treeOid] = line.split('\0')
  if (name !== validRef || symref !== '' || !commitOid || treeOid !== validTree) return false
  return expectedCommitOid === undefined || commitOid === expectedCommitOid
}

/** Conditionally deletes a direct checkpoint ref ONLY if it still points to `expectedCommitOid`. */
export async function deleteCheckpointRef(
  cwd: string,
  refName: string,
  expectedCommitOid: string,
  signal: AbortSignal,
  options: { priority?: GitOperationPriority } = {},
): Promise<boolean> {
  const validRef = checkpointRefNameSchema.parse(refName)
  const validCommit = gitOidSchema.parse(expectedCommitOid)
  const result = await workspaceGitBuffer(
    [
      ...DURABLE_GIT_WRITE_ARGS,
      '-c',
      'core.logAllRefUpdates=false',
      'update-ref',
      '--no-deref',
      '-d',
      validRef,
      validCommit,
    ],
    cwd,
    signal,
    {
      allowedExitCodes: [0, 1, 128],
      maxOutputBytes: 4096,
      ...(options.priority ? { priority: options.priority } : {}),
    },
  )
  return result.code === 0 || (await revParseQuiet(cwd, validRef, signal)) === null
}

/**
 * Conditionally deletes a batch of direct checkpoint refs in ONE `git update-ref --stdin -z`
 * transaction, falling back to a single filtered retry if any ref was already absent or moved.
 * Returns the set of refNames confirmed deleted (or already absent).
 */
export async function deleteCheckpointRefsBatch(
  cwd: string,
  targets: ReadonlyArray<{ refName: string; expectedCommitOid: string }>,
  signal: AbortSignal,
  options: { priority?: GitOperationPriority } = {},
): Promise<Set<string>> {
  const deleted = new Set<string>()
  if (targets.length === 0) return deleted

  const dedupedByRef = new Map<string, string | null>()
  for (const target of targets) {
    const refName = checkpointRefNameSchema.parse(target.refName)
    const expectedCommitOid = gitOidSchema.parse(target.expectedCommitOid)
    const existing = dedupedByRef.get(refName)
    if (existing === undefined) {
      dedupedByRef.set(refName, expectedCommitOid)
    } else if (existing !== expectedCommitOid) {
      // Conflicting expected OIDs for the same refName: skip fail-closed rather than aborting batch.
      dedupedByRef.set(refName, null)
    }
  }
  const validated = [...dedupedByRef.entries()]
    .filter((entry): entry is [string, string] => entry[1] !== null)
    .map(([refName, expectedCommitOid]) => ({ refName, expectedCommitOid }))
  if (validated.length === 0) return deleted
  const priorityOpt = options.priority ? { priority: options.priority } : {}
  const runBatchDelete = (items: ReadonlyArray<{ refName: string; expectedCommitOid: string }>) => {
    const stdin = Buffer.from(
      items.map((item) => `delete ${item.refName}\0${item.expectedCommitOid}\0`).join(''),
      'utf8',
    )
    return workspaceGitBuffer(
      [
        ...DURABLE_GIT_WRITE_ARGS,
        '-c',
        'core.logAllRefUpdates=false',
        'update-ref',
        '--no-deref',
        '--stdin',
        '-z',
      ],
      cwd,
      signal,
      { allowedExitCodes: [0, 1, 128], stdin, maxOutputBytes: 4096, ...priorityOpt },
    )
  }

  const firstAttempt = await runBatchDelete(validated)
  if (firstAttempt.code === 0) {
    for (const item of validated) deleted.add(item.refName)
    return deleted
  }

  // Transaction aborted (e.g., one ref already missing or moved): inspect live refs in ONE read
  // and retry only those still pointing directly at their expected commit OID.
  const inspect = await workspaceGitBuffer(
    [
      'for-each-ref',
      '--format=%(refname)%00%(symref)%00%(objectname)',
      '--',
      ...validated.map((item) => item.refName),
    ],
    cwd,
    signal,
    { allowNonZero: true, maxOutputBytes: 256 * 1024, ...priorityOpt },
  )
  if (inspect.code !== 0) return deleted
  const liveByRef = new Map<string, { symref: string; commitOid: string }>()
  for (const line of inspect.stdout.toString('utf8').split(/\r?\n/u)) {
    if (!line) continue
    const [name, symref, commitOid] = line.split('\0')
    if (name && commitOid !== undefined) {
      liveByRef.set(name, { symref: symref ?? '', commitOid })
    }
  }
  const retryTargets: Array<{ refName: string; expectedCommitOid: string }> = []
  for (const item of validated) {
    const live = liveByRef.get(item.refName)
    if (!live) {
      deleted.add(item.refName)
    } else if (live.symref === '' && live.commitOid === item.expectedCommitOid) {
      retryTargets.push(item)
    }
  }
  if (retryTargets.length > 0) {
    const retryAttempt = await runBatchDelete(retryTargets)
    if (retryAttempt.code === 0) {
      for (const item of retryTargets) deleted.add(item.refName)
    }
  }
  return deleted
}

export async function diffTrees(
  cwd: string,
  preTreeOid: string,
  postTreeOid: string,
  signal: AbortSignal,
  options: {
    ignoreWhitespace?: boolean
    preSkippedPaths?: readonly string[]
    postSkippedPaths?: readonly string[]
    preSkippedPathStats?: Readonly<Record<string, string>>
    postSkippedPathStats?: Readonly<Record<string, string>>
    computeSha256?: boolean
    allowBinaryUndo?: boolean
    enforceRoundBudget?: boolean
    objectEnv?: Record<string, string>
    pathFilter?: readonly string[]
    /** True when both sides refer to the exact same checkpoint identity (guaranteed zero diff). */
    sameCheckpoint?: boolean
  } = {},
): Promise<TreeDiffResult> {
  const fromTree = gitOidSchema.parse(preTreeOid)
  const toTree = gitOidSchema.parse(postTreeOid)
  if (options.sameCheckpoint && fromTree === toTree) {
    return { files: [], truncated: false }
  }
  const preSkippedSet = new Set(options.preSkippedPaths ?? [])
  const postSkippedSet = new Set(options.postSkippedPaths ?? [])
  const skippedPathSet = new Set<string>()
  for (const p of new Set([...preSkippedSet, ...postSkippedSet])) {
    const preSig = options.preSkippedPathStats?.[p]
    const postSig = options.postSkippedPathStats?.[p]
    // When both snapshots observed the exact same unchanged oversized file, do not fabricate a diff.
    if (
      preSkippedSet.has(p) &&
      postSkippedSet.has(p) &&
      preSig !== undefined &&
      preSig === postSig
    ) {
      continue
    }
    skippedPathSet.add(p)
  }
  const pathFilterSet = options.pathFilter?.length ? new Set(options.pathFilter) : undefined
  if (fromTree === toTree && skippedPathSet.size === 0) {
    return { files: [], truncated: false }
  }

  const envOpt = options.objectEnv ? { env: options.objectEnv } : {}
  const diffBase = ['diff-tree', '--no-ext-diff', '--no-textconv', '-r', '-M']
  const rawArgs = [...diffBase, '--raw', '-z', '--no-abbrev', fromTree, toTree]
  const numstatArgs = [
    ...diffBase,
    '--numstat',
    '-z',
    ...(options.ignoreWhitespace ? ['-w'] : []),
    fromTree,
    toTree,
  ]

  let rawResult: Awaited<ReturnType<typeof workspaceGitBuffer>>
  let numstatResult: Awaited<ReturnType<typeof workspaceGitBuffer>>
  try {
    ;[rawResult, numstatResult] = await Promise.all([
      workspaceGitBuffer(rawArgs, cwd, signal, {
        ...envOpt,
        maxOutputBytes: METADATA_OUTPUT_BYTES,
      }),
      workspaceGitBuffer(numstatArgs, cwd, signal, {
        ...envOpt,
        maxOutputBytes: METADATA_OUTPUT_BYTES,
      }),
    ])
  } catch (error) {
    if (isMissingGitObjectError(error)) {
      throw new GitObjectMissingError(
        'The Git tree objects for this historical snapshot are no longer present in the repository.',
      )
    }
    throw error
  }

  const rawEntries = parseDiffTreeRawZ(rawResult.stdout)
  const numstats = parseDiffTreeNumstatZ(numstatResult.stdout)

  const filteredRaw = rawEntries.filter((entry) => {
    if (pathFilterSet && !pathFilterSet.has(entry.path)) return false
    if (!options.ignoreWhitespace) return true
    if (skippedPathSet.has(entry.path)) return true
    if (entry.statusCode !== 'M' || entry.beforeMode !== entry.afterMode) return true
    if (entry.beforeMode === '120000' || entry.beforeMode === '160000') return true
    const numstat = numstats.get(entry.path)
    if (!numstat) return false
    if (numstat.additions === null || numstat.deletions === null) return true
    return numstat.additions > 0 || numstat.deletions > 0
  })

  const mergedByPath = new Map<
    string,
    { skipped: true; path: string } | { skipped: false; entry: RawDiffTreeEntry }
  >()
  for (const entry of filteredRaw) {
    if (
      skippedPathSet.has(entry.path) ||
      (entry.previousPath && skippedPathSet.has(entry.previousPath))
    ) {
      mergedByPath.set(entry.path, { skipped: true, path: entry.path })
    } else {
      mergedByPath.set(entry.path, { skipped: false, entry })
    }
  }
  for (const skippedPath of skippedPathSet) {
    if (pathFilterSet && !pathFilterSet.has(skippedPath)) continue
    mergedByPath.set(skippedPath, { skipped: true, path: skippedPath })
  }

  // Sort in UTF-8 byte order matching SQLite BINARY collation.
  const sortedItems = [...mergedByPath.values()].toSorted((a, b) =>
    compareUtf8Path(a.skipped ? a.path : a.entry.path, b.skipped ? b.path : b.entry.path),
  )

  const truncated = sortedItems.length > WORKSPACE_CHANGE_FILES
  const boundedItems = sortedItems.slice(0, WORKSPACE_CHANGE_FILES)

  const blobOids = new Set<string>()
  for (const item of boundedItems) {
    if (item.skipped) continue
    const { entry } = item
    if (
      entry.beforeMode !== '160000' &&
      entry.beforeOid &&
      !ZERO_OID_PATTERN.test(entry.beforeOid)
    ) {
      blobOids.add(entry.beforeOid)
    }
    if (entry.afterMode !== '160000' && entry.afterOid && !ZERO_OID_PATTERN.test(entry.afterOid)) {
      blobOids.add(entry.afterOid)
    }
  }
  const objectSizes = await batchCheckObjectSizes(cwd, [...blobOids], signal, options.objectEnv)

  if (options.enforceRoundBudget) {
    let totalBlobBytes = 0
    for (const size of objectSizes.values()) {
      if (size <= WORKSPACE_FILE_BYTES) totalBlobBytes += size
      if (totalBlobBytes > WORKSPACE_ROUND_BYTES) {
        throw new GitRoundBudgetError(
          'This round exceeds the 1 GiB Pact workspace snapshot budget.',
        )
      }
    }
  }

  const sha256ByOid = new Map<string, string>()
  const binaryOids = new Set<string>()
  if (options.computeSha256 !== false && blobOids.size > 0) {
    const hashableOids = [...blobOids].filter((oid) => {
      const sz = objectSizes.get(oid)
      return sz !== undefined && sz <= WORKSPACE_FILE_BYTES
    })
    await runBoundedPool(hashableOids, HASH_CONCURRENCY, signal, async (oid) => {
      const bytes = await readBlobBytes(cwd, oid, signal, WORKSPACE_FILE_BYTES, options.objectEnv)
      sha256ByOid.set(oid, createHash('sha256').update(bytes).digest('hex'))
      if (isBinaryContent(bytes)) binaryOids.add(oid)
    })
  }

  const emptyMeta = { hash: null, bytes: 0, mode: 0 }
  const makeChange = (
    path: string,
    opts: Partial<PersistedWorkspaceFileChange>,
  ): PersistedWorkspaceFileChange => {
    const reason = opts.reason ?? null
    const ok = reason === null
    return {
      ...workspaceFileChangeSchema.parse({
        path,
        previousPath: opts.previousPath ?? null,
        kind: opts.kind ?? 'modified',
        before: opts.before ?? emptyMeta,
        after: opts.after ?? emptyMeta,
        additions: opts.additions ?? null,
        deletions: opts.deletions ?? null,
        reason,
        hidden: false,
        beforeAvailable: ok,
        afterAvailable: ok,
        modeKnown: ok,
        undoStrategy: ok ? 'three_way' : 'unavailable',
        undone: false,
      }),
      beforeBlobOid: opts.beforeBlobOid ?? null,
      afterBlobOid: opts.afterBlobOid ?? null,
    }
  }

  const files: PersistedWorkspaceFileChange[] = []
  for (const item of boundedItems) {
    if (item.skipped) {
      files.push(
        makeChange(item.path, {
          reason: 'Skipped from Git checkpoint because the file exceeds the 64 MiB size limit.',
        }),
      )
      continue
    }
    const { entry } = item
    const numstat = numstats.get(entry.path)
    const isGitlink = entry.beforeMode === '160000' || entry.afterMode === '160000'
    const isSymlink = entry.beforeMode === '120000' || entry.afterMode === '120000'
    const beforeOid =
      !isGitlink && entry.beforeOid && !ZERO_OID_PATTERN.test(entry.beforeOid)
        ? entry.beforeOid
        : null
    const afterOid =
      !isGitlink && entry.afterOid && !ZERO_OID_PATTERN.test(entry.afterOid) ? entry.afterOid : null
    const beforeSize = beforeOid ? objectSizes.get(beforeOid) : 0
    const afterSize = afterOid ? objectSizes.get(afterOid) : 0
    const missingBlob =
      (beforeOid !== null && beforeSize === undefined) ||
      (afterOid !== null && afterSize === undefined)
    const rawBeforeBytes = beforeSize ?? 0
    const rawAfterBytes = afterSize ?? 0
    const exceedsBudget =
      rawBeforeBytes > WORKSPACE_FILE_BYTES || rawAfterBytes > WORKSPACE_FILE_BYTES
    const validBlobs = !exceedsBudget && !missingBlob
    const contentOrPathChanged = beforeOid !== afterOid || entry.statusCode === 'R'
    const isBinaryBlob =
      (beforeOid !== null && binaryOids.has(beforeOid)) ||
      (afterOid !== null && binaryOids.has(afterOid)) ||
      (options.computeSha256 === false &&
        numstat?.additions === null &&
        numstat?.deletions === null)
    const isBinaryContentChange =
      !options.allowBinaryUndo &&
      !isGitlink &&
      !isSymlink &&
      validBlobs &&
      contentOrPathChanged &&
      isBinaryBlob
    const reason = isGitlink
      ? 'Nested Git repository changes cannot be undone automatically.'
      : isSymlink
        ? 'Symbolic link changes are read-only and cannot be undone automatically.'
        : missingBlob
          ? 'The Git snapshot object for this file is no longer available in the repository.'
          : exceedsBudget
            ? 'File exceeds the 64 MiB Pact snapshot limit.'
            : isBinaryContentChange
              ? 'Binary file changes cannot be undone automatically.'
              : null
    const kind: WorkspaceFileChange['kind'] =
      entry.statusCode === 'R'
        ? 'renamed'
        : entry.statusCode === 'A'
          ? 'added'
          : entry.statusCode === 'D'
            ? 'deleted'
            : 'modified'
    files.push(
      makeChange(entry.path, {
        previousPath: entry.previousPath,
        kind,
        before: {
          hash: validBlobs && beforeOid ? (sha256ByOid.get(beforeOid) ?? null) : null,
          bytes: exceedsBudget ? 0 : rawBeforeBytes,
          mode: gitModeToPosix(entry.beforeMode),
        },
        after: {
          hash: validBlobs && afterOid ? (sha256ByOid.get(afterOid) ?? null) : null,
          bytes: exceedsBudget ? 0 : rawAfterBytes,
          mode: gitModeToPosix(entry.afterMode),
        },
        additions: numstat?.additions ?? null,
        deletions: numstat?.deletions ?? null,
        reason,
        beforeBlobOid: validBlobs ? beforeOid : null,
        afterBlobOid: validBlobs ? afterOid : null,
      }),
    )
  }

  return { files, truncated }
}

export async function readTreeEntriesForPaths(
  cwd: string,
  treeOid: string,
  paths: readonly string[],
  signal: AbortSignal,
  objectEnv?: Record<string, string>,
): Promise<Map<string, { mode: string; oid: string }>> {
  const result = new Map<string, { mode: string; oid: string }>()
  if (paths.length === 0) return result
  const validTree = gitOidSchema.parse(treeOid)
  const uniquePaths = [...new Set(paths)]
  const envOpt = objectEnv ? { env: objectEnv } : {}
  const CHUNK = 128
  for (let offset = 0; offset < uniquePaths.length; offset += CHUNK) {
    const chunk = uniquePaths.slice(offset, offset + CHUNK)
    // oxlint-disable-next-line no-await-in-loop -- Bounded chunks keep argv compact.
    const res = await workspaceGitBuffer(
      ['--literal-pathspecs', 'ls-tree', '-z', validTree, '--', ...chunk],
      cwd,
      signal,
      { ...envOpt, maxOutputBytes: METADATA_OUTPUT_BYTES },
    )
    for (const token of parseNullDelimitedStrings(res.stdout)) {
      const tab = token.indexOf('\t')
      if (tab <= 0) continue
      const [mode, type, oid] = token.slice(0, tab).split(' ')
      const relPath = token.slice(tab + 1)
      if (mode && type === 'blob' && oid && relPath) {
        result.set(relPath, { mode, oid })
      }
    }
  }
  return result
}

export async function readBlobBytes(
  cwd: string,
  oid: string,
  signal: AbortSignal,
  maxBytes = WORKSPACE_FILE_BYTES,
  objectEnv?: Record<string, string>,
): Promise<Buffer> {
  const validOid = gitOidSchema.parse(oid)
  try {
    const result = await workspaceGitBuffer(['cat-file', 'blob', validOid], cwd, signal, {
      ...(objectEnv ? { env: objectEnv } : {}),
      maxOutputBytes: maxBytes,
    })
    return result.stdout
  } catch (error) {
    if (isMissingGitObjectError(error)) {
      throw new GitObjectMissingError(
        'The Git snapshot object for this file is no longer available in the repository.',
      )
    }
    throw error
  }
}

export function unavailableFilePreview(
  changeSetId: string,
  sessionId: string,
  relativePath: string,
  side: 'before' | 'after' | 'patch',
  reason: Extract<WorkspaceChangeFilePreview, { status: 'unavailable' }>['reason'],
  patchIndex?: number,
): WorkspaceChangeFilePreview {
  return workspaceChangeFilePreviewSchema.parse({
    status: 'unavailable',
    changeSetId,
    side,
    ...(patchIndex !== undefined ? { patchIndex } : {}),
    sessionId,
    relativePath,
    reason,
    patchCount: 0,
  })
}

export async function readBlobPreview(input: {
  cwd: string
  /** Disk directory used to compute `file.absolutePath` (defaults to `cwd`). */
  scopeRoot?: string
  changeSetId: string
  sessionId: string
  relativePath: string
  side: 'before' | 'after'
  oid: string | null
  allowMissingAsEmpty: boolean
  knownBytes: number
  updatedAt: string
  signal: AbortSignal
  objectEnv?: Record<string, string>
}): Promise<WorkspaceChangeFilePreview> {
  const unavailable = (
    reason: Extract<WorkspaceChangeFilePreview, { status: 'unavailable' }>['reason'],
  ) =>
    unavailableFilePreview(
      input.changeSetId,
      input.sessionId,
      input.relativePath,
      input.side,
      reason,
    )
  const buildAvailable = (text: string, rawBytes: Buffer): WorkspaceChangeFilePreview => {
    const anchorPath =
      input.relativePath.length > 0 &&
      input.relativePath.length <= 4096 &&
      !input.relativePath.includes('\\')
        ? input.relativePath
        : undefined
    const candidate: WorkspaceChangeFilePreview = {
      status: 'available',
      changeSetId: input.changeSetId,
      side: input.side,
      file: {
        sessionId: input.sessionId,
        relativePath: input.relativePath,
        ...(anchorPath ? { anchorPath } : {}),
        absolutePath: join(input.scopeRoot ?? input.cwd, input.relativePath),
        content: text,
        contentHash: createHash('sha256').update(rawBytes).digest('hex'),
        lineCount: text.length === 0 ? 0 : text.split('\n').length,
        updatedAt: input.updatedAt,
      },
      patchCount: 0,
    }
    return new TextEncoder().encode(JSON.stringify(candidate)).byteLength > WORKSPACE_PREVIEW_BYTES
      ? unavailable('too_large')
      : workspaceChangeFilePreviewSchema.parse(candidate)
  }

  if (input.oid === null) {
    return input.allowMissingAsEmpty
      ? buildAvailable('', Buffer.alloc(0))
      : unavailable('not_recorded')
  }
  if (input.knownBytes > WORKSPACE_PREVIEW_BYTES) return unavailable('too_large')

  const validOid = gitOidSchema.parse(input.oid)
  const actualBytes = (
    await batchCheckObjectSizes(input.cwd, [validOid], input.signal, input.objectEnv)
  ).get(validOid)
  if (actualBytes === undefined) return unavailable('blob_missing')
  if (actualBytes > WORKSPACE_PREVIEW_BYTES) return unavailable('too_large')

  try {
    const bytes = await readBlobBytes(
      input.cwd,
      validOid,
      input.signal,
      WORKSPACE_PREVIEW_BYTES,
      input.objectEnv,
    )
    if (bytes.includes(0)) return unavailable('unsupported_encoding')
    return buildAvailable(new TextDecoder('utf-8', { fatal: true }).decode(bytes), bytes)
  } catch (error) {
    if (error instanceof GitObjectMissingError) return unavailable('blob_missing')
    if (error instanceof TypeError) return unavailable('unsupported_encoding')
    throw error
  }
}

export async function mergeThreeWay(
  cwd: string,
  storageRoot: string,
  currentBytes: Buffer,
  baseBytes: Buffer,
  targetBytes: Buffer,
  signal: AbortSignal,
): Promise<{ clean: boolean; mergedBytes: Buffer }> {
  const workDir = join(storageRoot, 'merge', randomUUID())
  await mkdir(workDir, { recursive: true, mode: 0o700 })
  try {
    const currentPath = join(workDir, 'current')
    const basePath = join(workDir, 'base')
    const targetPath = join(workDir, 'target')
    await Promise.all([
      writeFile(currentPath, currentBytes, { mode: 0o600 }),
      writeFile(basePath, baseBytes, { mode: 0o600 }),
      writeFile(targetPath, targetBytes, { mode: 0o600 }),
    ])
    const result = await workspaceGitBuffer(
      ['merge-file', '-p', currentPath, basePath, targetPath],
      cwd,
      signal,
      { allowNonZero: true, maxOutputBytes: WORKSPACE_FILE_BYTES },
    )
    if (result.code >= 128) throw new Error(result.stderr || 'Git 3-way merge failed.')
    return { clean: result.code === 0, mergedBytes: result.stdout }
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined)
  }
}

// Internal parsers & helpers

interface RawDiffTreeEntry {
  beforeMode: string
  afterMode: string
  beforeOid: string
  afterOid: string
  statusCode: 'A' | 'M' | 'D' | 'R' | 'C' | 'T'
  path: string
  previousPath: string | null
}

async function hasSymlinkAncestor(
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

async function verifyLiveBlobOids(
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

async function hashRegularWorktreeFiles(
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
  for (let offset = 0; offset < batchIndices.length; offset += CHUNK_SIZE) {
    const chunk = batchIndices.slice(offset, offset + CHUNK_SIZE)
    const stdin = `${chunk.map((idx) => prefixedPaths[idx]!).join('\n')}\n`
    // oxlint-disable-next-line no-await-in-loop -- Bounded chunks keep stdin & stdout sizes predictable.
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
  }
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

async function runBoundedPool<T>(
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

function readEffectiveScopedConfigValue(stdout: Buffer): string {
  if (stdout.length === 0) return ''
  const tokens = stdout.toString('utf8').split('\0')
  let effective = ''
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const scope = tokens[i]?.trim().toLowerCase()
    const value = tokens[i + 1]?.trim().toLowerCase() ?? ''
    if (!scope || scope === 'command') continue
    effective = value
  }
  return effective
}

function hasHiddenIndexFlags(lsFilesVOutput: Buffer): boolean {
  if (lsFilesVOutput.length === 0) return false
  for (const token of lsFilesVOutput.toString('utf8').split('\0')) {
    if (!token) continue
    const tag = token[0]
    if (tag === 'S' || (tag !== undefined && tag >= 'a' && tag <= 'z')) return true
  }
  return false
}

function stripRepoPrefix(rawPath: string, repoPrefix: string): string | null {
  if (!repoPrefix) return rawPath
  if (!rawPath.startsWith(repoPrefix)) return null
  const stripped = rawPath.slice(repoPrefix.length)
  return stripped.length > 0 ? stripped : null
}

function parseStatusZEntries(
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

function parseDiffTreeRawZ(buffer: Buffer): RawDiffTreeEntry[] {
  if (buffer.length === 0) return []
  const tokens = buffer.toString('utf8').split('\0')
  const entries: RawDiffTreeEntry[] = []
  for (let index = 0; index < tokens.length;) {
    const header = tokens[index++]
    if (!header?.startsWith(':')) continue
    const [beforeMode, afterMode, beforeOid, afterOid, rawStatus] = header.slice(1).split(' ')
    const code = rawStatus?.[0]
    if (!beforeMode || !afterMode || !beforeOid || !afterOid || !code) continue
    if (
      code !== 'R' &&
      code !== 'C' &&
      code !== 'A' &&
      code !== 'M' &&
      code !== 'D' &&
      code !== 'T'
    ) {
      continue
    }
    const previousPath = code === 'R' || code === 'C' ? (tokens[index++] ?? '') || null : null
    const path = tokens[index++] ?? ''
    if (path) {
      entries.push({
        beforeMode,
        afterMode,
        beforeOid,
        afterOid,
        statusCode: code,
        path,
        previousPath,
      })
    }
  }
  return entries
}

function parseNumstatCount(raw: string): number | null {
  if (raw === '-') return null
  const parsed = Number.parseInt(raw, 10)
  return Number.isSafeInteger(parsed) ? parsed : null
}

function parseDiffTreeNumstatZ(
  buffer: Buffer,
): Map<string, { additions: number | null; deletions: number | null }> {
  const result = new Map<string, { additions: number | null; deletions: number | null }>()
  if (buffer.length === 0) return result
  const tokens = buffer.toString('utf8').split('\0')
  for (let index = 0; index < tokens.length;) {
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

async function batchCheckObjectSizes(
  cwd: string,
  oids: string[],
  signal: AbortSignal,
  objectEnv?: Record<string, string>,
): Promise<Map<string, number>> {
  const sizes = new Map<string, number>()
  if (oids.length === 0) return sizes
  const stdin = `${oids.join('\n')}\n`
  const result = await workspaceGitBuffer(
    ['cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'],
    cwd,
    signal,
    { ...(objectEnv ? { env: objectEnv } : {}), stdin, maxOutputBytes: METADATA_OUTPUT_BYTES },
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

function isMissingGitObjectError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /not a valid object|bad object|invalid object|missing blob|could not read/iu.test(message)
}

function isEnoentOrEnotdir(error: unknown): boolean {
  return Boolean(
    error &&
    typeof error === 'object' &&
    'code' in error &&
    (error.code === 'ENOENT' || error.code === 'ENOTDIR'),
  )
}

function gitModeToPosix(gitMode: string): number {
  return gitMode === '100755' ? 0o755 : gitMode === '100644' ? 0o644 : 0
}
