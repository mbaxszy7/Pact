import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { link, lstat, open, realpath, unlink, type FileHandle } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative } from 'node:path'

import { claudePlanCheckpointSchema } from '@pact/contracts/claude-plan-checkpoint'
import { nativeForkBoundarySchema, nativeForkWitnessSchema } from '@pact/contracts/native-fork'

import type { NativeForkFileInput } from './native-fork-files'

import { nativeHistoryImageBytes } from './native-image-content'

export const TEXT_BYTES = 8 * 1024 * 1024
export const MAX_BYTES = 32 * 1024 * 1024
export const MAX_RECORDS = 10_000
// Individual records share the aggregate read bound, rather than a smaller message gate.
export const MAX_LINE_BYTES = 32 * 1024 * 1024
export const UUID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu

export type RecordValue = Record<string, unknown>

export interface TranscriptReadOptions {
  readonly allowInterruptedStagingRead?: boolean | undefined
  readonly allowInterruptedStagingRecovery?: boolean | undefined
  readonly expectedCanonicalRoot?: string | undefined
  readonly expectedCanonicalPath?: string | undefined
  readonly expectedRootMismatchMessage?: string | undefined
  readonly expectedPathMismatchMessage?: string | undefined
}

export interface TranscriptReadResult {
  readonly entries: RecordValue[]
  readonly rawHash: string
  readonly rawBytes: number
  readonly imageBytes: number
  readonly rawRecords: number
  readonly lineEnds: number[]
  readonly lineHashes: string[]
  readonly identity: BigIntStats
  readonly canonicalRoot: string
  readonly canonicalPath: string
  readonly originalPath: string
}

export interface SerializedTranscriptOutput {
  readonly text: string
  readonly rawHash: string
  readonly rawBytes: number
  readonly rawRecords: number
}

export interface AtomicForkPublishInput {
  readonly root: string
  readonly canonicalRoot: string
  readonly projectDirectory: string
  readonly canonicalDirectory: string
  readonly directoryIdentity: BigIntStats
  readonly sessionId: string
  readonly entries: readonly RecordValue[]
  readonly preparedOutput?: SerializedTranscriptOutput
}

export interface AtomicForkPublishResult {
  readonly rawHash: string
  readonly rawBytes: number
  readonly rawRecords: number
}

interface VerifiedInterruptedStagingLink {
  readonly dir: string
  readonly dirStat: BigIntStats
  readonly stagingPath: string
  readonly targetStat: BigIntStats
}

export function isObject(value: unknown): value is RecordValue {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function assertObject(value: unknown): RecordValue {
  if (!isObject(value)) throw new Error('Invalid native transcript record.')
  return value
}

export function isNativeForkWorkerInput(value: unknown): value is NativeForkFileInput {
  if (
    !isObject(value) ||
    typeof value.provider !== 'string' ||
    typeof value.action !== 'string' ||
    !['claude', 'codex'].includes(value.provider) ||
    !['prepare', 'fork', 'inspect', 'read', 'read-answer', 'verify-seed', 'exists'].includes(
      value.action,
    )
  )
    return false
  if (value.action === 'exists' && value.provider !== 'claude') return false
  if (
    value.planHook !== undefined &&
    (value.action !== 'read-answer' ||
      !isObject(value.planHook) ||
      typeof value.planHook.id !== 'string' ||
      !value.planHook.id ||
      value.planHook.id.length > 1024 ||
      typeof value.planHook.inputFingerprint !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(value.planHook.inputFingerprint))
  )
    return false
  if (
    value.terminalPlanSubmission !== undefined &&
    (value.provider !== 'claude' ||
      value.action !== 'read-answer' ||
      value.planHook !== undefined ||
      value.includePlan === false ||
      !isObject(value.terminalPlanSubmission) ||
      typeof value.terminalPlanSubmission.id !== 'string' ||
      !value.terminalPlanSubmission.id ||
      value.terminalPlanSubmission.id.length > 1024 ||
      typeof value.terminalPlanSubmission.promptId !== 'string' ||
      !UUID_PATTERN.test(value.terminalPlanSubmission.promptId) ||
      typeof value.terminalPlanSubmission.inputFingerprint !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(value.terminalPlanSubmission.inputFingerprint))
  )
    return false
  if (
    value.terminalPlanRetention !== undefined &&
    (value.provider !== 'claude' ||
      value.action !== 'read-answer' ||
      value.planHook !== undefined ||
      value.terminalPlanSubmission !== undefined ||
      !isObject(value.terminalPlanRetention) ||
      typeof value.terminalPlanRetention.id !== 'string' ||
      !value.terminalPlanRetention.id ||
      value.terminalPlanRetention.id.length > 1024 ||
      typeof value.terminalPlanRetention.promptId !== 'string' ||
      !UUID_PATTERN.test(value.terminalPlanRetention.promptId) ||
      typeof value.terminalPlanRetention.toolName !== 'string' ||
      !/^mcp__.+__retain_current_plan$/u.test(value.terminalPlanRetention.toolName) ||
      value.terminalPlanRetention.toolName.length > 1024 ||
      typeof value.terminalPlanRetention.inputFingerprint !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(value.terminalPlanRetention.inputFingerprint))
  )
    return false
  if (value.includePlan !== undefined && typeof value.includePlan !== 'boolean') return false
  if (
    value.planCheckpoint !== undefined &&
    (value.provider !== 'claude' ||
      value.action !== 'read-answer' ||
      value.includePlan === false ||
      value.terminalPlanRetention !== undefined ||
      !claudePlanCheckpointSchema.safeParse(value.planCheckpoint).success)
  )
    return false
  if (value.planHook && value.includePlan === false) return false
  if (value.action === 'verify-seed') {
    if (
      value.provider !== 'claude' ||
      typeof value.rejectAdditionalWork !== 'boolean' ||
      !Array.isArray(value.expectedSeed) ||
      !value.expectedSeed.length ||
      value.expectedSeed.length > 4096 ||
      !value.expectedSeed.every(
        (entry) =>
          isObject(entry) &&
          typeof entry.id === 'string' &&
          UUID_PATTERN.test(entry.id) &&
          typeof entry.hash === 'string' &&
          /^[a-f0-9]{64}$/u.test(entry.hash) &&
          Number.isSafeInteger(entry.images) &&
          Number(entry.images) >= 0 &&
          Number(entry.images) <= 4096,
      ) ||
      new Set(value.expectedSeed.map((entry) => entry.id)).size !== value.expectedSeed.length ||
      Buffer.byteLength(JSON.stringify(value.expectedSeed)) > 1024 * 1024
    )
      return false
  } else if (value.expectedSeed !== undefined || value.rejectAdditionalWork !== undefined)
    return false
  if (
    value.tempStagingDir !== undefined ||
    value.candidateNativeSessionId !== undefined ||
    value.awaitCandidateCommit !== undefined ||
    value.rebuildId !== undefined ||
    value.sourceHash !== undefined ||
    value.rebuildChunks !== undefined ||
    value.rebuildImages !== undefined ||
    value.expectedSeedHash !== undefined ||
    value.expectedTrajectoryId !== undefined ||
    value.expectedPbSha256 !== undefined ||
    value.expectedPbBytes !== undefined ||
    value.expectedVerifiedPrefixSha256 !== undefined ||
    value.expectedVerifiedPrefixBytes !== undefined ||
    value.expectedRecordCount !== undefined ||
    value.pbSha256 !== undefined ||
    value.pbBytes !== undefined ||
    value.stepCount !== undefined
  )
    return false
  for (const key of ['cwd', 'nativeSessionId'])
    if (typeof value[key] !== 'string' || !value[key].length || value[key].length > 4096)
      return false
  for (const key of ['nativeTurnId', 'storageRoot', 'path', 'sourceCwd'])
    if (
      value[key] != null &&
      (typeof value[key] !== 'string' || !value[key].length || value[key].length > 4096)
    )
      return false
  if (
    value.nativeInputIds !== undefined &&
    (!Array.isArray(value.nativeInputIds) ||
      value.nativeInputIds.length < 1 ||
      value.nativeInputIds.length > 64 ||
      new Set(value.nativeInputIds).size !== value.nativeInputIds.length ||
      (value.provider === 'claude' && value.nativeInputIds[0] !== value.nativeTurnId) ||
      !value.nativeInputIds.every(
        (id) =>
          typeof id === 'string' &&
          id.length > 0 &&
          id.length <= 1024 &&
          (value.provider !== 'claude' || UUID_PATTERN.test(id)),
      ))
  )
    return false
  if (
    value.action === 'read-answer' &&
    (value.provider !== 'claude' ||
      typeof value.nativeTurnId !== 'string' ||
      !UUID_PATTERN.test(value.nativeTurnId))
  )
    return false
  if (
    value.responseHash != null &&
    (typeof value.responseHash !== 'string' || !/^[a-f\d]{64}$/u.test(value.responseHash))
  )
    return false
  if (
    value.historyMode !== undefined &&
    value.historyMode !== 'legacy' &&
    value.historyMode !== 'paginated'
  )
    return false
  if (
    value.lastDispatchedPhase != null &&
    (typeof value.lastDispatchedPhase !== 'string' ||
      !['fork', 'initialize'].includes(value.lastDispatchedPhase))
  )
    return false
  if (value.witness != null) {
    const witness = nativeForkWitnessSchema.safeParse(value.witness)
    if (!witness.success || (value.provider !== 'claude' && witness.data.queuedCommandSourceMap))
      return false
  }
  return value.source == null || nativeForkBoundarySchema.safeParse(value.source).success
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue)
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .map(([key, item]) => [key, canonicalValue(item)]),
    )
  return value
}

export function canonicalHash(value: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(canonicalValue(value)))
    .digest('hex')
}

export function isStableIdentity(left: BigIntStats, right: BigIntStats): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  )
}

export function isInsideRoot(root: string, path: string): boolean {
  const location = relative(root, path)
  return (
    Boolean(location) &&
    location !== '..' &&
    !location.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) &&
    !isAbsolute(location)
  )
}

export function deterministicClaudeForkStagingPath(directory: string, sessionId: string): string {
  return join(directory, `.pact-fork-${sessionId}.tmp`)
}

/**
 * Serializes transcript entries to JSONL and enforces record, 32 MiB aggregate, and 8 MiB text
 * budgets up front so both `prepare` and `fork` evaluate the exact bytes that will be published.
 */
export function prepareSerializedTranscriptOutput(
  entries: readonly RecordValue[],
): SerializedTranscriptOutput {
  if (entries.length > MAX_RECORDS) throw new Error('Invalid native Fork candidate.')
  const text = entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n'
  const rawBytes = Buffer.byteLength(text)
  if (
    rawBytes > MAX_BYTES ||
    rawBytes - entries.reduce((sum, entry) => sum + nativeHistoryImageBytes(entry), 0) > TEXT_BYTES
  )
    throw new Error('Native Fork output exceeds its text/image byte budget.')
  return {
    text,
    rawHash: createHash('sha256').update(text).digest('hex'),
    rawBytes,
    rawRecords: entries.length,
  }
}

async function readBoundedFileDigestAndValidateJsonl(
  filePath: string,
  expected: {
    readonly dev: bigint
    readonly ino: bigint
    readonly size: bigint
    readonly nlink: bigint
  },
  validateJsonl: boolean,
): Promise<string | undefined> {
  const handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const opened = await handle.stat({ bigint: true })
    if (
      !opened.isFile() ||
      opened.dev !== expected.dev ||
      opened.ino !== expected.ino ||
      opened.size !== expected.size ||
      opened.nlink !== expected.nlink
    ) {
      return undefined
    }
    const digest = createHash('sha256')
    const decoder = validateJsonl ? new TextDecoder('utf-8', { fatal: true }) : undefined
    const buffer = Buffer.alloc(64 * 1024)
    let total = 0
    let textRemainder = ''
    let parsedLines = 0
    for (;;) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Bounded sequential 64 KiB file stream.
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null)
      if (bytesRead === 0) break
      total += bytesRead
      if (total > MAX_BYTES || BigInt(total) > expected.size) {
        return undefined
      }
      const slice = buffer.subarray(0, bytesRead)
      digest.update(slice)
      if (decoder) {
        const chunk = decoder.decode(slice, { stream: true })
        const lines = `${textRemainder}${chunk}`.split('\n')
        textRemainder = lines.pop() ?? ''
        for (const rawLine of lines) {
          const trimmed = rawLine.trim()
          if (!trimmed) continue
          try {
            const parsed: unknown = JSON.parse(trimmed)
            if (!isObject(parsed)) return undefined
            parsedLines += 1
          } catch {
            return undefined
          }
        }
      }
    }
    if (decoder) {
      const finalChunk = `${textRemainder}${decoder.decode()}`.trim()
      if (finalChunk.length > 0) {
        try {
          const parsed: unknown = JSON.parse(finalChunk)
          if (!isObject(parsed)) return undefined
          parsedLines += 1
        } catch {
          return undefined
        }
      }
      if (parsedLines === 0) return undefined
    }
    const afterRead = await handle.stat({ bigint: true })
    if (
      BigInt(total) !== expected.size ||
      !isStableIdentity(opened, afterRead) ||
      afterRead.nlink !== expected.nlink
    ) {
      return undefined
    }
    return digest.digest('hex')
  } catch {
    return undefined
  } finally {
    await handle.close().catch(() => undefined)
  }
}

async function locateVerifiedInterruptedClaudeForkStagingLink(
  targetPath: string,
  canonicalRoot: string,
): Promise<VerifiedInterruptedStagingLink | undefined> {
  const leaf = basename(targetPath)
  if (!leaf.endsWith('.jsonl')) return undefined
  const sessionId = leaf.slice(0, -'.jsonl'.length)
  if (!UUID_PATTERN.test(sessionId)) return undefined

  const dir = dirname(targetPath)
  let dirHandle: FileHandle | undefined
  try {
    const dirStat = await lstat(dir, { bigint: true })
    if (
      !dirStat.isDirectory() ||
      dirStat.isSymbolicLink() ||
      (await realpath(dir)) !== dir ||
      !isInsideRoot(canonicalRoot, dir)
    ) {
      return undefined
    }
    if (process.platform !== 'win32') {
      dirHandle = await open(
        dir,
        constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0),
      )
      const pinnedDir = await dirHandle.stat({ bigint: true })
      if (
        !pinnedDir.isDirectory() ||
        pinnedDir.dev !== dirStat.dev ||
        pinnedDir.ino !== dirStat.ino
      ) {
        return undefined
      }
    }

    const targetStat = await lstat(targetPath, { bigint: true })
    if (
      !targetStat.isFile() ||
      targetStat.isSymbolicLink() ||
      targetStat.nlink !== 2n ||
      targetStat.size <= 0n ||
      targetStat.size > BigInt(MAX_BYTES) ||
      (await realpath(targetPath)) !== targetPath
    ) {
      return undefined
    }

    const stagingPath = deterministicClaudeForkStagingPath(dir, sessionId)
    let stageStat: BigIntStats
    try {
      stageStat = await lstat(stagingPath, { bigint: true })
    } catch {
      return undefined
    }
    if (
      !stageStat.isFile() ||
      stageStat.isSymbolicLink() ||
      stageStat.nlink !== 2n ||
      stageStat.dev !== targetStat.dev ||
      stageStat.ino !== targetStat.ino ||
      stageStat.size !== targetStat.size ||
      (await realpath(stagingPath)) !== stagingPath
    ) {
      return undefined
    }

    const targetDigest = await readBoundedFileDigestAndValidateJsonl(targetPath, targetStat, true)
    if (!targetDigest) return undefined
    const stageDigest = await readBoundedFileDigestAndValidateJsonl(stagingPath, stageStat, false)
    if (!stageDigest || stageDigest !== targetDigest) return undefined

    return {
      dir,
      dirStat,
      stagingPath,
      targetStat,
    }
  } catch {
    return undefined
  } finally {
    if (dirHandle) {
      await dirHandle.close().catch(() => undefined)
    }
  }
}

/**
 * Pure read-only verification of an interrupted Claude Fork hardlink (`nlink === 2`).
 * Never modifies the filesystem; used by read-only inspection paths (e.g. Retry `inspect`).
 */
export async function verifyInterruptedClaudeForkStagingLink(
  targetPath: string,
  canonicalRoot: string,
): Promise<BigIntStats | undefined> {
  const verified = await locateVerifiedInterruptedClaudeForkStagingLink(targetPath, canonicalRoot)
  return verified?.targetStat
}

/**
 * Recovers an interrupted atomic no-replace Claude Fork publication where the worker exited after
 * `link(stagingPath, targetPath)` and before `unlink(stagingPath)`, leaving both entries pointing
 * to the same inode (`nlink === 2`). Verifies owned staging leaf name, verified parent directory,
 * identical `(dev, ino, size)`, matching SHA-256 content digest, and valid JSONL before unlinking
 * ONLY the verified staging entry so unrelated files are never touched.
 */
export async function recoverInterruptedClaudeForkStagingLink(
  targetPath: string,
  canonicalRoot: string,
): Promise<BigIntStats | undefined> {
  const verified = await locateVerifiedInterruptedClaudeForkStagingLink(targetPath, canonicalRoot)
  if (!verified) return undefined

  let dirHandle: FileHandle | undefined
  try {
    if (process.platform !== 'win32') {
      dirHandle = await open(
        verified.dir,
        constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0),
      )
      const pinnedDir = await dirHandle.stat({ bigint: true })
      if (
        !pinnedDir.isDirectory() ||
        pinnedDir.dev !== verified.dirStat.dev ||
        pinnedDir.ino !== verified.dirStat.ino
      ) {
        return undefined
      }
    }

    // Re-verify parent dir and owned staging identity right before unlinking.
    const dirNow = await lstat(verified.dir, { bigint: true })
    if (
      !dirNow.isDirectory() ||
      dirNow.isSymbolicLink() ||
      dirNow.dev !== verified.dirStat.dev ||
      dirNow.ino !== verified.dirStat.ino ||
      (await realpath(verified.dir)) !== verified.dir ||
      !isInsideRoot(canonicalRoot, verified.dir)
    ) {
      return undefined
    }
    const stageBeforeUnlink = await lstat(verified.stagingPath, { bigint: true })
    if (
      !stageBeforeUnlink.isFile() ||
      stageBeforeUnlink.isSymbolicLink() ||
      stageBeforeUnlink.nlink !== 2n ||
      stageBeforeUnlink.dev !== verified.targetStat.dev ||
      stageBeforeUnlink.ino !== verified.targetStat.ino ||
      stageBeforeUnlink.size !== verified.targetStat.size ||
      (await realpath(verified.stagingPath)) !== verified.stagingPath
    ) {
      return undefined
    }

    await unlink(verified.stagingPath)
    if (dirHandle) {
      await dirHandle.sync()
    }
    const targetAfter = await lstat(targetPath, { bigint: true })
    if (
      !targetAfter.isFile() ||
      targetAfter.isSymbolicLink() ||
      targetAfter.nlink !== 1n ||
      targetAfter.dev !== verified.targetStat.dev ||
      targetAfter.ino !== verified.targetStat.ino ||
      targetAfter.size !== verified.targetStat.size
    ) {
      return undefined
    }
    return targetAfter
  } catch {
    return undefined
  } finally {
    if (dirHandle) {
      await dirHandle.close().catch(() => undefined)
    }
  }
}

/** Reads a stable ordinary file in fixed chunks. Growth never bypasses the byte ceiling. */
export async function readTranscriptRecords(
  path: string,
  root: string,
  endBytes?: number,
  maxRecords = MAX_RECORDS,
  captureBoundaries = false,
  options: TranscriptReadOptions = {},
): Promise<TranscriptReadResult> {
  const canonicalRoot = await realpath(root),
    canonical = await realpath(path)
  if (
    options.expectedCanonicalRoot !== undefined &&
    canonicalRoot !== options.expectedCanonicalRoot
  )
    throw new Error(
      options.expectedRootMismatchMessage ?? 'The effective native storage root changed.',
    )
  if (options.expectedCanonicalPath !== undefined && canonical !== options.expectedCanonicalPath)
    throw new Error(options.expectedPathMismatchMessage ?? 'The recorded native Fork path changed.')
  if (!isInsideRoot(canonicalRoot, canonical))
    throw new Error('Native transcript escaped its effective storage root.')
  let before = await lstat(path, { bigint: true })
  let expectedNlink = 1n
  if (before.isFile() && !before.isSymbolicLink() && before.nlink === 2n) {
    if (options.allowInterruptedStagingRecovery) {
      const recovered = await recoverInterruptedClaudeForkStagingLink(canonical, canonicalRoot)
      if (recovered) {
        before = recovered
      }
    } else if (options.allowInterruptedStagingRead) {
      const verified = await verifyInterruptedClaudeForkStagingLink(canonical, canonicalRoot)
      if (verified) {
        before = verified
        expectedNlink = 2n
      }
    }
  }
  if (
    !before.isFile() ||
    before.isSymbolicLink() ||
    before.nlink !== expectedNlink ||
    (endBytes === undefined && before.size > BigInt(MAX_BYTES)) ||
    (endBytes !== undefined &&
      (!Number.isSafeInteger(endBytes) ||
        endBytes <= 0 ||
        endBytes > MAX_BYTES ||
        before.size < BigInt(endBytes)))
  )
    throw new Error(
      'Native transcript is linked, unsupported or exceeds its 32 MiB image history budget.',
    )
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const opened = await handle.stat({ bigint: true })
    if (
      !isStableIdentity(before, opened) ||
      opened.nlink !== expectedNlink ||
      (await realpath(path)) !== canonical ||
      (await realpath(root)) !== canonicalRoot
    )
      throw new Error('Native transcript identity changed.')
    const entries: RecordValue[] = [],
      digest = createHash('sha256'),
      prefixDigest = captureBoundaries ? createHash('sha256') : undefined,
      lineEnds: number[] = [],
      lineHashes: string[] = [],
      decoder = new TextDecoder('utf-8', { fatal: true })
    const buffer = Buffer.alloc(64 * 1024)
    let total = 0,
      consumed = 0,
      lineBytes = 0,
      imageBytes = 0
    let parts: Buffer[] = []
    for (;;) {
      if (endBytes !== undefined && total === endBytes) break
      // oxlint-disable-next-line no-await-in-loop -- One file handle is read in order.
      const read = await handle.read(
        buffer,
        0,
        endBytes === undefined ? buffer.length : Math.min(buffer.length, endBytes - total),
        total,
      )
      if (!read.bytesRead) break
      total += read.bytesRead
      if (total > MAX_BYTES)
        throw new Error(
          'Native transcript exceeds its 32 MiB image history budget; no truncation was used.',
        )
      digest.update(buffer.subarray(0, read.bytesRead))
      // Copy each reusable read-buffer slice once; concatenate a complete record only once.
      let offset = 0
      while (offset < read.bytesRead) {
        const newline = buffer.indexOf(10, offset)
        const end = newline < 0 || newline >= read.bytesRead ? read.bytesRead : newline
        const fragment = buffer.subarray(offset, end)
        lineBytes += fragment.length
        if (lineBytes > MAX_LINE_BYTES)
          throw new Error('Native transcript line exceeds the complete read budget.')
        if (fragment.length) parts.push(Buffer.from(fragment))
        if (end === read.bytesRead) break
        if (entries.length >= maxRecords)
          throw new Error('Native transcript exceeds its record budget.')
        consumed += lineBytes + 1
        const line = Buffer.concat(parts, lineBytes)
        prefixDigest?.update(line)
        prefixDigest?.update('\n')
        if (captureBoundaries && !line.length)
          throw new Error('Native paginated history contains an empty physical record.')
        if (line.length) {
          let parsed: unknown
          try {
            parsed = JSON.parse(decoder.decode(line))
          } catch {
            throw new Error('Native transcript contains invalid JSON or UTF-8.')
          }
          const entry = assertObject(parsed)
          imageBytes += nativeHistoryImageBytes(entry)
          entries.push(entry)
          if (prefixDigest) {
            lineEnds.push(consumed)
            lineHashes.push(prefixDigest.copy().digest('hex'))
          }
        }
        parts = []
        lineBytes = 0
        offset = end + 1
      }
    }
    if (total - imageBytes > TEXT_BYTES)
      throw new Error(
        'Native text/metadata exceeds its existing 8 MiB budget; no image allowance applies.',
      )
    if (lineBytes || (endBytes !== undefined && total !== endBytes))
      throw new Error('Native transcript has an incomplete or non-record byte boundary.')
    const afterHandle = await handle.stat({ bigint: true })
    const afterLstat = await lstat(path, { bigint: true })
    if (
      !isStableIdentity(before, afterHandle) ||
      afterHandle.nlink !== expectedNlink ||
      !isStableIdentity(before, afterLstat) ||
      afterLstat.nlink !== expectedNlink ||
      (await realpath(path)) !== canonical ||
      (await realpath(root)) !== canonicalRoot
    )
      throw new Error('Native transcript changed during inspection.')
    return {
      entries,
      rawHash: digest.digest('hex'),
      rawBytes: total,
      imageBytes,
      rawRecords: entries.length,
      lineEnds,
      lineHashes,
      identity: before,
      canonicalRoot,
      canonicalPath: canonical,
      originalPath: path,
    }
  } finally {
    await handle.close()
  }
}

/**
 * Publishes a forked Claude transcript file without overwriting any existing target.
 * Validates session UUID and output budgets up front, verifies directory identity before and after
 * operations (`dirHandle` is used for identity checks and `fsync` on POSIX), writes to an exclusive
 * deterministic staging file (`O_CREAT | O_EXCL | O_NOFOLLOW`), fsyncs, hard-links to the final
 * target (failing closed on EEXIST or unsupported link), re-verifies directory and staging
 * identity before unlinking staging, fsyncs the parent directory, and verifies readback identity
 * and exact SHA-256 content digest.
 */
export async function publishAtomicClaudeForkFile(
  options: AtomicForkPublishInput,
): Promise<AtomicForkPublishResult> {
  const {
    root,
    canonicalRoot,
    projectDirectory,
    canonicalDirectory,
    directoryIdentity,
    sessionId,
    entries,
  } = options

  if (!UUID_PATTERN.test(sessionId)) throw new Error('Invalid native Fork candidate.')
  const prepared = options.preparedOutput ?? prepareSerializedTranscriptOutput(entries)
  const {
    text,
    rawBytes: outputBytes,
    rawHash: expectedRawHash,
    rawRecords: expectedRawRecords,
  } = prepared

  const targetPath = join(canonicalDirectory, `${sessionId}.jsonl`)
  const stagingPath = deterministicClaudeForkStagingPath(canonicalDirectory, sessionId)
  let dirHandle: FileHandle | undefined
  let stageFdStat: BigIntStats | undefined
  let stagePhase: 'none' | 'staged' | 'linked' | 'unlinked' = 'none'

  const assertPinnedDirectoryUnchanged = async (): Promise<void> => {
    const canonicalRootNow = await realpath(root)
    if (canonicalRootNow !== canonicalRoot || !isInsideRoot(canonicalRootNow, canonicalDirectory)) {
      throw new Error('Native Fork directory escaped its storage root.')
    }
    const writeDirectory = await lstat(canonicalDirectory, { bigint: true })
    if (
      (await realpath(projectDirectory)) !== canonicalDirectory ||
      !writeDirectory.isDirectory() ||
      writeDirectory.isSymbolicLink() ||
      writeDirectory.dev !== directoryIdentity.dev ||
      writeDirectory.ino !== directoryIdentity.ino
    ) {
      throw new Error('Native Fork store identity changed before its exclusive write.')
    }
    if (dirHandle) {
      const pinnedDirStat = await dirHandle.stat({ bigint: true })
      if (
        !pinnedDirStat.isDirectory() ||
        pinnedDirStat.dev !== directoryIdentity.dev ||
        pinnedDirStat.ino !== directoryIdentity.ino
      ) {
        throw new Error('Native Fork pinned directory handle identity changed.')
      }
    }
  }

  try {
    if (process.platform !== 'win32') {
      dirHandle = await open(
        canonicalDirectory,
        constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0),
      )
    }
    await assertPinnedDirectoryUnchanged()

    // If a prior attempt crashed between link(stagingPath, targetPath) and unlink(stagingPath),
    // restore targetPath to nlink === 1 without deleting unrelated files, then fail EEXIST.
    const recoveredPriorTarget = canonicalRoot
      ? await recoverInterruptedClaudeForkStagingLink(targetPath, canonicalRoot)
      : undefined
    if (recoveredPriorTarget) {
      throw Object.assign(new Error('Native Fork target already exists.'), {
        code: 'EEXIST',
      })
    }

    // Create an EMPTY exclusive per-attempt staging file first and fence both the opened FD and
    // pinned parent directory BEFORE writing a single byte of transcript data.
    const stageHandle = await open(
      stagingPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
      0o600,
    )
    let writtenStat: BigIntStats
    try {
      stageFdStat = await stageHandle.stat({ bigint: true })
      stagePhase = 'staged'
      if (
        !stageFdStat.isFile() ||
        stageFdStat.nlink !== 1n ||
        stageFdStat.size !== 0n ||
        stageFdStat.dev !== directoryIdentity.dev
      ) {
        throw new Error('Native Fork staging descriptor identity is invalid.')
      }
      await assertPinnedDirectoryUnchanged()
      const liveStageStat = await lstat(stagingPath, { bigint: true })
      if (
        liveStageStat.isSymbolicLink() ||
        !liveStageStat.isFile() ||
        liveStageStat.nlink !== 1n ||
        liveStageStat.dev !== stageFdStat.dev ||
        liveStageStat.ino !== stageFdStat.ino ||
        (await realpath(stagingPath)) !== stagingPath
      ) {
        throw new Error('Native Fork store identity changed before its exclusive write.')
      }

      await stageHandle.writeFile(text)
      await stageHandle.sync()
      writtenStat = await stageHandle.stat({ bigint: true })
      if (
        writtenStat.dev !== stageFdStat.dev ||
        writtenStat.ino !== stageFdStat.ino ||
        writtenStat.size !== BigInt(outputBytes)
      ) {
        throw new Error('Native Fork staged file changed during write.')
      }
    } finally {
      await stageHandle.close()
    }

    await assertPinnedDirectoryUnchanged()
    const prePublishStageStat = await lstat(stagingPath, { bigint: true })
    if (
      prePublishStageStat.isSymbolicLink() ||
      !prePublishStageStat.isFile() ||
      prePublishStageStat.nlink !== 1n ||
      prePublishStageStat.dev !== writtenStat.dev ||
      prePublishStageStat.ino !== writtenStat.ino ||
      prePublishStageStat.size !== writtenStat.size ||
      (await realpath(stagingPath)) !== stagingPath
    ) {
      throw new Error('Native Fork staged file changed before atomic publication.')
    }

    // Publish exclusively via atomic no-replace link inside the verified parent directory
    // (EEXIST if target already exists). Fail closed if atomic no-replace is unavailable;
    // NEVER fall back to lstat-then-rename.
    try {
      await link(stagingPath, targetPath)
      stagePhase = 'linked'
    } catch (error) {
      const code = error instanceof Error ? Reflect.get(error, 'code') : undefined
      if (code === 'EEXIST') {
        throw Object.assign(new Error('Native Fork target already exists.'), {
          code: 'EEXIST',
        })
      }
      throw Object.assign(
        new Error(
          `Atomic no-replace publication for Native Fork is unavailable (${String(code ?? 'unknown')}).`,
        ),
        { code: typeof code === 'string' ? code : 'EIO' },
      )
    }
    const publishedStat = await lstat(targetPath, { bigint: true })
    if (
      publishedStat.isSymbolicLink() ||
      !publishedStat.isFile() ||
      publishedStat.dev !== writtenStat.dev ||
      publishedStat.ino !== writtenStat.ino ||
      publishedStat.size !== writtenStat.size
    ) {
      throw new Error('Native Fork published target identity mismatch.')
    }

    // Re-verify pinned directory and exact staging entry identity before unlinking staging.
    // If ownership cannot be proven, leave the entry untouched and fail closed.
    await assertPinnedDirectoryUnchanged()
    const stageBeforeUnlink = await lstat(stagingPath, { bigint: true })
    if (
      stageBeforeUnlink.isSymbolicLink() ||
      !stageBeforeUnlink.isFile() ||
      stageBeforeUnlink.nlink !== 2n ||
      stageBeforeUnlink.dev !== writtenStat.dev ||
      stageBeforeUnlink.ino !== writtenStat.ino ||
      stageBeforeUnlink.size !== writtenStat.size ||
      (await realpath(stagingPath)) !== stagingPath
    ) {
      throw new Error('Native Fork staging ownership could not be verified before cleanup.')
    }
    await unlink(stagingPath)
    stagePhase = 'unlinked'

    if (dirHandle) {
      await dirHandle.sync()
    }
    const readback = await readTranscriptRecords(targetPath, root, undefined, MAX_RECORDS, false, {
      expectedCanonicalRoot: canonicalRoot,
      expectedCanonicalPath: targetPath,
    })
    const afterReadbackStat = await lstat(targetPath, { bigint: true })
    if (
      afterReadbackStat.isSymbolicLink() ||
      afterReadbackStat.dev !== writtenStat.dev ||
      afterReadbackStat.ino !== writtenStat.ino ||
      afterReadbackStat.size !== writtenStat.size ||
      readback.rawHash !== expectedRawHash ||
      readback.rawBytes !== outputBytes ||
      readback.rawRecords !== expectedRawRecords
    ) {
      throw new Error('Native Fork published file changed during readback verification.')
    }
    return {
      rawHash: readback.rawHash,
      rawBytes: readback.rawBytes,
      rawRecords: readback.rawRecords,
    }
  } finally {
    // Only remove the staging file if link() never established the final target.
    // Once linked, leave the directory entry untouched if post-link verification failed.
    if (stagePhase === 'staged' && stageFdStat) {
      try {
        await assertPinnedDirectoryUnchanged()
        const currentStage = await lstat(stagingPath, { bigint: true })
        if (
          !currentStage.isSymbolicLink() &&
          currentStage.isFile() &&
          currentStage.nlink === 1n &&
          currentStage.dev === stageFdStat.dev &&
          currentStage.ino === stageFdStat.ino &&
          (await realpath(stagingPath)) === stagingPath
        ) {
          await unlink(stagingPath)
        }
      } catch {
        /* Best-effort cleanup of unlinked staging file; leave untouched if ownership is unverified. */
      }
    }
    if (dirHandle) {
      await dirHandle.close().catch(() => undefined)
    }
  }
}
