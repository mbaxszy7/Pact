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
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  resolveHeadSubtreeOid,
  verifyGitWorktreeRoot,
} from '../../workspace-changes/git-checkpoint-store'
import { isPathInsideRoot, workspaceGitBuffer } from '../../workspace-changes/workspace-git'

const READ_ONLY_GIT_STATUS_TIMEOUT_MS = 4_000
const READ_ONLY_GIT_STATUS_MAX_BYTES = 256 * 1024
const READ_ONLY_GIT_MODE_SCAN_MAX_BYTES = 4 * 1024 * 1024
const READ_ONLY_GIT_EXCLUDE_MAX_BYTES = 64 * 1024
const READ_ONLY_GIT_STATUS_MAX_ENTRIES = 512
const READ_ONLY_GIT_MAX_SUBMODULES = 8
const READ_ONLY_GIT_MAX_PATH_DEPTH = 64
const READ_ONLY_GIT_MAX_FILE_HASH_BYTES = 256 * 1024
const READ_ONLY_GIT_MAX_TOTAL_HASH_BYTES = 4 * 1024 * 1024
const MAX_DISPLAY_MODIFIED_PATHS = 32
const EMPTY_TREE_SHA1 = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'
const EMPTY_TREE_SHA256 = '6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321'
const SLASH_BYTE = 0x2f
const BACKSLASH_BYTE = 0x5c
const SLASH_BUF = Buffer.from([SLASH_BYTE])

export type ReadOnlyGitEntryType = 'file' | 'symlink' | 'other' | 'absent'

export interface ReadOnlyGitEntry {
  /** Injective display projection of the project-relative path (never trimmed). */
  readonly displayPath: string
  /** Combined porcelain v1 XY token(s) for this path (preserves both `D ` and `??` if co-present). */
  readonly xy: string
  readonly entryType: ReadOnlyGitEntryType
  readonly modeBits: number
  readonly size: number
  /** Bounded SHA-256 of raw file bytes (regular file) or raw symlink target bytes (`symlink`). */
  readonly contentDigest: string
  /** Staged index `mode:oid` signature from `diff-index --cached --raw` when staged vs HEAD. */
  readonly indexSignature: string
}

export interface ReadOnlyGitSubmoduleEntry {
  readonly displayPath: string
  readonly gitlinkOid: string
  readonly initialized: boolean
  readonly nestedSnapshot?: ReadOnlyGitSnapshot | undefined
  readonly unavailableReason?: string | undefined
}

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
  | { readonly status: 'unavailable'; readonly reason: string }

export interface ReadOnlyGitDiffResult {
  readonly paths: string[]
  readonly pathHashes: string[]
  readonly totalCount: number
  readonly auditGapReason?: string | undefined
}

export type ReadOnlyGitAuditOutcome =
  | { readonly status: 'clean' }
  | { readonly status: 'modified'; readonly diff: ReadOnlyGitDiffResult }
  | {
      readonly status: 'unavailable'
      readonly reason: string
      readonly stage: 'baseline' | 'final'
    }

interface SamplingBudget {
  readonly signal: AbortSignal
  readonly deadlineAt: number
  totalHashedBytes: number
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
      readonly contentDigest: string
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
      readonly modeBits: number
      readonly size: number
      readonly contentDigest: string
    }
  | { readonly ok: false; readonly reason: string }
> {
  if (isBudgetExpired(budget)) return { ok: false, reason: 'snapshot_timeout_or_aborted' }
  if (expectedStat.size > BigInt(READ_ONLY_GIT_MAX_FILE_HASH_BYTES)) {
    return { ok: false, reason: 'dirty_file_read_budget_exceeded' }
  }
  const expectedSize = Number(expectedStat.size)
  if (budget.totalHashedBytes + expectedSize > READ_ONLY_GIT_MAX_TOTAL_HASH_BYTES) {
    return { ok: false, reason: 'dirty_file_read_budget_exceeded' }
  }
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
    if (preStat.size > BigInt(READ_ONLY_GIT_MAX_FILE_HASH_BYTES)) {
      return { ok: false, reason: 'dirty_file_read_budget_exceeded' }
    }
    const maxRead = READ_ONLY_GIT_MAX_FILE_HASH_BYTES + 1
    const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, maxRead))
    const hasher = createHash('sha256')
    let totalRead = 0
    while (true) {
      if (isBudgetExpired(budget)) return { ok: false, reason: 'snapshot_timeout_or_aborted' }
      const remaining = maxRead - totalRead
      if (remaining <= 0) return { ok: false, reason: 'dirty_file_read_budget_exceeded' }
      // oxlint-disable-next-line no-await-in-loop -- Bounded chunked read capped at 256 KiB per file.
      const { bytesRead } = await fh.read(chunk, 0, Math.min(chunk.length, remaining), null)
      if (bytesRead === 0) break
      totalRead += bytesRead
      if (totalRead > READ_ONLY_GIT_MAX_FILE_HASH_BYTES) {
        return { ok: false, reason: 'dirty_file_read_budget_exceeded' }
      }
      if (budget.totalHashedBytes + totalRead > READ_ONLY_GIT_MAX_TOTAL_HASH_BYTES) {
        return { ok: false, reason: 'dirty_file_read_budget_exceeded' }
      }
      hasher.update(chunk.subarray(0, bytesRead))
    }
    const postStat = await fh.stat({ bigint: true })
    if (
      !postStat.isFile() ||
      !sameFsObject(preStat, postStat) ||
      postStat.size !== preStat.size ||
      postStat.mtimeNs !== preStat.mtimeNs ||
      BigInt(totalRead) !== postStat.size
    ) {
      return { ok: false, reason: 'file_mutated_during_read' }
    }
    budget.totalHashedBytes += totalRead
    return {
      ok: true,
      modeBits: Number(postStat.mode & 0o777n),
      size: totalRead,
      contentDigest: hasher.digest('hex'),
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
            const digest = createHash('sha256').update(target).digest('hex')
            result = {
              kind: 'present',
              entryType: 'symlink',
              modeBits: 0,
              size: target.length,
              contentDigest: digest,
            }
          } else if (named.isFile()) {
            // oxlint-disable-next-line no-await-in-loop -- Bounded raw content hash.
            const hashed = await hashBoundedRegularFile(nextPath, named, budget)
            if (!hashed.ok) return { kind: 'unsafe', reason: hashed.reason }
            result = {
              kind: 'present',
              entryType: 'file',
              modeBits: hashed.modeBits,
              size: hashed.size,
              contentDigest: hashed.contentDigest,
            }
          } else {
            result = {
              kind: 'present',
              entryType: 'other',
              modeBits: Number(named.mode & 0o777n),
              size: Number(named.size),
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
          const digest = createHash('sha256').update(target).digest('hex')
          result = {
            kind: 'present',
            entryType: 'symlink',
            modeBits: 0,
            size: target.length,
            contentDigest: digest,
          }
        } else if (named.isFile()) {
          // oxlint-disable-next-line no-await-in-loop -- Bounded raw content hash with O_NOFOLLOW | O_NONBLOCK + fstat verification.
          const hashed = await hashBoundedRegularFile(nextBuf, named, budget)
          if (!hashed.ok) return { kind: 'unsafe', reason: hashed.reason }
          result = {
            kind: 'present',
            entryType: 'file',
            modeBits: hashed.modeBits,
            size: hashed.size,
            contentDigest: hashed.contentDigest,
          }
        } else {
          result = {
            kind: 'present',
            entryType: 'other',
            modeBits: Number(named.mode & 0o777n),
            size: Number(named.size),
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

export async function captureReadOnlyGitSnapshot(
  cwd: string,
  signal?: AbortSignal,
  options?: {
    readonly depth?: number | undefined
    readonly deadlineAt?: number | undefined
    readonly sharedBudget?: SamplingBudget | undefined
  },
): Promise<ReadOnlyGitSnapshotResult> {
  if (signal?.aborted) return { status: 'unavailable', reason: 'snapshot_aborted' }
  const depth = options?.depth ?? 0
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
  let isolatedGitDir: string | undefined
  let isolatedGitDirStat: BigIntStats | undefined
  try {
    // Bind pre-check directly to the caller's registered `cwd` before invoking Git.
    const [preRootStat, preCanonical] = await Promise.all([
      lstat(cwd, { bigint: true }),
      realpath(cwd),
    ])
    if (preRootStat.isSymbolicLink() || !preRootStat.isDirectory() || preCanonical !== cwd) {
      return { status: 'unavailable', reason: 'worktree_root_redirected' }
    }
    const verified = await verifyGitWorktreeRoot(cwd, controller.signal, {
      allowSubdirectory: true,
      requireCanonicalMatch: true,
    })
    if (verified.scopeRoot !== cwd) {
      return { status: 'unavailable', reason: 'worktree_root_redirected' }
    }
    const expectedRootDev = BigInt(verified.rootDevice)
    const expectedRootIno = BigInt(verified.rootInode)
    if (preRootStat.dev !== expectedRootDev || preRootStat.ino !== expectedRootIno) {
      return { status: 'unavailable', reason: 'worktree_root_identity_mismatch' }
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
        return { status: 'unavailable', reason: 'worktree_root_identity_mismatch' }
      }
    }

    const rem = (): number => Math.max(250, deadlineAt - Date.now())
    if (isBudgetExpired(budget)) {
      return { status: 'unavailable', reason: 'snapshot_timeout_or_aborted' }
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
          allowedExitCodes: [0],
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
      return { status: 'unavailable', reason: 'git_metadata_failed' }
    }
    const metaLines = metaRes.stdout.toString('binary').split(/\r?\n/u)
    const gitPrefixBinary = metaLines[0] ?? ''
    const objectFormat = (metaLines[1] ?? '').trim()
    if (objectFormat !== 'sha1' && objectFormat !== 'sha256') {
      return { status: 'unavailable', reason: 'unsupported_git_object_format' }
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
      return { status: 'unavailable', reason: 'snapshot_timeout_or_aborted' }
    }

    // Verify system temp directory is strictly outside the audited worktree and Git metadata
    // BEFORE creating any ephemeral directory or file.
    const canonicalTmp = await realpath(tmpdir())
    if (
      isPathInsideRoot(canonicalTmp, verified.topLevel) ||
      isPathInsideRoot(canonicalTmp, verified.gitDir) ||
      isPathInsideRoot(canonicalTmp, verified.gitCommonDir)
    ) {
      return { status: 'unavailable', reason: 'temp_dir_inside_repo' }
    }

    // Always enable Git executable-bit tracking on POSIX regardless of repo core.filemode.
    if (process.platform !== 'win32') {
      safeConfig.set('filemode', 'true')
    }

    // Build ephemeral immutable GIT_DIR so repo `.git/config`, `.git/config.worktree`, and
    // `.git/info/attributes` are NEVER opened by status / diff-index / ls-files.
    isolatedGitDir = await mkdtemp(join(canonicalTmp, 'pact-ro-git-'))
    isolatedGitDirStat = await lstat(isolatedGitDir, { bigint: true })
    await mkdir(join(isolatedGitDir, 'refs'), { recursive: true, mode: 0o700 })
    const configLines = [
      '[core]',
      `\trepositoryformatversion = ${objectFormat === 'sha256' ? '1' : '0'}`,
      '\tbare = false',
      ...Array.from(safeConfig.entries()).map(([k, v]) => `\t${k} = ${v}`),
      ...(objectFormat === 'sha256' ? ['[extensions]', '\tobjectformat = sha256'] : []),
      '',
    ]
    await Promise.all([
      writeFile(
        join(isolatedGitDir, 'HEAD'),
        headCommitOid ? `${headCommitOid}\n` : 'ref: refs/heads/__pact_unborn__\n',
        { mode: 0o600 },
      ),
      writeFile(join(isolatedGitDir, 'config'), configLines.join('\n'), { mode: 0o600 }),
      copyBoundedInfoExclude(verified.gitCommonDir, isolatedGitDir, budget),
    ])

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
      return { status: 'unavailable', reason: 'snapshot_timeout_or_aborted' }
    }

    const [indexScanRes, statusRes, diffIndexRes] = await Promise.all([
      workspaceGitBuffer(
        [...isolatedPrefixArgs, 'ls-files', '-v', '-s', '-z', '--full-name', '--', '.'],
        cwd,
        controller.signal,
        {
          trustRoot: verified.topLevel,
          env: isolatedEnv,
          timeoutMs: rem(),
          maxOutputBytes: READ_ONLY_GIT_MODE_SCAN_MAX_BYTES,
          priority: 'background',
          allowedExitCodes: [0],
        },
      ),
      workspaceGitBuffer(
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
        cwd,
        controller.signal,
        {
          trustRoot: verified.topLevel,
          env: isolatedEnv,
          timeoutMs: rem(),
          maxOutputBytes: READ_ONLY_GIT_STATUS_MAX_BYTES,
          priority: 'background',
          allowedExitCodes: [0],
        },
      ),
      workspaceGitBuffer(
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
        cwd,
        controller.signal,
        {
          trustRoot: verified.topLevel,
          env: isolatedEnv,
          timeoutMs: rem(),
          maxOutputBytes: READ_ONLY_GIT_STATUS_MAX_BYTES,
          priority: 'background',
          allowedExitCodes: [0],
        },
      ),
    ])

    if (indexScanRes.code !== 0 || indexScanRes.stderr.trim().length > 0) {
      return { status: 'unavailable', reason: 'git_index_scan_failed' }
    }
    const parsedIndexScan = parseScopedIndexScan(indexScanRes.stdout, gitPrefixBytes, depth)
    if (!parsedIndexScan.ok) {
      return { status: 'unavailable', reason: parsedIndexScan.reason }
    }
    if (statusRes.code !== 0) {
      return { status: 'unavailable', reason: 'git_status_failed' }
    }
    if (statusRes.stderr.trim().length > 0) {
      return { status: 'unavailable', reason: 'git_status_stderr_warning' }
    }
    if (diffIndexRes.code !== 0 || diffIndexRes.stderr.trim().length > 0) {
      return { status: 'unavailable', reason: 'git_diff_index_failed' }
    }

    const parsedIndex = parseDiffIndexCachedRaw(diffIndexRes.stdout, gitPrefixBytes)
    if (!parsedIndex.ok) {
      return { status: 'unavailable', reason: parsedIndex.reason }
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
      if (err) return { status: 'unavailable', reason: err }
    }

    let cursor = 0
    while (cursor < rawBuf.length) {
      const nul = rawBuf.indexOf(0, cursor)
      if (nul < 0) {
        return { status: 'unavailable', reason: 'status_output_truncated' }
      }
      const record = rawBuf.subarray(cursor, nul)
      cursor = nul + 1
      if (record.length < 4 || record[2] !== 0x20) {
        return { status: 'unavailable', reason: 'status_output_malformed' }
      }
      const xy = record.subarray(0, 2).toString('latin1')
      const filePathBytes = record.subarray(3)
      if (xy.includes('R') || xy.includes('C')) {
        const origNul = rawBuf.indexOf(0, cursor)
        if (origNul < 0) {
          return { status: 'unavailable', reason: 'status_output_truncated' }
        }
        const origBytes = rawBuf.subarray(cursor, origNul)
        cursor = origNul + 1
        const origErr = recordRawEntry(origBytes, `${xy}:orig`)
        if (origErr) return { status: 'unavailable', reason: origErr }
      }
      const err = recordRawEntry(filePathBytes, xy)
      if (err) return { status: 'unavailable', reason: err }
    }

    const snapshot = new Map<string, ReadOnlyGitEntry>()
    for (const [pathHash, item] of entries) {
      if (isBudgetExpired(budget)) {
        return { status: 'unavailable', reason: 'snapshot_timeout_or_aborted' }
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
        return { status: 'unavailable', reason: sampled.reason }
      }
      const indexSignature = parsedIndex.indexSignatures.get(pathHash) ?? ''
      if (sampled.kind === 'present') {
        snapshot.set(pathHash, {
          displayPath: item.displayPath,
          xy: item.xy,
          entryType: sampled.entryType,
          modeBits: sampled.modeBits,
          size: sampled.size,
          contentDigest: sampled.contentDigest,
          indexSignature,
        })
      } else {
        if (!expectsWorktreeAbsence(item.xy) && item.xy !== 'HF') {
          return { status: 'unavailable', reason: 'sampling_drift_enoent' }
        }
        snapshot.set(pathHash, {
          displayPath: item.displayPath,
          xy: item.xy,
          entryType: 'absent',
          modeBits: 0,
          size: -1,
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
          })
        }
      }
    }

    // Re-verify registered cwd canonical path, identity, and deadline BEFORE publishing `captured`.
    if (isBudgetExpired(budget)) {
      return { status: 'unavailable', reason: 'snapshot_timeout_or_aborted' }
    }
    const [postCanonical, postRoot] = await Promise.all([
      realpath(cwd),
      lstat(cwd, { bigint: true }),
    ])
    if (postCanonical !== cwd || postRoot.isSymbolicLink() || !postRoot.isDirectory()) {
      return { status: 'unavailable', reason: 'worktree_root_redirected' }
    }
    if (postRoot.dev !== expectedRootDev || postRoot.ino !== expectedRootIno) {
      return { status: 'unavailable', reason: 'worktree_root_swapped' }
    }
    if (rootHandle) {
      const postAnchored = await rootHandle.stat({ bigint: true })
      if (postAnchored.dev !== expectedRootDev || postAnchored.ino !== expectedRootIno) {
        return { status: 'unavailable', reason: 'worktree_root_swapped' }
      }
    }
    if (isBudgetExpired(budget)) {
      return { status: 'unavailable', reason: 'snapshot_timeout_or_aborted' }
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
    const reason = /redirected/i.test(msg)
      ? 'worktree_root_redirected'
      : controller.signal.aborted || Date.now() >= deadlineAt
        ? 'snapshot_timeout_or_aborted'
        : 'snapshot_failed'
    return { status: 'unavailable', reason }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
    await Promise.all([
      rootHandle?.close().catch(() => undefined),
      isolatedGitDir
        ? (async () => {
            try {
              const currentStat = await lstat(isolatedGitDir, { bigint: true })
              if (
                currentStat.isSymbolicLink() ||
                !currentStat.isDirectory() ||
                (isolatedGitDirStat && !sameFsObject(currentStat, isolatedGitDirStat))
              ) {
                return
              }
              await rm(isolatedGitDir, { recursive: true, force: true })
            } catch {
              /* Ignore already-removed temp dir. */
            }
          })()
        : Promise.resolve(),
    ])
  }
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
  const changed = new Map<string, string>()
  for (const [pathHash, afterEntry] of after.entries) {
    const beforeEntry = before.entries.get(pathHash)
    if (
      !beforeEntry ||
      beforeEntry.xy !== afterEntry.xy ||
      beforeEntry.entryType !== afterEntry.entryType ||
      beforeEntry.modeBits !== afterEntry.modeBits ||
      beforeEntry.size !== afterEntry.size ||
      beforeEntry.contentDigest !== afterEntry.contentDigest ||
      beforeEntry.indexSignature !== afterEntry.indexSignature
    ) {
      changed.set(pathHash, afterEntry.displayPath)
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
        continue
      }
      if (
        prevSub.gitlinkOid !== nextSub.gitlinkOid ||
        prevSub.initialized !== nextSub.initialized
      ) {
        changed.set(subKey, nextSub.displayPath)
        continue
      }
      if (prevSub.nestedSnapshot && nextSub.nestedSnapshot) {
        if (prevSub.nestedSnapshot.headCommitOid !== nextSub.nestedSnapshot.headCommitOid) {
          changed.set(subKey, nextSub.displayPath)
          continue
        }
        const subDiff = diffReadOnlyGitSnapshots(prevSub.nestedSnapshot, nextSub.nestedSnapshot)
        if (
          subDiff.status === 'modified' ||
          (subDiff.status === 'unavailable' && subDiff.reason === 'head_subtree_changed')
        ) {
          changed.set(subKey, nextSub.displayPath)
          if (subDiff.status === 'modified' && subDiff.diff.auditGapReason) {
            submoduleUnavailableReason ??= subDiff.diff.auditGapReason
          }
        } else if (subDiff.status === 'unavailable') {
          submoduleUnavailableReason ??= `submodule_${subDiff.reason}`
        }
      } else if (prevSub.unavailableReason || nextSub.unavailableReason) {
        submoduleUnavailableReason ??= nextSub.unavailableReason ?? prevSub.unavailableReason
      }
    }
  }
  const pathHashes = [...changed.keys()].toSorted()
  if (pathHashes.length === 0) {
    if (submoduleUnavailableReason) {
      return { status: 'unavailable', reason: submoduleUnavailableReason, stage: 'final' }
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
      ...(submoduleUnavailableReason ? { auditGapReason: submoduleUnavailableReason } : {}),
    },
  }
}
