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
  batchCheckObjectSizes,
  clearRawBlobCacheEntries,
  clearRawTreeBaseline,
  collectFinalGitlinksForBaseline,
  collectOccupiedAncestorAndExactPaths,
  computeStreamingRawFileBlobOid,
  deleteRawBlobCacheEntry,
  diffWorktreeAgainstRawBaseline,
  emptyProtectedLiveDbScope,
  extractHeadTreeSpecialMaps,
  getOrCreateRepoRawBlobCacheKey,
  getRawBlobCacheEntry,
  getRawTreeBaseline,
  getRawTreeBaselineEpoch,
  gitModeToPosix,
  inspectSnapshotIndex,
  hasSymlinkAncestor,
  hasTrackedProtectedDbInHead,
  hashRegularWorktreeFiles,
  inspectBaselineDiskDirs,
  isEnoentOrEnotdir,
  isMissingGitObjectError,
  isProtectedLiveDbPath,
  METADATA_OUTPUT_BYTES,
  parseCombinedDiffTreeRawAndNumstatZ,
  parseDiffTreeNumstatZ,
  parseDiffTreeRawZ,
  parseLsTreeEntriesZ,
  parseNullDelimitedStrings,
  parseStatusZEntries,
  persistRawTreeBaseline,
  RAW_BLOB_CACHE_TTL_MS,
  RAW_TREE_BASELINE_TTL_MS,
  rawFileSignature,
  readBlobDigests,
  matchingRawTreeBaseline,
  runBoundedPool,
  setRawBlobCacheEntry,
  verifyGitTreeObjectExists,
  verifyLiveBlobOids,
  verifyScopeNotRedirected,
  type ProtectedLiveDbScope,
  type RawDiffTreeEntry,
  type RawTreeBaseline,
} from './git-raw-snapshot-helpers'
import {
  isPathInsideRoot,
  readRepoSnapshotConfig,
  WorkspaceGitCommandError,
  workspaceGitBuffer,
  type GitOperationPriority,
} from './workspace-git'

export {
  batchCheckObjectSizes,
  clearBlobDigestCache,
  hasSymlinkAncestor,
  isEnoentOrEnotdir,
  isMissingGitObjectError,
  isProtectedLiveDbPath,
  parseNullDelimitedStrings,
  resolveProtectedLiveDbPaths,
  type ProtectedLiveDbScope,
} from './git-raw-snapshot-helpers'

const STAT_CONCURRENCY = 16
const ZERO_OID_PATTERN = /^0+$/u
const POSITIVE_INT_PATTERN = /^[1-9]\d*$/u
const BLOB_CACHE_EXPIRY_QUANTUM_MS = 10_000

function quantizedRawBlobExpiresAt(nowMs = performance.now()): number {
  return (
    Math.ceil((nowMs + RAW_BLOB_CACHE_TTL_MS) / BLOB_CACHE_EXPIRY_QUANTUM_MS) *
    BLOB_CACHE_EXPIRY_QUANTUM_MS
  )
}

/** Clears bounded in-process stat→rawBlobOid and raw-tree baseline caches (all repos or entries overlapping `cwd`). */
export function clearRawBlobCache(cwd?: string): void {
  clearRawTreeBaseline(cwd)
  clearRawBlobCacheEntries(cwd)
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
  lookedUpFile?: PersistedWorkspaceFileChange | null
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

interface GitRootOptions {
  allowSubdirectory?: boolean
  requireCanonicalMatch?: boolean
}

const rootQueries = [
  '--is-inside-work-tree',
  '--show-toplevel',
  '--absolute-git-dir',
  '--git-common-dir',
]

/**
 * Verifies `cwd` is inside a Git worktree and captures `scopeRoot`'s `(dev, ino)` identity
 * alongside the enclosing `topLevel` and `repoPrefix`.
 * By default (`allowSubdirectory: false`), fails closed unless `cwd` is the Git worktree top-level;
 * callers that have been explicitly updated for Subtree-Scoped Git pass `{ allowSubdirectory: true }`.
 */
export async function verifyGitWorktreeRoot(
  cwd: string,
  signal: AbortSignal,
  options?: GitRootOptions,
): Promise<VerifiedGitRoot> {
  const lines = await readWorktreeRootLines(cwd, signal, options, false)
  return verifyWorktreePaths(cwd, lines, options)
}

export async function verifyGitWorktreeRootWithMetadata(
  cwd: string,
  signal: AbortSignal,
  options?: GitRootOptions,
): Promise<{
  verifiedRoot: VerifiedGitRoot
  gitPrefixBytes: Buffer
  objectFormat: 'sha1' | 'sha256'
  headCommitOid: string | null
}> {
  const lines = await readWorktreeRootLines(cwd, signal, options, true)
  const objectFormat = lines[5]
  if (objectFormat !== 'sha1' && objectFormat !== 'sha256')
    throw new Error('Unsupported Git object format.')
  const headCommitOid = lines.length === 7 ? gitOidSchema.parse(lines[6]) : null
  if (headCommitOid && headCommitOid.length !== (objectFormat === 'sha1' ? 40 : 64))
    throw new Error('Invalid Git HEAD object format.')
  return {
    verifiedRoot: await verifyWorktreePaths(cwd, lines, options),
    gitPrefixBytes: Buffer.from(lines[4]!, 'latin1'),
    objectFormat,
    headCommitOid,
  }
}

async function readWorktreeRootLines(
  cwd: string,
  signal: AbortSignal,
  options: GitRootOptions | undefined,
  metadata: boolean,
): Promise<string[]> {
  if (options?.requireCanonicalMatch) {
    const canonicalBeforeGit = await realpath(cwd)
    if (canonicalBeforeGit !== cwd) {
      throw new Error('Project directory was redirected away from its persisted canonical path.')
    }
  }
  const result = await workspaceGitBuffer(
    metadata
      ? [
          '--no-optional-locks',
          'rev-parse',
          ...rootQueries,
          '--show-prefix',
          '--show-object-format',
          '--verify',
          '--quiet',
          'HEAD^{commit}',
        ]
      : ['rev-parse', ...rootQueries],
    cwd,
    signal,
    { allowedExitCodes: metadata ? [0, 1, 128] : [0, 128], maxOutputBytes: 64 * 1024 },
  )
  if (result.code === 128)
    throw new Error(result.stderr || 'This Project directory is not a Git repository.')
  // Preserve the empty prefix at the root and arbitrary path bytes for scoped status records.
  const lines = result.stdout.toString('latin1').split(/\r?\n/u)
  if (lines.at(-1) === '') lines.pop()
  if (
    lines.length !== (metadata ? (result.code === 0 ? 7 : 6) : 4) ||
    lines[0] !== 'true' ||
    !lines[1] ||
    !lines[2] ||
    !lines[3]
  )
    throw new Error('This Project directory is not inside a Git working tree.')
  for (let i = 1; i <= 3; i++) lines[i] = Buffer.from(lines[i]!, 'latin1').toString('utf8')
  return lines
}

async function verifyWorktreePaths(
  cwd: string,
  lines: string[],
  options?: GitRootOptions,
): Promise<VerifiedGitRoot> {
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

export async function revParseQuiet(
  cwd: string,
  spec: string,
  signal: AbortSignal,
  trustRoot?: string,
): Promise<string | null> {
  const res = await workspaceGitBuffer(['rev-parse', '--verify', '--quiet', spec], cwd, signal, {
    allowedExitCodes: [0, 1],
    priority: 'interactive',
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
      { priority: 'interactive', maxOutputBytes: 64 * 1024 },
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
    initialHeadCommitOid?: string | null
    ephemeralPreview?: boolean
    maxRoundBytes?: number
    /** Optional persisted complete checkpoint tree OID matching `(rootDevice, rootInode)` for cold-start CRLF diff seeding. */
    persistedSeedTreeOid?: string
    /** Lazy callback invoked only when a cold full raw scan misses `RawTreeBaseline`. */
    resolvePersistedSeedTreeOid?: () => string | undefined
    /** When true, only warms `RawTreeBaseline` if a full raw scan matches cleanly with zero writes. */
    readOnlyWarmOnly?: boolean
    /** Monotonic epoch captured before a lock-free pre-warm to reject hydration after invalidation. */
    baselineWarmEpoch?: number
  } = {},
): Promise<CapturedTreeSnapshot> {
  const topLevel = options.topLevel ?? scopeRoot
  const repoPrefix = options.repoPrefix ?? ''
  const protectedDb = options.protectedLiveDbScope ?? emptyProtectedLiveDbScope()
  const maxRoundBytes = options.maxRoundBytes ?? WORKSPACE_ROUND_BYTES
  const initialHead = options.initialHeadCommitOid
  const [{ driverDisableArgs, effectiveAutocrlf }, firstHead] = await Promise.all([
    readRepoSnapshotConfig(topLevel, signal),
    initialHead === undefined
      ? revParseQuiet(topLevel, 'HEAD^{commit}', signal).then((commit) => ({
          commit,
          subtree: undefined,
        }))
      : resolveHeadSubtreeOid(topLevel, initialHead, repoPrefix, signal).then((subtree) => ({
          commit: initialHead,
          subtree,
        })),
  ])
  const hasProtectedDbInsideWorktree = [...protectedDb.paths].some((dbPath) =>
    isPathInsideRoot(dbPath, scopeRoot),
  )

  let headCommitOid: string | null = null
  let headSubtreeOid: string | null = null
  let headEntriesByPath: Map<string, { mode: string; type: string; oid: string }> | null = null
  let comparisonTreeOid: string | null = null
  let comparisonEntriesByPath: Map<string, { mode: string; type: string; oid: string }> | null =
    null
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
    comparisonTreeOid = null
    comparisonEntriesByPath = null
    validBaseline = null
    const rawHead =
      attempt === 0
        ? firstHead.commit
        : // oxlint-disable-next-line no-await-in-loop -- Bounded 2-attempt HEAD-consistency retry.
          await revParseQuiet(topLevel, 'HEAD^{commit}', signal)
    headCommitOid = rawHead ? gitOidSchema.parse(rawHead) : null
    headSubtreeOid =
      attempt === 0 && firstHead.subtree !== undefined
        ? firstHead.subtree
        : // oxlint-disable-next-line no-await-in-loop -- Resolve the subtree against the pinned commit.
          await resolveHeadSubtreeOid(topLevel, headCommitOid, repoPrefix, signal)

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
    const candidate = matchingRawTreeBaseline(
      scopeRoot,
      headCommitOid,
      headSubtreeOid,
      protectedDbKey,
    )
    let liveSet: Set<string> | undefined
    let requiresFullRawScan =
      candidate !== null ||
      effectiveAutocrlf === 'true' ||
      effectiveAutocrlf === 'input' ||
      hasTrackedProtectedDb ||
      process.platform === 'win32' ||
      headSubtreeOid === null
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
      // oxlint-disable-next-line no-await-in-loop -- One bounded index listing per attempt.
      const [index, ancestorAttrs] = await Promise.all([
        inspectSnapshotIndex(scopeRoot, topLevel, driverDisableArgs, signal),
        ancestorAttrRepoPaths.length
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
          : undefined,
      ])
      requiresFullRawScan = index.requiresFullRawScan || !!ancestorAttrs?.stdout.length
      if (requiresFullRawScan && index.paths) liveSet = new Set(index.paths)
    }
    usedFullRawScan = headSubtreeOid === null || requiresFullRawScan
    if (options.readOnlyWarmOnly && !usedFullRawScan) {
      return {
        treeOid: headSubtreeOid ?? '',
        headCommitOid,
        headSubtreeOid,
        skippedPaths: [],
        skippedPathStats: {},
        incomplete: false,
        cleanup: async () => undefined,
      }
    }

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

    // A candidate only selects raw mode. Verify its tree and sample disk state again.
    if (!liveSet) {
      // oxlint-disable-next-line no-await-in-loop -- Verify against the fresh path scan.
      const [listed, present] = await Promise.all([
        workspaceGitBuffer(
          [...driverDisableArgs, 'ls-files', '--cached', '--others', '--exclude-standard', '-z'],
          scopeRoot,
          signal,
          { maxOutputBytes: METADATA_OUTPUT_BYTES, trustRoot: topLevel },
        ),
        candidate &&
          verifyGitTreeObjectExists(
            topLevel,
            candidate.treeOid,
            options.gitObjectsDir ? { GIT_OBJECT_DIRECTORY: options.gitObjectsDir } : {},
            signal,
          ),
      ])
      liveSet = new Set(parseNullDelimitedStrings(listed.stdout))
      if (present) validBaseline = candidate
      else if (candidate && getRawTreeBaseline(scopeRoot, performance.now()) === candidate)
        clearRawTreeBaseline(scopeRoot)
    }
    // oxlint-disable-next-line no-await-in-loop -- Reject a concurrent HEAD movement.
    if ((await revParseQuiet(topLevel, 'HEAD^{commit}', signal)) !== headCommitOid) {
      if (attempt === 0) continue
      throw new Error('Git HEAD moved concurrently while capturing a workspace snapshot.')
    }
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
        comparisonTreeOid = headSubtreeOid
        comparisonEntriesByPath = parsedHead
        const candidateSeedOid =
          options.persistedSeedTreeOid ?? options.resolvePersistedSeedTreeOid?.()
        if (candidateSeedOid && candidateSeedOid !== headSubtreeOid) {
          const validSeedOid = gitOidSchema.safeParse(candidateSeedOid)
          if (validSeedOid.success) {
            try {
              const seedIsTree =
                // oxlint-disable-next-line no-await-in-loop -- Ensure corrupted/non-tree OIDs are never peeled.
                await verifyGitTreeObjectExists(
                  topLevel,
                  validSeedOid.data,
                  options.gitObjectsDir ? { GIT_OBJECT_DIRECTORY: options.gitObjectsDir } : {},
                  signal,
                )
              if (seedIsTree) {
                // oxlint-disable-next-line no-await-in-loop -- Bounded single seed-tree read avoids cold CRLF re-hashing.
                const seedTree = await workspaceGitBuffer(
                  ['ls-tree', '-r', '-z', validSeedOid.data],
                  topLevel,
                  signal,
                  { allowedExitCodes: [0, 128], maxOutputBytes: METADATA_OUTPUT_BYTES },
                )
                if (seedTree.code === 0) {
                  const parsedSeed = parseLsTreeEntriesZ(seedTree.stdout)
                  comparisonTreeOid = validSeedOid.data
                  comparisonEntriesByPath = parsedSeed
                }
              }
            } catch (error) {
              if (
                !(
                  error instanceof WorkspaceGitCommandError &&
                  error.kind === 'output_budget_exceeded'
                )
              ) {
                throw error
              }
            }
          }
        }
        for (const basePath of comparisonEntriesByPath.keys()) {
          if (!liveSet.has(basePath)) removePathsSet.add(basePath)
        }
      } catch (error) {
        if (
          !(error instanceof WorkspaceGitCommandError && error.kind === 'output_budget_exceeded')
        ) {
          throw error
        }
        // Giant repositories (>40k files) fall back gracefully to name-only listing + hash-object.
        headEntriesByPath = null
        comparisonTreeOid = null
        comparisonEntriesByPath = null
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
    if (options.readOnlyWarmOnly && comparisonEntriesByPath === null) {
      return {
        treeOid: headSubtreeOid ?? '',
        headCommitOid,
        headSubtreeOid,
        skippedPaths: [],
        skippedPathStats: {},
        incomplete: false,
        cleanup: async () => undefined,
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
    ctimeNs: bigint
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
        ctimeNs: info.ctimeNs,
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
  let resolvedLiveGitlinksByPath: Map<string, string> | null = null
  const occupiedPaths =
    diskDirsToCheckInHead.length > 0 || comparisonEntriesByPath !== null
      ? collectOccupiedAncestorAndExactPaths(regularEntries, symlinkEntries)
      : new Set<string>()
  if (validBaseline !== null && diskDirsToCheckInHead.length > 0) {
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
  } else if (headSubtreeOid !== null && comparisonEntriesByPath !== null) {
    resolvedLiveGitlinksByPath = new Map<string, string>()
    for (const path of diskDirsToCheckInHead) {
      const compEntry = comparisonEntriesByPath.get(path)
      if (compEntry?.type === 'blob') {
        removePathsSet.add(path)
      }
      const headEntry = headEntriesByPath!.get(path)
      if (headEntry?.mode === '160000' && headEntry.type === 'commit') {
        if (occupiedPaths.has(path)) {
          if (compEntry?.mode === '160000') removePathsSet.add(path)
          continue
        }
        // oxlint-disable-next-line no-await-in-loop -- Submodule gitlink changes are rare.
        const subHead = await revParseQuiet(
          join(scopeRoot, path),
          'HEAD^{commit}',
          signal,
          topLevel,
        ).catch(() => null)
        const effectiveOid = subHead ? gitOidSchema.parse(subHead) : headEntry.oid
        resolvedLiveGitlinksByPath.set(path, effectiveOid)
      }
    }
    for (const [compPath, compEntry] of comparisonEntriesByPath) {
      if (
        compEntry.mode === '160000' &&
        compEntry.type === 'commit' &&
        !resolvedLiveGitlinksByPath.has(compPath)
      ) {
        removePathsSet.add(compPath)
      }
    }
    for (const [subPath, effectiveOid] of resolvedLiveGitlinksByPath) {
      const compSub = comparisonEntriesByPath.get(subPath)
      if (
        compSub?.mode !== '160000' ||
        compSub.type !== 'commit' ||
        compSub.oid !== effectiveOid ||
        removePathsSet.has(subPath)
      ) {
        gitlinkEntries.push({ path: subPath, commitOid: effectiveOid })
      }
    }
  } else if (headSubtreeOid !== null && diskDirsToCheckInHead.length > 0) {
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
  } else if (
    headSubtreeOid !== null &&
    comparisonTreeOid !== null &&
    comparisonEntriesByPath !== null
  ) {
    seedTreeOid = comparisonTreeOid
    const isSeedTree = comparisonTreeOid !== headSubtreeOid
    const oidLength = comparisonTreeOid.length === 64 ? 64 : 40
    const hashAlgo = oidLength === 64 ? 'sha256' : 'sha1'
    const canMutateCache = (): boolean =>
      !options.ephemeralPreview &&
      (options.baselineWarmEpoch === undefined ||
        getRawTreeBaselineEpoch() === options.baselineWarmEpoch)
    const repoCacheKey = getOrCreateRepoRawBlobCacheKey(scopeRoot, canMutateCache())
    const nowMs = performance.now()
    const scanBlobExpiresAt = quantizedRawBlobExpiresAt(nowMs)
    const preResolvedRecords: string[] = []
    const dirtyWriteIndices: number[] = []
    const oidsToVerify: Array<{ idx: number; path: string; oid: string; isModeOnly: boolean }> = []
    const seedMatchesToVerify: Array<{
      idx: number
      path: string
      oid: string
      sig: string
      expectedMode: '100644' | '100755'
      compMode: string
      fromStream: boolean
    }> = []
    const streamMissIndices: number[] = []
    let unchangedRegularCount = 0

    const recordMatchedRegular = (
      idx: number,
      entry: (typeof regularEntries)[number],
      rawOid: string,
      compEntry: { mode: string; type: string; oid: string },
      fromStream: boolean,
    ): void => {
      const expectedMode: '100644' | '100755' =
        process.platform === 'win32'
          ? headExecutableOidsByPath.get(entry.path) === rawOid
            ? '100755'
            : compEntry.mode === '100755' && !isSeedTree
              ? '100755'
              : '100644'
          : entry.mode
      const modeMatches =
        process.platform === 'win32' && !isSeedTree
          ? compEntry.mode === '100644' || compEntry.mode === '100755'
          : expectedMode === compEntry.mode
      if (isSeedTree) {
        seedMatchesToVerify.push({
          idx,
          path: entry.path,
          oid: rawOid,
          sig: rawFileSignature(entry),
          expectedMode,
          compMode: compEntry.mode,
          fromStream,
        })
        return
      }
      if (fromStream && canMutateCache()) {
        setRawBlobCacheEntry(
          repoCacheKey,
          entry.path,
          {
            sig: rawFileSignature(entry),
            oid: rawOid,
            expiresAt: scanBlobExpiresAt,
          },
          nowMs,
        )
      }
      if (modeMatches) {
        unchangedRegularCount += 1
        resolvedRegularByIndex.set(idx, {
          oid: rawOid,
          treeMode: compEntry.mode === '100755' ? '100755' : '100644',
        })
      } else {
        oidsToVerify.push({ idx, path: entry.path, oid: rawOid, isModeOnly: true })
      }
    }

    for (let i = 0; i < regularEntries.length; i += 1) {
      const entry = regularEntries[i]!
      const compEntry = comparisonEntriesByPath.get(entry.path)
      const sig = rawFileSignature(entry)
      const cached = getRawBlobCacheEntry(repoCacheKey, entry.path)
      if (cached && cached.sig === sig && cached.expiresAt > nowMs) {
        if (
          compEntry?.type === 'blob' &&
          compEntry.mode !== '120000' &&
          cached.oid === compEntry.oid
        ) {
          recordMatchedRegular(i, entry, cached.oid, compEntry, false)
        } else {
          oidsToVerify.push({ idx: i, path: entry.path, oid: cached.oid, isModeOnly: false })
        }
      } else {
        if (cached && canMutateCache()) deleteRawBlobCacheEntry(repoCacheKey, entry.path)
        if (compEntry?.type !== 'blob' || compEntry.mode === '120000') {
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
          removePathsSet.add(entry.path)
          continue
        }
        const compEntry = comparisonEntriesByPath.get(entry.path)
        if (compEntry?.type === 'blob' && compEntry.mode !== '120000' && rawOid === compEntry.oid) {
          recordMatchedRegular(origIdx, entry, rawOid, compEntry, true)
        } else {
          mismatchCount += 1
          // Dirty/new file: never cache an unpersisted OID; hash-object -w will persist and cache it.
          dirtyWriteIndices.push(origIdx)
        }
      }
      return mismatchCount
    }

    if (streamMissIndices.length > 32) {
      // Probe a small slice first: if raw disk bytes diverge systematically from the comparison
      // tree (e.g. cold Windows core.autocrlf=true CRLF worktree with no persisted seed tree),
      // bail out of JS pre-hashing so `hash-object -w --no-filters` hashes the worktree once.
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

    const dirtySymlinks: Array<{ path: string; target: string }> = []
    const seedSymlinksToVerify: Array<{ entry: { path: string; target: string }; oid: string }> = []
    let unchangedSymlinkCount = 0
    for (const entry of symlinkEntries) {
      const compEntry = comparisonEntriesByPath.get(entry.path)
      const targetOid = computeGitBlobOid(Buffer.from(entry.target, 'utf8'), oidLength)
      if (
        compEntry?.mode === '120000' &&
        compEntry.type === 'blob' &&
        compEntry.oid === targetOid
      ) {
        if (isSeedTree) {
          seedSymlinksToVerify.push({ entry, oid: targetOid })
        } else {
          unchangedSymlinkCount += 1
        }
      } else {
        dirtySymlinks.push(entry)
      }
    }

    const allOidsToVerify = [
      ...oidsToVerify.map((item) => item.oid),
      ...seedMatchesToVerify.map((item) => item.oid),
      ...seedSymlinksToVerify.map((item) => item.oid),
    ]
    if (allOidsToVerify.length > 0) {
      const presentOids = await verifyLiveBlobOids(
        topLevel,
        allOidsToVerify,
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
          if (canMutateCache()) deleteRawBlobCacheEntry(repoCacheKey, item.path)
          dirtyWriteIndices.push(item.idx)
        }
      }
      for (const item of seedMatchesToVerify) {
        if (!presentOids.has(item.oid)) {
          if (canMutateCache()) deleteRawBlobCacheEntry(repoCacheKey, item.path)
          dirtyWriteIndices.push(item.idx)
          continue
        }
        if (item.fromStream && canMutateCache()) {
          setRawBlobCacheEntry(
            repoCacheKey,
            item.path,
            {
              sig: item.sig,
              oid: item.oid,
              expiresAt: scanBlobExpiresAt,
            },
            nowMs,
          )
        }
        if (item.compMode === item.expectedMode) {
          unchangedRegularCount += 1
          resolvedRegularByIndex.set(item.idx, { oid: item.oid, treeMode: item.expectedMode })
        } else {
          resolvedRegularByIndex.set(item.idx, { oid: item.oid, treeMode: item.expectedMode })
          preResolvedRecords.push(`${item.expectedMode} ${item.oid}\t${item.path}`)
        }
      }
      for (const item of seedSymlinksToVerify) {
        if (presentOids.has(item.oid)) {
          unchangedSymlinkCount += 1
        } else {
          dirtySymlinks.push(item.entry)
        }
      }
    }

    const changedGitlinkPaths = new Set(gitlinkEntries.map((entry) => entry.path))
    let unchangedGitlinkCount = 0
    if (resolvedLiveGitlinksByPath !== null) {
      for (const [path, effectiveOid] of resolvedLiveGitlinksByPath) {
        const compEntry = comparisonEntriesByPath.get(path)
        if (
          compEntry?.mode === '160000' &&
          compEntry.type === 'commit' &&
          compEntry.oid === effectiveOid &&
          !removePathsSet.has(path) &&
          !changedGitlinkPaths.has(path)
        ) {
          unchangedGitlinkCount += 1
        }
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
        comparisonEntriesByPath.size
    ) {
      const canHydrateBaseline =
        usedFullRawScan &&
        !options.ephemeralPreview &&
        (options.baselineWarmEpoch === undefined ||
          (getRawTreeBaselineEpoch() === options.baselineWarmEpoch &&
            getRawTreeBaseline(scopeRoot, performance.now()) === undefined))
      if (canHydrateBaseline) {
        persistRawTreeBaseline({
          scopeRoot,
          treeOid: comparisonTreeOid,
          headCommitOid,
          headSubtreeOid,
          protectedDbKey,
          previousBaseline: null,
          regularEntries,
          resolvedRegularByIndex,
          symlinkEntries,
          liveGitlinksByPath: resolvedLiveGitlinksByPath ?? headGitlinksByPath,
          headGitlinksByPath,
          headExecutableOidsByPath,
          ttlMs: RAW_TREE_BASELINE_TTL_MS,
        })
      }
      return {
        treeOid: comparisonTreeOid,
        headCommitOid,
        headSubtreeOid,
        skippedPaths: [],
        skippedPathStats: {},
        incomplete: false,
        cleanup: async () => undefined,
      }
    }

    if (options.readOnlyWarmOnly) {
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
        const repoCacheKey = getOrCreateRepoRawBlobCacheKey(scopeRoot, !options.ephemeralPreview)
        const dirtyWriteNowMs = performance.now()
        const dirtyWriteExpiresAt = quantizedRawBlobExpiresAt(dirtyWriteNowMs)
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
              post.mtimeNs !== entry.mtimeNs ||
              post.ctimeNs !== entry.ctimeNs
            ) {
              driftedDirty.add(missPos)
              return
            }
            resolvedDirtyOids[missPos] = oid
            if (!options.ephemeralPreview) {
              setRawBlobCacheEntry(
                repoCacheKey,
                entry.path,
                {
                  sig: rawFileSignature(entry),
                  oid,
                  expiresAt: dirtyWriteExpiresAt,
                },
                dirtyWriteNowMs,
              )
            }
          },
        )
        const driftedPathsToRemove: string[] = []
        for (let missPos = 0; missPos < headDiffRegularWriteIndices.length; missPos += 1) {
          const origIdx = headDiffRegularWriteIndices[missPos]!
          const entry = regularEntries[origIdx]!
          const oid = resolvedDirtyOids[missPos]
          if (driftedDirty.has(missPos) || !oid) {
            driftedDuringHash = true
            skippedPaths.push(entry.path)
            driftedPathsToRemove.push(entry.path)
            continue
          }
          const treeMode = resolveTreeMode(entry.path, entry.mode, oid)
          resolvedRegularByIndex.set(origIdx, { oid, treeMode })
          indexInfoRecords.push(`${treeMode} ${oid}\t${entry.path}`)
        }
        if (driftedPathsToRemove.length > 0) {
          await workspaceGitBuffer(
            [...splitIndexOffArgs, 'update-index', '--force-remove', '-z', '--stdin'],
            topLevel,
            signal,
            {
              env: indexEnv,
              stdin: Buffer.from(`${driftedPathsToRemove.join('\0')}\0`, 'utf8'),
              maxOutputBytes: 64 * 1024,
            },
          )
        }
      }
    } else if (regularEntries.length > 0) {
      const repoCacheKey = getOrCreateRepoRawBlobCacheKey(scopeRoot, true)
      const nowMs = performance.now()
      const fallbackExpiresAt = quantizedRawBlobExpiresAt(nowMs)
      const resolvedOids: Array<string | undefined> = Array.from({ length: regularEntries.length })
      const candidateCacheHits: Array<{ idx: number; path: string; oid: string }> = []
      const missIndices: number[] = []
      for (let i = 0; i < regularEntries.length; i += 1) {
        const entry = regularEntries[i]!
        const sig = rawFileSignature(entry)
        const cached = getRawBlobCacheEntry(repoCacheKey, entry.path)
        if (cached && cached.sig === sig && cached.expiresAt > nowMs) {
          candidateCacheHits.push({ idx: i, path: entry.path, oid: cached.oid })
        } else {
          if (cached) deleteRawBlobCacheEntry(repoCacheKey, entry.path)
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
            deleteRawBlobCacheEntry(repoCacheKey, hit.path)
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
              post.mtimeNs !== entry.mtimeNs ||
              post.ctimeNs !== entry.ctimeNs
            ) {
              drifted.add(origIdx)
              return
            }
            resolvedOids[origIdx] = oid
          },
        )
        // Temporary preview objects die with the snapshot. Only reuse independently resolvable blobs.
        const permanent = options.ephemeralPreview
          ? await verifyLiveBlobOids(
              topLevel,
              missIndices.flatMap((i) => resolvedOids[i] ?? []),
              {},
              signal,
            )
          : undefined
        const postCacheKey = getOrCreateRepoRawBlobCacheKey(scopeRoot, false)
        if (postCacheKey && postCacheKey === repoCacheKey) {
          for (const idx of missIndices) {
            const oid = resolvedOids[idx]
            if (!oid || (permanent && !permanent.has(oid))) continue
            const entry = regularEntries[idx]!
            setRawBlobCacheEntry(
              repoCacheKey,
              entry.path,
              {
                sig: rawFileSignature(entry),
                oid,
                expiresAt: fallbackExpiresAt,
              },
              nowMs,
            )
          }
        }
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
          priority: 'background',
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
      const liveGitlinksForBaseline =
        resolvedLiveGitlinksByPath !== null
          ? resolvedLiveGitlinksByPath
          : collectFinalGitlinksForBaseline({
              validBaseline,
              liveGitlinkOidsByPath,
              headGitlinksByPath,
              effectiveRemovePathsSet,
              regularEntries,
              symlinkEntries,
              gitlinkEntries,
            })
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
        liveGitlinksByPath: liveGitlinksForBaseline,
        headGitlinksByPath,
        headExecutableOidsByPath,
        ttlMs: RAW_TREE_BASELINE_TTL_MS,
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
    noRenames?: boolean
    ignoreCrAtEol?: ReadonlySet<string>
    allowBinaryUndo?: boolean
    enforceRoundBudget?: boolean
    objectEnv?: Record<string, string>
    pathFilter?: readonly string[]
    lookupPath?: string | undefined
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
  const diffBase = [
    'diff-tree',
    '--no-ext-diff',
    '--no-textconv',
    '-r',
    options.noRenames ? '--no-renames' : '-M',
  ]
  const whitespace = options.ignoreWhitespace ? ['-w'] : []
  const runDiff = (...args: string[]) =>
    workspaceGitBuffer([...diffBase, ...args, fromTree, toTree], cwd, signal, {
      ...envOpt,
      maxOutputBytes: METADATA_OUTPUT_BYTES,
    })
  let rawEntries: RawDiffTreeEntry[]
  let numstats: ReturnType<typeof parseDiffTreeNumstatZ>
  try {
    try {
      const result = await runDiff('--raw', '--numstat', '-z', '--no-abbrev', ...whitespace)
      ;({ rawEntries, numstats } = parseCombinedDiffTreeRawAndNumstatZ(result.stdout))
    } catch (error) {
      if (!(error instanceof WorkspaceGitCommandError && error.kind === 'output_budget_exceeded'))
        throw error
      const [raw, stats] = await Promise.all([
        runDiff('--raw', '-z', '--no-abbrev'),
        runDiff('--numstat', '-z', ...whitespace),
      ])
      rawEntries = parseDiffTreeRawZ(raw.stdout)
      numstats = parseDiffTreeNumstatZ(stats.stdout)
    }
    if (options.ignoreCrAtEol?.size) {
      const counts = parseDiffTreeNumstatZ(
        (await runDiff('--numstat', '-z', '--ignore-cr-at-eol')).stdout,
      )
      for (const path of options.ignoreCrAtEol)
        numstats.set(path, counts.get(path) ?? { additions: 0, deletions: 0 })
    }
  } catch (error) {
    if (isMissingGitObjectError(error)) {
      throw new GitObjectMissingError(
        'The Git tree objects for this historical snapshot are no longer present in the repository.',
      )
    }
    throw error
  }

  const filteredRaw = rawEntries.filter((entry) => {
    if (
      pathFilterSet &&
      !pathFilterSet.has(entry.path) &&
      !(entry.previousPath && pathFilterSet.has(entry.previousPath))
    )
      return false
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
  const lookup = options.lookupPath === undefined ? undefined : mergedByPath.get(options.lookupPath)
  const boundedItems = sortedItems.slice(0, WORKSPACE_CHANGE_FILES)
  // Resolve one extra file through the same size, digest and availability checks as the page.
  if (lookup && !boundedItems.includes(lookup)) boundedItems.push(lookup)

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
  const objectSizes = await batchCheckObjectSizes(
    cwd,
    [...blobOids],
    signal,
    options.objectEnv,
    'background',
  )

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

  const digests =
    options.computeSha256 !== false
      ? await readBlobDigests(
          cwd,
          objectSizes,
          signal,
          {
            readLargeBlob: (oid) =>
              readBlobBytes(
                cwd,
                oid,
                signal,
                WORKSPACE_FILE_BYTES,
                options.objectEnv,
                'background',
              ),
            createMissingObjectError: () =>
              new GitObjectMissingError('The Git snapshot object is no longer available.'),
          },
          options.objectEnv,
        )
      : undefined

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
      (beforeOid !== null && digests?.get(beforeOid)?.isBinary === true) ||
      (afterOid !== null && digests?.get(afterOid)?.isBinary === true) ||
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
          hash: validBlobs && beforeOid ? (digests?.get(beforeOid)?.sha256 ?? null) : null,
          bytes: exceedsBudget ? 0 : rawBeforeBytes,
          mode: gitModeToPosix(entry.beforeMode),
        },
        after: {
          hash: validBlobs && afterOid ? (digests?.get(afterOid)?.sha256 ?? null) : null,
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

  const lookedUpFile =
    options.lookupPath === undefined
      ? undefined
      : (files.find((file) => file.path === options.lookupPath) ?? null)
  if (files.length > WORKSPACE_CHANGE_FILES) files.pop()
  return { files, truncated, ...(lookedUpFile !== undefined ? { lookedUpFile } : {}) }
}

export async function readTreeEntriesForPaths(
  cwd: string,
  treeOid: string,
  paths: readonly string[],
  signal: AbortSignal,
  objectEnv?: Record<string, string>,
  priority: GitOperationPriority = 'interactive',
  includeNonBlobs = false,
): Promise<Map<string, { mode: string; oid: string }>> {
  const result = new Map<string, { mode: string; oid: string }>()
  if (paths.length === 0) return result
  const validTree = gitOidSchema.parse(treeOid)
  const uniquePaths = [...new Set(paths)]
  const envOpt = objectEnv ? { env: objectEnv } : {}
  for (let offset = 0; offset < uniquePaths.length;) {
    const chunk: string[] = []
    let chars = 0
    while (offset < uniquePaths.length && chunk.length < 128) {
      const path = uniquePaths[offset]!
      if (path.length > 6000)
        throw new GitRoundBudgetError('Git path exceeds the command-line budget.')
      if (chars + path.length > 6000) break
      chunk.push(path)
      chars += path.length + 1
      offset++
    }
    // oxlint-disable-next-line no-await-in-loop -- Bounded chunks keep argv compact.
    const res = await workspaceGitBuffer(
      ['--literal-pathspecs', 'ls-tree', '-z', validTree, '--', ...chunk],
      cwd,
      signal,
      { ...envOpt, maxOutputBytes: METADATA_OUTPUT_BYTES, priority },
    )
    for (const token of parseNullDelimitedStrings(res.stdout)) {
      const tab = token.indexOf('\t')
      if (tab <= 0) continue
      const [mode, type, oid] = token.slice(0, tab).split(' ')
      const relPath = token.slice(tab + 1)
      if (mode && (includeNonBlobs || type === 'blob') && oid && relPath) {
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
  priority: GitOperationPriority = 'interactive',
): Promise<Buffer> {
  const validOid = gitOidSchema.parse(oid)
  try {
    const result = await workspaceGitBuffer(['cat-file', 'blob', validOid], cwd, signal, {
      ...(objectEnv ? { env: objectEnv } : {}),
      priority,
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
    return buildAvailable(
      new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes),
      bytes,
    )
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
