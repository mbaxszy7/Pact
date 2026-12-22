import type { BigIntStats } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'

import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  opendir,
  readlink,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { AgentRun, ConversationPatch } from '@pact/contracts'

import { recordDiagnostic } from '../../../diagnostics/utility-log'
import { rootsOverlap } from '../../session-workspace/workspace-identity'
import {
  resolveHeadSubtreeOid,
  verifyGitWorktreeRoot,
} from '../../workspace-changes/git-checkpoint-store'
import {
  isPathInsideRoot,
  resolveTrustedGitExecutable,
  workspaceGitBuffer,
  WorkspaceGitCommandError,
  WorkspaceGitTimeoutError,
} from '../../workspace-changes/workspace-git'

const READ_ONLY_GIT_STATUS_TIMEOUT_MS = 4_000
const READ_ONLY_GIT_STATUS_MAX_BYTES = 256 * 1024
const READ_ONLY_GIT_MODE_SCAN_MAX_BYTES = 4 * 1024 * 1024
const READ_ONLY_GIT_EXCLUDE_MAX_BYTES = 64 * 1024
const READ_ONLY_GIT_STATUS_MAX_ENTRIES = 512
const READ_ONLY_GIT_MAX_SUBMODULES = 8
const READ_ONLY_GIT_MAX_PATH_DEPTH = 64
const READ_ONLY_GIT_FILE_CHUNK_BYTES = 64 * 1024
const READ_ONLY_GIT_MAX_TOTAL_HASH_BYTES = 4 * 1024 * 1024
const ATTR_SOURCE_SUPPORTED_TTL_MS = 30 * 60 * 1000
const ATTR_SOURCE_UNSUPPORTED_TTL_MS = 30 * 60 * 1000
const ATTR_SOURCE_CACHE_MAX_ENTRIES = 8
const ATTR_SOURCE_PROBE_TIMEOUT_MS = 2_000
const MAX_DISPLAY_MODIFIED_PATHS = 32
const EMPTY_TREE_SHA1 = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'
const EMPTY_TREE_SHA256 = '6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321'
const SLASH_BYTE = 0x2f
const BACKSLASH_BYTE = 0x5c
const SLASH_BUF = Buffer.from([SLASH_BYTE])

export type ReadOnlyGitEntryType = 'file' | 'symlink' | 'other' | 'absent'
export type ReadOnlyGitDigestCoverage = 'hashed' | 'metadata_only' | 'none'

export interface ReadOnlyGitEntry {
  /** Injective display projection of the project-relative path (never trimmed). */
  readonly displayPath: string
  /** Combined porcelain v1 XY token(s) for this path (preserves both `D ` and `??` if co-present). */
  readonly xy: string
  readonly entryType: ReadOnlyGitEntryType
  readonly modeBits: number
  readonly size: number
  /** Whether full content/symlink digest was hashed, degraded to anchored metadata only, or N/A. */
  readonly digestCoverage: ReadOnlyGitDigestCoverage
  /** Bounded SHA-256 of raw file bytes (regular file) or raw symlink target bytes (`symlink`), or `''` when not hashed. */
  readonly contentDigest: string
  /** Anchored filesystem metadata fingerprint (`dev:ino:size:mtimeNs:mode`) for regular files. */
  readonly metadataFingerprint?: string | undefined
  /** Staged index `mode:oid` signature from `diff-index --cached --raw` when staged vs HEAD. */
  readonly indexSignature: string
}

export interface ReadOnlyGitSubmoduleEntry {
  readonly displayPath: string
  readonly gitlinkOid: string
  readonly initialized: boolean
  readonly nestedSnapshot?: ReadOnlyGitSnapshot | undefined
  readonly unavailableReason?: string | undefined
  readonly unavailableExitCode?: number | undefined
}

/** Immutable after capture, including nested submodules. Read-only fan-out peers may share a baseline by reference. */
export interface ReadOnlyGitSnapshot {
  readonly rootDevice: string
  readonly rootInode: string
  /** Resolved Git HEAD commit OID (`null` when unborn), used to distinguish submodule commit switches sharing an identical tree. */
  readonly headCommitOid?: string | null | undefined
  /** Resolved Git tree OID for the registered project subtree at capture time (`null` when unborn/absent). */
  readonly subtreeTreeOid: string | null
  /** Keyed by 16-hex-char SHA-256 of raw project-relative path bytes (lossless across encoding/length/spaces). */
  readonly entries: ReadonlyMap<string, ReadOnlyGitEntry>
  /** Depth-1 scoped submodule (`160000` gitlink) observations keyed by raw path hash. */
  readonly submodules?: ReadonlyMap<string, ReadOnlyGitSubmoduleEntry> | undefined
}

export type ReadOnlyGitSnapshotResult =
  | { readonly status: 'captured'; readonly snapshot: ReadOnlyGitSnapshot }
  | {
      readonly status: 'unavailable'
      readonly reason: string
      readonly exitCode?: number | undefined
    }

export interface ReadOnlyGitDiffResult {
  readonly paths: string[]
  readonly pathHashes: string[]
  readonly totalCount: number
  readonly auditGapReason?: string | undefined
  readonly auditGapExitCode?: number | undefined
}

export type ReadOnlyGitAuditOutcome =
  | { readonly status: 'clean' }
  | { readonly status: 'modified'; readonly diff: ReadOnlyGitDiffResult }
  | {
      readonly status: 'unavailable'
      readonly reason: string
      readonly stage: 'baseline' | 'final'
      readonly exitCode?: number | undefined
    }

interface SamplingBudget {
  readonly signal: AbortSignal
  readonly deadlineAt: number
  totalHashedBytes: number
}

type AttrSourceProbeOutcome = 'supported' | 'unsupported' | 'indeterminate'

interface AttrSourceCacheEntry {
  readonly supported: boolean
  readonly expiresAt: number
}

const attrSourceSupportCache = new Map<string, AttrSourceCacheEntry>()
const attrSourceProbeInFlight = new Map<string, Promise<AttrSourceProbeOutcome>>()

/** Clears the process-scoped `--attr-source` capability cache (intended for tests). */
export function resetReadOnlyGitAttrSourceProbeCacheForTests(): void {
  attrSourceSupportCache.clear()
  attrSourceProbeInFlight.clear()
}

function setAttrSourceSupportCache(key: string, entry: AttrSourceCacheEntry): void {
  if (
    !attrSourceSupportCache.has(key) &&
    attrSourceSupportCache.size >= ATTR_SOURCE_CACHE_MAX_ENTRIES
  ) {
    const oldest = attrSourceSupportCache.keys().next().value
    if (oldest !== undefined) attrSourceSupportCache.delete(oldest)
  }
  attrSourceSupportCache.set(key, entry)
}

export function awaitWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  onAbortValue: T,
): Promise<T> {
  if (signal.aborted) return Promise.resolve(onAbortValue)
  return new Promise<T>((resolve) => {
    const onAbort = (): void => resolve(onAbortValue)
    signal.addEventListener('abort', onAbort, { once: true })
    void (async () => {
      try {
        const value = await promise
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      } catch {
        signal.removeEventListener('abort', onAbort)
        resolve(onAbortValue)
      }
    })()
  })
}

async function readExecutableIdentity(path: string): Promise<string | undefined> {
  try {
    const info = await stat(path, { bigint: true })
    return `${path}\0${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}`
  } catch {
    return undefined
  }
}

/**
 * Bounded, single-flight probe checking whether the resolved Git binary supports `--attr-source`
 * (Git 2.41+). Keyed by executable path + `(dev, ino, size, mtimeNs)` and verified against the
 * actual executable spawned by `workspaceGitBuffer` so upgrades or PATH priority drift never
 * misattribute capability, with a 30-minute bounded TTL for both positive and negative results.
 */
async function probeGitAttrSourceSupport(
  topLevel: string,
  cwd: string,
  signal: AbortSignal,
): Promise<AttrSourceProbeOutcome> {
  if (signal.aborted) return 'indeterminate'
  let executable: string
  let cacheKey: string
  try {
    executable = await resolveTrustedGitExecutable(
      topLevel,
      signal,
      undefined,
      cwd !== topLevel ? [cwd] : undefined,
    )
    const initialIdentity = await readExecutableIdentity(executable)
    if (!initialIdentity) return 'indeterminate'
    cacheKey = initialIdentity
  } catch {
    return 'indeterminate'
  }
  const verifyExecutedIdentity = async (
    resolvedExecutable: string | undefined,
  ): Promise<boolean> => {
    if (resolvedExecutable !== executable) return false
    return (await readExecutableIdentity(executable)) === cacheKey
  }
  const cached = attrSourceSupportCache.get(cacheKey)
  if (cached) {
    if (cached.expiresAt > Date.now()) {
      return cached.supported ? 'supported' : 'unsupported'
    }
    attrSourceSupportCache.delete(cacheKey)
  }
  let inFlight = attrSourceProbeInFlight.get(cacheKey)
  if (!inFlight) {
    inFlight = (async (): Promise<AttrSourceProbeOutcome> => {
      const probeController = new AbortController()
      const probeTimer = setTimeout(() => probeController.abort(), ATTR_SOURCE_PROBE_TIMEOUT_MS)
      probeTimer.unref?.()
      try {
        const res = await workspaceGitBuffer(
          ['--no-optional-locks', `--attr-source=${EMPTY_TREE_SHA1}`, '--version'],
          topLevel,
          probeController.signal,
          {
            trustRoot: topLevel,
            ...(cwd !== topLevel ? { excludeRoots: [cwd] } : {}),
            timeoutMs: ATTR_SOURCE_PROBE_TIMEOUT_MS,
            maxOutputBytes: 4 * 1024,
            priority: 'background',
            allowedExitCodes: [0, 129],
          },
        )
        if (res.code === 0) {
          if (!(await verifyExecutedIdentity(res.resolvedExecutable))) {
            return 'indeterminate'
          }
          setAttrSourceSupportCache(cacheKey, {
            supported: true,
            expiresAt: Date.now() + ATTR_SOURCE_SUPPORTED_TTL_MS,
          })
          return 'supported'
        }
        if (res.code === 129) {
          const baselineRes = await workspaceGitBuffer(
            ['--no-optional-locks', '--version'],
            topLevel,
            probeController.signal,
            {
              trustRoot: topLevel,
              ...(cwd !== topLevel ? { excludeRoots: [cwd] } : {}),
              timeoutMs: ATTR_SOURCE_PROBE_TIMEOUT_MS,
              maxOutputBytes: 4 * 1024,
              priority: 'background',
              allowedExitCodes: [0],
            },
          )
          if (baselineRes.code === 0) {
            if (
              !(await verifyExecutedIdentity(res.resolvedExecutable)) ||
              !(await verifyExecutedIdentity(baselineRes.resolvedExecutable))
            ) {
              return 'indeterminate'
            }
            setAttrSourceSupportCache(cacheKey, {
              supported: false,
              expiresAt: Date.now() + ATTR_SOURCE_UNSUPPORTED_TTL_MS,
            })
            return 'unsupported'
          }
        }
        return 'indeterminate'
      } catch {
        return 'indeterminate'
      } finally {
        clearTimeout(probeTimer)
        attrSourceProbeInFlight.delete(cacheKey)
      }
    })()
    attrSourceProbeInFlight.set(cacheKey, inFlight)
  }
  return awaitWithAbort(inFlight, signal, 'indeterminate')
}

function buildFileMetadataFingerprint(info: BigIntStats): string {
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.mode & 0o777n}`
}

function sampleSymlinkLeaf(
  target: Buffer,
  named: BigIntStats,
  budget: SamplingBudget,
): SampledLeafResult {
  const remainingBudget = Math.max(0, READ_ONLY_GIT_MAX_TOTAL_HASH_BYTES - budget.totalHashedBytes)
  const metadataFingerprint = buildFileMetadataFingerprint(named)
  if (target.length > remainingBudget) {
    return {
      kind: 'present',
      entryType: 'symlink',
      modeBits: 0,
      size: target.length,
      digestCoverage: 'metadata_only',
      contentDigest: '',
      metadataFingerprint,
    }
  }
  budget.totalHashedBytes += target.length
  const digest = createHash('sha256').update(target).digest('hex')
  return {
    kind: 'present',
    entryType: 'symlink',
    modeBits: 0,
    size: target.length,
    digestCoverage: 'hashed',
    contentDigest: digest,
    metadataFingerprint,
  }
}

function sameFsObject(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino
}

function isBudgetExpired(budget: SamplingBudget): boolean {
  return budget.signal.aborted || Date.now() >= budget.deadlineAt
}

function hashRawPathBytes(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex').slice(0, 16)
}

/**
 * Injective display projection for raw project-relative path bytes:
 * - Normal UTF-8 paths without `\` render verbatim.
 * - UTF-8 paths containing `\` double their backslashes (`\\`), while non-UTF-8 paths escape
 *   `\` as `\\` and non-printable/non-ASCII bytes as `\xNN`, so literal `\xff` and raw byte `0xff`
 *   never collide.
 */
function formatDisplayPathFromBytes(bytes: Buffer): string {
  const utf8 = bytes.toString('utf8')
  if (Buffer.from(utf8, 'utf8').equals(bytes)) {
    return utf8.includes('\\') ? utf8.replace(/\\/gu, '\\\\') : utf8
  }
  let out = ''
  for (const byte of bytes) {
    if (byte === BACKSLASH_BYTE) {
      out += '\\\\'
    } else if (byte >= 0x20 && byte <= 0x7e) {
      out += String.fromCharCode(byte)
    } else {
      out += `\\x${byte.toString(16).padStart(2, '0')}`
    }
  }
  return out
}

function splitSafeRelativeByteSegments(relBytes: Buffer): Buffer[] | undefined {
  let buf = relBytes
  if (buf.length > 0 && buf[buf.length - 1] === SLASH_BYTE) {
    buf = buf.subarray(0, buf.length - 1)
  }
  if (buf.length === 0 || buf[0] === SLASH_BYTE) return undefined
  const segments: Buffer[] = []
  let start = 0
  for (let i = 0; i <= buf.length; i += 1) {
    if (i === buf.length || buf[i] === SLASH_BYTE) {
      const seg = buf.subarray(start, i)
      if (seg.length === 0 || seg.includes(0)) return undefined
      if (
        (seg.length === 1 && seg[0] === 0x2e) ||
        (seg.length === 2 && seg[0] === 0x2e && seg[1] === 0x2e)
      ) {
        return undefined
      }
      segments.push(seg)
      if (segments.length > READ_ONLY_GIT_MAX_PATH_DEPTH) return undefined
      start = i + 1
    }
  }
  return segments.length > 0 ? segments : undefined
}

function normalizeRepoPathBytes(
  rawRepoBytes: Buffer,
  repoPrefixBytes: Buffer,
):
  | {
      readonly projectRelBytes: Buffer
      readonly segmentBuffers: Buffer[]
      readonly displayPath: string
    }
  | undefined {
  let buf = rawRepoBytes
  if (process.platform === 'win32') {
    const copy = Buffer.from(buf)
    for (let i = 0; i < copy.length; i += 1) {
      if (copy[i] === BACKSLASH_BYTE) copy[i] = SLASH_BYTE
    }
    buf = copy
  }
  if (buf.length === 0) return undefined
  if (repoPrefixBytes.length > 0) {
    if (
      buf.length <= repoPrefixBytes.length ||
      !buf.subarray(0, repoPrefixBytes.length).equals(repoPrefixBytes)
    ) {
      return undefined
    }
    buf = buf.subarray(repoPrefixBytes.length)
  }
  const segmentBuffers = splitSafeRelativeByteSegments(buf)
  if (!segmentBuffers) return undefined
  return {
    projectRelBytes: buf,
    segmentBuffers,
    displayPath: formatDisplayPathFromBytes(buf),
  }
}

function isStrictDescendantCanonical(canonicalRoot: string, candidateCanonical: string): boolean {
  return candidateCanonical !== canonicalRoot && isPathInsideRoot(candidateCanonical, canonicalRoot)
}

function isEnoentError(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && Reflect.get(error, 'code') === 'ENOENT')
}

function expectsWorktreeAbsence(combinedXy: string): boolean {
  const tokens = combinedXy.split('|').filter(Boolean)
  if (tokens.length === 0) return false
  return tokens.every((token) => token.endsWith(':orig') || token === 'D ' || token[1] === 'D')
}

type SampledLeafResult =
  | {
      readonly kind: 'present'
      readonly entryType: Exclude<ReadOnlyGitEntryType, 'absent'>
      readonly modeBits: number
      readonly size: number
      readonly digestCoverage: ReadOnlyGitDigestCoverage
      readonly contentDigest: string
      readonly metadataFingerprint?: string | undefined
    }
  | { readonly kind: 'enoent'; readonly missingDepth: number }
  | { readonly kind: 'unsafe'; readonly reason: string }

async function hashBoundedRegularFile(
  leafTarget: Buffer | string,
  expectedStat: BigIntStats,
  budget: SamplingBudget,
): Promise<
  | {
      readonly ok: true
      readonly digestCoverage: 'hashed' | 'metadata_only'
      readonly modeBits: number
      readonly size: number
      readonly contentDigest: string
      readonly metadataFingerprint: string
    }
  | { readonly ok: false; readonly reason: string }
> {
  if (isBudgetExpired(budget)) return { ok: false, reason: 'snapshot_timeout_or_aborted' }
  const openFlags =
    process.platform === 'win32'
      ? constants.O_RDONLY
      : constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
  let fh: FileHandle | undefined
  try {
    fh = await open(leafTarget, openFlags)
    const preStat = await fh.stat({ bigint: true })
    if (!preStat.isFile() || !sameFsObject(expectedStat, preStat)) {
      return { ok: false, reason: 'leaf_identity_mismatch' }
    }
    const remainingBudget = Math.max(
      0,
      READ_ONLY_GIT_MAX_TOTAL_HASH_BYTES - budget.totalHashedBytes,
    )
    if (preStat.size > BigInt(remainingBudget)) {
      // File exceeds remaining shared content-hash budget: preserve anchored metadata and let the
      // caller continue auditing remaining dirty entries while propagating an explicit audit gap.
      return {
        ok: true,
        digestCoverage: 'metadata_only',
        modeBits: Number(preStat.mode & 0o777n),
        size: Number(preStat.size),
        contentDigest: '',
        metadataFingerprint: buildFileMetadataFingerprint(preStat),
      }
    }
    const chunk = Buffer.allocUnsafe(READ_ONLY_GIT_FILE_CHUNK_BYTES)
    const hasher = createHash('sha256')
    let totalRead = 0
    let exceededBudget = false
    while (true) {
      if (isBudgetExpired(budget)) return { ok: false, reason: 'snapshot_timeout_or_aborted' }
      const remaining = READ_ONLY_GIT_MAX_TOTAL_HASH_BYTES - budget.totalHashedBytes
      if (remaining <= 0) {
        // Probe 1 byte to distinguish exact EOF at the 4 MiB boundary from a file exceeding budget.
        // oxlint-disable-next-line no-await-in-loop -- Bounded 1-byte EOF probe at shared budget edge.
        const probe = await fh.read(chunk, 0, 1, null)
        if (probe.bytesRead === 0) break
        budget.totalHashedBytes += probe.bytesRead
        exceededBudget = true
        break
      }
      // oxlint-disable-next-line no-await-in-loop -- Bounded 64 KiB chunked read under shared 4 MiB budget.
      const { bytesRead } = await fh.read(chunk, 0, Math.min(chunk.length, remaining), null)
      if (bytesRead === 0) break
      totalRead += bytesRead
      budget.totalHashedBytes += bytesRead
      hasher.update(chunk.subarray(0, bytesRead))
    }
    const postStat = await fh.stat({ bigint: true })
    if (
      !postStat.isFile() ||
      !sameFsObject(preStat, postStat) ||
      postStat.size !== preStat.size ||
      postStat.mtimeNs !== preStat.mtimeNs ||
      (!exceededBudget && BigInt(totalRead) !== postStat.size)
    ) {
      return { ok: false, reason: 'file_mutated_during_read' }
    }
    if (exceededBudget) {
      return {
        ok: true,
        digestCoverage: 'metadata_only',
        modeBits: Number(postStat.mode & 0o777n),
        size: Number(postStat.size),
        contentDigest: '',
        metadataFingerprint: buildFileMetadataFingerprint(postStat),
      }
    }
    return {
      ok: true,
      digestCoverage: 'hashed',
      modeBits: Number(postStat.mode & 0o777n),
      size: totalRead,
      contentDigest: hasher.digest('hex'),
      metadataFingerprint: buildFileMetadataFingerprint(postStat),
    }
  } catch {
    return { ok: false, reason: 'leaf_read_failed' }
  } finally {
    await fh?.close().catch(() => undefined)
  }
}

/**
 * Walks intermediate directories under `scopeRoot` with O(1) open directory handles (at most 2 FDs
 * on POSIX), checks cancellation/deadline at every step, verifies parent identity continuity around
 * every leaf stat/read/ENOENT (returning `missingDepth` so callers distinguish whole-directory
 * deletions from unexpected sampling drift), and captures bounded content/symlink/mode evidence.
 */
async function sampleAnchoredEntryUnderScope(
  scopeRoot: string,
  rootDev: bigint,
  rootIno: bigint,
  segmentBuffers: readonly Buffer[],
  budget: SamplingBudget,
): Promise<SampledLeafResult> {
  if (segmentBuffers.length === 0 || segmentBuffers.length > READ_ONLY_GIT_MAX_PATH_DEPTH) {
    return { kind: 'unsafe', reason: 'invalid_relative_path' }
  }
  if (isBudgetExpired(budget)) return { kind: 'unsafe', reason: 'snapshot_timeout_or_aborted' }

  if (process.platform === 'win32') {
    try {
      let current = scopeRoot
      let expectedParentDev = rootDev
      let expectedParentIno = rootIno
      for (let idx = 0; idx < segmentBuffers.length; idx += 1) {
        if (isBudgetExpired(budget))
          return { kind: 'unsafe', reason: 'snapshot_timeout_or_aborted' }
        const segStr = segmentBuffers[idx]!.toString('utf8')
        const nextPath = join(current, segStr)
        let named: BigIntStats
        try {
          // oxlint-disable-next-line no-await-in-loop -- Bounded per-segment verification for <= 512 dirty entries.
          named = await lstat(nextPath, { bigint: true })
        } catch (error) {
          if (!isEnoentError(error)) return { kind: 'unsafe', reason: 'ancestor_stat_failed' }
          // Confirm immediate parent identity & containment before trusting ENOENT.
          // oxlint-disable-next-line no-await-in-loop -- Parent identity continuity check.
          const [parentCheck, parentCanonical] = await Promise.all([
            lstat(current, { bigint: true }),
            realpath(current),
          ])
          if (
            parentCheck.isSymbolicLink() ||
            !parentCheck.isDirectory() ||
            parentCheck.dev !== expectedParentDev ||
            parentCheck.ino !== expectedParentIno ||
            (current === scopeRoot
              ? parentCanonical !== scopeRoot
              : !isStrictDescendantCanonical(scopeRoot, parentCanonical))
          ) {
            return { kind: 'unsafe', reason: 'parent_directory_swapped' }
          }
          return { kind: 'enoent', missingDepth: idx }
        }
        if (idx < segmentBuffers.length - 1) {
          if (named.isSymbolicLink() || !named.isDirectory()) {
            return { kind: 'unsafe', reason: 'ancestor_redirected_or_non_directory' }
          }
          // oxlint-disable-next-line no-await-in-loop -- Reject Windows NTFS junctions/reparse points.
          const canonicalNext = await realpath(nextPath)
          if (!isStrictDescendantCanonical(scopeRoot, canonicalNext)) {
            return { kind: 'unsafe', reason: 'ancestor_redirected_outside_root' }
          }
          // oxlint-disable-next-line no-await-in-loop -- Re-verify parent identity after child check.
          const parentCheck = await lstat(current, { bigint: true })
          if (parentCheck.dev !== expectedParentDev || parentCheck.ino !== expectedParentIno) {
            return { kind: 'unsafe', reason: 'parent_directory_swapped' }
          }
          expectedParentDev = named.dev
          expectedParentIno = named.ino
          current = nextPath
        } else {
          let result: SampledLeafResult
          if (named.isSymbolicLink()) {
            // oxlint-disable-next-line no-await-in-loop -- Read symlink target without following.
            const target = await readlink(nextPath, { encoding: 'buffer' })
            result = sampleSymlinkLeaf(target, named, budget)
          } else if (named.isFile()) {
            // oxlint-disable-next-line no-await-in-loop -- Bounded raw content hash under shared 4 MiB budget.
            const hashed = await hashBoundedRegularFile(nextPath, named, budget)
            if (!hashed.ok) return { kind: 'unsafe', reason: hashed.reason }
            result = {
              kind: 'present',
              entryType: 'file',
              modeBits: hashed.modeBits,
              size: hashed.size,
              digestCoverage: hashed.digestCoverage,
              contentDigest: hashed.contentDigest,
              metadataFingerprint: hashed.metadataFingerprint,
            }
          } else {
            result = {
              kind: 'present',
              entryType: 'other',
              modeBits: Number(named.mode & 0o777n),
              size: Number(named.size),
              digestCoverage: 'none',
              contentDigest: '',
            }
          }
          // oxlint-disable-next-line no-await-in-loop -- Post-leaf parent containment & identity re-check.
          const [parentCheck, parentCanonical, postLeaf] = await Promise.all([
            lstat(current, { bigint: true }),
            realpath(current),
            lstat(nextPath, { bigint: true }),
          ])
          if (
            parentCheck.isSymbolicLink() ||
            !parentCheck.isDirectory() ||
            parentCheck.dev !== expectedParentDev ||
            parentCheck.ino !== expectedParentIno ||
            !sameFsObject(named, postLeaf) ||
            (current === scopeRoot
              ? parentCanonical !== scopeRoot
              : !isStrictDescendantCanonical(scopeRoot, parentCanonical))
          ) {
            return { kind: 'unsafe', reason: 'parent_directory_swapped' }
          }
          return result
        }
      }
      return { kind: 'unsafe', reason: 'invalid_relative_path' }
    } catch {
      return { kind: 'unsafe', reason: 'anchored_stat_error' }
    }
  }

  // Node.js/libuv does not expose POSIX openat(2)/fstatat(2) and Pact forbids ad-hoc native C++
  // addons for Layer-3 auditing. Instead, we verify every ancestor via lstat before reading the
  // leaf with O_NOFOLLOW | O_NONBLOCK + fstat identity verification, then re-verify the full
  // ancestor chain + leaf after reading so any completed swap fails closed as `unavailable`.
  try {
    let currentBuf = Buffer.from(scopeRoot, 'utf8')
    const verifiedAncestors: Array<{
      readonly pathBuf: Buffer
      readonly dev: bigint
      readonly ino: bigint
    }> = [{ pathBuf: currentBuf, dev: rootDev, ino: rootIno }]
    let expectedParentDev = rootDev
    let expectedParentIno = rootIno
    for (let idx = 0; idx < segmentBuffers.length; idx += 1) {
      if (isBudgetExpired(budget)) return { kind: 'unsafe', reason: 'snapshot_timeout_or_aborted' }
      const nextBuf = Buffer.concat([currentBuf, SLASH_BUF, segmentBuffers[idx]!])
      let named: BigIntStats
      try {
        // oxlint-disable-next-line no-await-in-loop -- Bounded per-segment ancestor verification for <= 512 dirty entries.
        named = await lstat(nextBuf, { bigint: true })
      } catch (error) {
        if (!isEnoentError(error)) return { kind: 'unsafe', reason: 'ancestor_stat_failed' }
        // oxlint-disable-next-line no-await-in-loop -- Confirm parent directory was not swapped before trusting ENOENT.
        const parentCheck = await lstat(currentBuf, { bigint: true })
        if (parentCheck.dev !== expectedParentDev || parentCheck.ino !== expectedParentIno) {
          return { kind: 'unsafe', reason: 'parent_directory_swapped' }
        }
        return { kind: 'enoent', missingDepth: idx }
      }
      if (idx < segmentBuffers.length - 1) {
        if (named.isSymbolicLink() || !named.isDirectory()) {
          return { kind: 'unsafe', reason: 'ancestor_symlink_or_non_directory' }
        }
        // oxlint-disable-next-line no-await-in-loop -- Re-check immediate parent identity continuity.
        const parentCheck = await lstat(currentBuf, { bigint: true })
        if (parentCheck.dev !== expectedParentDev || parentCheck.ino !== expectedParentIno) {
          return { kind: 'unsafe', reason: 'parent_directory_swapped' }
        }
        verifiedAncestors.push({ pathBuf: nextBuf, dev: named.dev, ino: named.ino })
        expectedParentDev = named.dev
        expectedParentIno = named.ino
        currentBuf = nextBuf
      } else {
        let result: SampledLeafResult
        if (named.isSymbolicLink()) {
          // oxlint-disable-next-line no-await-in-loop -- Read symlink target bytes without following.
          const target = await readlink(nextBuf, { encoding: 'buffer' })
          result = sampleSymlinkLeaf(target, named, budget)
        } else if (named.isFile()) {
          // oxlint-disable-next-line no-await-in-loop -- Bounded raw content hash with O_NOFOLLOW | O_NONBLOCK + fstat verification.
          const hashed = await hashBoundedRegularFile(nextBuf, named, budget)
          if (!hashed.ok) return { kind: 'unsafe', reason: hashed.reason }
          result = {
            kind: 'present',
            entryType: 'file',
            modeBits: hashed.modeBits,
            size: hashed.size,
            digestCoverage: hashed.digestCoverage,
            contentDigest: hashed.contentDigest,
            metadataFingerprint: hashed.metadataFingerprint,
          }
        } else {
          result = {
            kind: 'present',
            entryType: 'other',
            modeBits: Number(named.mode & 0o777n),
            size: Number(named.size),
            digestCoverage: 'none',
            contentDigest: '',
          }
        }
        // Re-verify the entire ancestor chain and leaf after reading.
        // oxlint-disable-next-line no-await-in-loop -- Post-read identity continuity check across ancestor chain.
        const postChecks = await Promise.all([
          ...verifiedAncestors.map((anc) => lstat(anc.pathBuf, { bigint: true })),
          lstat(nextBuf, { bigint: true }),
        ])
        for (let a = 0; a < verifiedAncestors.length; a += 1) {
          const expected = verifiedAncestors[a]!
          const actual = postChecks[a]!
          if (
            actual.isSymbolicLink() ||
            !actual.isDirectory() ||
            actual.dev !== expected.dev ||
            actual.ino !== expected.ino
          ) {
            return { kind: 'unsafe', reason: 'parent_directory_swapped' }
          }
        }
        const postLeaf = postChecks[verifiedAncestors.length]!
        if (!sameFsObject(named, postLeaf)) {
          return { kind: 'unsafe', reason: 'parent_directory_swapped' }
        }
        return result
      }
    }
    return { kind: 'unsafe', reason: 'invalid_relative_path' }
  } catch {
    return { kind: 'unsafe', reason: 'anchored_stat_error' }
  }
}

async function readSafeRepoBooleanConfig(
  topLevel: string,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<Map<string, 'true' | 'false'>> {
  const safe = new Map<string, 'true' | 'false'>()
  const res = await workspaceGitBuffer(
    [
      '--no-optional-locks',
      'config',
      '--includes',
      '-z',
      '--get-regexp',
      '^core\\.(filemode|ignorecase|precomposeunicode|symlinks)$',
    ],
    topLevel,
    signal,
    { maxOutputBytes: 16 * 1024, timeoutMs, priority: 'background', allowedExitCodes: [0, 1] },
  )
  if (res.code !== 0 || res.stdout.length === 0) return safe
  for (const record of res.stdout.toString('utf8').split('\0')) {
    if (!record) continue
    const nl = record.indexOf('\n')
    if (nl <= 0) continue
    const key = record.slice(0, nl).toLowerCase()
    const value = record
      .slice(nl + 1)
      .trim()
      .toLowerCase()
    if (
      (key === 'core.filemode' ||
        key === 'core.ignorecase' ||
        key === 'core.precomposeunicode' ||
        key === 'core.symlinks') &&
      (value === 'true' || value === 'false')
    ) {
      safe.set(key.slice('core.'.length), value)
    }
  }
  return safe
}

async function copyBoundedInfoExclude(
  gitCommonDir: string,
  isolatedGitDir: string,
  budget: SamplingBudget,
): Promise<void> {
  if (isBudgetExpired(budget)) return
  const sourcePath = join(gitCommonDir, 'info', 'exclude')
  const openFlags =
    process.platform === 'win32'
      ? constants.O_RDONLY
      : constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
  let fh: FileHandle | undefined
  try {
    const info = await lstat(sourcePath, { bigint: true })
    if (
      isBudgetExpired(budget) ||
      info.isSymbolicLink() ||
      !info.isFile() ||
      info.size > BigInt(READ_ONLY_GIT_EXCLUDE_MAX_BYTES)
    ) {
      return
    }
    fh = await open(sourcePath, openFlags)
    const opened = await fh.stat({ bigint: true })
    if (
      isBudgetExpired(budget) ||
      !opened.isFile() ||
      !sameFsObject(info, opened) ||
      opened.size > BigInt(READ_ONLY_GIT_EXCLUDE_MAX_BYTES)
    ) {
      return
    }
    const buf = Buffer.allocUnsafe(Number(opened.size))
    let offset = 0
    while (offset < buf.length) {
      if (isBudgetExpired(budget)) return
      // oxlint-disable-next-line no-await-in-loop -- Bounded <= 64 KiB read of local info/exclude.
      const { bytesRead } = await fh.read(buf, offset, buf.length - offset, null)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    if (isBudgetExpired(budget)) return
    await mkdir(join(isolatedGitDir, 'info'), { recursive: true, mode: 0o700 })
    await writeFile(join(isolatedGitDir, 'info', 'exclude'), buf.subarray(0, offset), {
      mode: 0o600,
    })
  } catch {
    /* Missing or unreadable info/exclude is optional; ignore safely. */
  } finally {
    await fh?.close().catch(() => undefined)
  }
}

/**
 * Parses `git diff-index --cached --raw --no-renames -z` records (`:oldMode newMode oldOid newOid status\0path\0`)
 * into staged index signatures (`newMode:newOid`) keyed by raw path hash.
 */
function parseDiffIndexCachedRaw(
  rawBuf: Buffer,
  repoPrefixBytes: Buffer,
):
  | { readonly ok: true; readonly indexSignatures: Map<string, string> }
  | { readonly ok: false; readonly reason: string } {
  const indexSignatures = new Map<string, string>()
  let cursor = 0
  while (cursor < rawBuf.length) {
    const metaNul = rawBuf.indexOf(0, cursor)
    if (metaNul < 0) return { ok: false, reason: 'diff_index_output_truncated' }
    const meta = rawBuf.subarray(cursor, metaNul).toString('latin1')
    cursor = metaNul + 1
    const pathNul = rawBuf.indexOf(0, cursor)
    if (pathNul < 0) return { ok: false, reason: 'diff_index_output_truncated' }
    const rawPathBytes = rawBuf.subarray(cursor, pathNul)
    cursor = pathNul + 1
    if (!meta.startsWith(':')) return { ok: false, reason: 'diff_index_output_malformed' }
    const fields = meta.slice(1).split(' ')
    if (fields.length < 5) return { ok: false, reason: 'diff_index_output_malformed' }
    const [, newMode, , newOid] = fields
    const normalized = normalizeRepoPathBytes(rawPathBytes, repoPrefixBytes)
    if (!normalized) return { ok: false, reason: 'unprojectable_git_path' }
    const pathHash = hashRawPathBytes(normalized.projectRelBytes)
    if (
      !indexSignatures.has(pathHash) &&
      indexSignatures.size >= READ_ONLY_GIT_STATUS_MAX_ENTRIES
    ) {
      return { ok: false, reason: 'dirty_entry_budget_exceeded' }
    }
    indexSignatures.set(pathHash, `${newMode}:${newOid}`)
  }
  return { ok: true, indexSignatures }
}

interface ScopedIndexScanResult {
  readonly hiddenFlagPaths: Buffer[]
  readonly gitlinks: Array<{
    readonly pathHash: string
    readonly segmentBuffers: Buffer[]
    readonly displayPath: string
    readonly gitlinkOid: string
  }>
}

/**
 * Parses `git ls-files -v -s -z -- .` records (`<tag> <mode> <oid> <stage>\t<path>\0`) in a
 * single index scan to collect BOTH hidden-index-flag paths (`assume-unchanged` lowercase tags /
 * `skip-worktree` `'S'`) and scoped submodule gitlinks (`160000`).
 */
function parseScopedIndexScan(
  rawBuf: Buffer,
  repoPrefixBytes: Buffer,
  depth: number,
):
  | { readonly ok: true; readonly scan: ScopedIndexScanResult }
  | { readonly ok: false; readonly reason: string } {
  const hiddenFlagPaths: Buffer[] = []
  const gitlinks: ScopedIndexScanResult['gitlinks'] = []
  const seenGitlinks = new Set<string>()
  let cursor = 0
  while (cursor < rawBuf.length) {
    const nul = rawBuf.indexOf(0, cursor)
    if (nul < 0) return { ok: false, reason: 'index_scan_output_truncated' }
    const record = rawBuf.subarray(cursor, nul)
    cursor = nul + 1
    if (record.length === 0) continue
    const tabIdx = record.indexOf(0x09)
    if (tabIdx < 4 || record[1] !== 0x20)
      return { ok: false, reason: 'index_scan_output_malformed' }
    const tagByte = record[0]!
    const meta = record.subarray(2, tabIdx).toString('latin1')
    const rawPathBytes = record.subarray(tabIdx + 1)
    const parts = meta.split(' ')
    if (parts.length < 3) return { ok: false, reason: 'index_scan_output_malformed' }
    const [mode, oid] = parts
    const isHiddenFlag = tagByte === 0x53 || (tagByte >= 0x61 && tagByte <= 0x7a)
    if (mode === '160000') {
      if (depth > 0) return { ok: false, reason: 'nested_submodule_in_scope' }
      const normalized = normalizeRepoPathBytes(rawPathBytes, repoPrefixBytes)
      if (!normalized) return { ok: false, reason: 'unprojectable_git_path' }
      const pathHash = hashRawPathBytes(normalized.projectRelBytes)
      if (!seenGitlinks.has(pathHash)) {
        if (gitlinks.length >= READ_ONLY_GIT_MAX_SUBMODULES) {
          return { ok: false, reason: 'submodule_budget_exceeded' }
        }
        seenGitlinks.add(pathHash)
        gitlinks.push({
          pathHash,
          segmentBuffers: normalized.segmentBuffers,
          displayPath: normalized.displayPath,
          gitlinkOid: oid!,
        })
      }
      continue
    }
    if (isHiddenFlag) {
      if (hiddenFlagPaths.length >= READ_ONLY_GIT_STATUS_MAX_ENTRIES) {
        return { ok: false, reason: 'hidden_index_flags_budget_exceeded' }
      }
      hiddenFlagPaths.push(rawPathBytes)
    }
  }
  return { ok: true, scan: { hiddenFlagPaths, gitlinks } }
}

async function verifySubmoduleDirInScope(
  scopeRoot: string,
  segmentBuffers: readonly Buffer[],
  budget: SamplingBudget,
): Promise<
  | { readonly ok: true; readonly canonicalPath: string }
  | { readonly ok: false; readonly reason: string }
> {
  let current = scopeRoot
  for (const segBuf of segmentBuffers) {
    if (isBudgetExpired(budget)) return { ok: false, reason: 'snapshot_timeout_or_aborted' }
    const seg = segBuf.toString('utf8')
    if (!Buffer.from(seg, 'utf8').equals(segBuf)) {
      return { ok: false, reason: 'submodule_non_utf8_path' }
    }
    current = join(current, seg)
    try {
      // oxlint-disable-next-line no-await-in-loop -- Bounded depth verification for <= 8 scoped submodules.
      const info = await lstat(current, { bigint: true })
      if (info.isSymbolicLink() || !info.isDirectory()) {
        return { ok: false, reason: 'submodule_path_not_directory' }
      }
    } catch {
      return { ok: false, reason: 'submodule_path_unreadable' }
    }
  }
  try {
    const canonical = await realpath(current)
    if (!isPathInsideRoot(canonical, scopeRoot) || canonical === scopeRoot) {
      return { ok: false, reason: 'submodule_path_escaped_scope' }
    }
    return { ok: true, canonicalPath: canonical }
  } catch {
    return { ok: false, reason: 'submodule_path_unreadable' }
  }
}

/**
 * Captures a bounded, filter-proof, non-locking Git audit snapshot bound to the caller's registered
 * canonical project subtree `(rootDevice, rootInode, subtreeTreeOid)`.
 *
 * Uses an ephemeral immutable `GIT_DIR` (outside the repository and its Git metadata) containing
 * only validated boolean core config (`core.filemode = true` on POSIX) and a pinned `HEAD` OID
 * plus `--attr-source=<emptyTree>` so repository `.git/config`, `.git/info/attributes`, and
 * worktree `.gitattributes` can NEVER invoke external filter/diff/merge programs.
 */
async function isDirectoryEmptyBounded(dirPath: string): Promise<boolean> {
  let handle: Awaited<ReturnType<typeof opendir>> | undefined
  try {
    handle = await opendir(dirPath)
    const first = await handle.read()
    return first === null
  } catch {
    return false
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

function createIsolatedDirLease(dir: string, expectedStat: BigIntStats) {
  let activeUsers = 1
  let ownerReleased = false
  let cleanupPromise: Promise<void> | undefined
  const startCleanupIfIdle = (): Promise<void> => {
    if (activeUsers > 0) return Promise.resolve()
    if (!cleanupPromise) {
      cleanupPromise = (async () => {
        try {
          const currentStat = await lstat(dir, { bigint: true })
          if (
            currentStat.isSymbolicLink() ||
            !currentStat.isDirectory() ||
            !sameFsObject(currentStat, expectedStat)
          ) {
            return
          }
          await rm(dir, { recursive: true, force: true })
        } catch {
          /* Ignore already-removed temp dir. */
        }
      })()
    }
    return cleanupPromise
  }
  return {
    acquire(): () => void {
      activeUsers += 1
      let released = false
      return () => {
        if (released) return
        released = true
        activeUsers = Math.max(0, activeUsers - 1)
        void startCleanupIfIdle()
      }
    },
    releaseOwner(): Promise<void> {
      if (ownerReleased) return cleanupPromise ?? Promise.resolve()
      ownerReleased = true
      activeUsers = Math.max(0, activeUsers - 1)
      return startCleanupIfIdle()
    },
  }
}

export function emitUnavailable(reason: string, exitCode?: number): ReadOnlyGitSnapshotResult {
  return {
    status: 'unavailable',
    reason,
    ...(exitCode !== undefined ? { exitCode } : {}),
  }
}

export async function captureReadOnlyGitSnapshot(
  cwd: string,
  signal?: AbortSignal,
  options?: {
    readonly depth?: number | undefined
    readonly deadlineAt?: number | undefined
    readonly sharedBudget?: SamplingBudget | undefined
    readonly beforeWorktreeScan?: (() => void) | undefined
  },
): Promise<ReadOnlyGitSnapshotResult> {
  const depth = options?.depth ?? 0
  if (signal?.aborted) return emitUnavailable('snapshot_aborted')
  const sharedBudget = options?.sharedBudget
  const deadlineAt =
    sharedBudget?.deadlineAt ?? options?.deadlineAt ?? Date.now() + READ_ONLY_GIT_STATUS_TIMEOUT_MS
  const initialRemaining = Math.max(1, deadlineAt - Date.now())
  const controller = new AbortController()
  const onAbort = (): void => controller.abort(signal?.reason)
  signal?.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => controller.abort(), initialRemaining)
  const budget: SamplingBudget = sharedBudget ?? {
    signal: controller.signal,
    deadlineAt,
    totalHashedBytes: 0,
  }
  let rootHandle: FileHandle | undefined
  let isolatedDirLease: ReturnType<typeof createIsolatedDirLease> | undefined
  try {
    // Bind pre-check directly to the caller's registered `cwd` before invoking Git.
    const [preRootStat, preCanonical] = await Promise.all([
      lstat(cwd, { bigint: true }),
      realpath(cwd),
    ])
    if (preRootStat.isSymbolicLink() || !preRootStat.isDirectory() || preCanonical !== cwd) {
      return emitUnavailable('worktree_root_redirected')
    }
    const verified = await verifyGitWorktreeRoot(cwd, controller.signal, {
      allowSubdirectory: true,
      requireCanonicalMatch: true,
    })
    if (verified.scopeRoot !== cwd) {
      return emitUnavailable('worktree_root_redirected')
    }
    const expectedRootDev = BigInt(verified.rootDevice)
    const expectedRootIno = BigInt(verified.rootInode)
    if (preRootStat.dev !== expectedRootDev || preRootStat.ino !== expectedRootIno) {
      return emitUnavailable('worktree_root_identity_mismatch')
    }
    if (process.platform !== 'win32') {
      rootHandle = await open(
        cwd,
        constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0),
      )
      const anchoredRoot = await rootHandle.stat({ bigint: true })
      if (
        !anchoredRoot.isDirectory() ||
        anchoredRoot.dev !== expectedRootDev ||
        anchoredRoot.ino !== expectedRootIno
      ) {
        return emitUnavailable('worktree_root_identity_mismatch')
      }
    }

    const rem = (): number => Math.max(250, deadlineAt - Date.now())
    if (isBudgetExpired(budget)) {
      return emitUnavailable('snapshot_timeout_or_aborted')
    }

    // Verify Git supports `--attr-source` (Git 2.41+) before creating an isolated GIT_DIR.
    const attrSourceSupport = await probeGitAttrSourceSupport(
      verified.topLevel,
      cwd,
      controller.signal,
    )
    if (attrSourceSupport === 'unsupported') {
      return emitUnavailable('git_attr_source_unsupported')
    }
    if (isBudgetExpired(budget)) {
      return emitUnavailable('snapshot_timeout_or_aborted')
    }

    // Pure metadata reads (zero content conversion filters): Git's own prefix bytes, object format,
    // pinned HEAD commit OID, and safe boolean core config flags.
    const [metaRes, headRes, safeConfig] = await Promise.all([
      workspaceGitBuffer(
        ['--no-optional-locks', 'rev-parse', '--show-prefix', '--show-object-format'],
        cwd,
        controller.signal,
        {
          trustRoot: verified.topLevel,
          timeoutMs: rem(),
          maxOutputBytes: 16 * 1024,
          priority: 'background',
          allowNonZero: true,
        },
      ),
      workspaceGitBuffer(
        ['--no-optional-locks', 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}'],
        verified.topLevel,
        controller.signal,
        {
          timeoutMs: rem(),
          maxOutputBytes: 4 * 1024,
          priority: 'background',
          allowedExitCodes: [0, 1],
        },
      ),
      readSafeRepoBooleanConfig(verified.topLevel, controller.signal, rem()),
    ])
    if (metaRes.code !== 0) {
      return emitUnavailable('git_metadata_failed', metaRes.code)
    }
    const metaLines = metaRes.stdout.toString('binary').split(/\r?\n/u)
    const gitPrefixBinary = metaLines[0] ?? ''
    const objectFormat = (metaLines[1] ?? '').trim()
    if (objectFormat !== 'sha1' && objectFormat !== 'sha256') {
      return emitUnavailable('unsupported_git_object_format')
    }
    const emptyTreeOid = objectFormat === 'sha256' ? EMPTY_TREE_SHA256 : EMPTY_TREE_SHA1
    const headCommitOid = headRes.code === 0 ? headRes.stdout.toString('utf8').trim() || null : null
    const gitPrefixBytes = Buffer.from(gitPrefixBinary, 'binary')
    const gitPrefixUtf8 = gitPrefixBytes.toString('utf8')

    // Resolve the exact HEAD subtree OID for this project directory so commits/branch switches
    // modifying project files are caught even when worktree is clean on both ends, while commits
    // touching only sibling directories keep the same subtree OID.
    const subtreeTreeOid =
      headCommitOid !== null
        ? await resolveHeadSubtreeOid(
            verified.topLevel,
            headCommitOid,
            gitPrefixUtf8,
            controller.signal,
          )
        : null

    if (isBudgetExpired(budget)) {
      return emitUnavailable('snapshot_timeout_or_aborted')
    }

    // Verify system temp directory is strictly outside the audited worktree and Git metadata
    // BEFORE creating any ephemeral directory or file.
    const canonicalTmp = await realpath(tmpdir())
    if (
      isPathInsideRoot(canonicalTmp, verified.topLevel) ||
      isPathInsideRoot(canonicalTmp, verified.gitDir) ||
      isPathInsideRoot(canonicalTmp, verified.gitCommonDir)
    ) {
      return emitUnavailable('temp_dir_inside_repo')
    }

    // Always enable Git executable-bit tracking on POSIX regardless of repo core.filemode.
    if (process.platform !== 'win32') {
      safeConfig.set('filemode', 'true')
    }

    // Build ephemeral immutable GIT_DIR so repo `.git/config`, `.git/config.worktree`, and
    // `.git/info/attributes` are NEVER opened by status / diff-index / ls-files.
    const isolatedGitDir = await mkdtemp(join(canonicalTmp, 'pact-ro-git-'))
    const isolatedGitDirStat = await lstat(isolatedGitDir, { bigint: true })
    isolatedDirLease = createIsolatedDirLease(isolatedGitDir, isolatedGitDirStat)
    await mkdir(join(isolatedGitDir, 'refs'), { recursive: true, mode: 0o700 })
    const configLines = [
      '[core]',
      `\trepositoryformatversion = ${objectFormat === 'sha256' ? '1' : '0'}`,
      '\tbare = false',
      ...Array.from(safeConfig.entries()).map(([k, v]) => `\t${k} = ${v}`),
      ...(objectFormat === 'sha256' ? ['[extensions]', '\tobjectformat = sha256'] : []),
      '',
    ]
    const prepResults = await Promise.allSettled([
      writeFile(
        join(isolatedGitDir, 'HEAD'),
        headCommitOid ? `${headCommitOid}\n` : 'ref: refs/heads/__pact_unborn__\n',
        { mode: 0o600 },
      ),
      writeFile(join(isolatedGitDir, 'config'), configLines.join('\n'), { mode: 0o600 }),
      copyBoundedInfoExclude(verified.gitCommonDir, isolatedGitDir, budget),
    ])
    for (const prep of prepResults) {
      if (prep.status === 'rejected') {
        throw prep.reason
      }
    }

    const isolatedPrefixArgs = [
      '--no-optional-locks',
      `--attr-source=${emptyTreeOid}`,
      `--git-dir=${isolatedGitDir}`,
      `--work-tree=${verified.topLevel}`,
    ]
    const isolatedEnv = {
      GIT_OBJECT_DIRECTORY: verified.gitObjectsDir,
      GIT_INDEX_FILE: join(verified.gitDir, 'index'),
    }

    if (isBudgetExpired(budget)) {
      return emitUnavailable('snapshot_timeout_or_aborted')
    }

    // Run all 3 isolated Git scans under a shared child AbortController and wait for ALL 3
    // child processes to settle before returning so `finally` never removes `isolatedGitDir`
    // while a sibling Git process is still running.
    const scanController = new AbortController()
    const onOuterAbort = (): void => scanController.abort(controller.signal.reason)
    if (controller.signal.aborted) scanController.abort(controller.signal.reason)
    else controller.signal.addEventListener('abort', onOuterAbort, { once: true })
    let firstScanFailure: { readonly reason: string; readonly exitCode?: number } | undefined
    const noteScanFailure = (reason: string, exitCode?: number): void => {
      if (!firstScanFailure) {
        firstScanFailure = { reason, ...(exitCode !== undefined ? { exitCode } : {}) }
      }
      if (!scanController.signal.aborted) scanController.abort()
    }
    const classifyScanError = (
      error: unknown,
      fallbackReason: string,
    ): { readonly reason: string; readonly exitCode?: number } => {
      if (error instanceof WorkspaceGitTimeoutError) {
        return { reason: 'snapshot_timeout_or_aborted' }
      }
      if (error instanceof WorkspaceGitCommandError) {
        if (error.kind === 'output_budget_exceeded') {
          return { reason: 'git_output_budget_exceeded' }
        }
        return {
          reason: fallbackReason,
          ...(error.exitCode !== undefined ? { exitCode: error.exitCode } : {}),
        }
      }
      if (controller.signal.aborted || Date.now() >= deadlineAt) {
        return { reason: 'snapshot_timeout_or_aborted' }
      }
      return { reason: fallbackReason }
    }
    const runScanStep = async (
      args: string[],
      maxOutputBytes: number,
      failureReason: string,
      stderrReason: string,
    ) => {
      const releaseDirUser = isolatedDirLease?.acquire()
      try {
        const res = await workspaceGitBuffer(args, cwd, scanController.signal, {
          trustRoot: verified.topLevel,
          env: isolatedEnv,
          timeoutMs: rem(),
          maxOutputBytes,
          priority: 'background',
          allowNonZero: true,
          onPhysicalExit: releaseDirUser,
        })
        if (res.code !== 0) {
          noteScanFailure(failureReason, res.code)
          return undefined
        }
        if (res.stderr.trim().length > 0) {
          noteScanFailure(stderrReason)
          return undefined
        }
        return res
      } catch (error) {
        const classified = classifyScanError(error, failureReason)
        noteScanFailure(classified.reason, classified.exitCode)
        return undefined
      }
    }

    let indexScanRes: Awaited<ReturnType<typeof workspaceGitBuffer>> | undefined
    let statusRes: Awaited<ReturnType<typeof workspaceGitBuffer>> | undefined
    let diffIndexRes: Awaited<ReturnType<typeof workspaceGitBuffer>> | undefined
    try {
      options?.beforeWorktreeScan?.()
      const settled = await Promise.allSettled([
        runScanStep(
          [...isolatedPrefixArgs, 'ls-files', '-v', '-s', '-z', '--full-name', '--', '.'],
          READ_ONLY_GIT_MODE_SCAN_MAX_BYTES,
          'git_index_scan_failed',
          'git_index_scan_failed',
        ),
        runScanStep(
          [
            ...isolatedPrefixArgs,
            'status',
            '--porcelain=v1',
            '-z',
            '-uall',
            '--no-renames',
            '--ignore-submodules=all',
            '--',
            '.',
          ],
          READ_ONLY_GIT_STATUS_MAX_BYTES,
          'git_status_failed',
          'git_status_stderr_warning',
        ),
        runScanStep(
          [
            ...isolatedPrefixArgs,
            'diff-index',
            '--cached',
            '--raw',
            '--no-renames',
            '--ignore-submodules=all',
            '-z',
            headCommitOid ?? emptyTreeOid,
            '--',
            '.',
          ],
          READ_ONLY_GIT_STATUS_MAX_BYTES,
          'git_diff_index_failed',
          'git_diff_index_failed',
        ),
      ])
      indexScanRes = settled[0].status === 'fulfilled' ? settled[0].value : undefined
      statusRes = settled[1].status === 'fulfilled' ? settled[1].value : undefined
      diffIndexRes = settled[2].status === 'fulfilled' ? settled[2].value : undefined
    } finally {
      controller.signal.removeEventListener('abort', onOuterAbort)
    }

    if (firstScanFailure) {
      return emitUnavailable(firstScanFailure.reason, firstScanFailure.exitCode)
    }
    if (!indexScanRes) {
      return emitUnavailable('git_index_scan_failed')
    }
    const parsedIndexScan = parseScopedIndexScan(indexScanRes.stdout, gitPrefixBytes, depth)
    if (!parsedIndexScan.ok) {
      return emitUnavailable(parsedIndexScan.reason)
    }
    if (!statusRes) {
      return emitUnavailable('git_status_failed')
    }
    if (!diffIndexRes) {
      return emitUnavailable('git_diff_index_failed')
    }

    const parsedIndex = parseDiffIndexCachedRaw(diffIndexRes.stdout, gitPrefixBytes)
    if (!parsedIndex.ok) {
      return emitUnavailable(parsedIndex.reason)
    }

    const rawBuf = statusRes.stdout
    const entries = new Map<
      string,
      { readonly segmentBuffers: Buffer[]; readonly displayPath: string; xy: string }
    >()
    const recordRawEntry = (rawPathBytes: Buffer, xy: string): string | undefined => {
      const normalized = normalizeRepoPathBytes(rawPathBytes, gitPrefixBytes)
      if (!normalized) return 'unprojectable_git_path'
      const pathHash = hashRawPathBytes(normalized.projectRelBytes)
      const existing = entries.get(pathHash)
      if (existing) {
        existing.xy = `${existing.xy}|${xy}`
        return undefined
      }
      if (entries.size >= READ_ONLY_GIT_STATUS_MAX_ENTRIES) {
        return 'dirty_entry_budget_exceeded'
      }
      entries.set(pathHash, {
        segmentBuffers: normalized.segmentBuffers,
        displayPath: normalized.displayPath,
        xy,
      })
      return undefined
    }

    // Include tracked files marked `assume-unchanged` / `skip-worktree` so `git status` cannot
    // silently omit worktree mutations on hidden-flag index entries.
    for (const hiddenPathBytes of parsedIndexScan.scan.hiddenFlagPaths) {
      const err = recordRawEntry(hiddenPathBytes, 'HF')
      if (err) return emitUnavailable(err)
    }

    let cursor = 0
    while (cursor < rawBuf.length) {
      const nul = rawBuf.indexOf(0, cursor)
      if (nul < 0) {
        return emitUnavailable('status_output_truncated')
      }
      const record = rawBuf.subarray(cursor, nul)
      cursor = nul + 1
      if (record.length < 4 || record[2] !== 0x20) {
        return emitUnavailable('status_output_malformed')
      }
      const xy = record.subarray(0, 2).toString('latin1')
      const filePathBytes = record.subarray(3)
      if (xy.includes('R') || xy.includes('C')) {
        const origNul = rawBuf.indexOf(0, cursor)
        if (origNul < 0) {
          return emitUnavailable('status_output_truncated')
        }
        const origBytes = rawBuf.subarray(cursor, origNul)
        cursor = origNul + 1
        const origErr = recordRawEntry(origBytes, `${xy}:orig`)
        if (origErr) return emitUnavailable(origErr)
      }
      const err = recordRawEntry(filePathBytes, xy)
      if (err) return emitUnavailable(err)
    }

    const snapshot = new Map<string, ReadOnlyGitEntry>()
    for (const [pathHash, item] of entries) {
      if (isBudgetExpired(budget)) {
        return emitUnavailable('snapshot_timeout_or_aborted')
      }
      // oxlint-disable-next-line no-await-in-loop -- Bounded <= 512 anchored local stat/hash calls for dirty entries only.
      const sampled = await sampleAnchoredEntryUnderScope(
        cwd,
        expectedRootDev,
        expectedRootIno,
        item.segmentBuffers,
        budget,
      )
      if (sampled.kind === 'unsafe') {
        return emitUnavailable(sampled.reason)
      }
      const indexSignature = parsedIndex.indexSignatures.get(pathHash) ?? ''
      if (sampled.kind === 'present') {
        snapshot.set(pathHash, {
          displayPath: item.displayPath,
          xy: item.xy,
          entryType: sampled.entryType,
          modeBits: sampled.modeBits,
          size: sampled.size,
          digestCoverage: sampled.digestCoverage,
          contentDigest: sampled.contentDigest,
          ...(sampled.metadataFingerprint
            ? { metadataFingerprint: sampled.metadataFingerprint }
            : {}),
          indexSignature,
        })
      } else {
        if (!expectsWorktreeAbsence(item.xy) && item.xy !== 'HF') {
          return emitUnavailable('sampling_drift_enoent')
        }
        snapshot.set(pathHash, {
          displayPath: item.displayPath,
          xy: item.xy,
          entryType: 'absent',
          modeBits: 0,
          size: -1,
          digestCoverage: 'none',
          contentDigest: '',
          indexSignature,
        })
      }
    }

    // Bounded depth-1 submodule audit: capture gitlink OID + independent scoped worktree snapshot
    // for each submodule without discarding normal parent-repo evidence if a submodule is unreadable.
    let submodules: Map<string, ReadOnlyGitSubmoduleEntry> | undefined
    if (parsedIndexScan.scan.gitlinks.length > 0) {
      submodules = new Map()
      for (const gitlink of parsedIndexScan.scan.gitlinks) {
        if (isBudgetExpired(budget)) {
          submodules.set(gitlink.pathHash, {
            displayPath: gitlink.displayPath,
            gitlinkOid: gitlink.gitlinkOid,
            initialized: false,
            unavailableReason: 'snapshot_timeout_or_aborted',
          })
          continue
        }
        // oxlint-disable-next-line no-await-in-loop -- Bounded <= 8 scoped submodule verifications.
        const verifiedSub = await verifySubmoduleDirInScope(cwd, gitlink.segmentBuffers, budget)
        if (!verifiedSub.ok) {
          submodules.set(gitlink.pathHash, {
            displayPath: gitlink.displayPath,
            gitlinkOid: gitlink.gitlinkOid,
            initialized: false,
            unavailableReason: verifiedSub.reason,
          })
          continue
        }
        let hasSubGit = false
        try {
          // oxlint-disable-next-line no-await-in-loop -- Check whether submodule worktree is initialized.
          await lstat(join(verifiedSub.canonicalPath, '.git'), { bigint: true })
          hasSubGit = true
        } catch {
          hasSubGit = false
        }
        if (!hasSubGit) {
          // oxlint-disable-next-line no-await-in-loop -- Bounded 1-entry check via opendir() for uninitialized submodule dir.
          const isEmptyDir = await isDirectoryEmptyBounded(verifiedSub.canonicalPath)
          submodules.set(gitlink.pathHash, {
            displayPath: gitlink.displayPath,
            gitlinkOid: gitlink.gitlinkOid,
            initialized: false,
            ...(isEmptyDir ? {} : { unavailableReason: 'uninitialized_submodule_nonempty' }),
          })
          continue
        }
        // oxlint-disable-next-line no-await-in-loop -- Depth-1 bounded submodule snapshot sharing caller budget and deadline.
        const subSnap = await captureReadOnlyGitSnapshot(
          verifiedSub.canonicalPath,
          controller.signal,
          { depth: depth + 1, deadlineAt, sharedBudget: budget },
        )
        if (subSnap.status === 'captured') {
          submodules.set(gitlink.pathHash, {
            displayPath: gitlink.displayPath,
            gitlinkOid: gitlink.gitlinkOid,
            initialized: true,
            nestedSnapshot: subSnap.snapshot,
          })
        } else {
          submodules.set(gitlink.pathHash, {
            displayPath: gitlink.displayPath,
            gitlinkOid: gitlink.gitlinkOid,
            initialized: true,
            unavailableReason: subSnap.reason,
            ...(subSnap.exitCode !== undefined ? { unavailableExitCode: subSnap.exitCode } : {}),
          })
        }
      }
    }

    // Re-verify registered cwd canonical path, identity, and deadline BEFORE publishing `captured`.
    if (isBudgetExpired(budget)) {
      return emitUnavailable('snapshot_timeout_or_aborted')
    }
    const [postCanonical, postRoot] = await Promise.all([
      realpath(cwd),
      lstat(cwd, { bigint: true }),
    ])
    if (postCanonical !== cwd || postRoot.isSymbolicLink() || !postRoot.isDirectory()) {
      return emitUnavailable('worktree_root_redirected')
    }
    if (postRoot.dev !== expectedRootDev || postRoot.ino !== expectedRootIno) {
      return emitUnavailable('worktree_root_swapped')
    }
    if (rootHandle) {
      const postAnchored = await rootHandle.stat({ bigint: true })
      if (postAnchored.dev !== expectedRootDev || postAnchored.ino !== expectedRootIno) {
        return emitUnavailable('worktree_root_swapped')
      }
    }
    if (isBudgetExpired(budget)) {
      return emitUnavailable('snapshot_timeout_or_aborted')
    }

    return {
      status: 'captured',
      snapshot: {
        rootDevice: verified.rootDevice,
        rootInode: verified.rootInode,
        headCommitOid,
        subtreeTreeOid,
        entries: snapshot,
        ...(submodules ? { submodules } : {}),
      },
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : ''
    const exitCode = error instanceof WorkspaceGitCommandError ? error.exitCode : undefined
    const reason =
      error instanceof WorkspaceGitTimeoutError
        ? 'snapshot_timeout_or_aborted'
        : error instanceof WorkspaceGitCommandError && error.kind === 'output_budget_exceeded'
          ? 'git_output_budget_exceeded'
          : /redirected/i.test(msg)
            ? 'worktree_root_redirected'
            : controller.signal.aborted || Date.now() >= deadlineAt
              ? 'snapshot_timeout_or_aborted'
              : 'snapshot_failed'
    return emitUnavailable(reason, exitCode)
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
    await Promise.all([
      rootHandle?.close().catch(() => undefined),
      isolatedDirLease ? isolatedDirLease.releaseOwner() : Promise.resolve(),
    ])
  }
}

function snapshotHasMetadataOnlyEntry(snapshot: ReadOnlyGitSnapshot): boolean {
  for (const entry of snapshot.entries.values()) {
    if (entry.digestCoverage === 'metadata_only') return true
  }
  return false
}

/**
 * Computes exact distinct changed path identities (`pathHashes` + `totalCount`) and a bounded
 * display sample (`paths`, up to 32) between `before` and `after` snapshots taken on the exact
 * same verified project root `(rootDevice, rootInode)` and comparable HEAD project subtree
 * (`subtreeTreeOid`).
 */
export function diffReadOnlyGitSnapshots(
  before: ReadOnlyGitSnapshot,
  after: ReadOnlyGitSnapshot,
): ReadOnlyGitAuditOutcome {
  if (before.rootDevice !== after.rootDevice || before.rootInode !== after.rootInode) {
    return { status: 'unavailable', reason: 'worktree_root_changed', stage: 'final' }
  }
  if (before.subtreeTreeOid !== after.subtreeTreeOid) {
    return { status: 'unavailable', reason: 'head_subtree_changed', stage: 'final' }
  }
  const entryAuditGapReason =
    snapshotHasMetadataOnlyEntry(before) || snapshotHasMetadataOnlyEntry(after)
      ? 'dirty_file_read_budget_exceeded'
      : undefined
  const changed = new Map<string, string>()
  for (const [pathHash, afterEntry] of after.entries) {
    const beforeEntry = before.entries.get(pathHash)
    if (
      !beforeEntry ||
      beforeEntry.xy !== afterEntry.xy ||
      beforeEntry.entryType !== afterEntry.entryType ||
      beforeEntry.modeBits !== afterEntry.modeBits ||
      beforeEntry.size !== afterEntry.size ||
      beforeEntry.indexSignature !== afterEntry.indexSignature
    ) {
      changed.set(pathHash, afterEntry.displayPath)
      continue
    }
    const beforeCoverage = beforeEntry.digestCoverage
    const afterCoverage = afterEntry.digestCoverage
    if (beforeCoverage === 'hashed' && afterCoverage === 'hashed') {
      if (beforeEntry.contentDigest !== afterEntry.contentDigest) {
        changed.set(pathHash, afterEntry.displayPath)
      }
      continue
    }
    if (beforeCoverage === 'metadata_only' || afterCoverage === 'metadata_only') {
      if (
        beforeEntry.metadataFingerprint &&
        afterEntry.metadataFingerprint &&
        beforeEntry.metadataFingerprint !== afterEntry.metadataFingerprint
      ) {
        changed.set(pathHash, afterEntry.displayPath)
      }
    }
  }
  for (const [pathHash, beforeEntry] of before.entries) {
    if (!after.entries.has(pathHash)) {
      changed.set(pathHash, beforeEntry.displayPath)
    }
  }
  const beforeSubmodules = before.submodules
  const afterSubmodules = after.submodules
  let submoduleUnavailableReason: string | undefined
  let submoduleUnavailableExitCode: number | undefined
  const noteSubmoduleGap = (reason: string | undefined, exitCode?: number): void => {
    if (!reason || submoduleUnavailableReason !== undefined) return
    submoduleUnavailableReason = reason
    submoduleUnavailableExitCode = exitCode
  }
  if (beforeSubmodules || afterSubmodules) {
    const subKeys = new Set<string>([
      ...(beforeSubmodules?.keys() ?? []),
      ...(afterSubmodules?.keys() ?? []),
    ])
    for (const subKey of subKeys) {
      const prevSub = beforeSubmodules?.get(subKey)
      const nextSub = afterSubmodules?.get(subKey)
      if (!prevSub || !nextSub) {
        const entry = nextSub ?? prevSub!
        changed.set(subKey, entry.displayPath)
        if (entry.unavailableReason) {
          noteSubmoduleGap(entry.unavailableReason, entry.unavailableExitCode)
        } else if (entry.nestedSnapshot && snapshotHasMetadataOnlyEntry(entry.nestedSnapshot)) {
          noteSubmoduleGap('dirty_file_read_budget_exceeded')
        }
        continue
      }
      if (
        prevSub.gitlinkOid !== nextSub.gitlinkOid ||
        prevSub.initialized !== nextSub.initialized
      ) {
        changed.set(subKey, nextSub.displayPath)
        if (nextSub.unavailableReason) {
          noteSubmoduleGap(nextSub.unavailableReason, nextSub.unavailableExitCode)
        } else if (prevSub.unavailableReason) {
          noteSubmoduleGap(prevSub.unavailableReason, prevSub.unavailableExitCode)
        } else if (
          (prevSub.nestedSnapshot && snapshotHasMetadataOnlyEntry(prevSub.nestedSnapshot)) ||
          (nextSub.nestedSnapshot && snapshotHasMetadataOnlyEntry(nextSub.nestedSnapshot))
        ) {
          noteSubmoduleGap('dirty_file_read_budget_exceeded')
        }
        continue
      }
      if (prevSub.nestedSnapshot && nextSub.nestedSnapshot) {
        if (prevSub.nestedSnapshot.headCommitOid !== nextSub.nestedSnapshot.headCommitOid) {
          changed.set(subKey, nextSub.displayPath)
          if (
            snapshotHasMetadataOnlyEntry(prevSub.nestedSnapshot) ||
            snapshotHasMetadataOnlyEntry(nextSub.nestedSnapshot)
          ) {
            noteSubmoduleGap('dirty_file_read_budget_exceeded')
          }
          continue
        }
        const subDiff = diffReadOnlyGitSnapshots(prevSub.nestedSnapshot, nextSub.nestedSnapshot)
        if (
          subDiff.status === 'modified' ||
          (subDiff.status === 'unavailable' && subDiff.reason === 'head_subtree_changed')
        ) {
          changed.set(subKey, nextSub.displayPath)
          if (subDiff.status === 'modified' && subDiff.diff.auditGapReason) {
            noteSubmoduleGap(subDiff.diff.auditGapReason, subDiff.diff.auditGapExitCode)
          } else if (
            subDiff.status === 'unavailable' &&
            (snapshotHasMetadataOnlyEntry(prevSub.nestedSnapshot) ||
              snapshotHasMetadataOnlyEntry(nextSub.nestedSnapshot))
          ) {
            noteSubmoduleGap('dirty_file_read_budget_exceeded')
          }
        } else if (subDiff.status === 'unavailable') {
          noteSubmoduleGap(`submodule_${subDiff.reason}`, subDiff.exitCode)
        }
      } else if (nextSub.unavailableReason) {
        noteSubmoduleGap(nextSub.unavailableReason, nextSub.unavailableExitCode)
      } else if (prevSub.unavailableReason) {
        noteSubmoduleGap(prevSub.unavailableReason, prevSub.unavailableExitCode)
      }
    }
  }
  const effectiveAuditGapReason = entryAuditGapReason ?? submoduleUnavailableReason
  const effectiveAuditGapExitCode =
    entryAuditGapReason !== undefined ? undefined : submoduleUnavailableExitCode
  const pathHashes = [...changed.keys()].toSorted()
  if (pathHashes.length === 0) {
    if (effectiveAuditGapReason) {
      return {
        status: 'unavailable',
        reason: effectiveAuditGapReason,
        stage: 'final',
        ...(effectiveAuditGapExitCode !== undefined ? { exitCode: effectiveAuditGapExitCode } : {}),
      }
    }
    return { status: 'clean' }
  }
  const paths = [...changed.values()].toSorted().slice(0, MAX_DISPLAY_MODIFIED_PATHS)
  return {
    status: 'modified',
    diff: {
      paths,
      pathHashes,
      totalCount: pathHashes.length,
      ...(effectiveAuditGapReason ? { auditGapReason: effectiveAuditGapReason } : {}),
      ...(effectiveAuditGapExitCode !== undefined
        ? { auditGapExitCode: effectiveAuditGapExitCode }
        : {}),
    },
  }
}

export function recordReadOnlyAuditDiagnostic(
  run: Pick<AgentRun, 'id' | 'sessionId' | 'agentId'>,
  stage: 'baseline' | 'final',
  reason: string,
  exitCode?: number,
): void {
  if (reason === 'snapshot_aborted') return
  const safeReason = /^[a-z0-9_]{1,64}$/u.test(reason) ? reason : 'snapshot_failed'
  recordDiagnostic({
    operation: 'delegation',
    phase: safeReason === 'snapshot_timeout_or_aborted' ? 'timeout' : 'failed',
    level: 'warn',
    scope: 'run',
    delegationStage: 'readonly_audit',
    readonlyAuditStage: stage,
    readonlyAuditReason: safeReason,
    sessionId: run.sessionId,
    runId: run.id,
    agentId: run.agentId,
    ...(exitCode !== undefined ? { exitCode } : {}),
  })
}

export async function computeReadOnlyGitAuditOutcome(entry: {
  readonly cwd: string
  readonly baseline: ReadOnlyGitSnapshotResult
}): Promise<ReadOnlyGitAuditOutcome> {
  if (entry.baseline.status === 'unavailable') {
    return {
      status: 'unavailable',
      reason: entry.baseline.reason,
      stage: 'baseline',
      ...(entry.baseline.exitCode !== undefined ? { exitCode: entry.baseline.exitCode } : {}),
    }
  }
  const after = await captureReadOnlyGitSnapshot(entry.cwd).catch(
    (): ReadOnlyGitSnapshotResult => ({ status: 'unavailable', reason: 'snapshot_failed' }),
  )
  return after.status === 'unavailable'
    ? {
        status: 'unavailable',
        reason: after.reason,
        stage: 'final',
        ...(after.exitCode !== undefined ? { exitCode: after.exitCode } : {}),
      }
    : diffReadOnlyGitSnapshots(entry.baseline.snapshot, after.snapshot)
}

export async function awaitOverlappingReadOnlyAuditEntries(
  entries: Iterable<{
    readonly promise: Promise<void>
    readonly readOnlyAudit: boolean
    readonly canonicalCwd?: string | undefined
  }>,
  canonicalRoot: string,
  signal?: AbortSignal,
): Promise<void> {
  const overlapping: Promise<void>[] = []
  for (const entry of entries) {
    if (!entry.readOnlyAudit || !entry.canonicalCwd) continue
    if (rootsOverlap(entry.canonicalCwd, canonicalRoot)) {
      overlapping.push(entry.promise.catch(() => undefined))
    }
  }
  if (!overlapping.length) return
  if (!signal) {
    await Promise.all(overlapping)
    return
  }
  signal.throwIfAborted()
  let onAbort: (() => void) | undefined
  try {
    await Promise.race([
      Promise.all(overlapping),
      new Promise<never>((_resolve, reject) => {
        onAbort = () =>
          reject(signal.reason ?? new Error('Aborted while awaiting read-only audit.'))
        signal.addEventListener('abort', onAbort, { once: true })
      }),
    ])
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort)
  }
}

export function resolvePostCheckReadOnlyAuditOutcome(
  audit: ReadOnlyGitAuditOutcome,
  options: {
    readonly overlappedAfter: boolean
    readonly nativeEffectsState?: AgentRun['nativeEffectsState'] | undefined
  },
): ReadOnlyGitAuditOutcome {
  if (options.overlappedAfter) {
    return { status: 'unavailable', reason: 'concurrent_write_overlap', stage: 'final' }
  }
  if (
    audit.status === 'clean' &&
    (options.nativeEffectsState === 'unknown' || options.nativeEffectsState === 'pending')
  ) {
    return {
      status: 'unavailable',
      reason:
        options.nativeEffectsState === 'unknown'
          ? 'native_effects_unknown'
          : 'native_effects_pending',
      stage: 'final',
    }
  }
  return audit
}

export function recordReadOnlyGitAuditOutcomeDiagnostics(
  run: Pick<AgentRun, 'id' | 'sessionId' | 'agentId'>,
  audit: Exclude<ReadOnlyGitAuditOutcome, { readonly status: 'clean' }>,
  baselineUnavailable: boolean,
): void {
  if (audit.status === 'unavailable' && !baselineUnavailable) {
    recordReadOnlyAuditDiagnostic(run, audit.stage, audit.reason, audit.exitCode)
  } else if (audit.status === 'modified' && audit.diff.auditGapReason) {
    recordReadOnlyAuditDiagnostic(
      run,
      'final',
      audit.diff.auditGapReason,
      audit.diff.auditGapExitCode,
    )
  }
}

export async function captureReadOnlyGitBaseline(
  run: Pick<AgentRun, 'id' | 'sessionId' | 'agentId'>,
  cwd: string,
  signal: AbortSignal,
): Promise<ReadOnlyGitSnapshotResult> {
  const baseline = await captureReadOnlyGitSnapshot(cwd, signal).catch(
    (): ReadOnlyGitSnapshotResult => ({ status: 'unavailable', reason: 'snapshot_failed' }),
  )
  if (baseline.status === 'unavailable') {
    recordReadOnlyAuditDiagnostic(run, 'baseline', baseline.reason, baseline.exitCode)
  }
  return baseline
}

export function hasOverlappingPathEntry(
  entries: ReadonlyMap<string, string>,
  canonicalRoot: string,
  ignoreKey?: string,
): boolean {
  for (const [key, entryRoot] of entries.entries()) {
    if (key !== ignoreKey && rootsOverlap(entryRoot, canonicalRoot)) return true
  }
  return false
}

export function setBoundedMapEntry<K, V>(
  map: Map<K, V>,
  maxEntries: number,
  key: K,
  value: V,
  isProtectedKey?: (candidateKey: K) => boolean,
): boolean {
  if (map.size >= maxEntries && !map.has(key)) {
    let evictKey: K | undefined
    for (const candidate of map.keys()) {
      if (!isProtectedKey || !isProtectedKey(candidate)) {
        evictKey = candidate
        break
      }
    }
    if (evictKey === undefined) return false
    map.delete(evictKey)
  }
  map.set(key, value)
  return true
}

export interface ReadOnlyGitAuditEntry {
  readonly cwd: string
  readonly canonicalCwd: string
  baseline?: ReadOnlyGitSnapshotResult | undefined
  concurrentWriteOverlapped: boolean
  completion?: ReadOnlyGitSnapshotResult | undefined
  computedAudit?: ReadOnlyGitAuditOutcome | undefined
}

export function markOverlappingReadOnlyAudits(
  audits: Iterable<ReadOnlyGitAuditEntry>,
  canonicalWriteRoot: string,
): void {
  for (const entry of audits) {
    if (rootsOverlap(entry.canonicalCwd, canonicalWriteRoot)) {
      entry.concurrentWriteOverlapped = true
    }
  }
}

export async function evaluateReadOnlyGitAuditEntry(
  entry: ReadOnlyGitAuditEntry,
  baseline: ReadOnlyGitSnapshotResult,
  activeWriteCheckouts: ReadonlyMap<string, string>,
  runId: string,
  readNativeEffectsState: () => AgentRun['nativeEffectsState'] | undefined,
): Promise<ReadOnlyGitAuditOutcome> {
  if (entry.computedAudit) return entry.computedAudit
  if (baseline.status === 'unavailable') {
    const baselineAudit: ReadOnlyGitAuditOutcome = {
      status: 'unavailable',
      reason: baseline.reason,
      stage: 'baseline',
      ...(baseline.exitCode !== undefined ? { exitCode: baseline.exitCode } : {}),
    }
    entry.computedAudit = baselineAudit
    return baselineAudit
  }
  const overlappedBefore =
    entry.concurrentWriteOverlapped ||
    hasOverlappingPathEntry(activeWriteCheckouts, entry.canonicalCwd, runId)
  const rawAudit: ReadOnlyGitAuditOutcome = overlappedBefore
    ? { status: 'unavailable', reason: 'concurrent_write_overlap', stage: 'final' }
    : entry.completion?.status === 'captured'
      ? diffReadOnlyGitSnapshots(baseline.snapshot, entry.completion.snapshot)
      : await computeReadOnlyGitAuditOutcome({ cwd: entry.cwd, baseline })
  const audit = resolvePostCheckReadOnlyAuditOutcome(rawAudit, {
    overlappedAfter:
      !overlappedBefore &&
      (entry.concurrentWriteOverlapped ||
        hasOverlappingPathEntry(activeWriteCheckouts, entry.canonicalCwd, runId)),
    nativeEffectsState: rawAudit.status === 'clean' ? readNativeEffectsState() : undefined,
  })
  entry.computedAudit = audit
  return audit
}

export function persistReadOnlyGitAuditOutcome<TPatch>(
  conversations: {
    recordReadOnlyGitAuditResult: (input: {
      sessionId: string
      runId: string
      outcome:
        | { readonly status: 'clean' }
        | ReturnType<typeof toReadOnlyGitAuditPersistenceOutcome>
      delegationId?: string | undefined
    }) => TPatch | undefined
    getRoleDelegation: (id: string) => { status: string } | undefined
    recordReadOnlyGitAuditUnavailable: (input: {
      sessionId: string
      runId: string
      reason: string
      stage: 'baseline' | 'final'
      delegationId?: string | undefined
    }) => TPatch | undefined
  },
  publishIfOpen: (patch: TPatch) => void,
  settledAudits: Map<string, ReadOnlyGitAuditOutcome>,
  run: Pick<AgentRun, 'id' | 'sessionId' | 'agentId' | 'delegationId' | 'roleId'>,
  leadRoleId: string,
  audit: ReadOnlyGitAuditOutcome,
  baselineUnavailable: boolean,
): void {
  const delegationId = run.delegationId ?? undefined
  if (audit.status === 'clean') {
    const cleanPatch = conversations.recordReadOnlyGitAuditResult({
      sessionId: run.sessionId,
      runId: run.id,
      outcome: { status: 'clean' },
      delegationId,
    })
    if (cleanPatch) publishIfOpen(cleanPatch)
    return
  }
  recordReadOnlyGitAuditOutcomeDiagnostics(run, audit, baselineUnavailable)
  const persistedPatch = conversations.recordReadOnlyGitAuditResult({
    sessionId: run.sessionId,
    runId: run.id,
    outcome: toReadOnlyGitAuditPersistenceOutcome(audit),
    delegationId,
  })
  if (persistedPatch) publishIfOpen(persistedPatch)
  const isSpecialistDelegation = Boolean(
    run.delegationId && (run.roleId ?? leadRoleId) !== leadRoleId,
  )
  if (
    isSpecialistDelegation &&
    conversations.getRoleDelegation(run.delegationId!)?.status !== 'cancelled'
  ) {
    setBoundedMapEntry(settledAudits, 64, run.id, audit)
    return
  }
  if (audit.status === 'unavailable') {
    const patch = conversations.recordReadOnlyGitAuditUnavailable({
      sessionId: run.sessionId,
      runId: run.id,
      reason: audit.reason,
      stage: audit.stage,
      ...(isSpecialistDelegation ? { delegationId: run.delegationId! } : {}),
    })
    if (patch) publishIfOpen(patch)
  }
}

export async function finalizeReadOnlyGitSnapshotEntry<TPatch>(options: {
  readonly snapshots: Map<string, ReadOnlyGitAuditEntry>
  readonly activeWriteCheckouts: ReadonlyMap<string, string>
  readonly settledAudits: Map<string, ReadOnlyGitAuditOutcome>
  readonly conversations: Parameters<typeof persistReadOnlyGitAuditOutcome<TPatch>>[0] & {
    findRun(
      runId: string,
    ): Pick<AgentRun, 'nativeEffectsState' | 'dispatchPhase' | 'nativeEffectsReason'> | undefined
  }
  readonly publishIfOpen: (patch: TPatch) => void
  readonly run: AgentRun
  readonly leadRoleId: string
  readonly isClosedWithoutDrain: () => boolean
}): Promise<void> {
  const entry = options.snapshots.get(options.run.id)
  if (!entry) return
  if (!entry.baseline) {
    options.snapshots.delete(options.run.id)
    return
  }
  if (options.isClosedWithoutDrain()) return
  const latestRun = options.conversations.findRun(options.run.id)
  if (
    latestRun &&
    latestRun.nativeEffectsState === 'not_dispatched' &&
    (latestRun.dispatchPhase === 'rejected' || latestRun.dispatchPhase === 'not_sent') &&
    (latestRun.nativeEffectsReason === 'native_turn_not_started' ||
      latestRun.nativeEffectsReason === 'workflow_input_withheld')
  ) {
    options.snapshots.delete(options.run.id)
    return
  }
  const baselineUnavailable = entry.baseline.status === 'unavailable'
  const audit = await evaluateReadOnlyGitAuditEntry(
    entry,
    entry.baseline,
    options.activeWriteCheckouts,
    options.run.id,
    () => options.conversations.findRun(options.run.id)?.nativeEffectsState,
  )
  if (options.isClosedWithoutDrain()) return
  persistReadOnlyGitAuditOutcome(
    options.conversations,
    options.publishIfOpen,
    options.settledAudits,
    options.run,
    options.leadRoleId,
    audit,
    baselineUnavailable,
  )
  options.snapshots.delete(options.run.id)
}

export function publishWorkspaceChangesFinishResult(options: {
  readonly conversations: {
    recordWorkspaceChanges(summary: NonNullable<AgentRun['workspaceChanges']>): ConversationPatch
    recordWorkspaceRecordingUnavailable(runId: string, reason: string): ConversationPatch
  }
  readonly publishIfOpen: (patch: ConversationPatch) => void
  readonly run: Pick<AgentRun, 'id' | 'workspaceChanges'>
  readonly summary:
    | (NonNullable<AgentRun['workspaceChanges']> & {
        readonly undoUnavailableReason?: string | null | undefined
      })
    | undefined
}): void {
  const { summary, run } = options
  if (!summary) return
  if (
    summary.fileCount > 0 ||
    summary.state === 'recovery_required' ||
    run.workspaceChanges !== undefined
  ) {
    options.publishIfOpen(options.conversations.recordWorkspaceChanges(summary))
  } else if (
    summary.fileCount === 0 &&
    summary.state === 'mixed' &&
    summary.undoUnavailableReason
  ) {
    options.publishIfOpen(
      options.conversations.recordWorkspaceRecordingUnavailable(
        run.id,
        summary.undoUnavailableReason,
      ),
    )
  }
}

export async function prepareReadOnlyGitAuditBaseline(options: {
  readonly snapshots: Map<string, ReadOnlyGitAuditEntry>
  readonly activeWriteCheckouts: ReadonlyMap<string, string>
  readonly conversations: {
    recordReadOnlyGitAuditRequired(input: {
      readonly sessionId: string
      readonly runId: string
      readonly delegationId?: string | undefined
    }): void
    recordReadOnlyGitAuditResult(input: {
      readonly sessionId: string
      readonly runId: string
      readonly outcome: {
        readonly status: 'unavailable'
        readonly reason: string
        readonly stage: 'baseline'
      }
      readonly delegationId?: string | undefined
    }): ConversationPatch | undefined
    recordReadOnlyGitAuditUnavailable(input: {
      readonly sessionId: string
      readonly runId: string
      readonly reason: string
      readonly stage: 'baseline' | 'final'
      readonly delegationId?: string | undefined
    }): ConversationPatch | undefined
  }
  readonly publishIfOpen: (patch: ConversationPatch) => void
  readonly isOwnedAndOpen: () => boolean
  readonly isProtectedSnapshotKey?: ((runId: string) => boolean) | undefined
  readonly run: AgentRun
  readonly cwd: string
  readonly canonicalAuditCwd: string
  readonly signal: AbortSignal
  readonly captureSnapshot?:
    | ((cwd: string, signal: AbortSignal) => Promise<ReadOnlyGitSnapshotResult>)
    | undefined
}): Promise<void> {
  const { snapshots, activeWriteCheckouts, run, cwd, canonicalAuditCwd, signal } = options
  const delegationId = run.delegationId ?? undefined
  const auditEntry: ReadOnlyGitAuditEntry = {
    cwd,
    canonicalCwd: canonicalAuditCwd,
    concurrentWriteOverlapped: hasOverlappingPathEntry(
      activeWriteCheckouts,
      canonicalAuditCwd,
      run.id,
    ),
  }
  const admitted = setBoundedMapEntry(
    snapshots,
    64,
    run.id,
    auditEntry,
    options.isProtectedSnapshotKey,
  )
  if (!admitted) {
    // Hard 64-entry capacity with all existing owners protected: never evict a protected baseline
    // and never silently report clean; persist explicit audit_snapshot_capacity_full instead.
    options.conversations.recordReadOnlyGitAuditRequired({
      sessionId: run.sessionId,
      runId: run.id,
      delegationId,
    })
    const resultPatch = options.conversations.recordReadOnlyGitAuditResult({
      sessionId: run.sessionId,
      runId: run.id,
      outcome: {
        status: 'unavailable',
        reason: 'audit_snapshot_capacity_full',
        stage: 'baseline',
      },
      delegationId,
    })
    if (resultPatch) options.publishIfOpen(resultPatch)
    const unavailablePatch = options.conversations.recordReadOnlyGitAuditUnavailable({
      sessionId: run.sessionId,
      runId: run.id,
      reason: 'audit_snapshot_capacity_full',
      stage: 'baseline',
      delegationId,
    })
    if (unavailablePatch) options.publishIfOpen(unavailablePatch)
    return
  }
  const { captureSnapshot } = options
  const baseline = captureSnapshot
    ? await captureSnapshot(cwd, signal).catch(() => emitUnavailable('snapshot_failed'))
    : await captureReadOnlyGitBaseline(run, cwd, signal)
  if (!options.isOwnedAndOpen() || (captureSnapshot && signal.aborted)) {
    snapshots.delete(run.id)
    return
  }
  if (captureSnapshot && baseline.status === 'unavailable') {
    recordReadOnlyAuditDiagnostic(run, 'baseline', baseline.reason, baseline.exitCode)
  }
  auditEntry.baseline = baseline
  options.conversations.recordReadOnlyGitAuditRequired({
    sessionId: run.sessionId,
    runId: run.id,
    delegationId,
  })
  if (baseline.status === 'unavailable') {
    const baselinePatch = options.conversations.recordReadOnlyGitAuditResult({
      sessionId: run.sessionId,
      runId: run.id,
      outcome: { status: 'unavailable', reason: baseline.reason, stage: 'baseline' },
      delegationId,
    })
    if (baselinePatch) options.publishIfOpen(baselinePatch)
  }
}

export function toReadOnlyGitAuditPersistenceOutcome(
  audit: Exclude<ReadOnlyGitAuditOutcome, { readonly status: 'clean' }>,
):
  | {
      readonly status: 'modified'
      readonly paths: string[]
      readonly pathHashes: string[]
      readonly totalCount: number
      readonly auditGapReason?: string | undefined
    }
  | {
      readonly status: 'unavailable'
      readonly reason: string
      readonly stage: 'baseline' | 'final'
    } {
  return audit.status === 'modified'
    ? {
        status: 'modified',
        paths: audit.diff.paths,
        pathHashes: audit.diff.pathHashes,
        totalCount: audit.diff.totalCount,
        ...(audit.diff.auditGapReason ? { auditGapReason: audit.diff.auditGapReason } : {}),
      }
    : { status: 'unavailable', reason: audit.reason, stage: audit.stage }
}
